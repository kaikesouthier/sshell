<div align="center">

<img src="app/assets/logo.svg" alt="SSHell" width="120" height="120">

# SSHell

**A modern, encrypted SSH session manager for the desktop.**

Tabbed terminals you can tear off into their own windows, a built-in SFTP and FTP/FTPS client, a live server dashboard, a broadcast grid, a port scanner, and full theming — in one keyboard-friendly app.

[![License: MIT](https://img.shields.io/badge/License-MIT-5b9bff.svg)](LICENSE)
![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20Linux-5b9bff.svg)
![Electron](https://img.shields.io/badge/built%20with-Electron-4f46e5.svg)

</div>

---

![SSHell — saved sessions, tabbed terminals and live server metrics](docs/screenshot.png)

## Features

- **Tabbed terminals** — full xterm.js terminals with reconnect, per-tab menus, drag-to-reorder, find in the scrollback (Ctrl+Shift+F), and Ctrl+wheel to zoom the text of any terminal or grid pane.
- **Tear-off windows** — drag a terminal tab off the strip (or press Ctrl+Shift+D) and it becomes a window of its own on your desktop, still on the same connection with its scrollback intact. Its close button docks it back into SSHell.
- **Encrypted vault** — every session (passwords and key passphrases included) is stored with **AES‑256‑GCM**, keyed by **scrypt** from a master passphrase you set on first run. Nothing is written in the clear.
- **Jump hosts and `~/.ssh/config`** — import your OpenSSH config (aliases, users, keys, `Include`, `ProxyJump` chains) and connect through one or more jump hosts, each with its own host-key check and login.
- **Stays connected, locks itself** — a dropped session reconnects by itself (backing off between tries; never after `exit` or a refused login), and the vault locks after a period of inactivity or when your computer locks or sleeps. Ctrl+Shift+L locks it now.
- **SSH agent and 2FA** — authenticate through Pageant, the Windows OpenSSH agent, 1Password, KeeAgent or a hardware key, with no secret stored in the vault at all. Servers that ask questions during login (keyboard-interactive, so TOTP and most PAM setups) are answered as they ask.
- **Trust-on-first-use host keys** — SSH host keys are verified and pinned like OpenSSH; you're warned loudly if a key ever changes.
- **SFTP file browser** — browse, upload, download, rename, delete, and "open with" your local editor (edits sync back). Transfers run on their **own SSH connection** so a big upload never freezes your shell.
- **FTP and FTPS** — FTP sessions open in a file-browser tab of their own, with explicit or implicit TLS and the server's certificate shown to you before any password is sent.
- **Port scanner** — sweep a host or a range from your computer or through an open SSH session, identify the services found, and open or save what it finds as a session.
- **Live server dashboard** — CPU, memory, network, uptime, logged-in users, and disk shown live in the status bar for the active session.
- **Broadcast grid** — an infinite, zoomable canvas of your open sessions. Type once and broadcast to the servers you pick; bulk-upload files to many hosts at once.
- **Organize everything** — nested folders, multi-select, bulk open/delete, quick rename, and per-session icons and colors.
- **Full theming** — a built-in theme builder with 22 presets (including *Hellfire*, in the logo's colours), plus resizable sidebar and status bar that remember their size.
- **Keyboard-first** — Ctrl+T opens any session by typing part of its name; the session list, menus and file lists all work with the arrow keys. See the in-app **Keyboard Shortcuts** panel (Tools ▸ Keyboard Shortcuts).

## Keyboard

| Keys | Does |
|------|------|
| Ctrl+T | Open a session — type to search, ↑/↓ to choose, Enter to open |
| Ctrl+0 | Move into the session list — arrows, Enter to open, → / ← for folders, F2 rename, Del delete, Esc back to the terminal |
| Ctrl+Shift+F | Find in the terminal's scrollback |
| Ctrl+Shift+D | Move the terminal to its own window, or dock it back |
| Ctrl+W · Ctrl+R · Ctrl+E | Close · reconnect · edit the current session |
| Ctrl+Shift+L | Lock SSHell now |
| Ctrl+PageUp/PageDown · Ctrl+1…9 | Switch tabs |

## Security model

SSHell is a **local desktop app**, and the master passphrase protects your saved credentials **at rest**:

- The vault (`sessions.json`) is AES‑256‑GCM encrypted; the key is derived with scrypt and **held only as a wiped-on-exit buffer** — the passphrase itself is never retained.
- Viewing a stored password, or exporting the vault, requires re-entering the master passphrase.
- Host keys are pinned on first connect and re-verified every time.
- The vault can lock itself after inactivity and whenever the computer locks or sleeps; locking wipes the key from memory and docks any torn-off terminal windows.
- The packaged app disables DevTools, pins navigation to its own files, allows no inline script, and grants web pages no permissions.
- **No telemetry, no update checks, no phoning home.** SSHell only connects where you tell it to: your SSH, SFTP and FTP sessions and the scans you start.
- New releases keep opening vaults that older releases saved, and older releases keep opening what new ones save (tested against the real 1.0 and 1.1 code).

It is **not** a defense against malware already running as your user — like any SSH client, once the vault is unlocked the credentials are in memory so the app can connect. Keep your machine and your master passphrase safe.

## Install

Grab the latest build from the [Releases](https://github.com/kaikesouthier/sshell/releases) page:

- **Windows** — `SSHell-<version>-x64-setup.exe` (installer) or `SSHell-<version>-x64-portable.exe` (no install).
- **Linux** — `SSHell-<version>-x64.AppImage` or the `.deb`.

## Build from source

Requires **Node.js 18+**.

```bash
git clone https://github.com/kaikesouthier/sshell.git
cd sshell
npm install

# Run it
npm start

# Build the stylesheet (only needed after changing styles)
npm run css

# Package installers
npm run dist          # Windows (nsis + portable)
npm run dist:linux    # Linux  (AppImage + deb)
```

Regenerate the app icons from `app/assets/logo.svg` after editing the logo:

```bash
npm run make-icons
```

## Where your data lives

SSHell stores its vault and settings in your OS application-data folder:

- **Windows** — `%APPDATA%\SSHell\`
- **Linux** — `~/.config/SSHell/`

You can relocate the data folder from **File ▸ Configuration**. If you forget your master passphrase there is **no recovery** — the data is encrypted; delete `sessions.json` to start over.

## Development

Everything the app runs lives in `app/`. The renderer is plain CommonJS modules under `app/src/`, with HTML partials in `app/views/` and styles in `app/assets/`. There is no bundler — modules load via `require()`.

| Path | What's there |
|------|--------------|
| `app/main.js` | Electron main process (windows, tear-off windows, IPC, navigation hardening) |
| `app/boot.js` | Assembles the window from `app/views/` and starts the renderer (kept out of `index.html` so its CSP can refuse inline scripts) |
| `app/app.js` | Renderer entry point and global shortcuts |
| `app/src/` | Feature modules (tabs, tear-off windows, sftp, ftp, grid, scanner, crypto, vault, …) |
| `app/views/` | HTML partials assembled at startup |
| `app/assets/` | Styles, the logo, and generated icons |
| `docs/` | The plan for sync and Android, and the screenshot above |
| `tools/` | The icon generator |

## Contributing

Issues and pull requests are welcome. Please keep the existing code style (the codebase favors small modules and comments that explain *why*, not *what*), and say in the pull request how you checked the change.

## License

[MIT](LICENSE) © Kaike Southier
