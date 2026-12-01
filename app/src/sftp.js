
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const child_process = require('child_process');
const { ipcRenderer } = require('electron');
const { $, escapeHtml, humanBytes, fmtMtime, pjoin, pbase, filePath } = require('./util');
const RT = require('./runtime');
const modal = require('./modal');
const dialog = require('./dialog');
const errors = require('./errors');
const { providerFor } = require('./fsprovider');
const ctxmenu = require('./ctxmenu');

// cursor: the row the keyboard is on, by name ('..' included); order: the rows
// as drawn, which is what the arrow keys walk.
const sftpState = {
    tabId: null, cwd: null, entries: [], loading: false, error: null, sortKey: 'name', sortDir: 1, reqSeq: 0,
    selected: new Set(), anchor: null, cache: new Map(), byName: new Map(),
    cursor: null, order: [], typeAhead: { buf: '', at: 0 }, changeTimer: null
};

// A small per-(server, directory) listing cache so switching servers or folders
// repaints instantly instead of blanking to a spinner for a round trip. Every
// visit still re-reads the directory in the background, so what you see is only
// ever a frame stale — the cache is for the first paint, not the source of truth.
const SFTP_CACHE_MAX = 80;
// The chosen sort column and direction persist across restarts.
const SORT_KEYS = new Set(['name', 'size', 'mtime']);
function loadSortPref() {
    try {
        const s = require('./config').data.sftpSort;
        if (s && SORT_KEYS.has(s.key)) { sftpState.sortKey = s.key; sftpState.sortDir = s.dir === -1 ? -1 : 1; }
    } catch (e) {}
}
function saveSortPref() {
    try {
        const config = require('./config');
        config.data.sftpSort = { key: sftpState.sortKey, dir: sftpState.sortDir };
        config.save();
    } catch (e) {}
}

function cacheKey(tabId, dir) { return tabId + '|' + dir; }
function entriesSig(entries) { return entries.map(e => JSON.stringify([e.name, e.size, e.mtime, e.access])).join(String.fromCharCode(10)); }
function getCacheRec(tabId, dir) { return sftpState.cache.get(cacheKey(tabId, dir)) || null; }
function putCache(tabId, dir, entries) {
    const k = cacheKey(tabId, dir);
    sftpState.cache.delete(k);
    sftpState.cache.set(k, { entries, sig: entriesSig(entries) });
    while (sftpState.cache.size > SFTP_CACHE_MAX) sftpState.cache.delete(sftpState.cache.keys().next().value);
}
function invalidateCache(tabId, dir) {
    if (dir == null) {
        const prefix = tabId + '|';
        Array.from(sftpState.cache.keys()).forEach(k => { if (k.indexOf(prefix) === 0) sftpState.cache.delete(k); });
    } else {
        sftpState.cache.delete(cacheKey(tabId, dir));
    }
}

function targetsTab(id) { return sftpState.tabId === id; }
function onTabClosed(tab) {
    const stopped = stopWatchers(tab);
    // Only remove the directory when nothing was left behind: stopWatchers
    // deliberately keeps the local copy of an edit that never reached the
    // server, and the dialog it shows points the user at that exact path.
    if (!stopped.length) removeTempDir(tab);
    providerFor(tab).close();
    // Transfers still queued for this tab would only fail one by one against
    // the closed connection, and the batched report then popped up for a tab
    // that was already gone.
    uploadQueue = uploadQueue.filter(job => job.tab !== tab);
    invalidateCache(tab.id);
    if (sftpState.tabId === tab.id) {
        // Invalidate any listing still in flight, and clear the busy flag.
        sftpState.reqSeq++;
        errors.attempt(() => clearTarget('That session was closed. Pick another server to browse.'), 'sftp close');
    }
}
function getSftpTab() { return RT.tabs.find(t => t.id === sftpState.tabId && !t.closed) || null; }

function updateTargetLabel() {
    const el = $('sftpTarget');
    if (!el) return;
    const t = getSftpTab();
    el.textContent = t ? t.title : '';
    el.classList.toggle('hidden', !t);
}

function clearTarget(msg) {
    sftpState.tabId = null;
    $('sftpPath').value = '';
    setBusy(false);
    updateTargetLabel();
    renderSftpPlaceholder(msg);
}

// Point the browser at a specific session, regardless of which tab is in front.
function focusTab(tabId) {
    const t = RT.tabs.find(x => x.id === tabId && x.type === 'terminal' && !x.closed);
    if (!t) return;
    if (!t.connected) return clearTarget('That session is not connected.');
    if (sftpState.tabId === t.id) {
        updateTargetLabel();
        // Re-selecting the same server should recover a pane that got stuck on
        // the loader or an error, rather than doing nothing — which is what
        // "click Sessions then SFTP again" was working around.
        if (sftpState.error || (sftpState.loading && !sftpState.entries.length)) {
            if (sftpState.cwd) sftpList(sftpState.cwd); else openSftpFor(t);
        }
        return;
    }
    // The selection belongs to the server it was made on. Carrying it across
    // meant a bulk Delete could act on same-named files on a different host.
    clearFileSelection();
    sftpState.entries = [];
    sftpState.tabId = t.id;
    sftpState.cwd = t.sftpCwd || null;
    updateTargetLabel();
    openSftpFor(t);
}

// The server currently highlighted in the grid, if any.
function gridSelectedTab() {
    try {
        const g = require('./tabs').activeGrid();
        if (!g) return null;
        const picked = g.interactiveTargets();
        return picked.length ? picked[0] : null;
    } catch (e) { return null; }
}

function sftpOnActiveChange() {
    // An FTP tab is a file browser itself; this pane only follows terminals.
    if (RT.tabs.some(x => x.id === RT.activeTabId && x.type === 'ftp' && !x.closed)) {
        return clearTarget('FTP sessions are browsed in their own tab.');
    }
    const active = RT.tabs.find(x => x.id === RT.activeTabId && x.type === 'terminal' && !x.closed);

    // A terminal tab is in front — that is unambiguously what the user means.
    if (active) {
        if (!active.connected) return clearTarget('This session is not connected yet.');
        focusTab(active.id);
        return;
    }

    // Grid or tool tab in front: keep browsing whichever server was chosen,
    // rather than blanking the pane.
    const held = RT.tabs.find(x => x.id === sftpState.tabId && !x.closed && x.connected);
    if (held) { updateTargetLabel(); return; }

    const fromGrid = gridSelectedTab();
    if (fromGrid) return focusTab(fromGrid.id);

    clearTarget('Open a session, or click a server in the grid, to browse its files.');
}
function openSftpFor(tab) {
    // Opening a channel can take up to the 20s timeout.
    const req = ++sftpState.reqSeq;
    const stale = () => req !== sftpState.reqSeq || sftpState.tabId !== tab.id;

    setBusy(true); renderSftpLoader();
    const fsp = providerFor(tab);
    fsp.ready(err => {
        if (stale()) return;
        if (err) { setBusy(false); return renderSftpError('SFTP error: ' + errors.describe(err), null); }
        if (sftpState.cwd) return sftpList(sftpState.cwd);
        fsp.realpath('.', (e, abs) => {
            if (stale()) return;
            const start = (e || !abs) ? '/' : abs;
            tab.sftpCwd = start; sftpState.cwd = start;
            sftpList(start);
        });
    });
}
// A refresh always follows something that changed the directory — a delete,
// rename, upload, save-back, or the manual button — so drop the cached copy
// first. Otherwise the instant cache paint would flash the pre-change listing
// (a just-deleted file reappearing) for a round trip before the read corrects
// it. Plain navigation still paints from cache; only refresh bypasses it.
// `quiet` keeps the current table on screen, and usable, while it re-reads:
// the refresh that follows a finished upload or save is not something the user
// asked for, and blanking the list for it swallowed their clicks.
function sftpRefresh(quiet) {
    if (!sftpState.cwd) return;
    const tab = getSftpTab();
    if (tab) invalidateCache(tab.id, sftpState.cwd);
    sftpList(sftpState.cwd, quiet ? { quiet: true } : null);
}

// Shown next to the path so a slow listing is attributable at a glance rather
// than by guesswork: wait is time on the wire (opening the channel and reading
// the directory), draw is time spent building the table.
function showListStat(count, wait, draw) {
    const el = $('sftpStat');
    if (!el) return;
    const total = wait + draw;
    el.textContent = count + ' item' + (count === 1 ? '' : 's') + ' · ' + (total >= 1000 ? (total / 1000).toFixed(1) + 's' : total + 'ms');
    el.title = 'server ' + wait + 'ms · drawing ' + draw + 'ms';
    if (total > SLOW_LIST_MS) errors.record('sftp.slow', new Error('listing took ' + total + 'ms'), 'server ' + wait + 'ms, drawing ' + draw + 'ms, ' + count + ' entries');
}
const SLOW_LIST_MS = 1500;

// opts: { quiet } (see sftpRefresh), { cursor } — the row the keyboard lands on
// in the new folder.
function sftpList(dir, opts) {
    opts = opts || {};
    const tab = getSftpTab(); if (!tab) return;
    const previousDir = sftpState.cwd;
    const startedAt = Date.now();
    // Responses can land out of order (a slow parent listing arriving after a
    // fast child). Only the newest request may write to the shared state.
    const req = ++sftpState.reqSeq;
    const stale = () => req !== sftpState.reqSeq || getSftpTab() !== tab;

    const quiet = !!opts.quiet && dir === previousDir && !sftpState.error && !sftpState.loading;
    const rec = quiet ? null : getCacheRec(tab.id, dir);
    const shownSig = quiet ? entriesSig(sftpState.entries) : null;
    sftpState.error = null;
    const enter = () => {
        if (dir === previousDir) return;
        sftpState.selected.clear(); sftpState.anchor = null;
        sftpState.cursor = opts.cursor || null;
    };

    if (quiet) {
        // Leave the table, and the path box the user may be typing in, alone.
    } else if (rec) {
        $('sftpPath').value = dir;
        // Paint the last-known listing at once; the readdir below refreshes it.
        tab.sftpCwd = dir; sftpState.cwd = dir;
        enter();
        sftpState.entries = rec.entries;
        setBusy(false);
        renderSftpTable();
        if (opts.cursor) revealRow(opts.cursor);
    } else {
        $('sftpPath').value = dir;
        setBusy(true); renderSftpLoader();
    }

    const fsp = providerFor(tab);
    fsp.ready(err => {
        if (stale()) return;
        if (err) { if (!rec && !quiet) { setBusy(false); renderSftpError('SFTP error: ' + errors.describe(err), dir); } return; }
        // isStale lets the provider stop paging a folder the user has left.
        fsp.list(dir, { isStale: stale }, (e, entries) => {
            if (stale()) return;
            // The directory failed to read — most often it was deleted or
            // its permissions changed since it was cached. Drop the stale
            // copy and surface it rather than silently showing a listing
            // that no longer exists. (A navigate-away already returned via
            // stale() above, so this only fires while the user is on it.)
            if (e) { invalidateCache(tab.id, dir); setBusy(false); renderSftpError('Cannot open ' + dir + '\n\n' + errors.describe(e), dir); return; }
            tab.sftpCwd = dir; sftpState.cwd = dir;
            if (!rec) enter();
            const sig = entriesSig(entries);
            const changed = rec ? rec.sig !== sig : quiet ? shownSig !== sig : true;
            putCache(tab.id, dir, entries);
            sftpState.entries = entries;
            setBusy(false);
            const wait = Date.now() - startedAt;
            // Skip a redundant repaint when the cached view already matches,
            // so a background refresh never resets scroll or a live selection.
            const drawFrom = Date.now();
            if (changed) renderSftpTable();
            if (changed && !rec && opts.cursor) revealRow(opts.cursor);
            // The browser lays the table out after this returns, so measure
            // on the next frame or the drawing figure reads as ~0ms.
            const paint = () => showListStat(entries.length, wait, Date.now() - drawFrom);
            if (typeof requestAnimationFrame === 'function') requestAnimationFrame(paint); else paint();
        });
    });
}


function setBusy(on) {
    sftpState.loading = on;
    $('sftpPane').classList.toggle('sftp-busy', on);
}
function renderSftpLoader() {
    $('sftpBody').innerHTML = `<div class="flex flex-col items-center justify-center gap-3 py-12 text-faint"><div class="spinner"></div><span class="text-xs">Loading…</span></div>`;
}
function renderSftpPlaceholder(msg) {
    $('sftpBody').innerHTML = `<div class="flex items-center justify-center text-center text-xs text-faint px-4 py-10 whitespace-pre-line">${escapeHtml(msg)}</div>`;
}
function renderSftpError(msg, retryDir) {
    sftpState.error = msg;
    $('sftpBody').innerHTML = `
        <div class="flex flex-col items-center justify-center gap-3 py-10 px-4 text-center">
            <svg class="w-8 h-8 text-bad" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.6" d="M12 9v4m0 4h.01M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"></path></svg>
            <div class="text-xs text-bad whitespace-pre-line max-w-[380px]">${escapeHtml(msg)}</div>
            <button id="sftpRetry" class="mt-1 bg-accent hover:bg-accent-hover text-on-accent hover:text-on-accent-hover text-xs font-semibold px-4 py-2 rounded-md transition-colors flex items-center gap-1.5">
                <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 4v5h.6M20 20v-5h-.6M5 9a7 7 0 0111.6-3M19 15a7 7 0 01-11.6 3"></path></svg>Retry
            </button>
        </div>`;
    const btn = $('sftpBody').querySelector('#sftpRetry');
    if (btn) btn.addEventListener('click', () => {
        // The button goes away with the panel; keep the keyboard on the list.
        $('sftpDrop').focus();
        const dir = retryDir || sftpState.cwd;
        if (dir) sftpList(dir);
        else { const t = getSftpTab(); if (t) openSftpFor(t); else sftpOnActiveChange(); }
    });
}


function compareEntries(a, b) {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1; 
    let r;
    if (sftpState.sortKey === 'size') r = a.size - b.size;
    else if (sftpState.sortKey === 'mtime') r = a.mtime - b.mtime;
    else r = a.name.localeCompare(b.name);
    return r * sftpState.sortDir;
}
function sortArrow(key) {
    if (sftpState.sortKey !== key) return '';
    return sftpState.sortDir === 1 ? ' ▲' : ' ▼';
}
function selectedEntries() {
    return sftpState.entries.filter(e => sftpState.selected.has(e.name));
}
function clearFileSelection(render) {
    if (!sftpState.selected.size) return false;
    sftpState.selected.clear();
    sftpState.anchor = null;
    if (render !== false) paintFileSelection();
    return true;
}
function paintFileSelection() {
    const body = $('sftpBody');
    if (!body) return;
    body.querySelectorAll('tr[data-name]').forEach(tr => {
        tr.classList.toggle('is-selected', sftpState.selected.has(tr.dataset.name));
        tr.classList.toggle('sftp-cursor', tr.dataset.name === sftpState.cursor);
    });
    updateFileSelectionBar();
}
function updateFileSelectionBar() {
    const bar = $('sftpSelBar');
    if (!bar) return;
    const n = sftpState.selected.size;
    bar.classList.toggle('hidden', n === 0);
    if (n) $('sftpSelCount').textContent = n + ' selected';
}
// Row order as displayed, so Shift+click and Shift+arrow can resolve a range.
function visibleNames() {
    return sftpState.order.filter(n => n !== '..');
}
function selectRangeOfFiles(name) {
    const order = visibleNames();
    const to = order.indexOf(name);
    const from = sftpState.anchor ? order.indexOf(sftpState.anchor) : -1;
    if (to < 0 || from < 0) { sftpState.selected.add(name); sftpState.anchor = name; return; }
    const [a, b] = from <= to ? [from, to] : [to, from];
    for (let i = a; i <= b; i++) sftpState.selected.add(order[i]);
}

const ICO = 'w-3.5 h-3.5 inline-block mr-1 -mt-0.5';
const SFTP_DEFS = `<svg width="0" height="0" class="absolute" aria-hidden="true"><defs>
    <g id="sftpIcoDir" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2V7z"></path></g>
    <g id="sftpIcoFile" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 4a1 1 0 011-1h9l6 6v11a1 1 0 01-1 1H5a1 1 0 01-1-1V4z"></path></g>
    <g id="sftpIcoLink" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 14a4 4 0 005.66 0l3-3a4 4 0 00-5.66-5.66l-1 1M14 10a4 4 0 00-5.66 0l-3 3a4 4 0 005.66 5.66l1-1"></path></g>
</defs></svg>`;

function renderSftpTable() {
    const dir = sftpState.cwd;
    const entries = sftpState.entries.slice().sort(compareEntries);
    const rows = [];
    const up = dir && dir !== '/';
    if (up) rows.push(rowHtml({ name: '..', isDir: true, size: 0, mtime: 0, access: 'd---------', owner: '', group: '' }, true));
    entries.forEach(en => rows.push(rowHtml(en, false)));

    // Rows are looked up by name on every click, and the old code scanned the
    // whole listing each time — which is quadratic over a large directory.
    sftpState.byName = new Map(entries.map(e => [e.name, e]));
    sftpState.order = (up ? ['..'] : []).concat(entries.map(e => e.name));

    $('sftpBody').innerHTML = SFTP_DEFS + `
        <table class="w-full text-[11px] border-collapse" style="min-width:520px">
            <thead class="sticky top-0 bg-panel text-faint z-[1]">
                <tr class="text-left">
                    <th data-sort="name" class="sort-th font-semibold px-2 py-1.5">Name${sortArrow('name')}</th>
                    <th data-sort="size" class="sort-th font-semibold px-2 py-1.5 text-right whitespace-nowrap">Size (KB)${sortArrow('size')}</th>
                    <th data-sort="mtime" class="sort-th font-semibold px-2 py-1.5 whitespace-nowrap">Last Modified${sortArrow('mtime')}</th>
                    <th class="font-semibold px-2 py-1.5">Owner</th>
                    <th class="font-semibold px-2 py-1.5">Group</th>
                    <th class="font-semibold px-2 py-1.5 whitespace-nowrap">Access</th>
                </tr>
            </thead>
            <tbody>${rows.join('')}</tbody>
        </table>`;

    // Drop selections for names that are no longer listed.
    sftpState.selected.forEach(n => { if (!sftpState.byName.has(n)) sftpState.selected.delete(n); });
    paintFileSelection();
}

// One set of listeners on the container, rather than three on every row: a
// directory of a few thousand files was installing thousands of handlers on
// each listing, and tearing them all down again on the next one.
function installTableHandlers() {
    const body = $('sftpBody');
    const rowOf = e => e.target.closest && e.target.closest('tr[data-name]');
    const entryOf = tr => (tr.dataset.name === '..' ? null : sftpState.byName.get(tr.dataset.name) || null);

    body.addEventListener('click', e => {
        const th = e.target.closest && e.target.closest('.sort-th');
        if (th) {
            const key = th.dataset.sort;
            if (sftpState.sortKey === key) sftpState.sortDir *= -1;
            else { sftpState.sortKey = key; sftpState.sortDir = 1; }
            saveSortPref();
            renderSftpTable();
            return;
        }
        const tr = rowOf(e);
        if (!tr || sftpState.loading) return;
        const name = tr.dataset.name;
        sftpState.cursor = name;
        // The '..' row takes the keyboard cursor but is never selected.
        if (!entryOf(tr)) return paintFileSelection();
        if (e.ctrlKey || e.metaKey) {
            if (sftpState.selected.has(name)) sftpState.selected.delete(name);
            else { sftpState.selected.add(name); sftpState.anchor = name; }
        } else if (e.shiftKey) {
            selectRangeOfFiles(name);
        } else {
            sftpState.selected.clear();
            sftpState.selected.add(name);
            sftpState.anchor = name;
        }
        paintFileSelection();
    });

    body.addEventListener('dblclick', e => {
        const tr = rowOf(e);
        if (!tr || sftpState.loading) return;
        openRow(tr.dataset.name);
    });

    body.addEventListener('contextmenu', e => {
        const tr = rowOf(e);
        if (!tr) return;
        const entry = entryOf(tr);
        if (!entry) return;
        e.preventDefault();
        if (sftpState.loading) return;
        // Right-clicking outside the selection re-targets it to that row.
        const name = tr.dataset.name;
        sftpState.cursor = name;
        if (!sftpState.selected.has(name)) { sftpState.selected.clear(); sftpState.selected.add(name); sftpState.anchor = name; }
        paintFileSelection();
        showFileMenu(e.clientX, e.clientY, entry, sftpState.cwd);
    });

    // Only keys aimed at the list itself: Enter on the error panel's Retry
    // button must press the button, not open a row.
    const list = $('sftpDrop');
    list.addEventListener('keydown', e => {
        if (e.target !== list || !onListKey(e)) return;
        e.preventDefault();
        // The grid's own keys (zoom, the broadcast to selected servers) listen
        // on the document; a key the list used must not reach them too.
        e.stopPropagation();
    });
}

// Double-click and Enter both open a row here, so the two never disagree: a
// folder (or a link to one) is entered, a file is fetched and handed to the OS.
function openRow(name) {
    if (sftpState.loading || !sftpState.cwd) return;
    if (name === '..') return goUp();
    const entry = sftpState.byName.get(name);
    if (!entry) return;
    if (entry.isDir) return sftpList(pjoin(sftpState.cwd, name));
    openWithEditor(entry, sftpState.cwd);
}

// Up lands on the folder just left, as a file manager does, so Enter goes
// straight back in.
function goUp() {
    const cwd = sftpState.cwd;
    if (sftpState.loading || !cwd || cwd === '/') return;
    sftpList(pjoin(cwd, '..'), { cursor: pbase(cwd) });
}

// --- the keyboard, the same keys as the FTP tab's list (ftptab.js) ---

// Letters typed closer together than this build one prefix to jump to.
const TYPEAHEAD_MS = 800;

// Returns whether the key was used. Arrows move the cursor (Shift extends the
// selection from its anchor), Home/End/PageUp/PageDown jump, Enter opens,
// Backspace and Alt+Up go up, Delete and F2 act on the selection, Ctrl+A
// selects everything, Escape clears, and letters jump by name.
function onListKey(e) {
    // A placeholder or error panel has no rows, only a stale order behind it.
    if (sftpState.loading || sftpState.error || !sftpState.cwd || !getSftpTab()) return false;
    const k = e.key || '';
    if (e.altKey) {
        if (k !== 'ArrowUp') return false;
        goUp();
        return true;
    }
    const order = sftpState.order;
    const at = order.indexOf(sftpState.cursor);
    const step = k === 'ArrowDown' ? 1 : k === 'ArrowUp' ? -1
        : k === 'PageDown' ? pageRows() : k === 'PageUp' ? -pageRows() : undefined;
    if (step !== undefined || k === 'Home' || k === 'End') {
        if (!order.length) return true;
        let i;
        if (k === 'Home') i = 0;
        else if (k === 'End') i = order.length - 1;
        else if (at < 0) i = step > 0 ? 0 : order.length - 1;
        else i = at + step;
        moveCursor(Math.max(0, Math.min(order.length - 1, i)), e.shiftKey);
        return true;
    }
    const mod = e.ctrlKey || e.metaKey;
    if (k === 'Enter') { if (at >= 0) openRow(sftpState.cursor); return true; }
    if (k === 'Backspace') { goUp(); return true; }
    if (k === 'Delete') { if (sftpState.selected.size) deleteSelected(sftpState.cwd); return true; }
    if (k === 'F2') {
        const en = sftpState.selected.size <= 1 ? cursorEntry() : null;
        if (en) renameEntry(en, sftpState.cwd);
        return true;
    }
    if (mod && (k === 'a' || k === 'A')) {
        sftpState.entries.forEach(en => sftpState.selected.add(en.name));
        paintFileSelection();
        return true;
    }
    // Nothing selected: let Escape go on to close whatever else is open.
    if (k === 'Escape') return clearFileSelection();
    if (!mod && k.length === 1) {
        const hit = typeAheadMatch(k, Date.now());
        if (hit) moveCursor(order.indexOf(hit), false);
        return true;
    }
    return false;
}

// A plain move selects just that row; Shift extends from the anchor, as
// Shift+click does. The '..' row takes the cursor and leaves the selection be.
function moveCursor(i, extend) {
    const name = sftpState.order[i];
    if (name == null) return;
    sftpState.cursor = name;
    if (name !== '..') {
        if (extend) selectRangeOfFiles(name);
        else { sftpState.selected.clear(); sftpState.selected.add(name); sftpState.anchor = name; }
    }
    paintFileSelection();
    revealRow(name);
}

// What F2 renames: the row under the cursor, or else a single selected file.
function cursorEntry() {
    const at = sftpState.cursor && sftpState.cursor !== '..' ? sftpState.byName.get(sftpState.cursor) : null;
    if (at) return at;
    if (sftpState.selected.size !== 1) return null;
    return sftpState.byName.get(sftpState.selected.values().next().value) || null;
}

// The first name after the cursor starting with what was typed. Pressing one
// letter again steps on to the next name with that letter, as Explorer does.
function typeAheadMatch(ch, now) {
    const ta = sftpState.typeAhead;
    ta.buf = (now - ta.at > TYPEAHEAD_MS ? '' : ta.buf) + ch.toLowerCase();
    ta.at = now;
    const names = visibleNames();
    if (!names.length) return null;
    const repeat = ta.buf.split('').every(c => c === ta.buf[0]);
    const prefix = repeat ? ta.buf[0] : ta.buf;
    const cur = names.indexOf(sftpState.cursor);
    const from = repeat ? cur + 1 : Math.max(cur, 0);
    for (let i = 0; i < names.length; i++) {
        const name = names[(from + i) % names.length];
        if (name.toLowerCase().startsWith(prefix)) return name;
    }
    return null;
}

// Rows in one screenful of the list, less one so a page keeps a row of context.
function pageRows() {
    const tr = $('sftpBody').querySelector('tr[data-name]');
    const h = (tr && tr.offsetHeight) || 26;
    return Math.max(1, Math.floor(($('sftpDrop').clientHeight || 0) / h) - 1);
}

// Scrolls the row into view below the sticky header, which would otherwise
// cover a row reached by moving up.
function revealRow(name) {
    const list = $('sftpDrop'), body = $('sftpBody');
    const tr = body.querySelector('tr[data-name="' + CSS.escape(name) + '"]');
    if (!tr) return;
    const head = body.querySelector('thead');
    const top = list.getBoundingClientRect().top + (head ? head.offsetHeight : 0);
    const r = tr.getBoundingClientRect(), bottom = list.getBoundingClientRect().bottom;
    if (r.top < top) list.scrollTop -= top - r.top;
    else if (r.bottom > bottom) list.scrollTop += r.bottom - bottom;
}

function rowHtml(en, isUp) {
    const k = en.size / 1024;
    const kb = en.isDir ? '—' : (k >= 100 ? Math.round(k).toString() : k >= 1 ? k.toFixed(1) : k.toFixed(2));
    const icon = en.isDir
        ? `<svg class="${ICO} ${isUp ? 'text-faint' : 'text-accent/80'}" viewBox="0 0 24 24"><use href="#sftpIcoDir"></use></svg>`
        : `<svg class="${ICO} text-faint" viewBox="0 0 24 24"><use href="#${en.isLink ? 'sftpIcoLink' : 'sftpIcoFile'}"></use></svg>`;
    return `<tr data-name="${escapeHtml(en.name)}" data-dir="${en.isDir ? 1 : 0}" class="sftp-row border-b border-edge/40 ${en.isDir ? 'dir' : ''}">
        <td class="px-2 py-1.5 max-w-[180px]"><span class="sftp-name truncate inline-block align-middle max-w-[150px] font-medium text-txt/90">${icon}${escapeHtml(en.name)}</span></td>
        <td class="px-2 py-1.5 text-right font-mono text-muted whitespace-nowrap">${kb}</td>
        <td class="px-2 py-1.5 font-mono text-muted whitespace-nowrap">${isUp ? '' : fmtMtime(en.mtime)}</td>
        <td class="px-2 py-1.5 font-mono text-muted">${escapeHtml(en.owner)}</td>
        <td class="px-2 py-1.5 font-mono text-muted">${escapeHtml(en.group)}</td>
        <td class="px-2 py-1.5 font-mono text-faint whitespace-nowrap">${isUp ? '' : escapeHtml(en.access)}</td>
    </tr>`;
}


async function downloadSelected(dir, v) {
    v = v || PANE;
    const picked = v.selected().filter(e => !e.isDir);
    if (!picked.length) return dialog.notify('Select one or more files to download.', { kind: 'warn' });
    const tab = v.tab(); if (!tab) return;

    let res;
    try { res = await ipcRenderer.invoke('open-dialog', { properties: ['openDirectory', 'createDirectory'], title: 'Download ' + picked.length + ' file(s) to…' }); }
    catch (e) { return dialog.notify('Could not open the folder picker:\n\n' + errors.describe(e), { kind: 'error' }); }
    if (!res || res.canceled || !res.filePaths || !res.filePaths[0]) return;
    const destDir = res.filePaths[0];

    const exists = p => fs.existsSync(p);
    let plan = planDownloads(picked, destDir, exists, CASELESS_DISK);
    const clashes = plan.filter(p => p.exists);
    if (clashes.length) plan = applyConflictChoice(plan, await askDownloadConflicts(clashes, destDir), exists, CASELESS_DISK);

    // Downloads take the upload queue and its cap. Every transfer opens its own
    // SFTP channel, and a selection started all at once ran past the server's
    // session limit (OpenSSH allows 10), so about half of it failed.
    plan.forEach(({ entry, local }) => enqueueUpload(done => {
        const t = addTransfer(entry.name, 'down', entry.size);
        t.tab = tab; t.local = local; t.remote = pjoin(dir, entry.name);
        startTransfer(t, 'fastGet ' + entry.name, e => {
            // A transfer that never got a connection failed too; it used to
            // be dropped without a word.
            if (e && !wasCancelled(t)) noteUploadError(entry.name, e, 'download', tab);
            done();
        });
    }, tab));
}

// Windows and macOS disks ignore case by default, so README and readme are one file there.
const CASELESS_DISK = process.platform === 'win32' || process.platform === 'darwin';

// The server picks remote names, so they are cleaned before they touch the
// local disk: no path parts (a hostile name could otherwise aim outside the
// folder), none of the characters Windows refuses, no trailing dots or spaces
// (Windows drops them, so "run.exe." would land as run.exe), and no device
// names — CON, NUL, COM1… open a device rather than a file, whatever follows
// the dot.
const WIN_DEVICE = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\.|$)/i;
function safeLocalName(name, fallback) {
    let s = String(name == null ? '' : name).replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/[ .]+$/, '');
    if (WIN_DEVICE.test(s)) s = '_' + s;
    return s || fallback;
}

// "report.pdf" → "report (2).pdf", the way the OS names a second copy.
function numberedName(name, n) {
    const ext = path.extname(name);
    return name.slice(0, name.length - ext.length) + ' (' + n + ')' + ext;
}

// Where each picked file lands. Two remote names that come out the same once
// cleaned ("a:b" and "a_b", or README and readme on a caseless disk) get a
// file each, instead of the second silently replacing the first. Each claims
// its .part name too, so "a" and "a.part" picked together never share a file
// while both are on their way down.
function planDownloads(entries, destDir, exists, caseless) {
    const key = p => (caseless ? p.toLowerCase() : p);
    const taken = new Set();
    const free = p => !taken.has(key(p)) && !taken.has(key(p + '.part'));
    return entries.map(entry => {
        const safe = safeLocalName(entry.name, 'download');
        let local = path.join(destDir, safe);
        for (let n = 1; !free(local); n++) local = path.join(destDir, numberedName(safe, n));
        taken.add(key(local)); taken.add(key(local + '.part'));
        return { entry, local, exists: exists(local) };
    });
}

// choice: 'overwrite' keeps the plan, 'skip' drops the files already there,
// 'keep' gives each of them the next free numbered name.
function applyConflictChoice(plan, choice, exists, caseless) {
    if (choice === 'overwrite') return plan;
    if (choice !== 'keep') return plan.filter(p => !p.exists);
    const key = p => (caseless ? p.toLowerCase() : p);
    const taken = new Set(plan.map(p => key(p.local)));
    return plan.map(p => {
        if (!p.exists) return p;
        const dir = path.dirname(p.local), base = path.basename(p.local);
        let local = p.local;
        for (let n = 1; n < 10000 && (taken.has(key(local)) || exists(local)); n++) local = path.join(dir, numberedName(base, n));
        taken.add(key(local));
        return { entry: p.entry, local, exists: false };
    });
}

// One question for the whole batch. The dialog has two buttons, so the three
// answers take at most two steps: overwrite or not, then keep both or skip.
// Overwrite is the destructive one, so Enter cannot pick it.
async function askDownloadConflicts(clashes, destDir) {
    const n = clashes.length;
    const list = clashes.slice(0, 6).map(p => '· ' + path.basename(p.local)).join('\n') +
        (n > 6 ? '\n· …and ' + (n - 6) + ' more' : '');
    const overwrite = await dialog.confirm(
        (n === 1 ? 'A file with this name is' : n + ' files with these names are') + ' already in ' + destDir + ':\n\n' + list +
        '\n\nOverwrite ' + (n === 1 ? 'it' : 'them') + '?',
        { title: 'Files already exist', okLabel: 'Overwrite', cancelLabel: 'Don\'t overwrite', danger: true });
    if (overwrite) return 'overwrite';
    const example = numberedName(path.basename(clashes[0].local), 1);
    const keep = await dialog.confirm(
        'Keep both? ' + (n === 1 ? 'The download is' : 'The downloads are') + ' saved under a new name, such as "' + example + '".\n\n' +
        'Otherwise ' + (n === 1 ? 'it is' : 'they are') + ' skipped, and the rest still download.',
        { title: 'Files already exist', okLabel: 'Keep both', cancelLabel: 'Skip' });
    return keep ? 'keep' : 'skip';
}

async function deleteSelected(dir, v) {
    v = v || PANE;
    const picked = v.selected();
    if (!picked.length) return;
    const tab = v.tab(); if (!tab) return;
    const dirs = picked.filter(isRealDir).length;
    const files = picked.length - dirs;
    const bits = [];
    if (files) bits.push(files + ' file' + (files === 1 ? '' : 's'));
    if (dirs) bits.push(dirs + ' folder' + (dirs === 1 ? '' : 's') + ' and everything inside');

    const ok = await dialog.confirm(
        'Delete ' + bits.join(' and ') + '?\nThis cannot be undone.',
        { danger: true, okLabel: 'Delete ' + picked.length }
    );
    if (!ok) return;

    const fsp = providerFor(tab);
    fsp.ready(async err => {
        if (err) return dialog.notify(errors.describe(err), { kind: 'error', title: 'SFTP error' });
        v.setBusy(true); v.showLoader();
        const failed = [];
        for (const entry of picked) {
            const full = pjoin(dir, entry.name);
            try {
                if (isRealDir(entry)) await rmTree(fsp, full);
                else await pUnlink(fsp, full);
            } catch (e) { failed.push(entry.name + ' — ' + errors.describe(e).split('\n')[0]); }
        }
        v.setBusy(false);
        v.clearSelection(false);
        v.refresh();
        if (failed.length) {
            dialog.notify(failed.length + ' item(s) could not be deleted:\n\n' + failed.slice(0, 8).join('\n'),
                { kind: 'error', title: 'Delete failed' });
        }
    });
}

// The shared context menu measures itself and flips at the window edge. The
// file browser used to draw its own, which assumed it was always 180px tall —
// so near the bottom of the pane it ran off-screen — and which never closed on
// Escape, a scroll, or the window losing focus.
function showFileMenu(x, y, entry, dir, v) {
    v = v || PANE;
    const I = ctxmenu.ICONS;
    const items = [];
    const picked = v.selected();

    if (picked.length > 1) {
        const files = picked.filter(e => !e.isDir).length;
        if (files) items.push({ label: 'Download ' + files + ' file' + (files === 1 ? '' : 's') + '…', icon: I.download, act: () => downloadSelected(dir, v) });
        items.push({ sep: true });
        items.push({ label: 'Clear selection', icon: I.x, act: () => v.clearSelection() });
        items.push({ label: 'Delete ' + picked.length + ' items', icon: I.trash, danger: true, act: () => deleteSelected(dir, v) });
    } else {
        if (entry.isDir) items.push({ label: 'Open', icon: I.folder, act: () => v.list(pjoin(dir, entry.name)) });
        else {
            items.push({ label: 'Open with…', icon: I.open, act: () => openWithEditor(entry, dir, v) });
            items.push({ label: 'Download…', icon: I.download, act: () => downloadEntry(entry, dir, v) });
        }
        items.push({ sep: true });
        items.push({ label: 'Rename…', icon: I.rename, act: () => renameEntry(entry, dir, v) });
        items.push({ label: 'Delete', icon: I.trash, danger: true, act: () => deleteEntry(entry, dir, v) });
    }
    ctxmenu.open(x, y, items, { title: picked.length > 1 ? picked.length + ' selected' : entry.name });
}


function busy() { return sftpState.loading; }

// The file actions below serve two views: this sidebar pane, and the FTP tab
// (ftptab.js), which keeps its own listing and passes its own view. Each view
// says which server it browses, where, and how to redraw.
const PANE = {
    tab: () => getSftpTab(),
    cwd: () => sftpState.cwd,
    busy: () => busy(),
    setBusy: on => setBusy(on),
    showLoader: () => renderSftpLoader(),
    redraw: () => renderSftpTable(),
    refresh: () => sftpRefresh(),
    selected: () => selectedEntries(),
    clearSelection: render => clearFileSelection(render),
    list: dir => sftpList(dir)
};

// Something changed at `changedPath` on this tab's server (somewhere unknown,
// when it is left out); whichever view shows that folder re-reads it. Every
// finished upload and save lands here, so a folder of 500 files used to cost
// 500 listings, each blanking the table, even when the files went to a folder
// nobody was looking at. Now a change elsewhere costs nothing, and a burst
// collapses into one quiet re-read once it has settled.
function remoteChanged(tab, changedPath) {
    if (!tab || tab.closed) return;
    const dirOf = p => { const i = p.lastIndexOf('/'); return i > 0 ? p.slice(0, i) : '/'; };
    const view = tab.fileView;
    if (view) {
        if (changedPath && typeof view.cwd === 'function' && dirOf(changedPath) !== view.cwd()) return;
        return view.refresh();
    }
    if (sftpState.tabId !== tab.id) return;
    if (changedPath && dirOf(changedPath) !== sftpState.cwd) return;
    if (sftpState.changeTimer) return;
    sftpState.changeTimer = setTimeout(() => {
        sftpState.changeTimer = null;
        // A listing on its way in (the user navigating) will show the change
        // anyway, and re-reading here would supersede it.
        if (sftpState.tabId === tab.id && !tab.closed && !sftpState.loading) sftpRefresh(true);
    }, 500);
}


function pList(fsp, p) { return new Promise((res, rej) => fsp.list(p, (e, l) => e ? rej(e) : res(l))); }
function pUnlink(fsp, p) { return new Promise((res, rej) => fsp.unlink(p, e => e ? rej(e) : res())); }
function pRmdir(fsp, p) { return new Promise((res, rej) => fsp.rmdir(p, e => e ? rej(e) : res())); }

const MAX_DEPTH = 40;

// A link to a folder is listed as a folder so it opens as one, but deleting it
// must remove the link alone. Recursing into it deleted the contents of the
// folder it pointed at, wherever that was.
function isRealDir(en) { return !!en.isDir && !en.isLink; }

// Returns null when the tree could not be read, so callers can refuse to delete
// rather than showing a falsely reassuring "0 items".
async function countTree(fsp, dir, depth) {
    depth = depth || 0;
    if (depth > MAX_DEPTH) return null;
    let n = 0;
    let list;
    try { list = await pList(fsp, dir); }
    catch (e) { return depth === 0 ? null : 0; }
    for (const it of list) {
        n++;
        if (isRealDir(it)) {
            const sub = await countTree(fsp, pjoin(dir, it.name), depth + 1);
            if (sub === null) return null;
            n += sub;
        }
    }
    return n;
}

async function rmTree(fsp, dir, depth) {
    depth = depth || 0;
    if (depth > MAX_DEPTH) throw new Error('Directory nesting is deeper than ' + MAX_DEPTH + ' levels; stopping.');
    const list = await pList(fsp, dir);
    for (const it of list) {
        const full = pjoin(dir, it.name);
        if (isRealDir(it)) await rmTree(fsp, full, depth + 1);
        else await pUnlink(fsp, full);
    }
    await pRmdir(fsp, dir);
}

function badName(name) {
    if (!name) return 'Enter a name.';
    if (name === '.' || name === '..') return 'That name is reserved.';
    if (name.includes('/')) return 'A name cannot contain "/".';
    if (name.includes('\0')) return 'That name contains an invalid character.';
    return null;
}

async function renameEntry(entry, dir, v) {
    v = v || PANE;
    if (v.busy()) return;
    const r = await modal.askInput({ title: 'Rename', okLabel: 'Rename', fields: [{ key: 'name', label: 'New name', value: entry.name }] });
    if (!r) return;
    const next = (r.name || '').trim();
    if (next === entry.name) return;
    const bad = badName(next);
    if (bad) return dialog.notify(bad, { kind: 'warn' });

    const tab = v.tab(); if (!tab) return;
    const fsp = providerFor(tab);
    fsp.ready(err => {
        if (err) return dialog.notify(errors.describe(err), { kind: 'error', title: 'SFTP error' });
        fsp.rename(pjoin(dir, entry.name), pjoin(dir, next), { retry: entry.name },
            e => {
                if (e) dialog.notify('Could not rename ' + entry.name + ':\n\n' + errors.describe(e), { kind: 'error', title: 'Rename failed' });
                v.refresh();
            });
    });
}

function deleteEntry(entry, dir, v) {
    v = v || PANE;
    if (v.busy()) return;
    const full = pjoin(dir, entry.name);
    const tab = v.tab(); if (!tab) return;
    const fsp = providerFor(tab);
    fsp.ready(async err => {
        if (err) return dialog.notify(errors.describe(err), { kind: 'error', title: 'SFTP error' });
        try {
            if (isRealDir(entry)) {
                v.setBusy(true); v.showLoader();
                let n;
                try { n = await countTree(fsp, full); }
                finally { v.setBusy(false); }
                if (n === null) {
                    // Without this the pane stays on "Loading…" for good.
                    v.redraw();
                    return dialog.notify('Could not read the contents of "' + entry.name + '". Nothing was deleted.', { kind: 'error' });
                }
                v.redraw();
                const msg = n === 0
                    ? `Delete empty folder "${entry.name}"?`
                    : `"${entry.name}" contains ${n} item${n === 1 ? '' : 's'}.\nAre you sure you want to delete the folder and all ${n} of them? This cannot be undone.`;
                const ok = await dialog.confirm(msg, { danger: true, okLabel: n ? `Delete ${n} item${n === 1 ? '' : 's'}` : 'Delete' });
                if (!ok) return;
                v.setBusy(true); v.showLoader();
                try { await rmTree(fsp, full); }
                catch (e) { dialog.notify('Delete stopped partway through:\n\n' + errors.describe(e), { kind: 'error', title: 'Delete failed' }); }
                finally { v.setBusy(false); v.refresh(); }
            } else {
                const ok = await dialog.confirm(entry.isLink
                    ? `Delete the link "${entry.name}"?\nOnly the link is removed; what it points to is left alone.`
                    : `Delete file "${entry.name}"?`, { danger: true, okLabel: 'Delete' });
                if (!ok) return;
                fsp.unlink(full, { retry: entry.name },
                    e => {
                        if (e) dialog.notify('Could not delete ' + entry.name + ':\n\n' + errors.describe(e), { kind: 'error', title: 'Delete failed' });
                        v.refresh();
                    });
            }
        } catch (e) {
            v.setBusy(false);
            dialog.notify(errors.describe(e), { kind: 'error', title: 'Delete failed' });
        }
    });
}

async function newSftpFile(v) {
    v = v || PANE;
    if (v.busy() || !v.tab()) return;
    const r = await modal.askInput({ title: 'New File', okLabel: 'Create', fields: [{ key: 'name', label: 'File name', placeholder: 'notes.txt' }] });
    if (!r) return;
    const name = (r.name || '').trim();
    const bad = badName(name);
    if (bad) return dialog.notify(bad, { kind: 'warn' });
    const cwd = v.cwd(); if (!cwd || !v.tab()) return;
    const fsp = providerFor(v.tab());
    fsp.ready(err => {
        if (err) return dialog.notify(errors.describe(err), { kind: 'error', title: 'SFTP error' });
        fsp.createEmpty(pjoin(cwd, name), { exclusive: true }, e => {
            if (e) {
                const why = fsp.errCode(e) === 'EEXIST' || /exist/i.test(e.message || '')
                    ? 'A file named "' + name + '" already exists here.'
                    : errors.describe(e);
                return dialog.notify(why, { kind: 'error', title: 'Create failed' });
            }
            v.refresh();
        });
    });
}

async function newSftpFolder(v) {
    v = v || PANE;
    if (v.busy() || !v.tab()) return;
    const r = await modal.askInput({ title: 'New Folder', okLabel: 'Create', fields: [{ key: 'name', label: 'Folder name', placeholder: 'uploads' }] });
    if (!r) return;
    const name = (r.name || '').trim();
    const bad = badName(name);
    if (bad) return dialog.notify(bad, { kind: 'warn' });
    const cwd = v.cwd(); if (!cwd || !v.tab()) return;
    const fsp = providerFor(v.tab());
    fsp.ready(err => {
        if (err) return dialog.notify(errors.describe(err), { kind: 'error', title: 'SFTP error' });
        fsp.mkdir(pjoin(cwd, name), e => {
            if (e) dialog.notify('Could not create "' + name + '":\n\n' + errors.describe(e), { kind: 'error', title: 'Create failed' });
            v.refresh();
        });
    });
}

async function downloadEntry(entry, dir, v) {
    v = v || PANE;
    if (v.busy()) return;
    const tab = v.tab(); if (!tab) return;
    let res;
    // A cleaned name only: a hostile server can put anything in `filename`,
    // and a path here would aim the save dialog at a folder of its choosing.
    const suggested = safeLocalName(entry.name, 'download');
    try { res = await ipcRenderer.invoke('save-dialog', { defaultPath: suggested }); }
    catch (e) { return dialog.notify('Could not open the save dialog:\n\n' + errors.describe(e), { kind: 'error' }); }
    if (!res || res.canceled || !res.filePath) return;

    const t = addTransfer(entry.name, 'down', entry.size);
    t.tab = tab; t.local = res.filePath; t.remote = pjoin(dir, entry.name);

    startTransfer(t, 'fastGet ' + entry.name, (e, info) => {
        if (!info.started) { if (e && !wasCancelled(t)) dialog.notify(errors.describe(e), { kind: 'error', title: 'SFTP error' }); return; }
        if (e && !wasCancelled(t)) {
            dialog.notify('Could not download ' + entry.name + ':\n\n' + errors.describe(e), { kind: 'error', title: 'Download failed' });
        }
    });
}
// Files fetched for editing are copies of remote configs and keys, so where
// they land matters. The old path was os.tmpdir()/sshell/<tab id>, which is
// predictable — tab ids come from the clock — and mkdir does not repair a
// directory somebody else created first. On a shared machine another local
// account could pre-create or symlink it and read everything opened through
// here. mkdtemp picks an unguessable name and fails outright if it cannot
// create it, so the directory is always ours.
function tempDirFor(tab) {
    if (tab._tmpDir && fs.existsSync(tab._tmpDir)) return tab._tmpDir;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sshell-'));
    // mkdtemp is already 0700 on POSIX; this is belt and braces for umask
    // oddities and is a no-op on Windows, where ACLs govern instead.
    try { fs.chmodSync(root, 0o700); } catch (e) {}
    tab._tmpDir = root;
    return root;
}

// The whole directory goes when the tab does, not just the files still watched.
function removeTempDir(tab) {
    if (!tab || !tab._tmpDir) return;
    const dir = tab._tmpDir;
    tab._tmpDir = null;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { errors.record('sftp.tmp', e, dir); }
}

function openWithEditor(entry, dir, v) {
    v = v || PANE;
    if (v.busy()) return;
    const tab = v.tab(); if (!tab) return;

    let tmpDir;
    try { tmpDir = tempDirFor(tab); }
    catch (e) {
        return dialog.notify('Could not create a temporary folder:\n\n' + errors.describe(e), { kind: 'error' });
    }

    const safeName = safeLocalName(entry.name, 'file');
    const remote = pjoin(dir, entry.name);
    // Two remote files with the same basename would otherwise share one temp path.
    const bucket = crypto.createHash('sha1').update(dir).digest('hex').slice(0, 8);
    const local = path.join(tmpDir, bucket + '-' + safeName);

    // A file opened earlier is still watched for save-back, and its local copy
    // dates from that moment — so reopening it showed what the server had back
    // then, and anything changed there since (another user, a deploy, a cron
    // job) stayed invisible. Fetch a fresh copy every time, unless local edits
    // have not reached the server: a new download would land on top of them
    // and the watcher would push the old contents back.
    const existing = (tab._watchers || []).find(w => w.remote === remote);
    if (existing) {
        if (existing.debounce || existing.uploading || existing.pending || existing.dirty) { openLocalFile(local); return; }
        existing.drop();
    }

    const t = addTransfer(entry.name, 'down', entry.size);
    t.tab = tab; t.local = local; t.remote = remote;
    // What the server holds as the copy is taken, so a save can tell whether
    // someone else wrote to the file in the meantime. Asked alongside the
    // download, on the browse channel, so it costs no extra wait.
    const stamp = statNow(providerFor(tab), remote);

    startTransfer(t, 'fastGet ' + entry.name, async (e, info) => {
        if (!info.started) { if (e && !wasCancelled(t)) dialog.notify(errors.describe(e), { kind: 'error', title: 'SFTP error' }); return; }
        if (wasCancelled(t)) return;
        if (e) return dialog.notify('Could not download ' + entry.name + ':\n\n' + errors.describe(e), { kind: 'error', title: 'Download failed' });
        if (!(await confirmIfExecutable(entry.name))) {
            try { fs.unlinkSync(local); } catch (err) {}
            return;
        }
        openLocalFile(local);
        watchAndReupload(tab, local, remote, entry.name, await stamp);
    });
}

// Handing an arbitrary extension to the OS handler is execution: .exe/.scr/.hta
// on Windows, .desktop on Linux. Help files, management consoles and Explorer
// commands run code too, and a disk image mounts with one click and shows
// whatever executables it carries.
const EXECUTABLE_EXT = new Set([
    '.exe', '.com', '.scr', '.bat', '.cmd', '.pif', '.msi', '.msp', '.cpl', '.hta',
    '.jar', '.js', '.jse', '.vbs', '.vbe', '.wsf', '.wsh', '.ps1', '.psm1', '.reg',
    '.lnk', '.url', '.desktop', '.appref-ms', '.sh', '.run', '.bin', '.app', '.command',
    '.chm', '.msc', '.scf', '.iso', '.vhd', '.vhdx'
]);

async function confirmIfExecutable(name) {
    // Windows silently strips trailing dots and spaces from a filename, so a
    // remote server naming a file "run.exe " or "run.exe." would land on disk as
    // "run.exe" while path.extname sees ".exe " / "." and slips past the list.
    const clean = String(name || '').replace(/[ .]+$/, '');
    const ext = (path.extname(clean) || '').toLowerCase();
    if (!EXECUTABLE_EXT.has(ext)) return true;
    return dialog.confirm(
        '"' + name + '" is a ' + ext + ' file.\n\n' +
        'Opening it hands it to your operating system, which may RUN it rather than ' +
        'display it. The name and extension came from the remote server. Only continue ' +
        'if you are certain this file is safe.',
        { danger: true, okLabel: 'Open anyway', cancelLabel: 'Cancel', title: 'This file may execute' }
    );
}

function openLocalFile(local) {
    if (process.platform === 'win32') {
        try {
            const child = child_process.spawn('rundll32.exe', ['shell32.dll,OpenAs_RunDLL', local], { detached: true, stdio: 'ignore' });
            child.on('error', e => errors.record('openLocalFile', e, local));
            child.unref();
            return;
        } catch (e) { errors.record('openLocalFile', e, local); }
    }
    require('electron').shell.openPath(local).then(
        msg => { if (msg) dialog.notify('Could not open the file:\n\n' + msg, { kind: 'error' }); },
        e => dialog.notify('Could not open the file:\n\n' + errors.describe(e), { kind: 'error' })
    );
}

// Called when the tab closes, which is the only time a watch ends: an editor
// keeps a file open for as long as it likes, and the old 30-minute expiry
// deleted the copy from under it and stopped saving its edits.
function stopWatchers(tab, silent) {
    const list = tab._watchers || [];
    tab._watchers = [];
    const stranded = [];
    list.forEach(w => {
        try { w.watcher && w.watcher.close(); } catch (e) {}
        // A save still inside the 400ms debounce, mid-upload, queued behind
        // one, or refused or failed (dirty) would vanish without a word when
        // the tab closed.
        if (w.debounce || w.uploading || w.pending || w.dirty) stranded.push(w);
        clearTimeout(w.debounce);
        w.debounce = null;
    });
    if (stranded.length && !silent) {
        const lines = stranded.slice(0, 6).map(w => '· ' + w.name + '\n   ' + w.local);
        dialog.notify(
            'The session closed before these edits finished uploading:\n\n' + lines.join('\n') +
            (stranded.length > 6 ? '\n· …and ' + (stranded.length - 6) + ' more' : '') +
            '\n\nThe local copies above have been kept so you can re-upload them.',
            { kind: 'warn', title: 'Edits not uploaded' }
        );
    }
    // Temp files for cleanly-finished edits are no longer needed; stranded ones
    // are deliberately left behind.
    list.filter(w => stranded.indexOf(w) < 0).forEach(w => {
        try { fs.unlinkSync(w.local); } catch (e) {}
    });
    // Callers use this to decide whether the temp directory can go.
    return stranded;
}

// `stamp` is what statNow saw on the server when the copy was taken. dirty:
// edits saved locally that have not reached the server (a failed save, or an
// overwrite the user turned down), so the copy must not be thrown away.
function watchAndReupload(tab, local, remote, name, stamp) {
    const rec = { local, remote, name, stamp: stamp || null, watcher: null, debounce: null, uploading: false, pending: false, dirty: false, lastMtime: 0 };
    tab._watchers = tab._watchers || [];
    tab._watchers.push(rec);

    const drop = () => {
        try { rec.watcher && rec.watcher.close(); } catch (e) {}
        clearTimeout(rec.debounce);
        rec.debounce = null;
        tab._watchers = (tab._watchers || []).filter(w => w !== rec);
        // Never delete a file whose contents have not reached the server yet:
        // the failure dialog points the user at this exact path.
        if (!rec.uploading && !rec.pending && !rec.dirty) { try { fs.unlinkSync(local); } catch (e) {} }
    };
    rec.drop = drop;

    const upload = () => {
        if (tab.closed) return drop();
        // A save that lands mid-upload used to be dropped silently; queue it and
        // run one more pass once the current transfer finishes.
        if (rec.uploading) { rec.pending = true; return; }
        rec.uploading = true;
        saveBack(tab, rec).then(outcome => {
            rec.uploading = false;
            // A cancel or a refused overwrite is the user's answer for the
            // saves queued behind it too; the next save asks again.
            if (outcome !== 'saved') { rec.pending = false; return; }
            if (rec.pending) { rec.pending = false; setTimeout(upload, 150); return; }
            rec.dirty = false;
            remoteChanged(tab, remote);
        }, e => {
            rec.uploading = false;
            // Clear the queued flag before reporting, or a failed save leaves
            // pending stuck true.
            const hadPending = rec.pending;
            rec.pending = false;
            dialog.notify(
                'Could not save ' + name + ' back to the server:\n\n' + errors.describe(e) +
                '\n\nYour edits are still in the local copy at:\n' + local,
                { kind: 'error', title: 'Save failed' }
            );
            if (hadPending) setTimeout(upload, 500);
        });
    };

    const onChange = () => {
        let mtime = 0;
        try { mtime = fs.statSync(local).mtimeMs; } catch (e) { return; }
        if (mtime === rec.lastMtime) return;
        rec.lastMtime = mtime;
        rec.dirty = true;
        clearTimeout(rec.debounce);
        rec.debounce = setTimeout(() => { rec.debounce = null; upload(); }, 400);
    };

    // Directory watching is unavailable on some network/virtual filesystems,
    // or can fail later; polling still catches saves, just a little later.
    const poll = () => {
        const timer = setInterval(() => { if (tab.closed) { clearInterval(timer); return; } onChange(); }, 1500);
        rec.watcher = { close: () => clearInterval(timer) };
    };
    // The folder is watched, not the file: editors on Windows (and vim/emacs
    // everywhere) save by writing a temp file and renaming it over the target,
    // which a watch on the old file would never see.
    try {
        const w = fs.watch(path.dirname(local), (ev, changed) => {
            if (!changed || path.basename(changed) !== path.basename(local)) return;
            onChange();
        });
        rec.watcher = w;
        w.on('error', e => {
            errors.record('fs.watch', e, local);
            try { w.close(); } catch (err) {}
            if (rec.watcher === w && !tab.closed) poll();
        });
    } catch (e) {
        errors.record('fs.watch', e, local);
        poll();
    }

    try { rec.lastMtime = fs.statSync(local).mtimeMs; } catch (e) {}
}

// --- putting a saved edit back on the server ---

// What the server has at `p` now: { isDir, size, mtime, mode?, uid?, gid? },
// { missing: true } when nothing is there, or null when it could not be told.
function statNow(fsp, p) {
    return new Promise(res => fsp.stat(p, (e, st) => {
        if (!e && st) return res(st);
        // SFTP reports a missing file as status 2 (SSH_FX_NO_SUCH_FILE).
        const missing = fsp.errCode(e) === 'ENOENT' || (e && e.code === 2) || /no such file/i.test((e && e.message) || '');
        res(missing ? { missing: true } : null);
    }));
}

// Whether the file changed on the server between two looks. A side that could
// not be read proves nothing either way.
function changedSince(before, now) {
    if (!before || !now) return false;
    if (before.missing || now.missing) return !!before.missing !== !!now.missing;
    return before.mtime !== now.mtime || before.size !== now.size;
}

// SFTP says permission denied as status 3 (SSH_FX_PERMISSION_DENIED).
function isDenied(fsp, e) {
    const code = fsp.errCode(e);
    return code === 'EACCES' || code === 'EPERM' || (e && e.code === 3) || /permission denied/i.test((e && e.message) || '');
}

// A hidden name in the same folder, so the final rename stays on one
// filesystem, and a random part so two saves never collide.
function siblingTemp(target) {
    return pjoin(pjoin(target, '..'), '.' + pbase(target) + '.sshell-' + crypto.randomBytes(4).toString('hex') + '.tmp');
}

function confirmOverwrite(rec, now) {
    if (now.missing) {
        return dialog.confirm('"' + rec.name + '" has been deleted from the server since you opened it.\n\nSave your copy there again?',
            { title: 'File deleted on the server', okLabel: 'Save again', cancelLabel: 'Don\'t save' });
    }
    return dialog.confirm(
        '"' + rec.name + '" changed on the server after you opened it: someone or something else wrote to it.\n\n' +
        'Overwrite it with your version? If not, your edits stay only in the local copy at:\n' + rec.local,
        { title: 'File changed on the server', okLabel: 'Overwrite', cancelLabel: 'Keep theirs', danger: true });
}

// Uploads the local copy to `remotePath` as a listed transfer. Resolves
// { e, cancelled, size }; never rejects.
function putForSave(tab, rec, remotePath, inPlace) {
    return new Promise(res => {
        let size = 0;
        try { size = fs.statSync(rec.local).size; } catch (e) { return res({ e, cancelled: false, size }); }
        const t = addTransfer(rec.name + ' (save)', 'up', size);
        t.tab = tab; t.local = rec.local; t.remote = remotePath;
        // Writing in place truncates the real file first, so a cancel there
        // must leave it rather than delete it. A temp file is ours to remove.
        t.keepRemoteOnCancel = inPlace;
        startTransfer(t, 'fastPut ' + rec.name, e => res({ e: wasCancelled(t) ? null : e, cancelled: wasCancelled(t), size }));
    });
}

function removeQuietly(fsp, p) {
    fsp.unlink(p, e => { if (e && fsp.errCode(e) !== 'ENOENT') errors.record('sftp.save.cleanup', e, p); });
}

// The new file would get the server's default mode and the uploader as owner:
// a script lost its execute bit and a private key turned world-readable. Both
// are copied from the file being replaced. Only root may give a file away, so
// a refused chown is expected and ignored; it is done first because it can
// clear the setuid bits that chmod then puts back.
async function carryAttrs(fsp, tmp, now) {
    if (!now || now.missing) return;
    if (now.uid != null && now.gid != null && typeof fsp.chown === 'function') {
        await new Promise(res => fsp.chown(tmp, now.uid, now.gid, () => res()));
    }
    if (now.mode != null && typeof fsp.chmod === 'function') {
        await new Promise(res => fsp.chmod(tmp, now.mode & 0o7777, e => { if (e) errors.record('sftp.save.chmod', e, tmp); res(); }));
    }
}

// Swaps the uploaded copy in under the real name. posix-rename does it in one
// step where the server has it. Otherwise SFTP's rename refuses an existing
// name, so the old file is removed first: the name is missing only for the
// moment between the two calls, with the new contents already complete.
async function replaceWith(fsp, tmp, target, size) {
    const rename = opts => new Promise((res, rej) => fsp.rename(tmp, target, opts, e => e ? rej(e) : res()));
    try { return await rename({ overwrite: true }); }
    catch (first) {
        // Never remove the original unless its replacement is really there.
        const copy = await statNow(fsp, tmp);
        if (!copy || copy.missing || copy.size !== size) { removeQuietly(fsp, tmp); throw first; }
        try { await pUnlink(fsp, target); }
        catch (e) { if (fsp.errCode(e) !== 'ENOENT' && !(e && e.code === 2)) { removeQuietly(fsp, tmp); throw e; } }
        try { await rename({}); }
        catch (e) {
            const kept = new Error((e && e.message || String(e)) + '\n\nThe old file was removed, but the new copy could not take its name. It is on the server as ' + tmp + '.');
            kept.code = e && e.code;
            throw kept;
        }
    }
}

// Puts a saved edit back without ever leaving the live file half-written: the
// copy goes up under a temporary name beside it and is renamed over it once
// complete, so a dropped connection or a full disk leaves the original intact.
// Resolves 'saved', 'cancelled' or 'declined'; rejects with what went wrong.
async function saveBack(tab, rec) {
    const fsp = providerFor(tab);
    await new Promise((res, rej) => fsp.ready(e => e ? rej(e) : res()));
    const now = await statNow(fsp, rec.remote);
    if (changedSince(rec.stamp, now) && !(await confirmOverwrite(rec, now))) return 'declined';
    // Replace what a link points at, not the link: renaming over a symlink
    // would swap it for a plain file.
    const target = now && now.missing ? rec.remote
        : await new Promise(res => fsp.realpath(rec.remote, (e, abs) => res(e || !abs ? rec.remote : abs)));
    const tmp = siblingTemp(target);
    let r = await putForSave(tab, rec, tmp, false);
    if (r.cancelled) return 'cancelled';
    if (r.e) {
        // Anything but a refusal to create it may have left part of it behind.
        if (!isDenied(fsp, r.e)) { removeQuietly(fsp, tmp); throw r.e; }
        // No room for a temporary file beside it (a folder the user may not
        // write to, holding a file they may): write in place, as before.
        r = await putForSave(tab, rec, target, true);
        if (r.cancelled) return 'cancelled';
        if (r.e) throw r.e;
    } else {
        await carryAttrs(fsp, tmp, now);
        await replaceWith(fsp, tmp, target, r.size);
    }
    rec.stamp = await statNow(fsp, rec.remote);
    return 'saved';
}


// A dropped folder can fan out into hundreds of files; batching them keeps the
// SSH connection from hitting its channel limit and stalling every transfer.
// A multi-file download goes through the same queue and cap.
const MAX_ACTIVE_UPLOADS = 4;
let uploadQueue = [];
let activeUploads = 0;
let uploadErrors = [];
let uploadErrorTimer = null;

// verb: 'upload' (the default) or 'download', which get a dialog each. An error
// from a tab closed by the time the batch is reported is left out: the user
// closed it, and a dialog about it afterwards only confused.
function noteUploadError(name, e, verb, tab) {
    uploadErrors.push({ line: name + ' — ' + (e && e.message || e), verb: verb || 'upload', tab: tab || null });
    clearTimeout(uploadErrorTimer);
    // Batch the report: one dialog for a failed folder beats one per file.
    uploadErrorTimer = setTimeout(() => {
        const batch = uploadErrors.filter(x => !(x.tab && x.tab.closed));
        uploadErrors = [];
        ['upload', 'download'].forEach(v => {
            const lines = batch.filter(x => x.verb === v).map(x => x.line);
            if (!lines.length) return;
            const list = lines.slice(0, 10);
            const more = lines.length - list.length;
            dialog.notify(
                lines.length + ' item' + (lines.length === 1 ? '' : 's') + ' failed to ' + v + ':\n\n' +
                list.join('\n') + (more > 0 ? '\n…and ' + more + ' more.' : ''),
                { kind: 'error', title: v === 'upload' ? 'Upload failed' : 'Download failed' }
            );
        });
    }, 600);
}

let pumping = false;

function pumpUploads() {
    // A job can fail synchronously (the provider rejects immediately, statSync throws), calling done() inside the loop and re-entering pumpUploads.
    if (pumping) return;
    pumping = true;
    try {
        while (activeUploads < MAX_ACTIVE_UPLOADS && uploadQueue.length) {
            const job = uploadQueue.shift();
            activeUploads++;
            let finished = false;
            // Idempotent: ssh2 can invoke a transfer callback more than once, and
            // a double decrement drove the counter negative and broke the cap.
            job(() => {
                if (finished) return;
                finished = true;
                activeUploads--;
                pumpUploads();
            });
        }
    } finally { pumping = false; }
}
// The job is tagged with its tab so closing the tab can drop what is queued.
function enqueueUpload(job, tab) { job.tab = tab || null; uploadQueue.push(job); pumpUploads(); }

function uploadFile(localPath, remotePath, tab) {
    tab = tab || getSftpTab(); if (!tab) return;
    enqueueUpload(done => {
        let total = 0;
        try { total = fs.statSync(localPath).size; }
        catch (e) { noteUploadError(pbase(remotePath), e, 'upload', tab); return done(); }

        const t = addTransfer(pbase(remotePath), 'up', total);
        t.tab = tab; t.local = localPath; t.remote = remotePath;

        startTransfer(t, 'fastPut ' + remotePath, (e, info) => {
            if (!info.started) { if (e && !wasCancelled(t)) noteUploadError(pbase(remotePath), e, 'upload', tab); return done(); }
            if (e && !wasCancelled(t)) noteUploadError(pbase(remotePath), e, 'upload', tab);
            remoteChanged(tab, remotePath);
            done();
        });
    }, tab);
}

// `tab` is captured once at drop time and threaded all the way down. `done`
// runs once this path's folders exist (its files are only queued by then).
function uploadPath(localPath, remoteParent, depth, tab, done) {
    depth = depth || 0;
    tab = tab || getSftpTab();
    done = done || (() => {});
    if (!tab) return done();
    const failed = (name, e) => { noteUploadError(name, e, 'upload', tab); done(); };
    if (depth > MAX_DEPTH) return failed(path.basename(localPath), new Error('nesting deeper than ' + MAX_DEPTH + ' levels'));
    let st;
    try { st = fs.lstatSync(localPath); }
    catch (e) { return failed(path.basename(localPath), e); }
    if (st.isSymbolicLink()) return done();

    const base = path.basename(localPath);
    const remote = pjoin(remoteParent, base);

    if (st.isDirectory()) {
        const fsp = providerFor(tab);
        fsp.ready(err => {
            if (err) return failed(base, err);
            // An existing directory is fine; anything else means the children
            // have nowhere to land, so stop instead of recursing blindly.
            fsp.mkdir(remote, mkErr => {
                if (mkErr) {
                    fsp.stat(remote, (statErr, st) => {
                        const exists = !statErr && st && st.isDir;
                        if (!exists) return failed(base, mkErr);
                        recurse(fsp);
                    });
                    return;
                }
                recurse(fsp);
            });
        });
    } else {
        if (st.isFile()) uploadFile(localPath, remote, tab);
        done();
    }

    function recurse(fsp) {
        let children = [];
        try { children = fs.readdirSync(localPath); }
        catch (e) { return failed(base, e); }
        if (fsp.caps.parallel) {
            children.forEach(c => uploadPath(path.join(localPath, c), remote, depth + 1, tab));
            return done();
        }
        // One connection, one command at a time: a burst of sibling mkdir/stat
        // would queue ahead of whatever the user browses next. Files finish
        // synchronously, so loop rather than recurse to keep the stack flat.
        let i = 0, inLoop = false, again = false;
        const next = () => {
            if (inLoop) { again = true; return; }
            do {
                again = false;
                if (i >= children.length) return done();
                inLoop = true;
                uploadPath(path.join(localPath, children[i++]), remote, depth + 1, tab, next);
                inLoop = false;
            } while (again);
        };
        next();
    }
}


let transfers = [];
let xferSeq = 1;
function addTransfer(name, dir, total) {
    const t = {
        id: xferSeq++, name, dir, total: total || 0, done: 0, speed: 0, status: 'active',
        cancelled: false, finished: false, abort: null, tab: null, local: null, remote: null,
        _lastBytes: 0, _lastTime: Date.now()
    };
    transfers.push(t); renderTransfers(); return t;
}

function transferById(id) { return transfers.find(t => t.id === id) || null; }

// The transfer connection closes itself when idle; it must not do that out from
// under a running transfer. Grid uploads are not in the list, so they count apart.
const gridPuts = new Map();
function hasActiveTransfers(tabId) {
    return (gridPuts.get(tabId) || 0) > 0 ||
        transfers.some(t => t.tab && t.tab.id === tabId && (t.status === 'active' || t.status === 'cancelling'));
}

// Runs a listed transfer on its server's provider. finishTransfer has already
// settled the row by the time `after(err, { started })` runs.
function startTransfer(t, label, after) {
    t.abort = new AbortController();
    const opts = {
        label, signal: t.abort.signal,
        onProgress: (transferred, total) => stepTransfer(t, transferred, total),
        // A cancel the server never acknowledges must still leave "cancelling…".
        onAbandon: () => finishTransfer(t, null)
    };
    const done = (e, info) => { finishTransfer(t, e); after(e, info); };
    const fsp = providerFor(t.tab);
    if (t.dir === 'up') {
        opts.onWrite = () => { t.wrote = true; };
        return fsp.upload(t.local, t.remote, opts, done);
    }
    // A download is written under a temporary name and takes its real one only
    // once complete. A failure or a cancel then never leaves a truncated file
    // that looks finished, and never deletes a file the user already had by
    // that name.
    t.part = t.local + '.part';
    fsp.download(t.remote, t.part, opts, (e, info) => done(settleDownload(t, e), info));
}

// The end of a download's temporary file: renamed into place on success,
// removed on failure. A cancel is discardPartial's to clean up. Returns the
// error to report, if any.
function settleDownload(t, err) {
    if (t.cancelled) return err;
    if (err) { removePart(t); return err; }
    try { fs.renameSync(t.part, t.local); return null; }
    catch (e) {
        // A program holding the old file open refuses the rename; the complete
        // download is still worth keeping.
        const kept = new Error('The download finished, but could not be saved as ' + t.local + ': ' + (e.message || e) +
            '\n\nThe complete file was kept as ' + t.part + '.');
        kept.code = e.code;
        return kept;
    }
}

// Deferred a moment: the transfer may still hold the file open as it settles.
function removePart(t) {
    if (t.part) setTimeout(() => { try { fs.unlinkSync(t.part); } catch (e) {} }, 150);
}

// A cancelled transfer leaves a truncated file behind; remove it so the user is
// never left with a half-written file that looks complete.
function discardPartial(t) {
    if (t.dir === 'down') return removePart(t);
    if (!t.remote || !t.tab || t.keepRemoteOnCancel) return;
    // Nothing was written yet, so there is no partial file — only whatever was
    // already on the server under that name. Deleting it would destroy a file
    // the transfer never touched.
    if (!t.wrote) return;
    // The transfer's own connection is gone, so clean up over the browsing one.
    const fsp = providerFor(t.tab);
    fsp.ready(err => {
        if (err) return errors.record('sftp.cancel.cleanup', err);
        const cleaned = e => {
            if (e && fsp.errCode(e) !== 'ENOENT') errors.record('sftp.cancel.cleanup', e, t.remote);
            remoteChanged(t.tab, t.remote);
        };
        // Cancelling FTP closes the transfer's connection, and a Windows server
        // keeps the half-written file open until it notices: DELE says "in use".
        if (fsp.caps.parallel) fsp.unlink(t.remote, cleaned);
        else fsp.unlink(t.remote, { retry: t.name }, cleaned);
    });
}

function cancelTransfer(id) {
    const t = transferById(id);
    if (!t || t.status !== 'active' || t.cancelled) return;
    t.cancelled = true;
    t.status = 'cancelling';
    t.speed = 0;
    renderTransfers();
    // The provider aborts at the protocol level; finishTransfer sees the
    // cancelled flag when it settles and removes the partial.
    if (t.abort) t.abort.abort();
}

// `only` narrows it to the transfers one strip shows; without it, every one.
function cancelAllTransfers(only) { transfers.slice().filter(t => typeof only !== 'function' || only(t)).forEach(t => cancelTransfer(t.id)); }
function stepTransfer(t, transferred, total) {
    t.done = transferred; if (total) t.total = total;
    const now = Date.now(), dt = now - t._lastTime;
    if (dt >= 250) { t.speed = (transferred - t._lastBytes) / (dt / 1000); t._lastBytes = transferred; t._lastTime = now; renderTransfers(); }
}
// Idempotent: the same transfer can be settled by its callback and by the
// provider giving up on an unacknowledged cancel, in either order.
function finishTransfer(t, err) {
    if (t.finished) return;
    t.finished = true;
    if (t.cancelled) {
        t.status = 'cancelled';
        t.speed = 0;
        discardPartial(t);
    } else {
        t.status = err ? 'error' : 'done';
        if (!err && t.total) t.done = t.total;
        t.speed = 0;
    }
    renderTransfers();
    const linger = t.status === 'error' ? 6000 : t.status === 'cancelled' ? 3500 : 2500;
    setTimeout(() => { transfers = transfers.filter(x => x.id !== t.id); renderTransfers(); }, linger);
}

// True once the user has cancelled, so callers can skip their success paths.
function wasCancelled(t) { return !!(t && t.cancelled); }
// A tab with its own file view shows its own transfers; the sidebar strip
// shows the rest.
function inSidebarStrip(t) { return !(t.tab && t.tab.fileView); }

function renderTransfers() {
    renderTransferStrip({ panel: $('sftpTransfers'), list: $('sftpXferList'), summary: $('sftpXferSummary'), cancelAll: $('sftpXferCancelAll') },
        transfers.filter(inSidebarStrip));
    RT.tabs.forEach(tab => {
        if (tab.fileView && !tab.closed) errors.attempt(() => tab.fileView.renderTransfers(transfers.filter(t => t.tab === tab)), 'file tab transfers');
    });
}

// els: { panel, list, summary, cancelAll }. `note` is an extra line of HTML
// shown above the list, or '' for none.
function renderTransferStrip(els, shown, note) {
    const panel = els.panel, list = els.list;
    if (!shown.length && !note) { panel.classList.add('hidden'); return; }
    panel.classList.remove('hidden');
    const active = shown.filter(t => t.status === 'active');
    let sumDone = 0, sumTotal = 0, sumSpeed = 0;
    active.forEach(t => { sumDone += t.done; sumTotal += t.total; sumSpeed += t.speed; });
    const pct = sumTotal ? Math.min(100, Math.round(100 * sumDone / sumTotal)) : (active.length ? 0 : 100);
    els.summary.textContent = active.length ? `${active.length} active · ${pct}% · ${humanBytes(sumSpeed)}/s` : shown.length ? 'done' : '';
    if (els.cancelAll) els.cancelAll.classList.toggle('hidden', active.length < 2);

    const X = '<svg class="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.5" d="M6 18L18 6M6 6l12 12"></path></svg>';

    list.innerHTML = (note || '') + shown.map(t => {
        const p = t.total ? Math.min(100, Math.round(100 * t.done / t.total)) : (t.status === 'done' ? 100 : 0);
        const color = t.status === 'error' ? 'bg-bad'
            : t.status === 'done' ? 'bg-ok'
                : t.status === 'cancelled' ? 'bg-faint' : 'bg-accent';
        const arrow = t.dir === 'up' ? '↑' : '↓';
        const right =
            t.status === 'error' ? '<span class="text-bad">failed</span>'
                : t.status === 'done' ? '<span class="text-ok">done</span>'
                    : t.status === 'cancelled' ? '<span class="text-faint">cancelled</span>'
                        : t.status === 'cancelling' ? '<span class="text-warn">cancelling…</span>'
                            : `${p}% · ${humanBytes(t.speed)}/s`;
        const cancelBtn = t.status === 'active'
            ? `<button class="xfer-cancel shrink-0 w-4 h-4 rounded flex items-center justify-center text-faint hover:text-bad hover:bg-panel3 transition-colors" data-xfer="${t.id}" title="Cancel this transfer">${X}</button>`
            : '<span class="w-4 h-4 shrink-0"></span>';
        return `<div class="px-2 py-1.5 rounded-md bg-panel">
            <div class="flex items-center justify-between gap-2 text-[10px] mb-1">
                <span class="truncate text-txt/90 flex-grow"><span class="text-faint">${arrow}</span> ${escapeHtml(t.name)}</span>
                <span class="font-mono text-muted whitespace-nowrap">${right}</span>
                ${cancelBtn}
            </div>
            <div class="h-1 rounded bg-panel3 overflow-hidden"><div class="h-full ${color} transition-all" style="width:${p}%"></div></div>
        </div>`;
    }).join('');

    list.querySelectorAll('.xfer-cancel').forEach(b =>
        b.addEventListener('click', () => cancelTransfer(Number(b.dataset.xfer))));
}


function init() {
    loadSortPref();
    installTableHandlers();
    $('sftpUpload').addEventListener('click', () => { if (busy() || !getSftpTab()) return; $('sftpUploadPicker').click(); });
    $('sftpUploadPicker').addEventListener('change', () => {
        const files = Array.from($('sftpUploadPicker').files || []);
        const target = getSftpTab();
        if (target && sftpState.cwd) files.forEach(f => { const p = filePath(f); if (p) uploadPath(p, sftpState.cwd, 0, target); });
        $('sftpUploadPicker').value = '';
    });
    $('sftpNewFile').addEventListener('click', () => newSftpFile());
    $('sftpNewFolder').addEventListener('click', () => newSftpFolder());
    $('sftpRefresh').addEventListener('click', () => { if (!busy()) sftpRefresh(); });
    $('sftpUp').addEventListener('click', () => goUp());
    $('sftpPath').addEventListener('keydown', e => { if (e.key === 'Enter' && !busy() && $('sftpPath').value.trim()) sftpList($('sftpPath').value.trim()); });

    const sftpDrop = $('sftpDrop');
    let dragDepth = 0;
    sftpDrop.addEventListener('dragenter', e => { if (RT.dragSessId || RT.dragFolderId || RT.dragTabId) return; e.preventDefault(); dragDepth++; $('sftpDropHint').classList.remove('hidden'); });
    sftpDrop.addEventListener('dragover', e => { if (RT.dragSessId || RT.dragFolderId || RT.dragTabId) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
    sftpDrop.addEventListener('dragleave', () => { if (RT.dragSessId || RT.dragFolderId || RT.dragTabId) return; if (--dragDepth <= 0) { dragDepth = 0; $('sftpDropHint').classList.add('hidden'); } });
    sftpDrop.addEventListener('drop', e => {
        if (RT.dragSessId || RT.dragFolderId || RT.dragTabId) return;
        e.preventDefault(); dragDepth = 0; $('sftpDropHint').classList.add('hidden');
        if (busy()) return;
        if (!getSftpTab()) return dialog.notify('Connect a session first.', { kind: 'warn' });
        if (!sftpState.cwd) return dialog.notify('Open a folder first.', { kind: 'warn' });
        const files = Array.from(e.dataTransfer.files || []);
        const target = getSftpTab();
        if (target) files.forEach(f => { const p = filePath(f); if (p) uploadPath(p, sftpState.cwd, 0, target); });
    });

    $('sftpXferCancelAll').addEventListener('click', () => cancelAllTransfers(inSidebarStrip));

    $('sftpSelClear').addEventListener('click', () => clearFileSelection());
    $('sftpSelDelete').addEventListener('click', () => { if (sftpState.cwd) deleteSelected(sftpState.cwd); });
    $('sftpSelDownload').addEventListener('click', () => { if (sftpState.cwd) downloadSelected(sftpState.cwd); });

    // Rubber-band select over the file list. Starting on a row would fight the
    // row's own click handling, so only empty space begins a band.
    const marquee = require('./marquee');
    marquee.install();
    sftpDrop.addEventListener('pointerdown', e => {
        if (e.button !== 0 || sftpState.loading) return;
        if (e.target.closest('tr[data-name]')) return;
        // A column header is not empty space: clicking one to re-sort should
        // keep the selection, not drop it and start a band over the list.
        if (e.target.closest('thead')) return;
        if (!e.ctrlKey && !e.metaKey && !e.shiftKey) clearFileSelection();
        marquee.begin(e, {
            root: $('sftpBody'),
            clip: sftpDrop,
            itemsSelector: 'tr[data-name]',
            onSelect: (hits, additive) => {
                if (!additive) sftpState.selected.clear();
                hits.forEach(tr => { if (tr.dataset.name !== '..') sftpState.selected.add(tr.dataset.name); });
                // Leave a usable anchor behind, or the next Shift+click adds a
                // single file instead of extending from the band.
                const last = hits.length ? hits[hits.length - 1].dataset.name : null;
                if (last && last !== '..') sftpState.anchor = last;
                paintFileSelection();
            }
        });
    });
    // Silent: the window is going away, so a dialog cannot be shown — but the
    // temp copies of remote files still need clearing out.
    window.addEventListener('beforeunload', () => RT.tabs.forEach(t => stopWatchers(t, true)));
}

// Shared with the grid bulk uploader so both paths get the provider's retry and
// dead-channel handling rather than a second copy of it.
// Returns a handle the caller can abort; cancelling one server's transfer
// leaves the others running.
function putFile(tab, localPath, remotePath, onProgress, cb) {
    const abort = new AbortController();
    const handle = { cancelled: false, finished: false, wrote: false, cancel: null };
    handle.cancel = () => {
        if (handle.cancelled) return;
        handle.cancelled = true;
        abort.abort();
    };

    gridPuts.set(tab.id, (gridPuts.get(tab.id) || 0) + 1);
    const finish = e => {
        if (handle.finished) return;
        handle.finished = true;
        const left = gridPuts.get(tab.id) - 1;
        if (left > 0) gridPuts.set(tab.id, left); else gridPuts.delete(tab.id);
        if (handle.cancelled) {
            // Only a transfer that actually began writing left a truncated file
            // behind; cancelling during connect must not delete whatever was
            // already on the server under that name.
            if (handle.wrote) {
                const fsp = providerFor(tab);
                fsp.ready(er => {
                    if (er) return;
                    fsp.unlink(remotePath, u => {
                        if (u && fsp.errCode(u) !== 'ENOENT') errors.record('sftp.cancel.cleanup', u, remotePath);
                    });
                });
            }
            const err = new Error('cancelled'); err.cancelled = true;
            return cb(err);
        }
        cb(e);
    };

    // No onAbandon: the grid has always waited for the transfer itself to
    // settle, which a dead connection's channel-open timeout guarantees.
    providerFor(tab).upload(localPath, remotePath, {
        label: 'fastPut ' + remotePath, signal: abort.signal,
        onWrite: () => { handle.wrote = true; },
        onProgress: (transferred, total) => { if (onProgress) onProgress(transferred, total); }
    }, e => finish(e));

    return handle;
}

function ensureRemoteDir(tab, dir, cb) {
    const fsp = providerFor(tab);
    fsp.ready(err => {
        if (err) return cb(err);
        fsp.stat(dir, (statErr, st) => {
            if (!statErr) {
                return cb(st && st.isDir ? null : new Error(dir + ' exists but is not a directory.'));
            }
            // mkdir -p: walk the path creating each level, ignoring "already
            // exists" along the way, then confirm the result really is a dir.
            const parts = dir.split('/').filter(Boolean);
            let cur = dir.startsWith('/') ? '' : '.';
            let i = 0;
            const next = () => {
                if (i >= parts.length) {
                    return fsp.stat(dir, (e2, a2) => {
                        if (e2) return cb(e2);
                        cb(a2 && a2.isDir ? null : new Error('Could not create ' + dir + '.'));
                    });
                }
                cur = cur + '/' + parts[i++];
                fsp.mkdir(cur, () => next());
            };
            next();
        });
    });
}

module.exports = {
    sftpOnActiveChange, sftpRefresh, targetsTab, onTabClosed, hasActiveTransfers, init,
    putFile, ensureRemoteDir, focusTab, cancelAllTransfers, clearFileSelection,
    // The file actions and transfer engine, shared with the FTP tab (ftptab.js).
    uploadPath, openWithEditor, downloadEntry, downloadSelected, deleteSelected, deleteEntry, renameEntry,
    newSftpFile, newSftpFolder, showFileMenu, renderTransfers, renderTransferStrip, cancelTransfer, remoteChanged
};
