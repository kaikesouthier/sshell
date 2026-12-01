// The file pane reaches a server only through this interface, so another
// protocol can sit behind it. Every callback runs exactly once:
//   ready(cb) · realpath(p, cb) · list(dir, [{ isStale }], cb) → [{ name, isDir, isLink?, size, mtime, access?, owner?, group? }]
//     isStale() may stop a listing early; a link to a folder is listed with isDir set
//   stat(p, cb) → (err, { isDir, size, mtime, mode?, uid?, gid? } | null) · mkdir · rmdir · createEmpty(p, { exclusive }, cb)
//   unlink(p, [{ retry }], cb) · rename(a, b, [{ retry, overwrite }], cb) — retry names the file in the log;
//     overwrite replaces b in one step where the protocol can, and otherwise may fail because b exists
//   optional: chmod(p, mode, cb) · chown(p, uid, gid, cb) — carry a replaced file's permissions over
//   download(remote, local, opts, cb) · upload(local, remote, opts, cb) → (err, { started })
//     opts: { signal, onProgress(done, total), onWrite(), onAbandon(), label }
//   errCode(err) → an errno name (ENOENT, EEXIST, EBUSY, …) whatever the protocol · close()
//   caps: { parallel, owner, exclusiveCreate } — parallel: requests may be pipelined on one
//     connection (SFTP yes; FTP no, so the pane issues multi-step work one request at a time)
// `started` is false when no connection was ever made, which callers report differently.
// onAbandon fires when a cancel went unacknowledged past the grace period with nothing in flight.
const METHODS = ['ready', 'realpath', 'list', 'stat', 'mkdir', 'rmdir', 'unlink', 'rename',
    'createEmpty', 'download', 'upload', 'errCode', 'close'];

function check(p) {
    const missing = METHODS.filter(m => typeof p[m] !== 'function');
    if (missing.length || !p.caps) throw new Error('File provider is missing ' + (missing.join(', ') || 'caps'));
    return p;
}

// FTP and FTPS sessions get the FTP provider, everything else SFTP. A provider
// holds nothing but its tab, so one per tab is enough and it survives reconnects.
// The kind is fixed when the tab first asks: editing the session's protocol must
// not swap the provider under an open tab.
function kindOf(tab) {
    const S = require('./store');
    const p = S.protocolOf(tab && S.getSession(tab.configId));
    return p === 'ftp' || p === 'ftps' ? 'ftp' : 'sftp';
}

function providerFor(tab) {
    const make = kind => check(require(kind === 'ftp' ? './ftpprovider' : './sftpprovider').create(tab));
    if (!tab) return make('sftp');
    if (!tab._fsp) tab._fsp = make(kindOf(tab));
    return tab._fsp;
}

module.exports = { providerFor, METHODS };
