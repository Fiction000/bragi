import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { buildConfig } from '../build-config.mjs';

const {
  SCHEME,
  parseDeepLink,
  resolveDeepLinkUrl,
  extractDeepLinkFromArgv,
  registerProtocolClient,
  isNavigationAbortedError,
  loadInitialWindowUrl,
  navigateToUrl,
  attachWebContentsLoadTracking,
  createDeepLinkController,
} = createRequire(import.meta.url)('../deep-link.cjs');

const root = new URL('../', import.meta.url);
const DEVELOPER_ID = '  1) AAAA "Developer ID Application: Example Author (TEAM000000)"\n     1 valid identities found\n';

test('parseDeepLink accepts all canonical bragi:// routes and normalizes pathnames', () => {
  const realKey = Buffer.from('my-article-20261220/editor-run-v1', 'utf8').toString('base64url');
  const maxKey = 'A'.repeat(512);

  const cases = [
    ['bragi://', { pathname: '/', key: null }],
    ['BRAGI://', { pathname: '/', key: null }],
    ['bragi://open', { pathname: '/', key: null }],
    ['bragi://open/', { pathname: '/', key: null }],
    ['Bragi://open/', { pathname: '/', key: null }],
    [`bragi://open/r/${realKey}`, { pathname: `/r/${realKey}/`, key: realKey }],
    [`bragi://open/r/${realKey}/`, { pathname: `/r/${realKey}/`, key: realKey }],
    [`BRAGI://open/r/${realKey}`, { pathname: `/r/${realKey}/`, key: realKey }],
    [`bragi://r/${realKey}`, { pathname: `/r/${realKey}/`, key: realKey }],
    [`bragi://r/${realKey}/`, { pathname: `/r/${realKey}/`, key: realKey }],
    ['bRaGi://r/AbC_09-z', { pathname: '/r/AbC_09-z/', key: 'AbC_09-z' }],
    ['bragi://r/a', { pathname: '/r/a/', key: 'a' }],
    [`bragi://r/${maxKey}`, { pathname: `/r/${maxKey}/`, key: maxKey }],
  ];

  for (const [input, expected] of cases) {
    assert.deepEqual(parseDeepLink(input), expected, input);
  }
});

test('parseDeepLink fails closed on invalid schemes, traversal, encoding, query/fragment, control chars, and bad keys', () => {
  const overKey = 'a'.repeat(513);
  const overUrl = `bragi://r/${'a'.repeat(1025)}`;

  const invalid = [
    // Non-strings and empty
    null,
    undefined,
    123,
    {},
    [],
    '',
    // Wrong scheme or missing authority separator
    'http://127.0.0.1:43170/r/abc',
    'https://example.com/r/abc',
    'javascript:alert(1)',
    'file:///etc/passwd',
    'data:text/html,<script>alert(1)</script>',
    'bragi-desktop://restart',
    'bragi:open/r/abc',
    'bragi:/open/r/abc',
    'bragi:xxopen/r/abc',
    'bragi:xxr/abc',
    // Protocol-relative, empty host, or double slashes
    '//evil.com/r/abc',
    'bragi:///',
    'bragi:////evil.com',
    'bragi:///r/abc',
    'bragi://open//',
    'bragi://open//r/abc',
    'bragi://open/r//abc',
    'bragi://open/r/abc//',
    'bragi://r//abc',
    'bragi://r/abc//',
    // Userinfo and ports
    'bragi://user:pass@open/r/abc',
    'bragi://user@open/r/abc',
    'bragi://@open/r/abc',
    'bragi://open@evil.com/r/abc',
    'bragi://open:43170/r/abc',
    'bragi://r:80/abc',
    // Unknown hosts, routes, casing, or extra segments
    'bragi://evil.com',
    'bragi://evil.com/r/abc',
    'bragi://open/settings',
    'bragi://open/api/drafts',
    'bragi://open/r',
    'bragi://open/r/',
    'bragi://r',
    'bragi://r/',
    'bragi://open/r/abc/extra',
    'bragi://open/r/abc/api/drafts',
    'bragi://r/abc/extra',
    'bragi://OPEN',
    'bragi://OPEN/r/abc',
    'bragi://R/abc',
    // Path traversal and dot-segments (raw & normalized)
    'bragi://open/r/..',
    'bragi://open/r/.',
    'bragi://open/r/../api/mode',
    'bragi://open/r/foo/../bar',
    'bragi://open/r/foo/../../r/bar',
    'bragi://open/r/./abc',
    'bragi://r/..',
    'bragi://r/.',
    'bragi://../open',
    'bragi://./open',
    // Percent-encoding and double-encoding
    'bragi://open/r/%2e%2e',
    'bragi://open/r/%252e%252e',
    'bragi://open/r/abc%2fdef',
    'bragi://open/r/abc%5cdef',
    'bragi://open/r/abc%00',
    'bragi://open/r/%61%62%63',
    // Backslashes, null bytes, control chars, whitespace
    'bragi://open\\r\\abc',
    'bragi://open/r/abc\\def',
    'bragi://open/r/abc\0def',
    'bragi://open/r/abc\r\n',
    'bragi://open/r/abc\n',
    'bragi://open/r/abc\t',
    'bragi://open/r/abc\x1f',
    'bragi://open/r/abc\x7f',
    ' bragi://open/r/abc',
    'bragi://open/r/abc ',
    'bragi://open/r/a b',
    // Query strings and fragments (including test hook abuse)
    'bragi://?foo=bar',
    'bragi://#frag',
    'bragi://open?__test=1',
    'bragi://open/r/abc?target=main',
    'bragi://open/r/abc?__test=1',
    'bragi://open/r/abc?lang=en',
    'bragi://open/r/abc?',
    'bragi://open/r/abc#section',
    'bragi://open/r/abc#',
    // Invalid charset or oversized key / URL
    'bragi://r/記事',
    'bragi://r/abc\u202edef',
    'bragi://r/a.b',
    'bragi://r/a+b',
    'bragi://r/a=b',
    'bragi://r/a:b',
    'bragi://r/a;b',
    'bragi://r/a<script>',
    `bragi://r/${overKey}`,
    overUrl,
  ];

  for (const input of invalid) {
    assert.equal(parseDeepLink(input), null, `expected null for ${JSON.stringify(input)}`);
  }
});

test('resolveDeepLinkUrl strictly binds final URL to trusted desktop origin', () => {
  const origin = 'http://127.0.0.1:43170';
  assert.equal(resolveDeepLinkUrl('bragi://', origin), 'http://127.0.0.1:43170/');
  assert.equal(resolveDeepLinkUrl('bragi://open/', origin), 'http://127.0.0.1:43170/');
  assert.equal(resolveDeepLinkUrl('bragi://open/r/AbC_123-z', origin), 'http://127.0.0.1:43170/r/AbC_123-z/');
  assert.equal(resolveDeepLinkUrl({ pathname: '/r/abc/', key: 'abc' }, origin), 'http://127.0.0.1:43170/r/abc/');

  // Malicious or cross-origin pathname objects must be rejected even if parser was bypassed
  assert.equal(resolveDeepLinkUrl({ pathname: '//evil.com' }, origin), null);
  assert.equal(resolveDeepLinkUrl({ pathname: '//evil.com/r/abc/' }, origin), null);
  assert.equal(resolveDeepLinkUrl({ pathname: 'https://evil.com/r/abc/' }, origin), null);
  assert.equal(resolveDeepLinkUrl({ pathname: '/r/abc/?__test=1' }, origin), null);
  assert.equal(resolveDeepLinkUrl({ pathname: '/r/abc/#frag' }, origin), null);
  assert.equal(resolveDeepLinkUrl({ pathname: '/r/foo/../bar/' }, origin), null);

  // Invalid or non-http(s) origins must be rejected
  assert.equal(resolveDeepLinkUrl('bragi://open', ''), null);
  assert.equal(resolveDeepLinkUrl('bragi://open', 'not-a-url'), null);
  assert.equal(resolveDeepLinkUrl('bragi://open', 'file:///tmp'), null);
  assert.equal(resolveDeepLinkUrl('bragi://open', 'ws://127.0.0.1:43170'), null);
  assert.equal(resolveDeepLinkUrl('bragi://open', 'ftp://127.0.0.1'), null);
  assert.equal(resolveDeepLinkUrl('bragi://open', 'javascript:alert(1)'), null);
  assert.equal(resolveDeepLinkUrl('bragi://open', 'data:text/html,hi'), null);
});

test('extractDeepLinkFromArgv picks the first valid bragi:// argument and skips executable and invalid args', () => {
  assert.deepEqual(
    extractDeepLinkFromArgv(['/Applications/Bragi.app/Contents/MacOS/Bragi', '--flag', 'bragi://r/draft_1']),
    { pathname: '/r/draft_1/', key: 'draft_1' },
  );
  assert.deepEqual(
    extractDeepLinkFromArgv(['electron', '.', 'bragi://evil.com/r/nope', 'bragi://open/r/good_2/']),
    { pathname: '/r/good_2/', key: 'good_2' },
  );
  assert.equal(extractDeepLinkFromArgv(['bragi://r/ignored-argv0']), null);
  assert.equal(extractDeepLinkFromArgv(['Bragi.exe', '--hidden', 'bragi://open/r/../escape']), null);
  assert.equal(extractDeepLinkFromArgv(null), null);
});

test('registerProtocolClient registers packaged apps, skips unpackaged dev by default, and supports dev opt-in', () => {
  const calls = [];
  const makeApp = isPackaged => ({
    isPackaged,
    setAsDefaultProtocolClient: (...args) => {
      calls.push(args);
      return true;
    },
  });

  // Packaged app registers directly
  assert.equal(registerProtocolClient(makeApp(true), { defaultApp: false, execPath: '/App/Bragi', argv: ['/App/Bragi'], env: {} }), true);
  assert.deepEqual(calls.at(-1), [SCHEME]);

  // Unpackaged dev mode skips registration by default so it does not hijack installed Bragi.app
  const beforeDevDefault = calls.length;
  assert.equal(registerProtocolClient(makeApp(false), { defaultApp: true, execPath: '/bin/electron', argv: ['/bin/electron', 'apps/desktop/main.cjs'], env: {} }), false);
  assert.equal(registerProtocolClient(makeApp(false), { defaultApp: false, execPath: '/bin/electron', argv: ['/bin/electron'], env: {} }), false);
  assert.equal(calls.length, beforeDevDefault);

  // Dev mode with explicit opt-in registers with execPath + resolved entry script
  assert.equal(
    registerProtocolClient(makeApp(false), {
      defaultApp: true,
      execPath: '/bin/electron',
      argv: ['/bin/electron', 'apps/desktop/main.cjs'],
      env: { BRAGI_REGISTER_DEV_PROTOCOL: '1' },
    }),
    true,
  );
  assert.deepEqual(calls.at(-1), [SCHEME, '/bin/electron', [path.resolve('apps/desktop/main.cjs')]]);

  // Dev opt-in without entry script does not call setAsDefaultProtocolClient with bogus args
  const beforeMissingEntry = calls.length;
  assert.equal(
    registerProtocolClient(makeApp(false), {
      defaultApp: true,
      execPath: '/bin/electron',
      argv: ['/bin/electron'],
      env: { BRAGI_REGISTER_DEV_PROTOCOL: '1' },
    }),
    false,
  );
  assert.equal(calls.length, beforeMissingEntry);

  // Missing method or thrown error fails safely
  assert.equal(registerProtocolClient({}, { defaultApp: false, env: {} }), false);
  assert.equal(registerProtocolClient({ isPackaged: true, setAsDefaultProtocolClient: () => { throw new Error('unsupported'); } }, { defaultApp: false, env: {} }), false);
});

function createHarness({ ready = false, origin = null, hasWindow = false, minimized = false, starting = false, currentUrl = null } = {}) {
  const log = [];
  let win = null;

  const makeWin = (initialUrl = null) => ({
    minimized,
    destroyed: false,
    currentUrl: initialUrl,
    isMinimized() { return this.minimized; },
    isDestroyed() { return this.destroyed; },
    restore() { this.minimized = false; log.push(['restore']); },
    show() { log.push(['show']); },
    focus() { log.push(['focus']); },
    loadURL(href) { this.currentUrl = href; log.push(['loadURL', href]); return Promise.resolve(); },
  });

  if (hasWindow) win = makeWin(currentUrl);

  const state = { ready, origin, starting, quitting: false, startCount: 0, createCount: 0 };

  const focusWindow = target => {
    if (!target || target.isDestroyed()) return;
    if (target.isMinimized()) target.restore();
    target.show();
    target.focus();
  };

  const controller = createDeepLinkController({
    isReady: () => state.ready,
    isStarting: () => state.starting,
    isQuitting: () => state.quitting,
    getOrigin: () => state.origin,
    getWindow: () => (win && !win.isDestroyed() ? win : null),
    getCurrentUrl: target => (target && !target.isDestroyed() ? target.currentUrl : null),
    ensureWindow: () => {
      if (!win || win.isDestroyed()) {
        state.createCount += 1;
        win = makeWin(null);
        log.push(['createWindow']);
      }
      return win;
    },
    startServer: () => {
      state.startCount += 1;
      log.push(['startServer']);
    },
    navigateWindow: (target, href) => {
      focusWindow(target);
      return target.loadURL(href);
    },
    focusWindow,
  });

  return {
    state,
    log,
    controller,
    getWindow: () => win,
    closeWindow: () => { if (win) { win.destroyed = true; win = null; } },
  };
}

test('lifecycle: cold-start open-url before ready is buffered and navigated on ready, immune to later invalid URLs', () => {
  const h = createHarness({ ready: false, origin: null, hasWindow: false });

  assert.deepEqual(h.controller.handleUrl('bragi://open/r/draft_cold_1'), {
    accepted: true,
    status: 'buffered',
    pathname: '/r/draft_cold_1/',
  });
  assert.deepEqual(h.controller.getPending(), { pathname: '/r/draft_cold_1/', key: 'draft_cold_1' });

  // Invalid URL arriving before ready must not overwrite the valid buffered link
  assert.deepEqual(h.controller.handleUrl('bragi://evil.com/r/nope'), { accepted: false, status: 'ignored' });
  assert.deepEqual(h.controller.handleUrl('bragi://open/r/../secret'), { accepted: false, status: 'ignored' });
  assert.deepEqual(h.controller.getPending(), { pathname: '/r/draft_cold_1/', key: 'draft_cold_1' });

  // App becomes ready and server starts -> consumeInitialUrl resolves the buffered deep link
  h.state.ready = true;
  h.state.origin = 'http://127.0.0.1:43170';
  assert.equal(h.controller.consumeInitialUrl(h.state.origin), 'http://127.0.0.1:43170/r/draft_cold_1/');
  assert.equal(h.controller.getPending(), null);

  // Subsequent launch with no pending link falls back to root /
  assert.equal(h.controller.consumeInitialUrl(h.state.origin), 'http://127.0.0.1:43170/');
});

test('lifecycle: cold-start process.argv extraction buffers valid link and ignores invalid args', () => {
  const h = createHarness({ ready: false, origin: null, hasWindow: false });
  assert.deepEqual(h.controller.handleArgv(['Bragi', 'bragi://r/argv_key']), {
    accepted: true,
    status: 'buffered',
    pathname: '/r/argv_key/',
  });
  assert.deepEqual(h.controller.handleArgv(['Bragi', 'bragi://evil.com']), {
    accepted: false,
    status: 'ignored',
  });
  assert.equal(h.controller.consumeInitialUrl('http://127.0.0.1:43170'), 'http://127.0.0.1:43170/r/argv_key/');
});

test('lifecycle: warm open-url restores minimized window, shows, focuses, and navigates', () => {
  const h = createHarness({ ready: true, origin: 'http://127.0.0.1:43170', hasWindow: true, minimized: true });
  const res = h.controller.handleUrl('bragi://r/warm_draft');
  assert.deepEqual(res, {
    accepted: true,
    status: 'navigated',
    url: 'http://127.0.0.1:43170/r/warm_draft/',
    pathname: '/r/warm_draft/',
  });
  assert.deepEqual(h.log, [
    ['restore'],
    ['show'],
    ['focus'],
    ['loadURL', 'http://127.0.0.1:43170/r/warm_draft/'],
  ]);
  assert.equal(h.state.createCount, 0);
});

test('lifecycle: second-instance extracts deep link, restores/focuses, and navigates; invalid argv only focuses without navigating', () => {
  const h = createHarness({ ready: true, origin: 'http://127.0.0.1:43170', hasWindow: true, minimized: true });

  const good = h.controller.handleSecondInstance(['Bragi.exe', '--flag', 'bragi://open/r/second_inst']);
  assert.deepEqual(good, {
    accepted: true,
    status: 'navigated',
    url: 'http://127.0.0.1:43170/r/second_inst/',
    pathname: '/r/second_inst/',
  });
  assert.deepEqual(h.log, [
    ['restore'],
    ['show'],
    ['focus'],
    ['loadURL', 'http://127.0.0.1:43170/r/second_inst/'],
  ]);

  h.log.length = 0;
  const bad = h.controller.handleSecondInstance(['Bragi.exe', 'bragi://evil.com/r/bad']);
  assert.deepEqual(bad, { accepted: false, status: 'focused' });
  assert.deepEqual(h.log, [['show'], ['focus']]);
});

test('lifecycle: macOS no-window state recreates main window and loads resolved deep link URL', () => {
  // Server already running in background while all windows were closed on macOS
  const h = createHarness({ ready: true, origin: 'http://127.0.0.1:43170', hasWindow: true });
  h.closeWindow();

  const res = h.controller.handleUrl('bragi://open/r/dock_reopen');
  assert.deepEqual(res, {
    accepted: true,
    status: 'navigated',
    url: 'http://127.0.0.1:43170/r/dock_reopen/',
    pathname: '/r/dock_reopen/',
  });
  assert.equal(h.state.createCount, 1);
  assert.deepEqual(h.log, [
    ['createWindow'],
    ['show'],
    ['focus'],
    ['loadURL', 'http://127.0.0.1:43170/r/dock_reopen/'],
  ]);
});

test('lifecycle: macOS no-window state with stopped server recreates window, buffers link, and restarts server', () => {
  const h = createHarness({ ready: true, origin: null, hasWindow: false });

  const res = h.controller.handleUrl('bragi://r/restarted_draft');
  assert.deepEqual(res, {
    accepted: true,
    status: 'buffered',
    pathname: '/r/restarted_draft/',
  });
  assert.equal(h.state.createCount, 1);
  assert.equal(h.state.startCount, 1);
  assert.deepEqual(h.log, [['createWindow'], ['show'], ['focus'], ['startServer']]);

  h.state.origin = 'http://127.0.0.1:43170';
  assert.equal(h.controller.consumeInitialUrl(h.state.origin), 'http://127.0.0.1:43170/r/restarted_draft/');
});

test('lifecycle: macOS Dock activate recreates window and opens home or buffered deep link', () => {
  const h = createHarness({ ready: true, origin: 'http://127.0.0.1:43170', hasWindow: false });
  assert.deepEqual(h.controller.handleActivate(), {
    status: 'navigated',
    url: 'http://127.0.0.1:43170/',
  });
  assert.equal(h.state.createCount, 1);
  assert.deepEqual(h.log, [
    ['createWindow'],
    ['show'],
    ['focus'],
    ['loadURL', 'http://127.0.0.1:43170/'],
  ]);
});

test('lifecycle: invalid warm URL is ignored without navigating, focusing, or crashing; quitting ignores deep links', () => {
  const h = createHarness({ ready: true, origin: 'http://127.0.0.1:43170', hasWindow: true });
  assert.deepEqual(h.controller.handleUrl('https://evil.com/r/abc'), { accepted: false, status: 'ignored' });
  assert.deepEqual(h.controller.handleUrl('bragi://open/r/abc?__test=1'), { accepted: false, status: 'ignored' });
  assert.deepEqual(h.log, []);

  h.state.quitting = true;
  assert.deepEqual(h.controller.handleUrl('bragi://r/after_quit'), { accepted: false, status: 'quitting' });
  assert.deepEqual(h.log, []);
});

test('electron-builder config registers bragi:// protocol and ships deep-link.cjs in both ad-hoc and signed builds', async () => {
  const pkg = JSON.parse(await readFile(new URL('package.json', root), 'utf8'));
  assert.deepEqual(pkg.build.protocols, [{ name: 'Bragi', schemes: ['bragi'] }]);
  assert.ok(pkg.build.files.includes('deep-link.cjs'));

  const adHoc = await buildConfig(pkg.build, { env: {}, platform: 'darwin', listIdentities: () => assert.fail('unused') });
  assert.deepEqual(adHoc.protocols, [{ name: 'Bragi', schemes: ['bragi'] }]);
  assert.ok(adHoc.files.includes('deep-link.cjs'));

  const signed = await buildConfig(pkg.build, {
    env: { BRAGI_MAC_SIGN: '1' },
    platform: 'darwin',
    listIdentities: async () => DEVELOPER_ID,
  });
  assert.deepEqual(signed.protocols, [{ name: 'Bragi', schemes: ['bragi'] }]);
  assert.ok(signed.files.includes('deep-link.cjs'));
});

test('regression: initial loadURL ERR_ABORTED (code or errno -3) does not kill server or show stopped page, while non-abort errors trigger fatal cleanup', async () => {
  assert.equal(typeof isNavigationAbortedError, 'function');
  assert.equal(typeof loadInitialWindowUrl, 'function');

  assert.equal(isNavigationAbortedError(Object.assign(new Error('ERR_ABORTED'), { code: 'ERR_ABORTED' })), true);
  assert.equal(isNavigationAbortedError(Object.assign(new Error('aborted'), { errno: -3 })), true);
  assert.equal(isNavigationAbortedError(Object.assign(new Error('refused'), { code: 'ERR_CONNECTION_REFUSED', errno: -102 })), false);
  assert.equal(isNavigationAbortedError(null), false);

  for (const abortErr of [
    Object.assign(new Error('ERR_ABORTED (-3) loading http://127.0.0.1:43170/'), { code: 'ERR_ABORTED' }),
    Object.assign(new Error('navigation superseded'), { errno: -3 }),
  ]) {
    let killed = false;
    let stopped = null;
    const outcome = await loadInitialWindowUrl({
      loadUrl: () => Promise.reject(abortErr),
      onFatal: err => { killed = true; stopped = err.message; },
    });
    assert.equal(outcome, 'aborted');
    assert.equal(killed, false);
    assert.equal(stopped, null);
  }

  let killed = false;
  let stopped = null;
  const fatalErr = Object.assign(new Error('ERR_CONNECTION_REFUSED'), { code: 'ERR_CONNECTION_REFUSED', errno: -102 });
  const outcome = await loadInitialWindowUrl({
    loadUrl: () => Promise.reject(fatalErr),
    onFatal: err => { killed = true; stopped = err.message; },
  });
  assert.equal(outcome, 'failed');
  assert.equal(killed, true);
  assert.equal(stopped, 'ERR_CONNECTION_REFUSED');
});

test('regression: initial loadURL non-abort failure after target window was closed or replaced does not kill a healthy server', async () => {
  let targetAlive = true;
  let killed = false;
  const errFailed = Object.assign(new Error('ERR_FAILED'), { code: 'ERR_FAILED', errno: -2 });

  const detached = await loadInitialWindowUrl({
    loadUrl: () => {
      targetAlive = false;
      return Promise.reject(errFailed);
    },
    isTargetAlive: () => targetAlive,
    onFatal: () => { killed = true; },
  });
  assert.equal(detached, 'detached');
  assert.equal(killed, false);

  // When target window is still alive, the same ERR_FAILED error DOES trigger onFatal
  const fatal = await loadInitialWindowUrl({
    loadUrl: () => Promise.reject(errFailed),
    isTargetAlive: () => true,
    onFatal: () => { killed = true; },
  });
  assert.equal(fatal, 'failed');
  assert.equal(killed, true);
});

test('regression: loadInitialWindowUrl resolves detached when watchClosed fires during a pending loadURL, unsubscribes, and swallows late rejections', async () => {
  let rejectPending;
  const pendingLoad = new Promise((_resolve, reject) => { rejectPending = reject; });
  let triggerClose;
  let unsubscribed = 0;
  let fatalCalls = 0;
  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);

  try {
    const promise = loadInitialWindowUrl({
      loadUrl: () => pendingLoad,
      isTargetAlive: () => false,
      watchClosed: onClose => {
        triggerClose = onClose;
        return () => { unsubscribed += 1; };
      },
      onFatal: () => { fatalCalls += 1; },
    });

    assert.equal(typeof triggerClose, 'function');
    triggerClose();
    const outcome = await promise;
    assert.equal(outcome, 'detached');
    assert.equal(unsubscribed, 1);
    assert.equal(fatalCalls, 0);

    // Late rejection from the abandoned loadURL must never become an unhandledRejection
    rejectPending(Object.assign(new Error('ERR_FAILED'), { code: 'ERR_FAILED', errno: -2 }));
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(unhandled, []);
    assert.equal(fatalCalls, 0);
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
  }
});

test('regression: navigateToUrl ignores ERR_ABORTED, reports onSuccess/onFailure, and logs non-abort failures', async () => {
  assert.equal(typeof navigateToUrl, 'function');
  const logged = [];
  const successes = [];
  const failures = [];
  const logger = { error: (...args) => logged.push(args) };
  let focused = 0;
  const focusWindow = () => { focused += 1; };

  await navigateToUrl(
    { loadURL: () => Promise.resolve() },
    'http://127.0.0.1:43170/r/ok/',
    { focusWindow, logger, onSuccess: href => successes.push(href), onFailure: (href, err) => failures.push([href, err]) },
  );
  assert.deepEqual(successes, ['http://127.0.0.1:43170/r/ok/']);
  assert.deepEqual(failures, []);

  await navigateToUrl(
    { loadURL: () => Promise.reject(Object.assign(new Error('aborted'), { code: 'ERR_ABORTED' })) },
    'http://127.0.0.1:43170/r/a/',
    { focusWindow, logger, onSuccess: href => successes.push(href), onFailure: (href, err) => failures.push([href, err]) },
  );
  await navigateToUrl(
    { loadURL: () => Promise.reject(Object.assign(new Error('aborted'), { errno: -3 })) },
    'http://127.0.0.1:43170/r/b/',
    { focusWindow, logger, onSuccess: href => successes.push(href), onFailure: (href, err) => failures.push([href, err]) },
  );
  assert.equal(focused, 3);
  assert.deepEqual(logged, []);
  assert.deepEqual(failures, []);

  const boom = Object.assign(new Error('ERR_FAILED'), { code: 'ERR_FAILED', errno: -2 });
  await navigateToUrl(
    { loadURL: () => Promise.reject(boom) },
    'http://127.0.0.1:43170/r/c/',
    { focusWindow, logger, onSuccess: href => successes.push(href), onFailure: (href, err) => failures.push([href, err]) },
  );
  assert.equal(focused, 4);
  assert.equal(logged.length, 1);
  assert.equal(logged[0][0], '[bragi-desktop] deep-link navigation failed:');
  assert.equal(logged[0][1], boom);
  assert.deepEqual(failures, [['http://127.0.0.1:43170/r/c/', boom]]);
});

test('regression: minimized/existing window with origin=null is focused while buffering on open-url and second-instance', () => {
  const h1 = createHarness({ ready: true, origin: null, hasWindow: true, minimized: true, starting: true });
  assert.deepEqual(h1.controller.handleUrl('bragi://r/wait_focus'), {
    accepted: true,
    status: 'buffered',
    pathname: '/r/wait_focus/',
  });
  assert.deepEqual(h1.log, [['restore'], ['show'], ['focus']]);
  assert.equal(h1.state.startCount, 0);

  const h2 = createHarness({ ready: true, origin: null, hasWindow: true, minimized: true, starting: true });
  assert.deepEqual(h2.controller.handleSecondInstance(['Bragi.exe', 'bragi://r/second_wait']), {
    accepted: true,
    status: 'buffered',
    pathname: '/r/second_wait/',
  });
  assert.deepEqual(h2.log, [['restore'], ['show'], ['focus']]);
  assert.equal(h2.state.startCount, 0);

  // Recreated window on second-instance / activate when origin=null is also focused
  const h3 = createHarness({ ready: true, origin: null, hasWindow: false, starting: true });
  assert.deepEqual(h3.controller.handleSecondInstance(['Bragi.exe']), { accepted: false, status: 'recreated' });
  assert.deepEqual(h3.log, [['createWindow'], ['show'], ['focus']]);
  h3.log.length = 0;
  h3.closeWindow();
  assert.deepEqual(h3.controller.handleActivate(), { status: 'starting' });
  assert.deepEqual(h3.log, [['createWindow'], ['show'], ['focus']]);
});

test('regression: in-flight server startup (isStarting=true, origin=null) buffers deep links without double-starting server', () => {
  const h = createHarness({ ready: true, origin: null, hasWindow: true, starting: true });

  assert.deepEqual(h.controller.handleUrl('bragi://r/mid_startup'), {
    accepted: true,
    status: 'buffered',
    pathname: '/r/mid_startup/',
  });
  assert.equal(h.state.startCount, 0);

  // second-instance and activate while starting must also avoid double-starting
  h.closeWindow();
  assert.deepEqual(h.controller.handleSecondInstance(['Bragi.exe']), { accepted: false, status: 'recreated' });
  assert.equal(h.state.startCount, 0);

  h.closeWindow();
  assert.deepEqual(h.controller.handleActivate(), { status: 'starting' });
  assert.equal(h.state.startCount, 0);

  // Once startup finishes, consumeInitialUrl delivers the buffered link
  h.state.starting = false;
  h.state.origin = 'http://127.0.0.1:43170';
  assert.equal(h.controller.consumeInitialUrl(h.state.origin), 'http://127.0.0.1:43170/r/mid_startup/');
});

test('regression: server restart clears stale origin so mid-restart deep link buffers and loads on the new port', () => {
  const h = createHarness({ ready: true, origin: 'http://127.0.0.1:43170', hasWindow: true });

  // Simulate launch() tearing down the previous server before starting a replacement
  h.state.starting = true;
  h.state.origin = null;

  assert.deepEqual(h.controller.handleUrl('bragi://open/r/mid_restart'), {
    accepted: true,
    status: 'buffered',
    pathname: '/r/mid_restart/',
  });
  assert.equal(h.state.startCount, 0);
  assert.deepEqual(h.log, [['show'], ['focus']]);

  // Replacement server finishes on a new port
  h.state.starting = false;
  h.state.origin = 'http://127.0.0.1:43171';
  assert.equal(h.controller.consumeInitialUrl(h.state.origin), 'http://127.0.0.1:43171/r/mid_restart/');
});

test('regression: repeat deep link matching current window URL focuses without reloading; different URL or stopped page navigates', () => {
  const h = createHarness({
    ready: true,
    origin: 'http://127.0.0.1:43170',
    hasWindow: true,
    minimized: true,
    currentUrl: 'http://127.0.0.1:43170/r/same_draft/',
  });

  const repeat = h.controller.handleUrl('bragi://r/same_draft');
  assert.deepEqual(repeat, {
    accepted: true,
    status: 'focused',
    url: 'http://127.0.0.1:43170/r/same_draft/',
    pathname: '/r/same_draft/',
  });
  assert.deepEqual(h.log, [['restore'], ['show'], ['focus']]);

  // Different draft still navigates
  h.log.length = 0;
  const other = h.controller.handleUrl('bragi://r/other_draft');
  assert.deepEqual(other, {
    accepted: true,
    status: 'navigated',
    url: 'http://127.0.0.1:43170/r/other_draft/',
    pathname: '/r/other_draft/',
  });
  assert.deepEqual(h.log, [['show'], ['focus'], ['loadURL', 'http://127.0.0.1:43170/r/other_draft/']]);

  // Stopped data: page still navigates when opening /
  h.log.length = 0;
  h.getWindow().currentUrl = 'data:text/html;charset=utf-8,stopped';
  const fromStopped = h.controller.handleUrl('bragi://open');
  assert.deepEqual(fromStopped, {
    accepted: true,
    status: 'navigated',
    url: 'http://127.0.0.1:43170/',
    pathname: '/',
  });
  assert.deepEqual(h.log, [['show'], ['focus'], ['loadURL', 'http://127.0.0.1:43170/']]);
});

test('regression: same-URL shortcut retries loadURL after a failed load and resumes focus-only after load succeeds', async () => {
  const h = createHarness({
    ready: true,
    origin: 'http://127.0.0.1:43170',
    hasWindow: true,
    currentUrl: 'http://127.0.0.1:43170/r/flaky_draft/',
  });
  assert.equal(typeof h.controller.markLoadFailed, 'function');
  assert.equal(typeof h.controller.markLoadSucceeded, 'function');

  // Chromium error page keeps the failed URL in webContents.getURL()
  h.controller.markLoadFailed('http://127.0.0.1:43170/r/flaky_draft/');

  // Unrelated chrome-error URL finishing must not clear the failed URL marker
  h.controller.markLoadSucceeded('chrome-error://chromewebdata/');

  // Clicking the same bragi:// link must retry loadURL instead of focusing the error page
  const retry = h.controller.handleUrl('bragi://r/flaky_draft');
  assert.deepEqual(retry, {
    accepted: true,
    status: 'navigated',
    url: 'http://127.0.0.1:43170/r/flaky_draft/',
    pathname: '/r/flaky_draft/',
  });
  assert.deepEqual(h.log, [['show'], ['focus'], ['loadURL', 'http://127.0.0.1:43170/r/flaky_draft/']]);

  // Once the load succeeds, a subsequent repeat click focuses without reloading
  h.controller.markLoadSucceeded('http://127.0.0.1:43170/r/flaky_draft/');
  h.log.length = 0;
  const repeat = h.controller.handleUrl('bragi://r/flaky_draft');
  assert.deepEqual(repeat, {
    accepted: true,
    status: 'focused',
    url: 'http://127.0.0.1:43170/r/flaky_draft/',
    pathname: '/r/flaky_draft/',
  });
  assert.deepEqual(h.log, [['show'], ['focus']]);
});

test('regression: attachWebContentsLoadTracking keeps failedHref across error-page did-finish-load and clears only after a clean navigation succeeds', () => {
  assert.equal(typeof attachWebContentsLoadTracking, 'function');
  const origin = 'http://127.0.0.1:43170';
  const href = `${origin}/r/error_page_draft/`;
  const h = createHarness({
    ready: true,
    origin,
    hasWindow: true,
    currentUrl: href,
  });

  const webContents = new EventEmitter();
  webContents.getURL = () => href;

  const detach = attachWebContentsLoadTracking(webContents, {
    getOrigin: () => h.state.origin,
    markLoadFailed: h.controller.markLoadFailed,
    markLoadSucceeded: h.controller.markLoadSucceeded,
  });

  // Main-frame navigation starts, fails, and Chromium immediately emits did-finish-load for the error page with the failed URL still in getURL()
  webContents.emit('did-start-navigation', {}, href, false, true);
  webContents.emit('did-fail-load', {}, -102, 'ERR_CONNECTION_REFUSED', href, true);
  webContents.emit('did-finish-load');

  // In-place navigation on the error page must NOT clear currentNavigationFailed
  webContents.emit('did-start-navigation', {}, `${href}#anchor`, true, true);
  webContents.emit('did-finish-load');

  // Repeat deep link to the failed URL must retry loadURL instead of focusing the error page
  const retry = h.controller.handleUrl('bragi://r/error_page_draft');
  assert.deepEqual(retry, {
    accepted: true,
    status: 'navigated',
    url: href,
    pathname: '/r/error_page_draft/',
  });
  assert.deepEqual(h.log, [['show'], ['focus'], ['loadURL', href]]);

  // New main-frame navigation succeeds cleanly -> did-finish-load clears failedHref
  webContents.emit('did-start-navigation', {}, href, false, true);
  // Subframe failures and ERR_ABORTED (-3) must NOT poison main-frame state
  webContents.emit('did-fail-load', {}, -102, 'ERR_CONNECTION_REFUSED', `${origin}/subframe`, false);
  webContents.emit('did-fail-load', {}, -3, 'ERR_ABORTED', href, true);
  webContents.emit('did-finish-load');

  h.log.length = 0;
  const focused = h.controller.handleUrl('bragi://r/error_page_draft');
  assert.deepEqual(focused, {
    accepted: true,
    status: 'focused',
    url: href,
    pathname: '/r/error_page_draft/',
  });
  assert.deepEqual(h.log, [['show'], ['focus']]);

  detach();
  assert.equal(webContents.listenerCount('did-start-navigation'), 0);
  assert.equal(webContents.listenerCount('did-fail-load'), 0);
  assert.equal(webContents.listenerCount('did-finish-load'), 0);
});

test('main.cjs registers single-instance lock, protocol client, synchronous open-url before whenReady, and keeps same-origin navigation guard', async () => {
  const main = await readFile(new URL('main.cjs', root), 'utf8');
  assert.match(main, /require\('\.\/deep-link\.cjs'\)/);
  assert.match(main, /if \(!app\.requestSingleInstanceLock\(\)\)\s*\{\s*app\.quit\(\);/);
  assert.match(main, /registerProtocolClient\(app\);/);
  assert.match(main, /app\.on\('open-url',\s*\(event,\s*url\)\s*=>\s*\{\s*event\.preventDefault\(\);\s*deepLinks\.handleUrl\(url\);/);
  assert.match(main, /deepLinks\.handleArgv\(process\.argv\);/);
  assert.match(main, /app\.on\('second-instance',\s*\(_event,\s*argv\)\s*=>\s*\{\s*deepLinks\.handleSecondInstance\(argv\);/);
  assert.match(main, /deepLinks\.consumeInitialUrl\(origin\)/);
  assert.match(main, /loadInitialWindowUrl\(/);
  assert.match(main, /isTargetAlive:/);
  assert.match(main, /watchClosed:/);
  assert.match(main, /navigateToUrl\(/);
  assert.match(main, /attachWebContentsLoadTracking\(/);
  assert.match(main, /markLoadFailed/);
  assert.match(main, /markLoadSucceeded/);
  assert.match(main, /app\.focus\(\{\s*steal:\s*true\s*\}\)/);
  assert.match(main, /isStarting:\s*\(\)\s*=>\s*starting/);
  assert.match(main, /getCurrentUrl:/);
  assert.match(main, /app\.whenReady\(\)\.then\(\(\)\s*=>\s*\{\s*ensureMainWindow\(\);\s*return launch\(\);\s*\}\)/);

  // Verify restart tears down stale origin alongside server before restarting
  assert.match(main, /if \(server\)\s*\{[^}]*server = null;[^}]*origin = null;[^}]*old\.kill\(\);/);

  // Verify open-url is registered synchronously before app.whenReady()
  const openUrlPos = main.indexOf("app.on('open-url'");
  const whenReadyPos = main.indexOf('app.whenReady()');
  assert.ok(openUrlPos > 0 && whenReadyPos > openUrlPos, 'open-url must be registered before app.whenReady()');

  // Verify origin is assigned after cookies.set so warm deep links never navigate without the desktop cookie
  const cookiePos = main.indexOf('session.defaultSession.cookies.set');
  const assignOriginPos = main.indexOf('origin = nextOrigin;');
  assert.ok(cookiePos > 0 && assignOriginPos > cookiePos, 'origin must be exposed only after session cookie is set');

  // Verify will-navigate allows same-origin and blocks external origins
  assert.match(main, /new URL\(url\)\.origin === origin/);
  assert.match(main, /setWindowOpenHandler\(/);
});
