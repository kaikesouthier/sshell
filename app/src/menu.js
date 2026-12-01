
const { $, escapeHtml } = require('./util');
const S = require('./store');
const crypto = require('./crypto');
const modal = require('./modal');
const dialog = require('./dialog');
const reauth = require('./reauth');
const sidebar = require('./sidebar');
const bulk = require('./bulk');
const editor = require('./editor');
const configpage = require('./configpage');
const icons = require('./icons');

function tabsMod() { return require('./tabs'); }

let openMenu = null;

// ---- Quick open (Ctrl+T) ----------------------------------------------------
// A launcher: type to filter, arrows to move, Enter to open, Escape to go back
// to whatever had the keyboard. Every word typed must appear somewhere in the
// session's name, host, user, folder path or OS; names that start with the
// first word come first.
let qoIndex = 0;
let qoReturn = null;

function folderPathOf(s) {
    const names = [], seen = new Set();
    let f = s.folderId ? S.getFolder(s.folderId) : null;
    while (f && !seen.has(f.id)) { seen.add(f.id); names.unshift(String(f.name || '')); f = f.parentId ? S.getFolder(f.parentId) : null; }
    return names.join(' / ');
}
function quickOpenMatches(query) {
    const terms = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
    // A session this build cannot open (a retired RDP one, say) is no launch target.
    const list = S.store.sessions.filter(s => S.isOpenable(s));
    if (!terms.length) return list;
    const lc = v => String(v == null ? '' : v).toLowerCase();
    return list.map((s, i) => {
        const label = lc(s.label || s.host);
        const hay = [label, lc(s.host), lc(s.username), lc(folderPathOf(s)), lc(s.os)].join(' ');
        if (!terms.every(t => hay.includes(t))) return null;
        const first = terms[0];
        const rank = label.startsWith(first) ? 0 : label.includes(first) ? 1 : lc(s.host).startsWith(first) ? 2 : 3;
        return { s, rank, i };
    }).filter(Boolean).sort((a, b) => (a.rank - b.rank) || (a.i - b.i)).map(x => x.s);
}
const quickRows = () => Array.from($('tabMenuList').children || []).filter(r => r.dataset && r.dataset.id);
function setQuickOpenIndex(i, wrap) {
    const rows = quickRows();
    if (!rows.length) return;
    qoIndex = wrap === false ? Math.max(0, Math.min(rows.length - 1, i)) : (i + rows.length) % rows.length;
    rows.forEach((r, j) => { const on = j === qoIndex; r.classList.toggle('is-active', on); r.setAttribute('aria-selected', on ? 'true' : 'false'); });
    try { rows[qoIndex].scrollIntoView({ block: 'nearest' }); } catch (e) {}
}

function renderTabMenu() {
    const tabMenuList = $('tabMenuList');
    tabMenuList.innerHTML = '';
    if (!S.store.sessions.length) { tabMenuList.innerHTML = `<div class="text-xs text-faint px-3 py-4 text-center">No saved sessions.</div>`; return; }
    const list = quickOpenMatches((($('tabMenuSearch') || {}).value || '').trim());
    if (!list.length) { tabMenuList.innerHTML = `<div class="text-xs text-faint px-3 py-4 text-center">No sessions match.</div>`; return; }
    qoIndex = Math.max(0, Math.min(qoIndex, list.length - 1));
    list.forEach((s, i) => {
        const row = document.createElement('button');
        row.className = 'qo-row w-full text-left px-3 py-2 rounded-md hover:bg-panel3 transition-colors flex items-center gap-2.5' + (i === qoIndex ? ' is-active' : '');
        row.tabIndex = -1;
        row.dataset.id = s.id;
        row.setAttribute('role', 'option');
        row.setAttribute('aria-selected', i === qoIndex ? 'true' : 'false');
        // A label or host imported as a number used to throw here at startup.
        const name = String(s.label || s.host || '?');
        const shown = s.icon || icons.iconForOs(s.os);
        const avatar = shown ? icons.iconSvg(shown, s.iconColor || 'txt', 'w-4 h-4')
            : `<span class="text-[10px] font-bold text-txt/70 uppercase">${escapeHtml(name.slice(0, 2))}</span>`;
        const where = folderPathOf(s);
        row.innerHTML = `<span class="w-6 h-6 shrink-0 flex items-center justify-center">${avatar}</span>
            <span class="min-w-0"><span class="block text-xs text-txt truncate">${escapeHtml(name)}</span><span class="block text-[10px] text-faint font-mono truncate">${escapeHtml(String(s.host || ''))}${where ? ' · ' + escapeHtml(where) : ''}</span></span>`;
        row.addEventListener('click', () => { hideTabMenu(); tabsMod().openSessionTab(s.id); });
        row.addEventListener('mousemove', () => { if (qoIndex !== i) setQuickOpenIndex(i); });
        tabMenuList.appendChild(row);
    });
}
function showTabMenu() {
    const a = document.activeElement;
    qoReturn = a && a !== document.body ? a : null;
    const input = $('tabMenuSearch');
    if (input) input.value = '';
    qoIndex = 0;
    renderTabMenu();
    const tabMenu = $('tabMenu');
    const b = $('btnNewTab').getBoundingClientRect();
    tabMenu.style.top = (b.bottom + 4) + 'px'; tabMenu.style.right = '8px'; tabMenu.style.left = 'auto';
    tabMenu.classList.remove('hidden');
    if (input) { try { input.focus(); } catch (e) {} }
}
// restore: give the keyboard back to where it was when the menu opened (a
// terminal, usually). Opening a session moves it to the new tab instead.
function hideTabMenu(restore) {
    const tabMenu = $('tabMenu');
    const was = !tabMenu.classList.contains('hidden');
    tabMenu.classList.add('hidden');
    const back = qoReturn;
    qoReturn = null;
    if (was && restore && back && back.isConnected !== false) { try { back.focus(); } catch (e) {} }
}
function isTabMenuOpen() { return !$('tabMenu').classList.contains('hidden'); }
function onQuickOpenKey(e) {
    const rows = quickRows();
    switch (e.key) {
        case 'ArrowDown': e.preventDefault(); return setQuickOpenIndex(qoIndex + 1);
        case 'ArrowUp': e.preventDefault(); return setQuickOpenIndex(qoIndex - 1);
        case 'PageDown': e.preventDefault(); return setQuickOpenIndex(qoIndex + 8, false);
        case 'PageUp': e.preventDefault(); return setQuickOpenIndex(qoIndex - 8, false);
        // Tab cycles too, so the keyboard never falls out of the open menu.
        case 'Tab': e.preventDefault(); return setQuickOpenIndex(qoIndex + (e.shiftKey ? -1 : 1));
        case 'Enter':
            e.preventDefault();
            if (rows[qoIndex]) rows[qoIndex].click();
            else if (!S.store.sessions.length) { hideTabMenu(); editor.openEditor(null); }
            return;
        case 'Escape': e.preventDefault(); e.stopPropagation(); return hideTabMenu(true);
    }
}

function menus() {
    const vaultupgrade = require('./vaultupgrade');
    const upgradeItem = vaultupgrade.needsUpgrade()
        ? [{ label: 'Strengthen Vault Encryption…', act: () => vaultupgrade.upgradeInteractive() }]
        : [];
    return {
        file: [
            { label: 'New Session…', act: () => editor.openEditor(null) },
            { label: 'New Folder…', act: () => sidebar.createFolder(null) },
            { label: 'Add Multiple Servers…', act: () => bulk.openBulk() },
            { sep: true },
            { label: 'Import Configuration…', act: importConfig },
            { label: 'Import from SSH config…', act: importSshConfig },
            { label: 'Export (Encrypted .sshm)…', act: exportEncrypted },
            { label: 'Export (Plain text .json)…', act: exportPlain },
            { sep: true },
            { label: 'Configuration…', act: () => configpage.openConfig() },
            { label: 'Change Master Passphrase…', act: changePassphrase },
            ...upgradeItem,
            // Ctrl+Shift+L does the same (app.js).
            { label: 'Lock Now', act: () => require('./autolock').lockNow() },
            { sep: true },
            { label: 'Exit', act: () => window.close() }
        ],
        edit: [
            { label: 'Customization (Theme Builder)…', act: () => require('./theme').openThemeBuilder() },
            { sep: true },
            { label: 'Expand All Folders', act: () => { S.store.folders.forEach(f => f.collapsed = false); S.persist(); sidebar.renderSidebar(); } },
            { label: 'Collapse All Folders', act: () => { S.store.folders.forEach(f => f.collapsed = true); S.persist(); sidebar.renderSidebar(); } },
            { sep: true },
            { label: 'Open Grid Dashboard', act: () => tabsMod().openGridTab() }
        ],
        tools: [
            { label: 'Port Scanner…', act: () => require('./tools').openPortScanner() },
            { sep: true },
            { label: 'Keyboard Shortcuts', act: () => require('./shortcuts').open() },
            { label: 'About SSHell', act: showAbout }
        ]
    };
}
// focusFirst: the menu was opened from the keyboard, so its first item takes
// the focus and the arrow keys work at once.
function openMenuDropdown(name, btn, focusFirst) {
    openMenu = name;
    const menuDropdown = $('menuDropdown');
    document.querySelectorAll('.menu-btn').forEach(b => { b.classList.toggle('open', b.dataset.menu === name); b.setAttribute('aria-expanded', b.dataset.menu === name ? 'true' : 'false'); });
    menuDropdown.innerHTML = '';
    menuDropdown.setAttribute('role', 'menu');
    menus()[name].forEach(item => {
        if (item.sep) { const d = document.createElement('div'); d.className = 'my-1 border-t border-edge'; d.setAttribute('role', 'separator'); menuDropdown.appendChild(d); return; }
        const el = document.createElement('button');
        el.className = 'w-full text-left px-3 py-1.5 text-[13px] text-txt/90 hover:bg-accent hover:text-on-accent focus:bg-accent focus:text-on-accent transition-colors';
        el.textContent = item.label;
        el.tabIndex = -1;
        el.setAttribute('role', 'menuitem');
        el.addEventListener('click', () => { closeMenu(); item.act(); });
        menuDropdown.appendChild(el);
    });
    const r = btn.getBoundingClientRect();
    menuDropdown.style.left = r.left + 'px'; menuDropdown.style.top = r.bottom + 'px'; menuDropdown.style.right = 'auto';
    menuDropdown.classList.remove('hidden');
    if (focusFirst) { const first = menuDropdown.querySelector('button'); if (first) first.focus(); }
}
// Focus inside the dropdown goes back to its menu button, so Escape or Tab
// out of a menu leaves the keyboard somewhere sensible.
function closeMenu() {
    const dd = $('menuDropdown');
    const a = document.activeElement;
    const hadFocus = !!(a && dd.contains(a));
    const btn = openMenu ? document.querySelector('.menu-btn[data-menu="' + openMenu + '"]') : null;
    openMenu = null;
    dd.classList.add('hidden');
    document.querySelectorAll('.menu-btn').forEach(b => { b.classList.remove('open'); b.setAttribute('aria-expanded', 'false'); });
    if (hadFocus && btn) { try { btn.focus(); } catch (e) {} }
}
function onMenuKey(e) {
    const dd = $('menuDropdown');
    const items = Array.from(dd.querySelectorAll('button'));
    if (!items.length) return;
    const at = items.indexOf(document.activeElement);
    const names = Array.from(document.querySelectorAll('.menu-btn')).map(b => b.dataset.menu);
    const focus = i => { e.preventDefault(); items[(i + items.length) % items.length].focus(); };
    if (e.key === 'ArrowDown') return focus(at < 0 ? 0 : at + 1);
    if (e.key === 'ArrowUp') return focus(at < 0 ? items.length - 1 : at - 1);
    if (e.key === 'Home') return focus(0);
    if (e.key === 'End') return focus(items.length - 1);
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        e.preventDefault();
        const i = names.indexOf(openMenu);
        const next = names[(i + (e.key === 'ArrowRight' ? 1 : -1) + names.length) % names.length];
        const btn = document.querySelector('.menu-btn[data-menu="' + next + '"]');
        if (btn) openMenuDropdown(next, btn, true);
        return;
    }
    if (e.key === 'Tab') closeMenu();
}
function isMenuOpen() { return !!openMenu; }

// askInput showed a Cancel button next to Close, for a dialog with nothing to cancel.
function showAbout() {
    dialog.notify('A modern SSH session manager with tabs, an SFTP client, live monitoring, and full theming. Sessions are encrypted at rest with AES-256-GCM.', { title: 'SSHell', okLabel: 'Close' });
}

// The browser download path reported success whether or not anything was
// saved, and wrote the plaintext export with default permissions. Asks where,
// writes the file 0600 with no .bak beside it, and resolves the path only once
// it is on disk — or null, having said why.
async function saveExport(defaultName, filter, text) {
    const { ipcRenderer } = require('electron');
    const res = await ipcRenderer.invoke('save-dialog', {
        title: 'Export sessions',
        defaultPath: require('path').join(require('os').homedir(), 'Downloads', defaultName),
        filters: [filter]
    });
    if (!res || res.canceled || !res.filePath) return null;
    try {
        require('./safefile').writeAtomic(res.filePath, typeof text === 'function' ? text() : text, { mode: 0o600, backup: false });
    } catch (e) {
        await dialog.notify('The export could not be written:\n\n' + require('./errors').describe(e), { kind: 'error', title: 'Export failed' });
        return null;
    }
    return res.filePath;
}

async function exportEncrypted() {
    if (!await reauth.confirm({ message: 'Re-enter your master passphrase to export every saved session.', okLabel: 'Continue' })) return;
    const r = await modal.askInput({
        title: 'Export (Encrypted)', message: 'Choose a passphrase for the exported file. You will need it to import elsewhere.', okLabel: 'Export',
        fields: [{ key: 'p1', label: 'Passphrase', type: 'password' }, { key: 'p2', label: 'Confirm passphrase', type: 'password' }]
    });
    if (!r) return;
    const weakExport = crypto.passphraseProblem(r.p1);
    if (weakExport) return dialog.notify(weakExport, { kind: 'warn' });
    if (r.p1 !== r.p2) return dialog.notify('Passphrases do not match.', { kind: 'warn' });
    // Encrypted only once a destination is chosen: deriving the key takes a moment.
    const where = await saveExport('ssh-sessions.sshm', { name: 'SSHell export', extensions: ['sshm'] },
        () => JSON.stringify(crypto.encryptData(S.store, r.p1), null, 2));
    if (where) dialog.notify('Exported to:\n' + where, { kind: 'success', title: 'Exported' });
}
async function exportPlain() {
    const ok = await dialog.confirm('Export as PLAIN TEXT?\nThis file will contain your passwords/keys in the clear. Store it carefully.', { danger: true, okLabel: 'Export anyway' });
    if (!ok) return;
    if (!await reauth.confirm({ message: 'Re-enter your master passphrase to write every password and key to an unencrypted file.', okLabel: 'Export' })) return;
    const where = await saveExport('ssh-sessions.json', { name: 'JSON', extensions: ['json'] }, () => JSON.stringify(S.store, null, 2));
    if (where) dialog.notify('Exported to:\n' + where + '\n\nIt holds every password and key in the clear.', { kind: 'success', title: 'Exported' });
}
function importConfig() { $('importFilePicker').click(); }
// OpenSSH's ~/.ssh/config, Host aliases and ProxyJump included (src/sshconfig.js).
function importSshConfig() { require('./sshconfig').openImport(); }
function mergeImported(imported) {
    const { genId } = require('./util');
    const map = {};
    imported.folders.forEach(f => { map[f.id] = genId('fld'); });
    // Spread the source folder rather than rebuilding it field by field, which
    // silently dropped icon and iconColor on every import.
    imported.folders.forEach(f => S.store.folders.push(Object.assign({}, f, {
        id: map[f.id],
        parentId: f.parentId ? (map[f.parentId] || null) : null,
        collapsed: !!f.collapsed
    })));
    // An imported record is copied as written, whatever its protocol, so the
    // fields every view shows are made the right type here too (normalizeStore
    // does the same; this is the boundary the file actually crosses).
    // Imported sessions get new ids, so a jump host one of them connects
    // through is pointed at its new id too; one outside the file stays as it
    // was (connecting then says the jump host is missing).
    const ids = {};
    imported.sessions.forEach(s => { ids[s.id] = genId('ses'); });
    imported.sessions.forEach(s => {
        const rec = Object.assign({}, s, S.sharedFields(s), {
            id: ids[s.id],
            folderId: s.folderId ? (map[s.folderId] || null) : null
        });
        if (s.jump && typeof s.jump === 'object' && Object.prototype.hasOwnProperty.call(ids, s.jump.sessionId)) {
            rec.jump = Object.assign({}, s.jump, { sessionId: ids[s.jump.sessionId] });
        }
        S.store.sessions.push(rec);
    });
}
async function onImportFile() {
    const fs = require('fs');
    const picker = $('importFilePicker');
    const file = picker.files && picker.files[0];
    picker.value = '';
    if (!file) return;
    let text;
    try { text = fs.readFileSync(require('./util').filePath(file), 'utf8'); } catch (e) { return dialog.notify('Could not read file: ' + e.message, { kind: 'error' }); }
    let parsed;
    try { parsed = JSON.parse(text); } catch (e) { return dialog.notify('That file is not a valid SSHell export.', { kind: 'error' }); }

    let imported;
    if (crypto.isEnvelope(parsed)) {
        while (true) {
            const r = await modal.askInput({ title: 'Import — Unlock', message: 'This export is encrypted. Enter its passphrase.', okLabel: 'Unlock', fields: [{ key: 'p', label: 'Passphrase', type: 'password' }] });
            if (!r) return;
            try { imported = S.normalizeStore(crypto.decryptData(parsed, r.p)); break; }
            catch (e) {
                // A newer format or a damaged header is not a wrong passphrase;
                // asking again would never help.
                if (e && (e.vaultCode === 'UNSUPPORTED' || e.vaultCode === 'MALFORMED')) {
                    return dialog.notify(e.vaultCode === 'UNSUPPORTED' ? e.message : 'That export is damaged: ' + e.message, { kind: 'error', title: 'Cannot import' });
                }
                await dialog.notify('Incorrect passphrase.', { kind: 'error' });
            }
        }
    } else imported = S.normalizeStore(parsed);

    const total = imported.sessions.length;
    if (!total && !imported.folders.length) return dialog.notify('Nothing to import.', { kind: 'warn' });
    const ok = await dialog.confirm(`Import ${total} session(s) and ${imported.folders.length} folder(s)?\nThey will be added to your current list.`, { okLabel: 'Import' });
    if (!ok) return;
    mergeImported(imported);
    S.persist(); sidebar.renderSidebar(); renderTabMenu();
    dialog.notify(`Imported ${total} session(s).`, { kind: 'success', title: 'Imported' });
}
async function changePassphrase() {
    const r = await modal.askInput({
        title: 'Change Master Passphrase', okLabel: 'Change',
        fields: [
            { key: 'cur', label: 'Current passphrase', type: 'password' },
            { key: 'n1', label: 'New passphrase', type: 'password' },
            { key: 'n2', label: 'Confirm new passphrase', type: 'password' }
        ]
    });
    if (!r) return;
    if (!crypto.verifyKey(r.cur, S.vaultKey)) return dialog.notify('Current passphrase is incorrect.', { kind: 'error' });
    const weak = crypto.passphraseProblem(r.n1);
    if (weak) return dialog.notify(weak, { kind: 'warn' });
    if (r.n1 !== r.n2) return dialog.notify('New passphrases do not match.', { kind: 'warn' });
    // A new passphrase gets a new salt, so the old file cannot be re-derived
    // from the new key. Keep the previous key until the rewrite lands — a failed
    // write would otherwise leave the app holding a key that no longer opens
    // what is on disk.
    const previous = S.vaultKey;
    S.vaultKey = crypto.newVaultKey(r.n1);
    if (!S.persist()) {
        crypto.zeroKey(S.vaultKey);
        S.vaultKey = previous;
        return;
    }
    crypto.zeroKey(previous);
    // writeAtomic refreshes the .bak from the file as it was, so the single
    // rewrite above left a complete copy of the vault still readable with the
    // passphrase the user just moved away from.
    try { require('fs').unlinkSync(S.sessionsPath() + '.bak'); } catch (e) {}
    dialog.notify('Master passphrase changed.', { kind: 'success', title: 'Done' });
}

function init() {
    document.querySelectorAll('.menu-btn').forEach(btn => {
        btn.setAttribute('aria-haspopup', 'menu');
        btn.setAttribute('aria-expanded', 'false');
        // detail is 0 for a click made with Enter or Space.
        btn.addEventListener('click', e => { e.stopPropagation(); if (openMenu === btn.dataset.menu) closeMenu(); else openMenuDropdown(btn.dataset.menu, btn, e.detail === 0); });
        btn.addEventListener('mouseenter', () => { if (openMenu && openMenu !== btn.dataset.menu) openMenuDropdown(btn.dataset.menu, btn); });
        btn.addEventListener('keydown', e => { if (e.key === 'ArrowDown') { e.preventDefault(); openMenuDropdown(btn.dataset.menu, btn, true); } });
    });
    $('menuDropdown').addEventListener('keydown', onMenuKey);
    $('btnNewTab').addEventListener('click', e => { e.stopPropagation(); if ($('tabMenu').classList.contains('hidden')) showTabMenu(); else hideTabMenu(true); });
    const qo = $('tabMenuSearch');
    if (qo) {
        qo.addEventListener('input', () => { qoIndex = 0; renderTabMenu(); });
        qo.addEventListener('keydown', onQuickOpenKey);
    }
    $('tabMenuNew').addEventListener('click', () => { hideTabMenu(); editor.openEditor(null); });
    $('importFilePicker').addEventListener('change', onImportFile);

    document.addEventListener('click', e => {
        if (!$('tabMenu').classList.contains('hidden') && !$('tabMenu').contains(e.target) && !e.target.closest('#btnNewTab')) hideTabMenu();
        if (openMenu && !e.target.closest('#menuDropdown') && !e.target.closest('.menu-btn')) closeMenu();
    });
}

module.exports = { renderTabMenu, showTabMenu, hideTabMenu, isTabMenuOpen, quickOpenMatches, closeMenu, isMenuOpen, init };
