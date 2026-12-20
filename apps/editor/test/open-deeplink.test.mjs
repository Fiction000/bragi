import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { encodeRunKey } from '@wle/core';
import { createAccessVerifier } from '../access.mjs';
import { createEditorServer } from '../server.mjs';
import {
  MAX_KEY_LENGTH,
  MAX_URL_LENGTH,
  RUN_KEY_RE,
  isMobileUserAgent,
  isOpenDeepLinkPath,
  parseOpenDeepLinkRequest,
  renderOpenTrampolineHtml,
} from '../open-deeplink.mjs';

const desktopDeepLink = createRequire(import.meta.url)('../../desktop/deep-link.cjs');

const fixture = fileURLToPath(new URL('./fixtures/run', import.meta.url));
const DESKTOP_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const ANDROID_UA = 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
const ANDROID_TABLET_UA = 'Mozilla/5.0 (Linux; Android 14; Pixel Tablet) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const IPAD_LEGACY_UA = 'Mozilla/5.0 (iPad; CPU OS 12_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/12.1 Mobile/15E148 Safari/604.1';

const NONCE_CSP_RE =
  /^default-src 'none'; script-src 'nonce-([A-Za-z0-9+/=]{16,128})'; style-src 'nonce-\1'; img-src data:; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'none'$/;
const STATIC_CSP =
  "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'none'";

function rawRequest(port, reqPath, { method = 'GET', headers = {}, body = undefined } = {}) {
  return new Promise((resolve, reject) => {
    const reqHeaders = { host: `127.0.0.1:${port}`, ...headers };
    if (body !== undefined && !Object.keys(reqHeaders).some(k => k.toLowerCase() === 'content-length')) {
      reqHeaders['content-length'] = Buffer.byteLength(body);
    }
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method,
        headers: reqHeaders,
      },
      res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

async function setupDashboardServer(extra = {}) {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'bragi-open-dash-'));
  const draftsRoot = path.join(tmp, 'drafts');
  const runDir = path.join(draftsRoot, 'my-article', 'editor-run-v1');
  await cp(fixture, runDir, { recursive: true });
  const key = encodeRunKey('my-article/editor-run-v1');
  const server = await createEditorServer({ draftsRoot, port: 0, github: null, taskNotesDir: null, ...extra });
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  return {
    tmp,
    draftsRoot,
    key,
    server,
    port,
    origin,
    request: (reqPath, opts) => rawRequest(port, reqPath, opts),
    close: async () => {
      await new Promise(resolve => server.close(resolve));
      await rm(tmp, { recursive: true, force: true });
    },
  };
}

async function setupSingleRunServer(extra = {}) {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'bragi-open-run-'));
  const run = path.join(tmp, 'run');
  await cp(fixture, run, { recursive: true });
  const server = await createEditorServer({ run, port: 0, ...extra });
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  return {
    tmp,
    run,
    server,
    port,
    origin,
    request: (reqPath, opts) => rawRequest(port, reqPath, opts),
    close: async () => {
      await new Promise(resolve => server.close(resolve));
      await rm(tmp, { recursive: true, force: true });
    },
  };
}

function extractInlineScript(html) {
  const match = html.match(/<script nonce="([^"]+)">([\s\S]*?)<\/script>/);
  assert.ok(match, 'expected inline script with nonce');
  return { nonce: match[1], code: match[2] };
}

function extractInlineStyleNonce(html) {
  const match = html.match(/<style nonce="([^"]+)">/);
  assert.ok(match, 'expected inline style with nonce');
  return match[1];
}

function runTrampolineScript(code, { userAgent, platform, maxTouchPoints }) {
  const assigned = [];
  const replaced = [];
  const docEl = { dataset: {} };
  const sandbox = {
    window: {
      location: {
        assign: u => assigned.push(u),
        replace: u => replaced.push(u),
      },
    },
    navigator: { userAgent, platform, maxTouchPoints },
    document: { documentElement: docEl },
    localStorage: { getItem: () => null },
  };
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(code, ctx);
  // Running a second time must be a no-op (single-fire guard)
  vm.runInContext(code, ctx);
  return { assigned, replaced };
}

function assertStrictSecurityHeaders(headers, { expectNonce = null, expectNoncePattern = false, expectVaryUA = true } = {}) {
  assert.equal(headers['x-frame-options'], 'DENY');
  assert.equal(headers['x-content-type-options'], 'nosniff');
  assert.equal(headers['referrer-policy'], 'no-referrer');
  assert.equal(headers['cache-control'], 'no-store');
  if (expectVaryUA) {
    assert.equal(headers.vary, 'User-Agent');
  }
  const csp = headers['content-security-policy'] ?? '';
  assert.ok(!csp.includes("'unsafe-inline'"), `CSP must never allow unsafe-inline: ${csp}`);
  assert.ok(!csp.includes("'unsafe-eval'"), `CSP must never allow unsafe-eval: ${csp}`);
  if (expectNonce) {
    assert.equal(
      csp,
      `default-src 'none'; script-src 'nonce-${expectNonce}'; style-src 'nonce-${expectNonce}'; img-src data:; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'none'`,
    );
  } else if (expectNoncePattern) {
    assert.match(csp, NONCE_CSP_RE);
  } else {
    assert.equal(csp, STATIC_CSP);
  }
}

test('contract parity: allowlist regex, limits, accepted routes, and rejected inputs match apps/desktop/deep-link.cjs', () => {
  assert.equal(MAX_KEY_LENGTH, desktopDeepLink.MAX_KEY_LENGTH);
  assert.equal(MAX_URL_LENGTH, desktopDeepLink.MAX_URL_LENGTH);
  assert.equal(RUN_KEY_RE.source, desktopDeepLink.RUN_KEY_RE.source);
  assert.equal(RUN_KEY_RE.flags, desktopDeepLink.RUN_KEY_RE.flags);

  const realKey = Buffer.from('my-article-20261220/editor-run-v1', 'utf8').toString('base64url');
  const maxKey = 'A'.repeat(MAX_KEY_LENGTH);
  for (const rawUrl of ['/open', '/open/', `/open/r/${realKey}`, `/open/r/${realKey}/`, `/open/r/${maxKey}`]) {
    const parsed = parseOpenDeepLinkRequest(rawUrl);
    assert.equal(parsed.ok, true, rawUrl);
    const desktopParsed = desktopDeepLink.parseDeepLink(parsed.deepLinkUrl);
    assert.ok(desktopParsed, `desktop parser must accept ${parsed.deepLinkUrl}`);
    assert.equal(desktopParsed.pathname, parsed.webPath);
    assert.equal(desktopParsed.key, parsed.key);
  }

  // Rejection parity: malformed paths, traversal, encoding, query/fragment, control chars, and bad keys
  // must be rejected by both the HTTPS trampoline parser and the desktop custom-scheme parser.
  const overKey = 'a'.repeat(MAX_KEY_LENGTH + 1);
  const sharedRejectedPaths = [
    '/open?a=1',
    '/open?',
    '/open#frag',
    '/open/r',
    '/open/r/',
    '/open/r/.',
    '/open/r/..',
    '/open/r/../api/mode',
    '/open/r/foo/../bar',
    '/open/r/%2e',
    '/open/r/%2e%2e',
    '/open/r/%252e%252e',
    '/open/r/abc%2fdef',
    '/open/r/abc%00',
    '/open/r/abc\\def',
    '/open/r/abc\0def',
    '/open/r/abc\r\n',
    '/open/r/a b',
    '/open/r/a.b',
    '/open/r/a<script>',
    '/open/r/記事',
    '/open/r/abc?a=1',
    '/open/r/abc#section',
    '/open/r/abc/extra',
    `/open/r/${overKey}`,
    '/open/foo',
    '/open/R/abc',
  ];

  for (const reqPath of sharedRejectedPaths) {
    const httpParsed = parseOpenDeepLinkRequest(reqPath);
    const desktopParsed = desktopDeepLink.parseDeepLink(`bragi://${reqPath.slice(1)}`);
    assert.equal(httpParsed.ok, false, `HTTPS parser must reject ${JSON.stringify(reqPath)}`);
    assert.equal(desktopParsed, null, `desktop parser must reject bragi://${reqPath.slice(1)}`);
  }
});

test('parseOpenDeepLinkRequest unit validation: accepts canonical paths and rejects unsafe chars, traversal, encoding, query/hash, and bad keys', () => {
  assert.deepEqual(parseOpenDeepLinkRequest('/open'), {
    ok: true,
    kind: 'home',
    key: null,
    deepLinkUrl: 'bragi://open',
    webPath: '/',
  });
  assert.deepEqual(parseOpenDeepLinkRequest('/open/'), {
    ok: true,
    kind: 'home',
    key: null,
    deepLinkUrl: 'bragi://open',
    webPath: '/',
  });
  assert.deepEqual(parseOpenDeepLinkRequest('/open/r/AbC_09-z'), {
    ok: true,
    kind: 'run',
    key: 'AbC_09-z',
    deepLinkUrl: 'bragi://r/AbC_09-z',
    webPath: '/r/AbC_09-z/',
  });
  assert.deepEqual(parseOpenDeepLinkRequest('/open/r/AbC_09-z/'), {
    ok: true,
    kind: 'run',
    key: 'AbC_09-z',
    deepLinkUrl: 'bragi://r/AbC_09-z',
    webPath: '/r/AbC_09-z/',
  });

  const overKey = 'a'.repeat(513);
  const bad400 = [
    null,
    undefined,
    '',
    '/open?',
    '/open?redirect=https://evil.com',
    '/open/?__test=1',
    '/open#frag',
    '/open/r/abc?redirect=https://evil.com',
    '/open/r/abc?',
    '/open/r/abc#section',
    '/open/r/abc#',
    '/open/r',
    '/open/r/',
    '/open/r/.',
    '/open/r/..',
    '/open/r/../api/mode',
    '/open/r/foo/../bar',
    '/open/r/./abc',
    '/open/..',
    '/open/.',
    '/open//',
    '/open//r/abc',
    '/open/r//abc',
    '/open/r/abc//',
    '/open/r/%2e%2e',
    '/open/r/%252e%252e',
    '/open/r/abc%2fdef',
    '/open/r/abc%5cdef',
    '/open/r/abc%00',
    '/open/r/%61%62%63',
    '/open/r/abc\\def',
    '/open/r/abc\0def',
    '/open/r/abc\r\n',
    '/open/r/abc\n',
    '/open/r/abc\t',
    '/open/r/abc\x1f',
    '/open/r/abc\x7f',
    '/open/r/a b',
    '/open/r/abc ',
    '/open/r/記事',
    '/open/r/abc\u202edef',
    '/open/r/a.b',
    '/open/r/a+b',
    '/open/r/a=b',
    '/open/r/a:b',
    '/open/r/a;b',
    '/open/r/a<script>',
    '/open/r/abc"onclick=alert(1)',
    '/open/r/abc/extra',
    '/open/r/abc/api/drafts',
    `/open/r/${overKey}`,
    `/open/r/${'a'.repeat(1025)}`,
  ];

  for (const input of bad400) {
    const res = parseOpenDeepLinkRequest(input);
    assert.equal(res.ok, false, `expected failure for ${JSON.stringify(input)}`);
    assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(input)}, got ${res.status}`);
  }

  for (const unknown of ['/open/foo', '/open/settings', '/open/R/abc']) {
    const res = parseOpenDeepLinkRequest(unknown);
    assert.equal(res.ok, false, `expected failure for ${unknown}`);
    assert.equal(res.status, 404, `expected 404 for ${unknown}, got ${res.status}`);
  }
});

test('isOpenDeepLinkPath only claims /open and /open/... (not /opening or /r/...)', () => {
  assert.equal(isOpenDeepLinkPath('/open'), true);
  assert.equal(isOpenDeepLinkPath('/open/'), true);
  assert.equal(isOpenDeepLinkPath('/open?foo=bar'), true);
  assert.equal(isOpenDeepLinkPath('/open#frag'), true);
  assert.equal(isOpenDeepLinkPath('/open/r/abc'), true);
  assert.equal(isOpenDeepLinkPath('/open/r/..'), true);
  assert.equal(isOpenDeepLinkPath('/opening'), false);
  assert.equal(isOpenDeepLinkPath('/open-docs'), false);
  assert.equal(isOpenDeepLinkPath('/r/abc/'), false);
  assert.equal(isOpenDeepLinkPath('/'), false);
});

test('isMobileUserAgent distinguishes mobile devices from desktop browsers', () => {
  assert.equal(isMobileUserAgent(IPHONE_UA), true);
  assert.equal(isMobileUserAgent(ANDROID_UA), true);
  assert.equal(isMobileUserAgent(ANDROID_TABLET_UA), true);
  assert.equal(isMobileUserAgent(IPAD_LEGACY_UA), true);
  assert.equal(isMobileUserAgent(DESKTOP_UA), false);
  assert.equal(isMobileUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36'), false);
  assert.equal(isMobileUserAgent(''), false);
  assert.equal(isMobileUserAgent(undefined), false);
});

test('renderOpenTrampolineHtml fails closed on untrusted URLs or nonces', () => {
  const sampleNonce = Buffer.from('0123456789abcdef').toString('base64');
  assert.throws(() => renderOpenTrampolineHtml({ deepLinkUrl: 'javascript:alert(1)', webPath: '/', nonce: sampleNonce }));
  assert.throws(() => renderOpenTrampolineHtml({ deepLinkUrl: 'bragi://open?x=1', webPath: '/', nonce: sampleNonce }));
  assert.throws(() => renderOpenTrampolineHtml({ deepLinkUrl: 'bragi://open', webPath: '//evil.com/', nonce: sampleNonce }));
  assert.throws(() => renderOpenTrampolineHtml({ deepLinkUrl: 'bragi://open', webPath: '/r/abc/?x=1', nonce: sampleNonce }));
  assert.throws(() => renderOpenTrampolineHtml({ deepLinkUrl: 'bragi://open', webPath: '/', nonce: 'bad"nonce' }));
});

test('HTTP GET and HEAD /open, /open/, /open/r/<key>, /open/r/<key>/ in dashboard mode return trampoline HTML with exact CSP and headers', async () => {
  const t = await setupDashboardServer();
  try {
    const key = t.key;
    const seenNonces = new Set();

    const cases = [
      { reqPath: '/open', deepLink: 'bragi://open', webPath: '/' },
      { reqPath: '/open/', deepLink: 'bragi://open', webPath: '/' },
      { reqPath: `/open/r/${key}`, deepLink: `bragi://r/${key}`, webPath: `/r/${key}/` },
      { reqPath: `/open/r/${key}/`, deepLink: `bragi://r/${key}`, webPath: `/r/${key}/` },
    ];

    for (const c of cases) {
      const res = await t.request(c.reqPath, { headers: { 'user-agent': DESKTOP_UA } });
      assert.equal(res.status, 200, c.reqPath);
      assert.equal(res.headers['content-type'], 'text/html; charset=utf-8');
      assert.equal(Number(res.headers['content-length']), Buffer.byteLength(res.body, 'utf8'));

      const { nonce: scriptNonce } = extractInlineScript(res.body);
      const styleNonce = extractInlineStyleNonce(res.body);
      assert.equal(scriptNonce, styleNonce);
      assert.ok(!seenNonces.has(scriptNonce), 'CSP nonce must be unique per request');
      seenNonces.add(scriptNonce);

      assertStrictSecurityHeaders(res.headers, { expectNonce: scriptNonce, expectVaryUA: true });

      assert.ok(res.body.includes('Bragi アプリを開いています…'), 'heading present');
      assert.ok(res.body.includes('アプリが開かないときや、入っていないときは、ブラウザでも開けます。'), 'helper copy present');
      assert.ok(res.body.includes(`href="${c.deepLink}"`), `primary button href=${c.deepLink}`);
      assert.ok(res.body.includes('Bragi アプリでもう一度開く'), 'primary button copy present');
      assert.ok(res.body.includes(`href="${c.webPath}"`), `secondary button href=${c.webPath}`);
      assert.ok(res.body.includes('ブラウザで開く'), 'secondary button copy present');

      // HEAD returns identical exact CSP format and empty body
      const head = await t.request(c.reqPath, { method: 'HEAD', headers: { 'user-agent': DESKTOP_UA } });
      assert.equal(head.status, 200, `HEAD ${c.reqPath}`);
      assert.equal(head.body, '');
      assert.equal(head.headers['content-type'], 'text/html; charset=utf-8');
      assert.ok(Number(head.headers['content-length']) > 0);
      assertStrictSecurityHeaders(head.headers, { expectNoncePattern: true, expectVaryUA: true });
    }
  } finally {
    await t.close();
  }
});

test('trampoline inline script fires bragi:// once on desktop, redirects without bragi:// on iPadOS and mobile UAs', async () => {
  const t = await setupDashboardServer();
  try {
    const key = 'draft_Key-123';
    const res = await t.request(`/open/r/${key}`, { headers: { 'user-agent': DESKTOP_UA } });
    assert.equal(res.status, 200);
    const { code } = extractInlineScript(res.body);

    const desktopResult = runTrampolineScript(code, { userAgent: DESKTOP_UA, platform: 'MacIntel', maxTouchPoints: 0 });
    assert.deepEqual(desktopResult.assigned, [`bragi://r/${key}`]);
    assert.deepEqual(desktopResult.replaced, []);

    const iPadOSResult = runTrampolineScript(code, { userAgent: DESKTOP_UA, platform: 'MacIntel', maxTouchPoints: 5 });
    assert.deepEqual(iPadOSResult.assigned, []);
    assert.deepEqual(iPadOSResult.replaced, [`/r/${key}/`]);

    // Belt-and-suspenders client regex (generated from MOBILE_UA_RE.source) also redirects mobile UAs cleanly
    const mobileClientResult = runTrampolineScript(code, { userAgent: ANDROID_UA, platform: 'Linux armv8l', maxTouchPoints: 5 });
    assert.deepEqual(mobileClientResult.assigned, []);
    assert.deepEqual(mobileClientResult.replaced, [`/r/${key}/`]);
  } finally {
    await t.close();
  }
});

test('single-run (--run) mode falls back webPath to / while keeping bragi://r/<key> deep link', async () => {
  const t = await setupSingleRunServer();
  try {
    const key = 'single_run_key_42';
    const desktop = await t.request(`/open/r/${key}`, { headers: { 'user-agent': DESKTOP_UA } });
    assert.equal(desktop.status, 200);
    assert.ok(desktop.body.includes(`href="bragi://r/${key}"`), 'deep link preserves bragi://r/<key>');
    assert.ok(desktop.body.includes('href="/"'), 'web fallback points to / in --run mode');
    assert.ok(!desktop.body.includes(`/r/${key}/`), 'must not point to unreachable /r/<key>/ in --run mode');

    const { code } = extractInlineScript(desktop.body);
    const iPadOSResult = runTrampolineScript(code, { userAgent: DESKTOP_UA, platform: 'MacIntel', maxTouchPoints: 5 });
    assert.deepEqual(iPadOSResult.assigned, []);
    assert.deepEqual(iPadOSResult.replaced, ['/']);

    const mobile = await t.request(`/open/r/${key}`, { headers: { 'user-agent': IPHONE_UA } });
    assert.equal(mobile.status, 302);
    assert.equal(mobile.headers.location, '/');
    assertStrictSecurityHeaders(mobile.headers, { expectVaryUA: true });
  } finally {
    await t.close();
  }
});

test('mobile UAs (iPhone, Android, tablet, legacy iPad) redirect to Web route without firing bragi:// and include Vary: User-Agent', async () => {
  const t = await setupDashboardServer();
  try {
    const key = 'mobile_key_01';
    for (const ua of [IPHONE_UA, ANDROID_UA, ANDROID_TABLET_UA, IPAD_LEGACY_UA]) {
      const home = await t.request('/open', { headers: { 'user-agent': ua } });
      assert.equal(home.status, 302, ua);
      assert.equal(home.headers.location, '/');
      assert.ok(!home.body.includes('bragi://'), 'mobile redirect must not contain bragi://');
      assertStrictSecurityHeaders(home.headers, { expectVaryUA: true });

      const run = await t.request(`/open/r/${key}`, { headers: { 'user-agent': ua } });
      assert.equal(run.status, 302, ua);
      assert.equal(run.headers.location, `/r/${key}/`);
      assert.ok(!run.body.includes('bragi://'), 'mobile redirect must not contain bragi://');
      assertStrictSecurityHeaders(run.headers, { expectVaryUA: true });

      const head = await t.request(`/open/r/${key}/`, { method: 'HEAD', headers: { 'user-agent': ua } });
      assert.equal(head.status, 302, `HEAD ${ua}`);
      assert.equal(head.headers.location, `/r/${key}/`);
      assert.equal(head.body, '');
      assertStrictSecurityHeaders(head.headers, { expectVaryUA: true });

      // Invalid key or query abuse with mobile UA MUST still be 400 (never 302)
      const badKey = await t.request('/open/r/..', { headers: { 'user-agent': ua } });
      assert.equal(badKey.status, 400, `mobile bad key ${ua}`);
      assert.equal(badKey.headers.location, undefined);

      const badQuery = await t.request('/open?redirect=https://evil.com', { headers: { 'user-agent': ua } });
      assert.equal(badQuery.status, 400, `mobile bad query ${ua}`);
      assert.equal(badQuery.headers.location, undefined);
    }
  } finally {
    await t.close();
  }
});

test('HTTP security boundary: traversal, percent-encoding, bad keys, extra segments, and query abuse are rejected and never return trampoline HTML', async () => {
  const t = await setupDashboardServer();
  try {
    const overKey = 'a'.repeat(513);
    const bad400 = [
      '/open?redirect=https://evil.com',
      '/open?__test=1',
      '/open?',
      '/open/?foo=bar',
      '/open/r/abc?redirect=https://evil.com',
      '/open/r/abc?__test=1',
      '/open/r/abc?',
      '/open/r',
      '/open/r/',
      '/open/r/.',
      '/open/r/..',
      '/open/r/../api/mode',
      '/open/r/foo/../bar',
      '/open/..',
      '/open//',
      '/open//r/abc',
      '/open/r//abc',
      '/open/r/abc//',
      '/open/r/%2e%2e',
      '/open/r/%252e%252e',
      '/open/r/abc%2fdef',
      '/open/r/abc%5cdef',
      '/open/r/abc%00',
      '/open/r/%61%62%63',
      '/open/r/a.b',
      '/open/r/a+b',
      '/open/r/a=b',
      '/open/r/%3Cscript%3Ealert(1)%3C/script%3E',
      '/open/r/abc/extra',
      '/open/r/abc/api/drafts',
      `/open/r/${overKey}`,
    ];

    for (const reqPath of bad400) {
      const res = await t.request(reqPath, { headers: { 'user-agent': DESKTOP_UA } });
      assert.equal(res.status, 400, `expected 400 for ${reqPath}, got ${res.status}`);
      assert.ok(!res.body.includes('bragi://'), `must not leak trampoline HTML for ${reqPath}`);
      assertStrictSecurityHeaders(res.headers, { expectVaryUA: false });
    }

    for (const reqPath of ['/open/foo', '/open/settings', '/open/R/abc']) {
      const res = await t.request(reqPath, { headers: { 'user-agent': DESKTOP_UA } });
      assert.equal(res.status, 404, `expected 404 for ${reqPath}, got ${res.status}`);
      assert.ok(!res.body.includes('bragi://'), `must not return trampoline HTML for ${reqPath}`);
      assertStrictSecurityHeaders(res.headers, { expectVaryUA: false });
    }
  } finally {
    await t.close();
  }
});

test('non-GET/HEAD methods on /open and /open/r/<key> are rejected, and HEAD remains restricted to /open routes', async () => {
  const t = await setupDashboardServer();
  try {
    // HEAD read-only exception must NOT widen non-/open routes
    const headApiMode = await t.request('/api/mode', { method: 'HEAD' });
    assert.equal(headApiMode.status, 403, 'HEAD /api/mode without Origin must remain 403');
    const headRoot = await t.request('/', { method: 'HEAD' });
    assert.equal(headRoot.status, 403, 'HEAD / without Origin must remain 403');

    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
      // Without Origin -> 403 Bad Origin
      const noOrigin = await t.request('/open', { method });
      assert.equal(noOrigin.status, 403, `${method} /open without Origin`);

      // With matching Origin + application/json -> 405 Method Not Allowed
      const sameOrigin = await t.request('/open', {
        method,
        headers: { origin: t.origin, 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(sameOrigin.status, 405, `${method} /open with valid Origin`);
      assert.equal(sameOrigin.headers.allow, 'GET, HEAD');

      const sameOriginRun = await t.request('/open/r/valid_key', {
        method,
        headers: { origin: t.origin, 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(sameOriginRun.status, 405, `${method} /open/r/valid_key with valid Origin`);
      assert.equal(sameOriginRun.headers.allow, 'GET, HEAD');
    }
  } finally {
    await t.close();
  }
});

test('auth boundary: /open enforces Host, desktopToken cookie, and Cloudflare Access identically to existing routes', async () => {
  // 1. desktopToken enforcement
  const desk = await setupDashboardServer({ desktopToken: 'desktop-a' });
  try {
    assert.equal((await desk.request('/open')).status, 403);
    assert.equal((await desk.request('/open/r/abc')).status, 403);
    assert.equal((await desk.request('/open', { headers: { cookie: 'bragi_desktop=wrong' } })).status, 403);
    assert.equal((await desk.request('/open', { headers: { host: 'evil.example', cookie: 'bragi_desktop=desktop-a' } })).status, 403);
    assert.equal((await desk.request('/open', { headers: { cookie: 'bragi_desktop=desktop-a', 'user-agent': DESKTOP_UA } })).status, 200);
    assert.equal((await desk.request('/open/r/abc', { headers: { cookie: 'bragi_desktop=desktop-a', 'user-agent': DESKTOP_UA } })).status, 200);
  } finally {
    await desk.close();
  }

  // 2. Cloudflare Access enforcement on publicHost
  const TEAM = 'team.cloudflareaccess.com';
  const AUD = 'aud-open-123';
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256' };
  const b64 = v => Buffer.from(JSON.stringify(v)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const makeJwt = (claims = {}) => {
    const h = b64({ alg: 'RS256', kid: 'k1' });
    const p = b64({ iss: `https://${TEAM}`, aud: [AUD], sub: 'user-1', email: 'owner@example.com', iat: now, exp: now + 600, ...claims });
    return `${h}.${p}.${sign('RSA-SHA256', Buffer.from(`${h}.${p}`), privateKey).toString('base64url')}`;
  };
  const verifyAccess = createAccessVerifier({
    teamDomain: TEAM,
    audience: AUD,
    emails: ['owner@example.com'],
    fetchKeys: async () => ({ keys: [jwk] }),
  });

  const pub = await setupDashboardServer({ publicHost: 'cms.example.dev', verifyAccess });
  try {
    assert.equal((await pub.request('/open', { headers: { host: 'cms.example.dev' } })).status, 403);
    assert.equal((await pub.request('/open/r/abc', { headers: { host: 'cms.example.dev' } })).status, 403);
    assert.equal((await pub.request('/open', { method: 'HEAD', headers: { host: 'cms.example.dev' } })).status, 403);
    assert.equal(
      (await pub.request('/open', { headers: { host: 'cms.example.dev', 'cf-access-jwt-assertion': makeJwt({ email: 'other@example.com' }) } })).status,
      403,
    );

    const okDesktop = await pub.request('/open/r/abc', {
      headers: { host: 'cms.example.dev', 'cf-access-jwt-assertion': makeJwt(), 'user-agent': DESKTOP_UA },
    });
    assert.equal(okDesktop.status, 200);
    assert.ok(okDesktop.body.includes('href="bragi://r/abc"'));

    const okMobile = await pub.request('/open/r/abc', {
      headers: { host: 'cms.example.dev', 'cf-access-jwt-assertion': makeJwt(), 'user-agent': IPHONE_UA },
    });
    assert.equal(okMobile.status, 302);
    assert.equal(okMobile.headers.location, '/r/abc/');

    // Existing routes remain protected and functional
    assert.equal((await pub.request('/api/mode', { headers: { host: 'cms.example.dev' } })).status, 403);
    assert.equal((await pub.request('/api/mode', { headers: { host: 'cms.example.dev', 'cf-access-jwt-assertion': makeJwt() } })).status, 200);
  } finally {
    await pub.close();
  }
});

test('regression: /open/r/<key> coexists with dashboard /r/<key>/ and /r/<key>/api/targets routes', async () => {
  const t = await setupDashboardServer();
  try {
    const openRes = await t.request(`/open/r/${t.key}`, { headers: { 'user-agent': DESKTOP_UA } });
    assert.equal(openRes.status, 200);
    assert.ok(openRes.body.includes(`href="bragi://r/${t.key}"`));
    assert.ok(openRes.body.includes(`href="/r/${t.key}/"`));

    const targetsRes = await t.request(`/r/${t.key}/api/targets`);
    assert.equal(targetsRes.status, 200);
    const targets = JSON.parse(targetsRes.body);
    assert.ok(Array.isArray(targets) && targets.length > 0);
  } finally {
    await t.close();
  }
});
