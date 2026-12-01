# SSHell Sync and Android: design plan

Status: planned, not built yet. Written 2026-12-01 alongside SSHell 1.2.

**Decided:**
- The public server runs on **Cloudflare Workers + Durable Objects**; the server is written in TypeScript/Hono, so the same code self-hosts anywhere.
- Accounts use a **Secret Key + Recovery Kit** (QR pairing for new devices).
- **Bring-your-own storage** (GitHub Gist, WebDAV) is in the first sync release.
- **Sync is off by default and SSHell never contacts the project unless you turn it on, and this is proven, not just promised** (next section).
- **Full backwards compatibility:** every SSHell release keeps opening what older releases saved, and older releases keep opening what new ones save (tested against the real 1.0 and 1.1 code before every release).

## Off by default, and provably so

A sync feature is only trustworthy if people can check that it is not phoning home. So:

1. **Off means not loaded.** The sync code is required only when the user turns sync on. With it off, there is no sync code running, no timer and no socket.
2. **No other network traffic either.** SSHell has no telemetry, no update check, no crash reporting and no remote fonts. The page's Content-Security-Policy already blocks the renderer from fetching anything. Every connection SSHell makes is one the user asked for: their SSH, SFTP and FTP sessions, a port scan they started, and, once enabled, the sync provider they chose.
3. **A test that proves it, before every release.** The whole UI harness runs while recording every socket the app opens (Node `net`/`tls`/`dns` in the renderer and main, and Chromium requests via `session.webRequest`). It fails if anything other than the local test fixtures is contacted, and it also fails if anything is contacted at all with sync off.
4. **Visible in the app.** Settings ▸ Sync shows "Off — SSHell makes no connection to any sync server", and a **Network activity** panel lists every outbound connection the app has made this session: host, port and why.
5. **Verifiable builds.** Release binaries are built from the tagged source, with SHA-256 hashes published in the release notes. Reproducible builds come later.
6. **Turning it on is explicit.** You choose a provider (SSHell Cloud, your own server, Gist or WebDAV) and see exactly which host it will talk to before anything is sent.

## What we want

1. The same sessions, folders, pinned host keys and settings on Windows, Linux and Android, updated live.
2. **Zero knowledge.** The server stores only ciphertext. If the server, its database or its operator is compromised, users' sessions stay safe. We should be able to say this plainly and prove it.
3. **Three ways to sync, all equal:**
   - **SSHell Cloud:** a free public server, run so that users depend on it as little as possible.
   - **Self-hosted:** the same server, open source, installed in one step in a Linux VM or LXC container (Proxmox first), or run on a LAN or localhost.
   - **Bring your own storage:** no SSHell server at all. The encrypted vault goes to the user's own private GitHub Gist or WebDAV (Nextcloud) folder.
4. **Local first.** SSHell keeps working fully offline. Sync copies changes between devices; it is never the only place data lives. Losing the server must never lose data.

## The security model in one paragraph (for the website and the app)

> Everything is encrypted on your device before it leaves it, with a key made from your password **and** a Secret Key that only your devices hold. The server receives locked boxes it cannot open: it never sees your password, your Secret Key, your hosts, usernames or passwords. Even someone who stole the whole server database could not open them, because without the Secret Key no amount of guessing works. The cost of that safety: we cannot reset your password or recover your data. Keep your Recovery Kit.

What the server *does* see (we say so too): your account name, how many items you have and roughly how big they are, when they change, and the IP address you connect from.

## Keys and encryption

This is the "two-secret" design (1Password's model), which makes a server breach useless even against weak passwords.

```
password ──┐
           ├─ Argon2id(salt) ─┐
Secret Key ┘ (128-bit random, │
  never sent to any server)   ├─ HKDF ──► authKey   → sent at login; the server stores Argon2id(authKey)
                              │
                              └─ HKDF ──► wrapKey   → never leaves the device
                                               │
                     random 256-bit vaultKey ◄─┘ (stored on the server wrapped by wrapKey)
                                               │
              each item (session, folder, host key, settings) is sealed separately:
              AES-256-GCM(vaultKey, random nonce, AAD = item id + revision + schema version)
```

- **The Secret Key** is made on the first device and shown once as a **Recovery Kit** (save as PDF / print). A new device gets it by scanning a QR code on a signed-in device (the Android path), or by typing it.
- **authKey** carries the Secret Key's 128 bits, so the hash the server stores cannot be brute-forced offline. The server never sees anything password-equivalent. This avoids SRP or OPAQUE, which are harder to implement correctly.
- **Changing the password** only re-wraps the vaultKey; no item is re-encrypted.
- **Per-item sealing:**
  - Only changed items travel.
  - The AAD binds each item to its id and revision, so the server cannot swap items or replay an old one unnoticed.
  - Clients remember the highest revision they have seen, so a rollback is detected.
- **Size padding:** ciphertexts are padded to size buckets, so the server cannot guess what an item is from its length.
- **Argon2id parameters** (m = 64 MiB, t = 3, p = 1) are stored with the account, so they can be raised later. Today's vault uses scrypt: it stays for the local file, and the sync key is separate.
- **Unlock on each device:** the Secret Key is stored on-device, protected by the OS keychain (Electron `safeStorage` → DPAPI / libsecret; Android Keystore with biometric unlock). Unlock asks only for the password.

## What syncs

| Item | Syncs | Notes |
|------|-------|-------|
| Sessions, folders, icons | yes | Unknown fields are preserved (forward-compat rule already in `store.js`). |
| Pinned host keys / FTPS certificates | yes | Trusting a host once trusts it everywhere. A CHANGED key on any device warns on all. |
| Private keys | opt-in | Today sessions point at a key **file path**, which means nothing on another device or on Android. Add a vault-held key store: import a key once and it syncs encrypted. Paths still work for people who prefer files. |
| Theme, layout, font size | optional | Per device by default; "sync appearance" toggle. |
| Open tabs, scrollback | no | Device-local. |

Every item gets `id` (exists), `rev` and `updatedAt`. Deletions become tombstones, kept 90 days.

## Sync protocol

A small HTTP API; the server is a dumb, authenticated store of encrypted blobs with a change feed.

```
POST   /v1/accounts               create: username, kdf params, salt, Argon2id(authKey) input, wrapped vaultKey
POST   /v1/sessions               log in with authKey → short-lived access token + refresh token (per device)
GET    /v1/items?since=<seq>      changes since a sequence number (pull)
POST   /v1/items                  batch upsert/delete, each with the rev it was based on (optimistic concurrency)
GET    /v1/events                 Server-Sent Events: "seq is now N" (no data) → client pulls
GET    /v1/devices                list / DELETE to revoke a device
DELETE /v1/account                everything, immediately
```

- **Push** 1–2 s after a local edit (debounced). **Pull** on start, on window focus, on wake, and whenever the event stream says something changed.
- **Conflicts:** the server rejects a write whose base rev is stale. The client pulls, decrypts and merges field by field when the two edits touched different fields. Otherwise the last edit wins, and the losing version is kept as a "web-01 (conflict from Laptop)" copy.
- **An open tab is never disturbed** by a remote change; the new settings apply on the next connect.
- **Status bar:** synced · syncing · offline · conflict, with the last sync time.

Bring-your-own-storage backends implement the same pull/push over a single encrypted file with ETags (GitHub Gist API, WebDAV). Live updates there are polling (about 30 s; GitHub allows 5,000 requests/hour per user).

## The server

**Recommendation: TypeScript on [Hono](https://hono.dev).** The same code runs on Cloudflare Workers for the public instance and on Node or Bun for self-hosters. It is the same language as SSHell, so contributors need one skill. All crypto is client-side, so the server stays a few hundred auditable lines.

The self-hosting experience:

| Way | What the user does |
|-----|--------------------|
| **Proxmox LXC** (most of our users) | One command in the Proxmox shell, in the style of the community helper scripts: creates a small Debian CT, installs the server, prints the URL and the certificate fingerprint. |
| **Any Linux VM** | `curl -fsSL https://…/install.sh \| sh`: a single self-contained binary (`bun build --compile`), a systemd unit and a config file. Also an `.deb`. |
| **Docker** | `docker run -p 8443:8443 -v sshell-sync:/data ghcr.io/…/sshell-sync` |
| **Localhost / LAN only** | Run the binary. Without a domain it makes a self-signed certificate. SSHell **pins its fingerprint on first connect**, exactly as it pins SSH host keys, so no CA is needed and a swapped certificate is caught. |

- **Storage:** SQLite by default (one file, easy to back up); Postgres optional.
- **TLS:** with a domain, the server obtains a certificate automatically; otherwise it uses the self-signed certificate above.
- **Limits:** quotas (for example 5 MB per account) and rate limits on login and sign-up.
- **Privacy:** no IP addresses are stored beyond the rate-limit window, and no analytics.

## The free public server: "SSHell Cloud", without depending on one person

GitHub cannot run a server: Pages is static only, and Actions is not for hosting. The options:

1. **Cloudflare Workers + Durable Objects (recommended).**
   - The free plan includes SQLite-backed Durable Objects: 100,000 requests/day, 5 GB total storage, and 1 GB per object.
   - When a free limit is reached, requests fail; nothing is billed.
   - One Durable Object per account holds its items, and the WebSocket/event stream lives there too (hibernating sockets cost nothing while idle).
   - It runs on Cloudflare's global network with very high uptime, and there is **no machine for the maintainers to keep running**.
   - Encrypted blobs of a few KB per user mean storage is not the constraint; request volume is. Live events via hibernating sockets instead of polling keep each user to tens of requests per day, so about 1–2k active users fit the free plan.
   - Past that, the paid plan is about $5/month, which GitHub Sponsors or Open Collective can cover.
2. **Bring your own storage:** the real answer to depending on the project. Anyone can sync through their own private Gist or WebDAV with no SSHell server involved at all.
3. **Self-hosting** for everyone who wants their own extra layer.

Making the public instance outlive any one person:
- run it from a GitHub **organisation** with two or more maintainers holding access, and keep its deploy in the repo (GitHub Actions deploys on tag);
- publish a status page and a written "if this service ends" promise: 90 days' notice, export always available, and the app keeps a full local copy anyway;
- in the app, **switching provider is one click**: export from one, import into another, with the data never decrypted anywhere but on the device.

## Android

Electron does not run on Android, and today's renderer calls Node directly (`ssh2`, `fs`, `net`), so this is the biggest piece of work. Options:

| Option | Reuse | Cost | Verdict |
|--------|-------|------|---------|
| **Tauri 2 + russh** (Rust SSH) + xterm.js | UI (HTML/JS) largely; the SSH/SFTP layer is rewritten in Rust | High once, then one codebase for Windows, Linux, macOS, Android and iOS, with far smaller installs than Electron | **Recommended, after a spike.** Open-source clients already ship this exact stack on Android (e.g. Luma). |
| Capacitor (Android WebView) + a native SSH plugin (sshj/MINA in Kotlin) | UI; SSH bridged per call | Medium; two backends to keep in step (Node on desktop, Kotlin on Android) | Fallback. |
| Separate native Kotlin app | Only the sync format | Highest | No. |

Whatever the toolkit, Android needs its own UI work:
- an extra-keys row (Esc, Ctrl, Alt, Tab, arrows), touch selection, and pinch to zoom;
- a sessions-first home screen;
- tear-off windows become Android split-screen and free-form windows;
- a foreground service to keep sessions alive in the background;
- biometric unlock;
- QR pairing to receive the Secret Key.

**First step:** a 2–3 day spike that opens one SSH session with russh inside a Tauri 2 Android build, renders it in xterm.js, and checks background behaviour. That spike decides the route before anything big is rewritten. To make any later move possible, desktop SSHell should first put a small interface between the UI and SSH/SFTP (today's direct `ssh2` calls), so the backend can be swapped.

## Testing

- **Linux, locally:** any headless Ubuntu VM works. An Ubuntu cloud image run without a window (for example VMware's `vmrun … nogui`), NAT-only and reachable by SSH key, runs `npm ci`, the test suite and the UI harness under `xvfb-run`; the harness renders offscreen, so no desktop is needed.
- **Android:** the official **Android Emulator** from the Android SDK, run headless (`emulator -no-window`) and driven by `adb` for installs, input and screenshots. It works alongside Hyper-V through the Windows Hypervisor Platform.
- **Before every release:** the test suite and the UI harness run on Windows and on the Linux VM. They are kept on the maintainer's machine rather than in the public repository.

## Phases

| Phase | What | Rough size |
|-------|------|-----------|
| 0 | SSHell 1.2: RDP and the scanner's version detection removed, tear-off windows, keyboard navigation, auto-lock, auto-reconnect, `~/.ssh/config` import and jump hosts, audit fixes | done |
| 1 | Test runs on Windows and a headless Linux VM; Linux check of 1.2 | done |
| 2 | Sync spec + crypto library with published test vectors; item model (`rev`, tombstones) in the vault | 1 week |
| 3 | Server (Hono): API, SQLite, Docker image, single binary, LXC/VM installer, self-signed + pinning | 1–2 weeks |
| 4 | Desktop sync: Settings ▸ Sync, account and Recovery Kit, engine, conflicts, status bar, device list | 2 weeks |
| 5 | Public instance on Cloudflare + Gist/WebDAV backends + security page + "if this ends" promise | 1 week |
| 6 | SSH/SFTP interface in desktop SSHell; Tauri 2 + russh Android spike | 1 week |
| 7 | Android app MVP (sessions, terminal, extra keys, sync, QR pairing) | 4–8 weeks |

## Still open

- **The Android route:** to be decided by the Tauri 2 spike, with Capacitor as the fallback.
- **Testing:**
  - Linux is checked on a headless Ubuntu 24.04 VM on VMware Workstation, driven over SSH.
  - The headless Android emulator is set up when the Android spike starts, since there is nothing to run on it before then.

Sources for the hosting and Android facts:
- [Durable Objects limits](https://developers.cloudflare.com/durable-objects/platform/limits)
- [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing)
- [Durable Objects on the Workers Free plan (changelog, 2025-04-07)](https://developers.cloudflare.com/changelog/2025-04-07-durable-objects-free-tier)
- [Workers limits](https://developers.cloudflare.com/workers/platform/limits)
- [Luma: Tauri 2 + russh SSH client with Android](https://github.com/LuminescentDev/Luma)
