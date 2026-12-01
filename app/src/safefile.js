
const fs = require('fs');
const path = require('path');
const nodeCrypto = require('crypto');

// writeFileSync truncates before it writes, so a crash or a full disk midway leaves the target empty.
// opts.mode (default 0600); opts.backup === false skips the .bak, for a file
// that is written once and must not leave a second copy beside it (an export).
function writeAtomic(file, text, opts) {
    const mode = (opts && opts.mode) || 0o600;
    const dir = path.dirname(file);
    // A predictable name opened with 'w' follows a symlink someone else
    // planted; random + 'wx' refuses to open anything that already exists.
    const tmp = path.join(dir, '.' + path.basename(file) + '.tmp-' + process.pid + '-' + nodeCrypto.randomBytes(6).toString('hex'));

    fs.mkdirSync(dir, { recursive: true });

    let fd;
    try {
        fd = fs.openSync(tmp, 'wx', mode);
        fs.writeFileSync(fd, text, 'utf8');
        try { fs.fsyncSync(fd); } catch (e) {}
    } catch (e) {
        // Leave no half-written temp file behind for the next run to trip over.
        if (fd !== undefined) { try { fs.closeSync(fd); } catch (e2) {} fd = undefined; }
        try { fs.unlinkSync(tmp); } catch (e2) {}
        throw e;
    } finally {
        if (fd !== undefined) { try { fs.closeSync(fd); } catch (e) {} }
    }

    if (!opts || opts.backup !== false) {
        try { refreshBackup(file, mode); } catch (e) {}
    }

    // Windows lets a virus scanner or sync client hold the target briefly, which fails the rename.
    let lastErr;
    for (let attempt = 0; attempt < 5; attempt++) {
        try { fs.renameSync(tmp, file); return; }
        catch (e) {
            lastErr = e;
            if (e.code !== 'EPERM' && e.code !== 'EACCES' && e.code !== 'EBUSY') break;
            sleepBriefly(30 * (attempt + 1));
        }
    }
    try { fs.unlinkSync(tmp); } catch (e) {}
    throw lastErr;
}

// Refresh the rollback copy only from content we can still read, and keep it as
// locked down as the original.
function refreshBackup(file, mode) {
    if (!fs.existsSync(file)) return;
    const bak = file + '.bak';
    // copyFileSync creates the backup at the default mode and only then
    // narrows it, leaving the vault briefly world-readable.
    const prev = fs.readFileSync(file);
    // Opening the existing name with 'w' would follow a symlink planted there
    // and keep whatever mode that file already had. Removing the name (a link
    // itself, never its target) and creating it exclusively does neither.
    try { fs.unlinkSync(bak); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    const bfd = fs.openSync(bak, 'wx', mode);
    try {
        fs.writeFileSync(bfd, prev);
        // The umask narrows the mode at creation; through the descriptor, so a
        // name swapped in meanwhile is not what gets changed.
        try { fs.fchmodSync(bfd, mode); } catch (e) {}
    } finally { fs.closeSync(bfd); }
}

// Synchronous by design: writeAtomic is called from synchronous save paths and
// the retry window is a few tens of milliseconds. Atomics.wait would sleep
// without spinning, but the renderer's main thread is not allowed to block on
// it, and that is the only thread that saves.
function sleepBriefly(ms) {
    const until = Date.now() + ms;
    while (Date.now() < until) { /* spin */ }
}

function readWithBackup(file) {
    try {
        return { text: fs.readFileSync(file, 'utf8'), fromBackup: false };
    } catch (e) {
        if (e.code !== 'ENOENT') throw e;
        try { return { text: fs.readFileSync(file + '.bak', 'utf8'), fromBackup: true }; }
        catch (e2) { throw e; }
    }
}

module.exports = { writeAtomic, readWithBackup };
