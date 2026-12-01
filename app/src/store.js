
const crypto = require('./crypto');
const paths = require('./paths');
const safefile = require('./safefile');
const { genId } = require('./util');

const S = {
    store: { folders: [], sessions: [] },
    // The derived key, never the passphrase that produced it.
    vaultKey: null
};

// Everything that must not outlive a lock goes here. The empty lists are
// frozen: a change that lands while the vault is locked (an import whose file
// picker was still open when the idle timer fired) throws, instead of going
// into a store the next unlock replaces from disk and silently losing it.
S.lockVault = function () {
    crypto.zeroKey(S.vaultKey);
    S.vaultKey = null;
    S.store = { folders: Object.freeze([]), sessions: Object.freeze([]) };
};

S.isUnlocked = () => !!(S.vaultKey && S.vaultKey.key);

// True from a lock after start-up (Lock Now, the idle timer, the computer
// locking) until the unlock that ends it; src/lock.js relock sets it. Open
// tabs stay connected meanwhile, but the store is empty, so S.getSession finds
// nothing: anything that would reconnect a session or read its settings waits
// with whenUnlocked instead of reporting the session gone.
S.locked = false;
let unlockWaiters = [];

// Runs fn now when the vault is not locked, otherwise right after the unlock.
S.whenUnlocked = function (fn) {
    if (!S.locked) { fn(); return; }
    unlockWaiters.push(fn);
};

S.setLocked = function (on) {
    S.locked = !!on;
    if (S.locked) return;
    const waiting = unlockWaiters;
    unlockWaiters = [];
    waiting.forEach(fn => {
        try { fn(); } catch (e) { console.error('an unlock waiter failed', e); }
    });
};

// A newer SSHell can save sessions of a kind this build has never heard of
// into the same vault. Such a record is kept exactly as it was written. This
// build may move, rename, duplicate or delete it, but it must never "repair" a
// field it does not understand: resetting its auth type or port, or letting
// the editor rebuild it, would turn it into a broken SSH session the next time
// the vault is saved.
S.OPENABLE = ['ssh', 'ftp', 'ftps'];
// Protocols an earlier build could open and this one no longer does. Their
// records are kept the same way, but the message says so instead of asking
// for an update that would not help. RDP was removed in 1.2: the bundled
// remote-desktop client weighed more than the rest of the app together.
S.RETIRED = { rdp: 'SSHell no longer opens remote desktops (RDP support was removed in version 1.2).' };
S.protocolOf = s => {
    const p = s && typeof s.protocol === 'string' ? s.protocol.trim().toLowerCase() : '';
    return p || 'ssh';
};
S.isOpenable = s => S.OPENABLE.includes(S.protocolOf(s));
S.isRetired = s => Object.prototype.hasOwnProperty.call(S.RETIRED, S.protocolOf(s));
// D1: FTP and FTPS are one choice in the editor; only 'ftp' is unencrypted.
S.isFtp = s => S.protocolOf(s) === 'ftp' || S.protocolOf(s) === 'ftps';
S.isPlainFtp = s => S.protocolOf(s) === 'ftp';
// The protocol name comes from the vault, so it is bounded before it reaches
// a dialog or the sidebar.
S.protocolLabel = s => S.protocolOf(s).slice(0, 16).toUpperCase();
S.unsupportedTitle = s => S.isRetired(s) ? S.protocolLabel(s) + ' is not supported' : 'Needs a newer SSHell';
S.unsupportedMessage = s => {
    const name = (s && (s.label || s.host)) || 'This session';
    if (S.isRetired(s)) {
        return '"' + name + '" is an ' + S.protocolLabel(s) + ' session. ' + S.RETIRED[S.protocolOf(s)] + '\n\n' +
            'It is kept exactly as it is, and you can still rename, move, duplicate or delete it.';
    }
    return '"' + name + '" uses ' + S.protocolLabel(s) + ', which needs a newer version of SSHell.\n\n' +
        'Update SSHell to open or edit it. Until then it is kept exactly as it is, and you can still rename, move, duplicate or delete it.';
};
S.sessionsPath = () => paths.sessionsPath();

// A port is a whole number from 1 to 65535, or a string of one.
S.validPort = v => {
    const n = typeof v === 'number' ? v : (typeof v === 'string' && /^\s*\d{1,5}\s*$/.test(v)) ? Number(v) : NaN;
    return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : undefined;
};
const textOf = v => typeof v === 'string' ? v : (typeof v === 'number' && isFinite(v)) ? String(v) : undefined;

// label, host and port are shown for every record whatever its protocol (the
// sidebar, the password table, search), and an imported file can hold anything
// there: a port of `<img onerror=…>` reached the password table's innerHTML.
// So these three, and only these, are made the right type for every record: a
// string label and host, a valid port or none. A field the record does not
// have is not added, and a valid one is left exactly as written, so a newer
// build's record still comes back as it was.
S.sharedFields = s => {
    const out = {};
    if ('label' in s) out.label = textOf(s.label);
    if ('host' in s) out.host = textOf(s.host);
    if ('port' in s) out.port = S.validPort(s.port);
    return out;
};

S.normalizeStore = function (raw) {
    let sessions, folders;
    if (Array.isArray(raw)) { sessions = raw; folders = []; }
    else if (raw && typeof raw === 'object') {
        sessions = Array.isArray(raw.sessions) ? raw.sessions : [];
        folders = Array.isArray(raw.folders) ? raw.folders : [];
    } else { sessions = []; folders = []; }

    sessions = sessions.filter(s => s && typeof s === 'object');
    folders = folders.filter(f => f && typeof f === 'object');

    // Spread the source first: rebuilding a fixed shape silently discarded any field this version does not know about, and the next save made that…
    const seenFolderIds = new Set();
    const outFolders = folders.map(f => {
        let id = f.id || genId('fld');
        // Duplicate ids make lookups ambiguous: sessions bind to one, the parent
        // map to the other.
        if (seenFolderIds.has(id)) id = genId('fld');
        seenFolderIds.add(id);
        return Object.assign({}, f, {
            id,
            name: f.name || 'Folder',
            parentId: f.parentId || null,
            collapsed: !!f.collapsed,
            icon: f.icon || null,
            iconColor: f.iconColor || null
        });
    });

    // Rendering starts from the roots and walks down, so a folder whose parent is missing or forms a loop would never be drawn — its sessions would…
    const byId = new Map(outFolders.map(f => [f.id, f]));
    outFolders.forEach(f => {
        if (f.parentId === f.id) { f.parentId = null; return; }
        // Walk up and detach the folder that actually closes the loop, not the one we happened to start from — otherwise an innocent folder gets reparented…
        const seen = new Set([f.id]);
        let cur = f;
        while (cur.parentId) {
            const parent = byId.get(cur.parentId);
            if (!parent) { cur.parentId = null; break; }
            if (seen.has(parent.id)) { cur.parentId = null; break; }
            seen.add(parent.id);
            cur = parent;
        }
    });

    const folderIds = new Set(outFolders.map(f => f.id));
    // Duplicate session ids made S.getSession find the first of two records, so
    // editing, deleting or opening the second acted on the first.
    const seenSessionIds = new Set();
    return {
        folders: outFolders,
        sessions: sessions.map(s => {
            let id = textOf(s.id) || genId('ses');
            while (seenSessionIds.has(id)) id = genId('ses');
            seenSessionIds.add(id);
            const folderId = s.folderId && folderIds.has(s.folderId) ? s.folderId : null;
            const shared = S.sharedFields(s);
            // Only the structural fields every build shares are fixed up; the
            // rest belongs to the build that wrote it. The repairs below are SSH
            // defaults (port 22, key fields), so an FTP record is left as written
            // too: the FTP code supplies its own defaults when it connects.
            if (!S.isOpenable(s) || S.protocolOf(s) !== 'ssh') return Object.assign({}, s, shared, { id, folderId });
            return Object.assign({}, s, {
                id,
                folderId,
                label: shared.label || shared.host || 'Unnamed',
                host: shared.host || '',
                port: shared.port || 22,
                username: textOf(s.username) || '',
                authType: s.authType === 'key' || s.authType === 'agent' ? s.authType : 'password',
                password: s.password || '',
                keyPath: s.keyPath || '',
                agentPath: s.agentPath || '',
                passphrase: s.passphrase || '',
                icon: s.icon || null,
                iconColor: s.iconColor || null,
                os: s.os || null
            });
        })
    };
};

let persistFailed = false;

S.persist = function () {
    if (!S.isUnlocked()) return false;
    let payload;
    try {
        payload = JSON.stringify(crypto.encryptWithKey(S.store, S.vaultKey), null, 2);
    } catch (e) {
        reportPersistError('Could not encrypt your sessions', e);
        return false;
    }
    try {
        safefile.writeAtomic(paths.sessionsPath(), payload);
        persistFailed = false;
        return true;
    } catch (e) {
        reportPersistError('Could not save sessions.json', e);
        return false;
    }
};

// The last save did not reach the disk, so the store in memory holds changes
// the file does not. Locking reads this: unlocking again from the file would
// lose them.
S.lastSaveFailed = () => persistFailed;

// A failing disk fires on every keystroke-driven save; one dialog is enough
// until a later write succeeds.
function reportPersistError(what, e) {
    console.error('persist failed', e);
    if (persistFailed) return;
    persistFailed = true;
    try {
        const errors = require('./errors');
        require('./dialog').notify(
            what + ':\n\n' + errors.describe(e) + '\n\nYour changes are still in memory but are not written to disk.',
            { kind: 'error', title: 'Save failed' }
        );
    } catch (e2) {}
}

S.getSession = id => S.store.sessions.find(s => s.id === id);
S.getFolder = id => S.store.folders.find(f => f.id === id);

module.exports = S;
