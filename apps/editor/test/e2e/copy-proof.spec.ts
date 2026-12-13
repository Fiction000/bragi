// PR-6a E2E: Direction A "proof sheet" UI (full-width shell, sidebar entry, borderless manuscript,
// type-number pins, progressive disclosure margin notes, blocking placeholder guard, English sub-lines,
// autosave persistence, 1-click confirm sheet, PR & snapshot webhook submit, design invariants).
import { test, expect, type Browser, type Page } from '@playwright/test';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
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
import { extractShotRect, type CopyEntry, type CopyEntryMetaRow } from '../../src/copy-client';

const execFileAsync = promisify(execFile);
const FIXTURE_XCSTRINGS = path.resolve(import.meta.dirname, '../../../../packages/store/test/fixtures/copy/sample-app.xcstrings');
const COPY_CSS_PATH = path.resolve(import.meta.dirname, '../../src/copy-proof.css');
const EVIDENCE_DIR = process.env.BRAGI_EVIDENCE_DIR;

interface SyntheticShotRect {
  label: string;
  group: string;
  rect: [number, number, number, number];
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

/** Generates a synthetic mobile settings screenshot PNG in-test using Playwright and measures exact text rects. */
async function renderSyntheticShot(
  browser: Browser,
  theme: 'light' | 'dark',
): Promise<{ png: Buffer; rects: SyntheticShotRect[] }> {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 780 }, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  const bg = theme === 'dark' ? '#161618' : '#F7F5F0';
  const card = theme === 'dark' ? '#222226' : '#FFFFFF';
  const fg = theme === 'dark' ? '#ECE8E1' : '#1D1B18';
  const muted = theme === 'dark' ? '#9C968D' : '#6A655D';
  const rule = theme === 'dark' ? '#34343A' : '#E3DDD2';

  await page.setContent(`<!DOCTYPE html>
  <html lang="ja"><head><meta charset="utf-8"><style>
    * { box-sizing: border-box; }
    body { margin: 0; width: 390px; height: 780px; background: ${bg}; color: ${fg}; font-family: -apple-system, 'Hiragino Sans', sans-serif; padding: 28px 20px; }
    .status { display: flex; justify-content: space-between; font-size: 13px; color: ${muted}; margin-bottom: 24px; }
    h1 { margin: 0; font-size: 28px; font-weight: 700; display: inline-block; }
    .sub { margin: 6px 0 24px; font-size: 13px; color: ${muted}; display: inline-block; }
    .sec { margin-top: 22px; }
    .sec-title { font-size: 13px; font-weight: 600; color: ${muted}; margin-bottom: 8px; display: inline-block; }
    .card { background: ${card}; border: 1px solid ${rule}; border-radius: 12px; padding: 0 16px; }
    .row { display: flex; justify-content: space-between; align-items: center; padding: 14px 0; border-bottom: 1px solid ${rule}; font-size: 15px; }
    .row:last-child { border-bottom: 0; }
    .val { color: ${muted}; font-size: 14px; }
    .pill { border: 1px solid ${rule}; border-radius: 6px; padding: 4px 12px; font-size: 14px; }
  </style></head><body>
    <div class="status"><span>9:41</span><span>5G</span></div>
    <div><h1 data-key="Settings">設定</h1></div>
    <div><span class="sub" data-key="Start Session">セッションを始める</span></div>
    <div class="sec">
      <div><span class="sec-title" data-key="Font Size">文字サイズ</span></div>
      <div class="card">
        <div class="row"><span data-key="Theme">テーマ</span><span class="val">ライト</span></div>
        <div class="row"><span data-key="Save">保存</span><span class="pill" data-key="Cancel">キャンセル</span></div>
        <div class="row"><span data-key="Step %lld of 4">ステップ 1 / 4</span></div>
      </div>
    </div>
    <div class="sec">
      <div><span class="sec-title" data-key="Reading Reminder">通知リマインダー</span></div>
      <div class="card">
        <div class="row"><span data-key="Archive note">メモをアーカイブ</span></div>
        <div class="row"><span data-key="%lld items · %@">1件・52 KB</span></div>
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

  const rects = await page.evaluate((gMap: Record<string, string>) => {
    const out: SyntheticShotRect[] = [];
    for (const el of document.querySelectorAll<HTMLElement>('[data-key]')) {
      const key = el.dataset.key!;
      const r = el.getBoundingClientRect();
      out.push({
        label: key,
        group: gMap[key] ?? '設定',
        rect: [
          Number((r.left / 390).toFixed(4)),
          Number((r.top / 780).toFixed(4)),
          Number((r.width / 390).toFixed(4)),
          Number((r.height / 780).toFixed(4)),
        ],
      });
    }
    return out;
  }, groupMap);

  const png = await page.screenshot({ type: 'png' });
  await ctx.close();
  return { png, rects };
}

interface CopyFixture {
  origin: string;
  catalogId: string;
  snapshotCatalogId: string;
  ghCalls: { args: string[]; input?: string }[];
  shotId: string;
  close: () => Promise<void>;
}

async function startCopyFixture(browser: Browser, { withCatalog = true } = {}): Promise<CopyFixture> {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-copy-proof-')));
  const vault = path.join(tmp, 'vault');
  const draftsRoot = path.join(tmp, 'drafts');
  const storeDir = path.join(tmp, 'state');
  const worktreeBaseDir = path.join(tmp, 'worktrees');
  const repoDir = path.join(tmp, 'sample-repo');
  const remoteDir = path.join(tmp, 'remote.git');
  const shotsDir = path.join(repoDir, 'docs', 'copy-shots');

  await mkdir(vault, { recursive: true });
  await mkdir(draftsRoot, { recursive: true });
  await writeFile(path.join(vault, 'article.md'), '# サンプル記事\n\n本文です。\n');

  const { png: shotPng, rects } = await renderSyntheticShot(browser, 'light');
  await mkdir(shotsDir, { recursive: true });
  await mkdir(path.join(repoDir, 'App'), { recursive: true });
  const baseXcstrings = JSON.parse(await readFile(FIXTURE_XCSTRINGS, 'utf8'));
  // Add a primary-locale plural-only entry (ja.plural.other without ja.unit, e.g. "%lld books")
  baseXcstrings.strings['%lld books'] = {
    localizations: {
      en: {
        variations: {
          plural: {
            one: { stringUnit: { state: 'translated', value: '%lld book' } },
            other: { stringUnit: { state: 'translated', value: '%lld books' } },
          },
        },
      },
      ja: {
        variations: {
          plural: {
            other: { stringUnit: { state: 'translated', value: '%lld冊' } },
          },
        },
      },
    },
  };
  await writeFile(path.join(repoDir, 'App', 'Localizable.xcstrings'), JSON.stringify(baseXcstrings, null, 2) + '\n');
  await writeFile(path.join(shotsDir, 'settings@ja-light.png'), shotPng);

  await mkdir(remoteDir, { recursive: true });
  await git(remoteDir, ['init', '--bare', '--initial-branch=main']);
  await git(repoDir, ['init', '--initial-branch=main']);
  await git(repoDir, ['config', 'user.name', 'Test Author']);
  await git(repoDir, ['config', 'user.email', 'test@example.com']);
  await git(repoDir, ['config', 'commit.gpgsign', 'false']);
  await git(repoDir, ['config', 'core.autocrlf', 'false']);
  await git(repoDir, ['add', 'App/Localizable.xcstrings', 'docs/copy-shots/settings@ja-light.png']);
  await git(repoDir, ['commit', '-m', 'Initial synthetic copy catalog']);
  await git(repoDir, ['remote', 'add', 'origin', remoteDir]);
  await git(repoDir, ['push', '-u', 'origin', 'main']);

  const ghCalls: { args: string[]; input?: string }[] = [];
  const execGh = async (args: string[], opts?: { input?: string }) => {
    ghCalls.push({ args, input: opts?.input });
    return { code: 0, stdout: 'https://github.com/example-org/sample-app/pull/202\n', stderr: '' };
  };

  const mcpToken = randomBytes(24).toString('base64url');
  const copySources = withCatalog
    ? [{
        id: 'sample-app',
        label: 'サンプル アプリ',
        adapter: 'xcstrings',
        repo: repoDir,
        files: ['App/Localizable.xcstrings'],
        screenshots: 'docs/copy-shots',
        locales: ['ja', 'en'],
        github: { owner: 'example-org', repo: 'sample-app', base: 'main' },
      }]
    : [];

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
    copySources,
    copyWorktreeBaseDir: worktreeBaseDir,
    copyExecGh: execGh,
    mcpToken,
  });

  const port = (server.address() as { port: number }).port;
  const origin = `http://127.0.0.1:${port}`;
  const catalogId = deriveCatalogId('sample-app', 'App/Localizable.xcstrings');
  const shotSha = sha256Hex(shotPng);
  const shotId = `shot_${shotSha.slice(0, 16)}`;
  let snapshotCatalogId = '';

  if (withCatalog) {
    // Trigger store creation, then register synthetic screenshot + entry rects
    const catRes = await (await fetch(`${origin}/api/copy/catalogs/${catalogId}`)).json();
    const wsKey = workspaceKeyFor(vault);
    const store = openStore({ stateDir: storeDir, workspaceKey: wsKey });
    try {
      upsertCopyShot(store, {
        shot_id: shotId,
        catalog_id: catalogId,
        origin: 'repo',
        rel_path: 'settings@ja-light.png',
        mime: 'image/png',
        byte_size: shotPng.byteLength,
        sha256: shotSha,
      });
    } finally {
      store.close();
    }

    for (const r of rects) {
      const entry = catRes.catalog.entries.find((e: { label: string }) => e.label === r.label);
      if (!entry) continue;
      const metaPut = await fetch(`${origin}/api/copy/catalogs/${catalogId}/meta/${entry.id}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', origin },
        body: JSON.stringify({
          group_id: r.group,
          shot_id: shotId,
          shot_rect_json: JSON.stringify({ [shotId]: { rect: r.rect } }),
          ...(r.label === 'Save' ? { max_chars_json: JSON.stringify({ ja: 4 }) } : {}),
        }),
      });
      if (metaPut.status !== 200) throw new Error(`meta PUT failed for ${r.label}: ${metaPut.status}`);
    }

    // Submit a synthetic snapshot catalog with placeholder sample values to test webhook flow + sample tokens
    const snapRes = await fetch(`${origin}/api/copy/snapshots`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin,
        authorization: `Bearer ${mcpToken}`,
      },
      body: JSON.stringify({
        source_key: 'sample-web',
        repo_sha: 'abc1234def5678',
        author_agent: 'e2e-agent',
        idempotency_key: 'e2e-snap-1',
        catalog: {
          schema: 'bragi.copy-catalog/1',
          label: 'サンプル サイト',
          adapter: 'snapshot',
          source_language: 'ja',
          locales: ['ja'],
          base: {
            kind: 'snapshot',
            snapshot_id: '',
            repo_sha: 'abc1234def5678',
            submitted_by: 'e2e-agent',
            submitted_at: '2026-12-12T00:00:00Z',
          },
          groups: [{ id: 'top', label: 'トップ', order: 0 }],
          entries: [
            {
              label: 'トップ・文字サイズ表示',
              group: 'top',
              locales: { ja: { unit: { value: '%lldpt', state: null, pointer: '' }, pointer: '' } },
              placeholders: [{ token: '%lld', position: 1, type: 'int', syntax: 'printf', sample: '20' }],
              sourceRef: {
                kind: 'code',
                file: 'src/pages/index.astro',
                line: 12,
                column: 10,
                end_line: 12,
                end_column: 20,
                literal_hash: sha256Hex('%lldpt'),
                context_before: '<span>',
                context_after: '</span>',
                quote: 'jsx_text',
              },
            },
          ],
        },
      }),
    });
    const snapJson = await snapRes.json();
    if (snapRes.status !== 200) throw new Error(`snapshot POST failed: ${snapRes.status} ${JSON.stringify(snapJson)}`);
    snapshotCatalogId = snapJson.catalog_id;
  }

  return {
    origin,
    catalogId,
    snapshotCatalogId,
    ghCalls,
    shotId,
    close: async () => {
      await new Promise<void>(resolve => server.close(() => resolve()));
      await rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    },
  };
}

async function assertDesignInvariants(page: Page, label: string, { allowSearchInput = false } = {}) {
  const report = await page.evaluate((allowInput) => {
    const inputs = allowInput ? 0 : document.querySelectorAll('input, textarea, select').length;
    const overflow = document.documentElement.scrollWidth - window.innerWidth;
    const jpRe = /[\u3040-\u30ff\u4e00-\u9fff]/;
    const badAlign: string[] = [];
    const badBorders: string[] = [];
    const badMiddleDots: string[] = [];

    for (const el of document.querySelectorAll<HTMLElement>('.cp-root *, dialog.copy-confirm *')) {
      const s = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      if (s.display === 'none' || s.visibility === 'hidden' || r.width <= 0 || r.height <= 0) continue;

      // Left accent bar check (skip 1px full-box borders where all 4 sides are equal 1px)
      const bl = parseFloat(s.borderLeftWidth);
      const br = parseFloat(s.borderRightWidth);
      const bt = parseFloat(s.borderTopWidth);
      const bb = parseFloat(s.borderBottomWidth);
      if (bl > 0 && !(bl === br && bl === bt && bl === bb)) {
        badBorders.push(`left:${el.className || el.tagName}(${bl}px)`);
      }
      if (bt > 0 && bb === 0 && bl === 0 && br === 0) {
        badBorders.push(`top:${el.className || el.tagName}(${bt}px)`);
      }

      // Check direct text nodes for centered/right-aligned Japanese or 2+ middle-dot UI chrome
      let directText = '';
      for (const n of el.childNodes) {
        if (n.nodeType === Node.TEXT_NODE) directText += n.textContent ?? '';
      }
      const trimmed = directText.trim();
      if (trimmed) {
        if (jpRe.test(trimmed) && ['center', 'right', 'end'].includes(s.textAlign)) {
          badAlign.push(`${el.className || el.tagName}:${s.textAlign}:"${trimmed.slice(0, 20)}"`);
        }
        // UI chrome elements (outside actual copy content) must not concatenate metadata with 2+ middle dots
        if (!el.closest('.cp-now, .cp-was, .cp-en-now, .cp-changes-now')) {
          const dots = (trimmed.match(/[·・]/g) ?? []).length;
          if (dots >= 2) badMiddleDots.push(`${el.className || el.tagName}:"${trimmed.slice(0, 40)}"`);
        }
      }
    }

    const badNoteOverlaps: string[] = [];
    const noteRects = [...document.querySelectorAll<HTMLElement>('.cp-note-stack')]
      .map(el => ({ id: el.dataset.testid ?? '', r: el.getBoundingClientRect() }))
      .filter(x => x.r.width > 0 && x.r.height > 0)
      .sort((a, b) => a.r.top - b.r.top);
    for (let i = 1; i < noteRects.length; i++) {
      const prev = noteRects[i - 1], cur = noteRects[i];
      if (prev.r.bottom > cur.r.top + 1 && Math.abs(prev.r.left - cur.r.left) < 40) {
        badNoteOverlaps.push(`${prev.id} overlaps ${cur.id}`);
      }
    }

    return { inputs, overflow, badAlign, badBorders, badMiddleDots, badNoteOverlaps };
  }, allowSearchInput);

  expect(report.inputs, `${label}: zero box inputs`).toBe(0);
  expect(report.overflow, `${label}: no horizontal overflow`).toBeLessThanOrEqual(0);
  expect(report.badAlign, `${label}: no centered/right Japanese text`).toEqual([]);
  expect(report.badBorders, `${label}: no left/top accent bars`).toEqual([]);
  expect(report.badMiddleDots, `${label}: no 2+ middle-dot chrome strings`).toEqual([]);
  expect(report.badNoteOverlaps, `${label}: no overlapping margin notes`).toEqual([]);
}

test('static CSS contract: copy-proof.css satisfies all §7.10 design invariants', async () => {
  const raw = await readFile(COPY_CSS_PATH, 'utf8');
  const css = raw.replace(/\/\*[\s\S]*?\*\//g, '');
  expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  expect(css).not.toMatch(/\brgba?\s*\(/i);
  expect(css).not.toMatch(/\bhsla?\s*\(/i);
  expect(css).not.toMatch(/\b(?:border-left|border-inline-start)\b/i);
  expect(css).not.toMatch(/\b(?:border-top|border-block-start)\b/i);
  expect(css).not.toMatch(/transition(?:-property)?\s*:[^;}]*\ball\b/i);
  expect(css).not.toMatch(/999px/);
  expect(css).not.toMatch(/text-align\s*:\s*(?:center|right|end)/i);
  expect(css).not.toMatch(/var\(--shadow-md\)/);
});

test('sidebar offers the demo without registering a catalog', async ({ browser, page }) => {
  const app = await startCopyFixture(browser, { withCatalog: false });
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${app.origin}/?lang=ja`);
    await page.getByTestId('side-library-toggle').click();
    await expect(page.locator('#side-group-copy')).toBeVisible();
    await expect(page.locator('a[data-copy-catalog]')).toHaveCount(0);
    await page.getByRole('link', { name: '画面の文言を試しに直す' }).click();
    await expect(page.getByTestId('spread-target')).toBeVisible();
  } finally {
    await app.close();
  }
});

test('Direction A proof sheet: full workflow, progressive disclosure, blocking guard, English persistence, confirm sheet, PR submit, and evidence captures', async ({ browser }) => {
  const app = await startCopyFixture(browser);
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  const page = await context.newPage();

  try {
    // 1. Sidebar entry shows "画面の文言" inside ライブラリ with catalog label + count, clicking opens full-width CopyProof
    await page.goto(`${app.origin}/?lang=ja&mode=proof`);
    await page.getByTestId('side-library-toggle').click();
    await expect(page.locator('#side-group-copy')).toHaveText('画面の文言');
    const sideLink = page.locator(`a[data-copy-catalog="${app.catalogId}"]`);
    await expect(sideLink).toContainText('サンプル アプリ');
    await sideLink.click();

    await expect(page.getByTestId('copy-proof')).toBeVisible();
    await expect(page.locator('.shell')).toBeHidden();

    // Wait for fonts and screenshot image to finish loading
    await page.evaluate(() => document.fonts.ready);
    const imgLoaded = await page.locator('.cp-stage .cp-shot img').evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0);
    expect(imgLoaded, 'synthetic screenshot loaded from /api/copy/shots/:id').toBe(true);

    // 2. Pin count matches manuscript line count 1-to-1; progressive disclosure omits keys/char counts from DOM at rest
    const pinCount = await page.locator('.cp-stage .cp-pin').count();
    const lineCount = await page.locator('.cp-ms .cp-line').count();
    expect(pinCount).toBe(10);
    expect(lineCount).toBe(10);
    await expect(page.locator('.cp-note-stack')).toHaveCount(0);
    await expect(page.locator('.cp-note-key')).toHaveCount(0);

    // Design invariants at 1440 light
    await assertDesignInvariants(page, '1440-light-initial');

    // 3. Edit an entry ("Start Session") and trigger MAX_CHARS soft warning on "Save" (limit 4)
    const replaceEditable = async (loc: ReturnType<Page['locator']>, nextText: string) => {
      await loc.click();
      await loc.evaluate((el: HTMLElement, text: string) => {
        el.textContent = text;
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }, nextText);
      await page.keyboard.press('Enter');
    };

    const waitForChangePut = () =>
      page.waitForResponse(r => r.url().includes('/changes') && r.request().method() === 'PUT' && r.status() === 200);

    const startEditable = page.getByRole('textbox', { name: 'Start Session', exact: true });
    const startLine = startEditable.locator('xpath=ancestor::div[contains(@class, "cp-line")]');
    await startEditable.click();
    // Focused line mounts margin note with key + char count
    await expect(startLine.locator('.cp-note-stack')).toHaveCount(1);
    await expect(startLine.locator('.cp-note-key')).toHaveText('Start Session');

    const startPut = waitForChangePut();
    await replaceEditable(startEditable, 'セッションを今すぐ開始');
    await startPut;
    await expect(startLine).toHaveClass(/is-changed/);
    await expect(startLine.locator('.cp-was')).toContainText('セッションを始める');

    // Trigger soft warning on "Save" (maxChars: 4)
    const saveEditable = page.getByRole('textbox', { name: 'Save', exact: true });
    const saveLine = saveEditable.locator('xpath=ancestor::div[contains(@class, "cp-line")]');
    const savePut = waitForChangePut();
    await replaceEditable(saveEditable, '変更をすべて保存する');
    await savePut;
    await expect(saveLine.locator('.cp-note.is-warn')).toBeVisible();

    // Focus another line so margin key+count is shown nicely for A1 screenshot
    const reminderEditable = page.getByRole('textbox', { name: 'Reading Reminder', exact: true });
    const reminderLine = reminderEditable.locator('xpath=ancestor::div[contains(@class, "cp-line")]');
    await reminderEditable.click();
    await expect(reminderLine.locator('.cp-note-key')).toHaveText('Reading Reminder');

    await assertDesignInvariants(page, '1440-light-edited');
    if (EVIDENCE_DIR) {
      await mkdir(EVIDENCE_DIR, { recursive: true });
      await page.screenshot({ path: path.join(EVIDENCE_DIR, 'pr6a-1440-light.png') });
    }

    // 4. Blocking placeholder guard: remove 2nd placeholder (%2$@) from "%lld items · %@"
    const phEditable = page.getByRole('textbox', { name: '%lld items · %@', exact: true });
    const phLine = phEditable.locator('xpath=ancestor::div[contains(@class, "cp-line")]');
    const phPut = waitForChangePut();
    await phEditable.click();
    await phEditable.evaluate((el: HTMLElement) => {
      el.textContent = '%1$lld件をダウンロード済み';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await phPut;

    await expect(phLine).toHaveClass(/is-blocked/);
    await expect(phLine.locator('.cp-note.is-block').first()).toBeVisible();
    await expect(page.locator('header.cp-mast .cp-mast-primary')).toBeDisabled();
    await expect(page.getByTestId('copy-count')).toContainText('1 件は直すまで確定できません');

    // Dark mode capture with blocking state (matches A2)
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--paper').trim())).toBe('#1B1815');
    await assertDesignInvariants(page, '1440-dark-blocking');
    if (EVIDENCE_DIR) {
      await page.screenshot({ path: path.join(EVIDENCE_DIR, 'pr6a-1440-dark.png') });
    }

    // Click "元に戻す" -> restores entry, clears blocking, re-enables primary CTA
    const revertDel = page.waitForResponse(r => r.url().includes('/changes/') && r.request().method() === 'DELETE' && r.status() === 200);
    await phLine.locator('.cp-note.is-block button', { hasText: '元に戻す' }).first().click();
    await revertDel;
    await expect(phLine).not.toHaveClass(/is-blocked/);
    await expect(page.locator('header.cp-mast .cp-mast-primary')).toBeEnabled();

    // Switch back to light mode
    await page.emulateMedia({ colorScheme: 'light' });
    await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--paper').trim())).toBe('#F6F3EC');

    // 5. Narrow 390px viewport check & screenshot (matches A3)
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator('.cp-dock')).toBeVisible();
    await startEditable.click();
    await expect(startLine.locator('.cp-note-key')).toBeVisible();
    const narrowFontSize = await startEditable.evaluate(el => parseFloat(getComputedStyle(el).fontSize));
    expect(narrowFontSize, '390px editable text font-size >= 16px').toBeGreaterThanOrEqual(16);
    await assertDesignInvariants(page, '390-light');
    if (EVIDENCE_DIR) {
      await page.screenshot({ path: path.join(EVIDENCE_DIR, 'pr6a-390-light.png') });
    }

    // Back to 1440px
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect(page.locator('header.cp-mast')).toBeVisible();

    // 6. "英語を添える" toggle, edit English, reload page to prove autosave persistence
    const enToggle = page.locator('header.cp-mast .cp-mast-chip');
    await enToggle.click();
    await expect(enToggle).toHaveAttribute('aria-pressed', 'true');
    const startEnEditable = startLine.locator('.cp-en-now').first();
    await expect(startEnEditable).toBeVisible();
    const enPut = waitForChangePut();
    await replaceEditable(startEnEditable, 'Begin Session');
    await enPut;

    // Reload and verify both Japanese and English edits persisted
    await page.reload();
    await expect(page.getByTestId('copy-proof')).toBeVisible();
    await expect(page.getByRole('textbox', { name: 'Start Session', exact: true })).toHaveText('セッションを今すぐ開始');
    await page.locator('header.cp-mast .cp-mast-chip').click();
    await expect(page.locator('.cp-en-now').filter({ hasText: 'Begin Session' })).toBeVisible();

    // 7. `/` search jump overlay finds off-screen entry and jumps to `~`
    await page.locator('header.cp-mast .cp-mast-title').click();
    await page.keyboard.press('/');
    await expect(page.locator('.cp-search-panel')).toBeVisible();
    await page.locator('.cp-search-field').fill('tilde~key');
    await page.locator('.cp-search-item').first().click();
    await expect(page.locator('.cp-search-panel')).toHaveCount(0);
    await expect(page.locator('.cp-proof')).toHaveClass(/is-unscreened/);
    // Return to settings screen via inline switcher
    await page.locator('.cp-screens a', { hasText: '設定' }).click();
    await expect(page.locator('.cp-proof')).not.toHaveClass(/is-unscreened/);

    // 8. 1-click confirm sheet (C1): initial focus = "やめる", details closed, opaque surface, no shadow, submit PR completes
    await page.locator('header.cp-mast .cp-mast-primary').click();
    const dialog = page.locator('dialog.copy-confirm[open]');
    await expect(dialog).toBeVisible();
    const dialogStyles = await dialog.evaluate(el => {
      const s = getComputedStyle(el);
      const probe = document.createElement('i');
      probe.style.backgroundColor = 'var(--surface)';
      document.body.append(probe);
      const expectedSurface = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return {
        opacity: s.opacity,
        animationName: s.animationName,
        backgroundColor: s.backgroundColor,
        expectedSurface,
        boxShadow: s.boxShadow,
        borderTopWidth: s.borderTopWidth,
      };
    });
    expect(dialogStyles.opacity, 'confirm sheet must be 100% opaque immediately').toBe('1');
    expect(dialogStyles.animationName, 'confirm sheet must not fade from opacity 0').toBe('none');
    expect(dialogStyles.backgroundColor, 'confirm sheet background must match opaque var(--surface)').toBe(dialogStyles.expectedSurface);
    expect(dialogStyles.backgroundColor).toMatch(/^rgb\(\d+,\s*\d+,\s*\d+\)$/);
    expect(dialogStyles.boxShadow).toBe('none');
    expect(dialogStyles.borderTopWidth).toBe('1px');

    const activeText = await page.evaluate(() => document.activeElement?.textContent?.trim());
    expect(activeText).toBe('やめる');
    await expect(dialog.locator('details')).not.toHaveAttribute('open', '');
    await assertDesignInvariants(page, '1440-light-confirm');

    if (EVIDENCE_DIR) {
      await page.screenshot({ path: path.join(EVIDENCE_DIR, 'pr6a-confirm-1440-light.png') });
    }

    // Confirm -> POST /submit -> stubbed PR created
    await dialog.locator('button.btn-ink').click();
    await expect(dialog).toHaveCount(0);
    await expect(page.locator('.cp-banner')).toContainText('PR を作成しました');
    expect(app.ghCalls.length).toBeGreaterThanOrEqual(1);

    // 9. Snapshot catalog: sample placeholder rendered as non-editable token, webhook submit button label & completion
    await page.goto(`${app.origin}/?lang=ja#/copy/${app.snapshotCatalogId}`);
    await expect(page.getByTestId('copy-proof')).toBeVisible();
    const sampleToken = page.locator('.cp-now .cp-ph').first();
    await expect(sampleToken).toHaveText('20');
    await expect(sampleToken).toHaveAttribute('contenteditable', 'false');
    await expect(page.locator('header.cp-mast .cp-mast-primary')).toHaveText('確定してエージェントに送る');

    // Edit text keeping placeholder intact, then submit via webhook
    const snapEditable = page.locator('.cp-now').first();
    const snapPut = waitForChangePut();
    await snapEditable.click();
    await page.keyboard.press('End');
    await page.keyboard.type(' (大)');
    await page.keyboard.press('Enter');
    await snapPut;

    await page.locator('header.cp-mast .cp-mast-primary').click();
    const snapDialog = page.locator('dialog.copy-confirm[open]');
    await expect(snapDialog).toBeVisible();
    await expect(snapDialog.locator('button.btn-ink')).toHaveText('エージェントに送る（1 件）');
    await snapDialog.locator('button.btn-ink').click();
    await expect(snapDialog).toHaveCount(0);
    await expect(page.locator('.cp-banner')).toContainText('エージェントに送りました');
  } finally {
    await context.close();
    await app.close();
  }
});

test('regression [Visual #1]: confirm sheet renders immediately at opacity 1 with opaque surface background', async ({ browser, page }) => {
  const app = await startCopyFixture(browser);
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${app.origin}/?lang=ja&mode=proof#/copy/${app.catalogId}`);
    await expect(page.getByTestId('copy-proof')).toBeVisible();

    const putDone = page.waitForResponse(r => r.url().includes('/changes') && r.request().method() === 'PUT' && r.status() === 200);
    const startEditable = page.getByRole('textbox', { name: 'Start Session', exact: true });
    await startEditable.click();
    await startEditable.evaluate((el: HTMLElement) => {
      el.textContent = 'セッションを今すぐ開始';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.keyboard.press('Enter');
    await putDone;

    // Install a MutationObserver before clicking so we sample the dialog on the very first frame it opens
    await page.evaluate(() => {
      (window as unknown as Record<string, unknown>).__firstConfirmSample = null;
      const obs = new MutationObserver(() => {
        const d = document.querySelector<HTMLElement>('dialog.copy-confirm[open]');
        if (d) {
          const s = getComputedStyle(d);
          (window as unknown as Record<string, unknown>).__firstConfirmSample = {
            opacity: s.opacity,
            animationName: s.animationName,
            backgroundColor: s.backgroundColor,
            boxShadow: s.boxShadow,
            borderTopWidth: s.borderTopWidth,
          };
          obs.disconnect();
        }
      });
      obs.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['open'] });
    });

    await page.locator('header.cp-mast .cp-mast-primary').click();
    const dialog = page.locator('dialog.copy-confirm[open]');
    await expect(dialog).toBeVisible();

    const sample = await page.evaluate(() => {
      const first = (window as unknown as Record<string, unknown>).__firstConfirmSample as Record<string, string> | null;
      const d = document.querySelector<HTMLElement>('dialog.copy-confirm[open]')!;
      const cur = getComputedStyle(d);
      const probe = document.createElement('i');
      probe.style.backgroundColor = 'var(--surface)';
      document.body.append(probe);
      const surface = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return {
        first,
        cur: {
          opacity: cur.opacity,
          animationName: cur.animationName,
          backgroundColor: cur.backgroundColor,
          boxShadow: cur.boxShadow,
          borderTopWidth: cur.borderTopWidth,
        },
        surface,
      };
    });

    expect(sample.first, 'MutationObserver must capture first open frame of confirm dialog').not.toBeNull();
    expect(sample.first!.opacity, 'first-frame opacity must be 1').toBe('1');
    expect(sample.cur.opacity, 'current opacity must be 1').toBe('1');
    expect(sample.cur.animationName, 'confirm dialog must not animate opacity from 0').toBe('none');
    expect(sample.cur.backgroundColor).toBe(sample.surface);
    expect(sample.cur.backgroundColor).toMatch(/^rgb\(\d+,\s*\d+,\s*\d+\)$/);
    expect(sample.cur.boxShadow).toBe('none');
    expect(sample.cur.borderTopWidth).toBe('1px');
  } finally {
    await app.close();
  }
});

test('regression [Gate Logic #1]: delayed PUT followed by immediate DELETE serializes per-key so server stays clean', async ({ browser, page }) => {
  const app = await startCopyFixture(browser);
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${app.origin}/?lang=ja&mode=proof#/copy/${app.catalogId}`);
    await expect(page.getByTestId('copy-proof')).toBeVisible();

    const events: string[] = [];
    let releasePut!: () => void;
    const putGate = new Promise<void>(resolve => { releasePut = resolve; });
    let markPutArrived!: () => void;
    const putArrived = new Promise<void>(resolve => { markPutArrived = resolve; });

    await page.route('**/api/copy/catalogs/*/changes', async route => {
      if (route.request().method() === 'PUT') {
        events.push('put:start');
        markPutArrived();
        await putGate;
        await route.continue();
        events.push('put:end');
        return;
      }
      await route.continue();
    });
    await page.route('**/api/copy/catalogs/*/changes/*', async route => {
      if (route.request().method() === 'DELETE') {
        events.push('delete:start');
      }
      await route.continue();
    });

    const startEditable = page.getByRole('textbox', { name: 'Start Session', exact: true });
    const startLine = startEditable.locator('xpath=ancestor::div[contains(@class, "cp-line")]');
    await startEditable.click();
    await startEditable.evaluate((el: HTMLElement) => {
      el.textContent = '遅延保存テスト';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.keyboard.press('Enter');
    await putArrived;

    // While PUT is still in-flight, click "元に戻す" -> must wait for PUT before issuing DELETE
    await startEditable.click();
    const deleteResPromise = page.waitForResponse(r => r.url().includes('/changes/') && r.request().method() === 'DELETE' && r.status() === 200);
    await startLine.locator('.cp-note button', { hasText: '元に戻す' }).click();

    // Give microtasks/event loop a chance: DELETE must NOT have been sent while PUT is still held
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
    expect(events, 'DELETE must not start before in-flight PUT completes').toEqual(['put:start']);

    // Release PUT -> PUT finishes, then DELETE runs and succeeds
    releasePut();
    await deleteResPromise;
    expect(events).toEqual(['put:start', 'put:end', 'delete:start']);

    // Authoritative server state must have 0 changes
    const catAfter = await (await fetch(`${app.origin}/api/copy/catalogs/${app.catalogId}`)).json();
    expect(catAfter.changes).toHaveLength(0);
  } finally {
    await app.close();
  }
});

test('regression [Gate Logic #2]: failed save blocks confirm sheet and back navigation, clears saving, supports retry and discard', async ({ browser, page }) => {
  const app = await startCopyFixture(browser);
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${app.origin}/?lang=ja&mode=proof#/copy/${app.catalogId}`);
    await expect(page.getByTestId('copy-proof')).toBeVisible();

    let failMode: 'none' | '500' | '409' = '500';
    let planCalled = 0;

    await page.route('**/api/copy/catalogs/*/changes', async route => {
      if (route.request().method() === 'PUT' && failMode !== 'none') {
        const status = failMode === '409' ? 409 : 500;
        await route.fulfill({
          status,
          contentType: 'application/json',
          body: JSON.stringify({ error: status === 409 ? 'stale' : 'save failed' }),
        });
        return;
      }
      await route.continue();
    });
    await page.route('**/api/copy/catalogs/*/plan', async route => {
      planCalled += 1;
      await route.continue();
    });

    const startEditable = page.getByRole('textbox', { name: 'Start Session', exact: true });
    const startLine = startEditable.locator('xpath=ancestor::div[contains(@class, "cp-line")]');
    const failedPut = page.waitForResponse(r => r.url().includes('/changes') && r.request().method() === 'PUT' && r.status() === 500);
    await startEditable.click();
    await startEditable.evaluate((el: HTMLElement) => {
      el.textContent = '保存失敗テスト';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.keyboard.press('Enter');
    await failedPut;

    await expect(page.locator('.cp-banner.is-error')).toBeVisible();
    await expect(startLine).not.toHaveAttribute('data-saving', 'true');

    // Attempt to open confirm sheet -> MUST be blocked (no /plan call, no dialog)
    await page.locator('header.cp-mast .cp-mast-primary').click();
    await expect(page.locator('dialog.copy-confirm[open]')).toHaveCount(0);
    expect(planCalled, '/plan must not be called when save failed').toBe(0);

    // Attempt to click "戻る" -> MUST stay on CopyProof and show save failure options
    await page.locator('header.cp-mast .cp-mast-back').click();
    await expect(page.getByTestId('copy-proof')).toBeVisible();
    await expect(page.locator('.cp-banner.is-error')).toBeVisible();
    await expect(page.locator('.cp-banner.is-error button', { hasText: '再試行' })).toBeVisible();
    await expect(page.locator('.cp-banner.is-error button', { hasText: '破棄して戻る' })).toBeVisible();

    // Retry once server recovers -> PUT succeeds, banner clears, confirm sheet can now open
    failMode = 'none';
    const retryPut = page.waitForResponse(r => r.url().includes('/changes') && r.request().method() === 'PUT' && r.status() === 200);
    await page.locator('.cp-banner.is-error button', { hasText: '再試行' }).click();
    await retryPut;
    await expect(page.locator('.cp-banner.is-error')).toHaveCount(0);

    await page.locator('header.cp-mast .cp-mast-primary').click();
    await expect(page.locator('dialog.copy-confirm[open]')).toBeVisible();
    await page.locator('dialog.copy-confirm[open] button.btn-secondary').click();
    await expect(page.locator('dialog.copy-confirm[open]')).toHaveCount(0);

    // Now test 409 error -> blocks back -> explicit "破棄して戻る" navigates back
    failMode = '409';
    const themeEditable = page.getByRole('textbox', { name: 'Theme', exact: true });
    const themeLine = themeEditable.locator('xpath=ancestor::div[contains(@class, "cp-line")]');
    const failed409 = page.waitForResponse(r => r.url().includes('/changes') && r.request().method() === 'PUT' && r.status() === 409);
    await themeEditable.click();
    await themeEditable.evaluate((el: HTMLElement) => {
      el.textContent = '競合テスト';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.keyboard.press('Enter');
    await failed409;
    await expect(themeLine).not.toHaveAttribute('data-saving', 'true');

    await page.locator('header.cp-mast .cp-mast-back').click();
    await expect(page.getByTestId('copy-proof')).toBeVisible();
    await page.locator('.cp-banner.is-error button', { hasText: '破棄して戻る' }).click();
    await expect(page.getByTestId('copy-proof')).toHaveCount(0);
  } finally {
    await app.close();
  }
});

test('regression [Gate Logic #3]: primary locale plural-only entry (ja.plural.other) displays, edits, and saves with form=plural:other', async ({ browser, page }) => {
  const app = await startCopyFixture(browser);
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${app.origin}/?lang=ja#/copy/${app.catalogId}/~`);
    await expect(page.getByTestId('copy-proof')).toBeVisible();

    // "%lld books" has ja.plural.other = "%lld冊" and no ja.unit
    const booksEditable = page.getByRole('textbox', { name: '%lld books', exact: true });
    await expect(booksEditable).toBeVisible();
    await expect(booksEditable).toHaveText('%lld冊');

    let capturedPutBody: Record<string, unknown> | null = null;
    await page.route('**/api/copy/catalogs/*/changes', async route => {
      if (route.request().method() === 'PUT') {
        capturedPutBody = route.request().postDataJSON() as Record<string, unknown>;
      }
      await route.continue();
    });

    const putDone = page.waitForResponse(r => r.url().includes('/changes') && r.request().method() === 'PUT' && r.status() === 200);
    await booksEditable.click();
    await booksEditable.evaluate((el: HTMLElement) => {
      el.textContent = '%lld冊の本';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.keyboard.press('Enter');
    await putDone;

    expect(capturedPutBody).toMatchObject({
      locale: 'ja',
      form: 'plural:other',
      before: '%lld冊',
      after: '%lld冊の本',
    });

    // Reload and verify persisted value renders properly under plural:other
    await page.reload();
    await expect(page.getByTestId('copy-proof')).toBeVisible();
    await expect(page.getByRole('textbox', { name: '%lld books', exact: true })).toHaveText('%lld冊の本');
  } finally {
    await app.close();
  }
});

test('regression [Gate Logic #4]: loadCatalog flushes pending debounced edits and waits for in-flight PUT before GET', async ({ browser, page }) => {
  const app = await startCopyFixture(browser);
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${app.origin}/?lang=ja&mode=proof#/copy/${app.catalogId}`);
    await expect(page.getByTestId('copy-proof')).toBeVisible();

    // Make one saved edit, then trigger a /plan 500 error so the non-save error banner with "読み込み直す" appears
    const firstPut = page.waitForResponse(r => r.url().includes('/changes') && r.request().method() === 'PUT' && r.status() === 200);
    const startEditable = page.getByRole('textbox', { name: 'Start Session', exact: true });
    await startEditable.click();
    await startEditable.evaluate((el: HTMLElement) => {
      el.textContent = 'セッション開始A';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.keyboard.press('Enter');
    await firstPut;

    let failPlanOnce = true;
    await page.route('**/api/copy/catalogs/*/plan', async route => {
      if (failPlanOnce) {
        failPlanOnce = false;
        await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'plan boom' }) });
        return;
      }
      await route.continue();
    });
    await page.locator('header.cp-mast .cp-mast-primary').click();
    await expect(page.locator('.cp-banner.is-error')).toBeVisible();

    // Intercept PUT (delayed) and GET (observed) to verify ordering
    const events: string[] = [];
    let releasePut!: () => void;
    const putGate = new Promise<void>(resolve => { releasePut = resolve; });
    let markPutArrived!: () => void;
    const putArrived = new Promise<void>(resolve => { markPutArrived = resolve; });

    await page.route('**/api/copy/catalogs/*/changes', async route => {
      if (route.request().method() === 'PUT') {
        events.push('put:start');
        markPutArrived();
        await putGate;
        await route.continue();
        events.push('put:end');
        return;
      }
      await route.continue();
    });
    await page.route(`**/api/copy/catalogs/${app.catalogId}?*`, async route => {
      if (route.request().method() === 'GET') {
        events.push('get:start');
      }
      await route.continue();
    });

    // Type an edit WITHOUT pressing Enter (still in 300ms debounce window!), then immediately click "読み込み直す"
    const themeEditable = page.getByRole('textbox', { name: 'Theme', exact: true });
    await themeEditable.click();
    await themeEditable.evaluate((el: HTMLElement) => {
      el.textContent = '表示テーマB';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const getDone = page.waitForResponse(r => r.url().includes(`/api/copy/catalogs/${app.catalogId}?`) && r.request().method() === 'GET' && r.status() === 200);
    await page.locator('.cp-banner.is-error button', { hasText: '読み込み直す' }).click();

    // Debounced edit MUST be flushed as a PUT before GET starts
    await putArrived;
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
    expect(events, 'GET must wait until flushed in-flight PUT finishes').toEqual(['put:start']);

    releasePut();
    await getDone;
    expect(events).toEqual(['put:start', 'put:end', 'get:start']);

    // Both edits survive reload and count matches server
    await expect(page.getByTestId('copy-count')).toContainText('2 件の変更');
    await expect(page.getByRole('textbox', { name: 'Theme', exact: true })).toHaveText('表示テーマB');
  } finally {
    await app.close();
  }
});

test('improvements: Escape cancels edit without PUT, /plan blocking shows banner, unsafe PR URL is rejected', async ({ browser, page }) => {
  const app = await startCopyFixture(browser);
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${app.origin}/?lang=ja&mode=proof#/copy/${app.catalogId}`);
    await expect(page.getByTestId('copy-proof')).toBeVisible();

    // 1. Escape restores original text and sends zero PUT requests
    let putCount = 0;
    await page.route('**/api/copy/catalogs/*/changes', async route => {
      if (route.request().method() === 'PUT') putCount += 1;
      await route.continue();
    });

    const themeEditable = page.getByRole('textbox', { name: 'Theme', exact: true });
    await themeEditable.click();
    await themeEditable.evaluate((el: HTMLElement) => {
      el.textContent = '取り消す編集';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.keyboard.press('Escape');
    await expect(themeEditable).toHaveText('テーマ');
    await expect(page.getByTestId('copy-count')).toContainText('変更なし');
    // Confirm blur did not fire a PUT
    await page.evaluate(() => new Promise(r => setTimeout(r, 400)));
    expect(putCount, 'Escape must not commit or send PUT').toBe(0);

    // 2. /plan returning blocking_count > 0 shows reason banner instead of silent reload
    const putDone = page.waitForResponse(r => r.url().includes('/changes') && r.request().method() === 'PUT' && r.status() === 200);
    await themeEditable.click();
    await themeEditable.evaluate((el: HTMLElement) => {
      el.textContent = '配色';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.keyboard.press('Enter');
    await putDone;

    let interceptPlan: 'blocking' | 'pass' = 'blocking';
    await page.route('**/api/copy/catalogs/*/plan', async route => {
      if (interceptPlan === 'blocking') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            catalog_id: app.catalogId,
            change_set_id: 'cs_1',
            adapter: 'xcstrings',
            changed_count: 1,
            blocking_count: 1,
            warning_count: 0,
            can_submit: false,
            changes: [],
          }),
        });
        return;
      }
      await route.continue();
    });

    await page.locator('header.cp-mast .cp-mast-primary').click();
    await expect(page.locator('dialog.copy-confirm[open]')).toHaveCount(0);
    await expect(page.locator('.cp-banner.is-error')).toBeVisible();

    // 3. Unsafe javascript: URL returned from /submit is NOT rendered as <a href>
    interceptPlan = 'pass';
    await page.route('**/api/copy/catalogs/*/submit', async route => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ pr: { url: 'javascript:alert(1)' } }),
      });
    });

    await page.locator('header.cp-mast .cp-mast-primary').click();
    const dialog = page.locator('dialog.copy-confirm[open]');
    await expect(dialog).toBeVisible();
    await dialog.locator('button.btn-ink').click();
    await expect(dialog).toHaveCount(0);
    await expect(page.locator('.cp-banner')).toContainText('PR を作成しました');
    await expect(page.locator('.cp-banner a')).toHaveCount(0);
  } finally {
    await app.close();
  }
});

test('regression [Gate R2 #1]: unmount flushes debounced edit with keepalive, beforeunload guards pending/failed ops, and failedOpsRef guards hashchange/back', async ({ browser, page }) => {
  const app = await startCopyFixture(browser);
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${app.origin}/?lang=ja&mode=proof#/copy/${app.catalogId}`);
    await expect(page.getByTestId('copy-proof')).toBeVisible();

    // Spy on window.fetch to inspect keepalive option on PUT /changes
    await page.evaluate(() => {
      const calls: { url: string; method: string; keepalive: boolean }[] = [];
      (window as unknown as Record<string, unknown>).__copyFetchCalls = calls;
      const origFetch = window.fetch.bind(window);
      window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
        if (url.includes('/changes') && method === 'PUT') {
          calls.push({ url, method, keepalive: Boolean(init?.keepalive) });
        }
        return origFetch(input, init);
      };
    });

    // 1. Edit Theme within 300ms debounce (no Enter/blur), verify beforeunload guard, then immediately switch catalog via hashchange
    const themeEditable = page.getByRole('textbox', { name: 'Theme', exact: true });
    await themeEditable.click();
    await themeEditable.evaluate((el: HTMLElement) => {
      el.textContent = 'デバウンス離脱保存';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const guardedDuringDebounce = await page.evaluate(() => {
      const ev = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(ev);
      return ev.defaultPrevented;
    });
    expect(guardedDuringDebounce, 'beforeunload must be prevented while debounce timer is pending').toBe(true);

    let switchConfirmCount = 0;
    page.once('dialog', async d => {
      switchConfirmCount += 1;
      await d.accept();
    });
    const keepalivePut = page.waitForResponse(
      r => r.url().includes(`/api/copy/catalogs/${app.catalogId}/changes`) && r.request().method() === 'PUT' && r.status() === 200,
      { timeout: 5000 },
    );
    await page.evaluate((nextHash: string) => { window.location.hash = nextHash; }, `#/copy/${app.snapshotCatalogId}`);
    await keepalivePut;
    expect(switchConfirmCount, 'switching catalog during debounce must confirm leave').toBe(1);

    const recordedSwitchCalls = await page.evaluate(() => (window as unknown as Record<string, unknown>).__copyFetchCalls as { url: string; method: string; keepalive: boolean }[]);
    expect(recordedSwitchCalls.some(c => c.url.includes(app.catalogId) && c.keepalive), 'unmount flush PUT must use keepalive: true').toBe(true);

    const catAfterSwitch = await (await fetch(`${app.origin}/api/copy/catalogs/${app.catalogId}`)).json();
    expect(catAfterSwitch.changes.some((c: { after_value: string }) => c.after_value === 'デバウンス離脱保存')).toBe(true);

    // 2. Navigate from dashboard -> catalog -> edit Cancel in 300ms debounce -> browser Back must also keepalive-flush
    await page.goto(`${app.origin}/?lang=ja&mode=proof`);
    await page.getByTestId('side-library-toggle').click();
    await page.locator(`a[data-copy-catalog="${app.catalogId}"]`).click();
    await expect(page.getByTestId('copy-proof')).toBeVisible();

    await page.evaluate(() => {
      const calls: { url: string; method: string; keepalive: boolean }[] = [];
      (window as unknown as Record<string, unknown>).__copyFetchCallsBack = calls;
      const origFetch = window.fetch.bind(window);
      window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
        if (url.includes('/changes') && method === 'PUT') {
          calls.push({ url, method, keepalive: Boolean(init?.keepalive) });
        }
        return origFetch(input, init);
      };
    });

    const cancelEditable = page.getByRole('textbox', { name: 'Cancel', exact: true });
    await cancelEditable.click();
    await cancelEditable.evaluate((el: HTMLElement) => {
      el.textContent = 'デバウンス戻る保存';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });

    let backConfirmCount = 0;
    page.once('dialog', async d => {
      backConfirmCount += 1;
      await d.accept();
    });
    const backPut = page.waitForResponse(
      r => r.url().includes(`/api/copy/catalogs/${app.catalogId}/changes`) && r.request().method() === 'PUT' && r.status() === 200,
      { timeout: 5000 },
    );
    await page.goBack();
    await backPut;
    expect(backConfirmCount, 'browser back during debounce must confirm leave').toBe(1);

    const recordedBackCalls = await page.evaluate(() => (window as unknown as Record<string, unknown>).__copyFetchCallsBack as { url: string; method: string; keepalive: boolean }[]);
    expect(recordedBackCalls.some(c => c.url.includes(app.catalogId) && c.keepalive), 'browser back unmount flush PUT must use keepalive: true').toBe(true);

    const catAfterBack = await (await fetch(`${app.origin}/api/copy/catalogs/${app.catalogId}`)).json();
    expect(catAfterBack.changes.some((c: { after_value: string }) => c.after_value === 'デバウンス戻る保存')).toBe(true);

    // 3. When failedOpsRef.size > 0, beforeunload is guarded AND hashchange / browser Back confirm before leaving
    await page.locator(`a[data-copy-catalog="${app.catalogId}"]`).click();
    await expect(page.getByTestId('copy-proof')).toBeVisible();

    await page.route('**/api/copy/catalogs/*/changes', async route => {
      if (route.request().method() === 'PUT') {
        await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'boom' }) });
        return;
      }
      await route.continue();
    });

    const saveEditable = page.getByRole('textbox', { name: 'Save', exact: true });
    const failedPut = page.waitForResponse(r => r.url().includes('/changes') && r.request().method() === 'PUT' && r.status() === 500);
    await saveEditable.click();
    await saveEditable.evaluate((el: HTMLElement) => {
      el.textContent = '失敗保護テスト';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.keyboard.press('Enter');
    await failedPut;
    await expect(page.locator('.cp-banner.is-error')).toBeVisible();

    const guardedOnFailed = await page.evaluate(() => {
      const ev = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(ev);
      return ev.defaultPrevented;
    });
    expect(guardedOnFailed, 'beforeunload must be prevented while failedOpsRef is non-empty').toBe(true);

    // Dismissing confirm on hashchange keeps user on CopyProof and restores the hash
    let hashConfirmCount = 0;
    page.once('dialog', async d => {
      hashConfirmCount += 1;
      await d.dismiss();
    });
    await page.evaluate(() => { window.location.hash = '#/settings'; });
    await expect(page.getByTestId('copy-proof')).toBeVisible();
    expect(hashConfirmCount, 'hashchange with failedOps must trigger window.confirm').toBe(1);
    expect(await page.evaluate(() => window.location.hash)).toContain(`#/copy/${app.catalogId}`);

    // Dismissing confirm on browser Back keeps user on CopyProof and restores the hash
    let backDismissCount = 0;
    page.once('dialog', async d => {
      backDismissCount += 1;
      await d.dismiss();
    });
    await page.goBack();
    await expect(page.getByTestId('copy-proof')).toBeVisible();
    expect(backDismissCount, 'browser back with failedOps must trigger window.confirm').toBe(1);
    expect(await page.evaluate(() => window.location.hash)).toContain(`#/copy/${app.catalogId}`);

    // Accepting confirm on browser Back allows leaving cleanly
    let backAcceptCount = 0;
    page.once('dialog', async d => {
      backAcceptCount += 1;
      await d.accept();
    });
    await page.goBack();
    await expect(page.getByTestId('copy-proof')).toHaveCount(0);
    expect(backAcceptCount).toBe(1);
  } finally {
    await app.close();
  }
});

test('regression [Gate R2 #2]: discardFailedEdits (loadCatalog discardUnsaved) waits for in-flight PUT before GET so UI matches server', async ({ browser, page }) => {
  const app = await startCopyFixture(browser);
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${app.origin}/?lang=ja&mode=proof#/copy/${app.catalogId}`);
    await expect(page.getByTestId('copy-proof')).toBeVisible();

    const startEditable = page.getByRole('textbox', { name: 'Start Session', exact: true });
    const startLine = startEditable.locator('xpath=ancestor::div[contains(@class, "cp-line")]');
    const startEntryId = await startLine.getAttribute('data-entry-id');
    expect(startEntryId).toBeTruthy();

    const events: string[] = [];
    let releasePutB!: () => void;
    const putBGate = new Promise<void>(resolve => { releasePutB = resolve; });
    let markPutBArrived!: () => void;
    const putBArrived = new Promise<void>(resolve => { markPutBArrived = resolve; });

    await page.route('**/api/copy/catalogs/*/changes', async route => {
      if (route.request().method() === 'PUT') {
        const body = route.request().postDataJSON() as { entry_id?: string };
        if (body.entry_id === startEntryId) {
          await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'save failed' }) });
          return;
        }
        events.push('putB:start');
        markPutBArrived();
        await putBGate;
        await route.continue();
        events.push('putB:end');
        return;
      }
      await route.continue();
    });
    await page.route(`**/api/copy/catalogs/${app.catalogId}?*`, async route => {
      if (route.request().method() === 'GET') {
        events.push('get:start');
      }
      await route.continue();
    });

    // 1. Trigger a failed save on Start Session so the "破棄して読み込み直す" button appears
    const failedPutA = page.waitForResponse(r => r.url().includes('/changes') && r.request().method() === 'PUT' && r.status() === 500);
    await startEditable.click();
    await startEditable.evaluate((el: HTMLElement) => {
      el.textContent = '失敗する編集A';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.keyboard.press('Enter');
    await failedPutA;
    await expect(page.locator('.cp-banner.is-error button', { hasText: '破棄して読み込み直す' })).toBeVisible();

    // 2. Start a delayed in-flight PUT on Theme
    const themeEditable = page.getByRole('textbox', { name: 'Theme', exact: true });
    await themeEditable.click();
    await themeEditable.evaluate((el: HTMLElement) => {
      el.textContent = '進行中保存B';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.keyboard.press('Enter');
    await putBArrived;

    // 3. Click "破棄して読み込み直す" while putB is still in-flight -> GET MUST wait until putB finishes
    const getDone = page.waitForResponse(
      r => r.url().includes(`/api/copy/catalogs/${app.catalogId}?`) && r.request().method() === 'GET' && r.status() === 200,
    );
    await page.locator('.cp-banner.is-error button', { hasText: '破棄して読み込み直す' }).click();

    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
    expect(events, 'GET must not start before in-flight PUT completes during discardFailedEdits').toEqual(['putB:start']);

    // Release delayed PUT -> completes on server, THEN GET fires
    releasePutB();
    await getDone;
    expect(events).toEqual(['putB:start', 'putB:end', 'get:start']);

    // Verify authoritative server state and UI state match 100%
    const catAfter = await (await fetch(`${app.origin}/api/copy/catalogs/${app.catalogId}`)).json();
    expect(catAfter.changes).toHaveLength(1);
    expect(catAfter.changes[0].after_value).toBe('進行中保存B');

    await expect(page.getByTestId('copy-count')).toContainText('1 件の変更');
    await expect(page.getByRole('textbox', { name: 'Theme', exact: true })).toHaveText('進行中保存B');
    await expect(page.getByRole('textbox', { name: 'Start Session', exact: true })).toHaveText('セッションを始める');
    await expect(startLine).not.toHaveClass(/is-changed/);
  } finally {
    await app.close();
  }
});

test('regression [Gate R2 small #1]: extractShotRect does not borrow another shot rect from shot_rect_json map', () => {
  const dummyEntry: CopyEntry = {
    id: 'e1',
    group: 'settings',
    label: 'Theme',
    locales: { ja: { unit: { value: 'テーマ', state: 'translated', pointer: '' }, pointer: '' } },
    placeholders: [],
    sourceRef: { kind: 'xcstrings', file: 'Localizable.xcstrings', key: 'Theme', path: [], pointer: '', line: 1 },
    entry_hash: 'h1',
  };
  const metaRow: CopyEntryMetaRow = {
    catalog_id: 'c1',
    entry_id: 'e1',
    group_id: 'settings',
    max_chars_json: null,
    shot_id: 'shot_b',
    shot_rect_json: JSON.stringify({ shot_a: { rect: [0.1, 0.2, 0.3, 0.05] } }),
    note: null,
    updated_at: '2026-12-12T00:00:00Z',
  };

  expect(extractShotRect(dummyEntry, metaRow, 'shot_a')).toEqual({ x: 0.1, y: 0.2, w: 0.3, h: 0.05 });
  expect(extractShotRect(dummyEntry, metaRow, 'shot_b'), 'missing shotId must return null, not another shot rect').toBeNull();
  expect(extractShotRect(dummyEntry, metaRow, null), 'null shotId on shot map must return null').toBeNull();
});

test('regression [Gate R2 small #2]: reverting an unsaved debounced edit back to baseline does not send DELETE', async ({ browser, page }) => {
  const app = await startCopyFixture(browser);
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${app.origin}/?lang=ja&mode=proof#/copy/${app.catalogId}`);
    await expect(page.getByTestId('copy-proof')).toBeVisible();

    let putCount = 0;
    let deleteCount = 0;
    await page.route('**/api/copy/catalogs/*/changes', async route => {
      if (route.request().method() === 'PUT') putCount += 1;
      await route.continue();
    });
    await page.route('**/api/copy/catalogs/*/changes/*', async route => {
      if (route.request().method() === 'DELETE') deleteCount += 1;
      await route.continue();
    });

    const themeEditable = page.getByRole('textbox', { name: 'Theme', exact: true });
    await themeEditable.click();
    await themeEditable.evaluate((el: HTMLElement) => {
      el.textContent = '一時的な書き換え';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    // Immediately type back the baseline value within the 300ms debounce window
    await themeEditable.evaluate((el: HTMLElement) => {
      el.textContent = 'テーマ';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });

    await page.evaluate(() => new Promise(r => setTimeout(r, 450)));
    expect(putCount, 'cancelled debounce edit must not send PUT').toBe(0);
    expect(deleteCount, 'reverting an unsent debounced edit must not send DELETE').toBe(0);
    await expect(page.getByTestId('copy-count')).toContainText('変更なし');

    // Positive counterpart: once saved to server, typing back baseline MUST send DELETE
    const savePut = page.waitForResponse(r => r.url().includes('/changes') && r.request().method() === 'PUT' && r.status() === 200);
    await themeEditable.evaluate((el: HTMLElement) => {
      el.textContent = '確定済みテスト';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.keyboard.press('Enter');
    await savePut;
    expect(putCount).toBe(1);

    const revertDel = page.waitForResponse(r => r.url().includes('/changes/') && r.request().method() === 'DELETE' && r.status() === 200);
    await themeEditable.click();
    await themeEditable.evaluate((el: HTMLElement) => {
      el.textContent = 'テーマ';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await revertDel;
    expect(deleteCount).toBe(1);
  } finally {
    await app.close();
  }
});

test('regression [Gate R3 #1]: canLeave guards pending debounce and in-flight PUT on hashchange/back, cancel stays and surfaces 409/5xx banner', async ({ browser, page }) => {
  const app = await startCopyFixture(browser);
  let releasePut: (() => void) | null = null;
  let releaseBackPut: (() => void) | null = null;
  try {
    await page.setViewportSize({ width: 1440, height: 900 });

    // Part A: Debounced edit + hashchange to another catalog -> confirm called, cancel stays, flushAllSaves runs and 409 banner appears
    await page.goto(`${app.origin}/?lang=ja&mode=proof#/copy/${app.catalogId}`);
    await expect(page.getByTestId('copy-proof')).toBeVisible();

    await page.route('**/api/copy/catalogs/*/changes', async route => {
      if (route.request().method() === 'PUT') {
        await route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'stale' }) });
        return;
      }
      await route.continue();
    });

    const themeEditable = page.getByRole('textbox', { name: 'Theme', exact: true });
    await themeEditable.click();
    await themeEditable.evaluate((el: HTMLElement) => {
      el.textContent = 'デバウンス離脱409テスト';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });

    let debounceConfirmCount = 0;
    page.once('dialog', async d => {
      debounceConfirmCount += 1;
      await d.dismiss();
    });
    const failed409 = page.waitForResponse(
      r => r.url().includes('/changes') && r.request().method() === 'PUT' && r.status() === 409,
    );
    await page.evaluate((nextHash: string) => { window.location.hash = nextHash; }, `#/copy/${app.snapshotCatalogId}`);

    await expect.poll(() => debounceConfirmCount, { message: 'hashchange during debounce must trigger window.confirm' }).toBe(1);
    await expect(page.getByTestId('copy-proof')).toBeVisible();
    expect(await page.evaluate(() => window.location.hash)).toContain(`#/copy/${app.catalogId}`);
    await failed409;
    await expect(page.locator('.cp-banner.is-error')).toBeVisible();

    // Part B: Delayed in-flight PUT + hashchange -> confirm called, cancel stays, 500 failure shows banner
    await page.unroute('**/api/copy/catalogs/*/changes');
    const acceptUnload = async (d: { accept: () => Promise<void> }) => { await d.accept(); };
    page.on('dialog', acceptUnload);
    await page.goto(`${app.origin}/?lang=ja&mode=proof`);
    page.off('dialog', acceptUnload);
    await page.getByTestId('side-library-toggle').click();
    await page.locator(`a[data-copy-catalog="${app.catalogId}"]`).click();
    await expect(page.getByTestId('copy-proof')).toBeVisible();

    const putGate = new Promise<void>(resolve => { releasePut = resolve; });
    let markPutArrived!: () => void;
    const putArrived = new Promise<void>(resolve => { markPutArrived = resolve; });

    await page.route('**/api/copy/catalogs/*/changes', async route => {
      if (route.request().method() === 'PUT') {
        markPutArrived();
        await putGate;
        await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'save failed' }) });
        return;
      }
      await route.continue();
    });

    const startEditable = page.getByRole('textbox', { name: 'Start Session', exact: true });
    await startEditable.click();
    await startEditable.evaluate((el: HTMLElement) => {
      el.textContent = '進行中PUT離脱500テスト';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.keyboard.press('Enter');
    await putArrived;

    // Same-catalog screen switch during in-flight PUT must NOT trigger window.confirm
    let sameCatalogConfirmCount = 0;
    const onUnexpectedDialog = async (d: { dismiss: () => Promise<void> }) => {
      sameCatalogConfirmCount += 1;
      await d.dismiss();
    };
    page.on('dialog', onUnexpectedDialog);
    await page.evaluate((nextHash: string) => { window.location.hash = nextHash; }, `#/copy/${app.catalogId}/~`);
    await expect(page.locator('.cp-proof')).toHaveClass(/is-unscreened/);
    expect(sameCatalogConfirmCount, 'same-catalog screen switch must not prompt').toBe(0);
    page.off('dialog', onUnexpectedDialog);

    // Navigate back to dashboard (2 history steps back would go past screen 1; go directly via hashchange to dashboard and via browser Back from a fresh entry)
    let leaveHashConfirmCount = 0;
    page.once('dialog', async d => {
      leaveHashConfirmCount += 1;
      await d.dismiss();
    });
    await page.evaluate(() => { window.location.hash = '#/settings'; });
    await expect.poll(() => leaveHashConfirmCount, { message: 'hashchange away during in-flight PUT must trigger window.confirm' }).toBe(1);
    await expect(page.getByTestId('copy-proof')).toBeVisible();
    expect(await page.evaluate(() => window.location.hash)).toContain(`#/copy/${app.catalogId}`);

    // Release delayed PUT -> fails with 500 -> error banner is surfaced because component stayed mounted
    const failed500 = page.waitForResponse(
      r => r.url().includes('/changes') && r.request().method() === 'PUT' && r.status() === 500,
    );
    releasePut?.();
    await failed500;
    await expect(page.locator('.cp-banner.is-error')).toBeVisible();

    // Part C: Delayed in-flight PUT + browser Back (popstate) -> confirm called, cancel stays, 500 failure shows banner
    await page.unroute('**/api/copy/catalogs/*/changes');
    page.on('dialog', acceptUnload);
    await page.goto(`${app.origin}/?lang=ja&mode=proof`);
    page.off('dialog', acceptUnload);
    await page.locator(`a[data-copy-catalog="${app.catalogId}"]`).click();
    await expect(page.getByTestId('copy-proof')).toBeVisible();

    const backPutGate = new Promise<void>(resolve => { releaseBackPut = resolve; });
    let markBackPutArrived!: () => void;
    const backPutArrived = new Promise<void>(resolve => { markBackPutArrived = resolve; });

    await page.route('**/api/copy/catalogs/*/changes', async route => {
      if (route.request().method() === 'PUT') {
        markBackPutArrived();
        await backPutGate;
        await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'back save failed' }) });
        return;
      }
      await route.continue();
    });

    const cancelEditable = page.getByRole('textbox', { name: 'Cancel', exact: true });
    await cancelEditable.click();
    await cancelEditable.evaluate((el: HTMLElement) => {
      el.textContent = '戻るPUT進行中500テスト';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.keyboard.press('Enter');
    await backPutArrived;

    let backConfirmCount = 0;
    page.once('dialog', async d => {
      backConfirmCount += 1;
      await d.dismiss();
    });
    await page.goBack();
    await expect.poll(() => backConfirmCount, { message: 'browser back during in-flight PUT must trigger window.confirm' }).toBe(1);
    await expect(page.getByTestId('copy-proof')).toBeVisible();
    expect(await page.evaluate(() => window.location.hash)).toContain(`#/copy/${app.catalogId}`);

    const failedBack500 = page.waitForResponse(
      r => r.url().includes('/changes') && r.request().method() === 'PUT' && r.status() === 500,
    );
    releaseBackPut?.();
    await failedBack500;
    await expect(page.locator('.cp-banner.is-error')).toBeVisible();
  } finally {
    releasePut?.();
    releaseBackPut?.();
    await app.close();
  }
});

test('regression [Gate R3 #2]: pagehide flush starts keepalive PUT synchronously in same tick even while prior PUT on same key is in-flight', async ({ browser, page }) => {
  const app = await startCopyFixture(browser);
  let releaseFirstPut: (() => void) | null = null;
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${app.origin}/?lang=ja&mode=proof#/copy/${app.catalogId}`);
    await expect(page.getByTestId('copy-proof')).toBeVisible();

    await page.evaluate(() => {
      const calls: { url: string; method: string; keepalive: boolean; after?: string; phase: string }[] = [];
      (window as unknown as Record<string, unknown>).__pagehideFetchCalls = calls;
      (window as unknown as Record<string, unknown>).__pagehidePhase = 'before';
      const origFetch = window.fetch.bind(window);
      window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
        if (url.includes('/changes') && method === 'PUT') {
          let after: string | undefined;
          if (typeof init?.body === 'string') {
            try { after = (JSON.parse(init.body) as { after?: string }).after; } catch { /* ignore */ }
          }
          calls.push({
            url,
            method,
            keepalive: Boolean(init?.keepalive),
            after,
            phase: String((window as unknown as Record<string, unknown>).__pagehidePhase),
          });
        }
        return origFetch(input, init);
      };
    });

    const firstPutGate = new Promise<void>(resolve => { releaseFirstPut = resolve; });
    let markFirstPutArrived!: () => void;
    const firstPutArrived = new Promise<void>(resolve => { markFirstPutArrived = resolve; });
    let heldFirst = false;

    await page.route('**/api/copy/catalogs/*/changes', async route => {
      if (route.request().method() === 'PUT') {
        const body = route.request().postDataJSON() as { after?: string };
        if (!heldFirst && body.after === '進行中1回目') {
          heldFirst = true;
          markFirstPutArrived();
          await firstPutGate;
          await route.abort();
          return;
        }
      }
      await route.continue();
    });

    // 1. Start a delayed in-flight PUT on Theme (unresolved)
    const themeEditable = page.getByRole('textbox', { name: 'Theme', exact: true });
    await themeEditable.click();
    await themeEditable.evaluate((el: HTMLElement) => {
      el.textContent = '進行中1回目';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.keyboard.press('Enter');
    await firstPutArrived;

    // 2. While 1st PUT on Theme is still unresolved, make a 2nd edit on the SAME key (in 300ms debounce)
    await themeEditable.click();
    await themeEditable.evaluate((el: HTMLElement) => {
      el.textContent = '最終編集2回目';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });

    // 3. Fire pagehide synchronously -> 2nd keepalive PUT MUST start in the exact same tick without waiting for 1st PUT
    const secondPutDone = page.waitForResponse(
      r => r.url().includes(`/api/copy/catalogs/${app.catalogId}/changes`) && r.request().method() === 'PUT' && r.status() === 200,
      { timeout: 5000 },
    );

    const syncReport = await page.evaluate(() => {
      const calls = (window as unknown as Record<string, unknown>).__pagehideFetchCalls as {
        url: string;
        method: string;
        keepalive: boolean;
        after?: string;
        phase: string;
      }[];
      const beforeCount = calls.length;
      (window as unknown as Record<string, unknown>).__pagehidePhase = 'during-pagehide';
      window.dispatchEvent(new Event('pagehide'));
      (window as unknown as Record<string, unknown>).__pagehidePhase = 'after-pagehide';
      return {
        beforeCount,
        afterSyncCount: calls.length,
        syncAdded: calls.slice(beforeCount),
      };
    });

    expect(syncReport.afterSyncCount, 'keepalive PUT must start synchronously during pagehide tick').toBe(syncReport.beforeCount + 1);
    expect(syncReport.syncAdded[0]).toMatchObject({
      method: 'PUT',
      keepalive: true,
      after: '最終編集2回目',
      phase: 'during-pagehide',
    });

    // 2nd PUT completes on server even while 1st PUT is still held unresolved
    await secondPutDone;
    const catAfter = await (await fetch(`${app.origin}/api/copy/catalogs/${app.catalogId}`)).json();
    expect(catAfter.changes.some((c: { after_value: string }) => c.after_value === '最終編集2回目')).toBe(true);

    releaseFirstPut?.();
  } finally {
    releaseFirstPut?.();
    await app.close();
  }
});

test('regression [Gate R4 #1]: SPA leave preserves queued edit B behind delayed PUT A in A->B order', async ({ browser, page }) => {
  const app = await startCopyFixture(browser);
  let releasePutA: (() => void) | null = null;
  let releasePutC: (() => void) | null = null;
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${app.origin}/?lang=ja&mode=proof#/copy/${app.catalogId}`);
    await expect(page.getByTestId('copy-proof')).toBeVisible();

    // Part 1: Committed (blurred) edit B queued behind delayed PUT A survives SPA leave in A -> B order
    const events: string[] = [];
    const putAGate = new Promise<void>(resolve => { releasePutA = resolve; });
    let markPutAArrived!: () => void;
    const putAArrived = new Promise<void>(resolve => { markPutAArrived = resolve; });

    await page.route('**/api/copy/catalogs/*/changes', async route => {
      if (route.request().method() === 'PUT') {
        const body = route.request().postDataJSON() as { after?: string };
        if (body.after === '確定A') {
          events.push('putA:start');
          markPutAArrived();
          await putAGate;
          await route.continue();
          events.push('putA:end');
          return;
        }
        if (body.after === '確定B') {
          events.push('putB:start');
          await route.continue();
          events.push('putB:end');
          return;
        }
      }
      await route.continue();
    });

    const themeEditable = page.getByRole('textbox', { name: 'Theme', exact: true });
    await themeEditable.click();
    await themeEditable.evaluate((el: HTMLElement) => {
      el.textContent = '確定A';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.keyboard.press('Enter');
    await putAArrived;

    // While PUT A is still held, edit same key to B and blur (enqueued behind A in keyQueuesRef)
    await themeEditable.click();
    await themeEditable.evaluate((el: HTMLElement) => {
      el.textContent = '確定B';
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.blur();
    });

    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
    expect(events, 'PUT B must wait behind in-flight PUT A before SPA leave').toEqual(['putA:start']);

    // Leave to another hash and accept window.confirm
    let confirmCount1 = 0;
    page.once('dialog', async d => {
      confirmCount1 += 1;
      await d.accept();
    });
    await page.evaluate(() => { window.location.hash = '#/settings'; });
    await expect(page.getByTestId('copy-proof')).toHaveCount(0);
    expect(confirmCount1, 'leaving while PUT A/B are queued must confirm').toBe(1);

    // PUT B must still not jump ahead of held PUT A
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
    expect(events, 'PUT B must remain queued behind PUT A during SPA leave').toEqual(['putA:start']);

    // Release PUT A -> PUT A completes, then queued PUT B MUST still run (not dropped by discardFailedEdits)
    const putBDone = page.waitForResponse(
      r => r.url().includes(`/api/copy/catalogs/${app.catalogId}/changes`)
        && r.request().method() === 'PUT'
        && r.status() === 200
        && (r.request().postDataJSON() as { after?: string })?.after === '確定B',
      { timeout: 3000 },
    );
    releasePutA?.();
    await putBDone;

    expect(events).toEqual(['putA:start', 'putA:end', 'putB:start', 'putB:end']);
    const catAfter1 = await (await fetch(`${app.origin}/api/copy/catalogs/${app.catalogId}`)).json();
    expect(catAfter1.changes.find((c: { after_value: string }) => c.after_value === '確定B')).toBeTruthy();

    // Part 2: Debounced edit D while PUT C is in-flight also serializes C -> D with keepalive: true on SPA leave
    await page.unroute('**/api/copy/catalogs/*/changes');
    await page.goto(`${app.origin}/?lang=ja&mode=proof#/copy/${app.catalogId}`);
    await expect(page.getByTestId('copy-proof')).toBeVisible();

    await page.evaluate(() => {
      const calls: { after?: string; keepalive: boolean }[] = [];
      (window as unknown as Record<string, unknown>).__r4SpaCalls = calls;
      const origFetch = window.fetch.bind(window);
      window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
        if (url.includes('/changes') && method === 'PUT') {
          let after: string | undefined;
          if (typeof init?.body === 'string') {
            try { after = (JSON.parse(init.body) as { after?: string }).after; } catch { /* ignore */ }
          }
          calls.push({ after, keepalive: Boolean(init?.keepalive) });
        }
        return origFetch(input, init);
      };
    });

    const events2: string[] = [];
    const putCGate = new Promise<void>(resolve => { releasePutC = resolve; });
    let markPutCArrived!: () => void;
    const putCArrived = new Promise<void>(resolve => { markPutCArrived = resolve; });

    await page.route('**/api/copy/catalogs/*/changes', async route => {
      if (route.request().method() === 'PUT') {
        const body = route.request().postDataJSON() as { after?: string };
        if (body.after === '確定C') {
          events2.push('putC:start');
          markPutCArrived();
          await putCGate;
          await route.continue();
          events2.push('putC:end');
          return;
        }
        if (body.after === 'デバウンスD') {
          events2.push('putD:start');
          await route.continue();
          events2.push('putD:end');
          return;
        }
      }
      await route.continue();
    });

    const cancelEditable = page.getByRole('textbox', { name: 'Cancel', exact: true });
    await cancelEditable.click();
    await cancelEditable.evaluate((el: HTMLElement) => {
      el.textContent = '確定C';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.keyboard.press('Enter');
    await putCArrived;

    // Debounced edit D (no Enter/blur) while PUT C is still in-flight
    await cancelEditable.click();
    await cancelEditable.evaluate((el: HTMLElement) => {
      el.textContent = 'デバウンスD';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });

    let confirmCount2 = 0;
    page.once('dialog', async d => {
      confirmCount2 += 1;
      await d.accept();
    });
    await page.evaluate(() => { window.location.hash = '#/settings'; });
    await expect(page.getByTestId('copy-proof')).toHaveCount(0);
    expect(confirmCount2).toBe(1);

    // Debounced D must be queued behind C, NOT sent concurrently while C is held
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
    expect(events2, 'debounced D on SPA leave must wait behind in-flight C').toEqual(['putC:start']);

    const putDDone = page.waitForResponse(
      r => r.url().includes(`/api/copy/catalogs/${app.catalogId}/changes`)
        && r.request().method() === 'PUT'
        && r.status() === 200
        && (r.request().postDataJSON() as { after?: string })?.after === 'デバウンスD',
      { timeout: 3000 },
    );
    releasePutC?.();
    await putDDone;

    expect(events2).toEqual(['putC:start', 'putC:end', 'putD:start', 'putD:end']);
    const spaCalls = await page.evaluate(() => (window as unknown as Record<string, unknown>).__r4SpaCalls as { after?: string; keepalive: boolean }[]);
    expect(spaCalls.find(c => c.after === 'デバウンスD')?.keepalive, 'SPA-leave flushed debounced PUT must use keepalive: true').toBe(true);
    const catAfter2 = await (await fetch(`${app.origin}/api/copy/catalogs/${app.catalogId}`)).json();
    expect(catAfter2.changes.find((c: { after_value: string }) => c.after_value === 'デバウンスD')).toBeTruthy();
  } finally {
    releasePutA?.();
    releasePutC?.();
    await app.close();
  }
});

test('regression [Gate R4 #2]: pagehide aborts in-flight PUT A before synchronously starting keepalive PUT B in the same tick', async ({ browser, page }) => {
  const app = await startCopyFixture(browser);
  let releasePutA: (() => void) | null = null;
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${app.origin}/?lang=ja&mode=proof#/copy/${app.catalogId}`);
    await expect(page.getByTestId('copy-proof')).toBeVisible();

    await page.evaluate(() => {
      const calls: {
        method: string;
        keepalive: boolean;
        after?: string;
        phase: string;
        hasSignal: boolean;
        firstSignalAbortedAtCall: boolean | null;
      }[] = [];
      const signals: (AbortSignal | null)[] = [];
      (window as unknown as Record<string, unknown>).__r4PagehideCalls = calls;
      (window as unknown as Record<string, unknown>).__r4PagehideSignals = signals;
      (window as unknown as Record<string, unknown>).__r4PagehidePhase = 'before';
      const origFetch = window.fetch.bind(window);
      window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
        if (url.includes('/changes') && method === 'PUT') {
          let after: string | undefined;
          if (typeof init?.body === 'string') {
            try { after = (JSON.parse(init.body) as { after?: string }).after; } catch { /* ignore */ }
          }
          const sig = init?.signal ?? null;
          calls.push({
            method,
            keepalive: Boolean(init?.keepalive),
            after,
            phase: String((window as unknown as Record<string, unknown>).__r4PagehidePhase),
            hasSignal: sig !== null,
            firstSignalAbortedAtCall: signals.length > 0 ? Boolean(signals[0]?.aborted) : null,
          });
          signals.push(sig);
        }
        return origFetch(input, init);
      };
    });

    const putAGate = new Promise<void>(resolve => { releasePutA = resolve; });
    let markPutAArrived!: () => void;
    const putAArrived = new Promise<void>(resolve => { markPutAArrived = resolve; });

    await page.route('**/api/copy/catalogs/*/changes', async route => {
      if (route.request().method() === 'PUT') {
        const body = route.request().postDataJSON() as { after?: string };
        if (body.after === '進行中PUT_A') {
          markPutAArrived();
          await putAGate;
          await route.continue().catch(() => {});
          return;
        }
      }
      await route.continue();
    });

    // 1. Start delayed in-flight PUT A on Theme
    const themeEditable = page.getByRole('textbox', { name: 'Theme', exact: true });
    await themeEditable.click();
    await themeEditable.evaluate((el: HTMLElement) => {
      el.textContent = '進行中PUT_A';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.keyboard.press('Enter');
    await putAArrived;

    // 2. While PUT A is still in-flight, type debounced edit B on the SAME key
    await themeEditable.click();
    await themeEditable.evaluate((el: HTMLElement) => {
      el.textContent = '最新デバウンス_B';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });

    // 3. Fire pagehide -> PUT A MUST be aborted BEFORE keepalive PUT B starts synchronously in the same tick
    const putAFailed = page.waitForEvent(
      'requestfailed',
      req => req.url().includes(`/api/copy/catalogs/${app.catalogId}/changes`) && req.method() === 'PUT',
      { timeout: 3000 },
    );
    const putBDone = page.waitForResponse(
      r => r.url().includes(`/api/copy/catalogs/${app.catalogId}/changes`)
        && r.request().method() === 'PUT'
        && r.status() === 200
        && (r.request().postDataJSON() as { after?: string })?.after === '最新デバウンス_B',
      { timeout: 5000 },
    );

    const syncReport = await page.evaluate(() => {
      const calls = (window as unknown as Record<string, unknown>).__r4PagehideCalls as {
        method: string;
        keepalive: boolean;
        after?: string;
        phase: string;
        hasSignal: boolean;
        firstSignalAbortedAtCall: boolean | null;
      }[];
      const signals = (window as unknown as Record<string, unknown>).__r4PagehideSignals as (AbortSignal | null)[];
      const beforeCount = calls.length;
      const firstHasSignal = signals[0] !== null;
      const firstAbortedBefore = Boolean(signals[0]?.aborted);
      (window as unknown as Record<string, unknown>).__r4PagehidePhase = 'during-pagehide';
      window.dispatchEvent(new Event('pagehide'));
      (window as unknown as Record<string, unknown>).__r4PagehidePhase = 'after-pagehide';
      const firstAbortedAfter = Boolean(signals[0]?.aborted);
      return {
        beforeCount,
        afterSyncCount: calls.length,
        firstHasSignal,
        firstAbortedBefore,
        firstAbortedAfter,
        syncAdded: calls.slice(beforeCount),
      };
    });

    expect(syncReport.firstHasSignal, 'in-flight PUT A must receive an AbortSignal').toBe(true);
    expect(syncReport.firstAbortedBefore, 'PUT A signal must not be aborted before pagehide').toBe(false);
    expect(syncReport.firstAbortedAfter, 'PUT A must be aborted synchronously during pagehide').toBe(true);
    expect(syncReport.afterSyncCount, 'keepalive PUT B must start synchronously during pagehide tick').toBe(syncReport.beforeCount + 1);
    expect(syncReport.syncAdded[0]).toMatchObject({
      method: 'PUT',
      keepalive: true,
      after: '最新デバウンス_B',
      phase: 'during-pagehide',
      firstSignalAbortedAtCall: true,
    });

    const failedReq = await putAFailed;
    expect(failedReq.failure()?.errorText).toContain('ERR_ABORTED');
    await putBDone;

    // Even if PUT A's route gate is released afterwards, stale PUT A was aborted and cannot overwrite B
    releasePutA?.();
    await page.evaluate(() => new Promise(r => setTimeout(r, 150)));
    const catAfter = await (await fetch(`${app.origin}/api/copy/catalogs/${app.catalogId}`)).json();
    expect(catAfter.changes.some((c: { after_value: string }) => c.after_value === '最新デバウンス_B')).toBe(true);
    expect(catAfter.changes.some((c: { after_value: string }) => c.after_value === '進行中PUT_A')).toBe(false);
  } finally {
    releasePutA?.();
    await app.close();
  }
});
