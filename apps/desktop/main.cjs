'use strict';
const { app, BrowserWindow, dialog, ipcMain, nativeTheme, safeStorage, screen, session, shell, utilityProcess } = require('electron');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { startServer, writeEditorOrigin, clearEditorOrigin } = require('./server-process.cjs');
const { windowChrome, onboardingWindowOptions, FALLBACK_WORK_AREA } = require('./window-chrome.cjs');
const { WINDOW_BOUNDS_FILE, resolveWindowBounds, readWindowBounds, trackWindowBounds } = require('./window-bounds.cjs');
const { applyThemeSource } = require('./theme-source.cjs');
const { savedPlace } = require('./saved-place.cjs');
const { attachSecretBroker, createSecretBroker } = require('./secret-broker.cjs');
const { registerProtocolClient, loadInitialWindowUrl, navigateToUrl, attachWebContentsLoadTracking, createDeepLinkController } = require('./deep-link.cjs');

const RESTART_URL = 'bragi-desktop://restart';
const serverEntry = app.isPackaged ? path.join(process.resourcesPath, 'server', 'server.mjs') : path.join(__dirname, 'bundle', 'server.mjs');

let win = null;
let windowMode = null;
let server = null;
let origin = null;
let serverPid = null;
let quitting = false;
let starting = false;
const desktopConfigFile = () => path.join(app.getPath('userData'), 'bragi.config.json');
const clearDesktopOrigin = () => {
  if (!serverPid) return;
  try { clearEditorOrigin(desktopConfigFile(), { pid: serverPid }); } catch { /* ignore */ }
};

// Windows and Linux: the server keeps API keys through this process's safeStorage (macOS uses the Keychain itself).
let secretBroker = null;
const secrets = () => (secretBroker ??= createSecretBroker({ safeStorage, dir: path.join(app.getPath('userData'), 'secrets') }));

const escapeHtml = text => String(text ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function detectUiLang() {
  const envLang = String(process.env.BRAGI_LANG || '').trim().toLowerCase();
  if (envLang === 'ja' || envLang === 'en') return envLang;
  try {
    const raw = fs.readFileSync(path.join(app.getPath('userData'), 'bragi.config.json'), 'utf8');
    const cfg = JSON.parse(raw);
    if (cfg && (cfg.lang === 'ja' || cfg.lang === 'en')) return cfg.lang;
  } catch { /* fall through */ }
  try {
    return String(app.getLocale() || '').toLowerCase().startsWith('ja') ? 'ja' : 'en';
  } catch {
    return 'en';
  }
}

const STOPPED_COPY = {
  ja: {
    heading: 'サーバーが停止しました',
    body: 'Bragi のサーバーが動いていません。再起動してください。',
    restart: '再起動',
    close: '閉じる',
  },
  en: {
    heading: 'The server stopped',
    body: "Bragi's server isn't running. Restart it.",
    restart: 'Restart',
    close: 'Close',
  },
};

function stoppedPage(detail, { frameless = false } = {}) {
  const lang = detectUiLang();
  const copy = STOPPED_COPY[lang] || STOPPED_COPY.en;
  const chromeCss = frameless
    ? 'html,body{margin:0;background:#110E0B;color:#EDE8E0}.drag{height:38px;-webkit-app-region:drag}.wrap{max-width:34rem;margin:2rem auto;padding:0 2rem}pre{background:#1B1713;color:#EDE8E0}a,button{-webkit-app-region:no-drag}a{background:#EDE8E0;color:#110E0B}button{margin-left:.75rem;padding:.45rem 1.2rem;border-radius:6px;border:1px solid #574F46;background:none;color:#EDE8E0;font:inherit;cursor:pointer}'
    : '.wrap{max-width:34rem;margin:15vh auto;padding:0 1.5rem}pre{background:#f3f3f3}a{background:#222;color:#fff}';
  const closeBtn = frameless ? `<button type="button" onclick="window.close()">${copy.close}</button>` : '';
  const html = `<!doctype html><html lang="${lang}"><meta charset="utf-8"><title>Bragi</title>
<style>body{font:15px/1.7 -apple-system,sans-serif;color:#222}pre{white-space:pre-wrap;padding:.75rem;border-radius:6px;font-size:12px}a{display:inline-block;padding:.45rem 1.2rem;border-radius:6px;text-decoration:none}${chromeCss}</style>
${frameless ? '<div class="drag"></div>' : ''}<div class="wrap"><h1>${copy.heading}</h1><p>${copy.body}</p>${detail ? `<pre>${escapeHtml(detail)}</pre>` : ''}<p><a href="${RESTART_URL}">${copy.restart}</a>${closeBtn}</p></div></html>`;
  return 'data:text/html;charset=utf-8,' + encodeURIComponent(html);
}

const windowAlive = () => win !== null && !win.isDestroyed();
const showStopped = detail => (windowAlive() ? win.loadURL(stoppedPage(detail, { frameless: windowMode === 'onboarding' })).catch(() => {}) : undefined);

async function launch() {
  if (starting) return;
  starting = true;
  try {
    if (server) { const old = server; server = null; origin = null; clearDesktopOrigin(); serverPid = null; old.kill(); }
    const token = crypto.randomBytes(32).toString('hex');
    const configFile = desktopConfigFile();
    let started;
    try {
      const { desktopServerEnv } = require(path.join(path.dirname(serverEntry), 'cli-path.cjs'));
      started = await startServer({
        baseEnv: await desktopServerEnv(),
        // The broker answers from the first message on: the server reads its key before it reports a port.
        fork: (entry, args, options) => {
          const child = utilityProcess.fork(entry, args, options);
          if (process.platform !== 'darwin') attachSecretBroker(child, secrets());
          return child;
        },
        entry: serverEntry,
        configFile,
        token,
        // The server writes this path into other programs' settings as the way to start Bragi's MCP server; inside a
        // utility process its own execPath is a helper binary.
        appExecutable: process.execPath,
      });
    } catch (error) {
      if (!quitting) await showStopped(error.message);
      return;
    }
    // The window may have been closed, or the app asked to quit, while the server was starting.
    if (quitting || !windowAlive()) {
      const earlyPid = started.child.pid;
      started.child.kill();
      if (earlyPid) clearEditorOrigin(configFile, { pid: earlyPid });
      return;
    }
    server = started.child;
    const nextOrigin = `http://127.0.0.1:${started.port}`;
    serverPid = started.child.pid ?? process.pid;
    try { writeEditorOrigin(configFile, { origin: nextOrigin, pid: serverPid }); } catch { /* non-fatal */ }
    started.child.on('exit', () => {
      if (server !== started.child) return;
      clearDesktopOrigin();
      server = null;
      origin = null;
      serverPid = null;
      if (!quitting) showStopped('');
    });
    const failLaunch = error => {
      // If the server has already exited, its exit handler has shown the stopped page; otherwise stop it and say why.
      if (server !== started.child) return;
      clearDesktopOrigin();
      server = null;
      origin = null;
      serverPid = null;
      started.child.kill();
      if (!quitting) showStopped(error.message);
    };
    try {
      await session.defaultSession.cookies.set({ url: nextOrigin, name: 'bragi_desktop', value: token, httpOnly: true, sameSite: 'strict' });
    } catch (error) {
      failLaunch(error);
      return;
    }
    if (quitting || server !== started.child) return;
    origin = nextOrigin;
    if (!windowAlive()) return;
    const targetWin = win;
    const initialUrl = deepLinks.consumeInitialUrl(origin);
    await loadInitialWindowUrl({
      loadUrl: () => targetWin.loadURL(initialUrl),
      isTargetAlive: () => !quitting && !targetWin.isDestroyed() && win === targetWin,
      watchClosed: onClose => {
        if (targetWin.isDestroyed()) { onClose(); return () => {}; }
        targetWin.once('closed', onClose);
        return () => { if (!targetWin.isDestroyed()) targetWin.removeListener('closed', onClose); };
      },
      onFatal: failLaunch,
    });
  } finally { starting = false; }
}

function openOutside(url) {
  if (/^(https?|mailto):/i.test(url)) shell.openExternal(url);
}

// The display under the pointer is where the person is looking when they open the app.
function activeWorkArea() {
  try { return screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea; } catch { /* fall through */ }
  try { return screen.getPrimaryDisplay().workArea; } catch { return FALLBACK_WORK_AREA; }
}

function allWorkAreas() {
  try { return screen.getAllDisplays().map(display => display.workArea); } catch { return []; }
}

function attachWindowHandlers(created) {
  created.webContents.setWindowOpenHandler(({ url }) => { openOutside(url); return { action: 'deny' }; });
  created.webContents.on('will-navigate', (event, url) => {
    if (url === RESTART_URL) { event.preventDefault(); launch().catch(error => showStopped(error.message)); return; }
    let sameOrigin = false;
    try { sameOrigin = Boolean(origin) && new URL(url).origin === origin; } catch { /* not a URL: treated as external */ }
    if (sameOrigin) return;
    event.preventDefault();
    openOutside(url);
  });
  attachWebContentsLoadTracking(created.webContents, {
    getOrigin: () => origin,
    markLoadFailed: deepLinks.markLoadFailed,
    markLoadSucceeded: deepLinks.markLoadSucceeded,
  });
  created.on('closed', () => { if (win === created) { win = null; windowMode = null; } });
}

function needsOnboarding() {
  return !savedPlace(desktopConfigFile());
}

// First-launch dedicated 640x480 frameless window (Direction A). Never tracks or overwrites main window-bounds.json.
function createOnboardingWindow() {
  win = new BrowserWindow({
    ...onboardingWindowOptions(activeWorkArea()),
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, preload: path.join(__dirname, 'preload.cjs') },
  });
  windowMode = 'onboarding';
  attachWindowHandlers(win);
}

function createWindow() {
  const boundsFile = path.join(app.getPath('userData'), WINDOW_BOUNDS_FILE);
  const bounds = resolveWindowBounds({
    savedBounds: readWindowBounds(boundsFile),
    activeWorkArea: activeWorkArea(),
    workAreas: allWorkAreas(),
  });
  win = new BrowserWindow({
    ...bounds,
    title: 'Bragi',
    ...windowChrome(process.platform),
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, preload: path.join(__dirname, 'preload.cjs') },
  });
  windowMode = 'main';
  trackWindowBounds(win, { file: boundsFile, initialBounds: bounds });
  attachWindowHandlers(win);
}

const fromOurPage = event => Boolean(origin) && windowAlive() && event.senderFrame?.url.startsWith(origin + '/');

// The page's appearance choice reaches the window frame (title bar, traffic lights, native menus); anything but the three modes is refused.
ipcMain.handle('bragi:set-theme-source', (event, mode) => {
  if (!fromOurPage(event)) return false;
  return applyThemeSource(nativeTheme, mode);
});

ipcMain.handle('bragi:choose-folder', async event => {
  if (!fromOurPage(event)) return null;
  const result = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'] });
  return result.canceled ? null : result.filePaths[0] ?? null;
});

// Shows the writing folder in Finder or Explorer. The folder is read from the settings file here, so the page never
// holds the path and cannot ask for another one.
ipcMain.handle('bragi:reveal-workspace', async event => {
  if (!fromOurPage(event)) return false;
  const vault = savedPlace(path.join(app.getPath('userData'), 'bragi.config.json'));
  if (!vault) return false;
  try { return (await shell.openPath(vault)) === ''; } catch { return false; }
});

// Shows the activation log (the server writes it next to the settings file) in Finder or Explorer; the folder when there is no log yet.
ipcMain.handle('bragi:reveal-activity-log', async event => {
  if (!fromOurPage(event)) return false;
  const file = path.join(app.getPath('userData'), 'activation.jsonl');
  if (fs.existsSync(file)) { shell.showItemInFolder(file); return true; }
  // openPath answers with an error message, or '' when it worked.
  return (await shell.openPath(app.getPath('userData'))) === '';
});

// Swaps the 640x480 onboarding window for the full main window once setup finishes (or Skip completes).
ipcMain.handle('bragi:finish-onboarding', async (event, nextPath) => {
  if (!fromOurPage(event)) return false;
  if (windowMode !== 'onboarding') return false;
  const safePath = typeof nextPath === 'string' && nextPath.startsWith('/') && !nextPath.startsWith('//') ? nextPath : '/';
  const prev = win;
  createWindow();
  const nextWin = win;
  try {
    await nextWin.loadURL(`${origin}${safePath}`);
    focusWindow(nextWin);
  } catch { /* non-fatal: window stays open on load retry */ }
  if (prev && !prev.isDestroyed()) prev.close();
  return true;
});

ipcMain.handle('bragi:close-window', event => {
  if (!fromOurPage(event)) return false;
  if (windowAlive()) win.close();
  return true;
});

function getCurrentWindowUrl(target) {
  try { return target && !target.isDestroyed() ? target.webContents.getURL() : null; } catch { return null; }
}

function focusWindow(target) {
  if (!target || target.isDestroyed()) return;
  if (target.isMinimized()) target.restore();
  if (typeof target.show === 'function') target.show();
  if (process.platform === 'darwin' && typeof app.focus === 'function') app.focus({ steal: true });
  target.focus();
}

function ensureMainWindow() {
  if (!windowAlive()) {
    if (needsOnboarding()) createOnboardingWindow();
    else createWindow();
  }
  return win;
}

const deepLinks = createDeepLinkController({
  isReady: () => app.isReady(),
  isStarting: () => starting,
  isQuitting: () => quitting,
  getOrigin: () => origin,
  getWindow: () => (windowAlive() ? win : null),
  getCurrentUrl: target => getCurrentWindowUrl(target),
  ensureWindow: () => ensureMainWindow(),
  startServer: () => { launch().catch(error => showStopped(error.message)); },
  navigateWindow: (target, href) => navigateToUrl(target, href, {
    focusWindow,
    onSuccess: deepLinks.markLoadSucceeded,
    onFailure: deepLinks.markLoadFailed,
  }),
  focusWindow,
});

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  registerProtocolClient(app);
  app.on('open-url', (event, url) => {
    event.preventDefault();
    deepLinks.handleUrl(url);
  });
  deepLinks.handleArgv(process.argv);
  app.on('second-instance', (_event, argv) => {
    deepLinks.handleSecondInstance(argv);
  });
  app.on('before-quit', () => { quitting = true; clearDesktopOrigin(); server?.kill(); });
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
  app.on('activate', () => { deepLinks.handleActivate(); });
  app.whenReady().then(() => { ensureMainWindow(); return launch(); }).catch(error => { console.error(error); app.exit(1); });
}
