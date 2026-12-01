// Find in a terminal's scrollback (Ctrl+Shift+F). One small bar per terminal,
// drawn over the top-right corner of wherever that terminal is shown: its own
// tab, a grid pane, or a window it was torn off into. The bar is built in the
// terminal's own document, since a torn-off terminal lives in another window.
const errors = require('./errors');

// Match colours as #rrggbb, the only form the search addon's decorations take.
// Amber stands out on every preset's terminal background, dark or light.
const DECORATIONS = {
    matchBackground: '#6b5200', matchBorder: '#a37f00', matchOverviewRuler: '#d4a72c',
    activeMatchBackground: '#c2410c', activeMatchBorder: '#fb923c', activeMatchColorOverviewRuler: '#f97316'
};
const ICON = {
    prev: 'M5 15l7-7 7 7',
    next: 'M19 9l-7 7-7-7',
    close: 'M6 18L18 6M6 6l12 12'
};
const svg = d => `<svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="${d}"></path></svg>`;

function addonOf(tab) {
    if (!tab._search) {
        const { SearchAddon } = require('@xterm/addon-search');
        tab._search = new SearchAddon();
        tab.term.loadAddon(tab._search);
        tab._search.onDidChangeResults(r => showCount(tab, r));
    }
    return tab._search;
}

function showCount(tab, r) {
    const bar = tab._findBar;
    if (!bar) return;
    const out = bar.querySelector('.tf-count');
    const q = bar.querySelector('input').value;
    if (!q) { out.textContent = ''; return; }
    if (!r || r.resultCount === 0) { out.textContent = 'No results'; bar.classList.add('tf-none'); return; }
    bar.classList.remove('tf-none');
    // Past its highlight limit the addon stops counting and reports -1.
    out.textContent = r.resultIndex < 0 ? (r.resultCount < 0 ? 'many' : r.resultCount + ' found') : (r.resultIndex + 1) + ' of ' + (r.resultCount < 0 ? 'many' : r.resultCount);
}

function search(tab, dir, incremental) {
    const bar = tab._findBar;
    if (!bar || !tab.term) return;
    const q = bar.querySelector('input').value;
    const s = addonOf(tab);
    if (!q) { s.clearDecorations(); showCount(tab, null); bar.classList.remove('tf-none'); return; }
    const opts = { caseSensitive: !!tab._findCase, incremental: !!incremental, decorations: DECORATIONS };
    errors.attempt(() => {
        const found = dir === 'prev' ? s.findPrevious(q, opts) : s.findNext(q, opts);
        if (!found) showCount(tab, { resultCount: 0, resultIndex: -1 });
    }, 'terminal find');
}

function build(tab, doc) {
    const bar = doc.createElement('div');
    bar.className = 'term-find hidden';
    bar.setAttribute('role', 'search');
    bar.innerHTML =
        '<input type="text" placeholder="Find" spellcheck="false" autocomplete="off" aria-label="Find in terminal">' +
        '<span class="tf-count" aria-live="polite"></span>' +
        '<button type="button" class="tf-btn tf-case" title="Match case" aria-pressed="false">Aa</button>' +
        `<button type="button" class="tf-btn tf-prev" title="Previous match (Shift+Enter)" aria-label="Previous match">${svg(ICON.prev)}</button>` +
        `<button type="button" class="tf-btn tf-next" title="Next match (Enter)" aria-label="Next match">${svg(ICON.next)}</button>` +
        `<button type="button" class="tf-btn tf-close" title="Close (Esc)" aria-label="Close">${svg(ICON.close)}</button>`;
    const input = bar.querySelector('input');
    input.addEventListener('input', () => search(tab, 'next', true));
    input.addEventListener('keydown', e => {
        if (e.key === 'Enter' || e.key === 'F3') { e.preventDefault(); search(tab, e.shiftKey ? 'prev' : 'next'); }
        else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(tab, true); }
    });
    bar.querySelector('.tf-prev').addEventListener('click', () => search(tab, 'prev'));
    bar.querySelector('.tf-next').addEventListener('click', () => search(tab, 'next'));
    bar.querySelector('.tf-close').addEventListener('click', () => close(tab, true));
    const caseBtn = bar.querySelector('.tf-case');
    caseBtn.addEventListener('click', () => {
        tab._findCase = !tab._findCase;
        caseBtn.setAttribute('aria-pressed', tab._findCase ? 'true' : 'false');
        caseBtn.classList.toggle('is-on', tab._findCase);
        search(tab, 'next', true);
    });
    // The terminal under the bar must not take the click or the wheel.
    bar.addEventListener('mousedown', e => e.stopPropagation());
    bar.addEventListener('wheel', e => e.stopPropagation(), { passive: true });
    return bar;
}

function open(tab) {
    if (!tab || !tab.term || !tab.term.element) return;
    const host = tab.term.element.parentElement;
    if (!host) return;
    let bar = tab._findBar;
    if (!bar || bar.ownerDocument !== host.ownerDocument) {
        if (bar) bar.remove();
        bar = tab._findBar = build(tab, host.ownerDocument);
    }
    if (bar.parentElement !== host) host.appendChild(bar);
    bar.classList.remove('hidden');
    const input = bar.querySelector('input');
    // Start from a selected word, as editors do.
    let sel = '';
    try { sel = tab.term.getSelection() || ''; } catch (e) {}
    if (sel && sel.length < 200 && !/[\r\n]/.test(sel)) input.value = sel;
    input.focus();
    input.select();
    if (input.value) search(tab, 'next', true);
}

function close(tab, refocus) {
    const bar = tab && tab._findBar;
    if (!bar) return;
    bar.classList.add('hidden');
    if (tab._search) errors.attempt(() => tab._search.clearDecorations(), 'terminal find clear');
    if (refocus && tab.term) { try { tab.term.focus(); } catch (e) {} }
}

const isOpen = tab => !!(tab && tab._findBar && !tab._findBar.classList.contains('hidden'));

module.exports = { open, close, isOpen, DECORATIONS };
