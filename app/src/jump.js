// Jump hosts, as OpenSSH's ProxyJump: a saved SSH session can be set to
// connect through another saved SSH session. Every hop is a full SSH
// connection of its own — its own host-key check against its own host:port,
// its own login, its own questions — and the next hop, or the session itself,
// is reached through a direct-tcpip channel the hop before it opens, handed to
// ssh2 as the socket. The session's own host key is still checked against its
// own host:port, exactly as for a direct connection.
//
// The record field is optional and is the only one this feature adds:
//     jump: { sessionId: '<id of another saved SSH session>' }
// A session without a jump has no `jump` field at all, so it is saved exactly
// as before. Older builds (1.0 and 1.1) carry the field through loading and
// saving the vault untouched, but do not read it: they open such a session as
// a direct connection, which their host-key check still protects. (1.0's
// session editor rebuilds the record it saves, so editing the session there
// drops the field.)
//
// A jump that cannot be followed — its session deleted, no longer SSH, a loop,
// too long a chain, or a shape this build does not understand — is an error,
// never a quiet direct connection.
const S = require('./store');
const errors = require('./errors');

const MAX_HOPS = 5;
// Opening the channel to the next hop has no prompt behind it, so a hop that
// sits on the request is given up on rather than left "Connecting…" forever.
const FORWARD_TIMEOUT = 15000;

// Present at all, whatever its shape: only a missing field (or null) means
// "connect directly".
function configured(cfg) {
    return !!cfg && cfg.jump !== undefined && cfg.jump !== null;
}
function sessionIdOf(cfg) {
    const j = configured(cfg) ? cfg.jump : null;
    return j && typeof j === 'object' && typeof j.sessionId === 'string' ? j.sessionId : '';
}
// Names come from the vault (or an imported file), so they are bounded
// before they reach a message.
function nameOf(cfg) {
    return String((cfg && (cfg.label || cfg.host)) || 'a session').slice(0, 80);
}

// The jump sessions to dial before cfg, outermost (dialled first) first;
// [] for a direct connection. Throws an Error the user can act on.
function hopsFor(cfg, getSession) {
    const get = getSession || S.getSession;
    const hops = [];
    const seen = new Set([cfg && cfg.id]);
    let cur = cfg;
    while (configured(cur)) {
        const id = sessionIdOf(cur);
        if (!id) {
            throw new Error('"' + nameOf(cur) + '" is set to connect through a jump host in a way this version of SSHell does not understand. ' +
                'Edit it and choose the jump host again, or None to connect directly.');
        }
        const next = get(id);
        if (!next) {
            throw new Error('"' + nameOf(cur) + '" connects through a jump host session that no longer exists. ' +
                'Edit it and choose another, or None to connect directly.');
        }
        if (!S.isOpenable(next) || S.protocolOf(next) !== 'ssh') {
            throw new Error('"' + nameOf(cur) + '" connects through "' + nameOf(next) + '", which is not an SSH session. ' +
                'Edit it and choose an SSH session to connect through.');
        }
        if (seen.has(next.id)) {
            throw new Error('The jump hosts of "' + nameOf(cfg) + '" lead back to themselves through "' + nameOf(next) + '". ' +
                'Edit one of them to break the loop.');
        }
        if (hops.length >= MAX_HOPS) {
            throw new Error('"' + nameOf(cfg) + '" goes through more than ' + MAX_HOPS + ' jump hosts, which SSHell does not follow.');
        }
        seen.add(next.id);
        hops.unshift(next);
        cur = next;
    }
    return hops;
}

// True when cfg is the session `id`, or reaches it through its jump hosts.
// The editor uses it to leave out choices that would make a loop; a broken
// chain simply ends the walk.
function leadsTo(cfg, id, getSession) {
    if (!cfg || !id) return false;
    const get = getSession || S.getSession;
    const seen = new Set();
    let cur = cfg;
    for (let i = 0; cur && i <= MAX_HOPS + 1; i++) {
        if (cur.id === id) return true;
        if (seen.has(cur.id)) return false;
        seen.add(cur.id);
        const next = sessionIdOf(cur);
        cur = next ? get(next) : null;
    }
    return false;
}

function where(dest) { return dest.host + ':' + (dest.port || 22); }

// Says which hop failed. The ssh2 error level (client-authentication,
// client-timeout, …) is kept, so a caller can still tell a refused login from
// a network failure.
function hopError(hop, err) {
    const e = new Error('Could not reach jump host ' + nameOf(hop) + ': ' + errors.describe(err), { cause: err });
    if (err && err.level) e.level = err.level;
    e.jumpHost = nameOf(hop);
    return e;
}

function forwardError(hop, err, dest, next) {
    const transport = require('./transport');
    const code = transport.classifyForwardError(err);
    // What the server said, as OpenSSH puts strerror() of its own connect() there.
    const m = /^\(SSH\) Channel open failure: ?([\s\S]*)$/.exec((err && err.message) || '');
    const desc = m ? m[1].trim().slice(0, 200) : '';
    const to = next ? nameOf(next) + ' (' + where(dest) + ')' : where(dest);
    const why = code === transport.CODES.FORWARD_PROHIBITED ? 'it does not allow port forwarding (AllowTcpForwarding)'
        : code === transport.CODES.REFUSED ? 'the connection was refused'
        : code === transport.CODES.CONNECT_TIMEOUT ? 'it did not answer'
        : code === transport.CODES.UNREACHABLE ? 'it could not be reached' + (desc ? ' (' + desc + ')' : '')
        : (desc || (!m && err && err.message) || 'the tunnel could not be opened');
    const e = new Error('Jump host ' + nameOf(hop) + ' could not open a connection to ' + to + ': ' + why + '.', { cause: err });
    e.jumpHost = nameOf(hop);
    return e;
}

// Dials hops in order and calls back cb(err, sock): sock is a channel to
// target ({ host, port }) through the last hop, ready to be ssh2's `sock`.
// Returns the chain, whose close() ends every hop's connection; once closed
// (or failed) it never calls back again. The chain is the caller's to close:
// a tab closes it when it closes, reconnects or its connection ends.
//
// hooks (all optional):
//   interactive  hops may ask questions (keyboard-interactive); off for the
//                silent second connection SFTP transfers use
//   clock(limit, onExpire)  a pausable handshake clock (tabs.js handshakeClock);
//                without one ssh2's own readyTimeout applies
//   ask(state, hop, prompts, finish)  answers a hop's questions; `state` is one
//                object per hop and attempt (tabs.js answerAuthPrompts)
//   asking()     a question went up and waits on the user
function open(hops, target, hooks, cb) {
    const h = hooks || {};
    const { Client } = require('ssh2');
    const { buildConnectConfig } = require('./terminal');
    const chain = { hops: hops.slice(), clients: [], closed: false, close: null };
    let settled = false;

    chain.close = () => {
        if (chain.closed) return;
        chain.closed = true;
        settled = true;
        // Innermost first: each hop's connection runs inside the one before it.
        for (let i = chain.clients.length - 1; i >= 0; i--) {
            try { chain.clients[i].end(); } catch (e) {}
        }
    };
    const done = (err, sock) => {
        if (settled) return;
        settled = true;
        if (err) chain.close();
        cb(err, sock);
    };

    // Every hop's settings are read before anything is dialled, so a missing
    // key or agent is reported at once rather than after two logins.
    const configs = [];
    for (const hop of hops) {
        try { configs.push(buildConnectConfig(hop, { interactive: !!h.interactive })); }
        catch (e) { setImmediate(() => done(hopError(hop, e))); return chain; }
    }

    const step = (i, sock) => {
        if (chain.closed) return;
        const hop = hops[i], config = configs[i];
        const fail = err => done(hopError(hop, err));
        if (sock) config.sock = sock;
        const client = new Client();
        chain.clients.push(client);

        let clock = null;
        if (typeof h.clock === 'function') {
            clock = h.clock(config.readyTimeout || 15000, () => {
                const err = new Error('Timed out while waiting for handshake');
                err.level = 'client-timeout';
                fail(err);
            });
            config.readyTimeout = 0;
            const verify = config.hostVerifier;
            if (typeof verify === 'function') {
                config.hostVerifier = (keyBlob, vcb) => {
                    let answered = false;
                    clock.pause();
                    verify(keyBlob, ok => { answered = true; clock.resume(); vcb(ok); });
                    if (!answered && h.asking) h.asking();
                };
            }
        }
        const state = { title: nameOf(hop) };
        client.on('keyboard-interactive', (name, instructions, lang, prompts, finish) => {
            if (chain.closed || typeof h.ask !== 'function') return finish([]);
            if (clock) clock.pause();
            let answered = false;
            h.ask(state, hop, prompts, answers => { answered = true; if (clock) clock.resume(); finish(answers); });
            if (!answered && h.asking) h.asking();
        });
        client.on('ready', () => {
            if (clock) clock.stop();
            if (chain.closed) return;
            const next = i + 1 < hops.length ? hops[i + 1] : null;
            const dest = next ? { host: configs[i + 1].host, port: configs[i + 1].port } : { host: target.host, port: target.port || 22 };
            let answered = false;
            const timer = setTimeout(() => {
                if (answered) return;
                answered = true;
                const err = new Error('(SSH) Channel open failure: timed out');
                err.reason = 2;
                done(forwardError(hop, err, dest, next));
            }, FORWARD_TIMEOUT);
            try {
                client.forwardOut('127.0.0.1', 0, dest.host, dest.port, (err, ch) => {
                    if (ch) ch.on('error', e => errors.record('jump.channel', e, nameOf(hop)));
                    if (answered || chain.closed) { if (ch) { try { ch.destroy(); } catch (e) {} } return; }
                    answered = true;
                    clearTimeout(timer);
                    if (err) return done(forwardError(hop, err, dest, next));
                    if (next) step(i + 1, ch);
                    else done(null, ch);
                });
            } catch (e) { answered = true; clearTimeout(timer); fail(e); }
        });
        client.on('error', err => {
            if (clock) clock.stop();
            if (!settled) return fail(err);
            errors.record('jump', err, nameOf(hop));
        });
        client.on('close', () => {
            if (clock) clock.stop();
            if (!settled) fail(new Error('The connection closed before it was ready.'));
        });
        try { if (clock) clock.start(); client.connect(config); }
        catch (e) { if (clock) clock.stop(); fail(e); }
    };
    step(0, null);
    return chain;
}

// Lets go of the jump hosts a tab connected through, if any.
function release(tab) {
    const chain = tab && tab._jump;
    if (!chain) return;
    tab._jump = null;
    try { chain.close(); } catch (e) { errors.record('jump.release', e); }
}

module.exports = { configured, sessionIdOf, nameOf, hopsFor, leadsTo, open, release, MAX_HOPS, FORWARD_TIMEOUT };
