
const { clipboard } = require('electron');
const { Client } = require('ssh2');
const { $, escapeHtml, genId } = require('./util');
const RT = require('./runtime');
const S = require('./store');
const terminal = require('./terminal');
const statusbar = require('./statusbar');
const grid = require('./grid');
const sftp = require('./sftp');
const ftptab = require('./ftptab');
const monitor = require('./monitor');
// A terminal can live in a window of its own; see src/popout.js.
const popout = require('./popout');
const errors = require('./errors');
// Tunnels ride on tab.client; ending the client alone leaves them open until the server answers.
const transport = require('./transport');

function makeTabId() { return genId('tab'); }
function activeGrid() {
    const t = RT.tabs.find(t => t.id === RT.activeTabId && t.type === 'grid');
    return t ? t.grid : null;
}

// Which kind of tab opens a session of each protocol. S.OPENABLE lists the
// protocols this build may open at all; a protocol needs an entry in both
// before it can be opened, so adding one to either list alone is inert.
const OPENERS = { ssh: id => openTerminalTab(id), ftp: id => openFileTab(id), ftps: id => openFileTab(id) };

function openerFor(cfg) {
    const p = S.protocolOf(cfg);
    return S.isOpenable(cfg) && Object.prototype.hasOwnProperty.call(OPENERS, p) ? OPENERS[p] : null;
}

// Every way of opening a session — click, context menu, Ctrl+T, bulk open,
// Duplicate tab — arrives here, so this is the one place that has to refuse a
// session written by a newer build instead of dialling it as SSH.
function openSessionTab(configId) {
    const cfg = S.getSession(configId);
    if (!cfg) return;
    const open = openerFor(cfg);
    if (!open) {
        require('./dialog').notify(S.unsupportedMessage(cfg), { title: S.unsupportedTitle(cfg) });
        return;
    }
    open(configId);
}

// Reached through openSessionTab. It keeps its own guard as well, because
// dialling a session that is not SSH is the one thing it must never do.
function openTerminalTab(configId) {
    const cfg = S.getSession(configId);
    if (!cfg) return;
    if (!S.isOpenable(cfg) || S.protocolOf(cfg) !== 'ssh') {
        require('./dialog').notify(S.unsupportedMessage(cfg), { title: S.unsupportedTitle(cfg) });
        return;
    }
    const tab = {
        id: makeTabId(), type: 'terminal', configId,
        title: cfg.label || cfg.host, el: null, term: null, fitAddon: null,
        client: null, stream: null, connected: false, error: null,
        lastStats: { cpu: '--%', mem: '--', net: '↓-- ↑--' }
    };
    tab.impl = terminalImpl(tab);
    RT.tabs.push(tab);
    buildTerminalView(tab);
    renderTabBar();
    setActiveTab(tab.id);
    refreshSidebarBadges();
    connectTerminalTab(tab);
}

// FTP and FTPS open a file-browser tab of their own (ROADMAP §5). It never
// joins the grid (D3): the grid only ever takes terminals.
function openFileTab(configId) {
    const cfg = S.getSession(configId);
    if (!cfg) return;
    if (!S.isOpenable(cfg) || !S.isFtp(cfg)) {
        require('./dialog').notify(S.unsupportedMessage(cfg), { title: S.unsupportedTitle(cfg) });
        return;
    }
    const tab = {
        id: makeTabId(), type: 'ftp', configId,
        title: cfg.label || cfg.host, el: null, connected: false, error: null
    };
    tab.impl = ftptab.impl(tab);
    RT.tabs.push(tab);
    ftptab.build(tab);
    tab._ro = observeFit(tab, tab.el);
    renderTabBar();
    setActiveTab(tab.id);
    refreshSidebarBadges();
    ftptab.start(tab);
}

// Set while a batch of tabs is being closed, so the per-close grid remount and repaint happen once at the end instead of per tab.
let bulkClosing = false;

// Opening a folder of sessions fires one of these per tab, 120ms apart, and a full sidebar rebuild is not cheap on a large tree.
let badgeQueued = false;
function refreshSidebarBadges() {
    if (badgeQueued) return;
    badgeQueued = true;
    requestAnimationFrame(() => {
        badgeQueued = false;
        errors.attempt(() => require('./sidebar').renderSidebar(), 'sidebar refresh');
    });
}

function openGridTab() {
    const existing = RT.tabs.find(t => t.type === 'grid');
    if (existing) { setActiveTab(existing.id); return; }
    const tab = { id: makeTabId(), type: 'grid', title: 'Grid Dashboard', el: null };
    tab.impl = gridImpl(tab);
    RT.tabs.push(tab);
    grid.buildGridView(tab);
    renderTabBar();
    setActiveTab(tab.id);
}

function openToolTab(toolType, title) {
    const tab = { id: makeTabId(), type: 'tool', toolType, title, el: null };
    tab.impl = toolImpl(tab);
    RT.tabs.push(tab);
    require('./tools').buildToolView(tab);
    renderTabBar();
    setActiveTab(tab.id);
}

// --- tab interface ---------------------------------------------------------
// Every tab carries tab.impl, so code that has to act on "the active tab"
// makes one call instead of branching on its type:
//   activate()  it has just been shown
//   deactivate() another tab is being shown instead (optional)
//   fit()       the space it has may have changed
//   destroy()   it is closing; release everything it holds
//   status()    what the status bar says about it, as
//               { dot, text } | { monitor } | { loading: host }
//   menu()      its own items for the tab's context menu, [] for none
// A tab without an impl, or with only part of one, still works: every call
// goes through callImpl, and the status bar falls back to a neutral line.

function callImpl(tab, name, fallback) {
    const fn = tab && tab.impl && tab.impl[name];
    if (typeof fn !== 'function') return fallback;
    try { return fn(); } catch (e) { errors.record('tab.' + name, e, tab.title); return fallback; }
}

function terminalImpl(tab) {
    return {
        // A torn-off terminal is fitted and focused in its own window; its tab
        // only shows a card saying where it went.
        activate: () => requestAnimationFrame(() => {
            if (tab.popout) return;
            fitWhenMeasured(tab, () => fitTerminalTab(tab));
            if (tab.term) tab.term.focus();
        }),
        fit: () => fitTerminalTab(tab),
        destroy: () => {
            cancelReconnect(tab);
            popout.discard(tab);
            grid.gridStopStats(tab);
            monitor.stop(tab);
            try { tab._ro && tab._ro.disconnect(); } catch (e) {}
            try { tab._shellDisp && tab._shellDisp.dispose(); } catch (e) {}
            try { tab._errDisp && tab._errDisp.dispose(); } catch (e) {}
            sftp.onTabClosed(tab);
            try { tab.sftp && tab.sftp.end(); } catch (e) {}
            killStream(tab.stream);
            // client.end() alone leaves forwarded channels open until the
            // server answers, so the tab's tunnels are closed first.
            transport.closeStreamsOf(tab.client);
            try { tab.client && tab.client.end(); } catch (e) {}
            // The jump hosts it connected through go with it (src/jump.js).
            require('./jump').release(tab);
            try { tab.term && tab.term.dispose(); } catch (e) {}
            tab.stream = null; tab.client = null; tab.sftp = null;
        },
        status: () => statusbar.terminalStatus(tab),
        menu: () => {
            const I = require('./ctxmenu').ICONS;
            const cfg = S.getSession(tab.configId);
            return [
                {
                    label: tab.connected ? 'Reconnect' : 'Connect',
                    sublabel: tab.connected ? 'drops session' : '',
                    icon: I.refresh,
                    act: () => reconnectTab(tab)
                },
                { label: 'Edit session…', icon: I.edit, disabled: !cfg, act: () => editAndReconnect(tab) },
                { label: 'Duplicate tab', icon: I.plus, disabled: !cfg, act: () => openSessionTab(tab.configId) },
                tab.popout
                    ? { label: 'Dock back into SSHell', sublabel: 'Ctrl+Shift+D', icon: I.download, act: () => popout.dock(tab, { focusMain: true }) }
                    : { label: 'Move to new window', sublabel: 'Ctrl+Shift+D', icon: I.open, disabled: !tab.term, act: () => popout.popOut(tab) },
                { label: 'Reset terminal', sublabel: 'Ctrl+Shift+R', icon: I.refresh, disabled: !tab.term, act: () => resetTerminal(tab) },
                // One setting for every session, shown where a dropped session is.
                { label: 'Reconnect automatically', sublabel: autoReconnectOn() ? 'on' : 'off', icon: autoReconnectOn() ? I.check : '', act: () => setAutoReconnect(!autoReconnectOn()) }
            ];
        }
    };
}

function gridImpl(tab) {
    return {
        activate: () => { if (tab.grid) tab.grid.mount(); },
        fit: () => { if (tab.grid) tab.grid.refit(); },
        destroy: () => {
            if (!tab.grid) return;
            try { tab.grid.destroy(); } catch (e) { errors.record('grid.destroy', e); }
        },
        status: () => statusbar.gridStatus(),
        menu: () => []
    };
}

function toolImpl(tab) {
    return {
        activate: () => {},
        fit: () => {},
        destroy: () => {
            if (!tab.tool) return;
            try { tab.tool.destroy(); } catch (e) { errors.record('tool.destroy', e); }
        },
        // A tool with work in progress (the port scanner) reports it here.
        status: () => (tab.tool && typeof tab.tool.status === 'function' && tab.tool.status()) || { dot: 'bg-accent', text: tab.title },
        menu: () => []
    };
}

// A tool retitles its tab several times a second while it works; rebuilding
// the whole strip for that would drop a tab that is being dragged.
function setTabTitle(tab, title) {
    if (!tab || tab.title === title) return;
    tab.title = title;
    const el = Array.from($('tabStrip').children || []).find(c => c.dataset && c.dataset.tabId === tab.id);
    const span = el && el.querySelector('.tab-title');
    if (span) span.textContent = title;
    else renderTabBar();
}

// Hands the keyboard back to whatever the active tab shows: Escape from the
// session tree or its search box, and the end of a keyboard menu, land here.
function focusActiveTab() {
    const t = RT.tabs.find(x => x.id === RT.activeTabId);
    if (!t) return;
    if (t.popout && !t.popout.closed) { try { t.popout.focus(); } catch (e) {} }
    if (t.term) { try { t.term.focus(); } catch (e) {} return; }
    const target = t.el && t.el.querySelector ? t.el.querySelector('[tabindex="0"]') : null;
    try { (target || t.el).focus({ preventScroll: true }); } catch (e) {}
}

// Terminals and the grid canvas measure themselves, so anything that changes
// the space the active tab has — the window, the sidebar, the status bar —
// asks it to re-measure through here.
function fitActiveTab() {
    callImpl(RT.tabs.find(t => t.id === RT.activeTabId), 'fit');
}

// Refits a tab whenever its own box changes size. A hidden tab measures zero
// wide and is skipped (it is fitted when it is next shown); a burst of
// resize notifications collapses into one fit on the next frame.
function observeFit(tab, el) {
    let queued = false;
    const ro = new ResizeObserver(() => {
        if (queued || tab.closed || tab.id !== RT.activeTabId || !el.clientWidth) return;
        queued = true;
        requestAnimationFrame(() => {
            queued = false;
            if (!tab.closed && tab.id === RT.activeTabId) callImpl(tab, 'fit');
        });
    });
    ro.observe(el);
    return ro;
}

function setActiveTab(tabId) {
    // A tab that holds something of its own while shown lets go of it here.
    const prev = RT.tabs.find(t => t.id === RT.activeTabId);
    if (prev && prev.id !== tabId) callImpl(prev, 'deactivate');
    RT.tabs.filter(t => t.type === 'grid' && t.grid).forEach(g => g.grid.unmount());

    RT.activeTabId = tabId;
    // Clearing the inline display, rather than forcing 'block', leaves the tab
    // root's own classes in charge of its layout, so a view can be a flex box.
    RT.tabs.forEach(t => { if (t.el) t.el.style.display = (t.id === tabId) ? '' : 'none'; });

    const active = RT.tabs.find(t => t.id === tabId);
    $('emptyState').style.display = RT.tabs.length ? 'none' : 'flex';
    const isGrid = !!(active && active.type === 'grid');
    $('gridToolbar').classList.toggle('hidden', !isGrid);
    $('gridToolbar').classList.toggle('flex', isGrid);

    renderTabBar();
    statusbar.updateStatusBar();

    callImpl(active, 'activate');
    monitor.setActive(RT.activeTabId);
    if (RT.sftpMode) sftp.sftpOnActiveChange();
}

function closeTab(tabId) {
    const idx = RT.tabs.findIndex(t => t.id === tabId);
    if (idx === -1) return;
    const tab = RT.tabs[idx];
    tab.closed = true;

    callImpl(tab, 'destroy');
    if (tab.el && tab.el.parentNode) tab.el.parentNode.removeChild(tab.el);
    RT.tabs.splice(idx, 1);

    if (RT.activeTabId === tabId) {
        const next = RT.tabs[idx] || RT.tabs[idx - 1] || null;
        RT.activeTabId = null;
        if (next) setActiveTab(next.id);
        else { $('emptyState').style.display = 'flex'; $('gridToolbar').classList.add('hidden'); statusbar.updateStatusBar(); if (RT.sftpMode) sftp.sftpOnActiveChange(); }
    } else if (!bulkClosing) {
        const activeGridTab = RT.tabs.find(t => t.id === RT.activeTabId && t.type === 'grid');
        if (activeGridTab && activeGridTab.grid) activeGridTab.grid.remount();
    }
    if (bulkClosing) return;
    renderTabBar();
    statusbar.updateStatusBar();
    // Any tab opened from a saved session is counted on that session's row.
    if (tab.configId) refreshSidebarBadges();
}

function renderTabBar() {
    const tabStrip = $('tabStrip');
    tabStrip.innerHTML = '';
    RT.tabs.forEach(tab => {
        const el = document.createElement('div');
        const isActive = tab.id === RT.activeTabId;
        el.className = 'tab group flex items-center gap-2 pl-3 pr-2 h-full border-r border-edge cursor-pointer select-none max-w-[220px] min-w-[130px] ' +
            (isActive ? 'active bg-panel2 text-txt' : 'bg-bg text-muted hover:bg-panel/70 hover:text-txt');
        let dot;
        if (tab.type === 'grid') {
            dot = `<svg class="w-3.5 h-3.5 shrink-0 text-accent" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 5h6v6H4zM14 5h6v6h-6zM4 15h6v4H4zM14 15h6v4h-6z"></path></svg>`;
        } else if (tab.type === 'tool') {
            dot = `<svg class="w-3.5 h-3.5 shrink-0 text-accent" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M11 4.5a2.5 2.5 0 013.5 3.5L6 16.5l-3 .5.5-3L11 4.5z"></path></svg>`;
        } else if (tab.type === 'ftp') {
            const color = tab.error ? 'bg-bad' : (tab.connected ? 'bg-ok' : 'bg-warn animate-pulse');
            dot = `<span class="w-2 h-2 rounded-full shrink-0 ${color}"></span>`;
            // Plain FTP is flagged, never nagged: an open padlock, nothing more.
            if (S.isPlainFtp(S.getSession(tab.configId))) dot += OPEN_PADLOCK;
        } else {
            const color = tab.error ? 'bg-bad' : tab.connected ? 'bg-ok' : 'bg-warn animate-pulse';
            dot = `<span class="w-2 h-2 rounded-full shrink-0 ${color}"></span>`;
        }
        el.dataset.tabId = tab.id;
        if (tab.popout) {
            el.classList.add('popped');
            dot += POPPED_ICON;
        }
        el.innerHTML = `${dot}
            <span class="tab-title truncate flex-grow text-xs font-medium">${escapeHtml(tab.title)}</span>
            <button class="tab-close shrink-0 w-5 h-5 rounded flex items-center justify-center text-faint hover:text-txt hover:bg-edge2 transition-colors">
                <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"></path></svg>
            </button>`;
        el.addEventListener('mousedown', e => {
            if (e.button === 1) { e.preventDefault(); closeTab(tab.id); return; }
            if (e.target.closest('.tab-close')) return;
            setActiveTab(tab.id);
            // A click on a torn-off session means "show me it": its window.
            if (e.button === 0 && tab.popout) popout.showWindow(tab);
        });
        el.querySelector('.tab-close').addEventListener('click', e => { e.stopPropagation(); closeTab(tab.id); });
        el.addEventListener('contextmenu', e => { e.preventDefault(); e.stopPropagation(); showTabContextMenu(e, tab); });

        el.draggable = true;
        el.addEventListener('dragstart', e => { RT.dragTabId = tab.id; tabDropped = false; el.classList.add('dragging'); e.dataTransfer.effectAllowed = 'move'; try { e.dataTransfer.setData('text/plain', tab.id); } catch (_) {} });
        el.addEventListener('dragend', e => {
            const dragged = RT.dragTabId;
            RT.dragTabId = null; el.classList.remove('dragging'); clearTabMarks(); showTearHint(false);
            if (!tabDropped && dragged === tab.id && droppedOutsideWindow(e)) popout.popOut(tab, { x: e.screenX - 80, y: e.screenY - 16 });
        });
        el.addEventListener('dragover', e => { if (!RT.dragTabId) return; showTearHint(false); if (RT.dragTabId === tab.id) return; e.preventDefault(); e.dataTransfer.dropEffect = 'move'; clearTabMarks(); el.classList.add('tab-drop'); });
        el.addEventListener('dragleave', () => el.classList.remove('tab-drop'));
        el.addEventListener('drop', e => { if (!RT.dragTabId) return; e.preventDefault(); e.stopPropagation(); tabDropped = true; el.classList.remove('tab-drop'); moveTab(RT.dragTabId, tab.id); });

        tabStrip.appendChild(el);
    });
    // Connection state just changed for at least one tab; the grid draws the
    // same dots and has no other trigger to repaint them, and neither does a
    // torn-off window's header.
    errors.attempt(() => grid.refreshActiveGridStatus(), 'grid status');
    RT.tabs.forEach(t => { if (t.popout) errors.attempt(() => popout.refresh(t), 'popout header'); });
}

const POPPED_ICON = '<svg class="w-3 h-3 shrink-0 text-muted" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-label="In its own window"><title>In its own window</title><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M14 4h6v6M20 4l-8 8M10 5H6a1 1 0 00-1 1v12a1 1 0 001 1h12a1 1 0 001-1v-4"></path></svg>';

// ---- Tearing a tab off by dragging it ---------------------------------------
// A tab dropped back on the strip is a reorder; dropped on the terminal area,
// or let go outside the window altogether, it becomes a window of its own.
let tabDropped = false;
function tearable(id) {
    const t = RT.tabs.find(x => x.id === id);
    return popout.canPopOut(t) && !t.popout ? t : null;
}
// dragend reports screen coordinates; (0, 0) means the platform gave none.
function droppedOutsideWindow(e) {
    if (!e || (!e.screenX && !e.screenY)) return false;
    const x = e.screenX - window.screenX, y = e.screenY - window.screenY;
    return x < 0 || y < 0 || x > window.outerWidth || y > window.outerHeight;
}
function showTearHint(on) {
    const hint = $('tearHint');
    if (hint) hint.classList.toggle('hidden', !on);
}
function initTearOff() {
    const views = $('views');
    if (!views) return;
    views.addEventListener('dragover', e => {
        if (!tearable(RT.dragTabId)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        showTearHint(true);
    });
    views.addEventListener('dragleave', e => { if (e.target === views) showTearHint(false); });
    views.addEventListener('drop', e => {
        const t = tearable(RT.dragTabId);
        if (!t) return;
        e.preventDefault();
        tabDropped = true;
        showTearHint(false);
        popout.popOut(t, { x: e.screenX - 80, y: e.screenY - 16 });
    });
}
const OPEN_PADLOCK = '<svg class="tab-unencrypted w-3.5 h-3.5 shrink-0 text-warn" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-label="Unencrypted FTP"><title>Unencrypted FTP</title><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M8 11V7a4 4 0 017.75-1.4M6 11h12a1 1 0 011 1v8a1 1 0 01-1 1H6a1 1 0 01-1-1v-8a1 1 0 011-1z"></path></svg>';

function showTabContextMenu(e, tab) {
    const ctxmenu = require('./ctxmenu');
    const I = ctxmenu.ICONS;
    const idx = RT.tabs.findIndex(t => t.id === tab.id);
    const others = RT.tabs.length - 1;
    const toRight = Math.max(0, RT.tabs.length - idx - 1);
    const own = callImpl(tab, 'menu', []);
    const items = Array.isArray(own) && own.length ? own.concat([{ sep: true }]) : [];

    items.push({ label: 'Close', sublabel: 'Ctrl+W', icon: I.x, act: () => closeTab(tab.id) });
    items.push({ label: 'Close others', sublabel: others ? String(others) : '', icon: I.x, disabled: !others, act: () => closeOthers(tab.id) });
    items.push({ label: 'Close to the right', sublabel: toRight ? String(toRight) : '', icon: I.x, disabled: !toRight, act: () => closeToRight(tab.id) });

    ctxmenu.open(e.clientX, e.clientY, items, { title: tab.title });
}

// Dumping a binary to the terminal (a stray `cat` of an image, say) can switch
// the emulator into the DEC line-drawing charset or leave stray SGR state, so
// every following line renders as garbage. A full reset restores it without
// dropping the SSH connection. A trailing Ctrl-L nudges most shells to redraw
// their prompt so the screen is not left blank.
function resetTerminal(tab) {
    if (!tab || !tab.term) return;
    errors.attempt(() => {
        tab.term.reset();
        tab.term.write('\x1b[!p\x1b(B\x0f');
        if (tab.stream && tab.connected) writeInput(tab, '\x0c');
        if (tab.popout) popout.fit(tab); else fitTerminalTab(tab);
    }, 'reset terminal');
}

// Reconnect from the menu has to work on a live session too, which the r-key
// retry prompt never had to handle — that only appears once a session is dead.
// Ctrl+PageUp/PageDown and Ctrl+1..9 both walk the visible tab order.
function openTabs() { return RT.tabs.filter(t => !t.closed); }

function tabByOffset(step) {
    const list = openTabs();
    if (list.length < 2) return null;
    const i = list.findIndex(t => t.id === RT.activeTabId);
    const from = i < 0 ? 0 : i;
    return list[((from + step) % list.length + list.length) % list.length];
}

// 9 means "the last one" however many there are, as browsers and terminals do.
function tabByNumber(n) {
    const list = openTabs();
    if (!list.length || !(n >= 1 && n <= 9)) return null;
    return n === 9 ? list[list.length - 1] : (list[n - 1] || null);
}

// More unsent keystrokes than a person could plausibly have typed on purpose.
const INPUT_STALL_BYTES = 4096;

// Node buffers writes indefinitely when a socket stops draining. A stalled
// session therefore swallowed everything typed during the hang and replayed it
// the instant it recovered — commands aimed at a prompt that no longer existed,
// run in whatever directory the shell had moved to. Dropping is the safe
// failure: the user sees nothing happen and retypes.
function writeInput(tab, data) {
    const s = tab.stream;
    if (!s || s.destroyed || s.writableEnded) return;

    if (s.writableLength > INPUT_STALL_BYTES) {
        if (!tab._inputStalled) {
            tab._inputStalled = true;
            s.once('drain', () => {
                tab._inputStalled = false;
                if (!tab._inputWarned) return;
                tab._inputWarned = false;
                errors.attempt(() => tab.term.writeln(
                    '\r\n\x1b[38;5;244m  Input is being accepted again.\x1b[0m'), 'input resumed');
            });
        }
        if (!tab._inputWarned) {
            tab._inputWarned = true;
            errors.attempt(() => tab.term.writeln(
                '\r\n\x1b[38;5;214m  This session has stopped accepting input. Keystrokes are being ' +
                'discarded rather than queued, so nothing you type now will run later.\x1b[0m'), 'input stalled');
        }
        return;
    }
    errors.safeWrite(s, data);
}

// A clipboard line ends with CRLF on Windows and LF elsewhere, but a terminal
// wants one CR per line: sending the pair made the shell see two newlines and
// run an empty command between every pasted line.
function normalizePaste(text) {
    return String(text == null ? '' : text).replace(/\r?\n/g, '\r');
}

// Bracketed paste brackets the text so the far side knows it was pasted rather
// than typed — tmux and editors then take it as literal input instead of
// auto-indenting it or acting on each line as it arrives. Only wrap it when the
// program running there actually asked for the mode.
function pasteText(tab, text) {
    const data = normalizePaste(text);
    if (!data || !tab || !tab.stream) return;
    const on = !!(tab.term && tab.term.modes && tab.term.modes.bracketedPasteMode);
    writeInput(tab, on ? '\x1b[200~' + data + '\x1b[201~' : data);
}

// xterm's size and the remote PTY's size have to change together. Resizing the
// terminal without telling the far side leaves a full-screen program (tmux,
// vim, htop) drawing for the old geometry: it gets no SIGWINCH, so it never
// repaints, and its status line sits on a row the terminal no longer shows.
// Sending only real changes keeps this safe to call after every fit.
function syncWindow(tab) {
    if (!tab || !tab.term || !tab.stream || typeof tab.stream.setWindow !== 'function') return;
    const rows = tab.term.rows, cols = tab.term.cols;
    if (!(rows > 0 && cols > 0)) return;
    const last = tab._win;
    if (last && last.rows === rows && last.cols === cols) return;
    tab._win = { rows, cols };
    try { tab.stream.setWindow(rows, cols, 0, 0); } catch (e) { errors.record('setWindow', e, tab.title); }
}

// end() flushes what is still queued before closing, which is exactly the
// replay above. Anything being torn down should discard instead.
function killStream(s) {
    if (!s) return;
    try { s.removeAllListeners('drain'); } catch (e) {}
    try { s.destroy(); } catch (e) {}
}

function reconnectTab(tab) {
    if (tab.closed) return;
    cancelReconnect(tab);
    clearErrorPrompt(tab);
    killStream(tab.stream);
    transport.closeStreamsOf(tab.client);
    try { tab.client && tab.client.end(); } catch (e) {}
    tab.stream = null; tab.client = null; tab.sftp = null;
    tab.connected = false; tab._connecting = false;
    monitor.stop(tab);
    grid.gridStopStats(tab);
    renderTabBar(); statusbar.updateStatusBar();
    errors.attempt(() => tab.term.writeln('\r\n\x1b[38;5;244mReconnecting…\x1b[0m'), 'reconnect');
    connectTerminalTab(tab);
}

// Closing tabs one by one remounts the grid after each, and every remount synchronously fires a stats exec for each surviving tab — closing 19 tabs…
function closeMany(ids) {
    if (!ids.length) return;
    bulkClosing = true;
    try { ids.forEach(closeTab); }
    finally { bulkClosing = false; }

    const activeGridTab = RT.tabs.find(t => t.id === RT.activeTabId && t.type === 'grid');
    if (activeGridTab && activeGridTab.grid) errors.attempt(() => activeGridTab.grid.remount(), 'grid remount');
    renderTabBar();
    statusbar.updateStatusBar();
    refreshSidebarBadges();
}

function closeOthers(keepId) {
    closeMany(RT.tabs.filter(t => t.id !== keepId).map(t => t.id));
}
function closeToRight(fromId) {
    const idx = RT.tabs.findIndex(t => t.id === fromId);
    if (idx < 0) return;
    closeMany(RT.tabs.slice(idx + 1).map(t => t.id));
}

function clearTabMarks() { document.querySelectorAll('.tab-drop').forEach(x => x.classList.remove('tab-drop')); }
function moveTab(dragId, beforeId) {
    if (dragId === beforeId) return;
    const arr = RT.tabs;
    const from = arr.findIndex(t => t.id === dragId);
    if (from < 0) return;
    const [t] = arr.splice(from, 1);
    const to = arr.findIndex(x => x.id === beforeId);
    arr.splice(to < 0 ? arr.length : to, 0, t);
    renderTabBar();
}

const FONT_MIN = 8, FONT_MAX = 40, FONT_DEFAULT = 13;

function termFontSize() {
    const n = Number(require('./config').data.termFontSize);
    return n >= FONT_MIN && n <= FONT_MAX ? Math.round(n) : FONT_DEFAULT;
}

let fontSaveTimer = null;
// Resizes one terminal only — the one under the cursor — so a grid can mix
// sizes. The size it lands on becomes the default for terminals opened later,
// and survives restarts.
function setTermFontSize(tab, px) {
    if (!tab || !tab.term) return termFontSize();
    const cur = Number(tab.term.options.fontSize) || termFontSize();
    const next = Math.max(FONT_MIN, Math.min(FONT_MAX, Math.round(px)));
    if (next === cur) return next;
    errors.attempt(() => { tab.term.options.fontSize = next; }, 'font size');
    // xterm re-measures the glyphs on the option change; fit after that lands.
    // A pane inside a grid is fit by the grid itself (see its wheel handler).
    requestAnimationFrame(() => { if (tab.id === RT.activeTabId) fitTerminalTab(tab); });
    const config = require('./config');
    config.data.termFontSize = next;
    clearTimeout(fontSaveTimer);
    fontSaveTimer = setTimeout(() => { fontSaveTimer = null; errors.attempt(() => config.save(), 'font size save'); }, 500);
    return next;
}

function buildTerminalView(tab) {
    const el = document.createElement('div');
    el.className = 'term-view'; el.style.display = 'none';
    $('views').appendChild(el);
    tab.el = el;

    const term = terminal.newTerminal(termFontSize());
    const fitAddon = new terminal.FitAddon();
    term.loadAddon(fitAddon);
    term.open(el);
    tab.term = term; tab.fitAddon = fitAddon;

    // Ctrl+wheel (and a trackpad pinch, which Chromium reports the same way)
    // resizes the text. Capture phase, so xterm's own wheel handler never also
    // scrolls the buffer, and preventDefault keeps Chromium from zooming the
    // whole window instead.
    el.addEventListener('wheel', e => {
        if (!e.ctrlKey || e.altKey) return;
        e.preventDefault(); e.stopPropagation();
        if (!e.deltaY) return;
        setTermFontSize(tab, (Number(term.options.fontSize) || termFontSize()) + (e.deltaY < 0 ? 1 : -1));
    }, { passive: false, capture: true });

    term.element.addEventListener('contextmenu', e => {
        e.preventDefault();
        pasteText(tab, clipboard.readText());
    });

    tab._ro = observeFit(tab, el);
}

// A terminal opened while its view was hidden has not measured its character
// cells yet, so fitting it is a silent no-op — it stayed at 80x24 until some
// unrelated resize happened to refit it. Retry briefly until xterm can say
// what fits, then run the fit once. A second request for the same tab replaces
// the first instead of stacking.
const MEASURE_RETRY_MS = 50, MEASURE_TRIES = 40;
function fitWhenMeasured(tab, fit) {
    clearTimeout(tab._measureTimer);
    let tries = 0;
    const attempt = () => {
        tab._measureTimer = null;
        if (tab.closed || !tab.fitAddon || !tab.term) return;
        let dims = null;
        try { dims = tab.fitAddon.proposeDimensions(); } catch (e) {}
        if (dims && dims.cols > 0 && dims.rows > 0) return fit();
        if (++tries < MEASURE_TRIES) tab._measureTimer = setTimeout(attempt, MEASURE_RETRY_MS);
    };
    attempt();
}

function fitTerminalTab(tab) {
    // A torn-off terminal is measured by its own window (popout.fit).
    if (tab.popout) return;
    if (!tab.fitAddon || !tab.term || !tab.el || !tab.el.clientWidth) return;
    try {
        tab.fitAddon.fit();
        syncWindow(tab);
    } catch (e) {}
}

// ---- Auto-reconnect ---------------------------------------------------------
// A session whose connection drops (Wi-Fi blip, VPN reconnect, laptop lid,
// server reboot) dials again by itself, backing off between attempts. It does
// not when the remote shell ended on purpose (exit, logout: the channel
// reports an exit status), when authentication or the host key is refused, or
// when it never connected in the first place. Keys while it waits: r tries
// now, Esc stops. Off for everyone with config.autoReconnect = false (the
// tab's menu toggles it).
const RECONNECT_DELAYS_MS = [2000, 4000, 8000, 15000, 30000, 60000, 60000, 60000];
const RETRYABLE_CODES = ['ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'ENETDOWN', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE'];

function autoReconnectOn() { return require('./config').data.autoReconnect !== false; }
function setAutoReconnect(on) {
    const config = require('./config');
    config.data.autoReconnect = !!on;
    errors.attempt(() => config.save(), 'auto-reconnect setting');
    if (!on) RT.tabs.forEach(t => { if (t._auto) cancelReconnect(t, true); });
}
// Network trouble is worth another try; a refusal (wrong password, a host key
// the user rejected) would only be refused again.
function retryableError(err) {
    if (!err) return false;
    if (err.level === 'client-authentication' || err.level === 'handshake' || err.level === 'protocol') return false;
    return err.level === 'client-socket' || err.level === 'client-timeout' || RETRYABLE_CODES.includes(err.code);
}
// Returns true when a reconnect is (or already was) scheduled.
function scheduleReconnect(tab, why) {
    if (tab.closed || !tab.term || !autoReconnectOn()) return false;
    const st = tab._auto || (tab._auto = { attempt: 0, timer: null, disp: null });
    if (st.timer) return true;
    if (st.attempt >= RECONNECT_DELAYS_MS.length) {
        tab._auto = null;
        errors.attempt(() => tab.term.writeln('\r\n\x1b[38;5;214m  Gave up reconnecting after ' + RECONNECT_DELAYS_MS.length + ' attempts.\x1b[0m'), 'reconnect');
        return false;
    }
    const wait = RECONNECT_DELAYS_MS[st.attempt++];
    clearErrorPrompt(tab);
    errors.attempt(() => tab.term.writeln('\r\n\x1b[38;5;214m  ' + why + ' Reconnecting in ' + Math.max(1, Math.round(wait / 1000)) + 's' +
        ' (attempt ' + st.attempt + ' of ' + RECONNECT_DELAYS_MS.length + ')\x1b[0m\x1b[38;5;244m  r: now   Esc: stop\x1b[0m'), 'reconnect');
    if (!st.disp) {
        st.disp = tab.term.onData(d => {
            if (d === 'r' || d === 'R') reconnectNow(tab);
            else if (d === '\x1b') cancelReconnect(tab, true);
        });
    }
    st.timer = setTimeout(() => reconnectNow(tab), wait);
    return true;
}
function reconnectNow(tab) {
    const st = tab._auto;
    if (!st || tab.closed) return;
    clearTimeout(st.timer); st.timer = null;
    // A locked vault has no session to read; wait for the unlock without
    // spending an attempt.
    if (!S.isUnlocked()) {
        if (!st.waitingForUnlock) {
            st.waitingForUnlock = true;
            errors.attempt(() => tab.term.writeln('\x1b[38;5;244m  Waiting for SSHell to be unlocked…\x1b[0m'), 'reconnect');
        }
        st.timer = setTimeout(() => reconnectNow(tab), 2000);
        return;
    }
    st.waitingForUnlock = false;
    killStream(tab.stream);
    transport.closeStreamsOf(tab.client);
    try { tab.client && tab.client.end(); } catch (e) {}
    tab.stream = null; tab.client = null; tab.sftp = null;
    tab._connecting = false;
    connectTerminalTab(tab);
}
// showPrompt: the user stopped it (Esc) or turned it off, so the ordinary
// retry/edit/close prompt takes over.
function cancelReconnect(tab, showPrompt) {
    const st = tab._auto;
    if (!st) return;
    tab._auto = null;
    clearTimeout(st.timer);
    if (st.disp) { try { st.disp.dispose(); } catch (e) {} }
    if (showPrompt && !tab.closed && !tab.connected) {
        errors.attempt(() => tab.term.writeln('\x1b[38;5;244m  Stopped reconnecting.\x1b[0m'), 'reconnect');
        showErrorPrompt(tab);
    }
}

function clearErrorPrompt(tab) {
    if (tab._errDisp) { try { tab._errDisp.dispose(); } catch (e) {} tab._errDisp = null; }
}
function showErrorPrompt(tab) {
    if (tab._errDisp) return;
    const term = tab.term;
    term.writeln('');
    term.writeln('\x1b[38;5;250m  \x1b[1;36mr\x1b[0;38;5;250m retry   \x1b[1;36me\x1b[0;38;5;250m edit session   \x1b[1;36mEnter\x1b[0;38;5;250m close tab\x1b[0m');
    tab._errDisp = term.onData(d => {
        if (d === 'r' || d === 'R') retryTab(tab);
        else if (d === 'e' || d === 'E') editAndReconnect(tab);
        else if (d === '\r' || d === '\n') closeTab(tab.id);
    });
}
function retryTab(tab) {
    if (tab.closed) return;
    cancelReconnect(tab);
    clearErrorPrompt(tab);
    killStream(tab.stream);
    transport.closeStreamsOf(tab.client);
    try { tab.client && tab.client.end(); } catch (e) {}
    tab.stream = null; tab.client = null; tab.sftp = null;
    tab._connecting = false;
    tab.term.writeln('\r\n\x1b[38;5;244mRetrying…\x1b[0m');
    connectTerminalTab(tab);
}
function editAndReconnect(tab) {

    require('./editor').openEditor(tab.configId, null, () => retryTab(tab));
}

const OS_CMD = "if command -v pveversion >/dev/null 2>&1; then echo PVE; pveversion 2>/dev/null | head -n1; elif command -v proxmox-backup-manager >/dev/null 2>&1; then echo 'Proxmox Backup Server'; elif [ -r /etc/os-release ]; then . /etc/os-release 2>/dev/null; echo \"$PRETTY_NAME\"; else uname -sr 2>/dev/null || echo Unknown; fi";
function formatOS(raw) {
    const lines = (raw || '').split('\n').map(l => l.trim()).filter(Boolean);
    if (!lines.length) return null;
    if (lines[0] === 'PVE') { const m = (lines[1] || '').match(/pve-manager\/([\d.]+)/); return 'Proxmox VE' + (m ? ' ' + m[1] : ''); }
    return lines[0].slice(0, 48);
}
function detectSessionOS(tab, conn) {
    try {
        conn.exec(OS_CMD, (err, stream) => {
            if (err) return;
            errors.guardStream(stream, 'detectSessionOS');
            let buf = '';
            stream.on('data', d => { buf += d.toString(); });
            stream.stderr.on('data', () => {});
            stream.on('close', () => {
                try {
                    const os = formatOS(buf);
                    const cfg = S.getSession(tab.configId);
                    if (os && cfg && cfg.os !== os) { cfg.os = os; S.persist(); require('./sidebar').renderSidebar(); }
                } catch (e) { errors.record('detectSessionOS', e); }
            });
        });
    } catch (e) { errors.record('detectSessionOS', e); }
}

// A hostile or broken server controls both how many questions it asks and how
// long each one is; neither should be able to fill the screen.
const MAX_PROMPTS = 8;
const MAX_PROMPT_LEN = 200;

// Keyboard-interactive is how 2FA and most PAM setups actually authenticate:
// rather than taking a password up front, the server asks questions during the
// handshake and waits for the answers. A single hidden question on a password
// session is the ordinary "Password:" case, so the stored password answers it
// once — asking the user to retype what the vault already holds would be
// theatre. Anything else is a real question and goes to the user.
function answerAuthPrompts(tab, cfg, prompts, finish) {
    const list = (prompts || []).slice(0, MAX_PROMPTS);
    if (!list.length) return finish([]);

    const onlyPassword = list.length === 1 && list[0] && list[0].echo === false;
    if (onlyPassword && cfg.authType === 'password' && cfg.password && !tab._askedStored) {
        tab._askedStored = true;
        return finish([cfg.password]);
    }

    const ask = require('./modal').askInput({
        title: 'Authentication required',
        message: cfg.label || cfg.host || '',
        okLabel: 'Send',
        fields: list.map((p, i) => ({
            key: 'p' + i,
            label: String((p && p.prompt) || 'Response').slice(0, MAX_PROMPT_LEN),
            type: (p && p.echo) ? 'text' : 'password'
        }))
    });
    ask.then(
        r => {
            // Cancelling answers nothing, which fails the handshake and lands on
            // the usual retry prompt rather than hanging the connection open.
            if (!r) return finish([]);
            finish(list.map((p, i) => r['p' + i] || ''));
        },
        e => { errors.record('keyboard-interactive', e, tab.title); finish([]); }
    );
}

// Times a handshake against limit ms, not counting the time spent paused
// (waiting on the user). Pauses nest; onExpire runs at most once.
function handshakeClock(limit, onExpire) {
    let left = limit, since = 0, timer = null, paused = 0, done = false;
    const arm = () => {
        since = Date.now();
        timer = setTimeout(() => { timer = null; if (!done) { done = true; onExpire(); } }, Math.max(0, left));
    };
    return {
        start() { if (!done && !timer && !paused) arm(); },
        pause() {
            if (done) return;
            if (paused++ === 0 && timer) { clearTimeout(timer); timer = null; left -= Date.now() - since; }
        },
        resume() { if (!done && paused > 0 && --paused === 0) arm(); },
        stop() { done = true; clearTimeout(timer); timer = null; }
    };
}

function connectTerminalTab(tab) {
    if (tab.closed || tab._connecting) return;
    const cfg = S.getSession(tab.configId);
    const term = tab.term;
    clearErrorPrompt(tab);
    // Whatever ended the previous attempt, its jump hosts are let go here.
    require('./jump').release(tab);
    if (!cfg) { term.writeln('\r\n\x1b[31mThis session no longer exists.\x1b[0m'); return; }
    tab.error = null;
    tab._connecting = true;
    // Each attempt gets one free go with the stored password.
    tab._askedStored = false;
    term.writeln('\x1b[38;5;244mConnecting to ' + (cfg.host || '?') + '…\x1b[0m');

    let config, hops;
    try {
        // Only the session's own connection may put questions on screen; the
        // second connection SFTP uses must authenticate silently.
        config = terminal.buildConnectConfig(cfg, { interactive: true });
        // A jump host that cannot be followed is an error, never a direct connection.
        hops = require('./jump').hopsFor(cfg);
    } catch (e) {
        tab._connecting = false;
        tab.error = e.message;
        term.writeln('\r\n\x1b[31m' + e.message + '\x1b[0m');
        showErrorPrompt(tab);
        renderTabBar(); statusbar.updateStatusBar();
        return;
    }

    const conn = new Client();
    tab.client = conn;

    // A tab can be closed or retried while an old connection is still settling;
    // late events from a superseded client must not touch the live tab.
    const isCurrent = () => !tab.closed && tab.client === conn;

    // ssh2's own handshake timer kept running while a question waited on the
    // user, so a host-key warning or a 2FA code read slowly killed the
    // connection ("Timed out while waiting for handshake"), and a late Trust
    // pinned a key on a dead connection. SSHell times the handshake itself and
    // stops the clock while it asks.
    const clock = handshakeClock(config.readyTimeout || 15000, () => {
        if (!isCurrent()) return;
        const err = new Error('Timed out while waiting for handshake');
        err.level = 'client-timeout';
        conn.emit('error', err);
        try { conn.end(); } catch (e) {}
    });
    config.readyTimeout = 0;
    const verifyHost = config.hostVerifier;
    if (typeof verifyHost === 'function') {
        config.hostVerifier = (keyBlob, cb) => {
            let answered = false;
            clock.pause();
            verifyHost(keyBlob, ok => { answered = true; clock.resume(); cb(ok); });
            // Not answered at once means a prompt is up, in the main window.
            if (!answered && tab.popout) popout.focusMain();
        };
    }

    conn.on('keyboard-interactive', (name, instructions, lang, prompts, finish) => {
        if (!isCurrent()) return finish([]);
        clock.pause();
        let answered = false;
        answerAuthPrompts(tab, cfg, prompts, answers => { answered = true; clock.resume(); finish(answers); });
        if (!answered && tab.popout) popout.focusMain();
    });

    conn.on('ready', () => {
        clock.stop();
        if (!isCurrent()) { try { conn.end(); } catch (e) {} return; }
        try { conn.setNoDelay(true); } catch (e) {}
        tab._connecting = false;
        tab.connected = true; tab.error = null;
        clearErrorPrompt(tab);
        if (tab._auto) {
            cancelReconnect(tab);
            term.writeln('\x1b[38;5;114m  Reconnected.\x1b[0m');
        }
        renderTabBar(); statusbar.updateStatusBar();
        // Opening at 80x24 and resizing a moment later makes anything already
        // running on login (a tmux attach, a login banner) draw twice, the
        // first time for a window that never existed.
        const startRows = term.rows > 0 ? term.rows : 24;
        const startCols = term.cols > 0 ? term.cols : 80;
        conn.shell({ term: 'xterm-256color', rows: startRows, cols: startCols }, (err, stream) => {
            if (!isCurrent()) { killStream(stream); return; }
            if (err) {
                tab.error = err.message;
                term.writeln('\r\n\x1b[31mShell error: ' + err.message + '\x1b[0m');
                showErrorPrompt(tab); renderTabBar(); statusbar.updateStatusBar();
                return;
            }
            tab.stream = stream;
            // A fresh PTY knows only the size it was opened with.
            tab._win = { rows: startRows, cols: startCols };
            fitTerminalTab(tab);

            stream.on('error', e => {
                errors.record('shell', e, cfg.host);
                if (!isCurrent()) return;
                tab.error = e.message;
                term.writeln('\r\n\x1b[31mShell stream error: ' + e.message + '\x1b[0m');
                renderTabBar(); statusbar.updateStatusBar();
            });
            if (stream.stderr) {
                stream.stderr.on('error', e => errors.record('shell.stderr', e, cfg.host));
                stream.stderr.on('data', d => errors.attempt(() => term.write(d), 'shell stderr'));
            }
            stream.on('data', d => {
                try { stream.pause(); term.write(d, () => errors.attempt(() => stream.resume(), 'resume')); }
                catch (e) { errors.record('term.write', e); }
            });
            // An exit status means the remote shell ended on purpose (exit,
            // logout); a channel that closes without one lost its connection.
            let exited = false;
            stream.on('exit', () => { exited = true; });
            stream.on('close', () => {
                if (!isCurrent()) return;
                tab.connected = false; tab.stream = null;
                if (!exited && scheduleReconnect(tab, 'The connection was lost.')) {
                    renderTabBar(); statusbar.updateStatusBar();
                    try { conn.end(); } catch (e) {}
                    return;
                }
                term.writeln('\r\n\x1b[38;5;244m[session closed]\x1b[0m');
                showErrorPrompt(tab);
                renderTabBar(); statusbar.updateStatusBar();
                try { conn.end(); } catch (e) {}
            });

            if (tab._shellDisp) { try { tab._shellDisp.dispose(); } catch (e) {} }
            // A fresh channel starts unstalled, whatever the previous one did.
            tab._inputStalled = false;
            tab._inputWarned = false;
            tab._shellDisp = term.onData(d => writeInput(tab, d));
        });
        const g = activeGrid();
        if (g && g.isMounted()) g.startStatsFor(tab.id);
        if (tab.id === RT.activeTabId) monitor.setActive(RT.activeTabId);
        if (RT.sftpMode && tab.id === RT.activeTabId) sftp.sftpOnActiveChange();
        detectSessionOS(tab, conn);
    });

    conn.on('error', err => {
        clock.stop();
        errors.record('ssh', err, cfg.host);
        if (!isCurrent()) return;
        // Only a session that was up (or is already being retried) reconnects:
        // one that never connected has a problem retrying will not fix.
        const wasUp = tab.connected || !!tab._auto;
        tab._connecting = false;
        tab.connected = false; tab.error = err.message; tab.sftp = null;
        monitor.stop(tab);
        if (wasUp && retryableError(err) && scheduleReconnect(tab, 'Connection error: ' + String(err.message || err.code || 'unknown').slice(0, 120) + '.')) {
            renderTabBar(); statusbar.updateStatusBar();
            if (RT.sftpMode && sftp.targetsTab(tab.id)) sftp.sftpOnActiveChange();
            return;
        }
        cancelReconnect(tab);
        term.writeln('\r\n\x1b[31mConnection error: ' + errors.describe(err).replace(/\n/g, '\r\n') + '\x1b[0m');
        showErrorPrompt(tab);
        renderTabBar(); statusbar.updateStatusBar();
        if (RT.sftpMode && sftp.targetsTab(tab.id)) sftp.sftpOnActiveChange();
    });

    conn.on('timeout', () => {
        if (!isCurrent()) return;
        errors.record('ssh', new Error('timeout'), cfg.host);
        try { conn.end(); } catch (e) {}
    });

    conn.on('close', () => {
        clock.stop();
        if (!isCurrent()) return;
        tab._connecting = false;
        tab.sftp = null;
        monitor.stop(tab);
        if (!tab.connected) return;
        tab.connected = false; renderTabBar(); statusbar.updateStatusBar();
        if (RT.sftpMode && sftp.targetsTab(tab.id)) sftp.sftpOnActiveChange();
    });

    // Through jump hosts the socket is a channel the last hop opens to this
    // host. The hops are dialled first, each verified and logged in on its own
    // (src/jump.js); this host's clock starts with its own handshake.
    const dial = () => { clock.start(); conn.connect(config); };
    try {
        if (!hops.length) dial();
        else {
            term.writeln('\x1b[38;5;244m  through ' + hops.map(h => require('./jump').nameOf(h)).join(' → ') + '\x1b[0m');
            const chain = tab._jump = require('./jump').open(hops, config, {
                interactive: true, clock: handshakeClock, ask: answerAuthPrompts,
                asking: () => { if (tab.popout) popout.focusMain(); }
            }, (err, sock) => {
                if (!isCurrent()) return;
                if (err) { conn.emit('error', err); return; }
                config.sock = sock;
                try { dial(); } catch (e) { conn.emit('error', e); }
            });
            // The hops live exactly as long as this connection.
            conn.once('close', () => chain.close());
        }
    }
    catch (e) {
        clock.stop();
        tab._connecting = false;
        tab.error = e.message;
        term.writeln('\r\n\x1b[31mConfig error: ' + e.message + '\x1b[0m');
        showErrorPrompt(tab);
        renderTabBar(); statusbar.updateStatusBar();
    }
}

function init() {
    window.addEventListener('resize', fitActiveTab);
    initTearOff();
    // Back online: whatever is waiting to reconnect tries now, not at the end
    // of its backoff.
    window.addEventListener('online', () => RT.tabs.forEach(t => { if (t._auto && t._auto.timer) reconnectNow(t); }));

    const strip = $('tabStrip');
    strip.addEventListener('wheel', e => {
        if (!e.deltaY) return;
        strip.scrollLeft += e.deltaY;
        e.preventDefault();
    }, { passive: false });
}

module.exports = {
    openSessionTab, openFileTab, openGridTab, openToolTab, setActiveTab, closeTab, renderTabBar, setTabTitle, fitActiveTab, focusActiveTab,
    buildTerminalView, fitTerminalTab, syncWindow, pasteText, normalizePaste, connectTerminalTab, reconnectTab, resetTerminal, activeGrid, tabByOffset, tabByNumber, openTabs, init,
    termFontSize, setTermFontSize, fitWhenMeasured,
    autoReconnectOn, setAutoReconnect, RECONNECT_DELAYS_MS,
    // Exported for tests that build a live SSH tab by hand.
    terminalImpl
};
