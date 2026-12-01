// The FTP / FTPS file-browser provider (interface: fsprovider.js), on basic-ftp.
//
// Session fields. D1 keeps FTP and FTPS one editor choice, stored as protocol 'ftp' or 'ftps':
//   ftpEncryption       'explicit' (AUTH TLS, the default) | 'implicit' (TLS from the first byte,
//                       port 990). Read only when protocol is 'ftps'; 'ftp' is always unencrypted.
//   ftpPasvControlHost  true (default): data connections dial the control host whatever address PASV
//                       names, which is what a NAT'd server handing out its private address needs.
//                       false trusts the PASV address. basic-ftp on its own tries EPSV and then
//                       *refuses* a PASV address that differs from the control host, so a NAT'd
//                       server without EPSV could not be browsed at all.
//   ftpEncoding         'utf8' (default; sends OPTS UTF8 ON) | 'latin1' for servers that predate UTF-8.
//   port defaults to 21, or 990 for implicit TLS. Active mode is not supported: passive only.
//
// Extras beyond the interface, for the FTP tab:
//   state() → { transfers, limited, reason, open, queued, browse }  ·  watch(fn) → unwatch
//   certificate() → { fingerprint256, subject, issuer, valid_from, valid_to, authorized } | null
//   kind: 'ftp'  ·  caps.transfers: the transfer pool's live size (0 = sharing the browse connection)
// opts (create's second argument, or tab.ftpOpts, read again at every login): verifyCert(certInfo) → Promise<boolean>, asked
// before any credential is sent when the certificate does not chain to a trusted CA; without it such
// a certificate is refused. Also onState, password, poolSize, keepaliveMs, poolIdleMs, timeoutMs.
const fs = require('fs');
const net = require('net');
const posix = require('path').posix;
const { Readable } = require('stream');
const ftp = require('basic-ftp');
// Not re-exported from basic-ftp's index; package.json pins the version exactly.
const { connectForPassiveTransfer, parsePasvResponse } = require('basic-ftp/dist/transfer');
const { TransferWatchdog } = require('basic-ftp/dist/TransferWatchdog');
const S = require('./store');
const errors = require('./errors');

// The provider runs in the renderer, where setInterval is the browser's and
// returns a number. basic-ftp's transfer watchdog calls .unref() on it right
// after starting it, which threw there and killed every listing and transfer.
// The interval is already running by then, so only that call is skipped.
if (!TransferWatchdog.prototype._sshellBrowserTimers) {
    const start = TransferWatchdog.prototype.start;
    TransferWatchdog.prototype.start = function () {
        try { return start.apply(this, arguments); }
        catch (e) { if (typeof this.timer !== 'number') throw e; }
    };
    TransferWatchdog.prototype._sshellBrowserTimers = true;
}

// D5: two transfer connections beside the browse connection.
const POOL_SIZE = 2;
// Servers drop idle control connections after ~300s.
const KEEPALIVE_MS = 60 * 1000;
const POOL_IDLE_MS = 5 * 60 * 1000;
const TIMEOUT_MS = 30 * 1000;
// Closing a socket settles a transfer at once; this only covers basic-ftp going quiet.
const CANCEL_GRACE_MS = 3000;
const RETRYABLE = new Set(['ETXTBSY', 'EBUSY', 'EAGAIN', 'EWOULDBLOCK']);

function settingsOf(rec, opts) {
    const encryption = S.protocolOf(rec) !== 'ftps' ? 'none' : rec.ftpEncryption === 'implicit' ? 'implicit' : 'explicit';
    const user = rec.username || 'anonymous';
    const password = opts.password != null ? opts.password : (rec.password || (rec.username ? '' : 'anonymous@'));
    return {
        host: rec.host || '', port: Number(rec.port) || (encryption === 'implicit' ? 990 : 21),
        user, password, encryption,
        pasvControlHost: rec.ftpPasvControlHost !== false,
        encoding: rec.ftpEncoding === 'latin1' ? 'latin1' : 'utf8'
    };
}

// --- errors ---

// The generic layer switches on errno names; FTP answers with reply numbers and
// a server-specific sentence, so the sentence decides between the 550 meanings.
function codeOfReply(n, message) {
    const msg = String(message || '');
    if (n === 421 || n === 426) return 'ECONNRESET';
    if (n === 425) return 'EDATACONN';
    if (n === 530 || n === 532) return 'EAUTH';
    if (n === 452 || n === 552) return 'ENOSPC';
    if (n === 450) return 'EBUSY';
    if (n >= 500 && n <= 504) return 'ENOTSUP';
    if (n === 550 || n === 551 || n === 553) {
        if (/no such|not found|does ?n[o']t exist|not exist|cannot find|can't find/i.test(msg)) return 'ENOENT';
        if (/exists/i.test(msg)) return 'EEXIST';
        if (/not empty/i.test(msg)) return 'ENOTEMPTY';
        if (/not a directory/i.test(msg)) return 'ENOTDIR';
        if (/is a directory/i.test(msg)) return 'EISDIR';
        if (/used by another process|in use|busy|locked/i.test(msg)) return 'EBUSY';
        if (/permission|denied|not allowed|forbidden|access/i.test(msg)) return 'EACCES';
        return n === 553 ? 'EACCES' : 'ENOENT';
    }
    if (n >= 400) return 'EIO';
    return null;
}

const LOST = /Server sent FIN|closed connection unexpectedly|Client is closed|Socket closed|User closed client|ECONNRESET|EPIPE/i;
function replyCode(e) {
    if (!e) return null;
    if (typeof e.ftpCode === 'number') return e.ftpCode;
    return typeof e.code === 'number' ? e.code : null;
}
function isConnectionLoss(e) {
    return !!e && replyCode(e) === null && (LOST.test(e.message || '') || e.code === 'ECONNRESET' || e.code === 'EPIPE' || e.code === 'ECONNABORTED');
}

function errCode(e) {
    if (!e) return null;
    if (typeof e.code === 'string' && /^E[A-Z]+$/.test(e.code)) return e.code;
    const n = replyCode(e);
    if (n !== null) return codeOfReply(n, e.message);
    const m = /\b(ETXTBSY|EBUSY|EAGAIN|EACCES|EPERM|ENOSPC|EDQUOT|ENOENT|EISDIR|ENOTDIR|ENOTEMPTY|ECONNREFUSED|ETIMEDOUT)\b/.exec(e.message || '');
    if (m) return m[1];
    if (/^Timeout/i.test(e.message || '')) return 'ETIMEDOUT';
    return isConnectionLoss(e) ? 'ECONNRESET' : null;
}

// basic-ftp rejects with a numeric `code`, which errors.describe cannot hint on.
function normalise(e) {
    if (!e || e._sshellFtp) return e;
    const out = e instanceof Error ? e : new Error(String(e));
    const n = replyCode(e);
    if (n !== null) out.ftpCode = n;
    const code = errCode(out);
    if (code) out.code = code;
    else if (typeof out.code !== 'string') delete out.code;
    out._sshellFtp = true;
    return out;
}

const fail = (code, message) => Object.assign(new Error(message), { code, _sshellFtp: true });
const notConnected = () => fail('ENOTCONN', 'Not connected. Open the session tab first.');

// basic-ftp refuses a command holding CR, LF or NUL by throwing inside
// handle()'s Promise executor, after it has set its task and armed the control
// socket's timeout. The rejection reaches us but the task stays set, so the
// next mkdir, rename or delete on that connection failed with "User launched a
// task while another one is still running", and a listing left its PASV data
// socket open. No server could take such a path anyway, so it is refused here,
// before anything is queued or sent. The path is quoted escaped, never raw.
function badPath(paths) {
    const p = (paths || []).find(x => /[\r\n\0]/.test(String(x)));
    if (p === undefined) return null;
    return fail('EINVAL', 'FTP cannot send a path with a line break or NUL character in it: ' + JSON.stringify(String(p)) + '.');
}

function once(cb) {
    let called = false;
    return (e, v) => {
        if (called) return; called = true;
        try { cb(e, v); } catch (err) { errors.record('ftp.callback', err); }
    };
}

// --- listings ---

const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

// LIST dates are the server's local time with no zone, so they are read as UTC;
// only MLSD gives exact ones. A date without a year is in the last twelve months.
function parseListDate(raw, now) {
    const s = String(raw || '').trim();
    now = now || Date.now();
    const secs = ms => (Number.isFinite(ms) ? Math.floor(ms / 1000) : 0);
    let m = /^([A-Za-z]{3})\s+(\d{1,2})\s+(?:(\d{4})|(\d{1,2}):(\d{2}))$/.exec(s);
    if (m && m[1].toLowerCase() in MONTHS) {
        const mon = MONTHS[m[1].toLowerCase()], day = +m[2];
        if (m[3]) return secs(Date.UTC(+m[3], mon, day));
        let t = Date.UTC(new Date(now).getUTCFullYear(), mon, day, +m[4], +m[5]);
        if (t > now + 86400000) t = Date.UTC(new Date(now).getUTCFullYear() - 1, mon, day, +m[4], +m[5]);
        return secs(t);
    }
    m = /^(\d{4})-(\d{2})-(\d{2})\s+(\d{1,2}):(\d{2})$/.exec(s);
    if (m) return secs(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]));
    m = /^(\d{2})-(\d{2})-(\d{2}|\d{4})\s+(\d{1,2}):(\d{2})\s*(AM|PM)?$/i.exec(s);
    if (m) {
        let year = +m[3]; if (year < 100) year += year < 70 ? 2000 : 1900;
        let hour = +m[4];
        if (m[6]) hour = (hour % 12) + (m[6].toUpperCase() === 'PM' ? 12 : 0);
        return secs(Date.UTC(year, +m[1] - 1, +m[2], hour, +m[5]));
    }
    return 0;
}

function accessOf(f) {
    const p = f.permissions;
    const bits = n => ((n & 4) ? 'r' : '-') + ((n & 2) ? 'w' : '-') + ((n & 1) ? 'x' : '-');
    const type = f.isDirectory ? 'd' : f.isSymbolicLink ? 'l' : '-';
    return type + bits(p.user) + bits(p.group) + bits(p.world);
}

// A symlink cannot be told apart from a link to a directory without trying to
// CWD into it, so it is listed as a file and flagged for the pane to probe.
function entryOf(f) {
    const e = {
        name: f.name, isDir: f.isDirectory, size: f.size || 0,
        mtime: f.modifiedAt ? Math.floor(f.modifiedAt.getTime() / 1000) : parseListDate(f.rawModifiedAt)
    };
    if (f.isSymbolicLink) { e.isLink = true; if (f.link) e.link = f.link; }
    if (f.permissions) e.access = accessOf(f);
    if (f.user != null && f.user !== '') e.owner = String(f.user);
    if (f.group != null && f.group !== '') e.group = String(f.group);
    return e;
}

// "250-…\r\n type=file;size=3;modify=20260101000000; /a/b\r\n250 End"
function parseMlst(message) {
    const line = String(message || '').split(/\r?\n/).find(l => l.startsWith(' ') && l.includes('='));
    if (!line) return null;
    const facts = {};
    line.trim().split(' ')[0].split(';').forEach(f => {
        const i = f.indexOf('=');
        if (i > 0) facts[f.slice(0, i).toLowerCase()] = f.slice(i + 1);
    });
    const type = (facts.type || '').toLowerCase();
    const mod = facts.modify || '';
    const mtime = mod.length >= 14 ? Math.floor(Date.UTC(+mod.slice(0, 4), +mod.slice(4, 6) - 1, +mod.slice(6, 8), +mod.slice(8, 10), +mod.slice(10, 12), +mod.slice(12, 14)) / 1000) : 0;
    const st = { isDir: type === 'dir' || type === 'cdir' || type === 'pdir', size: Number(facts.size || facts.sizd) || 0, mtime: mtime || 0 };
    // RFC 3659 has no link type; servers say "OS.unix=slink:<target>" or the
    // erratum's "OS.unix=symlink", neither of which says what the link points to.
    if (/^os\.unix=s(?:ym)?link\b/.test(type)) st.isLink = true;
    return st;
}

// --- connections ---

// basic-ftp's own fallback refuses a PASV address other than the control host;
// this one ignores the address and keeps only the port.
async function pasvViaControlHost(ctx) {
    const res = await ctx.request('PASV');
    const target = parsePasvResponse(res.message);
    const host = String(ctx.socket.remoteAddress || '').replace(/^::ffff:/i, '');
    if (!host) throw new Error("Control socket is disconnected, can't get remote address.");
    await connectForPassiveTransfer(host, target.port, ctx);
    return res;
}

// Data connections are opened with verification off (the control connection's
// check is our own), so hold every one to the certificate already accepted.
function pinDataCertificate(client, fingerprint) {
    const ctx = client.ftp;
    const desc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(ctx), 'dataSocket');
    Object.defineProperty(ctx, 'dataSocket', {
        configurable: true,
        get() { return desc.get.call(this); },
        set(sock) {
            desc.set.call(this, sock);
            if (!sock || typeof sock.getPeerCertificate !== 'function') return;
            sock.once('secureConnect', () => {
                const c = sock.getPeerCertificate();
                if (!c || c.fingerprint256 !== fingerprint) {
                    sock.destroy(fail('ECERT', 'The data connection presented a different certificate from the control connection.'));
                }
            });
        }
    });
}

const dn = o => (o && typeof o === 'object' ? Object.keys(o).map(k => k + '=' + o[k]).join(', ') : String(o || ''));

function create(tab, extra) {
    // Read afresh on each use, so the tab can supply a password or a trust
    // prompt after the provider exists.
    const opt = () => Object.assign({}, tab && tab.ftpOpts, extra);
    const opts = opt();
    const poolSize = opts.poolSize != null ? opts.poolSize : POOL_SIZE;
    const keepaliveMs = opts.keepaliveMs || KEEPALIVE_MS;
    const poolIdleMs = opts.poolIdleMs || POOL_IDLE_MS;
    const timeoutMs = opts.timeoutMs || TIMEOUT_MS;

    const browse = { conn: null, opening: null, queue: [], running: false, timer: null };
    const pool = { max: poolSize, conns: [], opening: 0, queue: [], limited: false, reason: null };
    const trusted = new Set();
    const asking = new Map();
    const holders = new Set();
    const watchers = new Set();
    let generation = 0;
    let cert = null;
    let sawOwner = false;

    const unref = t => { if (t && typeof t.unref === 'function') t.unref(); return t; };

    function settings() {
        if (!tab || tab.closed) throw notConnected();
        const o = opt();
        const rec = o.session || S.getSession(tab.configId);
        if (!rec) throw fail('ENOENT', 'This session no longer exists.');
        const cfg = settingsOf(rec, o);
        // basic-ftp throws on these from inside a socket handler, where nothing
        // catches it, and its message quotes the whole PASS line.
        if (/[\r\n\0]/.test(cfg.user) || /[\r\n\0]/.test(cfg.password)) {
            throw fail('EINVAL', 'The saved username or password contains a line break or NUL character, which FTP cannot send. Edit the session and type it again.');
        }
        return cfg;
    }

    function state() {
        const b = browse.conn && !browse.conn.client.closed ? 'connected' : browse.opening ? 'connecting' : 'closed';
        return { transfers: pool.max, limited: pool.limited, reason: pool.reason, open: pool.conns.length, queued: pool.queue.length, browse: b };
    }
    function emit() {
        const s = state();
        [opt().onState].concat(Array.from(watchers)).forEach(fn => {
            if (typeof fn === 'function') { try { fn(s); } catch (e) { errors.record('ftp.state', e); } }
        });
    }

    async function verify(sock, cfg) {
        const c = sock.getPeerCertificate() || {};
        const info = {
            host: cfg.host, port: cfg.port, fingerprint256: c.fingerprint256 || '',
            subject: dn(c.subject), issuer: dn(c.issuer), valid_from: c.valid_from || '', valid_to: c.valid_to || '',
            authorized: !!sock.authorized, authorizationError: sock.authorizationError ? String(sock.authorizationError) : null
        };
        cert = info;
        const fp = info.fingerprint256;
        if (!fp) throw fail('ECERT', 'The server did not present a certificate.');
        if (sock.authorized || trusted.has(fp)) { trusted.add(fp); return fp; }
        const ask = opt().verifyCert;
        if (typeof ask !== 'function') {
            throw fail('ECERT', 'The server certificate is not trusted (SHA-256 ' + fp + ').');
        }
        // Pool connections open side by side; ask once per certificate.
        let pending = asking.get(fp);
        if (!pending) {
            pending = Promise.resolve().then(() => ask(info)).then(ok => ok === true, e => { errors.record('ftp.verifyCert', e); return false; });
            asking.set(fp, pending);
            pending.then(() => asking.delete(fp));
        }
        if (!(await pending)) throw fail('ECERT', 'The server certificate was not trusted, so no password was sent (SHA-256 ' + fp + ').');
        trusted.add(fp);
        return fp;
    }

    // `holder.client` is set before the first await so a cancel can close a
    // connection that is still logging in.
    async function openConn(holder) {
        const gen = generation;
        const cfg = settings();
        const client = new ftp.Client(timeoutMs, { allowSeparateTransferHost: !cfg.pasvControlHost });
        holder.client = client;
        holders.add(holder);
        if (cfg.encoding === 'latin1') client.ftp.encoding = 'latin1';
        if (cfg.pasvControlHost) client.prepareTransfer = client._enterFirstCompatibleMode([ftp.enterPassiveModeIPv6, pasvViaControlHost]);
        // Protected in basic-ftp; its 500ms default makes a short transfer's bar jump.
        if (client._progressTracker) client._progressTracker.intervalMs = 200;
        // Our own check below decides trust, so a self-signed certificate can be trusted on first use.
        const tlsOpts = () => {
            const o = { rejectUnauthorized: false, host: cfg.host };
            if (!net.isIP(cfg.host)) o.servername = cfg.host;
            return o;
        };
        const conn = { client, mlst: false, busy: false, timer: null };
        try {
            if (cfg.encryption === 'implicit') await client.connectImplicitTLS(cfg.host, cfg.port, tlsOpts());
            else await client.connect(cfg.host, cfg.port);
            if (cfg.encryption === 'explicit') await client.useTLS(tlsOpts());
            if (cfg.encryption !== 'none') pinDataCertificate(client, await verify(client.ftp.socket, cfg));
            if (cfg.encoding === 'utf8') await client.sendIgnoringError('OPTS UTF8 ON');
            await client.login(cfg.user, cfg.password);
            const features = await client.features();
            conn.mlst = features.has('MLST');
            client.availableListCommands = conn.mlst ? ['MLSD', 'LIST -a', 'LIST'] : ['LIST -a', 'LIST'];
            await client.send('TYPE I');
            await client.sendIgnoringError('STRU F');
            if (cfg.encoding === 'utf8') await client.sendIgnoringError('OPTS UTF8 ON');
            if (conn.mlst) await client.sendIgnoringError('OPTS MLST type;size;modify;unix.mode;unix.owner;unix.group;unix.ownername;unix.groupname;');
            // basic-ftp ignores a refused PROT P, which would send file data in the clear.
            if (cfg.encryption !== 'none') { await client.send('PBSZ 0'); await client.send('PROT P'); }
        } catch (e) {
            holders.delete(holder);
            client.close();
            throw e;
        }
        holders.delete(holder);
        if (gen !== generation) { client.close(); throw notConnected(); }
        return conn;
    }

    // --- the browse connection: one request at a time, in order ---

    function ensureBrowse() {
        if (browse.conn && !browse.conn.client.closed) return Promise.resolve(browse.conn);
        browse.conn = null;
        if (!browse.opening) {
            const gen = generation;
            browse.opening = openConn({}).then(conn => {
                browse.opening = null;
                if (gen !== generation) { conn.client.close(); throw notConnected(); }
                browse.conn = conn;
                emit();
                return conn;
            }, e => { browse.opening = null; throw e; });
        }
        return browse.opening;
    }

    function dropBrowse(conn) {
        if (browse.conn === conn) browse.conn = null;
        try { conn.client.close(); } catch (e) {}
    }

    function browseOp(fn, o) {
        return new Promise((resolve, reject) => {
            browse.queue.push(Object.assign({ fn, resolve, reject }, o));
            pumpBrowse();
        });
    }

    async function runBrowse(job) {
        if (job.keepalive && (!browse.conn || browse.conn.client.closed)) return null;
        let conn = await ensureBrowse();
        try { return await job.fn(conn.client, conn); }
        catch (e) {
            // A 421 reply means the command was refused unrun, so anything may be
            // repeated; after a dropped connection only a read is safe to repeat.
            const again = !job.once && !job.keepalive && (replyCode(e) === 421 || (job.idempotent && isConnectionLoss(e)));
            if (!again) throw e;
            dropBrowse(conn);
            conn = await ensureBrowse();
            return await job.fn(conn.client, conn);
        }
    }

    function pumpBrowse() {
        if (browse.running) return;
        const job = browse.queue.shift();
        if (!job) return scheduleKeepalive();
        browse.running = true;
        clearTimeout(browse.timer);
        runBrowse(job).then(job.resolve, job.reject).then(() => {
            browse.running = false;
            pumpBrowse();
        });
    }

    function scheduleKeepalive() {
        clearTimeout(browse.timer);
        if (!browse.conn || browse.conn.client.closed) return;
        browse.timer = unref(setTimeout(() => {
            if (browse.running || browse.queue.length) return;
            browseOp(c => c.send('NOOP'), { keepalive: true }).catch(() => {});
        }, keepaliveMs));
    }

    // o.paths: every path the request sends, screened before it is queued. A
    // refusal still answers asynchronously, as every other answer does.
    const call = (cb, fn, o, onError) => {
        const done = once(cb);
        const bad = badPath(o && o.paths);
        if (bad) return void Promise.resolve().then(() => done(bad, onError));
        browseOp(fn, o).then(v => done(null, v), e => done(normalise(e), onError));
    };

    // Each attempt queues on its own, so the backoff never holds the browse connection.
    function callWithRetry(label, cb, fn, paths) {
        const done = once(cb);
        const bad = badPath(paths);
        if (bad) return void Promise.resolve().then(() => done(bad));
        let n = 0;
        const attempt = () => {
            n++;
            browseOp(fn, {}).then(() => done(null), e => {
                e = normalise(e);
                if (RETRYABLE.has(e.code) && n < 4) {
                    errors.record('ftp.retry', e, label + ' attempt ' + n);
                    return unref(setTimeout(attempt, 250 * Math.pow(2, n - 1)));
                }
                done(e);
            });
        };
        attempt();
    }

    // A reply is an answer about p; anything else (a dropped connection) is a failure.
    const soft = e => { if (replyCode(e) === null) throw e; };

    // Paths are always absolute here, so leaving the browse connection in p is harmless.
    async function cdProbe(client, p) {
        try { await client.cd(p); return { isDir: true, size: 0, mtime: 0 }; }
        catch (e) { soft(e); return null; }
    }

    async function statOn(client, conn, p) {
        if (conn.mlst) {
            let st;
            try { st = parseMlst((await client.send('MLST ' + p)).message); }
            catch (e) { soft(e); return null; }
            if (!st || !st.isLink) return st;
            // A link's type says nothing about its target: read as a file, a
            // link to a folder opened in the editor and its RETR failed with
            // 550. CWD decides, as it does on a server without MLST.
            const dir = await cdProbe(client, p);
            return dir ? Object.assign(dir, { mtime: st.mtime }) : { isDir: false, size: st.size, mtime: st.mtime };
        }
        try {
            const size = await client.size(p);
            let mtime = 0;
            try { mtime = Math.floor((await client.lastMod(p)).getTime() / 1000) || 0; } catch (e) { soft(e); }
            return { isDir: false, size, mtime };
        } catch (e) { soft(e); }
        return cdProbe(client, p);
    }
    const missing = p => fail('ENOENT', 'No such file or directory: ' + p);

    // --- the transfer pool ---

    function removeConn(conn) {
        clearTimeout(conn.timer);
        pool.conns = pool.conns.filter(c => c !== conn);
        try { conn.client.close(); } catch (e) {}
    }

    function idle(conn) {
        clearTimeout(conn.timer);
        const since = Date.now();
        const tick = () => {
            if (conn.busy || conn.client.closed) return;
            if (Date.now() - since >= poolIdleMs) return removeConn(conn);
            conn.busy = true;
            conn.client.send('NOOP').catch(() => {}).then(() => {
                conn.busy = false;
                if (conn.client.closed) removeConn(conn);
                else conn.timer = unref(setTimeout(tick, keepaliveMs));
                pumpPool();
            });
        };
        conn.timer = unref(setTimeout(tick, Math.min(keepaliveMs, poolIdleMs)));
    }

    // A 421 or a "too many connections" 530 on an extra login, while the browse
    // connection is up, is the server's per-user limit, not a failure.
    function refusedExtra(e) {
        if (!browse.conn || browse.conn.client.closed) return false;
        const n = replyCode(e);
        return n === 421 || (n === 530 && /too many|limit|maximum|connections|sessions/i.test(e.message || ''));
    }

    function limitTo(n, e) {
        pool.max = Math.max(0, n);
        pool.limited = true;
        pool.reason = String((e && e.message) || 'The server refused another connection.');
        errors.record('ftp.pool', e, 'transfers limited to ' + pool.max);
        emit();
    }

    async function doTransfer(client, job) {
        const o = job.o;
        let total = 0;
        if (job.dir === 'down') {
            // No SIZE support only costs the percentage; a lost connection must still fail.
            try { total = await client.size(job.from); } catch (e) { if (replyCode(e) === null || replyCode(e) === 421) throw e; }
        } else {
            total = fs.statSync(job.from).size;
        }
        if (job.cancelled) return;
        client.trackProgress(info => {
            if (o.onProgress && !job.finished) o.onProgress(total ? Math.min(info.bytes, total) : info.bytes, total);
        });
        job.sent = true;
        try {
            if (job.dir === 'up') {
                // STOR truncates, so from here a cancel leaves a partial file behind.
                if (o.onWrite) o.onWrite();
                await client.uploadFrom(job.from, job.to);
            } else {
                await client.downloadTo(job.to, job.from);
            }
        } finally { client.trackProgress(); }
        if (o.onProgress && total && !job.finished) o.onProgress(total, total);
    }

    function runOn(conn, job) {
        conn.busy = true;
        clearTimeout(conn.timer);
        job.where = 'running'; job.conn = conn; job.started = true;
        const settle = e => {
            conn.busy = false;
            if (conn.client.closed) removeConn(conn); else idle(conn);
            // A pooled connection the server dropped while idle fails at the first
            // command; nothing was transferred yet, so run it once more on a fresh one.
            if (e && !job.cancelled && !job.sent && !job.retried && (replyCode(e) === 421 || isConnectionLoss(e))) {
                removeConn(conn);
                job.retried = true; job.where = 'queued'; job.conn = null;
                pool.queue.unshift(job);
                return pumpPool();
            }
            job.finish(job.cancelled ? null : e);
            pumpPool();
        };
        doTransfer(conn.client, job).then(() => settle(null), settle);
    }

    function openFor(job) {
        pool.opening++;
        job.where = 'connecting';
        const holder = {};
        job.holder = holder;
        openConn(holder).then(conn => {
            pool.opening--;
            if (job.cancelled) { conn.client.close(); job.finish(null); return pumpPool(); }
            pool.conns.push(conn);
            emit();
            runOn(conn, job);
        }, e => {
            pool.opening--;
            if (job.cancelled) { job.finish(null); return pumpPool(); }
            if (refusedExtra(e)) {
                limitTo(pool.conns.length + pool.opening, e);
                job.where = 'queued';
                pool.queue.unshift(job);
                return pumpPool();
            }
            job.finish(e);
            pumpPool();
        });
    }

    // With no transfer connection allowed, transfers queue behind browsing on the
    // one connection there is; cancelling one then closes that connection.
    function runShared(job) {
        job.where = 'queued';
        browseOp((client, conn) => {
            if (job.finished || job.cancelled) return null;
            job.where = 'running'; job.conn = conn; job.started = true;
            return doTransfer(client, job);
        }, { once: true }).then(() => job.finish(null), e => job.finish(job.cancelled ? null : e));
    }

    function pumpPool() {
        pool.conns.filter(c => !c.busy && c.client.closed).forEach(removeConn);
        while (pool.queue.length) {
            if (pool.max === 0) { runShared(pool.queue.shift()); continue; }
            const free = pool.conns.find(c => !c.busy && !c.client.closed);
            if (free) { runOn(free, pool.queue.shift()); continue; }
            if (pool.conns.length + pool.opening < pool.max) { openFor(pool.queue.shift()); continue; }
            break;
        }
    }

    function cancelJob(job) {
        if (job.cancelled || job.finished) return;
        job.cancelled = true;
        if (job.where === 'queued') {
            pool.queue = pool.queue.filter(j => j !== job);
            return job.finish(null);
        }
        // FTP has no abort that basic-ftp can send, so close this transfer's own
        // connection; the pool opens a fresh one for the next transfer.
        const client = job.where === 'connecting' ? job.holder && job.holder.client : job.conn && job.conn.client;
        if (job.conn && browse.conn === job.conn) browse.conn = null;
        try { if (client) client.close(); } catch (e) {}
        job.grace = unref(setTimeout(() => {
            if (job.finished) return;
            job.finish(null);
            if (job.o.onAbandon) job.o.onAbandon();
        }, CANCEL_GRACE_MS));
    }

    function transfer(dir, from, to, o, cb) {
        o = o || {};
        const done = once(cb);
        const signal = o.signal;
        const job = { dir, from, to, o, started: false, cancelled: false, finished: false, where: 'queued', conn: null, holder: null, grace: null };
        const onAbort = () => cancelJob(job);
        job.finish = e => {
            if (job.finished) return;
            job.finished = true;
            clearTimeout(job.grace);
            if (signal) signal.removeEventListener('abort', onAbort);
            done(e ? normalise(e) : null, { started: job.started });
        };
        if (signal) {
            if (signal.aborted) { job.cancelled = true; return job.finish(null); }
            signal.addEventListener('abort', onAbort);
        }
        // Only the remote side is sent over FTP; a local name is the disk's business.
        const bad = badPath([dir === 'down' ? from : to]);
        if (bad) return job.finish(bad);
        try { settings(); } catch (e) { return job.finish(e); }
        pool.queue.push(job);
        pumpPool();
    }

    function close() {
        generation++;
        const closed = notConnected();
        clearTimeout(browse.timer);
        browse.queue.splice(0).forEach(j => j.reject(closed));
        pool.queue.splice(0).forEach(j => j.finish(closed));
        if (browse.conn) dropBrowse(browse.conn);
        pool.conns.slice().forEach(removeConn);
        holders.forEach(h => { try { h.client.close(); } catch (e) {} });
        holders.clear();
        pool.max = poolSize; pool.limited = false; pool.reason = null;
    }

    const optsCb = (o, cb) => (typeof o === 'function' ? [{}, o] : [o || {}, cb]);
    const caps = { exclusiveCreate: false };
    // parallel: whether requests may be pipelined on one connection. FTP runs
    // one command per connection, so the generic layer must not burst.
    Object.defineProperty(caps, 'parallel', { enumerable: true, get: () => false });
    Object.defineProperty(caps, 'owner', { enumerable: true, get: () => sawOwner });
    Object.defineProperty(caps, 'transfers', { enumerable: true, get: () => pool.max });

    return {
        kind: 'ftp',
        caps,
        ready: cb => call(cb, () => null, { idempotent: true }),
        // p itself is never sent, but what it resolves to is the next request's path.
        realpath: (p, cb) => call(cb, async client => {
            p = String(p);
            let base = p.startsWith('/') ? '/' : await client.pwd();
            if (!base.startsWith('/')) base = '/' + base;
            const abs = posix.normalize(posix.join(base, p));
            return abs.length > 1 ? abs.replace(/\/+$/, '') : abs;
        }, { idempotent: true, paths: [p] }),
        list: (dir, cb) => call(cb, async client => {
            const entries = (await client.list(dir)).filter(f => f.name !== '.' && f.name !== '..').map(entryOf);
            if (entries.some(e => e.owner)) sawOwner = true;
            return entries;
        }, { idempotent: true, paths: [dir] }),
        // Errors come back alongside the null, as the SFTP provider does.
        stat: (p, cb) => call(cb, async (client, conn) => {
            const st = await statOn(client, conn, p);
            if (!st) throw missing(p);
            return st;
        }, { idempotent: true, paths: [p] }, null),
        mkdir: (p, cb) => call(cb, client => client.send('MKD ' + p).then(() => undefined), { paths: [p] }),
        rmdir: (p, cb) => call(cb, client => client.removeEmptyDir(p).then(() => undefined), { paths: [p] }),
        unlink: (p, o, cb) => {
            [o, cb] = optsCb(o, cb);
            if (o.retry) return callWithRetry('unlink ' + o.retry, cb, client => client.remove(p), [p]);
            call(cb, client => client.remove(p).then(() => undefined), { paths: [p] });
        },
        rename: (a, b, o, cb) => {
            [o, cb] = optsCb(o, cb);
            if (o.retry) return callWithRetry('rename ' + o.retry, cb, client => client.rename(a, b), [a, b]);
            call(cb, client => client.rename(a, b).then(() => undefined), { paths: [a, b] });
        },
        // FTP has no O_EXCL. Exclusive create checks first and then APPENDs nothing,
        // which creates the file but never truncates: if another client creates it
        // between the two, their contents survive and this reports success.
        createEmpty: (p, o, cb) => {
            [o, cb] = optsCb(o, cb);
            call(cb, async (client, conn) => {
                if (o.exclusive) {
                    if (await statOn(client, conn, p)) throw fail('EEXIST', 'A file named "' + posix.basename(p) + '" already exists.');
                    await client.appendFrom(Readable.from([]), p);
                } else {
                    await client.uploadFrom(Readable.from([]), p);
                }
            }, { paths: [p] });
        },
        download: (remote, local, o, cb) => transfer('down', remote, local, o, cb),
        upload: (local, remote, o, cb) => transfer('up', local, remote, o, cb),
        errCode,
        close,
        state,
        watch: fn => { watchers.add(fn); return () => watchers.delete(fn); },
        certificate: () => cert
    };
}

module.exports = { create, errCode, parseListDate, settingsOf };
