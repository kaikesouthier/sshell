// One probe connection: buffers what the server sends and lets the engine wait
// for "enough" of it, with a hard timeout, an idle cut-off and early exit on close.
const tlsx = require('./tls');

class Conn {
    constructor(stream) {
        this.raw = stream;
        this.stream = stream;
        this.buf = Buffer.alloc(0);
        this.closed = false;
        this.error = null;
        this.lastData = 0;
        this.tlsInfo = null;
        this.cert = null;
        this._wake = null;
        this._onData = d => {
            this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : Buffer.from(d);
            this.lastData = Date.now();
            this._poke();
        };
        this._onEnd = () => { this.closed = true; this._poke(); };
        this._onClose = () => { this.closed = true; this._poke(); };
        this._onError = e => { this.error = this.error || e; this.closed = true; this._poke(); };
        this._attach(stream);
        // Errors after we detach (or after close) must never become unhandled.
        stream.on('error', () => {});
        // `closed` turns true as soon as destroy() has run, but a net.Socket
        // only emits 'close' once its handle is really shut; the event is
        // what close() waits for.
        this._rawClosed = false;
        stream.once('close', () => { this._rawClosed = true; });
    }

    _attach(s) {
        s.on('data', this._onData);
        s.on('end', this._onEnd);
        s.on('close', this._onClose);
        s.on('error', this._onError);
    }

    _detach(s) {
        s.removeListener('data', this._onData);
        s.removeListener('end', this._onEnd);
        s.removeListener('close', this._onClose);
        s.removeListener('error', this._onError);
    }

    _poke() {
        const w = this._wake;
        this._wake = null;
        if (w) w();
    }

    write(b) {
        if (this.closed) return false;
        try { this.stream.write(b); return true; } catch (e) { return false; }
    }

    // Resolves with everything received (and clears it) once `complete(buf)` is
    // true, the peer closes, `timeout` ms pass, or data has arrived and then
    // nothing more for `idle` ms.
    read({ timeout, complete, idle, max }) {
        const start = Date.now();
        max = max || 65536;
        // `complete` reads a header out of remote bytes, and check() runs from
        // the socket's 'data' event, where a throw would be uncaught. Bytes it
        // cannot even measure are not this protocol: stop waiting and let the
        // parser turn them down.
        const isComplete = () => { try { return !!complete(this.buf); } catch (e) { return true; } };
        return new Promise(resolve => {
            let timer = null;
            const check = () => {
                clearTimeout(timer);
                const now = Date.now();
                const full = this.buf.length >= max;
                const done = this.closed || full || (this.buf.length && complete && isComplete());
                const idleHit = this.buf.length && idle && now - this.lastData >= idle;
                if (done || idleHit || now - start >= timeout) {
                    const out = this.buf;
                    this.buf = Buffer.alloc(0);
                    return resolve(out);
                }
                let wait = timeout - (now - start);
                if (this.buf.length && idle) wait = Math.min(wait, idle - (now - this.lastData));
                timer = setTimeout(check, Math.max(1, wait));
                this._wake = check;
            };
            check();
        });
    }

    // Upgrades this connection in place, for a port that speaks TLS from the
    // first byte.
    async startTls({ host, alpn, timeout }) {
        const raw = this.stream;
        this._detach(raw);
        this.buf = Buffer.alloc(0);
        const s = await tlsx.wrap(raw, { host, alpn, timeout });
        this.stream = s;
        s.on('error', () => {});
        this._attach(s);
        this.tlsInfo = tlsx.sessionInfo(s);
        this.cert = tlsx.certInfo(s);
        return this;
    }

    // Waits for the transport to actually close, so a concurrency slot is only
    // released once its socket is gone. Unless forced, what we last wrote (a
    // polite QUIT) is flushed first: destroy() alone can drop it.
    close(force) {
        const raw = this.raw, stream = this.stream;
        this._poke();
        return new Promise(resolve => {
            let flush = null, t = null;
            const done = () => { clearTimeout(t); clearTimeout(flush); resolve(); };
            if (this._rawClosed) return done();
            raw.once('close', done);
            // Destroyed already (a failed TLS handshake does that) but not yet
            // closed: the event is only the handle shutting, so a short wait
            // covers it, and a transport that never emits 'close' costs little.
            t = setTimeout(done, raw.closed ? 200 : 1000);
            if (raw.closed) return;
            const kill = () => {
                try { if (stream !== raw) stream.destroy(); } catch (e) {}
                try { raw.destroy(); } catch (e) { done(); }
            };
            if (force || this.closed || !stream.writable) return kill();
            flush = setTimeout(kill, 200);
            try { stream.end(kill); } catch (e) { kill(); }
        });
    }
}

module.exports = { Conn };
