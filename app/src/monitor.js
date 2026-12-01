
const { StringDecoder } = require('string_decoder');
const RT = require('./runtime');
const errors = require('./errors');

// Live metrics, for the status bar and for the grid panes, come from one loop
// per connection: started once with exec, then read as it prints. Opening a
// channel and a login shell every second instead made the server handle a
// channel open (a privilege-separated RPC in OpenSSH) every second for every
// tab, on the very connection the SFTP pane was waiting on.

// One frame. Each section is a K_ marker line followed by the output it
// labels, and the frame ends with K_END. The one-line /proc files are read
// with the shell's own `read`, so a frame starts only the few processes that
// have no builtin to stand in for them. No single quotes anywhere: the whole
// loop travels inside one sh -c '...'.
const SAMPLE_CMD = [
    'echo K_HOST', 'read -r h < /proc/sys/kernel/hostname; echo "$h"',
    'echo K_CPU', 'read -r c < /proc/stat; echo "$c"',
    // Read right before the byte counters, so the uptime times them.
    'echo K_UP', 'read -r u < /proc/uptime; echo "$u"',
    'echo K_NET', 'cat /proc/net/dev',
    // An interface backed by a device is a physical NIC. Bridges, taps and
    // veths (vmbr0, tap100i0, fwbr, docker0) carry the same packets again.
    'echo K_PHY', 'for d in /sys/class/net/*/device; do [ -e "$d" ] && d=${d%/device} && echo "${d##*/}"; done',
    // A container has no physical NIC; its default route names the one to count.
    'echo K_ROUTE', 'while read -r i d r; do [ "$d" = 00000000 ] && echo "$i"; done < /proc/net/route',
    'echo K_MEM', 'grep -E "MemTotal|MemAvailable" /proc/meminfo',
    'echo K_DF', 'df -P /',
    'echo K_WHO', 'who',
    'echo K_END'
].join('; ');

const SAMPLE_EVERY_S = 2;
// The loop runs under sh because the login shell may be fish or csh, which
// spell a loop differently; exec leaves no login shell idling behind it.
// LC_ALL=C keeps df and who in the columns the parser expects. Closing the
// channel ends the loop by itself: its next echo has nowhere to go.
const SAMPLER_CMD = "exec sh -c 'export LC_ALL=C; while :; do " + SAMPLE_CMD + '; sleep ' + SAMPLE_EVERY_S + "; done'";

// A loop that has printed no reading by then never will: the channel opened
// and hung, or never opened at all.
const FIRST_FRAME_MS = 15000;
// Loops in a row that ended before giving one reading.
const MAX_FAILS = 3;
// Frames in a row without CPU figures: not a Linux host.
const MAX_BAD_FRAMES = 2;
// Output that has not reached a K_END by this size is not the loop talking.
const MAX_BUF = 1024 * 1024;
const RETRY_MS = 2000, RETRY_MAX_MS = 60000;
// A loop that lived this long before it ended starts the backoff over.
const STABLE_MS = 60000;
// With no one subscribed, the loop is kept this long, so switching tabs (or
// remounting the grid) hands it over instead of closing a channel and
// opening another.
const LINGER_MS = 5000;

function fmtUptime(sec) {
    sec = Math.floor(sec);
    if (sec < 60) return sec + 's';
    const m = Math.floor(sec / 60);
    if (m < 60) return m + 'm ' + (sec % 60) + 's';
    const h = Math.floor(m / 60);
    if (h < 24) return h + 'h ' + (m % 60) + 'm';
    const d = Math.floor(h / 24);
    return d + 'd ' + (h % 24) + 'h';
}

// --- reading a frame -------------------------------------------------------
// Shared with the grid, which shows the same figures in its pane headers.

// The frame's sections, each a list of lines. Only a whole line that looks
// like a marker starts one, so a user or host name beginning K_ cannot.
function sections(text) {
    const sec = {}; let key = null;
    for (const raw of String(text).split('\n')) {
        const line = raw.replace(/\r$/, '');
        if (/^K_[A-Z]+$/.test(line.trim())) { key = line.trim(); sec[key] = []; continue; }
        if (key) sec[key].push(line);
    }
    return sec;
}

// Total and idle jiffies from the aggregate cpu line of /proc/stat. Only the
// first eight fields count: guest and guest_nice are already included in
// user and nice, so adding them counted a VM host's guests twice.
function cpuTimes(line) {
    const f = String(line || '').trim().split(/\s+/);
    if (f[0] !== 'cpu') return null;
    const n = f.slice(1, 9).map(Number);
    if (n.length < 4 || n.some(x => !isFinite(x))) return null;
    return { total: n.reduce((a, b) => a + b, 0), idle: n[3] + (n[4] || 0) };
}

// Bytes in and out across the interfaces that carry the host's own traffic:
// the physical NICs, else the default route's interface, else everything but
// loopback. Summing bridges, taps and veths as well counted every packet of
// a hypervisor or container host two to four times.
function netBytes(sec) {
    const listed = k => new Set((sec[k] || []).map(l => l.trim()).filter(Boolean));
    const phys = listed('K_PHY'), route = listed('K_ROUTE');
    const rows = (sec.K_NET || []).map(l => {
        const idx = l.indexOf(':');
        if (idx < 0) return null;
        const n = l.slice(idx + 1).trim().split(/\s+/).map(Number);
        return n.length >= 9 ? { iface: l.slice(0, idx).trim(), rx: n[0] || 0, tx: n[8] || 0 } : null;
    }).filter(Boolean);
    const choices = [phys.size && (i => phys.has(i)), route.size && (i => route.has(i)), i => i !== 'lo'];
    for (const keep of choices) {
        if (!keep) continue;
        const used = rows.filter(r => keep(r.iface));
        if (!used.length) continue;
        return {
            rx: used.reduce((a, r) => a + r.rx, 0), tx: used.reduce((a, r) => a + r.tx, 0),
            ifaces: used.map(r => r.iface).sort().join(' ')
        };
    }
    return null;
}

// MemTotal and MemAvailable, in kB.
function memInfo(sec) {
    let total = 0, avail = 0;
    (sec.K_MEM || []).forEach(l => {
        const m = l.match(/(MemTotal|MemAvailable):\s+(\d+)/);
        if (m) { if (m[1] === 'MemTotal') total = +m[2]; else avail = +m[2]; }
    });
    return total ? { total, avail } : null;
}

// The counters in a frame that rates are taken from. `up` is the server's
// uptime when the frame was printed, which times the frame where it was made:
// frames can arrive here bunched together, so the local clock cannot.
function readings(sec) {
    const first = k => (sec[k] && sec[k][0]) || '';
    return { up: parseFloat(first('K_UP')), cpu: cpuTimes(first('K_CPU')), net: netBytes(sec) };
}

// What changed between two readings: CPU busy as a percentage, network in
// Mb/s over the seconds that passed on the server.
function rates(prev, cur) {
    const r = {};
    if (!prev || !cur) return r;
    const secs = cur.up - prev.up;
    // A reboot or another host behind the session (uptime went back), or a
    // reading more than 10 s old (a tab shown again after a while), whose
    // average says nothing about now; a lingering loop is never that far
    // behind. Unknown uptimes compare as NaN and pass, so CPU still works.
    // The 10 is written here rather than as a constant so the function can
    // be lifted out on its own (a test does).
    if (secs < 0 || secs > 10) return r;
    if (prev.cpu && cur.cpu && cur.cpu.total > prev.cpu.total) {
        const dt = cur.cpu.total - prev.cpu.total, di = cur.cpu.idle - prev.cpu.idle;
        r.cpu = Math.max(0, Math.min(100, 100 * (dt - di) / dt));
    }
    // A different set of interfaces is a different sum, not traffic.
    if (prev.net && cur.net && prev.net.ifaces === cur.net.ifaces && secs > 0) {
        r.down = Math.max(0, (cur.net.rx - prev.net.rx) * 8 / 1e6 / secs);
        r.up = Math.max(0, (cur.net.tx - prev.net.tx) * 8 / 1e6 / secs);
    }
    return r;
}

// One frame into tab.monitor, the status bar's figures.
function parseSample(tab, text) {
    const sec = sections(text);
    const first = k => (sec[k] && sec[k][0]) || '';
    const cur = readings(sec);
    const r = rates(tab._monPrev, cur);
    tab._monPrev = cur;
    const mon = { host: (first('K_HOST') || tab.title || '').trim() };

    mon.uptime = fmtUptime(cur.up || 0);
    if (r.cpu != null) mon.cpu = r.cpu;

    const mem = memInfo(sec);
    if (mem) { mon.memTotal = mem.total / 1048576; mon.memUsed = (mem.total - mem.avail) / 1048576; }

    if (r.down != null) { mon.down = r.down; mon.up = r.up; }

    const dfRow = (sec['K_DF'] || [])[ (sec['K_DF'] || []).length - 1 ] || '';
    const dm = dfRow.match(/(\d+)%/);
    if (dm) mon.disk = +dm[1];

    const counts = {};
    (sec['K_WHO'] || []).forEach(l => { const u = l.trim().split(/\s+/)[0]; if (u) counts[u] = (counts[u] || 0) + 1; });
    const users = Object.keys(counts);
    mon.userCount = users.reduce((a, u) => a + counts[u], 0);
    mon.users = users.map(u => `${u} x${counts[u]}`).join(', ');

    tab.monitor = mon;
}

// Cuts the complete frames off the front of what the loop has printed so far.
// K_END counts only as a whole line of its own.
function takeFrames(buf) {
    const frames = [];
    const re = /(?<![^\n])K_END\r?\n/g;
    let start = 0, m;
    while ((m = re.exec(buf))) {
        frames.push(buf.slice(start, m.index));
        start = re.lastIndex;
    }
    return { frames, rest: buf.slice(start) };
}

// --- the loop, one per connection --------------------------------------------
// tab._sampler holds it for the tab's current connection:
//   subs        who wants frames: key -> { frame(text), unavailable() }
//   run         the exec in progress, or null; every handler of a run checks
//               run.done, so nothing a finished run hears can touch a newer one
//   unavailable this connection gave up; nothing is asked of it again

// The sampler for the tab's current connection. A new connection starts
// over: the old loop went down with the old connection, and a host that
// could not be read before may be readable now.
function samplerOf(tab) {
    const old = tab._sampler;
    if (old && old.client === tab.client) return old;
    if (old) shutdown(old);
    tab.monitorUnavailable = false;
    tab._sampler = {
        client: tab.client, subs: old ? old.subs : new Map(), run: null,
        fails: 0, bad: 0, restarts: 0, unavailable: false, retryTimer: null, lingerTimer: null
    };
    return tab._sampler;
}

function isLive(tab, s) {
    return !tab.closed && tab.connected && !!tab.client && tab.client === s.client;
}

function subscribe(tab, key, handler) {
    if (!tab || tab.closed || !tab.client) return;
    const s = samplerOf(tab);
    s.subs.set(key, handler);
    if (s.unavailable) return tell(handler, 'unavailable', key);
    sync(tab);
}

function unsubscribe(tab, key) {
    const s = tab && tab._sampler;
    if (!s) return;
    s.subs.delete(key);
    sync(tab);
}

// Runs the loop while anyone is subscribed to a live connection. A closed,
// dropped or replaced connection stops it at once; no subscribers, after
// LINGER_MS.
function sync(tab) {
    const s = tab._sampler;
    if (!s) return;
    if (!isLive(tab, s)) return shutdown(s);
    if (!s.subs.size) return linger(s);
    clearTimeout(s.lingerTimer); s.lingerTimer = null;
    if (!s.unavailable && !s.run && !s.retryTimer) startRun(tab, s);
}

function linger(s) {
    clearTimeout(s.retryTimer); s.retryTimer = null;
    if (!s.run || s.lingerTimer) return;
    s.lingerTimer = setTimeout(() => { s.lingerTimer = null; if (!s.subs.size) shutdown(s); }, LINGER_MS);
}

function startRun(tab, s) {
    const run = { stream: null, buf: '', decoder: new StringDecoder('utf8'), frames: 0, started: Date.now(), done: false, watchdog: null };
    s.run = run;
    // Without this, a channel that opens and never prints (or never opens)
    // left "Reading metrics…" on screen for the life of the tab.
    run.watchdog = setTimeout(() => {
        if (!run.done && !run.frames) giveUp(tab, s, 'no metrics within ' + FIRST_FRAME_MS / 1000 + 's');
    }, FIRST_FRAME_MS);
    try {
        s.client.exec(SAMPLER_CMD, (err, stream) => {
            // Stopped while the channel was opening. Left open, it would hold
            // one of the server's few session slots until the connection drops.
            if (run.done) return closeStream(stream);
            if (err) { errors.record('monitor', err, tab.title); return endRun(tab, s, run); }
            run.stream = stream;
            errors.guardStream(stream, 'monitor');
            // A channel can emit 'error' without ever emitting 'close'.
            stream.on('error', () => endRun(tab, s, run));
            stream.on('close', () => endRun(tab, s, run));
            stream.on('data', d => onData(tab, s, run, d));
            // Unread stderr fills the channel window and stalls stdout with it.
            if (stream.stderr) stream.stderr.on('data', () => {});
        });
    } catch (e) { errors.record('monitor', e, tab.title); endRun(tab, s, run); }
}

function onData(tab, s, run, chunk) {
    if (run.done) return;
    const cut = takeFrames(run.buf + run.decoder.write(chunk));
    run.buf = cut.rest;
    for (const text of cut.frames) {
        onFrame(tab, s, run, text);
        if (run.done) return;
    }
    if (run.buf.length > MAX_BUF) { run.buf = ''; badFrame(tab, s); }
}

function onFrame(tab, s, run, text) {
    // A host without /proc (BSD, macOS, an appliance's shell) still prints
    // every marker. Counted as readings, its frames kept "Reading metrics…"
    // up forever while the loop ran on.
    if (!cpuTimes((sections(text).K_CPU || [])[0])) return badFrame(tab, s);
    s.bad = 0;
    if (!run.frames++) { clearTimeout(run.watchdog); s.fails = 0; }
    s.subs.forEach((h, key) => tell(h, 'frame', key, text));
}

function badFrame(tab, s) {
    if (++s.bad >= MAX_BAD_FRAMES) giveUp(tab, s, 'the host prints no CPU figures (not Linux?)');
}

// The loop ended without being asked to: the server closed it, the channel
// failed, or it never opened. Another starts after a growing pause, unless
// this host keeps ending it before a single reading.
function endRun(tab, s, run) {
    if (run.done) return;
    run.done = true;
    clearTimeout(run.watchdog);
    closeStream(run.stream);
    if (s.run === run) s.run = null;
    if (!isLive(tab, s)) return;
    if (!run.frames && ++s.fails >= MAX_FAILS) return giveUp(tab, s, 'the metrics loop ended ' + MAX_FAILS + ' times without a reading');
    if (!s.subs.size) return;
    if (Date.now() - run.started >= STABLE_MS) s.restarts = 0;
    const wait = Math.min(RETRY_MAX_MS, RETRY_MS * Math.pow(2, s.restarts++));
    s.retryTimer = setTimeout(() => { s.retryTimer = null; sync(tab); }, wait);
}

// This connection will not give metrics; stop asking for as long as it lasts.
function giveUp(tab, s, why) {
    errors.record('monitor', new Error(why), tab.title);
    shutdown(s);
    s.unavailable = true;
    if (tab._sampler !== s) return;
    tab.monitorUnavailable = true;
    // Old figures would otherwise stay on screen as if they were live.
    tab.monitor = null;
    s.subs.forEach((h, key) => tell(h, 'unavailable', key));
    refreshStatus(tab);
}

// Stops the loop and anything waiting to restart it. Not a failure.
function shutdown(s) {
    clearTimeout(s.retryTimer); s.retryTimer = null;
    clearTimeout(s.lingerTimer); s.lingerTimer = null;
    const run = s.run;
    s.run = null;
    if (!run) return;
    run.done = true;
    clearTimeout(run.watchdog);
    closeStream(run.stream);
}

function closeStream(stream) {
    if (stream) { try { stream.close(); } catch (e) {} }
}

function tell(handler, what, key, arg) {
    if (handler && typeof handler[what] === 'function') errors.attempt(() => handler[what](arg), 'monitor.' + key);
}

function refreshStatus(tab) {
    if (RT.activeTabId === tab.id && !tab.closed) {
        errors.attempt(() => require('./statusbar').updateStatusBar(), 'statusbar');
    }
}

// --- the status bar ----------------------------------------------------------
// It shows the active tab, so only that tab subscribes for it.

function start(tab) {
    if (!tab || tab.closed || !tab.connected || !tab.client) return;
    subscribe(tab, 'status', { frame: text => { parseSample(tab, text); refreshStatus(tab); } });
}

function stop(tab) {
    unsubscribe(tab, 'status');
}

function setActive(activeId) {
    RT.tabs.forEach(t => {
        if (t.type !== 'terminal') return;
        if (t.id === activeId && t.connected) start(t);
        else stop(t);
    });
}

module.exports = { stop, setActive, subscribe, unsubscribe, sections, readings, rates, memInfo };
