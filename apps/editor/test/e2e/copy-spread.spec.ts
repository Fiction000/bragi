// PR-6b E2E: Direction B "screen spread" UI (live in-place screenshot replacement with clamped background cutout,
// minimal typographic proofing slip, leader hairline + automatic upward flip, Tab/Shift+Tab screen-order cycling,
// JA/EN screenshot switching, Light/Dark screenshot switching, seamless switch to PR-6a unscreened manuscript,
// 390px mobile preview + bottom sheet, §7.10 design invariants, and 2x zoom live-patch evidence captures).
import { test, expect, type Browser, type Page } from '@playwright/test';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  deriveCatalogId,
  openStore,
  sha256Hex,
  upsertCopyShot,
  workspaceKeyFor,
} from '@wle/core';
// @ts-expect-error plain .mjs server module
import { createEditorServer } from '../../server.mjs';
import { testSecrets } from '../fixtures/secret-store.mjs';

const execFileAsync = promisify(execFile);
const FIXTURE_XCSTRINGS = path.resolve(import.meta.dirname, '../../../../packages/store/test/fixtures/copy/sample-app.xcstrings');
const SPREAD_CSS_PATH = path.resolve(import.meta.dirname, '../../src/copy-spread.css');
const EVIDENCE_DIR = process.env.BRAGI_EVIDENCE_DIR;

interface SyntheticAnchor {
  label: string;
  group: string;
  rect: [number, number, number, number];
  fill: [number, number];
  em: number;
  weight: number;
}

async function git(cwd: string, args: string[]) {
  await execFileAsync('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
}

/**
 * Generates a synthetic tall mobile settings screenshot PNG (402x874 @ 2x -> 804x1748) in-test using Playwright
 * for any (locale, theme) combination, measuring exact label slot rects and same-row empty background fill offsets.
 * Contains zero real app assets so it is safe for the public repository.
 */
async function renderSyntheticSpreadShot(
  browser: Browser,
  locale: 'ja' | 'en',
  theme: 'light' | 'dark',
): Promise<{ png: Buffer; anchors: SyntheticAnchor[] }> {
  const vw = 402;
  const vh = 874;
  const dpr = 2;
  const ctx = await browser.newContext({ viewport: { width: vw, height: vh }, deviceScaleFactor: dpr });
  const page = await ctx.newPage();

  const isDark = theme === 'dark';
  const bg = isDark ? '#181715' : '#F4EFE6';
  const card = isDark ? '#23211E' : '#FFFFFF';
  const fg = isDark ? '#ECE7DE' : '#1C1916';
  const muted = isDark ? '#A59E92' : '#655F55';
  const rule = isDark ? '#38332D' : '#DED8CC';
  const tint = isDark ? '#2E2A25' : '#F6F3EC';

  const copy = locale === 'ja'
    ? {
        settings: '設定',
        start: 'セッションを始める',
        appearance: '文字サイズ',
        theme: 'テーマ',
        themeVal: isDark ? 'ダーク' : 'ライト',
        save: '保存',
        cancel: 'キャンセル',
        step: 'ステップ 1 / 4',
        reminderSec: '通知リマインダー',
        archive: 'メモをアーカイブ',
        items: '1件・52 KB',
      }
    : {
        settings: 'Settings',
        start: 'Start Session',
        appearance: 'Font Size',
        theme: 'Theme',
        themeVal: isDark ? 'Dark' : 'Light',
        save: 'Save',
        cancel: 'Cancel',
        step: 'Step 1 of 4',
        reminderSec: 'Reading Reminder',
        archive: 'Archive note',
        items: '1 items · 52 KB',
      };

  await page.setContent(`<!DOCTYPE html>
  <html lang="${locale}"><head><meta charset="utf-8"><style>
    * { box-sizing: border-box; }
    body {
      margin: 0; width: ${vw}px; height: ${vh}px; background: ${bg}; color: ${fg};
      font-family: -apple-system, 'Hiragino Sans', sans-serif; padding: 24px 20px;
    }
    .status { display: flex; justify-content: space-between; font-size: 13px; color: ${muted}; margin-bottom: 20px; }
    .hdr-card { background: ${tint}; border-bottom: 1px solid ${rule}; margin: -24px -20px 20px; padding: 24px 20px 18px; }
    .slot { display: inline-flex; align-items: center; min-width: 184px; padding: 3px 0; }
    .slot-md { display: inline-flex; align-items: center; min-width: 132px; padding: 3px 0; }
    .slot-sm { display: inline-flex; align-items: center; min-width: 96px; padding: 3px 0; }
    h1 { margin: 0; font-size: 26px; font-weight: 700; line-height: 1.25; }
    .sub { margin: 6px 0 0; font-size: 13px; font-weight: 500; color: ${muted}; line-height: 1.4; }
    .sec { margin-top: 24px; }
    .sec-title { font-size: 13px; font-weight: 600; color: ${muted}; margin-bottom: 8px; }
    .card { background: ${card}; border: 1px solid ${rule}; border-radius: 10px; padding: 0 16px; }
    .row { display: flex; justify-content: space-between; align-items: center; padding: 14px 0; border-bottom: 1px solid ${rule}; font-size: 15px; }
    .row:last-child { border-bottom: 0; }
    .sample-box { margin: 14px 0; height: 150px; border-radius: 8px; background: ${tint}; border: 1px solid ${rule}; padding: 14px; font-size: 14px; color: ${muted}; }
    .swatches { display: flex; gap: 12px; padding: 10px 0 14px; border-bottom: 1px solid ${rule}; }
    .sw { width: 28px; height: 28px; border-radius: 50%; border: 1px solid ${rule}; background: ${tint}; }
    .pill { border: 1px solid ${rule}; border-radius: 6px; padding: 4px 12px; font-size: 14px; }
    .spacer { height: 74px; }
  </style></head><body>
    <div class="hdr-card">
      <div class="status"><span>9:41</span><span>5G</span></div>
      <div><h1 class="slot" data-key="Settings" data-em="26" data-weight="700" data-fill-dx="0.46">${copy.settings}</h1></div>
      <div><span class="sub slot" data-key="Start Session" data-em="13" data-weight="500" data-fill-dx="0.46">${copy.start}</span></div>
    </div>

    <div class="sec">
      <div class="sec-title"><span class="slot" data-key="Font Size" data-em="13" data-weight="600" data-fill-dx="0.46">${copy.appearance}</span></div>
      <div class="sample-box">${locale === 'ja' ? '見本の本文領域' : 'Sample preview body'}</div>
      <div class="card">
        <div class="row" style="border-bottom:0;padding-bottom:6px"><span class="slot-md" data-key="Theme" data-em="15" data-weight="400" data-fill-dx="0.40">${copy.theme}</span></div>
        <div class="swatches"><span class="sw"></span><span class="sw"></span><span class="sw"></span><span class="sw"></span></div>
        <div class="row"><span class="slot-md" data-key="Save" data-em="15" data-weight="400" data-fill-dx="0.22">${copy.save}</span><span class="pill slot-sm" data-key="Cancel" data-em="14" data-weight="400" data-fill-dx="-0.32">${copy.cancel}</span></div>
        <div class="row"><span class="slot" data-key="Step %lld of 4" data-em="15" data-weight="400" data-fill-dx="0.36">${copy.step}</span></div>
      </div>
    </div>

    <div class="spacer"></div>

    <div class="sec">
      <div class="sec-title"><span class="slot" data-key="Reading Reminder" data-em="13" data-weight="600" data-fill-dx="0.46">${copy.reminderSec}</span></div>
      <div class="card">
        <div class="row"><span class="slot" data-key="Archive note" data-em="15" data-weight="400" data-fill-dx="0.36">${copy.archive}</span></div>
        <div class="row"><span class="slot" data-key="%lld items · %@" data-em="14" data-weight="400" data-fill-dx="0.36">${copy.items}</span></div>
      </div>
    </div>
  </body></html>`);

  const groupMap: Record<string, string> = {
    'Settings': '設定:ヘッダー',
    'Start Session': '設定:ヘッダー',
    'Font Size': '設定:表示',
    'Theme': '設定:表示',
    'Save': '設定:表示',
    'Cancel': '設定:表示',
    'Step %lld of 4': '設定:表示',
    'Reading Reminder': '設定:通知',
    'Archive note': '設定:通知',
    '%lld items · %@': '設定:通知',
  };

  const anchors = await page.evaluate(
    ({ gMap, width, height, scale }: { gMap: Record<string, string>; width: number; height: number; scale: number }) => {
      const out: SyntheticAnchor[] = [];
      for (const el of document.querySelectorAll<HTMLElement>('[data-key]')) {
        const key = el.dataset.key!;
        const r = el.getBoundingClientRect();
        const emCss = Number(el.dataset.em ?? '15');
        const weight = Number(el.dataset.weight ?? '400');
        const fillDx = Number(el.dataset.fillDx ?? '0.45');
        out.push({
          label: key,
          group: gMap[key] ?? '設定',
          rect: [
            Number((r.left / width).toFixed(4)),
            Number((r.top / height).toFixed(4)),
            Number((r.width / width).toFixed(4)),
            Number((r.height / height).toFixed(4)),
          ],
          fill: [fillDx, 0],
          em: emCss * scale, // natural screenshot pixels
          weight,
        });
      }
      return out;
    },
    { gMap: groupMap, width: vw, height: vh, scale: dpr },
  );

  const png = await page.screenshot({ type: 'png' });
  await ctx.close();
  return { png, anchors };
}

interface SpreadFixture {
  origin: string;
  catalogId: string;
  shotIds: {
    jaLight: string;
    jaDark: string;
    enLight: string;
    enDark: string;
  };
  entryIdsByLabel: Record<string, string>;
  ghCalls: { args: string[]; input?: string }[];
  close: () => Promise<void>;
}

async function startSpreadFixture(
  browser: Browser,
  opts: { unanchoredLabel?: string; jaOnlyLabel?: string; singleShot?: boolean } = {},
): Promise<SpreadFixture> {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-copy-spread-')));
  const vault = path.join(tmp, 'vault');
  const draftsRoot = path.join(tmp, 'drafts');
  const storeDir = path.join(tmp, 'state');
  const worktreeBaseDir = path.join(tmp, 'worktrees');
  const repoDir = path.join(tmp, 'sample-repo');
  const remoteDir = path.join(tmp, 'remote.git');
  const shotsDir = path.join(repoDir, 'docs', 'copy-shots');

  await mkdir(vault, { recursive: true });
  await mkdir(draftsRoot, { recursive: true });
  await mkdir(shotsDir, { recursive: true });
  await mkdir(path.join(repoDir, 'App'), { recursive: true });
  await writeFile(path.join(vault, 'article.md'), '# サンプル記事\n\n本文です。\n');

  const [jaLight, jaDark, enLight, enDark] = await Promise.all([
    renderSyntheticSpreadShot(browser, 'ja', 'light'),
    renderSyntheticSpreadShot(browser, 'ja', 'dark'),
    renderSyntheticSpreadShot(browser, 'en', 'light'),
    renderSyntheticSpreadShot(browser, 'en', 'dark'),
  ]);

  const baseXcstrings = await readFile(FIXTURE_XCSTRINGS, 'utf8');
  await writeFile(path.join(repoDir, 'App', 'Localizable.xcstrings'), baseXcstrings);
  await writeFile(path.join(shotsDir, 'settings@ja-light.png'), jaLight.png);
  await writeFile(path.join(shotsDir, 'settings@ja-dark.png'), jaDark.png);
  await writeFile(path.join(shotsDir, 'settings@en-light.png'), enLight.png);
  await writeFile(path.join(shotsDir, 'settings@en-dark.png'), enDark.png);

  await mkdir(remoteDir, { recursive: true });
  await git(remoteDir, ['init', '--bare', '--initial-branch=main']);
  await git(repoDir, ['init', '--initial-branch=main']);
  await git(repoDir, ['config', 'user.name', 'Test Author']);
  await git(repoDir, ['config', 'user.email', 'test@example.com']);
  await git(repoDir, ['config', 'commit.gpgsign', 'false']);
  await git(repoDir, ['config', 'core.autocrlf', 'false']);
  await git(repoDir, ['add', 'App/Localizable.xcstrings', 'docs/copy-shots']);
  await git(repoDir, ['commit', '-m', 'Initial synthetic copy spread catalog']);
  await git(repoDir, ['remote', 'add', 'origin', remoteDir]);
  await git(repoDir, ['push', '-u', 'origin', 'main']);

  const ghCalls: { args: string[]; input?: string }[] = [];
  const execGh = async (args: string[], opts?: { input?: string }) => {
    ghCalls.push({ args, input: opts?.input });
    return { code: 0, stdout: 'https://github.com/example-org/sample-app/pull/303\n', stderr: '' };
  };

  const server = await createEditorServer({
    port: 0,
    desktopToken: null,
    webhookUrl: undefined,
    github: null,
    taskNotesDir: null,
    draftsRoot,
    plainRoot: vault,
    storeDir,
    secretStore: testSecrets(),
    outboxIntervalMs: 60_000,
    copySources: [{
      id: 'sample-app',
      label: 'サンプル アプリ',
      adapter: 'xcstrings',
      repo: repoDir,
      files: ['App/Localizable.xcstrings'],
      screenshots: 'docs/copy-shots',
      locales: ['ja', 'en'],
      github: { owner: 'example-org', repo: 'sample-app', base: 'main' },
    }],
    copyWorktreeBaseDir: worktreeBaseDir,
    copyExecGh: execGh,
  });

  const port = (server.address() as { port: number }).port;
  const origin = `http://127.0.0.1:${port}`;
  const catalogId = deriveCatalogId('sample-app', 'App/Localizable.xcstrings');

  const allVariants = [
    { key: 'jaLight' as const, file: 'settings@ja-light.png', data: jaLight },
    { key: 'jaDark' as const, file: 'settings@ja-dark.png', data: jaDark },
    { key: 'enLight' as const, file: 'settings@en-light.png', data: enLight },
    { key: 'enDark' as const, file: 'settings@en-dark.png', data: enDark },
  ];
  const variants = opts.singleShot ? [allVariants[0]] : allVariants;
  const shotIds = {
    jaLight: `shot_${sha256Hex(jaLight.png).slice(0, 16)}`,
    jaDark: `shot_${sha256Hex(jaDark.png).slice(0, 16)}`,
    enLight: `shot_${sha256Hex(enLight.png).slice(0, 16)}`,
    enDark: `shot_${sha256Hex(enDark.png).slice(0, 16)}`,
  };

  // Trigger store creation & register all 4 screenshot variants
  const catRes = await (await fetch(`${origin}/api/copy/catalogs/${catalogId}`)).json();
  const wsKey = workspaceKeyFor(vault);
  const store = openStore({ stateDir: storeDir, workspaceKey: wsKey });
  try {
    for (const v of variants) {
      const sha = sha256Hex(v.data.png);
      upsertCopyShot(store, {
        shot_id: shotIds[v.key],
        catalog_id: catalogId,
        origin: 'repo',
        rel_path: v.file,
        mime: 'image/png',
        byte_size: v.data.png.byteLength,
        sha256: sha,
      });
    }
  } finally {
    store.close();
  }

  // Register shot_rect_json with anchors for all 4 variants per entry
  const anchorsByLabel = new Map<string, { group: string; map: Record<string, { rect: number[]; fill: number[]; em: number; weight: number }> }>();
  for (const v of variants) {
    const sid = shotIds[v.key];
    for (const a of v.data.anchors) {
      const rec = anchorsByLabel.get(a.label) ?? { group: a.group, map: {} };
      rec.map[sid] = { rect: a.rect, fill: a.fill, em: a.em, weight: a.weight };
      anchorsByLabel.set(a.label, rec);
    }
  }

  const entryIdsByLabel: Record<string, string> = {};
  for (const e of catRes.catalog.entries as { id: string; label: string }[]) {
    entryIdsByLabel[e.label] = e.id;
  }

  for (const [label, { group, map }] of anchorsByLabel) {
    const entry = catRes.catalog.entries.find((e: { label: string }) => e.label === label);
    if (!entry) throw new Error(`Expected fixture entry not found for label: ${label}`);
    const filteredMap = opts.jaOnlyLabel === label
      ? { [shotIds.jaLight]: map[shotIds.jaLight], [shotIds.jaDark]: map[shotIds.jaDark] }
      : map;
    const put = await fetch(`${origin}/api/copy/catalogs/${catalogId}/meta/${entry.id}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({
        group_id: group,
        shot_id: shotIds.jaLight,
        shot_rect_json: JSON.stringify(filteredMap),
        ...(label === 'Save' ? { max_chars_json: JSON.stringify({ ja: 4 }) } : {}),
      }),
    });
    if (put.status !== 200) throw new Error(`meta PUT failed for ${label}: ${put.status}`);
  }

  if (opts.unanchoredLabel) {
    const entry = catRes.catalog.entries.find((e: { label: string }) => e.label === opts.unanchoredLabel);
    if (!entry) throw new Error(`Expected unanchored fixture entry not found for label: ${opts.unanchoredLabel}`);
    const put = await fetch(`${origin}/api/copy/catalogs/${catalogId}/meta/${entry.id}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({
        group_id: '設定:通知',
        shot_id: shotIds.jaLight,
      }),
    });
    if (put.status !== 200) throw new Error(`meta PUT failed for unanchored ${opts.unanchoredLabel}: ${put.status}`);
  }

  return {
    origin,
    catalogId,
    shotIds,
    entryIdsByLabel,
    ghCalls,
    close: async () => {
      await new Promise<void>(resolve => server.close(() => resolve()));
      await rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    },
  };
}

async function assertSpreadDesignInvariants(page: Page, label: string, opts: { narrow?: boolean } = {}) {
  const report = await page.evaluate((narrow) => {
    const visible = (el: Element): boolean => {
      for (let cur: Element | null = el; cur && cur !== document.body; cur = cur.parentElement) {
        const s = getComputedStyle(cur);
        if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) === 0) return false;
        if (cur.classList?.contains('sr-only')) return false;
      }
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };

    const boxedInputs = [...document.querySelectorAll('input:not([type=hidden]), textarea, select')]
      .filter(el => visible(el) && !el.closest('.cp-search-backdrop'))
      .length;

    const editables = [...document.querySelectorAll<HTMLElement>('[contenteditable="true"]')]
      .filter(visible)
      .map(el => ({ text: (el.textContent ?? '').trim().slice(0, 24), fontSize: parseFloat(getComputedStyle(el).fontSize) }));

    const jpRe = /[\u3040-\u30ff\u4e00-\u9fff]/;
    const centredJp: string[] = [];
    const metaChains: string[] = [];

    for (const el of document.querySelectorAll('body *')) {
      if (!visible(el)) continue;
      const s = getComputedStyle(el);
      const ownText = [...el.childNodes].filter(n => n.nodeType === 3).map(n => n.textContent ?? '').join('').trim();
      if (ownText && jpRe.test(ownText) && /^(?:center|right|end|-webkit-center)$/.test(s.textAlign)) {
        centredJp.push(`${el.tagName.toLowerCase()}.${[...el.classList].join('.')} 「${ownText.slice(0, 20)}」`);
      }
      if (el.children.length === 0 && /[·・][^·・]*[·・]/.test(el.textContent ?? '')) {
        metaChains.push((el.textContent ?? '').trim().slice(0, 40));
      }
    }

    return {
      overflow: document.documentElement.scrollWidth - innerWidth,
      boxedInputs,
      editables,
      centredJp,
      metaChains,
      narrowMinFontOk: narrow ? editables.every(e => e.fontSize >= 16) : true,
    };
  }, Boolean(opts.narrow));

  expect(report.overflow, `${label}: no horizontal overflow`).toBeLessThanOrEqual(0);
  expect(report.boxedInputs, `${label}: zero boxed inputs`).toBe(0);
  expect(report.centredJp, `${label}: zero centered/right-aligned Japanese`).toEqual([]);
  expect(report.metaChains, `${label}: zero double middle-dot meta chains`).toEqual([]);
  if (opts.narrow) {
    expect(report.editables.length, `${label}: narrow view has editable fields`).toBeGreaterThan(0);
    expect(report.narrowMinFontOk, `${label}: all mobile inputs >= 16px (${JSON.stringify(report.editables)})`).toBe(true);
  }
}

async function maybeCapture(page: Page, name: string, clip?: { x: number; y: number; width: number; height: number }) {
  if (!EVIDENCE_DIR) return;
  await mkdir(EVIDENCE_DIR, { recursive: true });
  await page.screenshot({ path: path.join(EVIDENCE_DIR, `${name}.png`), ...(clip ? { clip } : {}) });
}

test('static CSS contract: copy-spread.css satisfies all §7.10 design invariants', async () => {
  const raw = await readFile(SPREAD_CSS_PATH, 'utf8');
  const css = raw.replace(/\/\*[\s\S]*?\*\//g, '');

  const checks: [string, RegExp][] = [
    ['raw #hex', /#[0-9a-fA-F]{3,8}\b/g],
    ['raw rgb/rgba/hsl', /\b(?:rgba?|hsla?)\s*\(/gi],
    ['border-left / border-inline-start', /(?:border-left|border-inline-start)(?:-width|-color|-style)?\s*:(?!\s*(?:0|none)\b)[^;}]+/g],
    ['border-top / border-block-start', /(?:border-top|border-block-start)(?:-width|-color|-style)?\s*:(?!\s*(?:0|none)\b)[^;}]+/g],
    ['transition: all', /transition(?:-property)?\s*:[^;}]*\ball\b/gi],
    ['999px pill', /999px/g],
    ['drop shadow on paper', /box-shadow\s*:(?!\s*none\b)[^;}]+/gi],
    ['text-align center/right/end', /text-align\s*:\s*(?:center|right|end)\b/gi],
    ['bare outline: none/0', /\boutline\s*:\s*(?:none|0(?:\s*;|\s*$))/gi],
  ];

  for (const [name, re] of checks) {
    const hits = [...css.matchAll(re)].map(m => m[0].trim());
    expect(hits, `copy-spread.css violation (${name})`).toEqual([]);
  }
});

test('Direction B screen spread: live replacement, clamped cutout, Tab cycling, upward slip, JA/EN & Dark shot switch, screenless manuscript switch, mobile 390, and PR submit', async ({ browser }) => {
  const app = await startSpreadFixture(browser);
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  const page = await context.newPage();

  const replaceEditable = async (loc: ReturnType<Page['locator']>, nextText: string) => {
    await loc.click();
    await loc.evaluate((el: HTMLElement, text: string) => {
      el.textContent = text;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }, nextText);
  };

  try {
    // 1. Default route #/copy/:catalogId opens Direction B (spread) when screenshots exist
    await page.goto(`${app.origin}/?lang=ja#/copy/${app.catalogId}`);
    await expect(page.getByTestId('copy-proof')).toHaveAttribute('data-copy-mode', 'spread');
    await expect(page.getByTestId('copy-spread-desk')).toBeVisible();
    await expect(page.getByTestId('copy-spread-desk')).toHaveAttribute('data-shot-id', app.shotIds.jaLight);
    await expect(page.locator('.shell')).toBeHidden();
    await page.evaluate(() => document.fonts.ready);

    // Wait for screenshot image to load and slip/target/leader to render
    await expect.poll(() =>
      page.locator('.cs-desk .cs-shot-img').evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0),
    ).toBe(true);
    await expect(page.getByTestId('spread-slip')).toBeVisible();
    await expect(page.getByTestId('spread-target')).toBeVisible();
    await expect(page.getByTestId('spread-leader')).toBeVisible();
    await assertSpreadDesignInvariants(page, '1440-light-initial');

    // 2. Edit "Start Session" (applied live replacement with brass underline) and "Theme" (selected live replacement)
    const waitForPut = () =>
      page.waitForResponse(r => r.url().includes('/changes') && r.request().method() === 'PUT' && r.status() === 200);

    const startSpot = page.locator('.cs-desk .cs-hotspot[aria-label*="セッションを始める"]');
    await startSpot.click();
    const startEntryId = await page.getByTestId('spread-slip').getAttribute('data-entry-id');
    expect(startEntryId).toBeTruthy();

    const startJaBox = page.locator('.cs-desk .cs-slip-ja');
    const put1 = waitForPut();
    await replaceEditable(startJaBox, '読む時間を、自分のものに');
    await page.keyboard.press('Enter');
    await put1;

    // Select "Theme" and edit live -> live replacement draws immediately while typing
    const themeSpot = page.locator('.cs-desk .cs-hotspot[aria-label*="テーマ"]');
    await themeSpot.click();
    const themeEntryId = await page.getByTestId('spread-slip').getAttribute('data-entry-id');
    expect(themeEntryId).toBeTruthy();

    const themeJaBox = page.locator('.cs-desk .cs-slip-ja');
    const put2 = waitForPut();
    await replaceEditable(themeJaBox, '背景の色');
    await put2;

    // Verify live patch exists for both entries, non-selected has brass underline (.is-applied), selected has target frame
    const startPatch = page.locator(`.cs-desk [data-testid="spread-patch-${startEntryId}"]`);
    const themePatch = page.locator(`.cs-desk [data-testid="spread-patch-${themeEntryId}"]`);
    await expect(startPatch).toBeVisible();
    await expect(startPatch).toHaveClass(/is-applied/);
    await expect(startPatch).toContainText('読む時間を、自分のものに');
    await expect(themePatch).toBeVisible();
    await expect(themePatch).not.toHaveClass(/is-applied/);
    await expect(themePatch).toContainText('背景の色');
    await expect(page.locator('.cs-desk .cs-slip-was')).toContainText('テーマ');
    await expect(page.getByTestId('spread-corner')).toContainText('この画面で 2 件変更');

    // Verify live replacement text fits strictly inside rect AND background sample cutout stays inside image bounds
    for (const patchLoc of [startPatch, themePatch]) {
      const geom = await patchLoc.evaluate((el: HTMLElement) => {
        const span = el.querySelector<HTMLElement>('.cs-patch-text')!;
        const pr = el.getBoundingClientRect();
        const sr = span.getBoundingClientRect();
        return {
          patchRect: { left: pr.left, top: pr.top, right: pr.right, bottom: pr.bottom },
          spanRect: { left: sr.left, top: sr.top, right: sr.right, bottom: sr.bottom },
          sampleLeft: Number(el.dataset.sampleLeft),
          sampleTop: Number(el.dataset.sampleTop),
          sampleWidth: Number(el.dataset.sampleWidth),
          sampleHeight: Number(el.dataset.sampleHeight),
          displayWidth: Number(el.dataset.displayWidth),
          displayHeight: Number(el.dataset.displayHeight),
        };
      });
      expect(geom.spanRect.left).toBeGreaterThanOrEqual(geom.patchRect.left - 1);
      expect(geom.spanRect.right).toBeLessThanOrEqual(geom.patchRect.right + 1);
      expect(geom.spanRect.top).toBeGreaterThanOrEqual(geom.patchRect.top - 1);
      expect(geom.spanRect.bottom).toBeLessThanOrEqual(geom.patchRect.bottom + 1);
      expect(geom.sampleLeft).toBeGreaterThanOrEqual(0);
      expect(geom.sampleTop).toBeGreaterThanOrEqual(0);
      expect(geom.sampleLeft + geom.sampleWidth).toBeLessThanOrEqual(geom.displayWidth + 0.5);
      expect(geom.sampleTop + geom.sampleHeight).toBeLessThanOrEqual(geom.displayHeight + 0.5);
    }

    await assertSpreadDesignInvariants(page, '1440-light-edited');
    await maybeCapture(page, 'B1-live-1440-light');
    // 2x zoom crop of the live replacement area (screenshot is already deviceScaleFactor 2)
    const themeBox = await themePatch.boundingBox();
    if (themeBox) {
      await maybeCapture(page, 'B1-live-patch-2x', {
        x: Math.max(0, Math.floor(themeBox.x - 40)),
        y: Math.max(0, Math.floor(themeBox.y - 40)),
        width: Math.min(440, Math.ceil(themeBox.width + 120)),
        height: Math.ceil(themeBox.height + 80),
      });
    }

    // 3. Tab / Shift+Tab cycles top-to-bottom through anchored entries and opens upward near bottom of screen
    const orderedIds = await page.locator('.cs-desk .cs-hotspot').evaluateAll(els =>
      els.map(e => e.getAttribute('data-entry-id')!),
    );
    expect(orderedIds.length).toBe(10);

    // Focus first item and Tab sequentially through all entries
    await page.locator(`.cs-desk [data-testid="spread-hotspot-${orderedIds[0]}"]`).click();
    await expect(page.getByTestId('spread-slip')).toHaveAttribute('data-entry-id', orderedIds[0]);
    for (let i = 1; i < orderedIds.length; i++) {
      await page.keyboard.press('Tab');
      await expect(page.getByTestId('spread-slip')).toHaveAttribute('data-entry-id', orderedIds[i]);
    }
    // At the bottom-most item (%lld items · %@), slip opens UPWARD and leader aligns flush with slip bottom rule
    const lastSlip = page.getByTestId('spread-slip');
    await expect(lastSlip).toHaveAttribute('data-placement', 'up');
    const upGeom = await page.evaluate(() => {
      const slip = document.querySelector('[data-testid="spread-slip"]')!.getBoundingClientRect();
      const leader = document.querySelector('[data-testid="spread-leader"]')!.getBoundingClientRect();
      return {
        leaderRight: leader.right,
        slipLeft: slip.left,
        leaderTop: leader.top,
        slipBottom: slip.bottom,
      };
    });
    expect(Math.abs(upGeom.leaderRight - upGeom.slipLeft)).toBeLessThanOrEqual(2);
    expect(Math.abs(upGeom.leaderTop - (upGeom.slipBottom - 1))).toBeLessThanOrEqual(2);

    // Shift+Tab moves cleanly backward
    await page.keyboard.press('Shift+Tab');
    await expect(lastSlip).toHaveAttribute('data-entry-id', orderedIds[orderedIds.length - 2]);

    // 4. Blocking placeholder guard in slip disables CTA and "元に戻す" restores it
    await page.keyboard.press('Tab'); // back to "%lld items · %@"
    await expect(lastSlip).toHaveAttribute('data-entry-id', orderedIds[orderedIds.length - 1]);
    await expect(lastSlip.locator('.cs-slip-note.is-warn')).toContainText('英語では 1 のときも複数形のまま出ます');
    const blockPut = waitForPut();
    await replaceEditable(page.locator('.cs-desk .cs-slip-ja'), '差し込みを消した文言');
    await page.keyboard.press('Enter');
    await blockPut;
    await expect(lastSlip.locator('.cs-slip-note.is-block').first()).toBeVisible();
    await expect(page.locator('header.cp-mast .cp-mast-primary')).toBeDisabled();
    const delRes = page.waitForResponse(r => r.url().includes('/changes/') && r.request().method() === 'DELETE' && r.status() === 200);
    await lastSlip.locator('.cs-slip-note.is-block .cp-link-btn').first().click();
    await delRes;
    await expect(lastSlip.locator('.cs-slip-note.is-block')).toHaveCount(0);
    await expect(page.locator('header.cp-mast .cp-mast-primary')).toBeEnabled();

    // 5. Dark mode switches screenshot automatically to settings@ja-dark.png with seamless dark live patch & upward slip
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(page.getByTestId('copy-spread-desk')).toHaveAttribute('data-shot-id', app.shotIds.jaDark);
    await expect.poll(() =>
      page.locator('.cs-desk .cs-shot-img').evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0),
    ).toBe(true);
    await expect(lastSlip).toHaveAttribute('data-placement', 'up');
    await assertSpreadDesignInvariants(page, '1440-dark');
    await maybeCapture(page, 'B2-live-1440-dark');
    const darkThemePatch = page.locator(`.cs-desk [data-testid="spread-patch-${themeEntryId}"]`);
    // Scroll view so theme patch is visible for 2x dark crop
    await darkThemePatch.evaluate((el: HTMLElement) => el.scrollIntoView({ block: 'center' }));
    const darkThemeBox = await darkThemePatch.boundingBox();
    if (darkThemeBox) {
      await maybeCapture(page, 'B2-live-patch-2x', {
        x: Math.max(0, Math.floor(darkThemeBox.x - 40)),
        y: Math.max(0, Math.floor(darkThemeBox.y - 40)),
        width: Math.min(440, Math.ceil(darkThemeBox.width + 120)),
        height: Math.ceil(darkThemeBox.height + 80),
      });
    }

    // 6. "日本語 / 英語" segmented control switches screenshot to English variant (settings@en-light.png)
    await page.emulateMedia({ colorScheme: 'light' });
    await expect(page.getByTestId('copy-spread-desk')).toHaveAttribute('data-shot-id', app.shotIds.jaLight);
    const langSeg = page.getByTestId('spread-lang-seg');
    await langSeg.getByRole('button', { name: '英語' }).click();
    await expect(page.getByTestId('copy-spread-desk')).toHaveAttribute('data-shot-id', app.shotIds.enLight);
    await expect.poll(() =>
      page.locator('.cs-desk .cs-shot-img').evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0),
    ).toBe(true);
    // Edit English value of Theme and verify live English replacement renders on the English screenshot
    await page.locator(`.cs-desk [data-testid="spread-hotspot-${themeEntryId}"]`).click();
    const enPut = waitForPut();
    await replaceEditable(page.locator('.cs-desk .cs-slip-en'), 'Appearance');
    await page.keyboard.press('Enter');
    await enPut;
    const enThemePatch = page.locator(`.cs-desk [data-testid="spread-patch-${themeEntryId}"]`);
    await expect(enThemePatch).toBeVisible();
    await expect(enThemePatch).toContainText('Appearance');
    await maybeCapture(page, 'B4-live-1440-en');

    // Switch back to Japanese screenshot
    await langSeg.getByRole('button', { name: '日本語' }).click();
    await expect(page.getByTestId('copy-spread-desk')).toHaveAttribute('data-shot-id', app.shotIds.jaLight);

    // 7. Screen flipper navigates to "画面なしの文言" (~) -> seamlessly renders PR-6a single-column manuscript
    const flipNext = page.getByTestId('spread-screen-flip').getByRole('button', { name: '次の画面' });
    await flipNext.click();
    await expect(page.getByTestId('copy-proof')).toHaveAttribute('data-copy-mode', 'proof');
    await expect(page.locator('.cp-proof.is-unscreened')).toBeVisible();
    // Clicking the screen link returns cleanly to Direction B spread
    await page.locator('.cp-screens a', { hasText: '設定' }).click();
    await expect(page.getByTestId('copy-proof')).toHaveAttribute('data-copy-mode', 'spread');

    // 8. Narrow mobile viewport (390x844): live preview + bottom sheet + >=16px inputs + >=44px nav + 0 overflow + 1 CTA
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByTestId('copy-spread-mobile')).toBeVisible();
    await expect(page.getByTestId('copy-spread-desk')).toHaveCount(0);
    await expect(page.getByTestId('spread-sheet')).toBeVisible();
    await expect(page.locator('.cs-mobile .cs-patch').first()).toBeVisible();
    await assertSpreadDesignInvariants(page, '390-light', { narrow: true });

    const mobileMetrics = await page.evaluate(() => {
      const ja = document.querySelector<HTMLElement>('.cs-sheet .cs-slip-ja')!;
      const en = document.querySelector<HTMLElement>('.cs-sheet .cs-slip-en')!;
      const navBtns = [...document.querySelectorAll<HTMLElement>('.cs-sheet-nav .cs-nav-btn')];
      return {
        jaFont: parseFloat(getComputedStyle(ja).fontSize),
        enFont: parseFloat(getComputedStyle(en).fontSize),
        minNavHeight: Math.min(...navBtns.map(b => b.getBoundingClientRect().height)),
      };
    });
    expect(mobileMetrics.jaFont).toBeGreaterThanOrEqual(22);
    expect(mobileMetrics.enFont).toBeGreaterThanOrEqual(16);
    expect(mobileMetrics.minNavHeight).toBeGreaterThanOrEqual(44);
    await maybeCapture(page, 'B3-live-390-light');

    // 9. Confirm sheet & PR submit work identically through PR-6a's shared flow
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.locator('header.cp-mast .cp-mast-primary').click();
    const confirmDialog = page.locator('dialog.copy-confirm[open]');
    await expect(confirmDialog).toBeVisible();
    // Initial focus is on "やめる"
    await expect(page.locator('dialog.copy-confirm button', { hasText: 'キャンセル' })).toBeFocused();
    await confirmDialog.getByRole('button', { name: /PR を作成/ }).click();
    await expect(confirmDialog).toBeHidden();
    await expect(page.locator('.cp-banner')).toContainText('PR を作成しました');
    expect(app.ghCalls.length).toBeGreaterThan(0);
  } finally {
    await context.close();
    await app.close();
  }
});

test('Gate R1 #1: no keyboard trap — Tab reaches masthead from body, Shift+Tab escapes first item, Tab escapes last item, and English field Tab preserves secondary focus', async ({ browser }) => {
  const app = await startSpreadFixture(browser);
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  const page = await context.newPage();

  try {
    await page.goto(`${app.origin}/?lang=ja#/copy/${app.catalogId}`);
    await expect(page.getByTestId('copy-proof')).toHaveAttribute('data-copy-mode', 'spread');
    await expect(page.getByTestId('spread-slip')).toBeVisible();

    // 1. From document.body, pressing Tab reaches the masthead (never hijacked into the slip)
    await page.evaluate(() => {
      (document.activeElement as HTMLElement | null)?.blur?.();
    });
    await page.keyboard.press('Tab');
    const inMastAfterBodyTab = await page.evaluate(() => Boolean(document.activeElement?.closest('header.cp-mast')));
    expect(inMastAfterBodyTab, 'Tab from document.body must reach header.cp-mast').toBe(true);

    // Exclusive desktop mount: mobile sheet must not be mounted in desktop viewport
    await expect(page.getByTestId('copy-spread-mobile')).toHaveCount(0);

    const orderedIds = await page.locator('.cs-desk .cs-hotspot').evaluateAll(els =>
      els.map(e => e.getAttribute('data-entry-id')!),
    );
    expect(orderedIds.length).toBe(10);

    // 2. From first item primary field, Shift+Tab escapes the slip (does not wrap to last item)
    await page.locator(`.cs-desk [data-testid="spread-hotspot-${orderedIds[0]}"]`).click();
    await expect(page.getByTestId('spread-slip')).toHaveAttribute('data-entry-id', orderedIds[0]);
    await expect(page.locator('.cs-desk .cs-slip-ja')).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(page.getByTestId('spread-slip')).toHaveAttribute('data-entry-id', orderedIds[0]);
    const stillInSlipAfterFirstShiftTab = await page.evaluate(() => Boolean(document.activeElement?.closest('[data-testid="spread-slip"]')));
    expect(stillInSlipAfterFirstShiftTab, 'Shift+Tab on first item must escape slip').toBe(false);

    // 3. In English (secondary) field, Tab and Shift+Tab keep focus on the English field of adjacent entries
    await page.locator(`.cs-desk [data-testid="spread-hotspot-${orderedIds[1]}"]`).click();
    await expect(page.getByTestId('spread-slip')).toHaveAttribute('data-entry-id', orderedIds[1]);
    await page.locator('.cs-desk .cs-slip-en').click();
    await expect(page.locator('.cs-desk .cs-slip-en')).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(page.getByTestId('spread-slip')).toHaveAttribute('data-entry-id', orderedIds[2]);
    await expect(page.locator('.cs-desk .cs-slip-en')).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(page.getByTestId('spread-slip')).toHaveAttribute('data-entry-id', orderedIds[1]);
    await expect(page.locator('.cs-desk .cs-slip-en')).toBeFocused();

    // 4. From last item English field, Tab escapes naturally to slip buttons (never wraps to first item)
    const lastId = orderedIds[orderedIds.length - 1];
    await page.locator(`.cs-desk [data-testid="spread-hotspot-${lastId}"]`).click();
    await expect(page.getByTestId('spread-slip')).toHaveAttribute('data-entry-id', lastId);
    await page.locator('.cs-desk .cs-slip-en').click();
    await expect(page.locator('.cs-desk .cs-slip-en')).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(page.getByTestId('spread-slip')).toHaveAttribute('data-entry-id', lastId);
    const activeAfterLastTab = await page.evaluate(() => ({
      tag: document.activeElement?.tagName,
      cls: document.activeElement?.className ?? '',
      isEditable: Boolean((document.activeElement as HTMLElement | null)?.isContentEditable),
    }));
    expect(activeAfterLastTab.isEditable, 'Tab on last item must leave editable field').toBe(false);
    expect(activeAfterLastTab.tag).toBe('BUTTON');

    // Continuing Tab reaches the corner find button
    let reachedCornerFind = false;
    for (let i = 0; i < 6; i++) {
      const hit = await page.evaluate(() => Boolean(document.activeElement?.classList.contains('cs-corner-find')));
      if (hit) {
        reachedCornerFind = true;
        break;
      }
      await page.keyboard.press('Tab');
    }
    expect(reachedCornerFind, 'Tab from slip buttons must reach corner find button').toBe(true);
  } finally {
    await context.close();
    await app.close();
  }
});

test('Gate R1 #2: unanchored and other-variant-only entries render editable below spread and survive `/` search jump without overwrite', async ({ browser }) => {
  const app = await startSpreadFixture(browser, {
    unanchoredLabel: 'About data privacy',
    jaOnlyLabel: 'Archive note',
  });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  const page = await context.newPage();

  const waitForPut = () =>
    page.waitForResponse(r => r.url().includes('/changes') && r.request().method() === 'PUT' && r.status() === 200);

  const replaceFocusedEditable = async (nextText: string) => {
    await page.evaluate((text: string) => {
      const el = document.activeElement as HTMLElement | null;
      if (!el || !el.isContentEditable) throw new Error(`Expected focused contenteditable, got ${el?.tagName}.${el?.className}`);
      el.textContent = text;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }, nextText);
  };

  try {
    await page.goto(`${app.origin}/?lang=ja#/copy/${app.catalogId}`);
    await expect(page.getByTestId('copy-proof')).toHaveAttribute('data-copy-mode', 'spread');
    await expect(page.getByTestId('spread-slip')).toBeVisible();

    const unanchoredId = app.entryIdsByLabel['About data privacy'];
    const jaOnlyId = app.entryIdsByLabel['Archive note'];
    expect(unanchoredId).toBeTruthy();
    expect(jaOnlyId).toBeTruthy();

    // Unanchored fallback section renders the unanchored entry below the spread
    const unanchoredSec = page.getByTestId('spread-unanchored');
    await expect(unanchoredSec).toBeVisible();
    const privacyRow = page.getByTestId(`spread-unanchored-${unanchoredId}`);
    await expect(privacyRow).toBeVisible();
    await expect(privacyRow).toContainText('データの取り扱いについて');
    await assertSpreadDesignInvariants(page, '1440-unanchored-fallback');

    // Open `/` search and jump to the unanchored entry — must NOT overwrite selection back to anchoredItems[0]
    await page.evaluate(() => { (document.activeElement as HTMLElement | null)?.blur?.(); });
    await page.keyboard.press('/');
    const searchInput = page.locator('.cp-search-field');
    await expect(searchInput).toBeVisible();
    await searchInput.fill('データの取り扱い');
    await page.keyboard.press('Enter');
    await expect(searchInput).toBeHidden();

    // No floating slip/target/leader pointing at an unrelated hotspot
    await expect(page.getByTestId('spread-slip')).toHaveCount(0);
    await expect(page.getByTestId('spread-target')).toHaveCount(0);
    await expect(page.getByTestId('spread-leader')).toHaveCount(0);
    await expect(privacyRow).toHaveAttribute('data-selected', 'true');
    await expect(privacyRow.locator('.cs-unanchored-ja')).toBeFocused();
    await maybeCapture(page, 'B5-live-1440-unanchored');

    // Edit, commit, and verify persistence after reload
    const put1 = waitForPut();
    await replaceFocusedEditable('プライバシーとデータの扱い');
    await page.keyboard.press('Enter');
    await put1;

    await page.reload();
    await expect(page.getByTestId('copy-proof')).toHaveAttribute('data-copy-mode', 'spread');
    await expect(page.getByTestId(`spread-unanchored-${unanchoredId}`)).toContainText('プライバシーとデータの扱い');

    // Switch to English screenshot (en-light): "Archive note" has anchors ONLY on ja-light/ja-dark,
    // so on en-light it must appear in the unanchored fallback section and be searchable & editable.
    await page.getByTestId('spread-lang-seg').getByRole('button', { name: '英語' }).click();
    await expect(page.getByTestId('copy-spread-desk')).toHaveAttribute('data-shot-id', app.shotIds.enLight);
    const archiveRow = page.getByTestId(`spread-unanchored-${jaOnlyId}`);
    await expect(archiveRow).toBeVisible();

    await page.evaluate(() => { (document.activeElement as HTMLElement | null)?.blur?.(); });
    await page.keyboard.press('/');
    await expect(searchInput).toBeVisible();
    await searchInput.fill('Archive note');
    await page.keyboard.press('Enter');
    await expect(searchInput).toBeHidden();

    await expect(page.getByTestId('spread-slip')).toHaveCount(0);
    await expect(archiveRow).toHaveAttribute('data-selected', 'true');
    await expect(archiveRow.locator('.cs-unanchored-en')).toBeFocused();

    const put2 = waitForPut();
    await replaceFocusedEditable('Archive this note');
    await page.keyboard.press('Enter');
    await put2;

    await page.reload();
    await expect(page.getByTestId('copy-proof')).toHaveAttribute('data-copy-mode', 'spread');
    await page.getByTestId('spread-lang-seg').getByRole('button', { name: '英語' }).click();
    await expect(page.getByTestId(`spread-unanchored-${jaOnlyId}`)).toContainText('Archive this note');
  } finally {
    await context.close();
    await app.close();
  }
});

test('Gate R1 #3: toggling JA/EN language button does not steal focus into the proofing slip', async ({ browser }) => {
  // Single-shot screen: toggling JA/EN keeps the same activeShotId and mounted slip,
  // exposing the bug where activeLang in the focusRequestTick effect deps steals focus on toggle.
  const app = await startSpreadFixture(browser, { singleShot: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  const page = await context.newPage();

  try {
    await page.goto(`${app.origin}/?lang=ja#/copy/${app.catalogId}`);
    await expect(page.getByTestId('copy-proof')).toHaveAttribute('data-copy-mode', 'spread');
    await expect(page.getByTestId('spread-slip')).toBeVisible();

    // Perform a `/` search jump first so focusRequestTick > 0
    await page.keyboard.press('/');
    const searchInput = page.locator('.cp-search-field');
    await expect(searchInput).toBeVisible();
    await searchInput.fill('テーマ');
    await page.keyboard.press('Enter');
    await expect(searchInput).toBeHidden();
    await expect(page.locator('.cs-desk .cs-slip-ja')).toBeFocused();

    // Click the English toggle button in the masthead — focus must NOT be stolen into the slip
    const enBtn = page.getByTestId('spread-lang-seg').getByRole('button', { name: '英語' });
    await enBtn.click();
    await expect(enBtn).toHaveAttribute('aria-pressed', 'true');

    const activeState = await page.evaluate(() => ({
      inSlip: Boolean(document.activeElement?.closest('[data-testid="spread-slip"]')),
      isEditable: Boolean((document.activeElement as HTMLElement | null)?.isContentEditable),
    }));
    expect(activeState.inSlip, 'JA/EN toggle must not steal focus into proofing slip').toBe(false);
    expect(activeState.isEditable, 'JA/EN toggle must not steal focus into contenteditable').toBe(false);
  } finally {
    await context.close();
    await app.close();
  }
});

test('Gate R2 #1: screenshot load failure (404) falls back to editable single-column manuscript with `/` search focus, persistence, mobile layout, and variant recovery', async ({ browser }) => {
  const app = await startSpreadFixture(browser);
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  const page = await context.newPage();

  const waitForPut = () =>
    page.waitForResponse(r => r.url().includes('/changes') && r.request().method() === 'PUT' && r.status() === 200);

  const replaceFocusedEditable = async (nextText: string) => {
    await page.evaluate((text: string) => {
      const el = document.activeElement as HTMLElement | null;
      if (!el || !el.isContentEditable) throw new Error(`Expected focused contenteditable, got ${el?.tagName}.${el?.className}`);
      el.textContent = text;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }, nextText);
  };

  let failAllShots = true;
  await page.route('**/api/copy/shots/*', async route => {
    if (failAllShots || route.request().url().includes(app.shotIds.jaLight)) {
      await route.fulfill({ status: 404, contentType: 'text/plain', body: 'Not Found' });
    } else {
      await route.continue();
    }
  });

  try {
    await page.goto(`${app.origin}/?lang=ja#/copy/${app.catalogId}`);
    await expect(page.getByTestId('copy-proof')).toHaveAttribute('data-copy-mode', 'spread');

    // Quiet status notice replaces broken image frame
    const fallbackNotice = page.getByTestId('spread-shot-fallback').locator('[role="status"]');
    await expect(fallbackNotice).toBeVisible();
    await expect(fallbackNotice).toContainText('スクリーンショットを読み込めませんでした。下の原稿から編集できます。');

    // No broken slip/target/leader overlays
    await expect(page.getByTestId('spread-slip')).toHaveCount(0);
    await expect(page.getByTestId('spread-target')).toHaveCount(0);
    await expect(page.getByTestId('spread-leader')).toHaveCount(0);

    // All 10 anchored entries fall back into the quiet single-column manuscript
    const unanchoredSec = page.getByTestId('spread-unanchored');
    await expect(unanchoredSec).toBeVisible();
    await expect(unanchoredSec.locator('.cs-unanchored-item')).toHaveCount(10);

    const archiveId = app.entryIdsByLabel['Archive note'];
    expect(archiveId).toBeTruthy();
    const archiveRow = page.getByTestId(`spread-unanchored-${archiveId}`);
    await expect(archiveRow).toBeVisible();
    await expect(archiveRow).toContainText('メモをアーカイブ');
    await assertSpreadDesignInvariants(page, '1440-shot-404-fallback');

    // `/` search jump focuses the matching single-column EditableCopyLine
    await page.evaluate(() => { (document.activeElement as HTMLElement | null)?.blur?.(); });
    await page.keyboard.press('/');
    const searchInput = page.locator('.cp-search-field');
    await expect(searchInput).toBeVisible();
    await searchInput.fill('メモをアーカイブ');
    await page.keyboard.press('Enter');
    await expect(searchInput).toBeHidden();

    await expect(archiveRow).toHaveAttribute('data-selected', 'true');
    await expect(archiveRow.locator('.cs-unanchored-ja')).toBeFocused();

    // Edit, save, and verify persistence across reload while 404 still happens
    const put1 = waitForPut();
    await replaceFocusedEditable('メモをしまう');
    await page.keyboard.press('Enter');
    await put1;

    await page.reload();
    await expect(page.getByTestId('copy-proof')).toHaveAttribute('data-copy-mode', 'spread');
    await expect(page.getByTestId('spread-shot-fallback').locator('[role="status"]')).toBeVisible();
    await expect(page.getByTestId(`spread-unanchored-${archiveId}`)).toContainText('メモをしまう');

    // Mobile viewport (390px) also degrades cleanly with >=16px inputs and zero overflow
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByTestId('copy-spread-mobile')).toBeVisible();
    await expect(page.getByTestId('spread-shot-fallback').locator('[role="status"]')).toBeVisible();
    await expect(page.getByTestId('spread-unanchored').locator('.cs-unanchored-item')).toHaveCount(10);
    await expect(page.getByTestId(`spread-unanchored-${archiveId}`)).toContainText('メモをしまう');
    await assertSpreadDesignInvariants(page, '390-shot-404-fallback', { narrow: true });

    // Switching to another working variant (English shot) resets shotLoadFailed and restores spread UI
    await page.setViewportSize({ width: 1440, height: 900 });
    failAllShots = false;
    await page.getByTestId('spread-lang-seg').getByRole('button', { name: '英語' }).click();
    await expect(page.getByTestId('spread-shot-fallback')).toHaveCount(0);
    await expect(page.getByTestId('copy-spread-desk')).toBeVisible();
    await expect(page.getByTestId('copy-spread-desk')).toHaveAttribute('data-shot-id', app.shotIds.enLight);
    await expect(page.getByTestId('spread-slip')).toBeVisible();
  } finally {
    await context.close();
    await app.close();
  }
});
