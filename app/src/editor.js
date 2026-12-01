
const { $, genId, filePath } = require('./util');
const S = require('./store');
const sidebar = require('./sidebar');
const icons = require('./icons');

function tabsMod() { return require('./tabs'); }
function menuMod() { return require('./menu'); }

let editingId = null;
let modalAuth = 'password';
// The protocol control: 'ssh' or 'ftp'. FTP's encryption decides between the
// stored protocols 'ftps' (explicit or implicit TLS) and 'ftp' (none).
let modalProto = 'ssh';
let modalEnc = 'explicit';
// The port follows the protocol and encryption until the user types one.
let portTouched = false;
let onSaved = null;
let newExtras = null;
let editIcon = null, editIconColor = 'txt';
let revealAuthorised = false;
let revealPending = false;

// jump (src/jump.js) is SSH's too: an SSH session made FTP drops it, since the
// FTP tab would otherwise quietly connect directly.
const SSH_ONLY = ['authType', 'keyPath', 'agentPath', 'passphrase', 'jump'];
const FTP_ONLY = ['ftpEncryption', 'ftpPasvControlHost', 'ftpEncoding'];
const OWN_FIELDS = { ssh: SSH_ONLY, ftp: FTP_ONLY, ftps: FTP_ONLY };

const SECRET_FIELDS = [['fPassword', 'fPasswordEye'], ['fPassphrase', 'fPassphraseEye']];

function setRevealed(inputId, btnId, on) {
    const input = $(inputId), btn = $(btnId);
    if (!input || !btn) return;
    input.type = on ? 'text' : 'password';
    const show = btn.querySelector('[data-eye="show"]');
    const hide = btn.querySelector('[data-eye="hide"]');
    if (show) show.classList.toggle('hidden', on);
    if (hide) hide.classList.toggle('hidden', !on);
    btn.title = on ? 'Hide' : 'Show (asks for your master passphrase)';
}

function maskSecrets() { SECRET_FIELDS.forEach(([i, b]) => setRevealed(i, b, false)); }

// Hiding never needs permission. Showing does, but only for a secret that was
// loaded from the vault -- what the user just typed into a new session is
// already on screen in their own head.
async function toggleReveal(inputId, btnId) {
    const input = $(inputId);
    if (!input) return;
    if (input.type === 'text') return setRevealed(inputId, btnId, false);
    if (revealPending) return;
    if (editingId && !revealAuthorised) {
        let ok = false;
        const askedFor = editingId;
        revealPending = true;
        try {
            ok = await require('./reauth').confirm({
                message: 'Re-enter your master passphrase to view this stored secret.',
                okLabel: 'Reveal'
            });
        } finally {
            revealPending = false;
        }
        // The prompt can outlive the session it was opened for: closing the
        // editor, or switching to a different session, must not let a late
        // confirmation unmask something the user never asked about.
        if (!ok || editingId !== askedFor || $('sessionModal').classList.contains('hidden')) return;
        revealAuthorised = true;
    }
    setRevealed(inputId, btnId, true);
}

function renderIconPreview() {
    $('fIconPreview').innerHTML = editIcon
        ? icons.iconSvg(editIcon, editIconColor, 'w-6 h-6')
        : icons.iconSvg('server', editIconColor, 'w-6 h-6');
}

function setModalAuth(type) {
    modalAuth = type;
    document.querySelectorAll('.auth-tab').forEach(btn => {
        const on = btn.dataset.auth === type;
        btn.classList.toggle('bg-accent', on);
        btn.classList.toggle('text-on-accent', on);
        btn.classList.toggle('text-muted', !on);
    });
    $('authPassword').classList.toggle('hidden', type !== 'password');
    $('authKey').classList.toggle('hidden', type !== 'key');
    $('authAgent').classList.toggle('hidden', type !== 'agent');
    if (type === 'agent') {
        const found = require('./terminal').agentTarget($('fAgentPath').value);
        $('fAgentHint').textContent = found
            ? 'Using ' + found
            : 'No agent found. Start one, or enter its socket above.';
    }
}

function defaultPort(proto, enc) {
    if (proto !== 'ftp') return 22;
    return enc === 'implicit' ? 990 : 21;
}

function followPort() {
    const p = defaultPort(modalProto, modalEnc);
    $('fPort').placeholder = String(p);
    if (!portTouched) $('fPort').value = p;
}

function paintSegments(selector, attr, value) {
    document.querySelectorAll(selector).forEach(btn => {
        const on = btn.dataset[attr] === value;
        btn.classList.toggle('bg-accent', on);
        btn.classList.toggle('text-on-accent', on);
        btn.classList.toggle('text-muted', !on);
        btn.setAttribute('aria-checked', on ? 'true' : 'false');
        // A radio group is one Tab stop; the arrow keys move within it.
        btn.setAttribute('tabindex', on ? '0' : '-1');
    });
}

function segmentKeys(selector, attr, choose) {
    const btns = Array.from(document.querySelectorAll(selector));
    btns.forEach((b, i) => b.addEventListener('keydown', e => {
        const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
        if (!step) return;
        e.preventDefault();
        const next = btns[(i + step + btns.length) % btns.length];
        choose(next.dataset[attr]);
        next.focus();
    }));
}

function setEncryption(enc) {
    modalEnc = enc === 'implicit' || enc === 'none' ? enc : 'explicit';
    paintSegments('.enc-tab', 'enc', modalEnc);
    // D7: plain FTP may keep its password, but says plainly what that means.
    const hint = $('fEncHint');
    const plain = modalEnc === 'none';
    hint.textContent = plain
        ? 'Unencrypted: the password and your files cross the network in the clear.'
        // Short enough for one line in the widest default UI fonts (Linux's
        // DejaVu Sans wrapped the longer wording and grew the form).
        : 'An untrusted certificate is shown to you before the password is sent.';
    hint.classList.toggle('text-warn', plain);
    hint.classList.toggle('text-faint', !plain);
    followPort();
}

// A protocol swaps rows, never adds them (ROADMAP §8): FTP's Encryption row
// takes Authentication's place, and its options take the key or agent rows'.
function setProtocol(proto) {
    modalProto = proto === 'ftp' ? 'ftp' : 'ssh';
    paintSegments('.proto-tab', 'proto', modalProto);
    const ftp = modalProto === 'ftp';
    $('rowAuth').classList.toggle('hidden', ftp);
    $('rowJump').classList.toggle('hidden', ftp);
    $('rowEncryption').classList.toggle('hidden', !ftp);
    $('ftpOptions').classList.toggle('hidden', !ftp);
    $('fUser').placeholder = ftp ? 'anonymous' : 'root';
    if (ftp) {
        $('authPassword').classList.remove('hidden');
        $('authKey').classList.add('hidden');
        $('authAgent').classList.add('hidden');
        setEncryption(modalEnc);
    } else {
        setModalAuth(modalAuth);
        followPort();
    }
}

// "Connect through": every other saved SSH session, except one whose own jump
// hosts already lead back to this one, which would make a loop. A stored jump
// the list cannot offer (its session was deleted, say) stays selected as it
// is, so saving without touching it changes nothing.
const KEEP_JUMP = '\u0000keep';
function populateJumpSelect(s) {
    const J = require('./jump');
    const sel = $('fJump');
    const selfId = s ? s.id : null;
    const name = c => String(c.label || c.host || '?');
    const add = (value, text) => {
        const o = document.createElement('option');
        o.value = value;
        o.textContent = text;
        sel.appendChild(o);
    };
    sel.innerHTML = '';
    add('', 'None (direct)');
    const choices = S.store.sessions
        .filter(c => c.id !== selfId && S.isOpenable(c) && S.protocolOf(c) === 'ssh' && !J.leadsTo(c, selfId))
        .sort((a, b) => name(a).localeCompare(name(b), undefined, { sensitivity: 'base' }));
    choices.forEach(c => add(c.id, name(c) + (c.host && String(c.host) !== name(c) ? ' (' + c.host + ')' : '')));
    let value = '';
    if (s && J.configured(s)) {
        const current = J.sessionIdOf(s);
        if (current && choices.some(c => c.id === current)) value = current;
        else {
            const there = current ? S.getSession(current) : null;
            add(KEEP_JUMP, there ? name(there) + ' (cannot be used)' : 'A session that no longer exists');
            value = KEEP_JUMP;
        }
    }
    sel.value = value;
}

// What saveEditor writes as the jump, or null for none. Unchanged, a stored
// jump goes back exactly as it was.
function chosenJump(before) {
    const pick = $('fJump').value;
    if (!pick) return null;
    if (before && (pick === KEEP_JUMP || require('./jump').sessionIdOf(before) === pick)) return before.jump;
    return pick === KEEP_JUMP ? null : { sessionId: pick };
}

// The form a stored protocol is edited in: FTP and FTPS share one (D1).
function formOf(s) {
    const p = S.protocolOf(s);
    return p === 'ftp' || p === 'ftps' ? 'ftp' : 'ssh';
}

// prefill ({ host, port, label, os, protocol }) seeds a new session, as the
// port scanner's "Save as session" does; savedCb receives the saved id.
function openEditor(id, presetFolderId, savedCb, prefill) {
    // A protocol this build has no form for would be saved back as SSH.
    const existing = id ? S.getSession(id) : null;
    if (existing && !S.isOpenable(existing)) {
        require('./dialog').notify(S.unsupportedMessage(existing), { title: S.unsupportedTitle(existing) });
        return;
    }
    editingId = id || null;
    onSaved = savedCb || null;
    $('modalError').classList.add('hidden');
    revealAuthorised = false;
    maskSecrets();
    const s = existing;
    const pre = !s && prefill ? prefill : null;
    newExtras = pre ? { os: pre.os || null } : null;
    $('modalTitle').textContent = s ? 'Edit Session' : 'New Session';
    $('modalDelete').classList.toggle('hidden', !s);

    // A prefill names the protocol the scanner found; plain 'ftp' still
    // opens on Explicit TLS (D1's default), since a 220 greeting says nothing
    // about AUTH TLS, and 'ftps' was TLS from the first byte, so implicit.
    const form = s ? formOf(s) : pre && pre.protocol ? formOf(pre) : 'ssh';
    const ftp = form === 'ftp';
    $('fLabel').value = s ? (s.label || '') : pre ? pre.label || '' : '';
    $('fHost').value = s ? (s.host || '') : pre ? pre.host || '' : '';
    $('fUser').value = s ? (s.username || '') : '';
    $('fPassword').value = s ? (s.password || '') : '';
    // An FTP record has no key fields; an input given undefined shows the word.
    $('fKeyPath').value = s ? (s.keyPath || '') : '';
    $('fAgentPath').value = s ? (s.agentPath || '') : '';
    $('fPassphrase').value = s ? (s.passphrase || '') : '';
    sidebar.populateFolderSelect($('fFolder'), s ? s.folderId : (presetFolderId || ''));
    populateJumpSelect(s);
    // An FTP record has no auth type; switching it to SSH starts on Password.
    setModalAuth(s && form === 'ssh' ? s.authType : 'password');
    modalEnc = !ftp ? 'explicit' : !s ? (pre.protocol === 'ftps' ? 'implicit' : 'explicit')
        : S.isPlainFtp(s) ? 'none' : s.ftpEncryption === 'implicit' ? 'implicit' : 'explicit';
    $('fPasvHost').checked = !(ftp && s && s.ftpPasvControlHost === false);
    $('fLatin1').checked = !!(ftp && s && s.ftpEncoding === 'latin1');
    // A stored port that is not the default for its protocol was chosen by
    // someone, so switching protocol must leave it alone.
    const stored = s && Number(s.port) ? Number(s.port) : pre && Number(pre.port) ? Number(pre.port) : null;
    portTouched = stored !== null && stored !== defaultPort(form, modalEnc);
    $('fPort').value = stored !== null ? stored : defaultPort(form, modalEnc);
    setProtocol(form);
    editIcon = s ? s.icon : null;
    editIconColor = (s && s.iconColor) || 'txt';
    renderIconPreview();

    $('sessionModal').classList.remove('hidden');
    // A prefilled session has everything but the username.
    setTimeout(() => $(pre ? 'fUser' : 'fLabel').focus(), 30);
}

function closeEditor() {
    maskSecrets();
    revealAuthorised = false;
    $('sessionModal').classList.add('hidden');
    // The stored secrets were loaded into these fields; a hidden form is still
    // in the DOM, so they are wiped the way the input and lock dialogs do.
    $('fPassword').value = '';
    $('fPassphrase').value = '';
    editingId = null;
    onSaved = null;
    newExtras = null;
}
function showModalError(msg) { const e = $('modalError'); e.textContent = msg; e.classList.remove('hidden'); }

function saveEditor() {
    const ftp = modalProto === 'ftp', ssh = modalProto === 'ssh';
    const host = $('fHost').value.trim();
    const username = $('fUser').value.trim();
    if (!host) return showModalError('Host is required.');
    // FTP without a username logs in as anonymous.
    if (!username && ssh) return showModalError('Username is required.');
    if (ssh && modalAuth === 'key' && !$('fKeyPath').value.trim()) return showModalError('A private key file is required for key auth.');
    if (ssh && modalAuth === 'agent' && !require('./terminal').agentTarget($('fAgentPath').value)) {
        return showModalError('No SSH agent was found. Start one, or enter its socket or pipe above.');
    }

    // An out-of-range port used to be saved and only fail later as an opaque
    // connection error. Digits only: parseInt read "1e5" as port 1.
    const portRaw = $('fPort').value.trim();
    const port = portRaw === '' ? defaultPort(modalProto, modalEnc) : /^\d+$/.test(portRaw) ? Number(portRaw) : NaN;
    if (!Number.isInteger(port) || port < 1 || port > 65535) return showModalError('Port must be a whole number between 1 and 65535.');

    const record = ftp ? ftpRecord(host, port, username) : {
        id: editingId || genId('ses'),
        folderId: $('fFolder').value || null,
        label: $('fLabel').value.trim() || host,
        host, port, username,
        authType: modalAuth,
        password: $('fPassword').value,
        keyPath: $('fKeyPath').value.trim(),
        agentPath: $('fAgentPath').value.trim(),
        passphrase: $('fPassphrase').value,
        icon: editIcon,
        iconColor: editIconColor,
        os: editingId ? (S.getSession(editingId) || {}).os || null : (newExtras && newExtras.os) || null
    };
    // An SSH session keeps exactly the fields it always had; only one that was
    // another protocol before is told it is SSH now.
    const before = editingId ? S.getSession(editingId) : null;
    if (ssh && before && Object.prototype.hasOwnProperty.call(before, 'protocol')) record.protocol = 'ssh';
    // Written only when one is chosen, so a session without a jump host saves
    // exactly the fields it always had; older builds read this vault too.
    const jump = ssh ? chosenJump(before) : null;
    if (jump) record.jump = jump;
    if (editingId) {
        const i = S.store.sessions.findIndex(s => s.id === editingId);
        // Layer the form over the stored record rather than replacing it: a
        // field this build does not show — written by a newer version — has to
        // survive being edited here.
        // Except the old and new protocols' own fields the new record does not
        // carry: an SSH session made FTP kept its key passphrase. Only those two
        // protocols' fields go, so one a newer build added to an SSH record
        // survives an SSH edit.
        if (i !== -1) {
            const merged = Object.assign({}, S.store.sessions[i], record);
            const owned = (OWN_FIELDS[S.protocolOf(before)] || []).concat(OWN_FIELDS[S.protocolOf(record)] || []);
            owned.forEach(k => { if (!(k in record)) delete merged[k]; });
            S.store.sessions[i] = merged;
        }
        updateTabTitles(editingId, record.label);
    } else {
        S.store.sessions.push(record);
    }
    S.persist(); sidebar.renderSidebar(); menuMod().renderTabMenu();
    const cb = onSaved; onSaved = null;
    closeEditor();
    if (cb) cb(record.id);
}

// The fields an FTP session is saved with. None of SSH's: an FTP record never
// gains an auth type, a key path or an agent.
function ftpRecord(host, port, username) {
    const rec = {
        id: editingId || genId('ses'),
        folderId: $('fFolder').value || null,
        label: $('fLabel').value.trim() || host,
        protocol: modalEnc === 'none' ? 'ftp' : 'ftps',
        host, port, username,
        password: $('fPassword').value,
        ftpPasvControlHost: !!$('fPasvHost').checked,
        ftpEncoding: $('fLatin1').checked ? 'latin1' : 'utf8',
        icon: editIcon,
        iconColor: editIconColor,
        os: editingId ? (S.getSession(editingId) || {}).os || null : (newExtras && newExtras.os) || null
    };
    if (modalEnc !== 'none') rec.ftpEncryption = modalEnc;
    return rec;
}

function updateTabTitles(configId, label) {
    const RT = require('./runtime');
    RT.tabs.filter(t => t.configId === configId).forEach(t => t.title = label);
    tabsMod().renderTabBar();
}

// Enter saves from a field, but a focused button keeps its own meaning: Enter
// on Cancel used to save the form anyway. Mid-composition (an IME) Enter
// confirms the composition, not the dialog.
function isSubmitEnter(e) {
    if (e.key !== 'Enter' || e.isComposing) return false;
    const t = e.target;
    return !(t && (t.tagName === 'BUTTON' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT'));
}

function init() {
    const keyFilePicker = $('keyFilePicker');
    const sessionModal = $('sessionModal');
    $('modalClose').addEventListener('click', closeEditor);
    $('modalCancel').addEventListener('click', closeEditor);
    $('modalSave').addEventListener('click', saveEditor);
    $('modalDelete').addEventListener('click', () => { if (editingId) { const id = editingId; closeEditor(); sidebar.deleteSession(id); } });
    document.querySelectorAll('.auth-tab').forEach(b => b.addEventListener('click', () => setModalAuth(b.dataset.auth)));
    document.querySelectorAll('.proto-tab').forEach(b => b.addEventListener('click', () => setProtocol(b.dataset.proto)));
    document.querySelectorAll('.enc-tab').forEach(b => b.addEventListener('click', () => setEncryption(b.dataset.enc)));
    segmentKeys('.proto-tab', 'proto', setProtocol);
    segmentKeys('.enc-tab', 'enc', setEncryption);
    $('fPort').addEventListener('input', () => { portTouched = $('fPort').value.trim() !== ''; });
    SECRET_FIELDS.forEach(([inputId, btnId]) => {
        const btn = $(btnId);
        if (btn) btn.addEventListener('click', e => { e.preventDefault(); toggleReveal(inputId, btnId); });
    });
    $('fIconBtn').addEventListener('click', async () => {
        const r = await require('./iconpicker').open({ icon: editIcon, color: editIconColor });
        if (r) { editIcon = r.icon; editIconColor = r.color || 'txt'; renderIconPreview(); }
    });
    sessionModal.addEventListener('mousedown', e => { if (e.target === sessionModal) closeEditor(); });
    sessionModal.addEventListener('keydown', e => {
        if (isSubmitEnter(e) && !sessionModal.classList.contains('hidden')) saveEditor();
        if (e.key === 'Escape') closeEditor();
    });

    $('btnBrowseKey').addEventListener('click', () => keyFilePicker.click());
    keyFilePicker.addEventListener('change', () => { if (keyFilePicker.files && keyFilePicker.files[0]) $('fKeyPath').value = filePath(keyFilePicker.files[0]); keyFilePicker.value = ''; });
}

module.exports = { openEditor, closeEditor, updateTabTitles, init, saveEditor, setProtocol, setEncryption, defaultPort };
