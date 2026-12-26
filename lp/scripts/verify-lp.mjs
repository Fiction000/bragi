// Playwright visual, functional, a11y, cookie, and responsive verification for lp/public/.
// Serves lp/public/ under /bragi/ on loopback (mirroring GitHub Pages subpath hosting) with _headers (CSP).
// Usage:
//   node lp/scripts/verify-lp.mjs [--out <dir>]
import { chromium } from '@playwright/test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const repoRoot = path.resolve(import.meta.dirname, '..', '..');
const lpPublic = path.join(repoRoot, 'lp', 'public');
const BASE_PATH = '/bragi';

const outArgIdx = process.argv.indexOf('--out');
const outDir =
  outArgIdx >= 0 && process.argv[outArgIdx + 1]
    ? path.resolve(process.argv[outArgIdx + 1])
    : path.join(os.tmpdir(), 'bragi-lp-verify');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
};

async function parseGlobalHeaders() {
  const raw = await readFile(path.join(lpPublic, '_headers'), 'utf8');
  const firstBlock = raw.trim().split(/\n\s*\n/)[0] ?? '';
  const headers = {};
  for (const line of firstBlock.split('\n').slice(1)) {
    const idx = line.indexOf(':');
    if (idx > 0) headers[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }
  return headers;
}

async function startStaticServer() {
  const globalHeaders = await parseGlobalHeaders();
  const server = http.createServer(async (req, res) => {
    const rawPath = decodeURIComponent((req.url ?? '/').split('?')[0]);
    if (!rawPath.startsWith(`${BASE_PATH}/`) && rawPath !== BASE_PATH) {
      const body = await readFile(path.join(lpPublic, '404.html'));
      res.writeHead(404, { ...globalHeaders, 'Content-Type': MIME['.html'] });
      res.end(body);
      return;
    }
    const stripped = rawPath === BASE_PATH ? '/' : rawPath.slice(BASE_PATH.length);
    let rel = stripped.endsWith('/') ? `${stripped}index.html` : stripped;
    if (rel.startsWith('/')) rel = rel.slice(1);
    const abs = path.resolve(lpPublic, rel);
    if (!abs.startsWith(lpPublic)) {
      res.writeHead(403, globalHeaders).end('Forbidden');
      return;
    }
    try {
      const info = await stat(abs);
      const target = info.isDirectory() ? path.join(abs, 'index.html') : abs;
      const body = await readFile(target);
      const ext = path.extname(target).toLowerCase();
      res.writeHead(200, { ...globalHeaders, 'Content-Type': MIME[ext] ?? 'application/octet-stream' });
      res.end(body);
    } catch {
      const body = await readFile(path.join(lpPublic, '404.html'));
      res.writeHead(404, { ...globalHeaders, 'Content-Type': MIME['.html'] });
      res.end(body);
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server;
}

await mkdir(outDir, { recursive: true });
const server = await startStaticServer();
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch(
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
    ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH }
    : undefined,
);

const report = [];
const allErrors = [];

try {
  const cases = [
    { lang: 'en', route: `${BASE_PATH}/`, mode: 'desktop', viewport: { width: 1440, height: 900 } },
    { lang: 'en', route: `${BASE_PATH}/`, mode: 'mobile', viewport: { width: 390, height: 844 } },
    { lang: 'ja', route: `${BASE_PATH}/ja/`, mode: 'desktop', viewport: { width: 1440, height: 900 } },
    { lang: 'ja', route: `${BASE_PATH}/ja/`, mode: 'mobile', viewport: { width: 390, height: 844 } },
  ];

  for (const c of cases) {
    const context = await browser.newContext({
      viewport: c.viewport,
      deviceScaleFactor: 2,
      locale: c.lang === 'ja' ? 'ja-JP' : 'en-US',
      reducedMotion: 'reduce',
      permissions: ['clipboard-read', 'clipboard-write'],
    });
    const page = await context.newPage();
    const errs = [];
    page.on('console', (m) => {
      if (['error', 'warning'].includes(m.type())) errs.push(`console.${m.type()}: ${m.text()}`);
    });
    page.on('pageerror', (e) => errs.push(`pageerror: ${e.message}`));
    page.on('requestfailed', (r) => errs.push(`requestfailed: ${r.url()} (${r.failure()?.errorText})`));

    await page.goto(`${origin}${c.route}`, { waitUntil: 'networkidle' });
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(250);

    const fullShot = path.join(outDir, `${c.lang}-${c.mode}-${c.viewport.width}.png`);
    await page.screenshot({ path: fullShot, fullPage: true });
    if (c.mode === 'desktop') {
      await page.screenshot({ path: path.join(outDir, `${c.lang}-desktop-fold.png`), fullPage: false });
    }

    const metrics = await page.evaluate(() => {
      const docEl = document.documentElement;
      const overflow = docEl.scrollWidth - window.innerWidth;
      const visibleImgs = [...document.querySelectorAll('img')].filter((img) => {
        const panel = img.closest('.sc-panel');
        return !panel || !panel.hidden;
      });
      const brokenImgs = visibleImgs
        .filter((img) => !img.complete || img.naturalWidth === 0)
        .map((img) => img.currentSrc || img.src);
      const fontsLoaded = [...document.fonts].filter((f) => f.status === 'loaded').map((f) => f.family);
      return {
        lang: docEl.lang,
        title: document.title,
        overflow,
        scrollWidth: docEl.scrollWidth,
        innerWidth: window.innerWidth,
        visibleImgCount: visibleImgs.length,
        brokenImgs,
        cookie: document.cookie,
        h1Count: document.querySelectorAll('h1').length,
        pfState: document.querySelector('.pf')?.dataset.s,
        fontsLoaded: [...new Set(fontsLoaded)],
      };
    });

    const ctxCookies = await context.cookies();
    assert.equal(metrics.lang, c.lang, `${c.lang} ${c.mode}: html lang mismatch`);
    assert.equal(metrics.h1Count, 1, `${c.lang} ${c.mode}: expected 1 h1`);
    assert.equal(metrics.overflow, 0, `${c.lang} ${c.mode}: horizontal overflow (${metrics.scrollWidth} > ${metrics.innerWidth})`);
    assert.equal(metrics.brokenImgs.length, 0, `${c.lang} ${c.mode}: broken images ${metrics.brokenImgs.join(', ')}`);
    assert.ok(metrics.visibleImgCount >= 1, `${c.lang} ${c.mode}: expected >=1 visible image`);
    assert.equal(metrics.cookie, '', `${c.lang} ${c.mode}: expected 0 document cookies`);
    assert.equal(ctxCookies.length, 0, `${c.lang} ${c.mode}: expected 0 context cookies`);
    assert.equal(metrics.pfState, '2', `${c.lang} ${c.mode}: reduced-motion should start specimen in final state 2`);

    for (const idx of [0, 2, 1]) {
      const btn = page.locator(`[data-scene="${idx}"]`);
      await btn.click();
      await page.waitForTimeout(200);
      const activeLoaded = await page.evaluate((i) => {
        const panels = [...document.querySelectorAll('.sc-panel')];
        const img = panels[i]?.querySelector('img');
        return {
          hidden: panels[i]?.hidden,
          complete: img?.complete,
          naturalWidth: img?.naturalWidth ?? 0,
          src: img?.currentSrc || img?.src,
        };
      }, idx);
      assert.equal(activeLoaded.hidden, false, `${c.lang} ${c.mode}: scene ${idx} stayed hidden`);
      assert.ok(activeLoaded.naturalWidth > 0, `${c.lang} ${c.mode}: scene ${idx} image failed to load (${activeLoaded.src})`);
    }

    const playBtn = page.locator('[data-a="play"]');
    assert.equal(await playBtn.getAttribute('aria-pressed'), null, 'Play/Pause button must not have aria-pressed');
    const initialPlayText = (await playBtn.textContent())?.trim();
    await playBtn.click();
    const afterPlayText = (await playBtn.textContent())?.trim();
    assert.notEqual(afterPlayText, initialPlayText, 'Play/Pause button label should toggle');
    await playBtn.click();

    await page.locator('[data-a="again"]').click();
    await page.locator('[data-a="edit"]').click();
    assert.equal(await page.locator('.pf').getAttribute('data-s'), '1');
    await page.locator('[data-a="add"]').click();
    assert.equal(await page.locator('.pf').getAttribute('data-s'), '2');

    if (c.mode === 'mobile') {
      const copyBtn = page.locator('header button[command="--copy"]');
      await copyBtn.click();
      await page.waitForTimeout(150);
      const statusText = (await page.locator('header .copy-status').textContent())?.trim();
      assert.ok(statusText && statusText.includes('fiction000.github.io/bragi'), `${c.lang} mobile copy status missing: ${statusText}`);
    }

    // Verify bilingual link navigates cleanly between /bragi/ and /bragi/ja/
    const altLink = page.locator('header nav a[hreflang]');
    const altHref = await altLink.getAttribute('href');
    assert.ok(altHref === './ja/' || altHref === '../', `unexpected language link href: ${altHref}`);

    assert.equal(errs.length, 0, `${c.lang} ${c.mode}: errors: ${errs.join(' | ')}`);
    allErrors.push(...errs);
    report.push({ ...c, screenshot: fullShot, overflow: metrics.overflow, fonts: metrics.fontsLoaded, errors: errs.length });
    await context.close();
  }

  for (const route of [`${BASE_PATH}/`, `${BASE_PATH}/ja/`]) {
    const noJsCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, javaScriptEnabled: false });
    const page = await noJsCtx.newPage();
    await page.goto(`${origin}${route}`, { waitUntil: 'networkidle' });
    const check = await page.evaluate(() => {
      const img = document.querySelector('.sc-panel:not([hidden]) img');
      const dmg = document.querySelector('a.dl.desk')?.getAttribute('href');
      return {
        pfState: document.querySelector('.pf')?.dataset.s,
        imgWidth: img?.naturalWidth ?? 0,
        dmg,
      };
    });
    assert.equal(check.pfState, '2', `No-JS ${route}: specimen must default to state 2`);
    assert.ok(check.imgWidth > 0, `No-JS ${route}: default screenshot must load`);
    assert.match(check.dmg ?? '', /Bragi-0\.2\.3-arm64\.dmg$/);
    await noJsCtx.close();
  }

  const nfCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const nfPage = await nfCtx.newPage();
  const nfRes = await nfPage.goto(`${origin}${BASE_PATH}/nonexistent-route`, { waitUntil: 'networkidle' });
  assert.equal(nfRes?.status(), 404);
  assert.match((await nfPage.locator('h1').textContent()) ?? '', /Page not found/);
  await nfCtx.close();

  process.stdout.write(`${JSON.stringify({ ok: true, outDir, results: report, noJsVerified: true, status404Verified: true }, null, 2)}\n`);
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
}
