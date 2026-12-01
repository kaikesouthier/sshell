// One way to open a TCP stream to host:port, either from this machine or
// through a connected SSH tab (direct-tcpip). The ssh2 clients live in this
// renderer, so this module has to live here too, not in the main process.
const net = require('net');
const RT = require('./runtime');

const DEFAULT_TIMEOUT = 10000;
const MAX_TIMEOUT = 2 ** 31 - 1;

const CODES = Object.freeze({
    CONNECT_TIMEOUT: 'CONNECT_TIMEOUT',
    REFUSED: 'REFUSED',
    UNREACHABLE: 'UNREACHABLE',
    FORWARD_PROHIBITED: 'FORWARD_PROHIBITED',
    FORWARD_FAILED: 'FORWARD_FAILED',
    NOT_CONNECTED: 'NOT_CONNECTED',
    ABORTED: 'ABORTED'
});

// RFC 4254 §5.1 reason codes, as ssh2 puts them on err.reason.
const OPEN_FAILURE = Object.freeze({
    ADMINISTRATIVELY_PROHIBITED: 1,
    CONNECT_FAILED: 2,
    UNKNOWN_CHANNEL_TYPE: 3,
    RESOURCE_SHORTAGE: 4
});

class TransportError extends Error {
    constructor(code, message, cause, extra) {
        super(message, cause ? { cause } : undefined);
        this.name = 'TransportError';
        this.code = code;
        if (extra) Object.assign(this, extra);
    }
}

const REFUSED_ERRNO = new Set(['ECONNREFUSED']);
const TIMEOUT_ERRNO = new Set(['ETIMEDOUT']);

// Anything else a failed connect() can report means the target was not reached.
function classifyNetError(err) {
    const code = err && err.code;
    if (REFUSED_ERRNO.has(code)) return CODES.REFUSED;
    if (TIMEOUT_ERRNO.has(code)) return CODES.CONNECT_TIMEOUT;
    return CODES.UNREACHABLE;
}

// ssh2 reports a refused channel open as an Error whose `reason` is the numeric
// RFC 4254 code and whose message ends with the server's free-text description.
// OpenSSH puts strerror() of its own connect() there ("Connection refused");
// ssh2's own Server sends an empty description, so a bare CONNECT_FAILED is
// the target refusing as far as anyone can tell.
function classifyForwardError(err) {
    const reason = err && err.reason;
    const desc = forwardDescription(err);
    if (reason === OPEN_FAILURE.ADMINISTRATIVELY_PROHIBITED) return CODES.FORWARD_PROHIBITED;
    if (reason === OPEN_FAILURE.CONNECT_FAILED) {
        if (!desc || /refused/i.test(desc)) return CODES.REFUSED;
        if (/timed out/i.test(desc)) return CODES.CONNECT_TIMEOUT;
        if (/unreachable|no route|resolution|resolve|not known|nodename|getaddrinfo|host is down|network is down/i.test(desc)) return CODES.UNREACHABLE;
        return CODES.FORWARD_FAILED;
    }
    return CODES.FORWARD_FAILED;
}

function forwardDescription(err) {
    const m = /^\(SSH\) Channel open failure: ?([\s\S]*)$/.exec((err && err.message) || '');
    return m ? m[1].trim() : '';
}

function sshTab(tabId) {
    return RT.tabs.find(t => t.id === tabId && t.type === 'terminal') || null;
}
function usable(tab) {
    return !!(tab && !tab.closed && tab.connected && tab.client);
}

// What a "Scan from" or "Via SSH" picker can offer right now.
function sshRoutes() {
    return RT.tabs.filter(t => t.type === 'terminal' && usable(t))
        .map(t => ({ kind: 'ssh', tabId: t.id, title: t.title, configId: t.configId }));
}

// Forwarded channels per ssh2 client, so a tab going away can take its tunnels
// with it. client.end() alone leaves them open until the server answers.
// Keyed weakly, so the set goes with its client; nothing hooks the client's
// 'close', since ssh2 already closes every channel of a dropped connection.
const live = new WeakMap();

// Gone at the SSH level: we sent CLOSE (destroy), or the server did.
function finished(ch) {
    const out = ch.outgoing && ch.outgoing.state;
    return out === 'closing' || out === 'closed' || (ch.incoming && ch.incoming.state === 'closed');
}

function track(client, ch) {
    let set = live.get(client);
    if (!set) { set = new Set(); live.set(client, set); }
    // A channel the far end closed but nobody read is still here; let it go.
    for (const x of set) if (finished(x)) set.delete(x);
    set.add(ch);
    ch.once('close', () => set.delete(ch));
    // ssh2's destroy() only sends CLOSE, and a Channel emits 'close' once its
    // readable side has ended, which never happens if nobody reads it: the
    // scanner's open-then-destroy. Destroying means the data is unwanted, as
    // for a net.Socket, so drain it: 'close' then fires when the server
    // confirms, and the listener above drops it from the set.
    const destroy = ch.destroy;
    ch.destroy = function () {
        const r = destroy.apply(this, arguments);
        this.resume();
        return r;
    };
}

// Ends every tunnel still open on this client; returns how many it ended.
function closeStreamsOf(client) {
    const set = client && live.get(client);
    if (!set) return 0;
    live.delete(client);
    let n = 0;
    for (const ch of set) {
        if (finished(ch)) continue;
        n++;
        try { ch.destroy(); } catch (e) {}
    }
    set.clear();
    return n;
}

function where(target) { return target.host + ':' + target.port; }
function via(tab) { return tab ? ' via ' + (tab.title || 'SSH') : ''; }

function checkTarget(target) {
    const host = target && typeof target.host === 'string' ? target.host.trim() : '';
    const port = Number(target && target.port);
    if (!host) throw new TypeError('openStream: target.host is required');
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new TypeError('openStream: target.port must be 1-65535');
    return { host, port };
}

function abortError(signal, target, tab) {
    const cause = signal && signal.reason instanceof Error ? signal.reason : undefined;
    const e = new TransportError(CODES.ABORTED, 'Cancelled connecting to ' + where(target) + via(tab) + '.', cause);
    e.name = 'AbortError';
    return e;
}

// Resolves to a Duplex connected to target: a net.Socket for a direct route,
// an ssh2 Channel through a tab. The signal and timeout cover opening only;
// once resolved the stream is the caller's to read, destroy and listen on.
// A timeout or abort while sshd still holds the open rejects with
// err.settled, a promise that resolves once the server has answered it.
function openStream(target, route, opts) {
    return new Promise((resolve, reject) => {
        const o = opts || {};
        let tgt;
        try { tgt = checkTarget(target); } catch (e) { reject(e); return; }
        const r = route || { kind: 'direct' };
        if (r.kind !== 'direct' && r.kind !== 'ssh') { reject(new TypeError('openStream: unknown route kind ' + r.kind)); return; }
        const tab = r.kind === 'ssh' ? sshTab(r.tabId) : null;
        const signal = o.signal;
        // setTimeout turns anything past MAX_TIMEOUT into 1 ms, so a larger
        // value (Infinity included) means no timeout: only the signal ends the wait.
        const timeout = o.timeout > 0 ? o.timeout : DEFAULT_TIMEOUT;

        if (signal && signal.aborted) { reject(abortError(signal, tgt, tab)); return; }

        let settled = false, timer = null, cancel = () => {}, answered = null;
        const late = err => (answered ? Object.defineProperty(err, 'settled', { value: answered }) : err);
        const onAbort = () => { cancel(); finish(late(abortError(signal, tgt, tab))); };
        const finish = (err, stream) => {
            if (settled) return false;
            settled = true;
            clearTimeout(timer);
            if (signal) signal.removeEventListener('abort', onAbort);
            if (err) reject(err); else resolve(stream);
            return true;
        };
        if (timeout <= MAX_TIMEOUT) timer = setTimeout(() => {
            cancel();
            finish(late(new TransportError(CODES.CONNECT_TIMEOUT,
                where(tgt) + ' did not answer within ' + Math.round(timeout / 100) / 10 + ' s' + via(tab) + '.')));
        }, timeout);
        if (signal) signal.addEventListener('abort', onAbort, { once: true });

        if (r.kind === 'direct') openDirect(tgt, finish, c => { cancel = c; });
        else openForward(tgt, r, tab, o, finish, p => { answered = p; });
    });
}

function openDirect(tgt, finish, setCancel) {
    let sock;
    try { sock = net.connect({ host: tgt.host, port: tgt.port }); }
    catch (e) { finish(new TransportError(CODES.UNREACHABLE, where(tgt) + ' could not be reached: ' + e.message, e)); return; }
    setCancel(() => sock.destroy());
    const onError = e => {
        const code = classifyNetError(e);
        const msg = code === CODES.REFUSED ? where(tgt) + ' refused the connection.'
            : code === CODES.CONNECT_TIMEOUT ? where(tgt) + ' did not answer.'
            : where(tgt) + ' could not be reached: ' + e.message;
        sock.destroy();
        finish(new TransportError(code, msg, e));
    };
    sock.once('error', onError);
    sock.once('connect', () => {
        sock.removeListener('error', onError);
        // An unclaimed 'error' would take the renderer down; callers attach their own.
        sock.on('error', () => {});
        // Nothing can have settled first: a timeout or abort destroys the
        // socket before settling, and a destroyed socket never connects.
        finish(null, sock);
    });
}

function openForward(tgt, r, tab, o, finish, setAnswered) {
    const notConnected = cause => new TransportError(CODES.NOT_CONNECTED,
        'The SSH session' + (tab ? ' "' + tab.title + '"' : '') + ' is not connected.', cause, { tabId: r.tabId });
    if (!usable(tab)) { finish(notConnected()); return; }
    const client = tab.client;
    const stillOurs = () => usable(tab) && tab.client === client;
    let answer;
    setAnswered(new Promise(res => { answer = res; }));

    try {
        client.forwardOut(o.srcIP || '127.0.0.1', o.srcPort || 0, tgt.host, tgt.port, (err, ch) => {
            answer();
            if (err) {
                // A dropped connection fails every pending open with "No response from
                // server"; ssh2 emits the client's 'close' first, so the tab already says so.
                if (!stillOurs()) { finish(notConnected(err)); return; }
                const code = classifyForwardError(err);
                const desc = forwardDescription(err);
                const extra = { reason: err.reason, description: desc, tabId: r.tabId };
                const msg = code === CODES.FORWARD_PROHIBITED
                    ? '"' + tab.title + '" does not allow port forwarding (AllowTcpForwarding), so ' + where(tgt) + ' cannot be reached through it.'
                    : code === CODES.REFUSED ? where(tgt) + ' refused the connection' + via(tab) + '.'
                    : code === CODES.CONNECT_TIMEOUT ? where(tgt) + ' did not answer' + via(tab) + '.'
                    : code === CODES.UNREACHABLE ? where(tgt) + ' could not be reached' + via(tab) + (desc ? ': ' + desc : '.')
                    : '"' + tab.title + '" could not open a tunnel to ' + where(tgt) + (desc ? ': ' + desc : '.');
                finish(new TransportError(code, msg, err, extra));
                return;
            }
            ch.on('error', () => {});
            if (!stillOurs()) { closeChannel(ch); finish(notConnected()); return; }
            track(client, ch);
            // A channel open cannot be withdrawn once sent, so one that arrives
            // after a timeout or cancel is closed on arrival instead.
            if (!finish(null, ch)) closeChannel(ch);
        });
    } catch (e) {
        answer();
        finish(notConnected(e));
    }
}

function closeChannel(ch) {
    try { ch.destroy(); } catch (e) {}
}

module.exports = {
    openStream, sshRoutes, closeStreamsOf, classifyNetError, classifyForwardError,
    TransportError, CODES, OPEN_FAILURE, DEFAULT_TIMEOUT
};
