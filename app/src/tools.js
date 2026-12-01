
const { escapeHtml, downloadText, webUrl, openWebUrl } = require('./util');
const sweep = require('./scan/sweep');
const transport = require('./transport');
const { COMMON_PORTS } = sweep;

function openPortScanner() { require('./tabs').openToolTab('portscan', 'Port Scanner'); }

// The port scanner is the only tool tab.
function buildToolView(tab) {
    const root = document.createElement('div');
    root.className = 'term-view bg-bg overflow-y-auto';
    root.style.display = 'none';
    document.getElementById('views').appendChild(root);
    tab.el = root;
    buildPortScanner(tab, root);
}

function nowStamp() { return new Date().toISOString(); }
function searchExportBar(prefix) {
    return `<div class="flex items-center gap-2">
        <div class="relative">
            <svg class="w-3.5 h-3.5 text-faint absolute left-2 top-1/2 -translate-y-1/2" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M21 21l-4.35-4.35M11 18a7 7 0 100-14 7 7 0 000 14z"></path></svg>
            <input class="${prefix}-search bg-panel2 border border-edge rounded-md pl-7 pr-2 py-1 text-[11px] text-txt placeholder-faint focus:outline-none focus:border-accent w-40" placeholder="Filter">
        </div>
        <button class="${prefix}-exp-txt text-[11px] px-2 py-1 rounded-md bg-panel2 border border-edge text-muted hover:text-txt hover:border-accent transition-colors">Export TXT</button>
        <button class="${prefix}-exp-json text-[11px] px-2 py-1 rounded-md bg-panel2 border border-edge text-muted hover:text-txt hover:border-accent transition-colors">Export JSON</button>
    </div>`;
}

// --- port scanner: results -------------------------------------------------
// Everything a server says (banner, Server header, title, certificate fields)
// is remote input and reaches the DOM only through escapeHtml.

const LOCK = '<svg class="w-3 h-3 shrink-0 text-ok" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.2" d="M7 11V8a5 5 0 0110 0v3M6 11h12v9H6z"></path></svg>';
const chevron = open => `<svg class="w-3 h-3 transition-transform ${open ? 'rotate-90' : ''}" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.5" d="M9 5l7 7-7 7"></path></svg>`;
const HOST_ICON = '<svg class="w-3.5 h-3.5 shrink-0 text-faint" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.8" d="M5 4h14a1 1 0 011 1v5a1 1 0 01-1 1H5a1 1 0 01-1-1V5a1 1 0 011-1zM5 13h14a1 1 0 011 1v5a1 1 0 01-1 1H5a1 1 0 01-1-1v-5a1 1 0 011-1zM8 7h.01M8 16h.01"></path></svg>';
const COLS = 5;

const rowKey = (h, e) => h.addr + '|' + e.port;
const hostLabel = h => (h.name && h.name !== h.addr ? h.name + ' (' + h.addr + ')' : h.addr);

function productText(e) {
    const p = [e.product, e.version].filter(Boolean).join(' ');
    if (p) return p;
    return e.extra && e.extra.title ? '"' + e.extra.title + '"' : '';
}

// The service cell, in the three kinds applyDetection keeps apart.
function serviceHtml(e) {
    const lock = e.tls ? `<span class="inline-flex align-middle mr-1" title="${escapeHtml('TLS' + (e.tls.version ? ' ' + e.tls.version : ''))}">${LOCK}</span>` : '';
    if (e.identified) return { cls: 'text-txt/90', html: lock + escapeHtml(e.service) };
    if (e.byPort) return { cls: 'text-txt/90', html: `${lock}${escapeHtml(e.service)} <span class="text-faint text-[10px]">· by port</span>` };
    if (e.pending) return { cls: 'text-faint', html: lock + 'identifying…' };
    return { cls: 'text-warn', html: lock + escapeHtml(e.service) };
}

function hostRowHtml(h) {
    const counts = `${h.open.length} open · ${h.closed} closed · ${h.filtered} filtered`;
    return `<tr class="ps-hostrow bg-panel2 border-t border-edge"><td colspan="${COLS}" class="px-3 py-1.5">
        <div class="flex items-center gap-2 min-w-0">${HOST_ICON}<span class="font-mono font-semibold text-txt whitespace-nowrap">${escapeHtml(hostLabel(h))}</span><span class="ml-auto shrink-0 text-faint text-[11px] whitespace-nowrap">${counts}</span></div>
    </td></tr>`;
}

function portRowHtml(h, e, open) {
    const svc = serviceHtml(e);
    const prod = productText(e);
    const hint = e.banner ? e.banner.split('\n')[0].slice(0, 200) : '';
    return `<tr class="ps-row group border-t border-edge/40 hover:bg-panel2 cursor-pointer" data-key="${escapeHtml(rowKey(h, e))}">
        <td class="pl-2 py-1 w-7"><button class="ps-toggle w-5 h-5 flex items-center justify-center rounded text-faint hover:text-txt" aria-expanded="${open ? 'true' : 'false'}" title="Details">${chevron(open)}</button></td>
        <td class="px-2 py-1.5 font-mono text-ok font-semibold whitespace-nowrap">${e.port}</td>
        <td class="ps-svc px-2 py-1.5 whitespace-nowrap ${svc.cls}"${hint ? ` title="${escapeHtml(hint)}"` : ''}>${svc.html}</td>
        <td class="px-2 py-1.5 text-muted"><div class="truncate max-w-xs"${prod ? ` title="${escapeHtml(prod)}"` : ''}>${prod ? escapeHtml(prod) : '<span class="text-faint">—</span>'}</div></td>
        <td class="pr-2 py-1 w-9 text-right"><button class="ps-more w-6 h-6 inline-flex items-center justify-center rounded text-faint hover:text-txt hover:bg-panel3 opacity-0 group-hover:opacity-100 focus:opacity-100" title="Actions">⋯</button></td>
    </tr>`;
}

function certLines(c) {
    const lines = [];
    if (c.subject) lines.push('Subject ' + c.subject);
    if (c.san && c.san.length) lines.push('SAN ' + c.san.slice(0, 20).join(', '));
    if (c.issuer) lines.push('Issuer ' + c.issuer + (c.selfSigned ? ' (self-signed)' : ''));
    if (c.validFrom || c.validTo) lines.push('Valid ' + (c.validFrom || '?').slice(0, 10) + ' to ' + (c.validTo || '?').slice(0, 10) + (c.expired ? ' (expired)' : ''));
    if (c.fingerprint256) lines.push('SHA-256 ' + c.fingerprint256);
    return lines;
}

function detailHtml(e) {
    const rows = [];
    const add = (label, html) => rows.push(`<div class="text-faint whitespace-nowrap">${label}</div><div class="min-w-0 break-all text-txt/90">${html}</div>`);
    const x = e.extra || {};
    if (x.status || x.server || x.title) add('HTTP', escapeHtml([x.status, x.server && 'Server: ' + x.server, x.title && 'Title: ' + x.title].filter(Boolean).join(' · ')));
    if (e.tls) add('TLS', escapeHtml([e.tls.version, e.tls.alpn && 'ALPN ' + e.tls.alpn, e.tls.cipher].filter(Boolean).join(' · ')));
    if (e.cert) add('Certificate', certLines(e.cert).map(escapeHtml).join('<br>'));
    if (e.banner) add('Banner', `<pre class="font-mono text-[11px] whitespace-pre-wrap break-all text-muted max-h-40 overflow-auto">${escapeHtml(e.banner)}</pre>`);
    if (!rows.length) {
        const why = e.pending ? 'Still identifying this port…' : 'Nothing more was learned about this port.';
        rows.push(`<div class="text-faint col-span-2">${why}</div>`);
    }
    return `<tr class="ps-detail"><td></td><td colspan="${COLS - 1}" class="px-2 pb-3 pt-1 text-[11px]">
        <div class="grid gap-x-4 gap-y-1" style="grid-template-columns:max-content minmax(0,1fr)">${rows.join('')}</div>
    </td></tr>`;
}

const ipOrder = a => { const n = sweep.ipToInt(a); return n == null ? Infinity : n; };
function sortedHosts(list) {
    return list.slice().sort((a, b) => (ipOrder(a.addr) - ipOrder(b.addr)) || String(a.addr).localeCompare(String(b.addr)));
}
const searchText = (h, e) => [hostLabel(h), e.port, e.service, productText(e)].filter(Boolean).join(' ').toLowerCase();

// view: { filter, expanded: Set of rowKey, empty }
// A sweep lists every host it finishes. A host row and a "No open ports" row
// for each of a /20's thousands, re-sorted and re-parsed every 120 ms on the
// thread that also runs the sweep's sockets, is what made big scans crawl; so
// hosts with nothing open are one summary line. A lone one keeps its rows,
// since its counts are what a one-host scan is about.
function resultsHtml(list, view) {
    const f = String(view.filter || '').trim().toLowerCase();
    const out = [];
    const shown = [], quiet = [];
    for (const h of list) (h.open.length ? shown : quiet).push(h);
    if (quiet.length === 1) shown.push(quiet[0]);
    for (const h of sortedHosts(shown)) {
        const ports = h.open.slice().sort((a, b) => a.port - b.port).filter(e => !f || searchText(h, e).includes(f));
        if (f && !ports.length) continue;
        out.push(hostRowHtml(h));
        if (!h.open.length) out.push(`<tr><td colspan="${COLS}" class="px-3 py-1.5 text-[11px] text-faint">No open ports</td></tr>`);
        for (const e of ports) {
            const open = view.expanded.has(rowKey(h, e));
            out.push(portRowHtml(h, e, open));
            if (open) out.push(detailHtml(e));
        }
    }
    if (!f && quiet.length > 1) {
        out.push(`<tr class="ps-quiet border-t border-edge"><td colspan="${COLS}" class="px-3 py-1.5 text-[11px] text-faint">${quiet.length.toLocaleString('en-US')} hosts with no open ports</td></tr>`);
    }
    if (!out.length) out.push(`<tr><td colspan="${COLS}" class="px-3 py-8 text-center text-xs text-faint">${escapeHtml(f ? 'No results match the filter.' : view.empty || 'No open ports yet.')}</td></tr>`);
    return out.join('');
}

// --- port scanner: row actions ---------------------------------------------

const PROTO_LABEL = { ssh: 'SSH', ftp: 'FTP', ftps: 'FTPS' };
const DEFAULT_PORT = { ssh: 22, ftp: 21, ftps: 990 };

// The session protocol a result would open as, or null.
function protocolFor(e) {
    const key = e.identified ? e.key : e.byPort ? sweep.portKey(e.port) : null;
    if (key === 'ssh') return 'ssh';
    if (key === 'ftp') return e.tls ? 'ftps' : 'ftp';
    return null;
}
function webScheme(e) {
    const key = e.identified ? e.key : e.byPort ? sweep.portKey(e.port) : null;
    if (key === 'http') return e.tls ? 'https' : 'http';
    if (key === 'https') return 'https';
    return null;
}

// What the ⋯ menu offers for one result. Opening and saving are offered only
// for protocols this build can open (S.isOpenable follows the tab openers).
// There is no jump-host support, so an SSH or FTP result found through SSH
// still opens directly from this computer (§4).
// ctx: { tunnelled, isOpenable(protocol), findSession(protocol, hosts, port) }
function rowActions(e, h, ctx) {
    const acts = [];
    const host = h.name || h.addr;
    const proto = protocolFor(e);
    const direct = ctx.tunnelled ? 'direct' : '';
    const openable = !!proto && ctx.isOpenable(proto);
    const prefill = openable ? { protocol: proto, host, port: e.port, label: host + (e.port !== DEFAULT_PORT[proto] ? ':' + e.port : '') } : null;
    if (openable) {
        const existing = ctx.findSession(proto, [h.name, h.addr].filter(Boolean), e.port);
        acts.push({ kind: 'open', protocol: proto, session: existing ? existing.id : null, prefill,
            label: 'Open as ' + PROTO_LABEL[proto] + (existing ? '' : '…'), sublabel: existing ? existing.label || existing.host : direct });
    }
    const scheme = webScheme(e);
    if (scheme) {
        const url = webUrl(scheme, host, e.port);
        // This computer may not reach what a tunnelled scan found, and a private
        // address could even be a different machine here.
        acts.push({ kind: 'browser', label: 'Open in browser', url, disabled: !url || ctx.tunnelled, sublabel: ctx.tunnelled ? 'via SSH only' : scheme });
    }
    if (openable) acts.push({ kind: 'save', protocol: proto, label: 'Save as session…', sublabel: direct, prefill });
    acts.push({ kind: 'copy', label: 'Copy address', text: (host.includes(':') ? '[' + host + ']' : host) + ':' + e.port });
    return acts;
}

// --- port scanner: export --------------------------------------------------

function exportData(scan, meta) {
    const entry = (h, e) => ({
        host: h.addr, port: e.port, service: e.service, identified: !!e.identified, byPort: !!e.byPort,
        product: e.product || null, version: e.version || null, tls: e.tls || null, cert: e.cert || null, banner: e.banner || null,
        http: e.extra && (e.extra.status || e.extra.server || e.extra.title) ? { status: e.extra.status || null, server: e.extra.server || null, title: e.extra.title || null } : null
    });
    const hosts = scan ? sortedHosts(scan.list) : [];
    const p = scan ? scan.progress() : null;
    return {
        target: meta.target, address: scan ? scan.addr : null,
        route: scan && scan.tunnelled ? { kind: 'ssh', via: meta.via || null } : { kind: 'direct' },
        scannedAt: nowStamp(),
        state: scan ? scan.phase + (scan.stopReason ? ' (' + scan.stopReason + ')' : '') : 'idle',
        totals: p ? { open: p.open, closed: p.closed, filtered: p.filtered, failed: p.errors, hostsUp: p.discovery ? p.discovery.up : hosts.length, hostsScanned: p.discovery ? p.discovery.total : 1 } : null,
        hosts: hosts.map(h => ({ address: h.addr, name: h.name || null,
            closed: h.closed, filtered: h.filtered, open: h.open.slice().sort((a, b) => a.port - b.port).map(e => entry(h, e)) })),
        open: [].concat(...hosts.map(h => h.open.slice().sort((a, b) => a.port - b.port).map(e => entry(h, e))))
    };
}

function exportText(d) {
    const lines = ['SSHell — Port Scan', 'Target: ' + d.target, 'Scanned: ' + d.scannedAt,
        'From: ' + (d.route.kind === 'ssh' ? 'SSH session ' + (d.route.via || '') : 'this computer'),
        'Open ports: ' + d.open.length + (d.totals ? ' · closed ' + d.totals.closed + ' · filtered ' + d.totals.filtered : ''), ''];
    for (const h of d.hosts) {
        lines.push(h.address + (h.name ? ' (' + h.name + ')' : ''));
        for (const e of h.open) {
            const prod = [e.product, e.version].filter(Boolean).join(' ');
            lines.push('  ' + e.port + '\t' + e.service + (e.byPort ? ' (by port)' : '') + (e.tls ? ' [TLS]' : '') + (prod ? '\t' + prod : ''));
        }
        lines.push('');
    }
    return lines.join('\n');
}

// --- port scanner: scanning safely -----------------------------------------

// Past this many hosts a scan is a sweep of a whole network, and is asked about.
const CONFIRM_HOSTS = 256;
const DEFAULT_RATE = 1000;
// A home router holds a NAT entry per connection for minutes. 1,000 new ones a
// second towards the internet can fill its table and take the household
// offline; 200 a second still sweeps the known ports of a host in under a second.
const PUBLIC_RATE = 200;

// The rate a scan runs at: what the user typed into the field, or, while they
// have not touched it, a default that follows the target.
function scanRate(typed, edited, isPublic, max) {
    const r = edited ? parseInt(typed, 10) || DEFAULT_RATE : isPublic ? PUBLIC_RATE : DEFAULT_RATE;
    return Math.min(max, Math.max(1, r));
}

// What to ask before a scan of more than CONFIRM_HOSTS hosts or of anything on
// the public internet, in one dialog; null when there is nothing to ask.
// t: parseTargets' result.  -> { title, message, okLabel } | null
function scanWarning(t, portCount, rate, via) {
    const hosts = t.hosts ? t.hosts.length : 1;
    const pub = sweep.publicTargets(t);
    const big = hosts > CONFIRM_HOSTS;
    if (!big && !pub.length) return null;
    const n = x => x.toLocaleString('en-US');
    const parts = [];
    if (big) parts.push('This scan covers ' + n(hosts) + ' hosts, ' + n(portCount) + ' port' + (portCount === 1 ? '' : 's') + ' each: up to ' + n(hosts * portCount) + ' connections.');
    if (pub.length) {
        const who = t.name ? '"' + t.name + '" may be' : pub.length === 1 ? pub[0] + ' is' : pub.length === hosts ? 'These addresses are' : n(pub.length) + ' of these addresses are';
        parts.push(who + ' on the public internet. Scan only machines you own or are allowed to test: an unrequested scan can break a provider\'s terms or the law, and get your address blocked.');
    }
    parts.push('It will run at ' + n(rate) + ' ports a second' + (via ? ' through "' + via + '"' : '') + '; the Rate field changes that.');
    return { title: big ? 'Scan ' + n(hosts) + ' hosts?' : 'Scan a public address?', message: parts.join('\n\n'), okLabel: 'Start scan' };
}

// --- port scanner: the tab -------------------------------------------------

const TITLE = 'Port Scanner';

// The progress line, the tab's title and its status-bar dot for a scan.
function statusFor(scan, via) {
    const p = scan.progress();
    switch (scan.phase) {
        case 'idle': return { text: 'Starting…', pct: 0, title: TITLE, dot: 'bg-accent' };
        case 'resolving': return { text: 'Resolving ' + scan.name + '…', pct: 0, title: TITLE, dot: 'bg-accent' };
        case 'running': return { text: sweep.progressText(p), pct: p.portsPct, title: TITLE + ' · ' + p.portsPct + '%', dot: 'bg-accent' };
        case 'identifying': return { text: sweep.summaryText(scan) + ' · identifying ' + scan.pending + '…', pct: 100, title: TITLE + ' · identifying ' + scan.pending, dot: 'bg-accent' };
        case 'done': return { text: 'Done — ' + sweep.summaryText(scan), pct: 100, title: TITLE + ' · ' + p.open + ' open', dot: 'bg-ok' };
        default: break;
    }
    const kept = p.open ? ' ' + p.open + ' open port' + (p.open === 1 ? ' is' : 's are') + ' kept.' : '';
    const why = {
        cancelled: 'Cancelled at ' + sweep.progressText(Object.assign({}, p, { eta: null })) + '.' + kept,
        'route-lost': 'Stopped — "' + via + '" disconnected.' + kept,
        'forward-prohibited': 'Stopped — "' + via + '" does not allow port forwarding.',
        unresolved: 'Stopped — could not resolve ' + scan.name + '.'
    }[scan.stopReason] || 'Stopped.';
    return { text: why, pct: p.portsPct, title: TITLE + ' · stopped', dot: scan.stopReason === 'cancelled' ? 'bg-faint' : 'bg-bad' };
}

// The inline error for a scan that could not go on, or null.
function stopMessage(reason, err, via) {
    if (reason === 'forward-prohibited') return '"' + via + '" does not allow port forwarding (AllowTcpForwarding is off on that server), so it cannot scan for you. Scan from this computer, or ask for forwarding to be enabled.';
    if (reason === 'route-lost') return '"' + via + '" disconnected, so the scan stopped. What it found so far is kept below.';
    if (reason === 'unresolved') return (err && err.message) || 'Could not resolve the host name.';
    return null;
}

function buildPortScanner(tab, root) {
    root.innerHTML = `
    <div class="p-5 space-y-4">
    <div class="max-w-3xl mx-auto space-y-4">
        <div class="flex items-center gap-2 text-txt">
            <svg class="w-5 h-5 text-accent" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.8" d="M11 4.5a2.5 2.5 0 013.5 3.5L6 16.5l-3 .5.5-3L11 4.5z"></path></svg>
            <h2 class="font-semibold text-base">Port Scanner</h2>
        </div>
        <div class="bg-panel border border-edge rounded-lg p-4 space-y-3">
            <div>
                <label class="block text-[11px] font-semibold text-muted mb-1">Target <span class="text-faint font-normal">— host, IP, CIDR or range, e.g. <span class="font-mono">10.0.0.0/24</span></span></label>
                <input class="ps-host w-full bg-panel2 border border-edge rounded-md px-3 py-2 text-sm font-mono text-txt placeholder-faint focus:outline-none focus:border-accent focus:ring-1 focus:ring-accent/50" placeholder="192.168.1.1">
            </div>
            <div>
                <label class="block text-[11px] font-semibold text-muted mb-1">Scan from</label>
                <button class="ps-route w-full flex items-center gap-2 bg-panel2 hover:bg-panel3 border border-edge rounded-md px-3 py-2 text-xs text-muted hover:text-txt transition-colors">
                    <span class="ps-route-label truncate flex-grow text-left text-txt">This computer</span>
                    <svg class="w-3.5 h-3.5 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 9l6 6 6-6"></path></svg>
                </button>
                <div class="ps-route-note hidden mt-2 text-[11px] text-muted bg-panel2 border border-edge rounded-md px-3 py-2"></div>
            </div>
            <div class="flex gap-3">
                <div class="flex-1 min-w-0"><label class="ps-rate-label block text-[11px] font-semibold text-muted mb-1">Rate (ports/sec, max 5000)</label>
                    <input class="ps-rate w-full bg-panel2 border border-edge rounded-md px-3 py-2 text-sm text-txt focus:outline-none focus:border-accent" type="number" value="1000" min="1" max="5000"></div>
                <div class="flex-1 min-w-0"><label class="block text-[11px] font-semibold text-muted mb-1">Timeout (ms, max 5000)</label>
                    <input class="ps-timeout w-full bg-panel2 border border-edge rounded-md px-3 py-2 text-sm text-txt focus:outline-none focus:border-accent" type="number" value="1000" min="1" max="5000"></div>
            </div>
            <div>
                <label class="block text-[11px] font-semibold text-muted mb-1">Ports</label>
                <div class="flex bg-panel2 border border-edge rounded-md p-0.5 text-xs font-medium mb-2">
                    <button data-mode="known" class="ps-mode flex-1 py-1.5 rounded transition-colors">Known ports (${COMMON_PORTS.length})</button>
                    <button data-mode="range" class="ps-mode flex-1 py-1.5 rounded transition-colors">Port range</button>
                </div>
                <div class="ps-range hidden flex gap-3">
                    <div class="flex-1"><label class="block text-[11px] text-muted mb-1">Start</label><input class="ps-start w-full bg-panel2 border border-edge rounded-md px-3 py-2 text-sm text-txt focus:outline-none focus:border-accent" type="number" value="1" min="1" max="65535"></div>
                    <div class="flex-1"><label class="block text-[11px] text-muted mb-1">End</label><input class="ps-end w-full bg-panel2 border border-edge rounded-md px-3 py-2 text-sm text-txt focus:outline-none focus:border-accent" type="number" value="1024" min="1" max="65535"></div>
                </div>
            </div>
            <div class="ps-error hidden text-xs text-bad bg-bad/10 border border-bad/30 rounded-md px-3 py-2 break-words"></div>
            <div class="flex gap-2">
                <button class="ps-start-btn bg-accent hover:bg-accent-hover text-on-accent hover:text-on-accent-hover text-xs font-semibold px-4 py-2 rounded-md transition-colors">Start Scan</button>
                <button class="ps-cancel-btn hidden bg-bad/20 text-bad border border-bad text-xs font-semibold px-4 py-2 rounded-md transition-colors">Cancel</button>
            </div>
        </div>
        <div class="bg-panel border border-edge rounded-lg p-4">
            <div class="flex items-center justify-between gap-3 mb-2 text-xs">
                <span class="ps-status text-muted min-w-0 break-words">Idle</span>
                <span class="ps-pct font-mono text-txt/90 shrink-0">0%</span>
            </div>
            <div class="h-2 rounded bg-panel3 overflow-hidden"><div class="ps-bar h-full bg-accent transition-all" style="width:0%"></div></div>
        </div>
    </div>
        <div>
            <div class="flex flex-wrap items-center justify-between mb-2 gap-2">
                <div class="text-[11px] font-semibold tracking-widest text-faint uppercase">Open Ports (<span class="ps-count">0</span>)</div>
                ${searchExportBar('ps')}
            </div>
            <div class="ps-results border border-edge rounded-lg overflow-auto max-h-[60vh]">
                <table class="w-full text-[12px] border-collapse" style="min-width:460px">
                    <thead class="sticky top-0 bg-panel text-faint z-[1]"><tr class="text-left">
                        <th class="w-7"></th><th class="font-semibold px-2 py-2">Port</th><th class="font-semibold px-2 py-2">Service</th><th class="font-semibold px-2 py-2 whitespace-nowrap">Product / version</th><th class="w-9"></th>
                    </tr></thead>
                    <tbody class="ps-tbody"></tbody>
                </table>
            </div>
        </div>
    </div>`;

    const q = s => root.querySelector(s);
    const st = {
        mode: 'known', route: { kind: 'direct' }, via: null,
        scan: null, expanded: new Set(), renderTimer: null, pubTimer: null, target: '', destroyed: false,
        // rateEdited: the user typed a rate, so it no longer follows the target.
        // confirmed: targets already agreed to, per route, so a re-run is not asked again.
        lastHtml: null, rateEdited: false, confirming: false, confirmed: new Set()
    };

    function setMode(m) {
        st.mode = m;
        root.querySelectorAll('.ps-mode').forEach(b => {
            const on = b.dataset.mode === m;
            b.classList.toggle('bg-accent', on); b.classList.toggle('text-on-accent', on); b.classList.toggle('text-muted', !on);
        });
        q('.ps-range').classList.toggle('hidden', m !== 'range');
    }
    root.querySelectorAll('.ps-mode').forEach(b => b.addEventListener('click', () => setMode(b.dataset.mode)));
    setMode('known');

    function showErr(msg) { const e = q('.ps-error'); e.textContent = msg; e.classList.remove('hidden'); }
    function clearErr() { q('.ps-error').classList.add('hidden'); }
    const busy = () => !!st.scan && ['resolving', 'running', 'identifying'].includes(st.scan.phase);

    // --- scan from ---
    function setRoute(r, title) {
        st.route = r && r.kind === 'ssh' ? { kind: 'ssh', tabId: r.tabId } : { kind: 'direct' };
        st.via = st.route.kind === 'ssh' ? title || 'SSH' : null;
        q('.ps-route-label').textContent = st.via || 'This computer';
        const note = q('.ps-route-note');
        note.textContent = st.via ? sweep.tunnelNote(st.via) + ' SSH and FTP results still connect from this computer: SSHell has no jump hosts yet.' : '';
        note.classList.toggle('hidden', !st.via);
        const max = (st.via ? sweep.CAPS.ssh : sweep.CAPS.direct).rate;
        const rate = q('.ps-rate');
        rate.max = String(max);
        if ((parseInt(rate.value, 10) || 0) > max) rate.value = String(max);
        q('.ps-rate-label').textContent = 'Rate (ports/sec, max ' + max + ')';
    }
    q('.ps-route').addEventListener('click', () => {
        if (busy()) return;
        const ctxmenu = require('./ctxmenu');
        const I = ctxmenu.ICONS;
        const routes = transport.sshRoutes();
        const items = [{ label: 'This computer', icon: st.route.kind === 'direct' ? I.check : '', act: () => setRoute(null) }, { sep: true }];
        if (!routes.length) items.push({ label: 'No connected SSH sessions', disabled: true });
        routes.forEach(r => items.push({ label: r.title, sublabel: 'SSH', icon: st.route.tabId === r.tabId ? I.check : '', act: () => setRoute(r, r.title) }));
        const b = q('.ps-route').getBoundingClientRect();
        ctxmenu.open(b.left, b.bottom + 4, items, { title: 'Scan from' });
    });

    // --- progress, tab title and status bar ---
    function publish(now) {
        if (!now && st.pubTimer) return;
        const run = () => {
            st.pubTimer = null;
            if (st.destroyed || !st.scan) return;
            const s = statusFor(st.scan, st.scanVia);
            st.status = { dot: s.dot, text: s.text };
            q('.ps-status').textContent = s.text;
            q('.ps-pct').textContent = s.pct + '%';
            q('.ps-bar').style.width = s.pct + '%';
            q('.ps-count').textContent = String(st.scan.counts.open);
            const running = busy();
            q('.ps-start-btn').classList.toggle('hidden', running);
            q('.ps-cancel-btn').classList.toggle('hidden', !running);
            const tabs = require('./tabs');
            tabs.setTabTitle(tab, s.title);
            if (require('./runtime').activeTabId === tab.id) require('./statusbar').updateStatusBar();
        };
        if (now) { clearTimeout(st.pubTimer); run(); }
        else st.pubTimer = setTimeout(run, 150);
    }

    function render() {
        clearTimeout(st.renderTimer); st.renderTimer = null;
        if (st.destroyed) return;
        const scan = st.scan;
        const html = resultsHtml(scan ? scan.list : [], {
            filter: q('.ps-search').value, expanded: st.expanded,
            empty: !scan ? 'No scan yet.' : busy() ? 'No open ports yet.' : 'No open ports found.'
        });
        // Most events change nothing drawn (a host found up during discovery,
        // say); re-parsing the table for them is the cost this avoids.
        if (html === st.lastHtml) return;
        st.lastHtml = html;
        // The redraw replaces every row, so a keyboard user on a row's button
        // lost their place every 120 ms while a scan ran; put focus back.
        const a = document.activeElement;
        const row = a && a.closest && q('.ps-tbody').contains(a) ? a.closest('tr.ps-row') : null;
        const was = row ? { key: row.dataset.key, sel: a.classList.contains('ps-more') ? '.ps-more' : '.ps-toggle' } : null;
        q('.ps-tbody').innerHTML = html;
        if (was) {
            const back = Array.from(q('.ps-tbody').querySelectorAll('tr.ps-row')).find(tr => tr.dataset.key === was.key);
            if (back) back.querySelector(was.sel).focus({ preventScroll: true });
        }
    }
    // A sweep can find hundreds of ports a second; the table is redrawn at most
    // every 120 ms instead of per port.
    function scheduleRender() { if (!st.renderTimer) st.renderTimer = setTimeout(render, 120); }

    async function startScan() {
        if (busy() || st.confirming) return;
        clearErr();
        const t = sweep.parseTargets(q('.ps-host').value);
        if (t.error) return showErr(t.error);
        const rateMax = (st.route.kind === 'ssh' ? sweep.CAPS.ssh : sweep.CAPS.direct).rate;
        const rate = scanRate(q('.ps-rate').value, st.rateEdited, sweep.publicTargets(t).length > 0, rateMax);
        // Shown in the field, so the user sees the default and can raise it.
        if (!st.rateEdited) q('.ps-rate').value = String(rate);
        const timeout = Math.min(5000, Math.max(1, parseInt(q('.ps-timeout').value, 10) || 1000));
        let ports;
        if (st.mode === 'known') ports = COMMON_PORTS.slice();
        else {
            const start = parseInt(q('.ps-start').value, 10), end = parseInt(q('.ps-end').value, 10);
            if (!(start >= 1 && start <= 65535) || !(end >= 1 && end <= 65535)) return showErr('Ports must be 1–65535.');
            if (start > end) return showErr('Start port must be ≤ end port.');
            ports = []; for (let p = start; p <= end; p++) ports.push(p);
        }
        const hostCount = t.hosts ? t.hosts.length : 1;
        if (hostCount * ports.length > sweep.MAX_PROBES) return showErr(hostCount.toLocaleString('en-US') + ' hosts × ' + ports.length.toLocaleString('en-US') + ' ports is more than ' + sweep.MAX_PROBES.toLocaleString('en-US') + ' connections. Narrow the range or the ports.');
        if (st.route.kind === 'ssh' && !transport.sshRoutes().some(r => r.tabId === st.route.tabId)) {
            const gone = st.via;
            setRoute(null);
            return showErr('"' + gone + '" is no longer connected. Choose another session to scan from, or scan from this computer.');
        }

        // Asked once per target and route, before the old scan is stopped, so
        // saying no leaves everything as it was.
        const warning = scanWarning(t, ports.length, rate, st.via);
        const agreed = (st.route.kind === 'ssh' ? 'ssh:' + st.route.tabId : 'direct') + '|' + q('.ps-host').value.trim().toLowerCase();
        if (warning && !st.confirmed.has(agreed)) {
            st.confirming = true;
            let ok = false;
            try { ok = await require('./dialog').confirm(warning.message, { title: warning.title, okLabel: warning.okLabel, kind: 'warn' }); }
            finally { st.confirming = false; }
            if (!ok || st.destroyed || busy()) return;
            st.confirmed.add(agreed);
        }

        // A new scan stops the old one, identification included, so nothing it
        // finds late can land in this table.
        if (st.scan) st.scan.cancel();
        const scan = sweep.createScan({
            hosts: t.hosts || null, name: t.name || null, ports,
            route: st.route, rate, timeout
        });
        st.scan = scan;
        st.scanVia = st.via;
        st.target = q('.ps-host').value.trim();
        st.expanded.clear();
        const mine = fn => (...a) => { if (st.scan === scan && !st.destroyed) fn(...a); };
        scan.on('open', mine(scheduleRender));
        scan.on('update', mine(scheduleRender));
        scan.on('host', mine(scheduleRender));
        scan.on('progress', mine(() => publish(false)));
        scan.on('done', mine(() => { render(); publish(true); }));
        scan.on('stop', mine((reason, err) => {
            const msg = stopMessage(reason, err, st.scanVia);
            if (msg) showErr(msg);
            if (reason === 'route-lost') setRoute(null);
            render(); publish(true);
        }));
        render();
        // start() runs synchronously up to its first await, so the phase it
        // reaches (resolving, running, or stopped) is what gets published.
        scan.start();
        publish(true);
    }
    // startScan may wait on a confirmation, so its failures arrive as a rejection.
    const start = () => { startScan().catch(e => require('./errors').record('portscan.start', e)); };
    q('.ps-start-btn').addEventListener('click', start);
    q('.ps-host').addEventListener('keydown', e => { if (e.key === 'Enter') start(); });
    // Only typing counts: setRoute and startScan write the field themselves.
    q('.ps-rate').addEventListener('input', () => { st.rateEdited = true; });
    q('.ps-cancel-btn').addEventListener('click', () => { if (st.scan) st.scan.cancel(); });

    // --- results: expand, actions ---
    const entryOf = key => {
        const scan = st.scan;
        if (!scan || !key) return null;
        const i = key.lastIndexOf('|');
        const h = scan.hosts.get(key.slice(0, i));
        const e = h && h.open.find(x => String(x.port) === key.slice(i + 1));
        return e ? { h, e } : null;
    };
    function openActions(x, y, found) {
        const S = require('./store');
        const ctxmenu = require('./ctxmenu');
        const I = ctxmenu.ICONS;
        const acts = rowActions(found.e, found.h, {
            tunnelled: !!(st.scan && st.scan.tunnelled),
            isOpenable: p => S.isOpenable({ protocol: p }),
            findSession: (p, hosts, port) => S.store.sessions.find(s => S.protocolOf(s) === p && hosts.includes(s.host) && Number(s.port || DEFAULT_PORT[p]) === port) || null
        });
        const tabs = () => require('./tabs');
        const items = acts.map(a => {
            const it = { label: a.label, sublabel: a.sublabel || '', disabled: !!a.disabled };
            if (a.kind === 'open') {
                it.icon = I.open;
                it.act = a.session ? () => tabs().openSessionTab(a.session)
                    : () => require('./editor').openEditor(null, null, id => { if (id) tabs().openSessionTab(id); }, a.prefill);
            } else if (a.kind === 'browser') { it.icon = I.open; it.act = () => openWebUrl(a.url); }
            else if (a.kind === 'save') { it.icon = I.plus; it.act = () => require('./editor').openEditor(null, null, null, a.prefill); }
            else if (a.kind === 'copy') { it.icon = I.stack; it.act = () => require('electron').clipboard.writeText(a.text); }
            return it;
        });
        ctxmenu.open(x, y, items, { title: hostLabel(found.h) + ':' + found.e.port });
    }
    const results = q('.ps-results');
    results.addEventListener('click', e => {
        const tr = e.target.closest && e.target.closest('tr.ps-row');
        if (!tr) return;
        const found = entryOf(tr.dataset.key);
        if (!found) return;
        const more = e.target.closest('.ps-more');
        if (more) {
            const b = more.getBoundingClientRect();
            return openActions(b.left, b.bottom + 2, found);
        }
        const key = tr.dataset.key;
        if (st.expanded.has(key)) st.expanded.delete(key); else st.expanded.add(key);
        render();
    });
    results.addEventListener('contextmenu', e => {
        const tr = e.target.closest && e.target.closest('tr.ps-row');
        const found = tr && entryOf(tr.dataset.key);
        if (!found) return;
        e.preventDefault();
        openActions(e.clientX, e.clientY, found);
    });

    q('.ps-search').addEventListener('input', render);
    const exported = () => exportData(st.scan, { target: st.target || q('.ps-host').value.trim(), via: st.scanVia || null });
    q('.ps-exp-txt').addEventListener('click', () => downloadText('port-scan.txt', exportText(exported())));
    q('.ps-exp-json').addEventListener('click', () => downloadText('port-scan.json', JSON.stringify(exported(), null, 2)));

    render();
    tab.tool = {
        destroy: () => {
            st.destroyed = true;
            clearTimeout(st.renderTimer); clearTimeout(st.pubTimer);
            if (st.scan) st.scan.cancel();
        },
        // The status bar mirrors the progress line while this tab is active.
        status: () => (st.scan && st.status ? st.status : null)
    };
}

module.exports = {
    openPortScanner, buildToolView,
    // Pure pieces of the port scanner, exported so they can be tested alone.
    resultsHtml, serviceHtml, portRowHtml, detailHtml, rowActions, protocolFor, webScheme, exportData, exportText, statusFor, stopMessage,
    scanRate, scanWarning
};
