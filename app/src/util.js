
let idCounter = 1;

const $ = id => document.getElementById(id);

// Electron removed the non-standard File.path in v32; webUtils.getPathForFile is
// the replacement. Reading .path directly silently yields undefined, which made
// every picker and drop target look like it did nothing at all.
function filePath(file) {
    if (!file) return '';
    try {
        const { webUtils } = require('electron');
        if (webUtils && typeof webUtils.getPathForFile === 'function') {
            return webUtils.getPathForFile(file) || '';
        }
    } catch (e) {}
    return file.path || '';
}

function genId(prefix) { return prefix + '_' + Date.now().toString(36) + '_' + (idCounter++).toString(36); }

// Hoisted: this runs several times per rendered row, and the inline object
// literal allocated a fresh map for every escaped character.
const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
function escapeHtml(str) {
    return String(str).replace(/[&<>"']/g, c => HTML_ESCAPES[c]);
}

function humanBytes(n) {
    if (n === undefined || n === null) return '-';
    if (n < 1024) return n + ' B';
    const u = ['KB', 'MB', 'GB', 'TB']; let i = -1;
    do { n /= 1024; i++; } while (n >= 1024 && i < u.length - 1);
    return n.toFixed(n < 10 ? 1 : 0) + ' ' + u[i];
}

function fmtMtime(sec) {
    if (!sec) return '-';
    const d = new Date(sec * 1000);
    return d.toLocaleDateString([], { year: '2-digit', month: 'short', day: '2-digit' }) + ' ' +
        d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function pjoin(base, name) {
    if (name === '..') {
        if (base === '/' || !base) return '/';
        const p = base.replace(/\/+$/, '').split('/'); p.pop();
        return p.join('/') || '/';
    }
    if (!base) return '/' + name;
    return base.endsWith('/') ? base + name : base + '/' + name;
}
function pbase(p) { return p.replace(/\/+$/, '').split('/').pop() || p; }

function downloadText(name, text) {
    const blob = new Blob([text], { type: 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = name; document.body.appendChild(a); a.click();
    document.body.removeChild(a); setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// The window refuses every navigation and window.open, so a web link is handed
// to the system browser, and only a plain http(s) URL: anything else
// (file:, javascript:, a custom protocol handler) could run something locally.
function webUrl(scheme, host, port) {
    if (scheme !== 'http' && scheme !== 'https') return null;
    const h = String(host || '');
    if (!h || /[\s/?#@\\]/.test(h)) return null;
    const p = Number(port);
    if (!Number.isInteger(p) || p < 1 || p > 65535) return null;
    let u;
    try { u = new URL(scheme + '://' + (h.includes(':') ? '[' + h + ']' : h) + ':' + p + '/'); } catch (e) { return null; }
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) return null;
    return u.href;
}
function openWebUrl(url) {
    let u;
    try { u = new URL(url); } catch (e) { return false; }
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) return false;
    require('electron').shell.openExternal(u.href).catch(() => {});
    return true;
}

module.exports = { $, genId, escapeHtml, humanBytes, fmtMtime, pjoin, pbase, downloadText, filePath, webUrl, openWebUrl };
