
const fs = require('fs');
const crypto = require('crypto');
const paths = require('./paths');
const safefile = require('./safefile');

// Trust-on-first-use host key store.
let store = null;
// Set when known_hosts.json existed but neither it nor its .bak could be read.
// Starting from an empty store then makes every pinned host look new, so the
// CHANGED warning can never fire; and the first remember() would overwrite the
// file, then on the next save the .bak. Nothing is written for the rest of the
// session, and the trust prompts say why.
let loadFailure = null;

function file() { return require('path').join(paths.getDataDir(), 'known_hosts.json'); }

// { store } when the file holds a usable object, { missing } when there is no
// file at all, { bad } for anything else: a read error or damaged JSON.
function readStore(f) {
    let text;
    try { text = fs.readFileSync(f, 'utf8'); }
    catch (e) { return e.code === 'ENOENT' ? { missing: true } : { bad: e }; }
    try {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return { store: parsed };
        return { bad: new Error('known_hosts.json does not hold a list of hosts') };
    } catch (e) { return { bad: e }; }
}

// Renamed, never deleted: the pins in it may still be recoverable by hand.
function setAside(f) {
    const to = f + '.corrupt-' + Date.now();
    try { fs.renameSync(f, to); return to; }
    catch (e) { require('./errors').record('hostkeys.setaside', e); return null; }
}

function load() {
    if (store) return store;
    const f = file();
    const main = readStore(f);
    if (main.store) return (store = main.store);
    const bak = readStore(f + '.bak');
    if (main.missing && bak.missing) return (store = {});
    if (bak.store) {
        // The damaged main file would otherwise be copied over this good .bak
        // by the very next save.
        if (main.bad) setAside(f);
        return (store = bak.store);
    }
    require('./errors').record('hostkeys.load', main.bad || bak.bad);
    loadFailure = { movedTo: main.bad ? setAside(f) : null };
    // A damaged .bak left in place would fail the same way on every launch;
    // kept aside too, the next launch starts clean.
    if (bak.bad) {
        const movedBak = setAside(f + '.bak');
        if (!loadFailure.movedTo) loadFailure.movedTo = movedBak;
    }
    return (store = {});
}

function persist() {
    load();
    if (loadFailure) return false;
    try { safefile.writeAtomic(file(), JSON.stringify(store, null, 2), { mode: 0o600 }); return true; }
    catch (e) { require('./errors').record('hostkeys.save', e); return false; }
}

// Added to every trust prompt while the store could not be read.
function loadFailureNote() {
    load();
    if (!loadFailure) return '';
    return '\n\nWARNING: SSHell could not read its list of trusted hosts (known_hosts.json), so it cannot ' +
        'tell whether this key has changed since you last connected.' +
        (loadFailure.movedTo ? ' The unreadable file was kept as:\n  ' + loadFailure.movedTo : '') +
        '\nAnything you trust now is remembered only until SSHell closes.';
}

const idFor = (host, port) => String(host).toLowerCase() + ':' + (port || 22);

// OpenSSH-style: SHA256:<base64 of the digest, padding stripped>.
function fingerprint(keyBlob) {
    return 'SHA256:' + crypto.createHash('sha256').update(keyBlob).digest('base64').replace(/=+$/, '');
}

// A host key blob is length-prefixed strings; the first is the algorithm name.
function algorithmOf(keyBlob) {
    try {
        if (!Buffer.isBuffer(keyBlob) || keyBlob.length < 8) return 'unknown';
        const len = keyBlob.readUInt32BE(0);
        if (len <= 0 || len > 64 || keyBlob.length < 4 + len) return 'unknown';
        const name = keyBlob.slice(4, 4 + len).toString('ascii');
        return /^[\x20-\x7e]+$/.test(name) ? name : 'unknown';
    } catch (e) { return 'unknown'; }
}

function isKnown(host, port) { return !!load()[idFor(host, port)]; }
function get(host, port) { return load()[idFor(host, port)] || null; }

function remember(host, port, keyBlob) {
    const s = load();
    s[idFor(host, port)] = {
        algorithm: algorithmOf(keyBlob),
        fingerprint: fingerprint(keyBlob),
        addedAt: new Date().toISOString()
    };
    persist();
}

function forget(host, port) {
    const s = load();
    delete s[idFor(host, port)];
    persist();
}

// ssh2 offers its host key algorithms in a fixed order, and the server picks
// the first one it also has. Only one key is pinned per host, so a server that
// later adds, say, an ed25519 key starts answering with that one and raises a
// false CHANGED alarm. Asking for the pinned type first avoids that. These are
// the ssh2 serverHostKey names that verify against each key type, best first;
// an RSA key signs under three of them.
const SIGNATURE_ALGORITHMS = Object.freeze({
    'ssh-ed25519': ['ssh-ed25519'],
    'ecdsa-sha2-nistp256': ['ecdsa-sha2-nistp256'],
    'ecdsa-sha2-nistp384': ['ecdsa-sha2-nistp384'],
    'ecdsa-sha2-nistp521': ['ecdsa-sha2-nistp521'],
    'ssh-rsa': ['rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa'],
    'ssh-dss': ['ssh-dss']
});

// Every serverHostKey name for the pinned key, best first, or null when the
// host is not pinned or its key type is not one ssh2 can negotiate.
function pinnedKeyAlgorithms(host, port) {
    const known = get(host, port);
    const list = known && Object.prototype.hasOwnProperty.call(SIGNATURE_ALGORITHMS, known.algorithm)
        ? SIGNATURE_ALGORITHMS[known.algorithm] : null;
    return list ? list.slice() : null;
}

// The single serverHostKey name to prefer for the pinned key, or null.
function pinnedKeyAlgorithm(host, port) {
    const list = pinnedKeyAlgorithms(host, port);
    return list ? list[0] : null;
}

// One prompt per host, port and key. The terminal and the SFTP transfer
// connection (or a bulk open) can verify the same new host at once; dialogs
// queue, so each used to get its own "first connection" prompt.
const pending = new Map();

// Called by ssh2 mid-handshake. Must eventually call verify(true|false); the
// connection is held open until it does.
function verify(host, port, keyBlob, verifyCb) {
    const errors = require('./errors');
    let fp, alg;
    try { fp = fingerprint(keyBlob); alg = algorithmOf(keyBlob); }
    catch (e) { errors.record('hostkeys.verify', e); return verifyCb(false); }

    const known = get(host, port);
    if (known && known.fingerprint === fp) return verifyCb(true);

    const key = idFor(host, port) + ' ' + fp;
    let answer = pending.get(key);
    if (!answer) {
        answer = askTrust(host, port, keyBlob, fp, alg);
        pending.set(key, answer);
        const done = () => { if (pending.get(key) === answer) pending.delete(key); };
        answer.then(done, done);
    }
    answer.then(ok => verifyCb(ok === true), e => { errors.record('hostkeys.prompt', e); verifyCb(false); });
}

// Resolves true once the user has trusted this key, and only then pins it.
function askTrust(host, port, keyBlob, fp, alg) {
    const dialog = require('./dialog');
    const known = get(host, port);
    const label = host + (port && port !== 22 ? ':' + port : '');
    const ask = known
        // Changed key. This is either a legitimate rebuild or an active
        // interception; refuse by default and make the user choose explicitly.
        ? dialog.confirm(
            'The host key for ' + label + ' has CHANGED.\n\n' +
            'Expected:\n  ' + known.fingerprint + '  (' + known.algorithm + ')\n' +
            'Received:\n  ' + fp + '  (' + alg + ')\n\n' +
            'This happens after a legitimate server rebuild — but it is also exactly what an ' +
            'interception attack looks like. If you were not expecting it, refuse: continuing ' +
            'sends your password to whoever is answering.',
            // Trusting must be the deliberate choice. Escape, the backdrop and
            // Cancel all resolve false, so anything except an explicit click
            // has to mean refuse — the opposite wiring silently pinned an
            // attacker's key whenever the user dismissed the warning.
            { danger: true, okLabel: 'Trust the new key', cancelLabel: 'Refuse (safe)', title: 'Host key changed' })
        : dialog.confirm(
            'First connection to ' + label + '.\n\n' +
            'Fingerprint:\n  ' + fp + '\n  (' + alg + ')\n\n' +
            'Check this against the fingerprint shown on the server before accepting. ' +
            'Once trusted, you will be warned if it ever changes.' + loadFailureNote(),
            // With the store unreadable this prompt stands in for the CHANGED
            // warning too, so a stray Enter must not accept it.
            { danger: !!loadFailure, okLabel: 'Trust and connect', cancelLabel: 'Cancel', title: loadFailure ? 'Cannot check this host' : 'Unknown host' });

    return Promise.resolve(ask).then(ok => {
        if (ok !== true) return false;
        // The prompt may have waited behind others in the dialog queue, and one
        // of them may have pinned a key for this host meanwhile. Pinning now
        // would replace that key without the CHANGED warning, so the question
        // is asked again against what is pinned now.
        const now = get(host, port);
        if (now && now.fingerprint === fp) return true;
        if ((now && now.fingerprint) !== (known && known.fingerprint)) return askTrust(host, port, keyBlob, fp, alg);
        remember(host, port, keyBlob);
        return true;
    });
}

// Server certificates (FTPS) share the file but not the key space: an SSH host
// key and a TLS certificate for the same host:port are different things, and
// an older build looking up host:port must never find a certificate there.
// Each protocol has its own prefix, so a certificate trusted for one service
// never vouches for another.
const CERT_SCHEMES = Object.freeze({ ftps: 21 });
function certScheme(scheme) {
    const s = scheme === undefined ? 'ftps' : scheme;
    // A typo must not quietly land in the FTPS key space.
    if (!Object.prototype.hasOwnProperty.call(CERT_SCHEMES, s)) throw new TypeError('unknown certificate scheme ' + String(s));
    return s;
}
const certIdFor = (host, port, scheme) => {
    const s = certScheme(scheme);
    return s + '://' + String(host).toLowerCase() + ':' + (port || CERT_SCHEMES[s]);
};
function getCert(host, port, scheme) { return load()[certIdFor(host, port, scheme)] || null; }
function forgetCert(host, port, scheme) { delete load()[certIdFor(host, port, scheme)]; persist(); }
function rememberCert(host, port, info, scheme) {
    load()[certIdFor(host, port, scheme)] = {
        kind: certScheme(scheme) + '-certificate',
        fingerprint: String(info.fingerprint256 || ''),
        subject: String(info.subject || '').slice(0, 300),
        issuer: String(info.issuer || '').slice(0, 300),
        validTo: String(info.valid_to || ''),
        addedAt: new Date().toISOString()
    };
    persist();
}

// The certificate text comes from the server, so it is bounded before it
// reaches a dialog.
const certLine = (k, v) => v ? '\n' + k + ': ' + String(v).slice(0, 200) : '';

// Asked before any credential is sent (by the FTP provider before USER/PASS),
// only for a certificate that does not chain to a trusted CA. Resolves true to
// trust it. Same rules as host keys: a known fingerprint passes, a changed one
// defaults to refusing. `scheme` is 'ftps', the default and only one.
function verifyCertificate(host, port, info, scheme) {
    const dialog = require('./dialog');
    const errors = require('./errors');
    const s = certScheme(scheme);
    const fp = String((info && info.fingerprint256) || '');
    if (!fp) return Promise.resolve(false);
    const known = getCert(host, port, s);
    const label = host + (port && port !== CERT_SCHEMES[s] ? ':' + port : '');
    if (known && known.fingerprint === fp) return Promise.resolve(true);
    const details = certLine('Subject', info.subject) + certLine('Issuer', info.issuer) +
        certLine('Valid until', info.valid_to) + certLine('Not trusted because', info.authorizationError);

    const ask = known
        ? dialog.confirm(
            'The TLS certificate for ' + label + ' has CHANGED.\n\n' +
            'Expected (SHA-256):\n  ' + known.fingerprint + '\n' +
            'Received (SHA-256):\n  ' + fp + '\n' + details + '\n\n' +
            'This happens when a server renews a self-signed certificate — but it is also exactly what an ' +
            'interception attack looks like. If you were not expecting it, refuse: continuing ' +
            'sends your password to whoever is answering.',
            { danger: true, okLabel: 'Trust the new certificate', cancelLabel: 'Refuse (safe)', title: 'Certificate changed' })
        : dialog.confirm(
            'First connection to ' + label + '.\n\n' +
            'Its certificate is not signed by an authority this computer trusts.\n\n' +
            'Fingerprint (SHA-256):\n  ' + fp + '\n' + details + '\n\n' +
            'Check this against the certificate on the server before accepting. ' +
            'Once trusted, you will be warned if it ever changes.' + loadFailureNote(),
            { danger: !!loadFailure, okLabel: 'Trust and connect', cancelLabel: 'Cancel', title: loadFailure ? 'Cannot check this certificate' : 'Unknown certificate' });

    return Promise.resolve(ask).then(ok => {
        if (ok !== true) return false;
        rememberCert(host, port, info, s);
        return true;
    }, e => { errors.record('hostkeys.cert', e); return false; });
}

module.exports = {
    verify, isKnown, get, forget, fingerprint, algorithmOf, pinnedKeyAlgorithm, pinnedKeyAlgorithms,
    verifyCertificate, getCert, forgetCert, certIdFor
};
