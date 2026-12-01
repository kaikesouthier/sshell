// The SFTP file-browser provider (interface: fsprovider.js). Everything that
// knows about ssh2 channels, requests and transfers lives here, so the pane in
// sftp.js can one day drive another protocol through the same calls.
const errors = require('./errors');
const xfer = require('./xfer');
const { pjoin } = require('./util');

const SFTP_OPEN_TIMEOUT = 20000;
// How long one request of a listing (opening the folder, one page, one link
// lookup) may go unanswered before the browse channel is given up on.
const LIST_STEP_TIMEOUT = 20000;
// Link targets are looked up a few at a time, so a folder of thousands of
// links (a /usr/lib) does not queue thousands of requests ahead of the user.
const LINK_STATS_IN_FLIGHT = 32;
// SSH_FX_EOF: the status a readdir answers with once the folder is exhausted.
const SSH_FX_EOF = 1;

function ensureSftp(tab, cb) {
    if (!tab || tab.closed || !tab.client || !tab.connected) return cb(new Error('Not connected. Open the session tab first.'));
    if (tab.sftp && !tab.sftp._sshellDead) return cb(null, tab.sftp);
    if (tab._sftpOpening) { (tab._sftpWaiters = tab._sftpWaiters || []).push(cb); return; }

    tab._sftpOpening = true;
    tab._sftpWaiters = [cb];
    let settled = false;

    const flush = (err, sftp) => {
        if (settled) return; settled = true;
        clearTimeout(tab._sftpOpenTimer); tab._sftpOpenTimer = null;
        tab._sftpOpening = false;
        const waiters = tab._sftpWaiters || []; tab._sftpWaiters = null;
        waiters.forEach(w => { try { w(err, sftp); } catch (e) { errors.record('sftp.waiter', e); } });
    };

    // If the transport dies mid-request, client.sftp() may never call back.
    tab._sftpOpenTimer = setTimeout(
        () => flush(new Error('Timed out opening an SFTP channel on this host.')),
        SFTP_OPEN_TIMEOUT
    );

    // Browsing (readdir/stat/mkdir/unlink/rename) is tiny and must feel instant,
    // so it rides the session's already-open connection rather than paying to
    // open — and wait on — a second SSH login. Only the heavy file transfers get
    // their own connection (see openTransferChannel), which is what actually
    // needs to stay off the interactive shell's pipe.
    try {
        tab.client.sftp((err, sftp) => {
            // The timeout already gave up on this one. Nothing will ever read
            // it, its unclaimed 'error' events would throw, and the server keeps
            // the session slot until the connection drops.
            if (settled) return discardChannel(err ? null : sftp);
            if (err) return flush(err);
            // The SFTP channel is an EventEmitter: an unclaimed 'error' throws.
            sftp.on('error', e => {
                sftp._sshellDead = true;
                if (tab.sftp === sftp) tab.sftp = null;
                errors.record('sftp.channel', e, tab.title);
            });
            sftp.on('close', () => {
                sftp._sshellDead = true;
                if (tab.sftp === sftp) tab.sftp = null;
            });
            tab.sftp = sftp;
            flush(null, sftp);
        });
    } catch (e) {
        flush(e);
    }
}

const RETRYABLE = new Set(['ETXTBSY', 'EBUSY', 'EAGAIN', 'EWOULDBLOCK']);

function errCode(e) {
    if (!e) return null;
    if (e.code && typeof e.code === 'string') return e.code;
    const m = /\b(ETXTBSY|EBUSY|EAGAIN|EACCES|EPERM|ENOSPC|EDQUOT|ENOENT|EISDIR|ENOTDIR|ENOTEMPTY)\b/.exec(e.message || '');
    return m ? m[1] : null;
}

// ETXTBSY / EBUSY mean the target is held open right now — a running binary on the remote side, an antivirus or editor on the local side.
function withRetry(label, attemptFn, cb, tries, isAlive) {
    const max = tries || 4;
    let n = 0;
    let done = false;
    const finish = e => { if (done) return; done = true; cb(e); };
    const run = () => {
        if (done) return;
        // The last backoff lands ~3.75s out; by then the tab may be gone and the captured handle dead.
        if (isAlive && !isAlive()) return finish(new Error('The connection was closed before the transfer finished.'));
        n++;
        let settled = false;
        try {
            attemptFn(err => {
                if (settled) return; settled = true;
                if (!err) return finish(null);
                const code = errCode(err);
                if (RETRYABLE.has(code) && n < max) {
                    errors.record('sftp.retry', err, label + ' attempt ' + n);
                    setTimeout(run, 250 * Math.pow(2, n - 1));
                    return;
                }
                if (code && !err.code) err.code = code;
                finish(err);
            });
        } catch (e) {
            if (settled) return; settled = true;
            finish(e);
        }
    };
    run();
}

const alive = tab => () => !!tab && !tab.closed && !!tab.client && tab.connected;

function parseEntry(item) {
    item = item || {};
    const a = item.attrs || {};
    const long = item.longname || '';
    const parts = long.trim().split(/\s+/);
    const perms = parts[0] || '';
    const type = a.mode ? (a.mode & 0o170000) : 0;
    const isDir = perms[0] === 'd' || type === 0o040000;
    // readdir describes a link itself, not what it points at; list() looks the
    // target up so a link to a folder opens as a folder.
    const isLink = perms[0] === 'l' || type === 0o120000;
    return {
        name: item.filename || '(unnamed)', isDir, isLink,
        size: a.size || 0, mtime: a.mtime || 0,
        access: perms || (isDir ? 'd????????' : '-????????'),
        owner: parts[2] || (a.uid != null ? String(a.uid) : '-'),
        group: parts[3] || (a.gid != null ? String(a.gid) : '-')
    };
}

// fastGet/fastPut have no abort hook, so each transfer gets its own SFTP
// channel: ending it aborts that transfer at the protocol level without
// disturbing the file browser or any other transfer on the same connection.
// On a dedicated connection nothing interactive is behind the queue, so the
// full ssh2 default is fine. When that connection could not be made and we are
// sharing the session's own transport, keep much less in flight or the terminal
// stops responding until the transfer ends.
const XFER_OWN = { concurrency: 64, chunkSize: 32768 };
const XFER_SHARED = { concurrency: 16, chunkSize: 32768 };
function xferOpts(ch, step) {
    return Object.assign({}, ch && ch._sshellXfer ? XFER_OWN : XFER_SHARED, { step });
}

// How long a cancel waits for the server to acknowledge the closed channel
// before the transfer is settled locally regardless.
const CANCEL_GRACE_MS = 3000;

// ssh2 only calls fastGet/fastPut back once the server answers. A request left
// pending when the socket dies, or issued on a channel that is already
// closing, is kept forever and never called back — so a transfer cut off by a
// dropped connection froze at its last percentage, and Cancel then left it on
// "cancelling…" for good. Settle the attempt from the channel's own close
// instead; the cancel watchdog covers a dead connection that never sends one.
// `owner` is the transfer job: its `cancelled` flag decides whether the close
// counts as a failure, and `settle` lets the watchdog force the attempt to finish.
function guardedAttempt(owner, ch, fn) {
    return done => {
        let called = false;
        const once = e => {
            if (called) return; called = true;
            try { ch.removeListener('close', onClose); } catch (err) {}
            if (owner.settle === once) owner.settle = null;
            done(e);
        };
        const onClose = () => once(owner.cancelled ? null : new Error('The connection was closed before the transfer finished.'));
        if (owner.cancelled) return once(null);
        owner.settle = once;
        try { ch.once('close', onClose); } catch (e) {}
        try { fn(once); } catch (e) { once(e); }
    };
}

function openTransferChannel(tab, cb) {
    if (!tab || tab.closed || !tab.client || !tab.connected) return cb(new Error('Not connected.'));
    let settled = false, timer = null;
    // The clock starts once a connection is chosen, not before. Choosing one
    // can mean waiting out a second login that fails and falls back to the
    // session's own connection (xfer.js bounds that wait itself); timing it
    // here too gave up on the transfer just before the fallback arrived.
    xfer.clientFor(tab, (cerr, client, dedicated) => {
        if (settled) return;
        if (cerr || !client) { settled = true; return cb(cerr || new Error('No connection available.')); }
        timer = setTimeout(() => {
            if (settled) return; settled = true;
            cb(new Error('Timed out opening a transfer channel on this host.'));
        }, SFTP_OPEN_TIMEOUT);
        try {
            client.sftp((err, ch) => {
                if (settled) return discardChannel(err ? null : ch);
                settled = true;
                clearTimeout(timer);
                if (err) return cb(err);
                // Transfers on their own connection can keep far more in flight,
                // because nothing they starve is interactive.
                ch._sshellXfer = dedicated;
                ch.on('error', e => errors.record('sftp.transfer', e, tab.title));
                cb(null, ch);
            });
        } catch (e) {
            if (settled) return;
            settled = true;
            clearTimeout(timer); cb(e);
        }
    });
}

// Tear down a channel nobody claimed. The listener matters: end() can emit
// 'error', and an unclaimed 'error' on an EventEmitter throws.
function discardChannel(ch) {
    if (!ch) return;
    try { ch.on('error', () => {}); } catch (e) {}
    closeChannel(ch);
}

function closeChannel(ch) {
    if (!ch) return;
    try { ch.end(); } catch (e) {}
    try { if (typeof ch.destroy === 'function') ch.destroy(); } catch (e) {}
}

// A browse channel that stopped answering is no use and still holds a session
// on the server. Drop it, so the next request opens a fresh one; anything else
// still waiting on it is answered with an error as it closes.
function retireBrowseChannel(tab, sftp) {
    sftp._sshellDead = true;
    if (tab && tab.sftp === sftp) tab.sftp = null;
    discardChannel(sftp);
}

function closeHandle(sftp, handle) {
    try { sftp.close(handle, () => {}); } catch (e) {}
}

// One folder, read page by page, with its links resolved. ssh2's own readdir
// runs to the end however long that takes and has no timeout, so a listing the
// user had already left kept paging in the background, and a server that went
// quiet held the browse channel for good. This one stops as soon as isStale()
// says the pane no longer wants it, closing the handle, and a request left
// unanswered past LIST_STEP_TIMEOUT retires the channel. Every reply re-arms
// the timer, so only silence trips it, never a big folder.
function readDir(tab, sftp, dir, isStale, cb) {
    const raw = [];
    let handle = null, settled = false, timer = null, entries = null;
    let links = null, next = 0, out = 0;
    const finish = (e, list) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (handle) closeHandle(sftp, handle);
        handle = null;
        cb(e, list);
    };
    const arm = () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
            retireBrowseChannel(tab, sftp);
            finish(new Error('The server stopped answering while listing ' + dir + '.'));
        }, LIST_STEP_TIMEOUT);
    };
    const abandoned = () => {
        if (!isStale || !isStale()) return false;
        const e = new Error('The listing of ' + dir + ' was superseded.');
        e.code = 'ECANCELED';
        finish(e);
        return true;
    };
    const page = () => {
        if (abandoned()) return;
        arm();
        try {
            sftp.readdir(handle, (e, list) => {
                if (settled) return;
                if (e && e.code === SSH_FX_EOF) return parsed();
                if (e) return finish(e);
                (list || []).forEach(it => raw.push(it));
                page();
            });
        } catch (e) { finish(e); }
    };
    const parsed = () => {
        closeHandle(sftp, handle);
        handle = null;
        try { entries = raw.map(parseEntry); }
        catch (pe) { errors.record('parseEntry', pe); entries = []; }
        resolveLinks();
    };
    // A link to a folder opens as one; a dangling link stays a plain entry.
    const resolveLinks = () => {
        if (settled || abandoned()) return;
        links = links || entries.filter(en => en.isLink);
        while (out < LINK_STATS_IN_FLIGHT && next < links.length) {
            const en = links[next++];
            out++;
            arm();
            try {
                sftp.stat(pjoin(dir, en.name), (e, attrs) => {
                    out--;
                    if (settled) return;
                    if (!e && attrs) {
                        if (typeof attrs.isDirectory === 'function' && attrs.isDirectory()) en.isDir = true;
                        // A download's progress is measured against the target.
                        else if (attrs.size != null) en.size = attrs.size;
                    }
                    resolveLinks();
                });
            } catch (e) { out--; }
        }
        if (out === 0 && next >= links.length) finish(null, entries);
    };

    arm();
    try {
        sftp.opendir(dir, (e, h) => {
            if (settled) { if (!e && h) closeHandle(sftp, h); return; }
            if (e) return finish(e);
            handle = h;
            page();
        });
    } catch (e) { finish(e); }
}

// posix-rename@openssh.com replaces the target in one step. ssh2 refuses it up
// front, before sending anything, when the server does not offer it, and the
// caller then takes the plain rename.
function posixRename(sftp, a, b, done) {
    try { sftp.ext_openssh_rename(a, b, done); return true; }
    catch (e) { return false; }
}

// Aborting maps onto the only abort ssh2 has: closing the transfer's own channel.
// onAbandon exists because with nothing in flight the callback can be a whole open timeout away.
function runTransfer(tab, dir, from, to, opts, cb) {
    const signal = opts.signal;
    const job = { cancelled: false, finished: false, started: false, settle: null, channel: null, _cancelTimer: null };

    const finish = e => {
        if (job.finished) return;
        job.finished = true;
        clearTimeout(job._cancelTimer); job._cancelTimer = null;
        if (signal) signal.removeEventListener('abort', onAbort);
        closeChannel(job.channel);
        job.channel = null;
        cb(e, { started: job.started });
    };
    const onAbort = () => {
        if (job.cancelled || job.finished) return;
        job.cancelled = true;
        closeChannel(job.channel);
        // fastGet/fastPut call back with an error once the server acknowledges
        // the close. A dead connection never acknowledges, so stop waiting.
        job._cancelTimer = setTimeout(() => {
            job._cancelTimer = null;
            if (job.settle) job.settle(null);
            else if (opts.onAbandon) opts.onAbandon();
        }, CANCEL_GRACE_MS);
    };
    if (signal) {
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort);
    }

    const step = (transferred, chunk, total) => { if (opts.onProgress) opts.onProgress(transferred, total); };
    openTransferChannel(tab, (err, ch) => {
        if (err) return finish(err);
        if (job.cancelled) { closeChannel(ch); return finish(null); }
        job.channel = ch;
        job.started = true;
        withRetry(opts.label || (dir + ' ' + from),
            guardedAttempt(job, ch, done => {
                if (dir === 'down') return ch.fastGet(from, to, xferOpts(ch, step), done);
                // fastPut truncates the target first, so from here a cancel
                // leaves a partial file behind where there was none.
                if (opts.onWrite) opts.onWrite();
                ch.fastPut(from, to, xferOpts(ch, step), done);
            }),
            finish, 4, alive(tab));
    });
}

// Settles a request exactly once, even if ssh2 throws before sending it.
function request(cb, fn) {
    let settled = false;
    const once = (e, v) => { if (settled) return; settled = true; cb(e, v); };
    try { fn(once); } catch (e) { once(e); }
}

// mode, uid and gid let a save-back give the replacement file the permissions
// and owner of the one it replaces.
function statOf(attrs) {
    const a = attrs || {};
    const isDir = typeof a.isDirectory === 'function' && a.isDirectory();
    return { isDir: !!isDir, size: a.size || 0, mtime: a.mtime || 0, mode: a.mode, uid: a.uid, gid: a.gid };
}

function create(tab) {
    const onSftp = (cb, fn) => ensureSftp(tab, (err, sftp) => {
        if (err) return cb(err);
        request(cb, done => fn(sftp, done));
    });
    const optsCb = (opts, cb) => (typeof opts === 'function' ? [{}, opts] : [opts || {}, cb]);

    return {
        caps: { parallel: true, owner: true, exclusiveCreate: true },
        ready: cb => ensureSftp(tab, err => cb(err || null)),
        realpath: (p, cb) => onSftp(cb, (sftp, done) => sftp.realpath(p, done)),
        // opts.isStale: asked between requests; true stops the listing early.
        list: (dir, opts, cb) => {
            [opts, cb] = optsCb(opts, cb);
            onSftp(cb, (sftp, done) => readDir(tab, sftp, dir, opts.isStale, done));
        },
        // Errors come back alongside the null: some callers treat any failure
        // as "missing", others show the server's own reason.
        stat: (p, cb) => onSftp(cb, (sftp, done) => sftp.stat(p, (e, attrs) => done(e || null, e ? null : statOf(attrs)))),
        mkdir: (p, cb) => onSftp(cb, (sftp, done) => sftp.mkdir(p, done)),
        rmdir: (p, cb) => onSftp(cb, (sftp, done) => sftp.rmdir(p, done)),
        unlink: (p, opts, cb) => {
            [opts, cb] = optsCb(opts, cb);
            onSftp(cb, (sftp, done) => (opts.retry
                ? withRetry('unlink ' + opts.retry, d => sftp.unlink(p, d), done)
                : sftp.unlink(p, done)));
        },
        // opts.overwrite: replace b in one step where the server can. Without
        // posix-rename, SFTP's own rename refuses an existing b, and the
        // caller decides what to do about that.
        rename: (a, b, opts, cb) => {
            [opts, cb] = optsCb(opts, cb);
            const go = (sftp, d) => { if (!(opts.overwrite && posixRename(sftp, a, b, d))) sftp.rename(a, b, d); };
            onSftp(cb, (sftp, done) => (opts.retry
                ? withRetry('rename ' + opts.retry, d => go(sftp, d), done)
                : go(sftp, done)));
        },
        chmod: (p, mode, cb) => onSftp(cb, (sftp, done) => sftp.chmod(p, mode, done)),
        chown: (p, uid, gid, cb) => onSftp(cb, (sftp, done) => sftp.chown(p, uid, gid, done)),
        createEmpty: (p, opts, cb) => {
            [opts, cb] = optsCb(opts, cb);
            onSftp(cb, (sftp, done) => sftp.open(p, opts.exclusive ? 'wx' : 'w', (e, h) => {
                if (e) return done(e);
                sftp.close(h, closeErr => {
                    if (closeErr) errors.record('sftp.close', closeErr);
                    done(null);
                });
            }));
        },
        download: (remote, local, opts, cb) => runTransfer(tab, 'down', remote, local, opts || {}, cb),
        upload: (local, remote, opts, cb) => runTransfer(tab, 'up', local, remote, opts || {}, cb),
        errCode,
        close: () => {
            xfer.closeFor(tab);
            if (tab && tab.sftp) closeChannel(tab.sftp);
        }
    };
}

module.exports = { create };
