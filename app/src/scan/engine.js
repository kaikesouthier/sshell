// Identifies the service on one open TCP port, as far as the scanner can act
// on it: listen for a banner (SSH, FTP) -> try TLS and listen inside it
// (implicit FTPS) -> ask HTTP, inside TLS when the port spoke it. Every
// connection comes from `connect`, so the same engine runs through an SSH tunnel.
const net = require('net');
const { Conn } = require('./conn');
const cls = require('./classify');

const DEFAULTS = {
    concurrency: 32,
    connectTimeout: 3000,
    bannerTimeout: 2000,     // listen before sending anything
    tlsBannerTimeout: 500,   // listen inside a fresh TLS session (implicit FTPS)
    probeTimeout: 3000,      // the HTTP request, FTP's SYST, and each TLS handshake
    idle: 400,               // stop reading once data has arrived and then paused this long
    timeout: 20000           // whole identification, every step
};

const abortError = signal => (signal && signal.reason instanceof Error ? signal.reason : new DOMException('The operation was aborted', 'AbortError'));

function createLimiter(max) {
    let active = 0, peak = 0;
    const queue = [];
    const pump = () => {
        while (active < max && queue.length) {
            const job = queue.shift();
            active++;
            peak = Math.max(peak, active);
            job.start();
        }
    };
    return {
        run(fn, signal) {
            return new Promise((resolve, reject) => {
                if (signal && signal.aborted) return reject(abortError(signal));
                const onAbort = () => {
                    const i = queue.indexOf(job);
                    if (i >= 0) { queue.splice(i, 1); reject(abortError(signal)); }
                };
                const job = {
                    start: () => {
                        if (signal) signal.removeEventListener('abort', onAbort);
                        Promise.resolve().then(fn).then(resolve, reject).finally(() => { active--; pump(); });
                    }
                };
                if (signal) signal.addEventListener('abort', onAbort, { once: true });
                queue.push(job);
                pump();
            });
        },
        get active() { return active; },
        get queued() { return queue.length; },
        get peak() { return peak; }
    };
}

const stateFor = e => {
    const c = e && e.code;
    if (c === 'ECONNREFUSED' || c === 'ECONNRESET') return 'closed';
    if (c === 'ETIMEDOUT') return 'filtered';
    return 'error';
};

function blank(host, port) {
    return {
        host, port, state: 'open',
        service: null, product: null, version: null,
        tls: null, cert: null, banner: null,
        extra: {}, elapsed: 0, error: null
    };
}

async function openConn(ctx, tlsOpts) {
    const { signal } = ctx;
    if (signal && signal.aborted) throw abortError(signal);
    // A tunnelled connect (SSH forwardOut) may never settle; bound it like a socket connect.
    const stream = await new Promise((resolve, reject) => {
        let settled = false;
        const finish = (fn, v) => { if (settled) return; settled = true; clearTimeout(t); if (signal) signal.removeEventListener('abort', ab); fn(v); };
        const t = setTimeout(() => finish(reject, Object.assign(new Error('connect timed out'), { code: 'ETIMEDOUT' })), Math.max(1, Math.min(ctx.connectTimeout, ctx.left())));
        const ab = () => finish(reject, abortError(signal));
        if (signal) signal.addEventListener('abort', ab, { once: true });
        Promise.resolve().then(() => ctx.connect({ host: ctx.host, port: ctx.port })).then(s => {
            // Arrived after we gave up: close it rather than leak it.
            if (settled) { try { s && s.destroy(); } catch (e) {} return; }
            finish(resolve, s);
        }, e => finish(reject, e));
    });
    if (!stream) throw Object.assign(new Error('connect returned nothing'), { code: 'ECONNRESET' });
    stream.on('error', () => {});
    if (stream.connecting) {
        await new Promise((resolve, reject) => {
            const t = setTimeout(() => { cleanup(); stream.destroy(); reject(Object.assign(new Error('connect timed out'), { code: 'ETIMEDOUT' })); }, Math.max(1, Math.min(ctx.connectTimeout, ctx.left())));
            const ok = () => { cleanup(); resolve(); };
            const bad = e => { cleanup(); reject(e); };
            const ab = () => { cleanup(); stream.destroy(); reject(abortError(signal)); };
            const cleanup = () => {
                clearTimeout(t);
                stream.removeListener('connect', ok);
                stream.removeListener('error', bad);
                if (signal) signal.removeEventListener('abort', ab);
            };
            stream.once('connect', ok);
            stream.once('error', bad);
            if (signal) signal.addEventListener('abort', ab, { once: true });
        });
    }
    const conn = new Conn(stream);
    ctx.current = conn;
    if (tlsOpts) {
        try {
            await conn.startTls({ host: ctx.host, alpn: tlsOpts.alpn, timeout: Math.max(1, Math.min(ctx.probeTimeout, ctx.left())) });
        } catch (e) {
            await conn.close(true);
            throw e;
        }
    }
    return conn;
}

// Copies a classifier's verdict into the result, then runs its follow-up
// exchange (FTP's SYST) on the same connection.
async function adopt(res, r, conn, ctx) {
    for (const k of ['service', 'product', 'version']) if (r[k]) res[k] = r[k];
    Object.assign(res.extra, r.extra || {});
    if (r.next) {
        try { await r.next(conn, res, ctx); }
        catch (e) { if (ctx.signal && ctx.signal.aborted) throw abortError(ctx.signal); res.extra.followUpError = e.message; }
    }
}

// Classifiers read whatever the far end sent. One that trips over bytes it did
// not expect has simply not matched: its throw used to reject detect(), which
// promises to reject only on abort. What threw is kept in extra.parseErrors,
// so a parser bug still leaves a trace.
function safely(res, name, fn) {
    try { return fn() || null; }
    catch (e) {
        (res.extra.parseErrors = res.extra.parseErrors || []).push(name + ': ' + String((e && e.message) || e).slice(0, 200));
        return null;
    }
}

// GET / over HTTP/1.1; the Host header names the port unless it is the scheme's default.
function httpRequest(ctx) {
    const h = ctx.host.includes(':') ? '[' + ctx.host + ']' : ctx.host;
    const host = ctx.port === (ctx.tls ? 443 : 80) ? h : h + ':' + ctx.port;
    return Buffer.from('GET / HTTP/1.1\r\nHost: ' + host + '\r\nUser-Agent: SSHell-scan\r\nAccept: */*\r\nConnection: close\r\n\r\n', 'latin1');
}

async function run(host, port, o) {
    const started = Date.now();
    const deadline = started + o.timeout;
    const ctx = {
        host, port, connect: o.connect, signal: o.signal,
        connectTimeout: o.connectTimeout, idle: o.idle,
        // FTP's SYST reads this; a fixed value let a follow-up run past the
        // overall timeout.
        get probeTimeout() { return Math.max(1, Math.min(o.probeTimeout, deadline - Date.now())); },
        left: () => deadline - Date.now(), current: null, tls: false
    };
    const res = blank(host, port);
    const onAbort = () => { if (ctx.current) ctx.current.close(true); };
    if (o.signal) o.signal.addEventListener('abort', onAbort, { once: true });
    const checkAbort = () => { if (o.signal && o.signal.aborted) throw abortError(o.signal); };
    const budget = ms => Math.max(1, Math.min(ms, ctx.left()));
    const done = () => { res.elapsed = Date.now() - started; return res; };

    // Reads what `c` sends before it is asked anything, classifies it and
    // closes the connection. True when the server spoke: one that speaks first
    // is not waiting for TLS or a request, and SSH and FTP were read from what
    // it said.
    const listen = async (c, ms, what) => {
        const b = await c.read({ timeout: budget(ms), complete: cls.bannerComplete, idle: o.idle });
        checkAbort();
        if (b.length) {
            res.banner = cls.printable(b);
            const r = safely(res, what, () => cls.classify(b, ctx));
            if (r) await adopt(res, r, c, ctx);
        }
        await c.close();
        checkAbort();
        return b.length > 0;
    };

    try {
        // Step 1: connect and listen.
        let conn;
        try { conn = await openConn(ctx, null); }
        catch (e) {
            checkAbort();
            res.state = stateFor(e);
            res.error = e.code || e.message;
            return done();
        }
        if (await listen(conn, o.bannerTimeout, 'banner')) return done();

        // Step 2: a server that stayed silent may be waiting for a TLS ClientHello.
        if (ctx.left() > 0) {
            let t = null;
            try { t = await openConn(ctx, { alpn: ['h2', 'http/1.1'] }); }
            catch (e) { checkAbort(); }
            if (t) {
                ctx.tls = true;
                res.tls = t.tlsInfo;
                res.cert = t.cert;
                if (await listen(t, o.tlsBannerTimeout, 'tls banner')) return done();
            }
        }

        // Step 3: ask HTTP, on a connection of its own so the TLS attempt
        // cannot confuse it. Inside TLS it offers only HTTP/1.1, so an
        // h2-preferring server still answers GET.
        if (ctx.left() <= 0) { res.extra.timedOut = true; return done(); }
        let c;
        try { c = await openConn(ctx, ctx.tls ? { alpn: ['http/1.1'] } : null); }
        catch (e) { checkAbort(); return done(); }
        c.write(httpRequest(ctx));
        const b = await c.read({ timeout: budget(o.probeTimeout), complete: cls.httpComplete, idle: o.idle });
        checkAbort();
        if (b.length) {
            res.banner = cls.printable(b);
            // A banner that arrives only after our request went out is read here too.
            const r = safely(res, 'http reply', () => cls.classify(b, ctx, 'reply'));
            if (r) await adopt(res, r, c, ctx);
        }
        await c.close();
        checkAbort();
        return done();
    } finally {
        if (o.signal) o.signal.removeEventListener('abort', onAbort);
        if (ctx.current) await ctx.current.close(true);
    }
}

function createEngine(defaults) {
    const base = Object.assign({}, DEFAULTS, defaults || {});
    const limiter = createLimiter(base.concurrency);
    const connectDefault = opts => net.connect(opts);
    return {
        limiter,
        // Resolves with a result for open, closed and filtered ports alike;
        // rejects only when `signal` aborts.
        detect(host, port, opts) {
            const o = Object.assign({}, base, opts || {});
            o.connect = o.connect || connectDefault;
            return limiter.run(() => run(host, port, o), o.signal);
        }
    };
}

module.exports = { createEngine, DEFAULTS };
