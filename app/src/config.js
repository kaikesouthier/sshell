
const fs = require('fs');
const paths = require('./paths');
const safefile = require('./safefile');

const C = { data: { theme: null }, loadFailed: false };

// { data } for a usable object, { missing } when there is no file, { bad } for
// a read error or damaged JSON.
function readConfig(file) {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); }
    catch (e) { return e.code === 'ENOENT' ? { missing: true } : { bad: e }; }
    try {
        const p = JSON.parse(text);
        return (p && typeof p === 'object' && !Array.isArray(p)) ? { data: p } : { bad: new Error('config.json does not hold settings') };
    } catch (e) { return { bad: e }; }
}

// readWithBackup only falls back when the file is missing, so a damaged
// config.json used to stop every config save for good. Now the .bak is tried,
// and failing that the app starts from defaults and keeps saving. The damaged
// file is renamed first, so the first save neither destroys it nor copies it
// over a good .bak. Only when it cannot be moved is saving refused, since a
// save would then overwrite the one copy of whatever it holds.
C.load = function () {
    C.loadFailed = false;
    const file = paths.configPath();
    const main = readConfig(file);
    let data = main.data;
    if (!data) {
        const bak = readConfig(file + '.bak');
        data = bak.data;
        if (main.bad) {
            console.error('config.json could not be read; ' + (data ? 'using its backup' : 'starting from defaults'), main.bad);
            try { fs.renameSync(file, file + '.corrupt-' + Date.now()); }
            catch (e) {
                C.loadFailed = true;
                console.error('config.json could not be moved aside; refusing to overwrite it', e);
            }
        }
    }
    C.data = data || { theme: null };
    if (typeof C.data.theme === 'undefined') C.data.theme = null;
};

C.save = function () {
    if (C.loadFailed) return false;
    try { safefile.writeAtomic(paths.configPath(), JSON.stringify(C.data, null, 2)); return true; }
    catch (e) { console.error('config save failed', e); return false; }
};

// --- locking -------------------------------------------------------------------
// Two optional keys: older builds never read them and keep them untouched (they
// save C.data whole), and a config.json written before them has neither. So
// they are only ever read through these, which turn "missing" or "not
// understood" into the defaults: never lock on inactivity, so nobody upgrading
// finds SSHell locking itself; lock along with the computer.

// The choices the Configuration page offers, in minutes; 0 is Never.
C.AUTO_LOCK_CHOICES = [0, 5, 15, 30, 60];
// Any whole number of minutes up to a day is honoured, so a value from a newer
// build or a hand edit still works even when the page does not offer it.
const AUTO_LOCK_MAX = 24 * 60;

C.autoLockMinutes = function () {
    const v = C.data.autoLockMinutes;
    // A number, or a string of digits from a hand edit; true is not "1".
    const n = typeof v === 'number' ? v : (typeof v === 'string' && /^\s*\d+\s*$/.test(v)) ? Number(v) : NaN;
    return Number.isInteger(n) && n > 0 && n <= AUTO_LOCK_MAX ? n : 0;
};

// Only an explicit false turns it off.
C.lockOnSystemLock = function () {
    return C.data.lockOnSystemLock !== false;
};

module.exports = C;
