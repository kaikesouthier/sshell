// File ▸ Import from SSH config…: reads an OpenSSH client config (by default
// ~/.ssh/config) and turns each concrete Host alias into a saved session,
// resolved the way ssh(1) resolves it — wildcard blocks supply defaults to the
// hosts they match, and the first value obtained for a setting wins. A
// ProxyJump becomes a saved jump host (src/jump.js).
//
// Nothing in the file is ever run. ProxyCommand is recorded as unsupported and
// left out; Match blocks are skipped, since evaluating them could mean running
// `Match exec`. The file is the user's, but an Include can pull in anything, so
// reading is bounded: size per file and in total, the number of files, Include
// depth, and loops.
const fs = require('fs');
const path = require('path');
const os = require('os');

const LIMITS = Object.freeze({
    fileBytes: 1024 * 1024,
    totalBytes: 4 * 1024 * 1024,
    files: 64,
    // OpenSSH's own READCONF_MAX_DEPTH.
    depth: 16,
    lineChars: 16384,
    aliases: 1000,
    // Settings kept for resolving hosts: every alias is checked against every
    // one, so this bounds the work a hostile file can cause.
    settings: 20000,
    // Directory entries looked at while expanding one Include pattern.
    globEntries: 4096
});
// The longest chain src/jump.js follows.
const MAX_HOPS = 5;
// The settings an import uses; every other keyword is read past.
const KEYS = new Set(['hostname', 'user', 'port', 'identityfile', 'proxyjump', 'proxycommand']);
const FOLDER_NAME = 'SSH config';

function defaultPath(home) { return path.join(home || os.homedir(), '.ssh', 'config'); }

function localUser() {
    try { return os.userInfo().username || ''; } catch (e) { return process.env.USERNAME || process.env.USER || ''; }
}

// ---- reading -----------------------------------------------------------------

// ssh_config's own word splitting (OpenSSH argv_split): double or single
// quotes group, a backslash escapes a quote, a backslash or (outside quotes) a
// space and is kept before anything else — so C:\Users\me\.ssh\id stays
// as written — and an unquoted # starting a word ends the line.
function splitArgs(s) {
    const out = [];
    let i = 0;
    while (i < s.length) {
        while (i < s.length && (s[i] === ' ' || s[i] === '\t')) i++;
        if (i >= s.length || s[i] === '#') break;
        let arg = '', quote = null;
        for (; i < s.length; i++) {
            const c = s[i];
            if (!quote && (c === ' ' || c === '\t')) break;
            if (c === '\\' && i + 1 < s.length) {
                const n = s[i + 1];
                if (n === '"' || n === "'" || n === '\\' || (!quote && n === ' ')) { arg += n; i++; continue; }
                arg += c;
                continue;
            }
            if (quote) {
                if (c === quote) quote = null; else arg += c;
                continue;
            }
            if (c === '"' || c === "'") { quote = c; continue; }
            arg += c;
        }
        if (quote) return { error: 'an unterminated quote' };
        out.push(arg);
    }
    return { args: out };
}

// `*` and `?`, case-insensitive, in linear time: a pattern of many stars must
// not be able to stall the import the way a backtracking regex would.
function wildMatch(str, pat) {
    let s = 0, p = 0, star = -1, mark = 0;
    while (s < str.length) {
        if (p < pat.length && (pat[p] === '?' || pat[p] === str[s])) { s++; p++; }
        else if (p < pat.length && pat[p] === '*') { star = p++; mark = s; }
        else if (star !== -1) { p = star + 1; s = ++mark; }
        else return false;
    }
    while (p < pat.length && pat[p] === '*') p++;
    return p === pat.length;
}

const hasWild = s => /[*?]/.test(s);

function warn(ctx, where, message) {
    if (ctx.warnings.length >= 50) return;
    ctx.warnings.push({ file: where ? where.file : '', line: where ? where.line : 0, message });
}

function tooLarge(file, limit) {
    const e = new Error(file + ' is larger than ' + Math.round(limit / 1024) + ' KB, which is more than an SSH config should be.');
    e.code = 'ETOOBIG';
    return e;
}

// Only a regular file, and never more than `limit` bytes of it: a FIFO or a
// device named by an Include would otherwise block the app or never end.
function readCapped(file, limit) {
    const st = fs.statSync(file);
    if (!st.isFile()) { const e = new Error(file + ' is not a regular file.'); e.code = 'ENOTFILE'; throw e; }
    if (st.size > limit) throw tooLarge(file, limit);
    const fd = fs.openSync(file, 'r');
    try {
        const buf = Buffer.alloc(st.size + 1);
        let n = 0, r;
        while (n < buf.length && (r = fs.readSync(fd, buf, n, buf.length - n, n)) > 0) n += r;
        if (n > limit) throw tooLarge(file, limit);
        return buf.toString('utf8', 0, n);
    } finally { fs.closeSync(fd); }
}

function expandTilde(p, home) {
    if (p === '~') return home;
    if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(home, p.slice(2));
    return p;
}

// Include patterns may have wildcards in any part, as glob(3) allows. Matches
// come back sorted, and a wildcard does not match a leading dot.
function globFiles(pattern, ctx, where) {
    if (!hasWild(pattern)) return fs.existsSync(pattern) ? [pattern] : [];
    const root = path.parse(pattern).root;
    const parts = pattern.slice(root.length).split(/[\\/]+/).filter(Boolean);
    const insensitive = process.platform === 'win32' || process.platform === 'darwin';
    let dirs = [root];
    let looked = 0;
    for (let i = 0; i < parts.length && dirs.length; i++) {
        const part = parts[i], last = i === parts.length - 1;
        const next = [];
        for (const dir of dirs) {
            if (!hasWild(part)) { next.push(path.join(dir, part)); continue; }
            let names = [];
            try { names = fs.readdirSync(dir); } catch (e) { continue; }
            const pat = insensitive ? part.toLowerCase() : part;
            for (const name of names.sort()) {
                if (++looked > LIMITS.globEntries) { warn(ctx, where, 'Include ' + pattern + ' matches too many files; the rest were skipped.'); return next.filter(f => !last || isFile(f)); }
                if (name[0] === '.' && part[0] !== '.') continue;
                if (wildMatch(insensitive ? name.toLowerCase() : name, pat)) next.push(path.join(dir, name));
            }
        }
        dirs = next;
    }
    return dirs.filter(isFile);
}
function isFile(f) { try { return fs.statSync(f).isFile(); } catch (e) { return false; } }

function readInto(ctx, file, block, depth, where) {
    let real = file;
    try { real = fs.realpathSync(file); } catch (e) {}
    const id = process.platform === 'win32' ? real.toLowerCase() : real;
    if (ctx.stack.includes(id)) { warn(ctx, where, 'Include loop: ' + file + ' includes itself; skipped.'); return; }
    if (ctx.files.length >= LIMITS.files) { warn(ctx, where, 'More than ' + LIMITS.files + ' files are included; ' + file + ' and the rest were skipped.'); return; }
    let text;
    try { text = readCapped(file, Math.min(LIMITS.fileBytes, Math.max(0, LIMITS.totalBytes - ctx.bytes))); }
    catch (e) {
        if (depth === 0) throw e;
        warn(ctx, where, 'Could not read ' + file + ': ' + (e.code === 'ETOOBIG' || e.code === 'ENOTFILE' ? e.message : e.code || e.message));
        return;
    }
    ctx.bytes += text.length;
    ctx.files.push(file);
    ctx.stack.push(id);
    try { parseText(ctx, text, file, block, depth); }
    finally { ctx.stack.pop(); }
}

function addAlias(ctx, name, where) {
    if (!name || name[0] === '!' || hasWild(name)) return;
    const lower = name.toLowerCase();
    if (ctx.aliasSeen.has(lower)) return;
    if (ctx.aliases.length >= LIMITS.aliases) {
        if (!ctx.aliasCapped) { ctx.aliasCapped = true; warn(ctx, where, 'More than ' + LIMITS.aliases + ' hosts; the rest were left out.'); }
        return;
    }
    ctx.aliasSeen.add(lower);
    ctx.aliases.push(name);
}

function parseText(ctx, text, file, startBlock, depth) {
    let block = startBlock;
    const lines = text.replace(/^\uFEFF/, '').split(/\r\n|\n|\r/);
    for (let n = 0; n < lines.length; n++) {
        const where = { file, line: n + 1 };
        if (lines[n].length > LIMITS.lineChars) { warn(ctx, where, 'A line longer than ' + LIMITS.lineChars + ' characters was skipped.'); continue; }
        const line = lines[n].trim();
        if (!line || line[0] === '#') continue;
        // Keyword, then whitespace and/or one '=', then the arguments.
        const m = /^([^\s=]+)\s*(?:=\s*)?([\s\S]*)$/.exec(line);
        if (!m) continue;
        const key = m[1].toLowerCase();
        const split = splitArgs(m[2]);
        if (split.error) { warn(ctx, where, m[1] + ' has ' + split.error + '; the line was skipped.'); continue; }
        const args = split.args;
        if (key === 'host') {
            block = { kind: 'host', patterns: args.map(p => p[0] === '!' ? { neg: true, pat: p.slice(1).toLowerCase() } : { neg: false, pat: p.toLowerCase() }) };
            args.forEach(a => addAlias(ctx, a, where));
            continue;
        }
        if (key === 'match') {
            block = { kind: 'match' };
            if (!ctx.matchNoted) { ctx.matchNoted = true; warn(ctx, where, 'Match blocks are not evaluated; the settings inside them were ignored.'); }
            continue;
        }
        // Inside a Match block nothing applies, an Include included.
        if (block.kind === 'match') continue;
        if (key === 'include') {
            if (depth + 1 >= LIMITS.depth) { warn(ctx, where, 'Include nested more than ' + LIMITS.depth + ' levels deep; skipped.'); continue; }
            for (const a of args) {
                let p = expandTilde(a, ctx.home);
                // A relative Include in a user config is relative to ~/.ssh.
                if (!path.isAbsolute(p)) p = path.join(ctx.home, '.ssh', p);
                for (const f of globFiles(p, ctx, where)) readInto(ctx, f, block, depth + 1, where);
            }
            continue;
        }
        if (!KEYS.has(key)) continue;
        if (!args.length) { warn(ctx, where, m[1] + ' has no value; the line was skipped.'); continue; }
        if (ctx.entries.length >= LIMITS.settings) {
            if (!ctx.settingsCapped) { ctx.settingsCapped = true; warn(ctx, where, 'More than ' + LIMITS.settings + ' settings; the rest were ignored.'); }
            continue;
        }
        ctx.entries.push({ block, key, args, file, line: n + 1 });
    }
}

// Reads `file` and everything it includes. Throws only when `file` itself
// cannot be read; anything wrong further in is a warning.
function parse(file, opts) {
    const home = (opts && opts.home) || os.homedir();
    const ctx = { home, entries: [], aliases: [], aliasSeen: new Set(), warnings: [], files: [], bytes: 0, stack: [] };
    readInto(ctx, path.resolve(file), { kind: 'all' }, 0, null);
    return { home, entries: ctx.entries, aliases: ctx.aliases, warnings: ctx.warnings, files: ctx.files };
}

// Parses text directly, for tests; Include still reads from disk.
function parseString(text, opts) {
    const home = (opts && opts.home) || os.homedir();
    const ctx = { home, entries: [], aliases: [], aliasSeen: new Set(), warnings: [], files: ['(text)'], bytes: text.length, stack: [] };
    parseText(ctx, String(text), (opts && opts.file) || '(text)', { kind: 'all' }, 0);
    return { home, entries: ctx.entries, aliases: ctx.aliases, warnings: ctx.warnings, files: ctx.files };
}

// ---- resolving one host --------------------------------------------------------

function blockApplies(block, name) {
    if (block.kind === 'all') return true;
    if (block.kind !== 'host') return false;
    let hit = false;
    for (const p of block.patterns) {
        if (!wildMatch(name, p.pat)) continue;
        if (p.neg) return false;
        hit = true;
    }
    return hit;
}

// Every setting for `name`, first obtained value first. ProxyJump and
// ProxyCommand exclude each other: whichever comes first wins.
function lookup(cfg, name) {
    const lower = String(name).toLowerCase();
    const seen = new Map();
    const got = {};
    for (const e of cfg.entries) {
        let ok = seen.get(e.block);
        if (ok === undefined) { ok = blockApplies(e.block, lower); seen.set(e.block, ok); }
        if (!ok) continue;
        const slot = e.key === 'proxyjump' || e.key === 'proxycommand' ? 'proxy' : e.key;
        if (!got[slot]) got[slot] = e;
    }
    return got;
}

function validPort(v) {
    const n = /^\d{1,5}$/.test(String(v)) ? Number(v) : NaN;
    return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : 0;
}

function expandHostName(v, alias) {
    return String(v).replace(/%([%h])/g, (all, c) => c === '%' ? '%' : alias);
}

// IdentityFile's tokens (ssh_config TOKENS) and ${VAR}; anything unknown is
// left as written, and the import then says the key was not found.
function expandKeyPath(v, t, home) {
    let s = String(v).replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (all, k) => process.env[k] !== undefined ? process.env[k] : all);
    s = s.replace(/%(.)/g, (all, c) => {
        switch (c) {
            case '%': return '%';
            case 'd': return home;
            case 'u': return localUser();
            case 'h': return t.host;
            case 'r': return t.user;
            case 'p': return String(t.port);
            case 'n': return t.alias;
            case 'l': return os.hostname();
            case 'L': return os.hostname().split('.')[0];
            default: return all;
        }
    });
    s = expandTilde(s, home);
    // ssh is usually started from the home folder, so that is where a
    // relative path points.
    if (!path.isAbsolute(s)) s = path.join(home, s);
    return path.normalize(s);
}

// ProxyJump: `none`, or a comma list of [user@]host[:port] / ssh:// URIs, the
// host possibly an IPv6 address in brackets.
function parseJumpList(spec) {
    const v = String(spec || '').trim();
    if (!v || v.toLowerCase() === 'none') return [];
    return v.split(',').map(part => {
        let s = part.trim();
        if (/^ssh:\/\//i.test(s)) s = s.slice(6).replace(/\/$/, '');
        if (!s || /[\s/\\"'`$;&|<>]/.test(s)) throw new Error('ProxyJump "' + v.slice(0, 80) + '" is not a list of [user@]host[:port].');
        const at = s.lastIndexOf('@');
        const user = at > 0 ? s.slice(0, at) : '';
        let hp = at >= 0 ? s.slice(at + 1) : s, host = hp, port = 0;
        const v6 = /^\[([^\]]+)\](?::(.*))?$/.exec(hp);
        if (v6) { host = v6[1]; if (v6[2] !== undefined) port = validPort(v6[2]) || -1; }
        else if (hp.split(':').length === 2) { host = hp.slice(0, hp.indexOf(':')); port = validPort(hp.slice(hp.indexOf(':') + 1)) || -1; }
        if (!host || port === -1) throw new Error('ProxyJump "' + v.slice(0, 80) + '" is not a list of [user@]host[:port].');
        return { user, host, port };
    });
}

function resolveHost(cfg, name, env) {
    const got = lookup(cfg, name);
    const host = got.hostname ? expandHostName(got.hostname.args[0], name) : name;
    const user = got.user ? got.user.args[0] : env.localUser;
    let port = 22, problem = null;
    if (got.port) {
        port = validPort(got.port.args[0]);
        if (!port) problem = 'Port "' + String(got.port.args[0]).slice(0, 20) + '" is not a port number.';
    }
    let proxy = null;
    if (got.proxy) {
        const text = got.proxy.args.join(' ');
        if (text.toLowerCase() !== 'none') {
            proxy = got.proxy.key === 'proxyjump' ? { kind: 'jump', spec: got.proxy.args[0] } : { kind: 'command', text };
        }
    }
    return { host, user, port, problem, proxy, identity: got.identityfile ? got.identityfile.args[0] : '' };
}

// ---- planning the import -----------------------------------------------------------

function isSsh(s) {
    return !!s && (s.protocol === undefined || s.protocol === null || String(s.protocol).trim().toLowerCase() === 'ssh' || String(s.protocol).trim() === '');
}
function sameServer(s, n) {
    return String(s.host || '').toLowerCase() === n.host.toLowerCase() &&
        (Number(s.port) || 22) === n.port && String(s.username || '') === n.user;
}
function jumpIdOf(s) {
    return s && s.jump && typeof s.jump === 'object' && typeof s.jump.sessionId === 'string' ? s.jump.sessionId : '';
}

// What importing cfg would do, given the sessions already saved:
//   entries  one per concrete alias, in file order: { alias, node, selectable,
//            checked, note, problem }
// A node is one server as SSHell would save it: host, port, user, key, and the
// node it connects through. Aliases and ProxyJump hops that are the same
// server, through the same hops, share a node.
function plan(cfg, opts) {
    const o = opts || {};
    const env = { localUser: o.localUser !== undefined ? o.localUser : localUser(), home: cfg.home, exists: o.exists || isFile };
    const existing = (o.existing || []).filter(isSsh);
    const aliasOf = new Map(cfg.aliases.map(a => [a.toLowerCase(), a]));
    const nodes = new Map();
    const resolved = new Map();

    // via: undefined to follow name's own ProxyJump; a node (the hop before)
    // for the second and later hops of a list, which OpenSSH dials as
    // `ssh -J <earlier hops> <hop>`, ignoring the hop's own setting.
    const nodeFor = (name, explicitUser, explicitPort, via, trail) => {
        const lower = name.toLowerCase();
        if (via === undefined && trail.includes(lower)) throw new Error('ProxyJump goes round in a loop through ' + name + '.');
        if (trail.length > MAX_HOPS) throw new Error('ProxyJump goes through more than ' + MAX_HOPS + ' jump hosts.');
        let r = resolved.get(lower);
        if (!r) { r = resolveHost(cfg, name, env); resolved.set(lower, r); }
        if (r.problem) throw new Error(r.problem);
        const user = explicitUser || r.user;
        const port = explicitPort || r.port;
        let jump = null, proxyCommand = null;
        if (via !== undefined) jump = via;
        else if (r.proxy && r.proxy.kind === 'command') proxyCommand = r.proxy.text;
        else if (r.proxy) {
            let prev;
            parseJumpList(r.proxy.spec).forEach((hop, k) => {
                const n = nodeFor(hop.host, hop.user, hop.port, k === 0 ? undefined : prev, trail.concat(lower));
                if (n.proxyCommand) throw new Error('Jump host ' + n.label + ' uses ProxyCommand, which SSHell does not run.');
                prev = n;
            });
            jump = prev || null;
        }
        let depth = 0;
        for (let j = jump; j; j = j.jump) depth++;
        if (depth > MAX_HOPS) throw new Error('ProxyJump goes through more than ' + MAX_HOPS + ' jump hosts.');

        const key = [r.host.toLowerCase(), port, user, jump ? jump.key : '', proxyCommand ? 'cmd' : ''].join('\u0001');
        let node = nodes.get(key);
        if (!node) {
            let keyPath = '', keyMissing = false;
            if (r.identity) {
                keyPath = expandKeyPath(r.identity, { host: r.host, user, port, alias: name }, env.home);
                keyMissing = !env.exists(keyPath);
            }
            node = { key, label: aliasOf.get(lower) || name, alias: aliasOf.get(lower) || null, host: r.host, port, user, keyPath, keyMissing, jump, proxyCommand };
            nodes.set(key, node);
        } else if (!node.alias && aliasOf.has(lower)) {
            node.alias = node.label = aliasOf.get(lower);
        }
        return node;
    };

    const claimed = new Map();
    const entries = cfg.aliases.map(alias => {
        const e = { alias, node: null, selectable: true, checked: true, note: '', problem: '' };
        try { e.node = nodeFor(alias, '', 0, undefined, []); }
        catch (err) { e.problem = err.message; e.selectable = e.checked = false; return e; }
        const n = e.node;
        const dup = existing.find(s => sameServer(s, n));
        if (dup) {
            e.note = 'Already saved as "' + String(dup.label || dup.host).slice(0, 60) + '"';
            e.selectable = e.checked = false;
        } else if (claimed.has(n.key)) {
            e.note = 'Same server as ' + claimed.get(n.key);
            e.selectable = e.checked = false;
        } else claimed.set(n.key, alias);
        if (e.selectable && n.proxyCommand) {
            e.note = 'Uses ProxyCommand, which SSHell does not run: it would connect directly';
            e.checked = false;
        }
        return e;
    });
    return { entries, warnings: cfg.warnings.slice(), files: cfg.files.slice() };
}

function trimLabel(s) { return String(s).slice(0, 120); }

// The session records for the chosen aliases, plus any jump hosts they need
// that are not saved yet, jump hosts first. A jump host already saved with the
// same host, port, user and route is reused rather than saved twice.
//   opts: { existing, folderId, genId, agent }
function build(planned, chosen, opts) {
    const o = opts || {};
    const existing = (o.existing || []).filter(isSsh);
    const picked = planned.entries.filter(e => e.selectable && e.node && chosen.has(e.alias));
    const pickedNodes = new Set(picked.map(e => e.node));
    const ids = new Map();
    const created = [], jumpHosts = [];
    const ensure = node => {
        if (ids.has(node)) return ids.get(node);
        const jumpId = node.jump ? ensure(node.jump) : '';
        const reuse = pickedNodes.has(node) ? null
            : existing.find(s => sameServer(s, node) && jumpIdOf(s) === jumpId && (jumpId || s.jump === undefined || s.jump === null));
        if (reuse) { ids.set(node, reuse.id); return reuse.id; }
        const useKey = !!node.keyPath && !node.keyMissing;
        const rec = {
            id: o.genId('ses'), folderId: o.folderId || null,
            label: trimLabel(node.label), host: node.host, port: node.port, username: node.user,
            authType: useKey ? 'key' : o.agent ? 'agent' : 'password',
            password: '', keyPath: useKey ? node.keyPath : '', agentPath: '', passphrase: '',
            icon: null, iconColor: null, os: null
        };
        // Only a session that has one gets the field (see src/jump.js).
        if (jumpId) rec.jump = { sessionId: jumpId };
        created.push(rec);
        if (!pickedNodes.has(node)) jumpHosts.push(rec);
        ids.set(node, rec.id);
        return rec.id;
    };
    picked.forEach(e => ensure(e.node));
    return { sessions: created, jumpHosts };
}

// An agent that is actually there. On Windows terminal.agentTarget falls
// back to Pageant without knowing whether it runs, so only the OpenSSH
// agent's pipe counts as found.
function agentDetected() {
    try {
        const t = require('./terminal').agentTarget('');
        return !!t && !(process.platform === 'win32' && t === 'pageant');
    } catch (e) { return false; }
}

// ---- the dialog ------------------------------------------------------------------

const NEW_FOLDER = '\u0000new';
let ui = null;

function $(id) { return document.getElementById(id); }

function addressOf(n) {
    const host = n.host.includes(':') ? '[' + n.host + ']' : n.host;
    return (n.user ? n.user + '@' : '') + host + (n.port !== 22 ? ':' + n.port : '');
}
function routeText(n) {
    const names = [];
    for (let j = n.jump; j && names.length <= MAX_HOPS; j = j.jump) names.unshift(j.label);
    return names.join(' → ');
}
function shortPath(p, home) {
    if (!p) return '';
    const h = home && p.toLowerCase().startsWith(home.toLowerCase() + path.sep) ? '~' + p.slice(home.length) : p;
    return h;
}

function setNotes(lines, bad) {
    const box = $('sshcfgNotes');
    box.textContent = lines.join('\n');
    box.classList.toggle('hidden', !lines.length);
    box.classList.toggle('text-bad', !!bad);
    box.classList.toggle('text-warn', !bad);
}

function updateCount() {
    if (!ui || !ui.planned) {
        $('sshcfgCount').textContent = '';
        $('sshcfgAll').checked = false;
        $('sshcfgAll').disabled = $('sshcfgImport').disabled = true;
        return;
    }
    const sel = ui.planned.entries.filter(e => e.selectable);
    const n = sel.filter(e => e.checked).length;
    $('sshcfgCount').textContent = ui.planned.entries.length
        ? n + ' of ' + ui.planned.entries.length + ' host' + (ui.planned.entries.length === 1 ? '' : 's') + ' selected'
        : '';
    const all = $('sshcfgAll');
    all.checked = sel.length > 0 && n === sel.length;
    all.disabled = !sel.length;
    $('sshcfgImport').disabled = !n;
}

function renderList() {
    const list = $('sshcfgList');
    list.textContent = '';
    const entries = ui.planned ? ui.planned.entries : [];
    if (ui.planned && !entries.length) {
        const p = document.createElement('p');
        p.className = 'text-xs text-faint px-2 py-2';
        p.textContent = 'No Host entries with a plain name were found. Wildcard blocks (Host *) only supply defaults.';
        list.appendChild(p);
    }
    entries.forEach(e => {
        const row = document.createElement('label');
        row.className = 'flex items-start gap-2.5 px-2 py-1.5 rounded-md select-none ' + (e.selectable ? 'hover:bg-panel3 cursor-pointer' : 'opacity-60 cursor-default');
        const box = document.createElement('input');
        box.type = 'checkbox';
        box.className = 'accent-accent mt-0.5 shrink-0';
        box.checked = e.checked;
        box.disabled = !e.selectable;
        box.addEventListener('change', () => { e.checked = box.checked; updateCount(); });
        const text = document.createElement('span');
        text.className = 'min-w-0 flex-grow';
        const top = document.createElement('span');
        top.className = 'flex items-center gap-2 min-w-0';
        const name = document.createElement('span');
        name.className = 'text-xs font-semibold text-txt truncate shrink-0';
        name.textContent = e.alias;
        top.appendChild(name);
        if (e.node) {
            const addr = document.createElement('span');
            addr.className = 'text-[11px] font-mono text-muted truncate';
            addr.textContent = addressOf(e.node);
            top.appendChild(addr);
        }
        text.appendChild(top);
        if (e.node) {
            const bits = [];
            if (e.node.keyPath) bits.push('key ' + shortPath(e.node.keyPath, ui.home) + (e.node.keyMissing ? ' (not found)' : ''));
            const route = routeText(e.node);
            if (route) bits.push('through ' + route);
            if (bits.length) {
                const sub = document.createElement('span');
                sub.className = 'block text-[10px] text-faint truncate';
                sub.textContent = bits.join(' · ');
                text.appendChild(sub);
            }
        }
        if (e.note || e.problem) {
            const n = document.createElement('span');
            n.className = 'block text-[10px] ' + (e.problem ? 'text-bad' : 'text-warn');
            n.textContent = e.problem || e.note;
            text.appendChild(n);
        }
        row.appendChild(box);
        row.appendChild(text);
        list.appendChild(row);
    });
    updateCount();
}

function load() {
    const file = $('sshcfgPath').value.trim();
    ui.planned = null;
    if (!file) { setNotes([]); renderList(); return; }
    let cfg;
    try { cfg = parse(file); }
    catch (e) {
        const why = e.code === 'ENOENT' ? 'There is no file at ' + file + '.'
            : e.code === 'ETOOBIG' || e.code === 'ENOTFILE' ? e.message
            : 'Could not read ' + file + ': ' + (e.code || e.message);
        setNotes([why], true);
        renderList();
        return;
    }
    const S = require('./store');
    ui.home = cfg.home;
    ui.planned = plan(cfg, { existing: S.store.sessions });
    setNotes(ui.planned.warnings.map(w => (w.file ? path.basename(w.file) + (w.line ? ':' + w.line : '') + ': ' : '') + w.message));
    renderList();
}

function fillFolders() {
    const S = require('./store');
    const sel = $('sshcfgFolder');
    const own = S.store.folders.find(f => !f.parentId && f.name === FOLDER_NAME);
    require('./sidebar').populateFolderSelect(sel, own ? own.id : '');
    if (!own) {
        const o = document.createElement('option');
        o.value = NEW_FOLDER;
        o.textContent = 'New folder "' + FOLDER_NAME + '"';
        sel.insertBefore(o, sel.firstChild);
    }
    sel.value = own ? own.id : NEW_FOLDER;
}

function closeImport() {
    const m = $('sshcfgModal');
    if (m) m.classList.add('hidden');
    if (ui) { ui.planned = null; $('sshcfgList').textContent = ''; }
}

async function browse() {
    const { ipcRenderer } = require('electron');
    const cur = $('sshcfgPath').value.trim();
    const res = await ipcRenderer.invoke('open-dialog', {
        title: 'Choose an SSH config file',
        defaultPath: cur ? path.dirname(cur) : path.join(os.homedir(), '.ssh'),
        properties: ['openFile', 'showHiddenFiles']
    });
    if (!res || res.canceled || !res.filePaths || !res.filePaths[0]) return;
    $('sshcfgPath').value = res.filePaths[0];
    load();
}

function doImport() {
    if (!ui || !ui.planned) return;
    const S = require('./store');
    const { genId } = require('./util');
    const chosen = new Set(ui.planned.entries.filter(e => e.selectable && e.checked).map(e => e.alias));
    if (!chosen.size) return;
    const pick = $('sshcfgFolder').value;
    let folder = null, folderId = pick && pick !== NEW_FOLDER ? pick : null;
    if (pick === NEW_FOLDER) {
        folder = { id: genId('fld'), name: FOLDER_NAME, parentId: null, collapsed: false, icon: null, iconColor: null };
        folderId = folder.id;
    }
    const out = build(ui.planned, chosen, { existing: S.store.sessions, folderId, genId, agent: agentDetected() });
    if (!out.sessions.length) { closeImport(); return; }
    if (folder) S.store.folders.push(folder);
    out.sessions.forEach(s => S.store.sessions.push(s));
    S.persist();
    require('./sidebar').renderSidebar();
    require('./menu').renderTabMenu();
    closeImport();
    const n = out.sessions.length - out.jumpHosts.length, j = out.jumpHosts.length;
    const noKey = out.sessions.filter(s => s.authType === 'password').length;
    require('./dialog').notify(
        'Imported ' + n + ' session' + (n === 1 ? '' : 's') +
        (j ? ', and ' + j + ' jump host' + (j === 1 ? '' : 's') + ' they connect through' : '') + '.' +
        (noKey ? '\n\n' + noKey + ' of them have no key file and no password stored: add one with Edit session, or answer the prompt when connecting.' : ''),
        { kind: 'success', title: 'Imported' });
}

function wire() {
    const m = $('sshcfgModal');
    $('sshcfgClose').addEventListener('click', closeImport);
    $('sshcfgCancel').addEventListener('click', closeImport);
    $('sshcfgImport').addEventListener('click', doImport);
    $('sshcfgBrowse').addEventListener('click', () => { browse().catch(e => require('./errors').record('sshconfig.browse', e)); });
    $('sshcfgLoad').addEventListener('click', load);
    $('sshcfgPath').addEventListener('keydown', e => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); load(); } });
    $('sshcfgAll').addEventListener('change', () => {
        const on = $('sshcfgAll').checked;
        if (ui && ui.planned) ui.planned.entries.forEach(e => { if (e.selectable) e.checked = on; });
        renderList();
    });
    m.addEventListener('mousedown', e => { if (e.target === m) closeImport(); });
    // Handled here, before the app's own Escape handling sees it.
    m.addEventListener('keydown', e => { if (e.key === 'Escape') { e.stopPropagation(); closeImport(); } });
}

function openImport() {
    if (!ui) { ui = { planned: null, home: os.homedir() }; wire(); }
    const def = defaultPath();
    $('sshcfgPath').value = isFile(def) ? def : '';
    fillFolders();
    setNotes([]);
    $('sshcfgModal').classList.remove('hidden');
    load();
    setTimeout(() => { try { ($('sshcfgPath').value ? $('sshcfgImport') : $('sshcfgPath')).focus(); } catch (e) {} }, 30);
}

module.exports = {
    parse, parseString, lookup, resolveHost, plan, build, parseJumpList, splitArgs, wildMatch, expandKeyPath,
    defaultPath, agentDetected, openImport, closeImport, LIMITS, FOLDER_NAME
};
