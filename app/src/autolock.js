// Locking SSHell after start-up: Lock Now (File menu, Ctrl+Shift+L), after a
// stretch with nobody at the keyboard, and when the computer itself locks or
// goes to sleep (main.js forwards that as 'system-lock').
//
// This module decides when, and clears the screen first: every dialog, menu
// and secret field goes, and every torn-off terminal comes back into the main
// window, so nothing stays readable outside the lock screen. src/lock.js then
// wipes the vault and runs the usual unlock flow. Open tabs keep their
// connections behind the lock screen, as a password manager's would.
const { ipcRenderer } = require('electron');
const { $ } = require('./util');
const RT = require('./runtime');
const S = require('./store');
const config = require('./config');
const errors = require('./errors');

// What counts as someone at the keyboard. Terminal output arrives as data,
// never as one of these, so a busy `tail -f` does not keep SSHell unlocked.
const INPUT_EVENTS = ['keydown', 'mousedown', 'wheel', 'pointerdown', 'touchstart'];
// How often the idle time is checked and new torn-off windows are looked for.
const TICK_MS = 1000;
// Left reachable while locked: the lock screen, and the dialogs the unlock
// flow raises over it (a damaged vault's backup offer, the vault upgrade). A
// dialog some background task raises must stay answerable too, or it would sit
// over the lock screen with no way to dismiss it.
const KEEP_LIVE = ['lockScreen', 'msgModal', 'inputModal'];
const MOUNTS = ['mount-topbar', 'mount-sidebar', 'mount-content', 'mount-overlays'];

let lastInput = Date.now();
let lastPointer = null;
let locking = false;
const watched = new WeakSet();

function noteInput() { lastInput = Date.now(); }

// Chromium also sends mousemove when the page moves under a pointer that has
// not: a terminal scrolling with output under a resting mouse would otherwise
// count as someone there. Only a pointer that actually moved does.
function notePointer(e) {
    const at = e.screenX + ',' + e.screenY;
    if (at === lastPointer) return;
    lastPointer = at;
    noteInput();
}

const hidden = id => { const el = $(id); return !el || el.classList.contains('hidden'); };

// Only an open app locks: not during start-up, whose own lock screen is up, and
// not twice.
function canLock() {
    return !locking && !S.locked && S.isUnlocked() && hidden('lockScreen');
}

// --- clearing the screen -------------------------------------------------------

// Every form that can hold a secret is closed through its own close function,
// which wipes it (the editor's password fields, the passwords the
// Configuration page revealed). Cancelling is always the safe answer, so a
// question that was waiting is answered no.
function closeOverlays() {
    const attempt = (fn, what) => errors.attempt(fn, 'lock: ' + what);
    attempt(() => require('./ctxmenu').close(), 'context menu');
    attempt(() => { const m = require('./menu'); m.closeMenu(); m.hideTabMenu(); }, 'menus');
    attempt(() => require('./iconpicker').cancel(), 'icon picker');
    attempt(() => require('./shortcuts').close(), 'shortcuts');
    attempt(() => { if (!hidden('themeModal')) $('themeCancel').click(); }, 'theme builder');
    attempt(() => require('./configpage').closeConfig(), 'configuration');
    attempt(() => require('./editor').closeEditor(), 'editor');
    attempt(() => require('./bulk').closeBulk(), 'bulk add');
    // closeBulk only hides the form; the next open clears it. Not good enough
    // for a shared password.
    ['bPassword', 'bPassphrase'].forEach(id => attempt(() => { const el = $(id); if (el) { el.value = ''; el.defaultValue = ''; } }, id));
    attempt(() => require('./modal').cancel(), 'input dialog');
    attempt(dismissDialogs, 'dialogs');
}

// Dialogs queue, so each Cancel can bring up the next; a bound stops a dialog
// that answers by asking again.
function dismissDialogs() {
    for (let i = 0; i < 100 && !hidden('msgModal'); i++) $('msgCancel').click();
}

// Every torn-off terminal comes back into its tab, behind the lock screen. The
// main window is brought forward when one did, so the sessions that vanished
// from the desktop are seen to be there.
function dockPopouts() {
    const popout = require('./popout');
    const away = RT.tabs.filter(t => t.popout);
    away.forEach(t => errors.attempt(() => popout.dock(t), 'lock: dock'));
    if (away.length) popout.focusMain();
}

// The lock screen covers the window, but Tab would still walk the focus into
// the terminal behind it, and keys typed there would reach the shell. Inert,
// nothing behind it takes focus, clicks or keys.
function setInert(on) {
    MOUNTS.forEach(id => {
        const mount = $(id);
        Array.from((mount && mount.children) || []).forEach(el => {
            if (!KEEP_LIVE.includes(el.id)) el.inert = on;
        });
    });
}

function blurAll() {
    try { const a = document.activeElement; if (a && a !== document.body && a.blur) a.blur(); } catch (e) {}
}

// Resolves once SSHell has been locked and unlocked again; false when it was
// not open to lock.
async function lockNow() {
    if (!canLock()) return false;
    locking = true;
    let done = false;
    try {
        closeOverlays();
        dockPopouts();
        setInert(true);
        blurAll();
        // The vault is wiped before relock first waits, so the sidebar redrawn
        // here no longer lists the sessions behind the lock screen.
        const unlocked = require('./lock').relock();
        errors.attempt(() => require('./sidebar').renderSidebar(), 'lock: sidebar');
        done = await unlocked;
    } catch (e) {
        errors.record('lock', e);
    } finally {
        setInert(false);
        locking = false;
        noteInput();
    }
    if (done) {
        // A tab redrawn while locked found no session behind it (an FTP tab
        // loses its open-padlock mark); the store is back.
        errors.attempt(() => { const tabs = require('./tabs'); tabs.renderTabBar(); tabs.focusActiveTab(); }, 'unlock: tabs');
    }
    return done;
}

// --- when ------------------------------------------------------------------------

function isLockKey(e) {
    return !!(e && e.ctrlKey && e.shiftKey && !e.altKey && e.key && e.key.toLowerCase() === 'l');
}

// A torn-off window is a document of its own: input there is activity too,
// and Ctrl+Shift+L works there as in the main window (app.js). Capture, so
// the terminal never also gets the key.
function onWindowKey(e) {
    if (!isLockKey(e)) return;
    e.preventDefault();
    e.stopPropagation();
    lockNow();
}

function watch(doc, withKey) {
    if (!doc || watched.has(doc)) return;
    watched.add(doc);
    INPUT_EVENTS.forEach(type => doc.addEventListener(type, noteInput, { capture: true, passive: true }));
    doc.addEventListener('mousemove', notePointer, { capture: true, passive: true });
    if (withKey) doc.addEventListener('keydown', onWindowKey, true);
}

// Torn-off windows open whenever the user drags a tab out; looking for new
// ones every tick reaches each within a second, far inside the shortest
// timeout.
function tick() {
    RT.tabs.forEach(t => { if (t.popout && t.popout.doc) watch(t.popout.doc, true); });
    const minutes = config.autoLockMinutes();
    if (minutes && Date.now() - lastInput >= minutes * 60000) lockNow();
}

function onSystemLock() {
    if (config.lockOnSystemLock()) lockNow();
}

function init() {
    watch(document, false);
    const timer = setInterval(tick, TICK_MS);
    // Under plain Node (the test suites) the timer must not hold the process
    // open; a renderer's timer is a number and has no unref.
    if (timer && typeof timer.unref === 'function') timer.unref();
    try { ipcRenderer.on('system-lock', onSystemLock); } catch (e) { errors.record('lock.ipc', e); }
}

module.exports = { init, lockNow, isLockKey };
