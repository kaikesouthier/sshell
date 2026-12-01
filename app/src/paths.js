
const path = require('path');

let DEFAULT_DIR;
try { DEFAULT_DIR = require('electron').ipcRenderer.sendSync('get-default-data-dir'); } catch (e) {}
if (!DEFAULT_DIR) DEFAULT_DIR = path.join(__dirname, '..');

function getDataDir() {
    try { return localStorage.getItem('sshell.dataDir') || DEFAULT_DIR; }
    catch (e) { return DEFAULT_DIR; }
}
function setDataDir(dir) { try { localStorage.setItem('sshell.dataDir', dir); } catch (e) {} }
// Back to the per-user folder, by forgetting the choice rather than recording
// today's default path, which can move with the profile.
function resetDataDir() { try { localStorage.removeItem('sshell.dataDir'); } catch (e) {} }
function isDefaultDataDir() {
    const norm = d => { const r = path.resolve(d); return process.platform === 'win32' ? r.toLowerCase() : r; };
    return norm(getDataDir()) === norm(DEFAULT_DIR);
}
function sessionsPath() { return path.join(getDataDir(), 'sessions.json'); }
function configPath() { return path.join(getDataDir(), 'config.json'); }

module.exports = { getDataDir, setDataDir, resetDataDir, isDefaultDataDir, sessionsPath, configPath, DEFAULT_DIR };
