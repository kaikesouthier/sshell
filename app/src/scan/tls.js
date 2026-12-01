// TLS for the scanner: wraps any connected Duplex (a socket, or an SSH
// forwardOut channel) and reports what the handshake revealed.
const tls = require('tls'), net = require('net'), crypto = require('crypto');

// SNI must not carry an IP literal (RFC 6066 §3).
const servername = host => (host && !net.isIP(host) ? host : undefined);

// OpenSSL (plain Node) refuses TLS 1.0/1.1 at its default security level even
// when minVersion allows them, and needs "@SECLEVEL=0". Electron's BoringSSL
// rejects that string outright (ERR_SSL_INVALID_COMMAND) but needs nothing
// extra, so the string is only used where the library accepts it.
let legacy;
function legacyCiphers() {
    if (legacy === undefined) {
        try { tls.createSecureContext({ ciphers: 'DEFAULT:@SECLEVEL=0' }); legacy = 'DEFAULT:@SECLEVEL=0'; }
        catch (e) { legacy = null; }
    }
    return legacy;
}

function wrap(duplex, { host, alpn, timeout }) {
    return new Promise((resolve, reject) => {
        // A scanner must see old servers too.
        const opts = { socket: duplex, rejectUnauthorized: false, minVersion: 'TLSv1' };
        if (legacyCiphers()) opts.ciphers = legacyCiphers();
        if (alpn && alpn.length) opts.ALPNProtocols = alpn;
        const sn = servername(host);
        if (sn) opts.servername = sn;
        let s, done = false;
        const fail = e => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            try { s.destroy(); } catch (x) {}
            reject(e);
        };
        const timer = setTimeout(() => fail(Object.assign(new Error('TLS handshake timed out'), { code: 'ETIMEDOUT' })), timeout);
        try { s = tls.connect(opts); } catch (e) { clearTimeout(timer); return reject(e); }
        s.on('error', fail);
        s.once('close', () => fail(Object.assign(new Error('closed during TLS handshake'), { code: 'ECONNRESET' })));
        s.once('secureConnect', () => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            resolve(s);
        });
    });
}

// "C=US\nO=Example\nCN=host" (certificate order) -> "CN=host,O=Example,C=US",
// the RFC 4514 order, most specific first, in which a DN is usually read.
const dnString = s => (s || '').split('\n').filter(Boolean).reverse().map(rdn => {
    const i = rdn.indexOf('=');
    return i < 0 ? rdn : rdn.slice(0, i) + '=' + rdn.slice(i + 1).replace(/([,+"\\<>;])/g, '\\$1');
}).join(',');

const dnField = (s, key) => {
    for (const line of (s || '').split('\n')) if (line.startsWith(key + '=')) return line.slice(key.length + 1);
    return null;
};

function sessionInfo(s) {
    const c = s.getCipher && s.getCipher();
    return { version: s.getProtocol ? s.getProtocol() : null, alpn: s.alpnProtocol || null, cipher: c ? c.name : null };
}

function certInfo(s) {
    let peer;
    try { peer = s.getPeerCertificate(); } catch (e) { return null; }
    if (!peer || !peer.raw) return null;
    let x;
    try { x = new crypto.X509Certificate(peer.raw); } catch (e) { return null; }
    let selfSigned = false;
    try { selfSigned = x.checkIssued(x) && x.verify(x.publicKey); } catch (e) {}
    const san = (x.subjectAltName || '').split(/,\s*(?=[A-Za-z][A-Za-z ]*:)/).map(v => v.trim()).filter(Boolean);
    const validTo = new Date(x.validTo), validFrom = new Date(x.validFrom);
    return {
        subject: dnString(x.subject),
        subjectCN: dnField(x.subject, 'CN'),
        san,
        issuer: dnString(x.issuer),
        issuerCN: dnField(x.issuer, 'CN'),
        validFrom: isNaN(validFrom) ? null : validFrom.toISOString(),
        validTo: isNaN(validTo) ? null : validTo.toISOString(),
        expired: !isNaN(validTo) && validTo.getTime() < Date.now(),
        selfSigned,
        fingerprint256: x.fingerprint256,
        serialNumber: x.serialNumber
    };
}

module.exports = { wrap, certInfo, sessionInfo, dnString, servername, legacyCiphers };
