// Tear-off windows: a terminal tab moves into a window of its own on the
// desktop, and back (MobaXterm calls it detaching a tab).
//
// The window is opened with window.open() from this page, so it shares this
// renderer: the SSH connection, the xterm instance and every handler on it
// stay exactly where they are, and only the terminal's DOM moves into the new
// document. xterm 5.5 follows its element into another window when open() is
// called again. Nothing reconnects, and the scrollback comes along.
//
// The tab stays in the strip while its terminal is away, showing a card with
// "Show window" and "Dock back here". The window's own close button docks the
// session back rather than ending it; closing the tab ends it as always.
// main.js decides what such a window may be and fences it in (allowPopout).
const { ipcRenderer } = require('electron');
const RT = require('./runtime');
const S = require('./store');
const errors = require('./errors');

function tabsMod() { return require('./tabs'); }

const NAME_PREFIX = 'sshell-pop-';
// The header strip; on Windows the caption buttons sit in it (main.js gives
// the window a 34px titleBarOverlay).
const HEAD_H = 34;
const FALLBACK = { width: 900, height: 560 };

const svg = (d, cls) => `<svg class="${cls || 'w-4 h-4'}" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="${d}"></path></svg>`;
const ICON = {
    // A window with an arrow leaving it, and one coming back.
    out: 'M14 4h6v6M20 4l-8 8M10 5H6a1 1 0 00-1 1v12a1 1 0 001 1h12a1 1 0 001-1v-4',
    dock: 'M10 14l-6 6M4 14v6h6M14 5h4a1 1 0 011 1v12a1 1 0 01-1 1H6a1 1 0 01-1-1v-4',
    find: 'M21 21l-4.35-4.35M11 18a7 7 0 100-14 7 7 0 000 14z'
};

const canPopOut = tab => !!(tab && tab.type === 'terminal' && !tab.closed && tab.term && tab.term.element && tab.el);
const isPoppedOut = tab => !!(tab && tab.popout);

function focusMain() { try { ipcRenderer.send('focus-main-window'); } catch (e) {} }

// Stylesheets are linked by absolute URL: the new document is about:blank,
// which has no base of its own.
function skeleton() {
    const base = new URL('.', document.location.href).href;
    const html = document.documentElement;
    const cls = [html.classList.contains('dark') ? 'dark' : '', process.platform === 'win32' ? 'is-win' : 'is-other'].filter(Boolean).join(' ');
    return '<!DOCTYPE html><html lang="en" class="' + cls + '"><head><meta charset="UTF-8"><title>SSHell</title>' +
        '<link rel="stylesheet" href="' + base + 'assets/tailwind.css">' +
        '<link rel="stylesheet" href="' + base + '../node_modules/@xterm/xterm/css/xterm.css">' +
        '<link rel="stylesheet" href="' + base + 'assets/app.css">' +
        '</head><body class="pop-window text-sm">' +
        '<div class="pop-head">' +
            '<span class="pop-dot"></span><span class="pop-title"></span><span class="pop-host"></span>' +
            '<div class="pop-actions">' +
                '<button type="button" class="pop-btn" data-act="find" title="Find (Ctrl+Shift+F)" aria-label="Find in terminal">' + svg(ICON.find, 'w-3.5 h-3.5') + '</button>' +
                '<button type="button" class="pop-btn pop-dock" data-act="dock" title="Dock back into SSHell (Ctrl+Shift+D)">' + svg(ICON.dock, 'w-3.5 h-3.5') + '<span>Dock</span></button>' +
            '</div>' +
        '</div>' +
        '<div id="popBody" class="pop-body"></div>' +
        '</body></html>';
}

// xterm keeps the document it was opened in for the listeners it adds while
// a full-screen program tracks the mouse (mouseup, drag). Left pointing at the
// main window, a drag in vim or htop would never see its button released.
function setCoreDocument(tab, doc) {
    try { if (tab.term._core && '_document' in tab.term._core) tab.term._core._document = doc; } catch (e) {}
}

function fit(tab) {
    const pop = tab && tab.popout;
    if (!pop || !tab.fitAddon || !tab.term || !pop.body.clientWidth) return;
    try {
        tab.fitAddon.fit();
        tabsMod().syncWindow(tab);
    } catch (e) {}
}

// The header says which session this is and whether it is connected, as the
// tab's dot does; renderTabBar calls this on every state change.
function refresh(tab) {
    const pop = tab && tab.popout;
    if (!pop) return;
    try {
        const cfg = S.getSession(tab.configId);
        const where = cfg ? (cfg.username ? cfg.username + '@' : '') + (cfg.host || '') : '';
        pop.doc.title = tab.title + ' — SSHell';
        pop.doc.querySelector('.pop-title').textContent = tab.title;
        pop.doc.querySelector('.pop-host').textContent = where;
        pop.doc.querySelector('.pop-dot').className = 'pop-dot ' + (tab.error ? 'bg-bad' : tab.connected ? 'bg-ok' : 'bg-warn animate-pulse');
    } catch (e) {}
    const name = tab.el && tab.el.querySelector ? tab.el.querySelector('.popped-name') : null;
    if (name) name.textContent = tab.title;
}

function showPlaceholder(tab) {
    let card = tab.el.querySelector('.popped-note');
    if (!card) {
        card = document.createElement('div');
        card.className = 'popped-note';
        card.innerHTML =
            '<div class="popped-card">' +
                '<span class="popped-icon">' + svg(ICON.out, 'w-6 h-6') + '</span>' +
                '<div class="popped-name text-sm font-semibold text-txt truncate max-w-full"></div>' +
                '<div class="text-xs text-muted">This session is open in its own window.</div>' +
                '<div class="flex gap-2 mt-3">' +
                    '<button type="button" data-act="show" class="text-xs font-semibold px-3 py-1.5 rounded-md bg-accent text-on-accent hover:bg-accent-hover hover:text-on-accent-hover transition-colors">Show window</button>' +
                    '<button type="button" data-act="dock" class="text-xs font-medium px-3 py-1.5 rounded-md border border-edge2 text-txt hover:bg-panel3 transition-colors">Dock back here</button>' +
                '</div>' +
            '</div>';
        card.querySelector('[data-act="show"]').addEventListener('click', () => showWindow(tab));
        card.querySelector('[data-act="dock"]').addEventListener('click', () => dock(tab));
        tab.el.appendChild(card);
    }
    card.querySelector('.popped-name').textContent = tab.title;
}
function hidePlaceholder(tab) {
    const card = tab.el && tab.el.querySelector ? tab.el.querySelector('.popped-note') : null;
    if (card && card.parentNode) card.parentNode.removeChild(card);
}

function showWindow(tab) {
    const pop = tab && tab.popout;
    if (!pop) return;
    try { ipcRenderer.send('focus-popout', pop.name); } catch (e) {}
    try { pop.win.focus(); } catch (e) {}
    try { tab.term.focus(); } catch (e) {}
}

// The shortcuts that make sense inside a torn-off terminal, matching the main
// window's (app.js): the main window's own listeners never see these keys.
function onKey(tab, e) {
    if (!e.key || !e.ctrlKey || e.altKey) return;
    const k = e.key.toLowerCase();
    const take = () => { e.preventDefault(); e.stopPropagation(); };
    const tabs = tabsMod();
    if (e.shiftKey) {
        if (k === 'd') { take(); dock(tab, { focusMain: true }); }
        else if (k === 'f') { take(); require('./termfind').open(tab); }
        else if (k === 'r') { take(); tabs.resetTerminal(tab); }
        return;
    }
    // Typing in the find box stays typing.
    if (e.target && e.target.tagName === 'INPUT') return;
    if (k === 'w') { take(); tabs.closeTab(tab.id); }
    else if (k === 'r') { take(); tabs.reconnectTab(tab); }
    else if (k === 'e' && tab.configId) { take(); focusMain(); require('./editor').openEditor(tab.configId); }
}

function wire(tab, pop) {
    const { win, doc, body } = pop;
    // The window's own ResizeObserver and frames: the main window's stop
    // whenever it is minimised, and this window must keep fitting regardless.
    let queued = false;
    pop.ro = new win.ResizeObserver(() => {
        if (queued) return;
        queued = true;
        win.requestAnimationFrame(() => { queued = false; fit(tab); });
    });
    pop.ro.observe(body);
    pop.onKey = e => onKey(tab, e);
    doc.addEventListener('keydown', pop.onKey, true);
    // Ctrl+wheel zooms this terminal's text, as it does in its tab.
    pop.onWheel = e => {
        if (!e.ctrlKey || e.altKey) return;
        e.preventDefault(); e.stopPropagation();
        if (!e.deltaY) return;
        const tabs = tabsMod();
        tabs.setTermFontSize(tab, (Number(tab.term.options.fontSize) || tabs.termFontSize()) + (e.deltaY < 0 ? 1 : -1));
        win.requestAnimationFrame(() => fit(tab));
    };
    body.addEventListener('wheel', pop.onWheel, { passive: false, capture: true });
    doc.querySelector('[data-act="dock"]').addEventListener('click', () => dock(tab, { focusMain: true }));
    doc.querySelector('[data-act="find"]').addEventListener('click', () => require('./termfind').open(tab));
    // Closing the window docks the session back instead of ending it.
    pop.onUnload = () => dock(tab, { closing: true });
    win.addEventListener('beforeunload', pop.onUnload);
    win.addEventListener('pagehide', pop.onUnload);
}

// at: where to put the window, in screen pixels (where a dragged tab was
// dropped); otherwise it opens over the terminal it came from.
function popOut(tab, at) {
    if (!canPopOut(tab)) return false;
    if (tab.popout) { showWindow(tab); return true; }
    const tabs = tabsMod();
    // Same size as the terminal now, wherever it is shown (its tab or a grid
    // pane); a hidden tab measures nothing, so it gets a sensible default.
    const r = tab.term.element.getBoundingClientRect();
    const width = Math.max(520, Math.round(r.width) || FALLBACK.width);
    const height = Math.max(300, Math.round(r.height) || FALLBACK.height) + HEAD_H;
    const left = Math.round(at ? at.x : window.screenX + (r.left || 80) + 32);
    const top = Math.round(at ? at.y : window.screenY + (r.top || 80) + 32);

    // The grid may be showing this terminal; it hands every terminal back to
    // its own tab first and takes them again, minus this one, afterwards.
    const grid = tabs.activeGrid();
    const gridShown = !!(grid && grid.isMounted());
    if (gridShown) grid.unmount();

    const name = NAME_PREFIX + tab.id;
    const win = window.open('', name, 'width=' + width + ',height=' + height + ',left=' + left + ',top=' + top);
    if (!win) {
        if (gridShown) grid.mount();
        require('./dialog').notify('SSHell could not open a new window for this session.', { kind: 'error' });
        return false;
    }
    const doc = win.document;
    doc.open();
    doc.write(skeleton());
    doc.close();
    const body = doc.getElementById('popBody');
    const pop = tab.popout = { win, doc, body, name };
    require('./theme').addPopout(name, doc);

    errors.attempt(() => {
        body.appendChild(tab.term.element);
        tab.term.open(body);
        setCoreDocument(tab, doc);
    }, 'popout.move');
    showPlaceholder(tab);
    wire(tab, pop);
    refresh(tab);
    if (gridShown) grid.mount();
    win.requestAnimationFrame(() => fit(tab));
    showWindow(tab);
    tabs.renderTabBar();
    return true;
}

// Cleans up after a window, whether it is closing or being closed for us.
function release(tab) {
    const pop = tab.popout;
    tab.popout = null;
    try { pop.ro && pop.ro.disconnect(); } catch (e) {}
    try { pop.doc.removeEventListener('keydown', pop.onKey, true); } catch (e) {}
    try { pop.win.removeEventListener('beforeunload', pop.onUnload); pop.win.removeEventListener('pagehide', pop.onUnload); } catch (e) {}
    require('./theme').removePopout(pop.name);
    // The find bar was built in that window's document.
    if (tab._findBar && tab._findBar.ownerDocument === pop.doc) { require('./termfind').close(tab); tab._findBar = null; }
    hidePlaceholder(tab);
    return pop;
}

// opts.closing: the window is already on its way out (its close button);
// opts.focusMain: bring the main window forward with this tab active.
function dock(tab, opts) {
    if (!tab || !tab.popout) return;
    opts = opts || {};
    const tabs = tabsMod();
    const pop = release(tab);
    if (!tab.closed && tab.term && tab.term.element) {
        const grid = tabs.activeGrid();
        const gridShown = !!(grid && grid.isMounted());
        errors.attempt(() => {
            tab.el.appendChild(tab.term.element);
            tab.term.open(tab.el);
            setCoreDocument(tab, document);
        }, 'popout.dock');
        if (gridShown) grid.remount();
        else if (tab.id === RT.activeTabId) tabs.fitWhenMeasured(tab, () => tabs.fitTerminalTab(tab));
    }
    if (!opts.closing) { try { pop.win.close(); } catch (e) {} }
    if (tab.closed) return;
    if (opts.focusMain) { focusMain(); tabs.setActiveTab(tab.id); }
    else tabs.renderTabBar();
    if (tab.id === RT.activeTabId) { try { tab.term.focus(); } catch (e) {} }
}

// The tab is closing: its terminal is being disposed, so nothing moves back.
function discard(tab) {
    if (!tab || !tab.popout) return;
    const pop = release(tab);
    try { pop.win.close(); } catch (e) {}
}

function toggle(tab) {
    if (!tab) return;
    if (tab.popout) dock(tab, { focusMain: true });
    else popOut(tab);
}

module.exports = { popOut, dock, discard, toggle, fit, refresh, showWindow, focusMain, canPopOut, isPoppedOut, NAME_PREFIX };
