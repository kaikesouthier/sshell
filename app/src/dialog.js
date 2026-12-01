
const { $ } = require('./util');

let resolver = null;

const ICONS = {
    info: ['accent', 'M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z'],
    error: ['bad', 'M12 9v4m0 4h.01M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z'],
    warn: ['warn', 'M12 9v4m0 4h.01M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z'],
    success: ['ok', 'M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z'],
    confirm: ['accent', 'M8.228 9c.549-1.165 2.03-2 3.772-2 2.21 0 4 1.343 4 3 0 1.4-1.278 2.575-3.006 2.907-.542.104-.994.54-.994 1.093m0 3h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z']
};

const queue = [];

// A dialog that appears while the user is typing must not be dismissable by the
// keystroke already on its way down. Dialogs also queue, so clearing a backlog
// of notices with the Enter key used to walk straight through whatever arrived
// next — including the host key prompt, whose OK button is "Trust the new key".
const KEY_GUARD_MS = 400;
let shownAt = 0;

// Superseding a live dialog resolved the earlier one as "cancelled", so a background notify — a failed save, an SSH error, a caught exception —…
function open(opts) {
    if (resolver) return new Promise(res => queue.push({ opts, res }));
    return new Promise(res => { present(opts, res); });
}

function present(opts, res) {
    resolver = res;
    show(opts);
}

function drain() {
    const next = queue.shift();
    if (next) present(next.opts, next.res);
}

let dangerous = false;

function show(opts) {
    dangerous = !!opts.danger;
    const [color, pathD] = ICONS[opts.kind] || ICONS.info;
    $('msgIcon').innerHTML = `<svg class="w-6 h-6 text-${color}" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.7" d="${pathD}"></path></svg>`;
    $('msgTitle').textContent = opts.title || 'Notice';
    $('msgBody').textContent = opts.message || '';
    const ok = $('msgOk'), cancel = $('msgCancel'), alt = $('msgAlt');
    ok.textContent = opts.okLabel || 'OK';
    cancel.classList.toggle('hidden', !opts.cancel);
    if (opts.cancel) cancel.textContent = opts.cancelLabel || 'Cancel';
    alt.classList.toggle('hidden', !opts.altLabel);
    if (opts.altLabel) alt.textContent = opts.altLabel;
    ok.className = (opts.danger
        ? 'bg-bad hover:bg-bad-hover text-on-bad'
        : 'bg-accent hover:bg-accent-hover text-on-accent hover:text-on-accent-hover') + ' text-xs font-semibold px-4 py-2 rounded-md transition-colors';
    $('msgModal').classList.remove('hidden');
    shownAt = Date.now();
    // Never put the keyboard on the destructive choice. For a danger dialog the
    // safe button is the one that gets focus, so Space or Enter on the focused
    // control refuses rather than accepts.
    setTimeout(() => { (opts.danger && opts.cancel ? cancel : ok).focus(); }, 30);
}

function close(val) {
    const r = resolver; resolver = null;
    if (queue.length) {
        // Keep the modal up and swap its contents straight into the next one.
        if (r) r(val);
        drain();
        return;
    }
    $('msgModal').classList.add('hidden');
    if (r) r(val);
}

function notify(message, opts) {
    opts = opts || {};
    return open({ title: opts.title || (opts.kind === 'error' ? 'Error' : opts.kind === 'warn' ? 'Warning' : 'Notice'), message, kind: opts.kind || 'info', okLabel: opts.okLabel || 'OK', cancel: false }).then(() => true);
}
function confirm(message, opts) {
    opts = opts || {};
    return open({ title: opts.title || 'Please confirm', message, kind: opts.kind || 'confirm', okLabel: opts.okLabel || 'OK', cancelLabel: opts.cancelLabel || 'Cancel', danger: opts.danger, cancel: true }).then(v => v === true);
}
// Three answers: resolves 'ok', 'alt' (the middle button, opts.altLabel), or
// null for Cancel, Escape and the backdrop — so dismissing is always the third.
function choose(message, opts) {
    opts = opts || {};
    return open({ title: opts.title || 'Please choose', message, kind: opts.kind || 'confirm', okLabel: opts.okLabel || 'OK', altLabel: opts.altLabel || 'Other', cancelLabel: opts.cancelLabel || 'Cancel', danger: opts.danger, cancel: true })
        .then(v => v === true ? 'ok' : v === 'alt' ? 'alt' : null);
}

function init() {
    const m = $('msgModal');
    $('msgOk').addEventListener('click', () => close(true));
    $('msgCancel').addEventListener('click', () => close(false));
    $('msgAlt').addEventListener('click', () => close('alt'));
    m.addEventListener('mousedown', e => { if (e.target === m) close(false); });
    m.addEventListener('keydown', e => {
        // Escape is always the safe direction, so it is never held back.
        if (e.key === 'Escape') return close(false);
        if (e.key !== 'Enter') return;
        // An IME confirming a composition sends Enter too; that is not an answer.
        if (e.isComposing || e.keyCode === 229) return;
        // The keystroke already on its way down when the dialog appeared must
        // not answer it — neither here nor through the button that has just
        // taken focus, whose own Enter-click is the default action stopped here.
        if (Date.now() - shownAt < KEY_GUARD_MS) {
            if (typeof e.preventDefault === 'function') e.preventDefault();
            return;
        }
        // A focused button answers for itself: Enter on it fires its own click.
        // Accepting here as well meant Enter on Cancel applied the change, and
        // the button's click then answered the next dialog in the queue.
        if (e.target && e.target.tagName === 'BUTTON') return;
        // Accepting a destructive dialog takes a deliberate click or a Tab to
        // the button — "I was pressing Enter" must never trust a changed host
        // key or open an executable a remote server named.
        if (dangerous) return;
        close(true);
    });
}

module.exports = { notify, confirm, choose, init };
