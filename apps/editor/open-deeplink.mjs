import { randomBytes } from 'node:crypto';

// HTTPS deep-link trampoline routes for Bragi desktop:
//   GET|HEAD /open          -> bragi://open       (web fallback: /)
//   GET|HEAD /open/         -> bragi://open       (web fallback: /)
//   GET|HEAD /open/r/<key>  -> bragi://r/<key>    (web fallback: /r/<key>/)
//   GET|HEAD /open/r/<key>/ -> bragi://r/<key>    (web fallback: /r/<key>/)
//
// Validation intentionally mirrors apps/desktop/deep-link.cjs (fail closed on raw
// req.url before decodeURIComponent/URL normalization: no query string, fragment,
// percent-encoding, dot-segments, backslashes, whitespace, control characters, or
// keys outside /^[A-Za-z0-9_-]{1,512}$/).

export const SCHEME = 'bragi';
export const MAX_URL_LENGTH = 1024;
export const MAX_KEY_LENGTH = 512;
export const RUN_KEY_RE = new RegExp(`^[A-Za-z0-9_-]{1,${MAX_KEY_LENGTH}}$`);

const UNSAFE_RAW_CHARS = /[\x00-\x1f\x7f\s\\%?#@]/;
const VALID_DEEP_LINK_RE = new RegExp(`^bragi://(?:open|r/[A-Za-z0-9_-]{1,${MAX_KEY_LENGTH}})$`);
const VALID_WEB_PATH_RE = new RegExp(`^/(?:r/[A-Za-z0-9_-]{1,${MAX_KEY_LENGTH}}/)?$`);
const VALID_NONCE_RE = /^[A-Za-z0-9+/=]{16,128}$/;

const MOBILE_UA_RE = /\b(?:iPhone|iPad|iPod|Android|Mobile|Windows Phone|IEMobile|Opera Mini|BlackBerry|webOS|Silk|Kindle|CriOS|FxiOS)\b/i;

const FAVICON_DATA_URI =
  'data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%22100 100 824 824%22%3E%3Cpath fill=%22%231C1916%22 d=%22M 396.64 100 L 627.36 100 C 705.24 100 783.11 100 822.77 120.21 A 185.4 185.4 0 0 1 903.79 201.23 C 924 240.89 924 318.76 924 396.64 L 924 627.36 C 924 705.24 924 783.11 903.79 822.77 A 185.4 185.4 0 0 1 822.77 903.79 C 783.11 924 705.24 924 627.36 924 L 396.64 924 C 318.76 924 240.89 924 201.23 903.79 A 185.4 185.4 0 0 1 120.21 822.77 C 100 783.11 100 705.24 100 627.36 L 100 396.64 C 100 318.76 100 240.89 120.21 201.23 A 185.4 185.4 0 0 1 201.23 120.21 C 240.89 100 318.76 100 396.64 100 Z%22/%3E%3Cpath fill=%22%23F6F3EC%22 fill-rule=%22evenodd%22 d=%22M 264 228 L 560 228 C 674 228 748 272 748 362 C 748 434 696 478 614 494 C 716 508 774 558 774 644 C 774 740 692 796 558 796 L 264 796 L 264 758 L 328 758 L 328 266 L 264 266 Z M 486 266 L 518 266 C 568 266 596 306 596 370 C 596 434 568 474 516 474 L 486 474 Z M 486 512 L 522 512 C 580 512 612 556 612 634 C 612 712 578 758 518 758 L 486 758 Z%22/%3E%3C/svg%3E';

const BASE_SECURITY_HEADERS = {
  'x-frame-options': 'DENY',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
};

export function isOpenDeepLinkPath(rawUrl) {
  if (typeof rawUrl !== 'string') return false;
  const head = rawUrl.split(/[?#]/, 1)[0];
  return head === '/open' || head.startsWith('/open/');
}

export function isMobileUserAgent(userAgent) {
  return typeof userAgent === 'string' && MOBILE_UA_RE.test(userAgent);
}

export function parseOpenDeepLinkRequest(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > MAX_URL_LENGTH) {
    return { ok: false, status: 400, error: 'Invalid deep link' };
  }
  if (rawUrl.includes('?') || rawUrl.includes('#')) {
    return { ok: false, status: 400, error: 'Query parameters are not allowed' };
  }
  if (UNSAFE_RAW_CHARS.test(rawUrl)) {
    return { ok: false, status: 400, error: 'Invalid deep link' };
  }
  if (rawUrl !== '/open' && !rawUrl.startsWith('/open/')) {
    return { ok: false, status: 400, error: 'Invalid deep link' };
  }
  if (rawUrl.includes('//')) {
    return { ok: false, status: 400, error: 'Invalid deep link' };
  }

  const trimmed = rawUrl.endsWith('/') ? rawUrl.slice(0, -1) : rawUrl;
  const segments = trimmed.slice(1).split('/');
  if (segments.some(seg => seg === '' || seg === '.' || seg === '..')) {
    return { ok: false, status: 400, error: 'Invalid deep link' };
  }

  if (segments.length === 1 && segments[0] === 'open') {
    return {
      ok: true,
      kind: 'home',
      key: null,
      deepLinkUrl: `${SCHEME}://open`,
      webPath: '/',
    };
  }

  if (segments[0] === 'open' && segments[1] === 'r') {
    if (segments.length === 2) {
      return { ok: false, status: 400, error: 'Missing run key' };
    }
    if (segments.length !== 3) {
      return { ok: false, status: 400, error: 'Invalid deep link path' };
    }
    const key = segments[2];
    if (!RUN_KEY_RE.test(key)) {
      return { ok: false, status: 400, error: 'Invalid run key' };
    }
    return {
      ok: true,
      kind: 'run',
      key,
      deepLinkUrl: `${SCHEME}://r/${key}`,
      webPath: `/r/${key}/`,
    };
  }

  return { ok: false, status: 404, error: 'Not found' };
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeJsonForScript(value) {
  return JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

export function trampolineHeaders({ nonce = null, varyUserAgent = true } = {}) {
  const csp = nonce
    ? `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; img-src data:; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'none'`
    : "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'none'";
  return {
    ...BASE_SECURITY_HEADERS,
    'content-security-policy': csp,
    ...(varyUserAgent ? { vary: 'User-Agent' } : {}),
  };
}

export function renderOpenTrampolineHtml({ deepLinkUrl, webPath, nonce }) {
  if (typeof deepLinkUrl !== 'string' || !VALID_DEEP_LINK_RE.test(deepLinkUrl)) {
    throw new Error('Invalid deep link URL');
  }
  if (typeof webPath !== 'string' || !VALID_WEB_PATH_RE.test(webPath)) {
    throw new Error('Invalid web fallback path');
  }
  if (typeof nonce !== 'string' || !VALID_NONCE_RE.test(nonce)) {
    throw new Error('Invalid CSP nonce');
  }

  const safeDeepLinkAttr = escapeHtml(deepLinkUrl);
  const safeWebPathAttr = escapeHtml(webPath);
  const safeNonceAttr = escapeHtml(nonce);
  const safeDeepLinkJson = safeJsonForScript(deepLinkUrl);
  const safeWebPathJson = safeJsonForScript(webPath);
  const safeMobileUaPatternJson = safeJsonForScript(MOBILE_UA_RE.source);

  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="referrer" content="no-referrer">
<title>Bragi を開いています</title>
<link rel="icon" type="image/svg+xml" href="${FAVICON_DATA_URI}">
<style nonce="${safeNonceAttr}">
:root {
  color-scheme: light;
  --paper: #F6F3EC;
  --surface: #FBF9F4;
  --sunken: #EEE9DE;
  --ink: #2B2723;
  --ink-strong: #1C1916;
  --ink-muted: #655F55;
  --ink-inverse: #F6F3EC;
  --border: #D9D3C7;
  --accent: #1C1916;
  --accent-hover: #3A352F;
  --focus-ring: 2px solid var(--ink-strong);
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    color-scheme: dark;
    --paper: #1B1815;
    --surface: #24201C;
    --sunken: #161311;
    --ink: #DBD5CA;
    --ink-strong: #ECE7DE;
    --ink-muted: #C0B9AC;
    --ink-inverse: #161311;
    --border: #37312A;
    --accent: #ECE7DE;
    --accent-hover: #D6CFC3;
  }
}
:root[data-theme="dark"] {
  color-scheme: dark;
  --paper: #1B1815;
  --surface: #24201C;
  --sunken: #161311;
  --ink: #DBD5CA;
  --ink-strong: #ECE7DE;
  --ink-muted: #C0B9AC;
  --ink-inverse: #161311;
  --border: #37312A;
  --accent: #ECE7DE;
  --accent-hover: #D6CFC3;
}
* { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  min-height: 100%;
  background: var(--paper);
  color: var(--ink);
  font-family: 'Hiragino Sans', 'Yu Gothic', system-ui, -apple-system, sans-serif;
  -webkit-font-smoothing: antialiased;
}
main {
  min-height: 100dvh;
  display: grid;
  place-items: center;
  padding: 24px;
}
.card {
  width: 100%;
  max-width: 440px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 4px;
  padding: 32px;
}
.brand {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 20px;
  color: var(--ink-strong);
  font-family: 'Shippori Mincho', 'Hiragino Mincho ProN', Georgia, serif;
  font-size: 15px;
  letter-spacing: 0.02em;
}
.brand svg {
  width: 20px;
  height: 20px;
  display: block;
}
h1 {
  margin: 0 0 10px;
  color: var(--ink-strong);
  font-family: 'Shippori Mincho', 'Hiragino Mincho ProN', 'Yu Mincho', Georgia, serif;
  font-size: 22px;
  font-weight: 600;
  line-height: 1.4;
}
p {
  margin: 0 0 24px;
  color: var(--ink-muted);
  font-size: 14px;
  line-height: 1.65;
}
.actions {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 40px;
  padding: 8px 16px;
  border-radius: 4px;
  font-size: 14px;
  font-weight: 500;
  line-height: 1.4;
  text-decoration: none;
  transition: background-color 150ms ease, border-color 150ms ease;
}
.btn:focus-visible {
  outline: var(--focus-ring);
  outline-offset: 2px;
}
.btn-primary {
  background: var(--accent);
  color: var(--ink-inverse);
  border: 1px solid var(--accent);
}
.btn-primary:hover {
  background: var(--accent-hover);
  border-color: var(--accent-hover);
}
.btn-secondary {
  background: transparent;
  color: var(--ink-strong);
  border: 1px solid var(--border);
}
.btn-secondary:hover {
  background: var(--sunken);
}
@media (max-width: 640px) {
  .card { padding: 24px; }
  .btn { min-height: 44px; }
}
@media (prefers-reduced-motion: reduce) {
  .btn { transition: none; }
}
</style>
</head>
<body>
<main>
  <section class="card" aria-labelledby="open-heading">
    <div class="brand" aria-hidden="true">
      <svg viewBox="100 100 824 824" focusable="false"><path fill="currentColor" d="M 396.64 100 L 627.36 100 C 705.24 100 783.11 100 822.77 120.21 A 185.4 185.4 0 0 1 903.79 201.23 C 924 240.89 924 318.76 924 396.64 L 924 627.36 C 924 705.24 924 783.11 903.79 822.77 A 185.4 185.4 0 0 1 822.77 903.79 C 783.11 924 705.24 924 627.36 924 L 396.64 924 C 318.76 924 240.89 924 201.23 903.79 A 185.4 185.4 0 0 1 120.21 822.77 C 100 783.11 100 705.24 100 627.36 L 100 396.64 C 100 318.76 100 240.89 120.21 201.23 A 185.4 185.4 0 0 1 201.23 120.21 C 240.89 100 318.76 100 396.64 100 Z"/><path fill="var(--ink-inverse)" fill-rule="evenodd" d="M 264 228 L 560 228 C 674 228 748 272 748 362 C 748 434 696 478 614 494 C 716 508 774 558 774 644 C 774 740 692 796 558 796 L 264 796 L 264 758 L 328 758 L 328 266 L 264 266 Z M 486 266 L 518 266 C 568 266 596 306 596 370 C 596 434 568 474 516 474 L 486 474 Z M 486 512 L 522 512 C 580 512 612 556 612 634 C 612 712 578 758 518 758 L 486 758 Z"/></svg>
      <span>Bragi</span>
    </div>
    <h1 id="open-heading">Bragi アプリを開いています…</h1>
    <p>アプリが開かないときや、入っていないときは、ブラウザでも開けます。</p>
    <div class="actions">
      <a class="btn btn-primary" href="${safeDeepLinkAttr}">Bragi アプリでもう一度開く</a>
      <a class="btn btn-secondary" href="${safeWebPathAttr}">ブラウザで開く</a>
    </div>
  </section>
</main>
<script nonce="${safeNonceAttr}">
(function () {
  try {
    var theme = localStorage.getItem('bragi.theme');
    if (theme === 'dark' || theme === 'light') document.documentElement.dataset.theme = theme;
  } catch (e) {}
  if (window.__bragiOpenAttempted) return;
  window.__bragiOpenAttempted = true;
  var deepLinkUrl = ${safeDeepLinkJson};
  var webPath = ${safeWebPathJson};
  var mobileUaRe = new RegExp(${safeMobileUaPatternJson}, 'i');
  var ua = navigator.userAgent || '';
  var isIPadOS = (/Macintosh/i.test(ua) || navigator.platform === 'MacIntel') && (navigator.maxTouchPoints || 0) > 1;
  var isMobile = isIPadOS || mobileUaRe.test(ua);
  if (isMobile) {
    window.location.replace(webPath);
    return;
  }
  window.location.assign(deepLinkUrl);
})();
</script>
</body>
</html>
`;
}

function sendJsonError(req, res, status, error, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify({ error }));
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    ...trampolineHeaders({ nonce: null, varyUserAgent: false }),
    ...extraHeaders,
  });
  return req.method === 'HEAD' ? res.end() : res.end(body);
}

export function handleOpenDeepLink(req, res, { dashboard = true } = {}) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return sendJsonError(req, res, 405, 'Method not allowed', { allow: 'GET, HEAD' });
  }

  const parsed = parseOpenDeepLinkRequest(req.url);
  if (!parsed.ok) {
    return sendJsonError(req, res, parsed.status, parsed.error);
  }

  const webPath = dashboard ? parsed.webPath : '/';

  if (isMobileUserAgent(req.headers['user-agent'])) {
    res.writeHead(302, {
      location: webPath,
      'content-length': 0,
      ...trampolineHeaders({ nonce: null, varyUserAgent: true }),
    });
    return res.end();
  }

  const nonce = randomBytes(16).toString('base64');
  const html = renderOpenTrampolineHtml({
    deepLinkUrl: parsed.deepLinkUrl,
    webPath,
    nonce,
  });
  const body = Buffer.from(html, 'utf8');
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'content-length': body.length,
    ...trampolineHeaders({ nonce, varyUserAgent: true }),
  });
  return req.method === 'HEAD' ? res.end() : res.end(body);
}
