// Assembles the window from the HTML partials in views/ and starts the app.
// It lives in its own file rather than inline in index.html so the page's
// Content-Security-Policy can refuse every inline script: with Node
// integration on, one server-supplied string reaching innerHTML unescaped
// (an <img onerror=…>) would otherwise run with full access to the machine.
(function () {
    const fs = require('fs');
    const path = require('path');
    document.documentElement.classList.add(process.platform === 'win32' ? 'is-win' : 'is-other');
    const viewsDir = path.join(__dirname, 'views');
    const read = f => fs.readFileSync(path.join(viewsDir, f), 'utf8');
    const fail = (what, e) => {
        const box = document.createElement('div');
        box.style.cssText = 'padding:40px;color:#f85149;font-family:monospace;white-space:pre-wrap';
        box.textContent = what + '\n\n' + (e && e.stack || e && e.message || e);
        document.body.replaceChildren(box);
    };
    try {
        document.getElementById('mount-topbar').innerHTML = read('topbar.html');
        document.getElementById('mount-sidebar').innerHTML = read('sidebar.html');
        document.getElementById('mount-content').innerHTML = read('content.html');
        document.getElementById('mount-overlays').innerHTML =
            read('lock.html') + read('popovers.html') + read('dialogs.html') + read('modals.html') + read('inputs.html');
    } catch (e) {
        fail('Failed to load UI partials.', e);
        return;
    }
    try { require('./app.js'); }
    catch (e) { fail('SSHell failed to start.', e); }
})();
