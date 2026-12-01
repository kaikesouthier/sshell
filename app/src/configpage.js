
const fs = require('fs');
const path = require('path');
const { clipboard, ipcRenderer } = require('electron');
const { $, escapeHtml } = require('./util');
const S = require('./store');
const config = require('./config');
const paths = require('./paths');
const modal = require('./modal');
const dialog = require('./dialog');
const reauth = require('./reauth');

let revealed = false;

function openConfig() {
    revealed = false;
    $('cfgDataDir').value = paths.getDataDir();
    showLockSettings();
    $('cfgPwLocked').classList.remove('hidden');
    $('cfgPwUnlocked').classList.add('hidden');
    $('cfgPwSearch').value = '';
    wipeRevealed();
    $('configModal').classList.remove('hidden');
}

// Revealing wrote every password into data-secret attributes.
function wipeRevealed() {
    const body = $('cfgPwTable');
    if (!body) return;
    // Overwrite any row left revealed before tearing the table down, so a shown
    // secret never lingers in a detached node.
    body.querySelectorAll('.pw-val').forEach(el => { el.textContent = ''; el.dataset.shown = '0'; });
    body.innerHTML = '';
}

function closeConfig() {
    $('configModal').classList.add('hidden');
    revealed = false;
    $('cfgPwSearch').value = '';
    $('cfgPwLocked').classList.remove('hidden');
    $('cfgPwUnlocked').classList.add('hidden');
    wipeRevealed();
}

// --- locking (src/autolock.js reads these on every check) ---

function lockChoiceLabel(n) {
    if (!n) return 'Never';
    if (n % 60 === 0) return (n / 60) + (n === 60 ? ' hour' : ' hours');
    return n + (n === 1 ? ' minute' : ' minutes');
}

function showLockSettings() {
    const current = config.autoLockMinutes();
    // A value the list does not offer (a newer build's, a hand edit) is shown
    // as it is, rather than quietly turned into another one on the next save.
    const choices = config.AUTO_LOCK_CHOICES.includes(current)
        ? config.AUTO_LOCK_CHOICES
        : config.AUTO_LOCK_CHOICES.concat(current).sort((a, b) => a - b);
    const select = $('cfgLockIdle');
    select.innerHTML = choices.map(n => `<option value="${n}">${lockChoiceLabel(n)}</option>`).join('');
    select.value = String(current);
    $('cfgLockSystem').checked = config.lockOnSystemLock();
}

// Saved at once, like every other setting; only these keys are written.
function saveAutoLock() {
    const n = Number($('cfgLockIdle').value);
    config.data.autoLockMinutes = Number.isInteger(n) && n > 0 ? n : 0;
    config.save();
}
function saveLockOnSystemLock() {
    config.data.lockOnSystemLock = !!$('cfgLockSystem').checked;
    config.save();
}

async function changeDir() {
    const res = await ipcRenderer.invoke('open-dialog', { properties: ['openDirectory', 'createDirectory'], title: 'Choose storage folder' });
    if (res.canceled || !res.filePaths || !res.filePaths[0]) return;
    const dir = res.filePaths[0];
    if (dir === paths.getDataDir()) return;
    const previous = paths.getDataDir();

    // The folder may already hold a vault: another computer's in a synced
    // folder, or this one's from an earlier install. Writing ours there used to
    // overwrite it, and the next save its .bak as well.
    let replaced = null;
    if (fs.existsSync(path.join(dir, 'sessions.json')) || fs.existsSync(path.join(dir, 'sessions.json.bak'))) {
        const choice = await askAboutExistingVault(dir, previous);
        if (choice === 'ok') return useExistingVault(dir);
        if (choice !== 'alt') return;
        replaced = setAsideVault(dir);
        if (replaced.error) {
            dialog.notify('The vault already in that folder could not be moved aside, so nothing was changed:\n\n' + replaced.error +
                '\n\nYour storage location is unchanged — still:\n' + previous, { kind: 'error', title: 'Storage location not changed' });
            return;
        }
    } else {
        const ok = await dialog.confirm(`Use this folder for SSHell data?\n\n${dir}\n\nYour current config and sessions will be written here and used from now on.`, { okLabel: 'Use folder' });
        if (!ok) return;
    }

    // config.save() and S.persist() report their own failures and return rather than throwing, so the old try/catch never fired: a folder that could not…
    paths.setDataDir(dir);

    let failure = null;
    try {
        config.save();
        if (!S.persist()) failure = 'The session vault could not be written there.';
        else if (!fs.existsSync(paths.sessionsPath())) failure = 'The session file is missing after writing.';
        else if (!fs.existsSync(paths.configPath())) failure = 'The config file is missing after writing.';
    } catch (e) {
        failure = e.message;
    }

    if (failure) {
        paths.setDataDir(previous);
        // The other vault goes back exactly where it was.
        if (replaced) restoreVault(replaced);
        $('cfgDataDir').value = paths.getDataDir();
        dialog.notify(
            'Could not use that folder:\n\n' + failure +
            '\n\nYour storage location is unchanged — still:\n' + previous,
            { kind: 'error', title: 'Storage location not changed' }
        );
        return;
    }

    $('cfgDataDir').value = paths.getDataDir();
    dialog.notify('Storage location updated.\nExisting files in the previous folder were left untouched.' +
        (replaced ? '\n\nThe vault that was already there was kept as:\n' + replaced.moved.map(m => m.to).join('\n') : ''),
        { kind: 'success', title: 'Done' });
}

// Resolves 'ok' to switch to the vault already there, 'alt' to replace it, or
// null to leave everything as it is.
function askAboutExistingVault(dir, previous) {
    return dialog.choose(
        'This folder already holds an SSHell vault:\n\n' + dir + '\n\n' +
        'It may belong to another computer or to an earlier install. Writing your sessions there would overwrite it.\n\n' +
        'Use that vault: SSHell restarts and asks for that vault\'s master passphrase. Open tabs close. Your current ' +
        'sessions stay where they are, in:\n' + previous + '\n\n' +
        'Replace it: your sessions are written there, and the vault that was there is kept beside them under a new name.',
        // Neither choice should be one stray Enter away.
        { title: 'A vault is already there', okLabel: 'Use that vault', altLabel: 'Replace it', cancelLabel: 'Cancel', danger: true }
    );
}

// A vault is only ever opened by unlocking it at start-up, so switching to one
// is pointing at its folder and starting over. Nothing is written to it.
function useExistingVault(dir) {
    paths.setDataDir(dir);
    location.reload();
}

// Renames sessions.json and its .bak out of the way, never deleting either.
// Returns { moved: [{ from, to }] }, or { error } with nothing left moved.
function setAsideVault(dir) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const moved = [];
    for (const name of ['sessions.json', 'sessions.json.bak']) {
        const from = path.join(dir, name);
        if (!fs.existsSync(from)) continue;
        const to = from + '.replaced-' + stamp;
        try { fs.renameSync(from, to); moved.push({ from, to }); }
        catch (e) { restoreVault({ moved }); return { error: e.message }; }
    }
    return { moved };
}

function restoreVault(replaced) {
    replaced.moved.forEach(m => { try { fs.renameSync(m.to, m.from); } catch (e) {} });
}

async function reveal() {
    const ok = await reauth.confirm({ message: 'Re-enter your master passphrase to view stored passwords.', okLabel: 'Unlock' });
    if (!ok) return;
    revealed = true;
    $('cfgPwLocked').classList.add('hidden');
    $('cfgPwUnlocked').classList.remove('hidden');
    renderPwTable();
}

function renderPwTable() {
    const q = ($('cfgPwSearch').value || '').toLowerCase().trim();
    const rows = S.store.sessions.filter(s => !q || (s.label + ' ' + s.host + ' ' + s.username).toLowerCase().includes(q));
    const body = $('cfgPwTable');
    if (!rows.length) { body.innerHTML = `<tr><td colspan="4" class="px-2.5 py-6 text-center text-faint">No servers${q ? ' match' : ''}.</td></tr>`; return; }
    body.innerHTML = rows.map(s => {
        const isKey = s.authType === 'key';
        // Every field here comes from the vault, which an import fills from an
        // arbitrary file, and this renderer runs with Node: the port went in
        // unescaped and an imported `<img onerror=…>` ran code on Reveal.
        return `<tr class="border-t border-edge/50" data-id="${escapeHtml(s.id)}">
            <td class="px-2.5 py-1.5 text-txt/90 font-medium">${escapeHtml(s.label || s.host || '')}</td>
            <td class="px-2.5 py-1.5 font-mono text-muted">${escapeHtml(s.host || '')}${s.port && s.port !== 22 ? ':' + escapeHtml(s.port) : ''}</td>
            <td class="px-2.5 py-1.5 font-mono text-muted">${escapeHtml(s.username || '')}</td>
            <td class="px-2.5 py-1.5">
                <div class="flex items-center gap-1.5">
                    <span class="pw-val font-mono text-txt/90 truncate max-w-[180px]" data-shown="0">••••••••</span>
                    <button class="pw-eye text-faint hover:text-accent shrink-0" title="Show/hide"><svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"></path><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M2.46 12C3.73 7.94 7.52 5 12 5s8.27 2.94 9.54 7c-1.27 4.06-5.06 7-9.54 7s-8.27-2.94-9.54-7z"></path></svg></button>
                    <button class="pw-copy text-faint hover:text-accent shrink-0" title="Copy"><svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M8 5H6a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2v-2M8 5a2 2 0 002 2h2a2 2 0 002-2M8 5a2 2 0 012-2h2a2 2 0 012 2"></path></svg></button>
                    ${isKey ? '<span class="text-[9px] text-faint uppercase tracking-wide">key</span>' : ''}
                </div>
            </td>
        </tr>`;
    }).join('');
    // The secret is looked up from the store only when the user actually reveals
    // or copies that one row, so at rest not a single password sits in the DOM —
    // even after the master-passphrase gate has been passed.
    body.querySelectorAll('.pw-eye').forEach(btn => btn.addEventListener('click', () => {
        const tr = btn.closest('tr');
        const span = tr.querySelector('.pw-val');
        if (span.dataset.shown === '1') { span.textContent = '••••••••'; span.dataset.shown = '0'; return; }
        const s = S.getSession(tr.dataset.id);
        if (!s) return;
        span.textContent = secretOf(s);
        span.dataset.shown = '1';
    }));
    body.querySelectorAll('.pw-copy').forEach(btn => btn.addEventListener('click', () => {
        const s = S.getSession(btn.closest('tr').dataset.id);
        if (!s) return;
        copySecret(secretOf(s));
        dialog.notify('Copied to clipboard. It will be cleared in ' + (CLIPBOARD_CLEAR_MS / 1000) + ' seconds.', { kind: 'success', title: 'Copied' });
    }));
}

function secretOf(s) {
    return s.authType === 'key' ? (s.keyPath || '(no key path)') : (s.password || '(empty)');
}

// A copied password otherwise stays on the clipboard indefinitely, where every
// later paste, clipboard manager and history can pick it up. It is cleared
// after a while, but only if it is still what the clipboard holds: anything the
// user has copied since is theirs.
const CLIPBOARD_CLEAR_MS = 30000;
let clipboardTimer = null;
function copySecret(value) {
    clipboard.writeText(value);
    clearTimeout(clipboardTimer);
    clipboardTimer = setTimeout(() => {
        clipboardTimer = null;
        try { if (clipboard.readText() === value) clipboard.writeText(''); } catch (e) {}
    }, CLIPBOARD_CLEAR_MS);
}

function init() {
    $('cfgClose').addEventListener('click', closeConfig);
    $('cfgDone').addEventListener('click', closeConfig);
    $('configModal').addEventListener('mousedown', e => { if (e.target === $('configModal')) closeConfig(); });
    $('cfgChangeDir').addEventListener('click', changeDir);
    $('cfgLockIdle').addEventListener('change', saveAutoLock);
    $('cfgLockSystem').addEventListener('change', saveLockOnSystemLock);
    $('cfgReveal').addEventListener('click', reveal);
    $('cfgPwSearch').addEventListener('input', () => { if (revealed) renderPwTable(); });
}

module.exports = { openConfig, closeConfig, init };
