// The port scanner's work, kept apart from its DOM: expand the targets, find
// which hosts are up, sweep their ports with TCP connects and hand each open
// port to the engine to identify. Every connection goes through
// transport.openStream, so a scan "from" an SSH tab happens entirely on the
// far side of that tab's forwardOut.
const net = require('net');
const transport = require('../transport');
const engine = require('./engine');
const errors = require('../errors');

const SERVICES = {
    20: 'FTP-data', 21: 'FTP', 22: 'SSH', 23: 'Telnet', 25: 'SMTP', 37: 'Time', 43: 'WHOIS', 53: 'DNS',
    67: 'DHCP', 68: 'DHCP', 69: 'TFTP', 79: 'Finger', 80: 'HTTP', 88: 'Kerberos', 110: 'POP3', 111: 'RPCbind',
    113: 'Ident', 119: 'NNTP', 123: 'NTP', 135: 'MSRPC', 137: 'NetBIOS', 138: 'NetBIOS', 139: 'NetBIOS',
    143: 'IMAP', 161: 'SNMP', 162: 'SNMP', 179: 'BGP', 389: 'LDAP', 443: 'HTTPS', 445: 'SMB', 465: 'SMTPS',
    500: 'IKE', 514: 'Syslog', 515: 'LPD', 520: 'RIP', 587: 'SMTP', 623: 'IPMI', 636: 'LDAPS', 993: 'IMAPS',
    995: 'POP3S', 1025: 'MS-RPC', 1080: 'SOCKS', 1194: 'OpenVPN', 1433: 'MSSQL', 1521: 'Oracle', 1723: 'PPTP',
    1883: 'MQTT', 2049: 'NFS', 2082: 'cPanel', 2083: 'cPanel', 2181: 'ZooKeeper', 2222: 'SSH-alt', 2375: 'Docker',
    2376: 'Docker-TLS', 2483: 'Oracle', 2484: 'Oracle', 3000: 'Dev/Grafana', 3128: 'Squid', 3306: 'MySQL',
    3389: 'RDP', 3690: 'SVN', 4444: 'Metasploit', 4646: 'Nomad', 4789: 'VXLAN', 5000: 'UPnP/Flask', 5060: 'SIP',
    5432: 'PostgreSQL', 5555: 'ADB', 5601: 'Kibana', 5672: 'AMQP', 5900: 'VNC', 5984: 'CouchDB', 6000: 'X11',
    6379: 'Redis', 6443: 'K8s-API', 6667: 'IRC', 7001: 'WebLogic', 8000: 'HTTP-alt', 8008: 'HTTP-alt',
    8080: 'HTTP-proxy', 8081: 'HTTP-alt', 8083: 'HTTP-alt', 8086: 'InfluxDB', 8088: 'HTTP-alt', 8443: 'HTTPS-alt',
    8888: 'HTTP-alt', 9000: 'SonarQube', 9090: 'Prometheus', 9092: 'Kafka', 9200: 'Elasticsearch', 9300: 'Elastic',
    9418: 'Git', 9999: 'HTTP-alt', 10000: 'Webmin', 11211: 'Memcached', 15672: 'RabbitMQ', 27017: 'MongoDB',
    27018: 'MongoDB', 3299: 'SAP', 5938: 'TeamViewer', 6660: 'IRC', 8090: 'HTTP-alt'
};
const COMMON_PORTS = Object.keys(SERVICES).map(Number).sort((a, b) => a - b);

// Asked of every host before its ports are swept: any answer, accepted or
// refused, means something is there. Ping needs ICMP, which an SSH tunnel
// cannot carry.
const DISCOVERY_PORTS = [22, 80, 443, 445, 3389, 135, 139, 21, 23, 25, 53, 8080, 8443, 3306, 5900, 111];

// D8: through SSH every connection is a channel sshd opens for us, all on one
// TCP connection, so the caps are far lower than from this machine.
const CAPS = Object.freeze({
    direct: Object.freeze({ rate: 5000, inFlight: 1500, detect: 32 }),
    ssh: Object.freeze({ rate: 100, inFlight: 32, detect: 4 })
});
const MAX_HOSTS = 4096;
const MAX_PROBES = 1000000;
// How often the sweep tops up its connects. Only the latency of a refill, not
// the rate: that comes from the clock (see pump).
const TICK_MS = 50;
// Monotonic, so a clock change cannot bank a burst or stall the sweep.
const now = () => (typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now());

// --- targets ---------------------------------------------------------------

function ipToInt(ip) { const p = ip.split('.'); if (p.length !== 4) return null; let n = 0; for (const s of p) { const x = Number(s); if (!Number.isInteger(x) || x < 0 || x > 255 || s === '') return null; n = (n * 256) + x; } return n >>> 0; }
function intToIp(n) { return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.'); }

function parseSpec(spec) {
    spec = spec.trim();
    if (spec.includes('/')) {
        const [ip, bitsS] = spec.split('/'); const base = ipToInt(ip); const bits = parseInt(bitsS, 10);
        if (base == null || isNaN(bits) || bits < 0 || bits > 32) return null;
        const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
        const netw = (base & mask) >>> 0; const bcast = (netw | (~mask >>> 0)) >>> 0;
        return { start: netw, end: bcast };
    }
    if (spec.includes('-')) {
        const [a, b] = spec.split('-').map(s => s.trim());
        const start = ipToInt(a); if (start == null) return null;
        let end;
        if (b.includes('.')) end = ipToInt(b);
        else { const lo = parseInt(b, 10); if (isNaN(lo) || lo < 0 || lo > 255) return null; end = (((start & 0xffffff00) >>> 0) | lo) >>> 0; }
        if (end == null) return null;
        return { start: Math.min(start, end), end: Math.max(start, end) };
    }
    const one = ipToInt(spec); if (one == null) return null; return { start: one, end: one };
}
function expandSpecs(input) {
    const specs = input.split(',').map(s => s.trim()).filter(Boolean);
    if (!specs.length) return { error: 'Enter at least one IP range.' };
    const ips = [], seen = new Set();
    for (const s of specs) {
        const r = parseSpec(s);
        if (!r) return { error: 'Invalid range: ' + s };
        if (r.end - r.start > 65535) return { error: 'Range too large: ' + s + ' (max 65,536 IPs).' };
        for (let n = r.start; n <= r.end; n++) {
            if (!seen.has(n)) { seen.add(n); ips.push(intToIp(n)); if (ips.length > 65536) return { error: 'Too many IPs total (max 65,536).' }; }
        }
    }
    return { ips };
}

const HOSTNAME = /^(?=.{1,253}$)[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9])?(?:\.[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9])?)*$/i;

// One host name, one IP (v4 or v6), or comma-separated IPv4 ranges and CIDR blocks.
// -> { name } | { hosts: [ip] } | { error }
function parseTargets(input) {
    const text = String(input == null ? '' : input).trim();
    if (!text) return { error: 'Enter a host name, an IP address, a CIDR block or a range.' };
    if (net.isIP(text)) return { hosts: [text] };
    if (text.split(',').some(s => net.isIPv6(s.trim().split(/[/-]/)[0]))) return { error: 'IPv6 ranges are not supported; enter a single IPv6 address, or an IPv4 CIDR block or range.' };
    // Ranges and CIDR blocks are digits only; anything with a letter is a name.
    if (!/[,/\s]/.test(text) && /[a-z_]/i.test(text)) {
        const name = text.replace(/\.$/, '');
        if (!HOSTNAME.test(name)) return { error: '"' + text + '" is not a valid host name, IP address, CIDR block or range.' };
        return { name };
    }
    const r = expandSpecs(text);
    if (r.error) return { error: r.error.replace(/([^.])$/, '$1.') + ' Use a host name, an IP, a CIDR block (10.0.0.0/24) or a range (10.0.0.1-50).' };
    if (r.ips.length > MAX_HOSTS) return { error: 'That is ' + r.ips.length.toLocaleString('en-US') + ' hosts; a port scan takes at most ' + MAX_HOSTS.toLocaleString('en-US') + ' (a /20). Narrow the range, or scan it in parts.' };
    return { hosts: r.ips };
}

// --- whose network a target is on ----------------------------------------------

// Addresses that stay inside the user's own networks: RFC 1918, CGNAT
// (RFC 6598), loopback and link-local; for IPv6 loopback, link-local and ULA.
const LOCAL_V4 = [['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16]]
    .map(([ip, bits]) => ({ base: ipToInt(ip), mask: (0xffffffff << (32 - bits)) >>> 0 }));

// "fe80::1%eth0" -> eight 16-bit words; an embedded dotted IPv4 tail becomes two.
function v6Words(ip) {
    const s = ip.replace(/%.*$/, '').replace(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/, (m, a, b, c, d) => ((a << 8) | b).toString(16) + ':' + ((c << 8) | d).toString(16));
    const [head, tail] = s.split('::');
    const a = head ? head.split(':') : [], b = tail ? tail.split(':') : [];
    const gap = tail === undefined ? [] : new Array(Math.max(0, 8 - a.length - b.length)).fill('0');
    return a.concat(gap, b).map(x => parseInt(x, 16) || 0);
}

function isLocalAddress(ip) {
    const s = String(ip || '').trim();
    if (net.isIPv4(s)) { const n = ipToInt(s); return LOCAL_V4.some(r => ((n & r.mask) >>> 0) === r.base); }
    if (!net.isIPv6(s)) return false;
    const w = v6Words(s);
    if (w.slice(0, 5).every(x => !x) && w[5] === 0xffff) return isLocalAddress(intToIp(((w[6] << 16) | w[7]) >>> 0));
    if (w.slice(0, 7).every(x => !x) && w[7] === 1) return true;
    return (w[0] & 0xffc0) === 0xfe80 || (w[0] & 0xfe00) === 0xfc00;
}

// A name cannot be judged before it is resolved, and through SSH only the far
// side resolves it. Names that can only mean a local machine (one label,
// localhost, the mDNS and private-use suffixes) count as local; any other name
// may be public, which costs a confirmation at most.
const LOCAL_NAME = /^(?:[^.]+|.+\.(?:localhost|local|lan|internal|home\.arpa|localdomain))$/i;

// The public addresses (or the name) a parsed target reaches; [] when all local.
function publicTargets(t) {
    if (!t) return [];
    if (t.name) return LOCAL_NAME.test(t.name) ? [] : [t.name];
    return (t.hosts || []).filter(ip => !isLocalAddress(ip));
}

// --- naming ----------------------------------------------------------------

// The engine's service keys; inside TLS the same service goes by its secure name.
const NAMES = { ssh: 'SSH', ftp: 'FTP', http: 'HTTP' };
const OVER_TLS = { ftp: 'FTPS', http: 'HTTPS' };

const serviceName = (key, tls) => (tls && OVER_TLS[key]) || NAMES[key];

// What the port number alone suggests, as an engine service key.
function portKey(port) {
    const n = SERVICES[port] || '';
    if (/^SSH/.test(n)) return 'ssh';
    if (n === 'FTP') return 'ftp';
    if (/^HTTPS/.test(n)) return 'https';
    if (/^HTTP/.test(n)) return 'http';
    return null;
}

function genericBanner(s) {
    const line = (String(s).split(/\r?\n|\\n/)[0] || '').replace(/\\x[0-9a-f]{2}/gi, '').replace(/[^\x20-\x7e]/g, '').trim();
    return line ? 'banner: ' + line.slice(0, 40) : 'unknown';
}

// Three kinds of answer, kept apart: a protocol the engine actually
// recognised; a guess from the port number alone (a database, for one, says
// nothing the engine can place), marked "by port"; and a port nothing is known
// about. TLS with nothing recognised inside, a bare banner line or silence
// never overrules the port's guess.
function applyDetection(entry, res) {
    const known = SERVICES[entry.port] || null;
    entry.pending = false;
    entry.product = res.product || null;
    entry.version = res.version || null;
    entry.tls = res.tls || null;
    entry.cert = res.cert || null;
    entry.banner = res.banner || null;
    entry.extra = res.extra || {};
    if (res.service) {
        entry.service = serviceName(res.service, !!res.tls);
        entry.key = res.service;
        entry.identified = true;
        entry.byPort = false;
    } else if (known) {
        entry.service = known;
        entry.identified = false;
        entry.byPort = true;
    } else {
        entry.service = res.tls ? 'TLS' : res.banner ? genericBanner(res.banner) : 'unknown';
        entry.key = null;
        entry.identified = false;
        entry.byPort = false;
    }
    return entry;
}

// --- progress --------------------------------------------------------------

function fmtEta(ms) {
    const s = Math.max(1, Math.round(ms / 1000));
    return s < 60 ? '~' + s + ' s' : '~' + Math.round(s / 60) + ' min';
}

// "Discovery 42/254 hosts · Ports 61% · Identifying 7 · 19 open · ~2 min"
function progressText(p) {
    const parts = [];
    if (p.discovery) parts.push('Discovery ' + p.discovery.done + '/' + p.discovery.total + ' hosts');
    parts.push('Ports ' + p.portsPct + '%');
    if (p.identifying) parts.push('Identifying ' + p.identifying);
    parts.push(p.open + ' open');
    if (p.eta != null) parts.push(fmtEta(p.eta));
    return parts.join(' · ');
}

function countsText(p) {
    const parts = [p.open + ' open', p.closed + ' closed', p.filtered + ' filtered'];
    if (p.errors) parts.push(p.errors + ' failed');
    return parts.join(' · ');
}

// The line the status shows once the port sweep is over, finished or not.
function summaryText(scan) {
    const p = scan.progress();
    let head;
    if (p.discovery) head = p.discovery.up + ' of ' + p.discovery.total + ' hosts up, ' + scan.ports.length + ' ports each';
    else head = scan.ports.length + ' ports probed on ' + scan.label;
    return head + ' · ' + countsText(p);
}

// --- the scan --------------------------------------------------------------

function tunnelNote(title) {
    return 'Through "' + title + '": every connection is opened by that server, so the scan is capped at ' +
        CAPS.ssh.rate + ' ports/s and ' + CAPS.ssh.inFlight + ' connections at a time. Hosts are found by TCP connects, not ping, and names are resolved by that server.';
}

// o: { hosts: [ip] | name, ports, route, rate, timeout,
//      detectOptions?, openStream?, lookup?, engine?, routeAlive? }
function createScan(o) {
    const route = o.route && o.route.kind === 'ssh' ? { kind: 'ssh', tabId: o.route.tabId } : { kind: 'direct' };
    const tunnelled = route.kind === 'ssh';
    const caps = tunnelled ? CAPS.ssh : CAPS.direct;
    const rate = Math.min(caps.rate, Math.max(1, Math.floor(Number(o.rate)) || 1000));
    const timeout = Math.min(5000, Math.max(1, Math.floor(Number(o.timeout)) || 1000));
    const ports = (o.ports || []).slice();
    const open = o.openStream || transport.openStream;
    const lookup = o.lookup || (h => require('dns').promises.lookup(h));
    const routeAlive = o.routeAlive || (() => transport.sshRoutes().some(r => r.tabId === route.tabId));
    const detectOpts = Object.assign({ concurrency: caps.detect }, o.detectOptions || {});
    const eng = o.engine || engine.createEngine(detectOpts);
    const detectConnectTimeout = detectOpts.connectTimeout || engine.DEFAULTS.connectTimeout;
    const ac = new AbortController();
    const listeners = {};
    const emit = (ev, ...a) => (listeners[ev] || []).forEach(f => {
        try { f(...a); } catch (e) { errors.record('scan.' + ev, e); }
    });

    let finished;
    const whenDone = new Promise(r => { finished = r; });
    let timer = null, watch = null, inFlight = 0, sweepOver = false;
    // The pacing token bucket: connects earned at `rate` per second since the
    // last fill, never more than maxInFlight banked.
    let tokens = 0, filledAt = 0;
    // Channels sshd still holds for us, which can outlive their results: a
    // timed-out open stays pending there until its own connect gives up.
    let held = 0, detectHeld = 0;
    const detectWaiters = [];
    const discQueue = [];   // hosts still to be asked whether they are up
    const portQueue = [];   // hosts found up whose ports are still to be swept
    let turn = 0;

    const scan = {
        route, tunnelled, ports, rate, timeout,
        name: o.name || null, label: '', addr: null,
        hosts: new Map(), list: [],
        phase: 'idle', stopReason: null, error: null,
        counts: { open: 0, closed: 0, filtered: 0, errors: 0 },
        disc: null, portJobs: { done: 0 }, pending: 0, started: 0,
        maxInFlight: 0,
        on(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); return scan; },
        start, cancel: () => stop('cancelled'), progress, done: () => whenDone
    };

    function hostRecord(addr) {
        const h = { addr, name: null, up: false, decided: false, discIdx: 0, discLeft: 0, portIdx: 0, swept: 0,
            open: [], closed: 0, filtered: 0, errors: 0, listed: false };
        scan.hosts.set(addr, h);
        return h;
    }

    function progress() {
        const d = scan.disc;
        const undecided = d ? d.total - d.done : 0;
        const denom = ports.length * (d ? d.up + undecided : 1);
        const pct = sweepOver ? 100 : denom ? Math.min(100, Math.floor(100 * scan.portJobs.done / denom)) : 0;
        const p = {
            phase: scan.phase, discovery: d ? { done: d.done, total: d.total, up: d.up } : null,
            portsPct: pct, identifying: scan.pending,
            open: scan.counts.open, closed: scan.counts.closed, filtered: scan.counts.filtered, errors: scan.counts.errors,
            eta: null
        };
        const elapsed = Date.now() - scan.started;
        const frac = d ? (d.done / d.total + pct / 100) / 2 : pct / 100;
        if (scan.phase === 'running' && !sweepOver && elapsed >= 3000 && frac >= 0.02) p.eta = elapsed / frac * (1 - frac);
        return p;
    }

    async function start() {
        if (scan.phase !== 'idle') return whenDone;
        scan.started = Date.now();
        if (tunnelled && !routeAlive()) {
            stop('route-lost', new transport.TransportError(transport.CODES.NOT_CONNECTED, 'The SSH session is not connected.'));
            return whenDone;
        }
        let hosts = o.hosts;
        if (!hosts || !hosts.length) {
            // Resolve once and scan the address: connecting by name looked it up
            // again for every port, and a round-robin name got different
            // machines' ports merged into one table. Through SSH the name is the
            // far side's to resolve, since only it may know it.
            if (tunnelled) hosts = [scan.name];
            else {
                scan.phase = 'resolving';
                emit('progress');
                let addr;
                try { addr = (await lookup(scan.name)).address; }
                catch (e) {
                    if (scan.phase === 'resolving') stop('unresolved', Object.assign(new Error('Could not resolve "' + scan.name + '".'), { cause: e }));
                    return whenDone;
                }
                // Cancelled, or the tab closed, while the lookup was in flight.
                if (scan.phase !== 'resolving') return whenDone;
                hosts = [addr];
            }
        }
        const single = hosts.length === 1;
        scan.addr = single ? hosts[0] : null;
        scan.label = single ? (scan.name && scan.name !== hosts[0] ? scan.name + ' (' + hosts[0] + ')' : hosts[0]) : hosts.length + ' hosts';
        for (const addr of hosts) {
            const h = hostRecord(addr);
            if (single) {
                h.name = scan.name;
                h.up = h.decided = true;
                portQueue.push(h);
            } else discQueue.push(h);
        }
        if (!single) scan.disc = { total: hosts.length, done: 0, up: 0 };
        scan.phase = 'running';
        const perTick = Math.max(1, Math.ceil(rate / 20));
        // Identification's channels come out of the same D8 budget, not on top of it.
        scan.maxInFlight = Math.min(caps.inFlight - (tunnelled ? caps.detect : 0), Math.max(perTick, rate));
        // The first tick's worth goes out at once, as it always has.
        tokens = Math.min(scan.maxInFlight, perTick);
        filledAt = now();
        timer = setInterval(pump, TICK_MS);
        if (tunnelled) watch = setInterval(checkRoute, 250);
        emit('progress');
        pump();
        return whenDone;
    }

    function checkRoute() {
        if (!routeAlive()) stop('route-lost', new transport.TransportError(transport.CODES.NOT_CONNECTED, 'The SSH session is not connected.'));
    }

    function nextDisc() {
        while (discQueue.length) {
            const h = discQueue[0];
            if (h.decided || h.discIdx >= DISCOVERY_PORTS.length) { discQueue.shift(); continue; }
            h.discLeft++;
            return { kind: 'disc', host: h, port: DISCOVERY_PORTS[h.discIdx++] };
        }
        return null;
    }
    function nextPort() {
        while (portQueue.length) {
            const h = portQueue[0];
            if (h.portIdx >= ports.length) { portQueue.shift(); continue; }
            return { kind: 'port', host: h, port: ports[h.portIdx++] };
        }
        return null;
    }
    // Hosts already found are swept while discovery goes on, alternately, so
    // neither waits for the other to finish.
    function nextJob() {
        turn ^= 1;
        return turn ? (nextPort() || nextDisc()) : (nextDisc() || nextPort());
    }

    // A fixed batch per tick made the rate whatever the timer allowed: a busy
    // renderer firing every 100 ms halved it, a hidden window's 1 s timers cut
    // it to a twentieth. The budget is what the elapsed time has earned.
    function pump() {
        if (scan.phase !== 'running' || sweepOver) return;
        const t = now();
        tokens = Math.min(scan.maxInFlight, tokens + rate * (t - filledAt) / 1000);
        filledAt = t;
        while (tokens >= 1 && held < scan.maxInFlight) {
            const job = nextJob();
            if (!job) break;
            tokens--;
            launch(job);
        }
        maybeSweepOver();
    }

    // A sweep connect is answered and dropped at once. destroy() closes with a
    // FIN, which leaves this side's port in TIME_WAIT (~120 s on Windows):
    // sweeping 1-65535 against a host or middlebox that accepts every port ran
    // out of ephemeral ports in seconds, failing the rest of the scan and the
    // user's SSH tabs for minutes. A reset leaves no TIME_WAIT. Channels through
    // SSH are sshd's sockets, not ours, and have no reset to send.
    function drop(s) {
        if (!s) return;
        if (!tunnelled && typeof s.resetAndDestroy === 'function') {
            try { s.resetAndDestroy(); return; } catch (e) { /* not a TCP handle: close it as before */ }
        }
        try { s.destroy(); } catch (e) {}
    }

    function launch(job) {
        inFlight++;
        held++;
        const free = () => { held--; };
        let p;
        try { p = open({ host: job.host.addr, port: job.port }, route, { timeout, signal: ac.signal }); }
        catch (e) { p = Promise.reject(e); }
        Promise.resolve(p).then(s => {
            drop(s);
            free();
            settle(job, 'open');
        }, e => {
            freeWhenAnswered(e, free);
            settle(job, outcome(e), e);
        });
    }

    function freeWhenAnswered(e, free) {
        if (e && e.settled && typeof e.settled.then === 'function') e.settled.then(free, free);
        else free();
    }

    function outcome(e) {
        const C = transport.CODES;
        switch (e && e.code) {
            case C.REFUSED: return 'closed';
            case C.CONNECT_TIMEOUT: case C.UNREACHABLE: return 'filtered';
            case C.FORWARD_PROHIBITED: return 'prohibited';
            case C.NOT_CONNECTED: return 'lost';
            case C.ABORTED: return 'aborted';
            default: return 'error';
        }
    }

    function settle(job, out, err) {
        inFlight--;
        if (scan.phase !== 'running') return;
        if (out === 'prohibited') return stop('forward-prohibited', err);
        if (out === 'lost') return stop('route-lost', err);
        const h = job.host;
        if (job.kind === 'disc') {
            h.discLeft--;
            if (!h.decided && (out === 'open' || out === 'closed')) {
                h.decided = h.up = true;
                scan.disc.done++; scan.disc.up++;
                portQueue.push(h);
                emit('host', h);
            } else if (!h.decided && h.discLeft === 0 && h.discIdx >= DISCOVERY_PORTS.length) {
                h.decided = true;
                scan.disc.done++;
            }
        } else {
            scan.portJobs.done++;
            h.swept++;
            if (out === 'open') addOpen(h, job.port);
            else if (out === 'closed') { h.closed++; scan.counts.closed++; }
            else if (out === 'filtered') { h.filtered++; scan.counts.filtered++; }
            else { h.errors++; scan.counts.errors++; }
            if (h.swept === ports.length && !h.listed) { h.listed = true; scan.list.push(h); emit('host', h); }
        }
        emit('progress');
        maybeSweepOver();
    }

    function maybeSweepOver() {
        if (sweepOver || scan.phase !== 'running' || inFlight) return;
        if (discQueue.some(h => !h.decided && h.discIdx < DISCOVERY_PORTS.length)) return;
        if (portQueue.some(h => h.portIdx < ports.length)) return;
        sweepOver = true;
        clearInterval(timer); timer = null;
        // The sweep ending is not the scan ending: identification of the last
        // ports found is still running. Killing it here is what reported every
        // late-found port as "unknown".
        if (!scan.pending) return finish();
        scan.phase = 'identifying';
        emit('progress');
    }

    function addOpen(h, port) {
        const known = SERVICES[port] || null;
        const entry = {
            host: h.addr, port, service: known || 'identifying…',
            key: portKey(port), identified: false, byPort: !!known, pending: true,
            product: null, version: null, tls: null, cert: null, banner: null, extra: {}
        };
        h.open.push(entry);
        scan.counts.open++;
        if (!h.listed) { h.listed = true; scan.list.push(h); }
        emit('open', entry, h);
        identify(h, entry);
    }

    function identify(h, entry) {
        scan.pending++;
        // The name (when there is one) is what TLS SNI and the HTTP Host header
        // should carry; the connection itself always goes to the address.
        const connect = () => detectOpen({ host: h.addr, port: entry.port })
            .catch(e => { if (e && e.code === transport.CODES.NOT_CONNECTED) stop('route-lost', e); throw e; });
        eng.detect(h.name || h.addr, entry.port, { signal: ac.signal, connect }).then(res => {
            if (scan.phase !== 'running' && scan.phase !== 'identifying') return;
            applyDetection(entry, res);
            emit('update', entry, h);
        }, () => {
            // An abort rejects too, and stop() has settled every pending port
            // by then. Any other rejection left the port "identifying…" after
            // Done, in the table and in the export: fall back to its number.
            if (scan.phase !== 'running' && scan.phase !== 'identifying') return;
            entry.pending = false;
            if (!entry.byPort) entry.service = 'unknown';
            emit('update', entry, h);
        }).finally(() => {
            scan.pending--;
            if (scan.phase === 'identifying' && !scan.pending) finish();
            else if (scan.phase === 'running' || scan.phase === 'identifying') emit('progress');
        });
    }

    // Through SSH at most caps.detect detection channels are held at once,
    // counting those sshd is still connecting after the engine gave up.
    function detectOpen(target) {
        const go = () => open(target, route, { timeout: detectConnectTimeout, signal: ac.signal });
        if (!tunnelled) return go();
        const take = () => {
            detectHeld++;
            let freed = false;
            const free = () => { if (freed) return; freed = true; detectHeld--; wakeDetect(); };
            return go().then(s => {
                if (s && typeof s.once === 'function' && !s.destroyed) s.once('close', free); else free();
                return s;
            }, e => { freeWhenAnswered(e, free); throw e; });
        };
        if (detectHeld < caps.detect && !detectWaiters.length) return take();
        return new Promise((resolve, reject) => {
            const w = {
                grant: () => { clearTimeout(w.timer); take().then(resolve, reject); },
                fail: e => { clearTimeout(w.timer); reject(e); }
            };
            // Waiting for a channel is part of the connect, so it gets the same limit.
            w.timer = setTimeout(() => {
                const i = detectWaiters.indexOf(w);
                if (i >= 0) detectWaiters.splice(i, 1);
                reject(new transport.TransportError(transport.CODES.CONNECT_TIMEOUT, target.host + ':' + target.port + ' did not answer.'));
            }, detectConnectTimeout);
            detectWaiters.push(w);
        });
    }
    function wakeDetect() {
        while (detectWaiters.length && detectHeld < caps.detect && !ac.signal.aborted) detectWaiters.shift().grant();
    }

    function teardown() {
        clearInterval(timer); timer = null;
        clearInterval(watch); watch = null;
        ac.abort();
        for (const w of detectWaiters.splice(0)) w.fail(new transport.TransportError(transport.CODES.ABORTED, 'Scan stopped.'));
    }

    function finish() {
        if (scan.phase === 'done' || scan.phase === 'stopped') return;
        scan.phase = 'done';
        teardown();
        emit('done');
        finished();
    }

    // Stops everything in flight and keeps what was found. Ports still being
    // identified fall back to what their number says.
    function stop(reason, err) {
        if (scan.phase === 'done' || scan.phase === 'stopped') return;
        scan.phase = 'stopped';
        scan.stopReason = reason;
        scan.error = err || null;
        teardown();
        for (const h of scan.hosts.values()) for (const e of h.open) {
            if (!e.pending) continue;
            e.pending = false;
            if (!e.byPort) e.service = 'unknown';
        }
        emit('stop', reason, err || null);
        finished();
    }

    return scan;
}

module.exports = {
    createScan, parseTargets, parseSpec, ipToInt, intToIp, isLocalAddress, publicTargets,
    applyDetection, serviceName, portKey, genericBanner, progressText, countsText, summaryText, fmtEta, tunnelNote,
    SERVICES, COMMON_PORTS, DISCOVERY_PORTS, CAPS, MAX_HOSTS, MAX_PROBES
};
