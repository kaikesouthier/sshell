// Reads what a server said, for the three services the scanner can act on: an
// SSH identification string, an FTP 220 greeting and an HTTP reply. Each
// classifier returns { service, product?, version?, extra?,
//   next?: async (conn, res, ctx) } or null; next is a follow-up exchange on
// the same connection.

// Human-readable copy of raw bytes for the result's `banner`.
function printable(buf, max) {
    const s = buf.subarray(0, max || 512).toString('latin1').replace(/\r\n/g, '\n');
    return s.replace(/[\x00-\x08\x0b-\x1f\x7f-\xff]/g, c => '\\x' + c.charCodeAt(0).toString(16).padStart(2, '0'));
}

const text = buf => buf.toString('utf8');
const lines = s => s.split(/\r?\n/).filter(l => l.length);

// --- completion predicates -------------------------------------------------

// A reply made of 3-digit-code lines (FTP) is complete at "NNN text".
const replyComplete = buf => {
    const s = buf.toString('latin1');
    if (!/\n$/.test(s)) return false;
    const ls = lines(s);
    return /^\d{3}(?: |$)/.test(ls[ls.length - 1]);
};

function bannerComplete(buf) {
    const s = buf.toString('latin1');
    if (/^\d{3}[- ]/.test(s)) return replyComplete(buf);
    return /\n$/.test(s);
}

// --- SSH (RFC 4253 §4.2) ---------------------------------------------------

function ssh(buf, ctx, kind) {
    // The server may send other lines before its identification string, but
    // only in its own banner: in a reply to our probe (an HTTP page quoting a
    // banner, say) the identification string must be the first thing sent.
    const m = /^SSH-(\d+\.\d+)-(\S+)(?:[ \t]+([^\r\n]*))?\r?$/m.exec(text(buf).slice(0, 4096));
    if (!m || (kind === 'reply' && m.index !== 0)) return null;
    // "OpenSSH_9.6p1" names its software and version; anything else is shown whole.
    const pv = /^([A-Za-z][\w.]*?)[_-]v?(\d[\w.+~-]*)$/.exec(m[2]);
    return { service: 'ssh', product: pv ? pv[1] : m[2], version: pv ? pv[2] : null };
}

// --- FTP (RFC 959) -----------------------------------------------------------

// FTP and SMTP both greet with 220. The words settle it only when they point
// one way ("220 ftp.example.com ESMTP" names both); otherwise SYST asks.
const SMTP_WORDS = /\b(?:E?SMTP|mail|postfix|exim|sendmail|qmail|exchange|MTA)\b/i;
const FTP_WORDS = /\bFTP\b|FileZilla|vsFTPd|ProFTPD|Pure-FTPd|Serv-U|wu-ftpd/i;

const codeLines = s => lines(s).filter(l => /^\d{3}[ -]/.test(l));

async function command(conn, ctx, cmd) {
    conn.write(cmd + '\r\n');
    const b = await conn.read({ timeout: ctx.probeTimeout, complete: replyComplete, idle: ctx.idle });
    return b.toString('utf8');
}

async function confirmFtp(conn, res, ctx) {
    if (res.service !== 'ftp') {
        const m = /^(\d{3})[ -](.*)$/m.exec(await command(conn, ctx, 'SYST'));
        // 215 is SYST's answer, and "530 Please login" what many FTP servers
        // say to it before USER. Any other refusal only says the command is
        // unknown, which an SMTP relay says too; and a 530 carrying an RFC
        // 3463 status code ("530 5.7.0 ...") is SMTP's.
        if (m && (m[1] === '215' || (m[1] === '530' && !/^\s*[245]\.\d{1,3}\.\d{1,3}\b/.test(m[2])))) res.service = 'ftp';
    }
    if (res.service === 'ftp') conn.write('QUIT\r\n');
}

function ftp(buf) {
    const ls = codeLines(text(buf));
    if (!ls.length || !/^220/.test(ls[0])) return null;
    const words = ls.filter(l => /^220[ -]/.test(l)).map(l => l.slice(4)).join(' ');
    // An unconfirmed 220 is still an answer: nothing else will be asked.
    return { service: FTP_WORDS.test(words) && !SMTP_WORDS.test(words) ? 'ftp' : null, next: confirmFtp };
}

// --- HTTP (RFC 9112) ---------------------------------------------------------

function dechunk(b) {
    const parts = [];
    let i = 0;
    while (i < b.length) {
        const eol = b.indexOf('\r\n', i, 'latin1');
        if (eol < 0) break;
        const n = parseInt(b.toString('latin1', i, eol), 16);
        if (!(n > 0)) break;
        parts.push(b.subarray(eol + 2, Math.min(b.length, eol + 2 + n)));
        i = eol + 2 + n + 2;
    }
    return Buffer.concat(parts);
}

const decodeHtml = s => s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (m, e) => {
    const k = e.toLowerCase();
    const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
    if (named[k]) return named[k];
    const n = k[1] === 'x' ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10);
    return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
});

function parseHttp(buf) {
    const s = buf.toString('latin1');
    const m = /^HTTP\/\d(?:\.\d)? (\d{3})(?: [^\r\n]*)?\r?\n/.exec(s);
    if (!m) return null;
    const sep = /\r?\n\r?\n/.exec(s);
    const head = sep ? s.slice(0, sep.index) : s;
    const headers = {};
    for (const line of head.split(/\r?\n/).slice(1)) {
        const i = line.indexOf(':');
        if (i > 0) (headers[line.slice(0, i).trim().toLowerCase()] = headers[line.slice(0, i).trim().toLowerCase()] || []).push(line.slice(i + 1).trim());
    }
    const header = k => (headers[k] || [])[0] || null;
    let body = sep ? buf.subarray(sep.index + sep[0].length) : Buffer.alloc(0);
    if (/chunked/i.test((headers['transfer-encoding'] || []).join())) body = dechunk(body);
    const t = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(body.toString('utf8'));
    return { status: Number(m[1]), header, title: t ? decodeHtml(t[1]).replace(/\s+/g, ' ').trim().slice(0, 200) : null };
}

function httpComplete(buf) {
    const s = buf.toString('latin1');
    if (!/^HTTP\//.test(s)) return false;
    const sep = /\r?\n\r?\n/.exec(s);
    if (!sep) return false;
    const head = s.slice(0, sep.index);
    const bodyLen = buf.length - sep.index - sep[0].length;
    const cl = /^content-length:\s*(\d+)/im.exec(head);
    if (cl) return bodyLen >= Number(cl[1]);
    if (/^transfer-encoding:.*chunked/im.test(head)) return /\r\n0\r\n\r\n$/.test(s) || /^0\r\n\r\n$/.test(s.slice(sep.index + sep[0].length));
    // 1xx, 204 and 304 have no body.
    return /^HTTP\/\S+ (1\d\d|204|304)/.test(s);
}

function http(buf) {
    const h = parseHttp(buf);
    if (!h) return null;
    // Remote text becomes a product name: bound it like the title.
    const server = h.header('server') && h.header('server').slice(0, 200);
    return { service: 'http', product: server, extra: { status: h.status, server, title: h.title } };
}

// Tried, in order, on a spontaneous banner and on the reply to the HTTP
// probe. `kind` is 'reply' for what a server sent back to our request.
const CLASSIFIERS = [ssh, http, ftp];

function classify(buf, ctx, kind) {
    if (!buf || !buf.length) return null;
    for (const c of CLASSIFIERS) {
        const r = c(buf, ctx, kind);
        if (r) return r;
    }
    return null;
}

module.exports = { classify, printable, parseHttp, httpComplete, bannerComplete, ssh };
