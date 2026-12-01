
const fs = require('fs');
const { $ } = require('./util');
const S = require('./store');
const crypto = require('./crypto');
const paths = require('./paths');
const config = require('./config');
const safefile = require('./safefile');

function migrateTheme(data) {
    if (data && data.theme && !config.data.theme) { config.data.theme = data.theme; config.save(); }
    if (data) delete data.theme;
}

// An <input> keeps its value in the DOM until something overwrites it, and the
// lock screen stays in the document after unlocking.
function wipeField(el) {
    if (!el) return;
    try { el.value = ''; el.defaultValue = ''; } catch (e) {}
}

function showLockError(msg) { const e = $('lockError'); e.textContent = msg; e.classList.remove('hidden'); }

// Renamed, never deleted, so whatever it still holds can be recovered by hand.
function setAsideDamaged(SP) {
    try { fs.renameSync(SP, SP + '.corrupt-' + Date.now()); return true; }
    catch (e) { require('./errors').record('vault.setaside', e); return false; }
}

// A vault whose ciphertext is damaged fails authentication exactly like a wrong
// passphrase. Telling the user "incorrect passphrase" then sends them retrying
// forever while an intact .bak sits unoffered next to the file.
async function offerBackupEnvelope(err) {
    const dialog = require('./dialog');
    const errors = require('./errors');
    let parsed = null;
    try {
        const p = JSON.parse(fs.readFileSync(paths.sessionsPath() + '.bak', 'utf8'));
        if (crypto.isEnvelope(p)) parsed = p;
    } catch (e) {}
    if (!parsed) return null;

    const ok = await dialog.confirm(
        'sessions.json cannot be read:\n\n' + errors.describe(err) +
        '\n\nThis is not a wrong passphrase — the file itself is damaged. A backup from the ' +
        'previous save is available. Try unlocking that instead?',
        { okLabel: 'Use the backup', cancelLabel: 'Not now', title: 'Damaged vault' }
    );
    return ok ? parsed : null;
}

const sameEnvelope = (a, b) => a.data === b.data && a.iv === b.iv && a.tag === b.tag;

// Damage to the ciphertext itself is reported as a wrong passphrase, because
// authentication cannot tell the two apart. When the passphrase that failed
// does open the backup from the previous save, the file is what is wrong.
// Returns the backup and what opening it produced, or null. Every save writes a
// fresh IV, so the .bak always differs from a healthy file; it is skipped only
// when it is the very same ciphertext.
function openBackupWith(envelope, passphrase) {
    let bak;
    try { bak = JSON.parse(fs.readFileSync(paths.sessionsPath() + '.bak', 'utf8')); } catch (e) { return null; }
    if (!crypto.isEnvelope(bak) || sameEnvelope(bak, envelope)) return null;
    try { return { envelope: bak, opened: crypto.openVault(bak, passphrase) }; }
    catch (e) { return null; }
}

function offerOpenedBackup() {
    return require('./dialog').confirm(
        'That passphrase does not open sessions.json, but it does open the backup from the previous save. ' +
        'So the passphrase is right, and sessions.json is damaged or was saved with a different passphrase.\n\n' +
        'Unlock the backup instead? sessions.json is kept beside it under a new name, not deleted.',
        { okLabel: 'Use the backup', cancelLabel: 'Not now', title: 'Damaged vault' }
    );
}

// words: { title, msg } in place of the start-up wording (a lock after start-up
// says that the open sessions are still there).
function lockUnlockFlow(envelopeIn, words) {
    return new Promise(resolve => {
        let envelope = envelopeIn;
        // Set once the user has chosen the .bak over a damaged sessions.json.
        let fromBackup = false;
        $('lockTitle').textContent = (words && words.title) || 'Unlock SSHell';
        $('lockMsg').textContent = (words && words.msg) || 'Enter your master passphrase to decrypt your saved sessions.';
        $('lockPass2').classList.add('hidden');
        $('lockBtn').textContent = 'Unlock';
        // Deleting sessions.json alone is not starting over: boot then finds
        // sessions.json.bak and asks for the same passphrase again.
        $('lockHint').textContent = 'Forgot it? There is no recovery — the data is encrypted. To start over, delete both ' +
            'sessions.json and sessions.json.bak in:\n' + paths.getDataDir();
        showFolderSwitch();
        const pass = $('lockPass'); pass.value = '';
        setTimeout(() => pass.focus(), 50);

        // Opens the vault, or says why it could not and returns null.
        const open = async () => {
            try {
                return crypto.openVault(envelope, pass.value);
            } catch (e) {
                const code = e && e.vaultCode;
                if (code === 'UNSUPPORTED') { showLockError(e.message); return null; }
                if (code === 'MALFORMED') {
                    const backup = fromBackup ? null : await offerBackupEnvelope(e);
                    if (backup) {
                        envelope = backup;
                        fromBackup = true;
                        showLockError('Backup loaded. Enter your passphrase to unlock it.');
                    } else {
                        showLockError('This vault file is damaged: ' + e.message);
                    }
                    return null;
                }
                const alt = fromBackup ? null : openBackupWith(envelope, pass.value);
                if (!alt) { showLockError('Incorrect passphrase. Try again.'); return null; }
                if (await offerOpenedBackup()) {
                    envelope = alt.envelope;
                    fromBackup = true;
                    return alt.opened;
                }
                crypto.zeroKey(alt.opened.vaultKey);
                showLockError('That passphrase does not open sessions.json, only its backup. Try again, or use the backup.');
                return null;
            }
        };

        const attempt = async () => {
            $('lockError').classList.add('hidden');
            const opened = await open();
            if (!opened) { pass.select(); return; }
            try {
                // Only one key is ever held; an earlier one is wiped, not just dropped.
                if (S.vaultKey && S.vaultKey !== opened.vaultKey) crypto.zeroKey(S.vaultKey);
                S.vaultKey = opened.vaultKey;
                migrateTheme(opened.data);
                S.store = S.normalizeStore(opened.data);
            } catch (e) {
                // Decryption worked, so the passphrase is right — the payload is malformed.
                S.lockVault();
                showLockError('Unlocked, but the session data is malformed: ' + e.message);
                return;
            }
            if (fromBackup) {
                // Left in place, the damaged file would be copied over the good
                // .bak by the very next save. Saving now puts a readable
                // sessions.json back at once.
                setAsideDamaged(paths.sessionsPath());
                S.persist();
            }
            // The only moment the passphrase exists in this process. Deriving a
            // stronger key needs it, so the offer has to happen before the wipe.
            try { await require('./vaultupgrade').offerAtUnlock(pass.value); }
            catch (e) { require('./errors').record('vault.upgrade', e); }
            wipeField(pass);
            cleanup(); resolve();
        };
        // One attempt at a time. Enter held down, or pressed again while the
        // backup or upgrade dialog was up, started a second unlock that replaced
        // the key the first had just installed — without wiping it.
        let busy = false;
        const run = () => {
            if (busy) return;
            busy = true;
            // attempt() is async, so an unexpected throw would otherwise be an
            // unhandled rejection with the user left staring at a dead button.
            attempt()
                .catch(e => showLockError('Could not unlock: ' + (e && e.message ? e.message : String(e))))
                .then(() => { busy = false; });
        };
        const onKey = e => { if (e.key === 'Enter') run(); };
        $('lockBtn').addEventListener('click', run);
        pass.addEventListener('keydown', onKey);
        function cleanup() { $('lockBtn').removeEventListener('click', run); pass.removeEventListener('keydown', onKey); }
    });
}

function lockCreateFlow(title, msg) {
    return new Promise(resolve => {
        $('lockTitle').textContent = title || 'Set a master passphrase';
        $('lockMsg').textContent = msg || 'This encrypts your saved sessions. You will enter it each time the app starts.';
        $('lockPass2').classList.remove('hidden');
        $('lockBtn').textContent = 'Create';
        $('lockHint').textContent = 'Choose something you will remember — there is no recovery if you lose it.\n\n' +
            'Your sessions will be kept in:\n' + paths.getDataDir();
        showFolderSwitch();
        const p1 = $('lockPass'), p2 = $('lockPass2');
        p1.value = ''; p2.value = '';
        setTimeout(() => p1.focus(), 50);

        const attempt = () => {
            $('lockError').classList.add('hidden');
            const weak = crypto.passphraseProblem(p1.value);
            if (weak) return showLockError(weak);
            if (p1.value !== p2.value) return showLockError('Passphrases do not match.');
            S.vaultKey = crypto.newVaultKey(p1.value);
            wipeField(p1); wipeField(p2);
            cleanup(); resolve();
        };
        const onKey = e => { if (e.key === 'Enter') attempt(); };
        $('lockBtn').addEventListener('click', attempt);
        p1.addEventListener('keydown', onKey); p2.addEventListener('keydown', onKey);
        function cleanup() { $('lockBtn').removeEventListener('click', attempt); p1.removeEventListener('keydown', onKey); p2.removeEventListener('keydown', onKey); }
    });
}

// --- the vault folder --------------------------------------------------------

// Everything loaded so far (config, theme, the lock flow) came from the old
// folder, so a new one is used by starting over from it.
function restart() { location.reload(); }

// 'ok' picks another folder, 'alt' goes back to the default. Resolves true when
// SSHell is restarting into the new folder.
async function applyFolderChoice(choice) {
    if (choice === 'alt') { paths.resetDataDir(); restart(); return true; }
    if (choice !== 'ok') return false;
    const { ipcRenderer } = require('electron');
    const res = await ipcRenderer.invoke('open-dialog', { properties: ['openDirectory'], title: 'Choose the folder that holds your vault' });
    const picked = res && !res.canceled && res.filePaths && res.filePaths[0];
    if (!picked || picked === paths.getDataDir()) return false;
    paths.setDataDir(picked);
    restart();
    return true;
}

// A folder that is not the default and holds no vault is more often a drive
// that is not connected, or a sync that has not arrived yet, than a wish to
// start over — and a new vault created there would hide the real one when it
// comes back. Resolves true when SSHell is restarting into another folder.
async function offerOtherFolder(dir) {
    let there = false;
    try { there = fs.statSync(dir).isDirectory(); } catch (e) {}
    for (;;) {
        const choice = await require('./dialog').choose(
            'No saved sessions were found in the folder SSHell is set to use:\n\n' + dir + '\n\n' +
            (there ? 'The folder is there, but holds no sessions.json.'
                : 'That folder does not exist. If it is on a removable or network drive, connect it and restart SSHell.') +
            '\n\nChoose the folder that holds your vault, go back to the default folder, or create a new, empty vault here.',
            { title: 'No vault found', okLabel: 'Choose folder…', altLabel: 'Use the default folder', cancelLabel: 'Create a new vault' }
        );
        if (choice === null) return false;
        // A folder picker closed without a choice comes back here.
        if (await applyFolderChoice(choice)) return true;
    }
}

// Shown on the lock screen while the vault folder is not the default one: the
// way back from a folder whose vault cannot be opened (another computer's,
// chosen in Configuration), which nothing short of editing localStorage undid.
async function switchFolder() {
    const choice = await require('./dialog').choose(
        'SSHell is using the vault in:\n\n' + paths.getDataDir() + '\n\n' +
        'Open the vault in another folder, or go back to the default folder:\n\n' + paths.DEFAULT_DIR +
        // Locked after start-up, the sessions behind the lock screen are live.
        (S.locked ? '\n\nSSHell restarts to open it, which closes the open tabs.' : ''),
        { title: 'Vault folder', okLabel: 'Choose folder…', altLabel: 'Use the default folder', cancelLabel: 'Cancel' }
    );
    return applyFolderChoice(choice);
}

let folderSwitchWired = false;
function showFolderSwitch() {
    const btn = $('lockDirBtn');
    if (!btn) return;
    btn.classList.toggle('hidden', paths.isDefaultDataDir());
    if (folderSwitchWired) return;
    folderSwitchWired = true;
    btn.addEventListener('click', () => {
        switchFolder().catch(e => showLockError('Could not change the folder: ' + (e && e.message ? e.message : String(e))));
    });
}

// --- boot ----------------------------------------------------------------------

// A backup is only worth offering if it actually looks like a vault.
function looksLikeStore(o) {
    if (!o || typeof o !== 'object') return false;
    if (crypto.isEnvelope(o)) return true;
    if (Array.isArray(o)) return true;
    return Array.isArray(o.sessions) || Array.isArray(o.folders);
}

// recoverUnreadable's answer when the user chose to quit.
const QUIT = 'quit';

// Unreadable vault: offer the .bak, otherwise let the user start over rather
// than stranding them on a dead lock screen with no way forward. Resolves the
// backup, undefined to start fresh, QUIT, or null when nothing could be done.
async function recoverUnreadable(SP, err) {
    const dialog = require('./dialog');
    const errors = require('./errors');
    let bak = null;
    try {
        const parsed = JSON.parse(fs.readFileSync(SP + '.bak', 'utf8'));
        if (looksLikeStore(parsed)) bak = parsed;
    } catch (e) {}

    if (bak) {
        const ok = await dialog.confirm(
            'sessions.json could not be read:\n\n' + errors.describe(err) +
            '\n\nA backup from the previous save is available. Restore it?',
            { okLabel: 'Restore backup', cancelLabel: 'Not now', title: 'Cannot read sessions' }
        );
        if (ok) return bak;
    }

    const start = await dialog.confirm(
        'sessions.json could not be read:\n\n' + errors.describe(err) +
        '\n\nYou can start with an empty session list. The existing file will be renamed, not deleted, so you can recover it later.',
        { danger: true, okLabel: 'Start fresh', cancelLabel: 'Quit', title: 'Cannot read sessions' }
    );
    if (!start) return QUIT;

    try { fs.renameSync(SP, SP + '.corrupt-' + Date.now()); }
    catch (e) {
        await dialog.notify('Could not rename the damaged file:\n\n' + errors.describe(e), { kind: 'error' });
        return null;
    }
    return undefined;
}

// persist() reports its own failure and returns false rather than throwing.
async function requirePersist(what) {
    if (S.persist()) return true;
    const dialog = require('./dialog');
    await dialog.notify(
        'SSHell cannot write to its data folder, so ' + what + ' could not be saved.\n\n' +
        'Location:\n' + paths.getDataDir() + '\n\n' +
        'Fix the folder permissions (or free up disk space) and start the app again. ' +
        'Nothing has been changed on disk.',
        { kind: 'error', title: 'Cannot save' }
    );
    return false;
}

// The first encrypted save of a plaintext store leaves the plaintext behind in
// sessions.json.bak: writeAtomic copies the file it replaces there, or the
// plaintext was read from the .bak in the first place. Every password, in the
// clear, beside the vault that now protects them.
async function removePlaintextBackup(SP) {
    try { fs.unlinkSync(SP + '.bak'); }
    catch (e) {
        if (e.code === 'ENOENT') return;
        require('./errors').record('vault.plainbak', e);
        await require('./dialog').notify(
            'Your sessions are now encrypted, but the unencrypted copy below could not be deleted. ' +
            'It still holds every password in the clear; delete it yourself:\n\n' + SP + '.bak',
            { kind: 'warn', title: 'Unencrypted copy left behind' }
        );
    }
}

async function bootWithGate(onReady) {
    // Every later unlock (relock below) renders the app the same way.
    afterUnlock = onReady || null;
    const SP = paths.sessionsPath();
    // Do not gate on existsSync: that made readWithBackup's .bak fallback dead code for the vault, so a vanished sessions.json with an intact backup was…
    let exists = false;
    try { exists = fs.existsSync(SP) || fs.existsSync(SP + '.bak'); } catch (e) {}

    if (!exists) {
        if (!paths.isDefaultDataDir() && await offerOtherFolder(paths.getDataDir())) return false;
        await lockCreateFlow('Welcome to SSHell', 'Create a master passphrase to encrypt your sessions. You will enter it each time the app starts.');
        S.store = { folders: [], sessions: [] };
        if (!(await requirePersist('your new vault'))) return false;
    } else {
        let parsed;
        try {
            parsed = JSON.parse(safefile.readWithBackup(SP).text);
        } catch (e) {
            $('lockTitle').textContent = 'Cannot read sessions';
            const recovered = await recoverUnreadable(SP, e);
            // The dialog said Quit; a lock screen left up with no way forward is not quitting.
            if (recovered === QUIT) { window.close(); return false; }
            if (recovered === null) {
                showLockError('sessions.json in ' + paths.getDataDir() + ' is unreadable. Fix or move it, then restart.');
                return false;
            }
            parsed = recovered;
            $('lockTitle').textContent = 'Unlock SSHell';
        }

        if (parsed === undefined) {
            await lockCreateFlow('Start fresh', 'Create a master passphrase to encrypt your sessions.');
            S.store = { folders: [], sessions: [] };
            if (!(await requirePersist('your new vault'))) return false;
        } else if (crypto.isEnvelope(parsed)) {
            await lockUnlockFlow(parsed);
        } else {
            migrateTheme(parsed);
            S.store = S.normalizeStore(parsed);
            await lockCreateFlow('Encrypt your sessions', 'Existing sessions were found unencrypted. Set a master passphrase to protect them.');
            if (!(await requirePersist('your newly encrypted sessions'))) return false;
            await removePlaintextBackup(SP);
        }
    }
    $('lockScreen').classList.add('hidden');
    if (onReady) onReady();
    return true;
}

// --- locking again ---------------------------------------------------------------
// After start-up the vault can be locked again: Lock Now, the idle timer, the
// computer locking (src/autolock.js decides when and clears the screen first).
// Open tabs keep their connections; the key and the decrypted store go.
// Unlocking runs the start-up unlock flow on the vault read back from disk, so
// the busy guard, the backup offers and the messages are the very same.

// app.js's renderAll, as handed to bootWithGate.
let afterUnlock = null;

const RELOCK_WORDS = {
    title: 'SSHell is locked',
    msg: 'Your open sessions are still connected. Enter your master passphrase to get back to them.'
};

// The vault as the unlock flow takes it, or null when neither sessions.json
// nor its .bak can be read as an encrypted vault.
function vaultOnDisk() {
    try {
        const parsed = JSON.parse(safefile.readWithBackup(paths.sessionsPath()).text);
        return crypto.isEnvelope(parsed) ? parsed : null;
    } catch (e) {
        require('./errors').record('vault.relock', e);
        return null;
    }
}

// Wipes the vault, shows the lock screen and resolves true once it has been
// unlocked again; false when there was nothing to lock (start-up has not
// unlocked it yet, or it is locked already).
async function relock() {
    if (!S.isUnlocked() || S.locked) return false;
    // A save that failed left changes only in memory: one more try before the
    // store goes.
    if (S.lastSaveFailed()) S.persist();
    const unsaved = S.lastSaveFailed();
    // The store, encrypted under the key about to be wiped: no more readable
    // than the file itself. It is what unlocks when the file cannot be read,
    // or when the last save never reached it.
    let held = null;
    try { held = crypto.encryptWithKey(S.store, S.vaultKey); }
    catch (e) { require('./errors').record('vault.relock', e); }
    S.setLocked(true);
    S.lockVault();
    try {
        $('lockError').classList.add('hidden');
        $('lockScreen').classList.remove('hidden');
        const envelope = (unsaved && held) || vaultOnDisk() || held;
        if (!envelope) {
            await require('./dialog').notify(
                'SSHell is locked, and the vault cannot be read back to unlock it:\n\n' + paths.sessionsPath() +
                '\n\nSSHell restarts so it can be opened, or recovered, from the start. Open tabs close.',
                { kind: 'error', title: 'Cannot unlock' });
            restart();
            return false;
        }
        await lockUnlockFlow(envelope, RELOCK_WORDS);
        // The key is back, so the save that failed can be tried again.
        if (unsaved) S.persist();
        $('lockScreen').classList.add('hidden');
    } catch (e) {
        // Never leave the app showing with no vault behind it and no lock screen
        // in front of it.
        require('./errors').record('vault.relock', e);
        restart();
        return false;
    }
    // A render failure must not take the open tabs with it, as a restart would.
    if (afterUnlock) {
        try { afterUnlock(); } catch (e) { require('./errors').record('vault.relock.render', e); }
    }
    S.setLocked(false);
    return true;
}

module.exports = { bootWithGate, relock };
