const { app, BrowserWindow, ipcMain, dialog, nativeImage, session, powerMonitor } = require('electron');
const path = require('path');
const { pathToFileURL } = require('url');

app.setName('SSHell');
if (process.platform === 'win32') app.setAppUserModelId('com.sshell.app');

process.on('uncaughtException', err => console.error('[main] uncaughtException', err));
process.on('unhandledRejection', err => console.error('[main] unhandledRejection', err));

const ICON_PATH = path.join(__dirname, 'assets', 'icon.png');
const appIcon = nativeImage.createFromPath(ICON_PATH);
const isWin = process.platform === 'win32';

ipcMain.on('get-default-data-dir', (e) => {
    // Always the per-user application-data folder (…/AppData/Roaming/SSHell on
    // Windows), so the vault lives outside the install directory and a dev run
    // never writes session files into the source tree.
    try { e.returnValue = app.getPath('userData'); }
    catch (err) { e.returnValue = __dirname; }
});

// Never reject: an unhandled rejection in the renderer is a crash, and several
// callers await these without a catch.
ipcMain.handle('save-dialog', async (e, opts) => {
    try { return await dialog.showSaveDialog(BrowserWindow.getFocusedWindow(), opts || {}); }
    catch (err) { return { canceled: true, filePath: undefined, error: err.message }; }
});
ipcMain.handle('open-dialog', async (e, opts) => {
    try { return await dialog.showOpenDialog(BrowserWindow.getFocusedWindow(), opts || {}); }
    catch (err) { return { canceled: true, filePaths: [], error: err.message }; }
});

ipcMain.handle('set-titlebar-overlay', (e, opts) => {
    const w = BrowserWindow.fromWebContents(e.sender) || BrowserWindow.getFocusedWindow();
    if (w && typeof w.setTitleBarOverlay === 'function') {
        try { w.setTitleBarOverlay(opts); } catch (err) {}
    }
});

// A torn-off window's caption buttons follow the theme too. Only windows this
// app opened are reachable, by the name the renderer gave them.
ipcMain.handle('set-popout-overlay', (e, name, opts) => {
    const w = popouts.get(name);
    if (!w || w.isDestroyed()) return;
    try { if (opts && opts.color) w.setBackgroundColor(opts.color); } catch (err) {}
    if (isWin && typeof w.setTitleBarOverlay === 'function') {
        try { w.setTitleBarOverlay(opts); } catch (err) {}
    }
});

// "Show window" on a torn-off session's tab: window.focus() from the page
// cannot raise a window that is minimised.
ipcMain.on('focus-popout', (e, name) => {
    const w = popouts.get(name);
    if (!w || w.isDestroyed()) return;
    if (w.isMinimized()) w.restore();
    w.show();
    w.focus();
});

// Brings the main window forward: docking a torn-off session, or a question
// (2FA, a new host key) that the main window asks while a torn-off one has
// the user's attention.
ipcMain.on('focus-main-window', e => {
    const w = BrowserWindow.fromWebContents(e.sender);
    if (!w || w.isDestroyed()) return;
    if (w.isMinimized()) w.restore();
    w.show();
    w.focus();
});

// Allowing any file:// URL meant dropping a downloaded .html onto the window
// navigated this renderer to it, and the new page inherits full Node access.
// The window may show only the app itself, and no frame may load at all.
function guardNavigation(webContents, appEntry) {
    const isApp = url => { try { return new URL(url).href === appEntry; } catch (e) { return false; } };
    webContents.on('will-navigate', (e, url) => {
        if (!isApp(url)) { e.preventDefault(); console.error('[main] blocked navigation to', url); }
    });
    webContents.on('will-frame-navigate', e => {
        if (!(e.isMainFrame && isApp(e.url))) e.preventDefault();
    });
}

let mainWindow = null;

function createWindow() {
    const opts = {
        width: 1600,
        height: 900,
        minWidth: 940,
        minHeight: 560,
        icon: appIcon,
        backgroundColor: '#0b0e14',
        webPreferences: {
            nodeIntegration: true,
            nodeIntegrationInSubFrames: false,
            contextIsolation: false,
            spellcheck: false,
            // The SSH connections, the metrics and the port scanner all run on
            // this page's timers. Throttled, a minimised window slowed a scan
            // twentyfold, and a session torn off into its own window would stall
            // whenever this one was hidden.
            backgroundThrottling: false,
            // The renderer can read the vault key directly, so a console in a
            // shipped build hands every credential to anyone at the keyboard.
            devTools: !app.isPackaged
        }
    };
    if (isWin) {
        opts.titleBarStyle = 'hidden';
        opts.titleBarOverlay = { color: '#0b0e14', symbolColor: '#e6edf3', height: 44 };
    }
    const win = new BrowserWindow(opts);
    mainWindow = win;
    win.removeMenu();
    win.on('closed', () => { if (mainWindow === win) mainWindow = null; });

    win.webContents.on('render-process-gone', async (e, details) => {
        if (details.reason === 'clean-exit') return;
        const r = await dialog.showMessageBox(win, {
            type: 'error', buttons: ['Reload', 'Quit'], defaultId: 0, cancelId: 1,
            title: 'SSHell stopped responding',
            message: 'The window crashed (' + details.reason + ').',
            detail: 'Your saved sessions on disk are unaffected. Open tabs will be lost.'
        }).catch(() => ({ response: 0 }));
        if (win.isDestroyed()) return;
        if (r.response === 0) win.reload(); else win.destroy();
    });
    win.webContents.on('unresponsive', () => console.error('[main] renderer unresponsive'));

    // The only window the page may open is a tear-off for one of its own
    // terminals (src/popout.js); see allowPopout below.
    win.webContents.setWindowOpenHandler(details => allowPopout(details));
    win.webContents.on('did-create-window', (child, details) => adoptPopout(child, details));
    // The torn-off windows run on this renderer's code, so they cannot outlive
    // it: not a reload, not a crash, not the window closing.
    win.webContents.on('did-start-navigation', e => { if (e.isMainFrame && !e.isSameDocument) closePopouts(); });
    win.webContents.on('render-process-gone', () => closePopouts());
    win.on('close', () => closePopouts());

    guardNavigation(win.webContents, pathToFileURL(path.join(__dirname, 'index.html')).href);
    win.webContents.on('will-attach-webview', e => e.preventDefault());

    // Absolute: loadFile resolves a relative path against the project root
    // (where package.json is), and the page lives beside this file in app/.
    win.loadFile(path.join(__dirname, 'index.html')).catch(err => {
        console.error('[main] loadFile failed', err);
        dialog.showErrorBox('SSHell failed to start', String(err && err.message || err));
    });
}

// ---- Tear-off windows -------------------------------------------------------
// A terminal tab can move into a window of its own (src/popout.js). The page
// opens it with window.open('', 'sshell-pop-<tab id>'), so the window shares
// the renderer that holds the SSH connection and the terminal's DOM simply
// moves there: nothing reconnects. Main only shapes the window and fences it in.
const POPOUT_NAME = /^sshell-pop-[\w-]{1,80}$/;
const popouts = new Map();

function allowPopout(details) {
    if (details.url !== 'about:blank' || !POPOUT_NAME.test(details.frameName || '')) return { action: 'deny' };
    const o = {
        minWidth: 360, minHeight: 200, icon: appIcon, backgroundColor: '#0b0e14', autoHideMenuBar: true,
        webPreferences: { backgroundThrottling: false, spellcheck: false, devTools: !app.isPackaged }
    };
    if (isWin) { o.titleBarStyle = 'hidden'; o.titleBarOverlay = { color: '#0b0e14', symbolColor: '#e6edf3', height: 34 }; }
    return { action: 'allow', overrideBrowserWindowOptions: o };
}

function adoptPopout(child, details) {
    const name = details && details.frameName;
    if (!POPOUT_NAME.test(name || '')) { child.destroy(); return; }
    popouts.set(name, child);
    child.removeMenu();
    const wc = child.webContents;
    // The page is about:blank written by the app. It inherits the opener's
    // Node access, so it must never be navigated anywhere: not by a link, not
    // by a file dropped on it, not by a frame.
    wc.on('will-navigate', e => e.preventDefault());
    wc.on('will-frame-navigate', e => { if (!(e.isMainFrame && e.url === 'about:blank')) e.preventDefault(); });
    wc.on('will-attach-webview', e => e.preventDefault());
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    child.on('closed', () => { if (popouts.get(name) === child) popouts.delete(name); });
}

// destroy(), not close(): a closing tear-off docks its terminal back, which
// is pointless (and racy) while the page itself is going away.
function closePopouts() {
    popouts.forEach(w => { try { if (!w.isDestroyed()) w.destroy(); } catch (e) {} });
    popouts.clear();
}

// The decrypted vault lives in the main window's renderer. When the computer
// locks or goes to sleep, the renderer is told, and locks the vault too unless
// the user turned that off in Configuration (src/autolock.js decides). Linux
// reports no screen lock, only sleep.
function forwardSystemLock() {
    const tell = () => {
        const w = mainWindow;
        if (w && !w.isDestroyed()) w.webContents.send('system-lock');
    };
    powerMonitor.on('lock-screen', tell);
    powerMonitor.on('suspend', tell);
}

// Each instance holds the whole store in memory and rewrites the entire vault on every save, so a second window silently overwrites the first one's…
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
    app.quit();
} else {
    app.on('second-instance', () => {
        // Not getAllWindows()[0]: that can be a torn-off terminal window.
        const win = mainWindow;
        if (!win || win.isDestroyed()) return;
        if (win.isMinimized()) win.restore();
        win.show();
        win.focus();
    });

    app.whenReady().then(() => {
        if (process.platform === 'darwin' && !appIcon.isEmpty()) {
            try { app.dock.setIcon(appIcon); } catch (e) {}
        }
        // Nothing in SSHell needs the camera, the microphone, notifications or
        // any other permission a page can ask for; Electron grants them by default.
        session.defaultSession.setPermissionRequestHandler((wc, permission, cb) => cb(false));
        session.defaultSession.setPermissionCheckHandler(() => false);
        createWindow();
        forwardSystemLock();

        app.on('activate', () => {
            if (BrowserWindow.getAllWindows().length === 0) createWindow();
        });
    });
}

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
});
