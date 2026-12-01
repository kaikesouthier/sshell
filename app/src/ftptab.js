// The FTP / FTPS file browser: a full-width tab of its own (ROADMAP §5), one
// pane (D4). It keeps its own listing, sort and selection, because the sidebar
// pane is a single view that follows terminals; the file actions, transfer list
// and upload walk are the sidebar's own, from sftp.js, run against this tab's
// view. The connection is the FTP provider (ftpprovider.js), one per tab.
const { escapeHtml, fmtMtime, humanBytes, pjoin, filePath } = require('./util');
const S = require('./store');
const errors = require('./errors');
const dialog = require('./dialog');
const hostkeys = require('./hostkeys');
const { providerFor } = require('./fsprovider');

function sftpMod() { return require('./sftp'); }
function tabsMod() { return require('./tabs'); }

// Rows have one fixed height so only the ones in view are drawn: FTP buffers a
// whole listing, and a table of 2,000 rows took seconds to lay out.
const ROW_H = 26;
const OVERSCAN = 20;
// §5: Permissions and Owner only once there is room for them.
const WIDE_AT = 800;
const CACHE_MAX = 40;
const REFRESH_DEBOUNCE_MS = 120;
const SORT_KEYS = new Set(['name', 'size', 'mtime']);

const ICON = {
    up: 'M5 15l7-7 7 7',
    upload: 'M4 16v2a2 2 0 002 2h12a2 2 0 002-2v-2M7 9l5-5 5 5M12 4v12',
    download: 'M4 16v2a2 2 0 002 2h12a2 2 0 002-2v-2M7 11l5 5 5-5M12 4v12',
    newFile: 'M9 13h6m-3-3v6M4 4a1 1 0 011-1h9l6 6v11a1 1 0 01-1 1H5a1 1 0 01-1-1V4z',
    newFolder: 'M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2V7zM12 11v4m-2-2h4',
    refresh: 'M4 4v5h.6M20 20v-5h-.6M5 9a7 7 0 0111.6-3M19 15a7 7 0 01-11.6 3',
    trash: 'M19 7l-.87 12.14A2 2 0 0116.14 21H7.86a2 2 0 01-1.99-1.86L5 7m5 4v6m4-6v6M9 7V4a1 1 0 011-1h4a1 1 0 011 1v3m-9 0h14',
    x: 'M6 18L18 6M6 6l12 12',
    warn: 'M12 9v4m0 4h.01M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z'
};
const svg = (d, cls) => `<svg class="${cls || 'w-4 h-4'}" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="${d}"></path></svg>`;
const ICO = 'w-3.5 h-3.5 inline-block mr-1 -mt-0.5';
const DIR_ICON = `<svg class="${ICO} text-accent/80" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2V7z"></path></svg>`;
const UP_ICON = DIR_ICON.replace('text-accent/80', 'text-faint');
const FILE_ICON = `<svg class="${ICO} text-faint" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 4a1 1 0 011-1h9l6 6v11a1 1 0 01-1 1H5a1 1 0 01-1-1V4z"></path></svg>`;
const LINK_ICON = `<svg class="${ICO} text-faint" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M10 14a4 4 0 005.66 0l3-3a4 4 0 00-5.66-5.66l-1 1M14 10a4 4 0 00-5.66 0l-3 3a4 4 0 005.66 5.66l1-1"></path></svg>`;

function el(tag, cls, html) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (html != null) e.innerHTML = html;
    return e;
}
function tool(title, d) {
    const b = el('button', 'sftp-tool ft-lock', svg(d));
    b.title = title;
    b.setAttribute('aria-label', title);
    return b;
}

// --- what a session is, for the tab strip, the status bar and the sidebar ---

function describeSecurity(cfg) {
    if (S.isPlainFtp(cfg)) return 'Unencrypted FTP';
    return cfg && cfg.ftpEncryption === 'implicit' ? 'FTPS (implicit TLS)' : 'FTPS (explicit TLS)';
}
function hostLabel(cfg) {
    if (!cfg) return '';
    const p = Number(cfg.port);
    const dflt = S.protocolOf(cfg) === 'ftps' && cfg.ftpEncryption === 'implicit' ? 990 : 21;
    return (cfg.host || '') + (p && p !== dflt ? ':' + p : '');
}

function statusOf(tab) {
    const cfg = S.getSession(tab.configId) || {};
    const plain = S.isPlainFtp(cfg);
    if (tab.error) return { dot: 'bg-bad', text: 'Error: ' + String(tab.error).split('\n')[0] };
    if (!tab.connected) return { dot: 'bg-warn', text: 'Connecting — ' + hostLabel(cfg) + (plain ? ' · Unencrypted FTP' : '') };
    return { dot: plain ? 'bg-warn' : 'bg-ok', text: describeSecurity(cfg) + ' — ' + hostLabel(cfg) };
}

// --- building the view ---

function build(tab) {
    const root = el('div', 'term-view bg-bg flex flex-col min-h-0');
    root.style.display = 'none';
    document.getElementById('views').appendChild(root);
    tab.el = root;

    const els = { root };
    const head = el('div', 'ft-head shrink-0 px-2 py-2 border-b border-edge flex items-center gap-1.5 min-w-0');
    els.up = el('button', 'ft-lock shrink-0 w-7 h-7 rounded flex items-center justify-center text-muted hover:text-txt hover:bg-panel2', svg(ICON.up));
    els.up.title = 'Up one folder (Backspace)';
    els.up.setAttribute('aria-label', 'Up one folder');
    els.path = el('input', 'ft-lock flex-grow min-w-0 bg-panel2 border border-edge rounded-md px-2.5 py-1.5 text-xs font-mono text-txt placeholder-faint focus:outline-none focus:border-accent focus:ring-1 focus:ring-accent/50');
    els.path.type = 'text';
    els.path.placeholder = '/';
    els.path.setAttribute('aria-label', 'Folder path');
    // Fixed width: the timing changes on every listing and must not move the path box.
    els.stat = el('span', 'ft-stat shrink-0 w-28 truncate text-right text-[10px] font-mono text-faint');
    head.appendChild(els.up); head.appendChild(els.path); head.appendChild(els.stat);

    const bar = el('div', 'relative shrink-0 border-b border-edge');
    const tools = el('div', 'ft-tools px-2 py-1.5 flex items-center gap-1');
    els.upload = tool('Upload files', ICON.upload);
    els.newFile = tool('New file', ICON.newFile);
    els.newFolder = tool('New folder', ICON.newFolder);
    els.downloadTo = tool('Download selected files to…', ICON.download);
    els.refresh = tool('Refresh', ICON.refresh);
    els.refresh.classList.add('ml-auto');
    [els.upload, els.newFile, els.newFolder, els.downloadTo, els.refresh].forEach(b => tools.appendChild(b));
    els.selBar = el('div', 'hidden absolute inset-0 z-10 bg-panel2 px-2 py-1.5 flex items-center gap-1.5');
    els.selCount = el('span', 'text-[10px] font-semibold text-accent truncate flex-grow');
    els.selDownload = el('button', 'shrink-0 text-[10px] font-semibold px-2 py-1 rounded bg-accent hover:bg-accent-hover text-on-accent hover:text-on-accent-hover transition-colors whitespace-nowrap', 'Download to…');
    els.selDelete = el('button', 'shrink-0 w-6 h-6 rounded flex items-center justify-center text-faint hover:text-bad hover:bg-panel3 transition-colors', svg(ICON.trash, 'w-3.5 h-3.5'));
    els.selDelete.title = 'Delete selection (Delete)';
    els.selClear = el('button', 'shrink-0 w-6 h-6 rounded flex items-center justify-center text-faint hover:text-txt hover:bg-panel3 transition-colors', svg(ICON.x, 'w-3.5 h-3.5'));
    els.selClear.title = 'Clear selection (Esc)';
    [els.selCount, els.selDownload, els.selDelete, els.selClear].forEach(b => els.selBar.appendChild(b));
    bar.appendChild(tools); bar.appendChild(els.selBar);

    // The drop hint sits outside the scroller, so it covers the pane however
    // far the list is scrolled.
    const area = el('div', 'relative flex-grow min-h-0 flex flex-col');
    els.scroll = el('div', 'ft-scroll flex-grow overflow-auto min-h-0 focus:outline-none');
    els.scroll.tabIndex = 0;
    els.scroll.setAttribute('aria-label', 'Files');
    els.body = el('div', 'ft-body min-h-full');
    els.scroll.appendChild(els.body);
    els.hint = el('div', 'hidden absolute inset-0 z-10 bg-accent/10 border-2 border-dashed border-accent m-1 rounded-lg flex items-center justify-center text-accent text-sm font-semibold pointer-events-none', 'Drop files to upload');
    area.appendChild(els.scroll); area.appendChild(els.hint);

    els.xfer = el('div', 'hidden shrink-0 border-t border-edge max-h-44 overflow-y-auto');
    const xhead = el('div', 'px-3 py-1.5 flex items-center justify-between bg-panel2 sticky top-0',
        '<span class="text-[10px] font-semibold tracking-widest text-faint uppercase">Transfers</span>');
    const xright = el('span', 'flex items-center gap-2');
    els.xferSummary = el('span', 'text-[10px] text-muted font-mono');
    els.xferCancelAll = el('button', 'hidden text-[10px] text-faint hover:text-bad transition-colors', 'Cancel all');
    els.xferCancelAll.title = 'Cancel all active transfers';
    xright.appendChild(els.xferSummary); xright.appendChild(els.xferCancelAll); xhead.appendChild(xright);
    els.xferList = el('div', 'p-1.5 space-y-1');
    els.xfer.appendChild(xhead); els.xfer.appendChild(els.xferList);

    els.picker = el('input', 'hidden');
    els.picker.type = 'file';
    els.picker.multiple = true;

    [head, bar, area, els.xfer, els.picker].forEach(x => root.appendChild(x));

    const st = {
        cwd: null, entries: [], sorted: [], display: [], loading: false, error: null, phase: 'connecting',
        sortKey: 'name', sortDir: 1, reqSeq: 0, selected: new Set(), anchor: null, cursor: -1,
        byName: new Map(), cache: new Map(), wide: null, first: -1, last: -1, rowH: ROW_H, headH: 0
    };
    try {
        const s = require('./config').data.sftpSort;
        if (s && SORT_KEYS.has(s.key)) { st.sortKey = s.key; st.sortDir = s.dir === -1 ? -1 : 1; }
    } catch (e) {}

    const v = makeView(tab, st, els);
    tab.fileView = v;
    install(v);
    return v;
}

// The view the shared file actions in sftp.js work through (see PANE there).
function makeView(tab, st, els) {
    const v = {
        tab: () => (tab.closed ? null : tab),
        cwd: () => st.cwd,
        busy: () => st.loading,
        setBusy: on => setBusy(v, on),
        showLoader: () => showLoader(v, 'Working…'),
        redraw: () => render(v),
        refresh: () => scheduleRefresh(v),
        selected: () => st.sorted.filter(e => st.selected.has(e.name)),
        clearSelection: r => clearSelection(v, r),
        list: dir => list(v, dir),
        renderTransfers: shown => renderTransfers(v, shown),
        // For tests and the error panel's buttons.
        retry: () => retry(v),
        open: entry => openEntry(v, entry),
        state: st, els, tabRef: tab
    };
    return v;
}

// --- connecting and listing ---

function fsp(v) { return providerFor(v.tabRef); }

function start(tab) {
    const v = tab.fileView;
    if (!v || tab.closed) return;
    const cfg = S.getSession(tab.configId);
    // Asked by the provider before any credential is sent, for a certificate
    // that does not chain to a trusted CA; read again at every login.
    tab.ftpOpts = Object.assign({}, tab.ftpOpts, {
        verifyCert: info => hostkeys.verifyCertificate(info.host, info.port, info)
    });
    if (!v.unwatch && typeof fsp(v).watch === 'function') {
        v.unwatch = fsp(v).watch(() => { if (!tab.closed) sftpMod().renderTransfers(); });
    }
    const st = v.state;
    const req = ++st.reqSeq;
    const stale = () => req !== st.reqSeq || tab.closed;
    st.phase = 'connecting';
    tab.error = null;
    setBusy(v, true);
    showLoader(v, 'Connecting to ' + hostLabel(cfg) + '…');
    chrome(tab);
    fsp(v).ready(err => {
        if (stale()) return;
        if (err) return connectFailed(v, err);
        tab.connected = true;
        tab.error = null;
        chrome(tab);
        if (st.cwd) return list(v, st.cwd);
        fsp(v).realpath('.', (e, abs) => {
            if (stale()) return;
            list(v, e || !abs ? '/' : abs);
        });
    });
}

function connectFailed(v, err) {
    const tab = v.tabRef, st = v.state;
    tab.connected = false;
    tab.error = errors.describe(err);
    st.phase = 'error';
    setBusy(v, false);
    chrome(tab);
    const cfg = S.getSession(tab.configId) || {};
    // A session saved without its password asks for it, once per attempt,
    // rather than failing the same way on every retry.
    if (fsp(v).errCode(err) === 'EAUTH' && cfg.username && !cfg.password && !(tab.ftpOpts && tab.ftpOpts.password) && !v.askedPassword) {
        v.askedPassword = true;
        return require('./modal').askInput({
            title: 'Password for ' + (cfg.label || cfg.host || ''),
            message: cfg.username + '@' + hostLabel(cfg), okLabel: 'Connect',
            fields: [{ key: 'password', label: 'Password', type: 'password' }]
        }).then(r => {
            if (tab.closed) return;
            if (!r) return showError(v, 'Could not connect to ' + hostLabel(cfg) + '\n\n' + tab.error, 'connect');
            tab.ftpOpts = Object.assign({}, tab.ftpOpts, { password: r.password || '' });
            start(tab);
        }, e => { errors.record('ftp.password', e); showError(v, tab.error, 'connect'); });
    }
    showError(v, 'Could not connect to ' + hostLabel(cfg) + '\n\n' + tab.error, 'connect');
}

function list(v, dir) {
    const tab = v.tabRef, st = v.state;
    if (tab.closed || !dir) return;
    const previous = st.cwd;
    const startedAt = Date.now();
    // A slow listing that lands after a newer one must not overwrite it.
    const req = ++st.reqSeq;
    const stale = () => req !== st.reqSeq || tab.closed;
    st.error = null;
    v.els.path.value = dir;
    const cached = st.cache.get(dir);
    if (cached) {
        adopt(v, dir, cached, previous);
        setBusy(v, false);
        render(v);
    } else {
        setBusy(v, true);
        showLoader(v, 'Loading…');
    }
    fsp(v).list(dir, (e, entries) => {
        if (stale()) return;
        if (e) {
            st.cache.delete(dir);
            setBusy(v, false);
            // A dropped connection is the tab's state too, not just this folder's.
            if (['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTCONN', 'ECERT', 'EAUTH'].includes(fsp(v).errCode(e))) {
                tab.connected = false; tab.error = errors.describe(e); chrome(tab);
            }
            return showError(v, 'Cannot open ' + dir + '\n\n' + describeListError(e, fsp(v).errCode(e)), 'list', dir);
        }
        if (!tab.connected || tab.error) { tab.connected = true; tab.error = null; chrome(tab); }
        st.cache.delete(dir);
        st.cache.set(dir, entries);
        while (st.cache.size > CACHE_MAX) st.cache.delete(st.cache.keys().next().value);
        adopt(v, dir, entries, cached ? dir : previous);
        setBusy(v, false);
        render(v);
        const ms = Date.now() - startedAt;
        v.els.stat.textContent = entries.length + ' item' + (entries.length === 1 ? '' : 's') + ' · ' + (ms >= 1000 ? (ms / 1000).toFixed(1) + 's' : ms + 'ms');
    });
}

function adopt(v, dir, entries, previous) {
    const st = v.state;
    if (dir !== previous) {
        st.selected.clear(); st.anchor = null; st.cursor = -1;
        v.els.scroll.scrollTop = 0;
    }
    st.cwd = dir;
    st.phase = 'listing';
    st.entries = entries;
    sortEntries(v);
}

function scheduleRefresh(v) {
    const st = v.state;
    // An upload of a folder finishes file by file; one listing covers a burst.
    if (st.refreshTimer) return;
    st.refreshTimer = setTimeout(() => {
        st.refreshTimer = null;
        if (v.tabRef.closed || !st.cwd) return;
        st.cache.delete(st.cwd);
        list(v, st.cwd);
    }, REFRESH_DEBOUNCE_MS);
}

function retry(v) {
    const st = v.state;
    if (st.phase === 'connect' || !v.tabRef.connected) {
        v.askedPassword = false;
        return start(v.tabRef);
    }
    list(v, st.retryDir || st.cwd || '/');
}

// --- drawing ---

function setBusy(v, on) {
    v.state.loading = on;
    v.els.root.classList.toggle('sftp-busy', !!on);
}

function showLoader(v, text) {
    v.state.first = v.state.last = -1;
    v.els.body.innerHTML = `<div class="flex flex-col items-center justify-center gap-3 py-12 text-faint"><div class="spinner"></div><span class="text-xs">${escapeHtml(text)}</span></div>`;
    updateSelectionBar(v);
}

// The shared hints are about changing files: EACCES says "write access", which
// misreads a folder the user may not list.
const LIST_HINTS = {
    EACCES: 'Your user may not be allowed to open this folder.',
    ENOENT: 'That folder does not exist, or no longer does.'
};
function describeListError(e, code) {
    const hint = LIST_HINTS[code];
    return hint ? String((e && e.message) || e) + '\n\n' + hint : errors.describe(e);
}

// The buttons come straight after the headline: at the minimum window with the
// sidebar and status bar maxed the list area is ~160px tall, and Retry below a
// long server message needed scrolling to reach.
function showError(v, msg, kind, dir) {
    const st = v.state;
    st.error = msg;
    st.phase = kind === 'connect' ? 'connect' : 'error';
    st.retryDir = dir || null;
    st.first = st.last = -1;
    const cut = String(msg).indexOf('\n\n');
    const head = cut < 0 ? String(msg) : String(msg).slice(0, cut);
    const detail = cut < 0 ? '' : String(msg).slice(cut + 2);
    v.els.body.innerHTML = `
        <div class="ft-error flex flex-col items-center gap-2 py-4 px-4 text-center">
            <div class="flex items-center gap-1.5 text-xs font-semibold text-bad max-w-[420px] min-w-0">${svg(ICON.warn, 'w-4 h-4 shrink-0')}<span class="break-words">${escapeHtml(head)}</span></div>
            <div class="flex items-center gap-2">
                <button data-act="retry" class="bg-accent hover:bg-accent-hover text-on-accent hover:text-on-accent-hover text-xs font-semibold px-4 py-1.5 rounded-md transition-colors">Retry</button>
                ${kind === 'connect' ? '<button data-act="edit" class="text-xs font-medium text-muted hover:text-txt px-4 py-1.5 rounded-md transition-colors">Edit session…</button>' : ''}
            </div>
            ${detail ? `<div class="text-[11px] text-bad whitespace-pre-line break-words max-w-[420px]">${escapeHtml(detail)}</div>` : ''}
        </div>`;
    updateSelectionBar(v);
}

function compare(st) {
    return (a, b) => {
        if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
        let r;
        if (st.sortKey === 'size') r = a.size - b.size;
        else if (st.sortKey === 'mtime') r = a.mtime - b.mtime;
        else r = a.name.localeCompare(b.name);
        return r * st.sortDir;
    };
}

// Sorted once per listing or sort change, never per scroll.
function sortEntries(v) {
    const st = v.state;
    st.sorted = st.entries.slice().sort(compare(st));
    st.byName = new Map(st.sorted.map(e => [e.name, e]));
    st.display = (st.cwd && st.cwd !== '/' ? [{ name: '..', isDir: true, up: true, size: 0, mtime: 0 }] : []).concat(st.sorted);
    st.selected.forEach(n => { if (!st.byName.has(n)) st.selected.delete(n); });
}

function columns(wide) {
    const cols = [
        { key: 'name', label: 'Name', sort: 'name', width: null },
        { key: 'size', label: 'Size', sort: 'size', width: 84, cls: 'text-right' },
        { key: 'mtime', label: 'Modified', sort: 'mtime', width: 152 }
    ];
    if (wide) cols.push({ key: 'access', label: 'Permissions', width: 100 }, { key: 'owner', label: 'Owner', width: 128 });
    return cols;
}

function isWide(v) { return (v.els.scroll.clientWidth || 0) >= WIDE_AT; }

function render(v) {
    const st = v.state;
    if (st.phase !== 'listing') return;
    st.wide = isWide(v);
    const cols = columns(st.wide);
    const arrow = k => (st.sortKey === k ? (st.sortDir === 1 ? ' ▲' : ' ▼') : '');
    const table = el('table', 'w-full table-fixed text-[11px] border-collapse');
    table.style.minWidth = (st.wide ? WIDE_AT - 20 : 360) + 'px';
    table.innerHTML = '<colgroup>' + cols.map(c => c.width ? `<col style="width:${c.width}px">` : '<col>').join('') + '</colgroup>' +
        '<thead class="sticky top-0 bg-panel text-faint z-[1]"><tr class="text-left">' +
        cols.map(c => `<th ${c.sort ? `data-sort="${c.sort}" tabindex="0" aria-sort="${st.sortKey === c.sort ? (st.sortDir === 1 ? 'ascending' : 'descending') : 'none'}" ` : ''}class="${c.sort ? 'sort-th ' : ''}font-semibold px-2 py-1.5 whitespace-nowrap truncate ${c.cls || ''}">${c.label}${c.sort ? arrow(c.sort) : ''}</th>`).join('') +
        '</tr></thead>';
    const tbody = el('tbody');
    table.appendChild(tbody);
    v.els.tbody = tbody;
    v.els.body.innerHTML = '';
    v.els.body.appendChild(table);
    st.cols = cols;
    st.first = st.last = -1;
    paintRows(v, true);
    updateSelectionBar(v);
}

function rowHtml(v, en, i) {
    const st = v.state;
    const sel = !en.up && st.selected.has(en.name);
    const cur = i === st.cursor;
    const k = en.size / 1024;
    const size = en.isDir ? '—' : k < 1 ? en.size + ' B' : humanBytes(en.size);
    const icon = en.up ? UP_ICON : en.isDir ? DIR_ICON : en.isLink ? LINK_ICON : FILE_ICON;
    const cells = st.cols.map(c => {
        if (c.key === 'name') return `<td class="px-2 truncate font-medium text-txt/90"><span class="sftp-name">${icon}${escapeHtml(en.name)}</span></td>`;
        if (c.key === 'size') return `<td class="px-2 text-right font-mono text-muted truncate">${en.up ? '' : size}</td>`;
        if (c.key === 'mtime') return `<td class="px-2 font-mono text-muted truncate">${en.up ? '' : fmtMtime(en.mtime)}</td>`;
        if (c.key === 'access') return `<td class="px-2 font-mono text-faint truncate">${en.up ? '' : escapeHtml(en.access || '')}</td>`;
        const owner = en.owner ? en.owner + (en.group ? ':' + en.group : '') : '';
        return `<td class="px-2 font-mono text-muted truncate">${escapeHtml(owner)}</td>`;
    }).join('');
    return `<tr data-i="${i}" data-name="${escapeHtml(en.name)}" data-dir="${en.isDir ? 1 : 0}" class="sftp-row ${en.isDir ? 'dir ' : ''}${sel ? 'is-selected ' : ''}${cur ? 'ft-cursor' : ''}" style="height:${ROW_H}px">${cells}</tr>`;
}

// Draws only the rows in and around view, with spacer rows holding the rest
// of the scroll height.
function paintRows(v, force) {
    const st = v.state, sc = v.els.scroll, tbody = v.els.tbody;
    if (!tbody || st.phase !== 'listing') return;
    const n = st.display.length;
    const view = sc.clientHeight || 600;
    const top = Math.max(0, (sc.scrollTop || 0) - st.headH);
    const first = Math.max(0, Math.floor(top / st.rowH) - OVERSCAN);
    const last = Math.min(n, Math.ceil((top + view) / st.rowH) + OVERSCAN);
    if (!force && first === st.first && last === st.last) return;
    st.first = first; st.last = last;
    const span = st.cols.length;
    const spacer = h => (h > 0 ? `<tr aria-hidden="true" style="height:${h}px"><td colspan="${span}"></td></tr>` : '');
    const rows = [];
    for (let i = first; i < last; i++) rows.push(rowHtml(v, st.display[i], i));
    const empty = st.sorted.length ? '' : `<tr><td colspan="${span}" class="px-2 py-10 text-center text-xs text-faint">This folder is empty.</td></tr>`;
    tbody.innerHTML = spacer(first * st.rowH) + rows.join('') + spacer((n - last) * st.rowH) + empty;
    measure(v);
}

// The row pitch and header height the window maths assume, read back from the
// page once it has laid out (a border or a font can move them a pixel).
function measure(v) {
    const st = v.state;
    if (st.measured || !v.els.tbody || typeof v.els.tbody.querySelector !== 'function') return;
    const tr = v.els.tbody.querySelector('tr[data-i]');
    const th = v.els.body.querySelector('thead');
    if (!tr || !tr.offsetHeight) return;
    st.rowH = tr.offsetHeight;
    st.headH = th && th.offsetHeight ? th.offsetHeight : 0;
    st.measured = true;
}

function updateSelectionBar(v) {
    const n = v.state.phase === 'listing' ? v.state.selected.size : 0;
    v.els.selBar.classList.toggle('hidden', n === 0);
    if (n) v.els.selCount.textContent = n + ' selected';
}

function clearSelection(v, redraw) {
    const st = v.state;
    if (!st.selected.size) return false;
    st.selected.clear();
    st.anchor = null;
    if (redraw !== false) { paintRows(v, true); updateSelectionBar(v); }
    return true;
}

function select(v, i, how) {
    const st = v.state;
    const en = st.display[i];
    if (!en || en.up) { st.cursor = i; paintRows(v, true); return; }
    if (how === 'toggle') {
        if (st.selected.has(en.name)) st.selected.delete(en.name); else st.selected.add(en.name);
        st.anchor = i;
    } else if (how === 'range' && st.anchor != null && st.anchor >= 0) {
        const [a, b] = st.anchor <= i ? [st.anchor, i] : [i, st.anchor];
        for (let k = a; k <= b; k++) if (!st.display[k].up) st.selected.add(st.display[k].name);
    } else {
        st.selected.clear();
        st.selected.add(en.name);
        st.anchor = i;
    }
    st.cursor = i;
    paintRows(v, true);
    updateSelectionBar(v);
}

function scrollIntoView(v, i) {
    const st = v.state, sc = v.els.scroll;
    const y = st.headH + i * st.rowH;
    const view = sc.clientHeight || 0;
    if (y < sc.scrollTop + st.headH) sc.scrollTop = Math.max(0, y - st.headH);
    else if (y + st.rowH > sc.scrollTop + view) sc.scrollTop = y + st.rowH - view;
}

function openEntry(v, en) {
    const st = v.state;
    if (!en || st.loading) return;
    if (en.up) return list(v, pjoin(st.cwd, '..'));
    const full = pjoin(st.cwd, en.name);
    if (en.isDir) return list(v, full);
    if (!en.isLink) return sftpMod().openWithEditor(en, st.cwd, v);
    // A link to a directory cannot be told from a link to a file without asking.
    fsp(v).stat(full, (e, info) => {
        if (v.tabRef.closed) return;
        if (!e && info && info.isDir) return list(v, full);
        sftpMod().openWithEditor(en, st.cwd, v);
    });
}

function renderTransfers(v, shown) {
    const p = fsp(v);
    const s = typeof p.state === 'function' ? p.state() : null;
    let note = '';
    if (s && s.limited) {
        const how = s.transfers === 0 ? 'one at a time, sharing the browsing connection'
            : s.transfers === 1 ? 'one at a time' : s.transfers + ' at a time';
        note = `<div class="ft-pool-warn flex items-center gap-1.5 px-2 py-1 text-[10px] text-warn truncate" title="${escapeHtml(s.reason || '')}">` +
            svg(ICON.warn, 'w-3 h-3 shrink-0') + `<span class="truncate">The server limits connections, so transfers run ${how}.</span></div>`;
    }
    sftpMod().renderTransferStrip({ panel: v.els.xfer, list: v.els.xferList, summary: v.els.xferSummary, cancelAll: v.els.xferCancelAll }, shown, note);
}

// --- input ---

function install(v) {
    const els = v.els, st = v.state, tab = v.tabRef;
    const S2 = () => sftpMod();
    const idle = () => !st.loading && !tab.closed;

    els.up.addEventListener('click', () => { if (idle() && st.cwd) list(v, pjoin(st.cwd, '..')); });
    els.refresh.addEventListener('click', () => {
        if (tab.closed) return;
        if (st.phase === 'connect' || !tab.connected) return retry(v);
        if (!st.loading && st.cwd) { st.cache.delete(st.cwd); list(v, st.cwd); }
    });
    els.path.addEventListener('keydown', e => {
        if (e.key !== 'Enter' || !idle()) return;
        const p = String(els.path.value || '').trim();
        if (p) list(v, p.startsWith('/') ? p : pjoin(st.cwd || '/', p));
    });
    els.upload.addEventListener('click', () => { if (idle() && st.cwd) els.picker.click(); });
    els.picker.addEventListener('change', () => {
        const files = Array.from(els.picker.files || []);
        if (st.cwd && !tab.closed) files.forEach(f => { const p = filePath(f); if (p) S2().uploadPath(p, st.cwd, 0, tab); });
        els.picker.value = '';
    });
    els.newFile.addEventListener('click', () => S2().newSftpFile(v));
    els.newFolder.addEventListener('click', () => S2().newSftpFolder(v));
    els.downloadTo.addEventListener('click', () => { if (st.cwd) S2().downloadSelected(st.cwd, v); });
    els.selDownload.addEventListener('click', () => { if (st.cwd) S2().downloadSelected(st.cwd, v); });
    els.selDelete.addEventListener('click', () => { if (st.cwd) S2().deleteSelected(st.cwd, v); });
    els.selClear.addEventListener('click', () => clearSelection(v));
    els.xferCancelAll.addEventListener('click', () => S2().cancelAllTransfers(t => t.tab === tab));

    const rowOf = e => (e.target && e.target.closest ? e.target.closest('tr[data-i]') : null);
    const entryAt = tr => st.display[Number(tr.dataset.i)] || null;

    // render() rebuilds the header, so a keyboard sort puts focus back on it.
    const sortBy = (key, refocus) => {
        if (st.sortKey === key) st.sortDir *= -1; else { st.sortKey = key; st.sortDir = 1; }
        sortEntries(v);
        render(v);
        if (refocus) {
            const again = els.body.querySelector('.sort-th[data-sort="' + key + '"]');
            if (again) { try { again.focus(); } catch (e) {} }
        }
    };
    els.body.addEventListener('keydown', e => {
        const th = e.target && e.target.closest ? e.target.closest('.sort-th') : null;
        if (!th || (e.key !== 'Enter' && e.key !== ' ')) return;
        // The list's own Enter opens the row under the cursor.
        e.preventDefault(); e.stopPropagation();
        sortBy(th.dataset.sort, true);
    });

    // The file menu from the keyboard, at the cursor row: the one right-click
    // would open. Only a pointer could reach Rename and Open with… before.
    const cursorEntry = () => {
        const en = st.cursor >= 0 ? st.display[st.cursor] : null;
        if (en && !en.up) return en;
        return st.selected.size === 1 ? st.byName.get(st.selected.values().next().value) || null : null;
    };
    const keyboardMenu = () => {
        const en = cursorEntry();
        if (!en) return;
        const i = st.display.indexOf(en);
        if (!st.selected.has(en.name)) select(v, i, 'one');
        const r = els.scroll.getBoundingClientRect();
        const y = Math.min(r.bottom - 8, r.top + st.headH + (i + 1) * st.rowH - (els.scroll.scrollTop || 0));
        S2().showFileMenu(r.left + 48, Math.max(r.top, y), en, st.cwd, v);
        require('./ctxmenu').focusFirst(els.scroll);
    };

    els.body.addEventListener('click', e => {
        const act = e.target && e.target.closest ? e.target.closest('[data-act]') : null;
        if (act) {
            if (act.dataset.act === 'retry') retry(v);
            else if (act.dataset.act === 'edit') require('./editor').openEditor(tab.configId, null, () => { tab.error = null; retry(v); });
            return;
        }
        const th = e.target && e.target.closest ? e.target.closest('.sort-th') : null;
        if (th) return sortBy(th.dataset.sort);
        const tr = rowOf(e);
        if (!tr || st.loading) return;
        const i = Number(tr.dataset.i);
        select(v, i, e.ctrlKey || e.metaKey ? 'toggle' : e.shiftKey ? 'range' : 'one');
    });
    els.body.addEventListener('dblclick', e => {
        const tr = rowOf(e);
        if (tr && !st.loading) openEntry(v, entryAt(tr));
    });
    els.body.addEventListener('contextmenu', e => {
        const tr = rowOf(e);
        if (!tr) return;
        const en = entryAt(tr);
        if (!en || en.up) return;
        e.preventDefault();
        if (st.loading) return;
        if (!st.selected.has(en.name)) select(v, Number(tr.dataset.i), 'one');
        S2().showFileMenu(e.clientX, e.clientY, en, st.cwd, v);
    });
    // The Menu key and Shift+F10 raise contextmenu on the focused list itself;
    // a pointer inside the list always lands on the body or a row.
    els.scroll.addEventListener('contextmenu', e => {
        if (e.target !== els.scroll || st.phase !== 'listing' || st.loading) return;
        e.preventDefault();
        keyboardMenu();
    });

    let queued = false;
    els.scroll.addEventListener('scroll', () => {
        if (queued) return;
        queued = true;
        requestAnimationFrame(() => { queued = false; paintRows(v); });
    });

    els.scroll.addEventListener('keydown', e => {
        if (st.phase !== 'listing' || st.loading || e.altKey) return;
        const n = st.display.length;
        const k = e.key;
        if (k === 'ArrowDown' || k === 'ArrowUp') {
            e.preventDefault();
            const i = Math.max(0, Math.min(n - 1, (st.cursor < 0 ? (k === 'ArrowDown' ? -1 : n) : st.cursor) + (k === 'ArrowDown' ? 1 : -1)));
            if (n) { select(v, i, e.shiftKey ? 'range' : 'one'); scrollIntoView(v, i); }
        } else if (k === 'Enter') {
            e.preventDefault();
            if (st.cursor >= 0) openEntry(v, st.display[st.cursor]);
        } else if (k === 'Backspace') {
            e.preventDefault();
            if (st.cwd && st.cwd !== '/') list(v, pjoin(st.cwd, '..'));
        } else if (k === 'Delete') {
            e.preventDefault();
            if (st.selected.size) S2().deleteSelected(st.cwd, v);
        } else if (k === 'F2') {
            e.preventDefault();
            const en = st.selected.size <= 1 ? cursorEntry() : null;
            if (en) S2().renameEntry(en, st.cwd, v);
        } else if ((e.ctrlKey || e.metaKey) && (k === 'a' || k === 'A')) {
            e.preventDefault();
            st.sorted.forEach(x => st.selected.add(x.name));
            paintRows(v, true); updateSelectionBar(v);
        } else if (k === 'Escape' && st.selected.size) {
            e.stopPropagation();
            clearSelection(v);
        }
    });

    // Local files come in by drag and drop (D4: no local pane).
    const internal = () => { const RT = require('./runtime'); return RT.dragSessId || RT.dragFolderId || RT.dragTabId; };
    let depth = 0;
    const area = els.scroll;
    area.addEventListener('dragenter', e => { if (internal()) return; e.preventDefault(); depth++; els.hint.classList.remove('hidden'); });
    area.addEventListener('dragover', e => { if (internal()) return; e.preventDefault(); if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'; });
    area.addEventListener('dragleave', () => { if (internal()) return; if (--depth <= 0) { depth = 0; els.hint.classList.add('hidden'); } });
    area.addEventListener('drop', e => {
        if (internal()) return;
        e.preventDefault(); depth = 0; els.hint.classList.add('hidden');
        if (st.loading || tab.closed) return;
        if (!st.cwd) return dialog.notify('Open a folder first.', { kind: 'warn' });
        const files = Array.from((e.dataTransfer && e.dataTransfer.files) || []);
        files.forEach(f => { const p = filePath(f); if (p) S2().uploadPath(p, st.cwd, 0, tab); });
    });

    // Rubber-band select over empty space, as in the sidebar pane.
    els.scroll.addEventListener('pointerdown', e => {
        if (e.button !== 0 || st.loading || st.phase !== 'listing') return;
        if (!e.target || !e.target.closest || e.target.closest('tr[data-i]') || e.target.closest('thead')) return;
        const marquee = require('./marquee');
        marquee.install();
        if (!e.ctrlKey && !e.metaKey && !e.shiftKey) clearSelection(v);
        marquee.begin(e, {
            root: els.body, clip: els.scroll, itemsSelector: 'tr[data-i]',
            onSelect: (hits, additive) => {
                if (!additive) st.selected.clear();
                hits.forEach(tr => { const en = entryAt(tr); if (en && !en.up) st.selected.add(en.name); });
                paintRows(v, true); updateSelectionBar(v);
            }
        });
    });
}

// Tab strip dot and status bar after a connection change.
function chrome(tab) {
    errors.attempt(() => {
        const tabs = tabsMod();
        tabs.renderTabBar();
        require('./statusbar').updateStatusBar();
    }, 'ftp tab chrome');
}

function fit(tab) {
    const v = tab.fileView;
    if (!v || tab.closed || !v.els.scroll.clientWidth) return;
    if (v.state.phase === 'listing' && isWide(v) !== v.state.wide) return render(v);
    paintRows(v, true);
}

function impl(tab) {
    return {
        activate: () => requestAnimationFrame(() => {
            fit(tab);
            if (tab.fileView && !tab.closed) { try { tab.fileView.els.scroll.focus(); } catch (e) {} }
        }),
        fit: () => fit(tab),
        destroy: () => {
            const v = tab.fileView;
            if (v) {
                clearTimeout(v.state.refreshTimer);
                if (v.unwatch) { try { v.unwatch(); } catch (e) {} }
            }
            try { tab._ro && tab._ro.disconnect(); } catch (e) {}
            // Stops edit watchers and temp files, and closes every connection
            // the provider holds: browse, the transfer pool and any login.
            sftpMod().onTabClosed(tab);
            sftpMod().renderTransfers();
        },
        status: () => statusOf(tab),
        menu: () => {
            const I = require('./ctxmenu').ICONS;
            const cfg = S.getSession(tab.configId);
            return [
                { label: 'Refresh', icon: I.refresh, disabled: !tab.fileView || !tab.fileView.state.cwd, act: () => tab.fileView && tab.fileView.refresh() },
                { label: tab.connected ? 'Reconnect' : 'Connect', icon: I.refresh, act: () => reconnect(tab) },
                { label: 'Edit session…', icon: I.edit, disabled: !cfg, act: () => require('./editor').openEditor(tab.configId, null, () => reconnect(tab)) },
                { label: 'Duplicate tab', icon: I.plus, disabled: !cfg, act: () => tabsMod().openSessionTab(tab.configId) }
            ];
        }
    };
}

// Closing the provider drops every connection; the next request opens afresh
// with the session as it is now saved.
function reconnect(tab) {
    if (tab.closed || !tab.fileView) return;
    providerFor(tab).close();
    tab.connected = false;
    tab.fileView.state.cache.clear();
    tab.fileView.askedPassword = false;
    start(tab);
}

module.exports = { build, start, impl, statusOf, describeSecurity, hostLabel, reconnect, ROW_H, WIDE_AT };
