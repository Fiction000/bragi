'use strict';

const path = require('node:path');

// Accepted custom URL scheme and canonical routes matching apps/editor/server.mjs:
//   bragi://                 -> /
//   bragi://open             -> /
//   bragi://open/            -> /
//   bragi://open/r/<key>     -> /r/<key>/
//   bragi://open/r/<key>/    -> /r/<key>/
//   bragi://r/<key>          -> /r/<key>/
//   bragi://r/<key>/         -> /r/<key>/
//
// The editor does not consume deep-link query parameters or fragments; any query
// string, fragment, userinfo, port, percent-encoding, backslash, whitespace,
// control character, dot-segment, or unknown path is rejected (fail closed).
const SCHEME = 'bragi';
const SCHEME_PREFIX = /^bragi:\/\//i;
const UNSAFE_RAW_CHARS = /[\x00-\x1f\x7f\s\\%?#@]/;
const MAX_URL_LENGTH = 1024;
const MAX_KEY_LENGTH = 512;
const RUN_KEY_RE = new RegExp(`^[A-Za-z0-9_-]{1,${MAX_KEY_LENGTH}}$`);

function parseDeepLink(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_URL_LENGTH) return null;
  if (UNSAFE_RAW_CHARS.test(raw)) return null;
  if (!SCHEME_PREFIX.test(raw)) return null;

  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== `${SCHEME}:`) return null;
  if (parsed.username || parsed.password || parsed.port || parsed.search || parsed.hash) return null;

  const rest = raw.slice(`${SCHEME}://`.length);
  if (rest === '') return { pathname: '/', key: null };
  if (rest.startsWith('/')) return null;

  const trimmed = rest.endsWith('/') ? rest.slice(0, -1) : rest;
  if (trimmed === '' || trimmed.startsWith('/') || trimmed.endsWith('/') || trimmed.includes('//')) return null;

  const segments = trimmed.split('/');
  if (segments.some(seg => seg === '' || seg === '.' || seg === '..')) return null;

  if (segments.length === 1 && segments[0] === 'open') {
    return { pathname: '/', key: null };
  }
  if (segments.length === 2 && segments[0] === 'r') {
    const key = segments[1];
    if (!RUN_KEY_RE.test(key)) return null;
    return { pathname: `/r/${key}/`, key };
  }
  if (segments.length === 3 && segments[0] === 'open' && segments[1] === 'r') {
    const key = segments[2];
    if (!RUN_KEY_RE.test(key)) return null;
    return { pathname: `/r/${key}/`, key };
  }
  return null;
}

function resolveDeepLinkUrl(rawOrParsed, origin) {
  if (typeof origin !== 'string' || origin.length === 0) return null;
  const parsed = typeof rawOrParsed === 'string'
    ? parseDeepLink(rawOrParsed)
    : (rawOrParsed && typeof rawOrParsed === 'object' && typeof rawOrParsed.pathname === 'string' ? rawOrParsed : null);
  if (!parsed) return null;

  let trustedOrigin;
  try {
    trustedOrigin = new URL(origin);
  } catch {
    return null;
  }
  if (trustedOrigin.protocol !== 'http:' && trustedOrigin.protocol !== 'https:') return null;

  let resolved;
  try {
    resolved = new URL(parsed.pathname, trustedOrigin.origin);
  } catch {
    return null;
  }
  if (resolved.origin !== trustedOrigin.origin) return null;
  if (resolved.pathname !== parsed.pathname || resolved.search !== '' || resolved.hash !== '') return null;
  return resolved.href;
}

function extractDeepLinkFromArgv(argv) {
  if (!Array.isArray(argv)) return null;
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (typeof arg !== 'string') continue;
    const parsed = parseDeepLink(arg);
    if (parsed) return parsed;
  }
  return null;
}

function registerProtocolClient(app, proc = process) {
  if (!app || typeof app.setAsDefaultProtocolClient !== 'function') return false;
  try {
    if (app.isPackaged) {
      return Boolean(app.setAsDefaultProtocolClient(SCHEME));
    }
    if (proc?.defaultApp && proc?.env?.BRAGI_REGISTER_DEV_PROTOCOL === '1') {
      const entry = Array.isArray(proc.argv) ? proc.argv[1] : null;
      if (typeof entry !== 'string' || entry.length === 0 || typeof proc.execPath !== 'string' || proc.execPath.length === 0) {
        return false;
      }
      return Boolean(app.setAsDefaultProtocolClient(SCHEME, proc.execPath, [path.resolve(entry)]));
    }
    return false;
  } catch {
    return false;
  }
}

function isNavigationAbortedError(error) {
  return Boolean(error && (error.code === 'ERR_ABORTED' || error.errno === -3));
}

async function loadInitialWindowUrl({ loadUrl, isTargetAlive = () => true, watchClosed, onFatal }) {
  const settledLoad = Promise.resolve()
    .then(loadUrl)
    .then(
      () => ({ status: 'loaded' }),
      error => ({ status: 'error', error }),
    );

  let outcome;
  if (typeof watchClosed === 'function') {
    let cleanup = () => {};
    const closedPromise = new Promise(resolve => {
      const done = () => resolve({ status: 'detached' });
      cleanup = watchClosed(done) || (() => {});
    });
    try {
      outcome = await Promise.race([settledLoad, closedPromise]);
    } finally {
      cleanup();
    }
  } else {
    outcome = await settledLoad;
  }

  if (outcome.status === 'loaded') return 'loaded';
  if (outcome.status === 'detached') return 'detached';
  if (isNavigationAbortedError(outcome.error)) return 'aborted';
  if (!isTargetAlive()) return 'detached';
  if (typeof onFatal === 'function') onFatal(outcome.error);
  return 'failed';
}

function attachWebContentsLoadTracking(webContents, { getOrigin, markLoadFailed, markLoadSucceeded }) {
  let currentNavigationFailed = false;

  const onStartNavigation = (_event, url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace && !(typeof url === 'string' && url.startsWith('chrome-error:'))) {
      currentNavigationFailed = false;
    }
  };

  const onFailLoad = (_event, errorCode, _desc, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3) return;
    currentNavigationFailed = true;
    if (validatedURL) markLoadFailed(validatedURL);
  };

  const onFinishLoad = () => {
    if (currentNavigationFailed) return;
    let url = null;
    try { url = webContents.getURL(); } catch { url = null; }
    const origin = getOrigin();
    if (url && origin && url.startsWith(origin + '/')) markLoadSucceeded(url);
  };

  webContents.on('did-start-navigation', onStartNavigation);
  webContents.on('did-fail-load', onFailLoad);
  webContents.on('did-finish-load', onFinishLoad);

  return () => {
    webContents.removeListener?.('did-start-navigation', onStartNavigation);
    webContents.removeListener?.('did-fail-load', onFailLoad);
    webContents.removeListener?.('did-finish-load', onFinishLoad);
  };
}

function navigateToUrl(target, href, { focusWindow, onSuccess, onFailure, logger = console } = {}) {
  if (typeof focusWindow === 'function') focusWindow(target);
  return Promise.resolve()
    .then(() => target.loadURL(href))
    .then(() => {
      if (typeof onSuccess === 'function') onSuccess(href);
    })
    .catch(error => {
      if (isNavigationAbortedError(error)) return;
      if (typeof onFailure === 'function') onFailure(href, error);
      logger.error('[bragi-desktop] deep-link navigation failed:', error);
    });
}

function createDeepLinkController({
  isReady,
  isStarting = () => false,
  isQuitting = () => false,
  getOrigin,
  getWindow,
  getCurrentUrl = () => null,
  ensureWindow,
  startServer,
  navigateWindow,
  focusWindow,
}) {
  let pending = null;
  let failedHref = null;

  const fallbackHome = origin => {
    const home = resolveDeepLinkUrl({ pathname: '/', key: null }, origin);
    if (!home) throw new Error('Invalid desktop server origin');
    return home;
  };

  function markLoadFailed(href) {
    if (typeof href === 'string' && href.length > 0) failedHref = href;
  }

  function markLoadSucceeded(href) {
    if (typeof href === 'string' && failedHref === href) failedHref = null;
  }

  function deliver(parsed) {
    if (isQuitting()) return { accepted: false, status: 'quitting' };
    if (!isReady()) {
      pending = parsed;
      return { accepted: true, status: 'buffered', pathname: parsed.pathname };
    }
    const origin = getOrigin();
    if (!origin) {
      pending = parsed;
      const target = getWindow() ?? ensureWindow();
      if (target) focusWindow(target);
      if (!isStarting()) startServer();
      return { accepted: true, status: 'buffered', pathname: parsed.pathname };
    }
    const href = resolveDeepLinkUrl(parsed, origin);
    if (!href) return { accepted: false, status: 'ignored' };
    const existing = getWindow();
    const target = existing ?? ensureWindow();
    if (!target) {
      pending = parsed;
      return { accepted: true, status: 'buffered', pathname: parsed.pathname };
    }
    pending = null;
    if (existing && getCurrentUrl(existing) === href && failedHref !== href) {
      focusWindow(existing);
      return { accepted: true, status: 'focused', url: href, pathname: parsed.pathname };
    }
    navigateWindow(target, href);
    return { accepted: true, status: 'navigated', url: href, pathname: parsed.pathname };
  }

  function handleUrl(raw) {
    const parsed = parseDeepLink(raw);
    if (!parsed) return { accepted: false, status: 'ignored' };
    return deliver(parsed);
  }

  function handleArgv(argv) {
    const parsed = extractDeepLinkFromArgv(argv);
    if (!parsed) return { accepted: false, status: 'ignored' };
    return deliver(parsed);
  }

  function handleSecondInstance(argv) {
    if (isQuitting()) return { accepted: false, status: 'quitting' };
    const parsed = extractDeepLinkFromArgv(argv);
    if (parsed) return deliver(parsed);
    const existing = getWindow();
    if (existing) {
      focusWindow(existing);
      return { accepted: false, status: 'focused' };
    }
    if (isReady()) {
      const created = ensureWindow();
      if (created) {
        const origin = getOrigin();
        if (origin) navigateWindow(created, consumeInitialUrl(origin));
        else {
          focusWindow(created);
          if (!isStarting()) startServer();
        }
        return { accepted: false, status: 'recreated' };
      }
    }
    return { accepted: false, status: 'ignored' };
  }

  function handleActivate() {
    if (!isReady() || isQuitting()) return { status: 'ignored' };
    const existing = getWindow();
    if (existing) {
      focusWindow(existing);
      return { status: 'focused' };
    }
    const created = ensureWindow();
    if (!created) return { status: 'ignored' };
    const origin = getOrigin();
    if (origin) {
      const href = consumeInitialUrl(origin);
      navigateWindow(created, href);
      return { status: 'navigated', url: href };
    }
    focusWindow(created);
    if (!isStarting()) startServer();
    return { status: 'starting' };
  }

  function consumeInitialUrl(origin) {
    const next = pending;
    pending = null;
    if (next) {
      const resolved = resolveDeepLinkUrl(next, origin);
      if (resolved) return resolved;
    }
    return fallbackHome(origin);
  }

  function getPending() {
    return pending ? { ...pending } : null;
  }

  return {
    handleUrl,
    handleArgv,
    handleSecondInstance,
    handleActivate,
    consumeInitialUrl,
    getPending,
    markLoadFailed,
    markLoadSucceeded,
  };
}

module.exports = {
  SCHEME,
  MAX_URL_LENGTH,
  MAX_KEY_LENGTH,
  RUN_KEY_RE,
  parseDeepLink,
  resolveDeepLinkUrl,
  extractDeepLinkFromArgv,
  registerProtocolClient,
  isNavigationAbortedError,
  loadInitialWindowUrl,
  navigateToUrl,
  attachWebContentsLoadTracking,
  createDeepLinkController,
};
