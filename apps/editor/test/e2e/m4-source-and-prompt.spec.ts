// M4: Whole-article raw Markdown (Source) toggle & Settings MCP agent instructions copy.
import { test, expect, type Page } from '@playwright/test';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
// @ts-expect-error plain .mjs module
import { createEditorServer } from '../../server.mjs';
// @ts-expect-error plain .mjs module
import { slugFor } from '../../plain.mjs';
// @ts-expect-error plain .mjs module
import { createActivityLog } from '../../activity.mjs';
import ja from '../../src/locales/ja.ts';
import en from '../../src/locales/en.ts';

const EVIDENCE = process.env.BRAGI_EVIDENCE_DIR ?? path.resolve('test-results', 'm4-source-mode');
const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

const RICH_ARTICLE = [
  '---',
  '# Zenn の記事設定（そのまま残す）',
  'title: "川沿いの帰り道"',
  'topics: ["walk", "river"]',
  'published: false # まだ下書き',
  '---',
  '',
  '# 川沿いの帰り道',
  '',
  '夕方の道を歩く[^1]。',
  '',
  '> [!NOTE]',
  '> コールアウトを保持する。',
  '',
  '<div class="embed"><span>protected html</span></div>',
  '',
  '| 項目 | メモ |',
  '| --- | --- |',
  '| 天気 | 晴れ |',
  '',
  '[^1]: 脚注の説明。',
  '',
].join('\n');

const watchErrors = (page: Page) => {
  const errors: string[] = [];
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', e => errors.push(e.message));
  return errors;
};

async function expectNoHorizontalOverflow(page: Page, width: number, rootSelector: string) {
  const bad = await page.evaluate(({ vw, sel }) => {
    const out: string[] = [];
    for (const el of document.querySelectorAll(`${sel}, ${sel} *`)) {
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      if (r.left < -1 || r.right > vw + 1) out.push(`${el.tagName}.${(el as HTMLElement).className} [${r.left.toFixed(1)}, ${r.right.toFixed(1)}]`);
    }
    if (document.documentElement.scrollWidth > vw) out.push(`document ${document.documentElement.scrollWidth} > ${vw}`);
    return out;
  }, { vw: width, sel: rootSelector });
  expect(bad).toEqual([]);
}

test.describe('M4 whole-article Source mode', () => {
  let tmp: string, root: string, server: any, origin: string;
  const runKey = (rel: string) => Buffer.from(rel, 'utf8').toString('base64url');
  const editorUrl = (file: string, lang: 'ja' | 'en' = 'ja') => `${origin}/r/${runKey(`${slugFor(file)}/v1`)}/?lang=${lang}`;
  const natFinal = (file: string) => path.join(root, '.bragi', 'runs', slugFor(file), 'v1', '05_final', 'editor', 'text', 'nat-final.md');

  test.beforeEach(async () => {
    tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-m4-source-')));
    root = path.join(tmp, 'notes');
    await mkdir(root);
    await writeFile(path.join(root, 'post.md'), RICH_ARTICLE);
    server = await createEditorServer({
      port: 0, github: null, taskNotesDir: null, distill: null,
      draftsRoot: path.join(root, '.bragi', 'runs'),
      ledgerDir: path.join(root, '.bragi', 'ledger'),
      plainRoot: root,
    });
    origin = `http://127.0.0.1:${server.address().port}`;
  });

  test.afterEach(async () => {
    if (server) await new Promise(r => server.close(r));
    server = null;
    await rm(tmp, { recursive: true, force: true });
  });

  test('unedited Editor -> Source -> Editor round-trip never dirties, never writes, and keeps protected blocks and tables', async ({ page }) => {
    const errors = watchErrors(page);
    const writes: string[] = [];
    page.on('request', req => { if (req.method() !== 'GET') writes.push(`${req.method()} ${req.url()}`); });

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(editorUrl('post.md'));
    await expect(page.locator('.ProseMirror')).toContainText('夕方の道を歩く');
    await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'clean');

    // 1) Round-trip via ⋯ menu.
    await page.locator('.mobile-menu-trigger').click();
    await page.getByRole('button', { name: /Markdown 原文で見る/ }).click();
    const textarea = page.getByTestId('source-textarea');
    await expect(textarea).toBeVisible();
    await expect(textarea).toHaveValue(RICH_ARTICLE);
    await page.getByRole('button', { name: '本文に戻る' }).click();
    await expect(textarea).toHaveCount(0);
    await expect(page.locator('.ProseMirror')).toBeVisible();

    // 2) Round-trip via header Source button.
    await page.getByTestId('source-toggle').click();
    await expect(textarea).toBeVisible();
    await page.getByTestId('source-toggle').click();
    await expect(textarea).toHaveCount(0);

    // 3) Round-trip via keyboard shortcut (Cmd/Ctrl+Shift+M).
    await page.keyboard.press(`${MOD}+Shift+KeyM`);
    await expect(textarea).toBeVisible();
    await page.keyboard.press(`${MOD}+Shift+KeyM`);
    await expect(textarea).toHaveCount(0);

    await page.waitForTimeout(1000);
    expect(writes).toEqual([]);
    await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'clean');
    await expect(stat(natFinal('post.md'))).rejects.toThrow();
    await expect(page.locator('.ProseMirror table')).toBeVisible();
    await expect(page.locator('.ProseMirror .protected-block')).toHaveCount(3);
    expect(errors).toEqual([]);
  });

  test('Source edit reflects in Editor, supports 1-step Undo/Redo, preserves untouched front matter/protected blocks/table, and survives reload', async ({ page }) => {
    const errors = watchErrors(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(editorUrl('post.md'));
    await expect(page.locator('.ProseMirror')).toContainText('夕方の道を歩く');

    await page.getByTestId('source-toggle').click();
    const textarea = page.getByTestId('source-textarea');
    await expect(textarea).toBeVisible();

    const edited = RICH_ARTICLE
      .replace('title: "川沿いの帰り道"', 'title: "川沿いの帰り道（改稿）"')
      .replace('夕方の道を歩く[^1]。', '夕暮れの川沿いを歩く[^1]。');
    const savePromise = page.waitForResponse(r => r.url().includes('/api/drafts/text') && r.request().method() === 'PUT');
    await textarea.fill(edited);
    await page.getByRole('button', { name: '本文に戻る' }).click();
    await expect(textarea).toHaveCount(0);

    expect((await savePromise).status()).toBe(200);
    await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'saved');
    await expect(page.locator('.ProseMirror')).toContainText('夕暮れの川沿いを歩く');
    await expect(page.locator('.ProseMirror table')).toBeVisible();
    await expect(page.locator('.ProseMirror .protected-block')).toHaveCount(3);

    // FrontmatterDrawer reflects the front matter edit made in Source mode.
    await page.locator('.editor-shell .fm-toggle').click();
    const titleRow = page.locator('.editor-shell .fm-row').filter({ has: page.locator('dt', { hasText: /^title$/ }) });
    await expect(titleRow.locator('input')).toHaveValue('川沿いの帰り道（改稿）');
    await page.locator('.editor-shell .fm-toggle').click();

    // 1-step Undo in Editor reverts the Source body edit, and Redo brings it back.
    await page.locator('.ProseMirror p').first().click();
    await page.keyboard.press(`${MOD}+KeyZ`);
    await expect(page.locator('.ProseMirror')).toContainText('夕方の道を歩く');
    await page.keyboard.press(`${MOD}+Shift+KeyZ`);
    await expect(page.locator('.ProseMirror')).toContainText('夕暮れの川沿いを歩く');
    await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'saved');

    // Reload verifies persistence and byte preservation of comments, protected blocks, footnote, and GFM table.
    await page.reload();
    await expect(page.locator('.ProseMirror')).toContainText('夕暮れの川沿いを歩く');
    await expect(page.locator('.ProseMirror table')).toBeVisible();
    await expect(page.locator('.ProseMirror .protected-block')).toHaveCount(3);
    const savedOnDisk = await readFile(natFinal('post.md'), 'utf8');
    expect(savedOnDisk).toContain('# Zenn の記事設定（そのまま残す）');
    expect(savedOnDisk).toContain('published: false # まだ下書き');
    expect(savedOnDisk).toContain('title: "川沿いの帰り道（改稿）"');
    expect(savedOnDisk).toContain('<div class="embed"><span>protected html</span></div>');
    expect(savedOnDisk).toContain('| 天気 | 晴れ |');
    expect(savedOnDisk).toContain('[^1]: 脚注の説明。');
    expect(errors).toEqual([]);
  });

  test('broken YAML front matter blocks save/exit safely; IME composing never misfires shortcuts; saving in Source mode persists', async ({ page }) => {
    const errors = watchErrors(page);
    const puts: string[] = [];
    page.on('request', req => { if (req.method() === 'PUT') puts.push(req.url()); });

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(editorUrl('post.md'));
    await page.getByTestId('source-toggle').click();
    const textarea = page.getByTestId('source-textarea');
    await expect(textarea).toBeVisible();

    // Japanese IME composition must not trigger shortcuts or exit Source mode.
    await textarea.focus();
    await textarea.evaluate(el => {
      el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: 'にほん' }));
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, isComposing: true }));
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, isComposing: true }));
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'm', metaKey: true, ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true, isComposing: true }));
      el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '日本' }));
    });
    await expect(textarea).toBeVisible();

    // Break front matter YAML: error banner appears, Finish is disabled, returning to Editor is blocked, and nothing is written.
    await textarea.fill(RICH_ARTICLE.replace('topics: ["walk", "river"]', 'topics: ["walk",'));
    await expect(page.getByTestId('source-error')).toBeVisible();
    await expect(page.locator('.finish-primary')).toBeDisabled();
    await page.getByRole('button', { name: '本文に戻る' }).click();
    await expect(textarea).toBeVisible();
    await page.waitForTimeout(950);
    expect(puts).toEqual([]);

    // Fix YAML and save directly while staying in Source mode via Cmd/Ctrl+S.
    const fixed = RICH_ARTICLE.replace('夕方の道を歩く[^1]。', '夜の道を歩く[^1]。');
    const savePromise = page.waitForResponse(r => r.url().includes('/api/drafts/text') && r.request().method() === 'PUT');
    await textarea.fill(fixed);
    await expect(page.getByTestId('source-error')).toHaveCount(0);
    await page.keyboard.press(`${MOD}+KeyS`);
    expect((await savePromise).status()).toBe(200);
    await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'saved');

    await page.reload();
    await expect(page.locator('.ProseMirror')).toContainText('夜の道を歩く');
    expect(errors).toEqual([]);
  });

  test('regression: localStorage backup with front matter edit recovers cleanly with 200 (never 409 loop)', async ({ page }) => {
    const errors = watchErrors(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(editorUrl('post.md'));
    await expect(page.locator('.ProseMirror')).toContainText('夕方の道を歩く');

    // Simulate offline failure during a Source mode edit that touches front matter + body.
    await page.route('**/api/drafts/text', route => {
      if (route.request().method() === 'PUT') return route.abort('internetdisconnected');
      return route.continue();
    });

    await page.getByTestId('source-toggle').click();
    const textarea = page.getByTestId('source-textarea');
    const edited = RICH_ARTICLE
      .replace('title: "川沿いの帰り道"', 'title: "オフライン復旧テスト"')
      .replace('夕方の道を歩く[^1]。', 'オフラインで書いた文[^1]。');
    await textarea.fill(edited);
    await page.keyboard.press(`${MOD}+KeyS`);
    await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'failed');

    // Restore network and reload: backup recovery must succeed with 200 (never 409 loop).
    await page.unroute('**/api/drafts/text');
    errors.length = 0;
    const statuses: number[] = [];
    page.on('response', res => {
      if (res.url().includes('/api/drafts/text') && res.request().method() === 'PUT') statuses.push(res.status());
    });

    await page.reload();
    await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'saved', { timeout: 10_000 });
    expect(statuses).toEqual([200]);
    await expect(page.locator('.ProseMirror')).toContainText('オフラインで書いた文');

    // Front matter drawer and disk both have the recovered front matter.
    await page.locator('.editor-shell .fm-toggle').click();
    const titleRow = page.locator('.editor-shell .fm-row').filter({ has: page.locator('dt', { hasText: /^title$/ }) });
    await expect(titleRow.locator('input')).toHaveValue('オフライン復旧テスト');
    const savedOnDisk = await readFile(natFinal('post.md'), 'utf8');
    expect(savedOnDisk).toContain('title: "オフライン復旧テスト"');
    expect(savedOnDisk).toContain('オフラインで書いた文[^1]。');

    // Reloading again writes nothing (backup was cleared after recovery).
    statuses.length = 0;
    await page.reload();
    await expect(page.locator('.ProseMirror')).toContainText('オフラインで書いた文');
    await page.waitForTimeout(900);
    expect(statuses).toEqual([]);
    expect(errors).toEqual([]);
  });

  test('regression: editing body in Source mode invalidates stale inline suggestions instead of persisting misaligned offsets', async ({ page }) => {
    const errors = watchErrors(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${editorUrl('post.md')}&__test=1`);
    await expect(page.locator('.ProseMirror')).toContainText('夕方の道を歩く');

    const injected = await page.evaluate(() => (window as any).__bragiInjectSuggestion('夕方の道を歩く', '夕暮れの道を歩く'));
    expect(injected).toBe(true);
    await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'saved');

    // Switch to Source mode, replace the quoted sentence, and save directly in Source mode.
    await page.getByTestId('source-toggle').click();
    const textarea = page.getByTestId('source-textarea');
    const putReqPromise = page.waitForRequest(r => r.url().includes('/api/drafts/text') && r.method() === 'PUT');
    const putResPromise = page.waitForResponse(r => r.url().includes('/api/drafts/text') && r.request().method() === 'PUT');
    await textarea.fill(RICH_ARTICLE.replace('夕方の道を歩く[^1]。', 'まったく別の文章[^1]。'));
    await page.keyboard.press(`${MOD}+KeyS`);
    const payload = (await putReqPromise).postDataJSON();
    expect((await putResPromise).status()).toBe(200);
    expect(payload.suggestions).toHaveLength(1);
    expect(payload.suggestions[0].status).toBe('invalid');
    expect(payload.suggestions[0].current).toBeUndefined();
    expect(errors).toEqual([]);
  });

  test('regression: openSource racing with ReviewPanel apply never overwrites the applied review text', async ({ page }) => {
    const errors = watchErrors(page);
    const oldUrl = process.env.BRAGI_HERMES_API_URL, oldKey = process.env.BRAGI_HERMES_API_KEY;
    const inputs: string[] = [];
    const hermes = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      if (req.method === 'POST' && req.url === '/v1/runs') {
        inputs.push(JSON.parse(Buffer.concat(chunks).toString()).input);
        res.writeHead(202, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ run_id: `run-${inputs.length}`, status: 'queued' }));
        return;
      }
      const match = req.url?.match(/^\/v1\/runs\/run-(\d+)$/);
      if (req.method === 'GET' && match) {
        const input = inputs[Number(match[1]) - 1];
        const sectionId = input.match(/section_id=(s-[a-f0-9]+)/)![1];
        const sectionSha = input.match(/section_sha=([a-f0-9]{64})/)![1];
        const output = {
          findings: [{
            finding_id: 'f-race',
            section_id: sectionId,
            base_revision: sectionSha,
            anchor: { quote: '夕方の道を歩く[^1]。', occurrence: 1 },
            category: 'auto',
            rationale: 'より自然な表現にします。',
            proposal: '夕暮れの小道を歩く[^1]。',
            decision_required: false,
            source_refs: [],
          }],
        };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ run_id: `run-${match[1]}`, status: 'completed', output: JSON.stringify(output) }));
        return;
      }
      if (req.method === 'GET' && req.url?.includes('/events')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end('');
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const hermesPort = await new Promise<number>(resolve => hermes.listen(0, '127.0.0.1', () => resolve((hermes.address() as { port: number }).port)));
    process.env.BRAGI_HERMES_API_URL = `http://127.0.0.1:${hermesPort}`;
    process.env.BRAGI_HERMES_API_KEY = 'fake-key';

    // Fresh server with review agent enabled via env.
    const reviewTmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-m4-race-')));
    const reviewRoot = path.join(reviewTmp, 'notes');
    await mkdir(reviewRoot);
    await writeFile(path.join(reviewRoot, 'post.md'), RICH_ARTICLE);
    const reviewServer = await createEditorServer({
      port: 0, github: null, taskNotesDir: null, distill: null,
      draftsRoot: path.join(reviewRoot, '.bragi', 'runs'),
      ledgerDir: path.join(reviewRoot, '.bragi', 'ledger'),
      plainRoot: reviewRoot,
    });
    const reviewOrigin = `http://127.0.0.1:${reviewServer.address().port}`;
    const reviewUrl = `${reviewOrigin}/r/${runKey(`${slugFor('post.md')}/v1`)}/?lang=ja`;
    const reviewNatFinal = path.join(reviewRoot, '.bragi', 'runs', slugFor('post.md'), 'v1', '05_final', 'editor', 'text', 'nat-final.md');

    try {
      await page.setViewportSize({ width: 1440, height: 900 });

      // Hold GET /frontmatter and POST /apply independently so we can force the exact interleaving:
      // 1) openSource() starts and suspends on GET /frontmatter (double-click must not issue a 2nd openSource fetch).
      // 2) ReviewPanel apply starts and pauses on POST /apply (reviewApplyBusy=true).
      // 3) GET /frontmatter resolves while /apply is still in-flight (old code opens Source with stale pre-apply body!).
      // 4) POST /apply completes (onApplied fires with the applied review text).
      // 5) Any subsequent Source exit or edit must NEVER overwrite the applied review text!
      let releaseFrontmatter!: () => void;
      const frontmatterGate = new Promise<void>(resolve => { releaseFrontmatter = resolve; });
      let releaseApply!: () => void;
      const applyGate = new Promise<void>(resolve => { releaseApply = resolve; });
      let fmCalls = 0;
      await page.route('**/api/drafts/text/frontmatter', async route => {
        fmCalls += 1;
        await frontmatterGate;
        await route.continue();
      });
      await page.route('**/api/reviews/*/apply', async route => {
        await applyGate;
        await route.continue();
      });

      await page.goto(reviewUrl);
      await expect(page.locator('.ProseMirror')).toContainText('夕方の道を歩く');

      // Start section review and wait for finding card.
      await expect(async () => {
        await page.locator('.ProseMirror > h1').hover();
        await page.getByRole('button', { name: '「川沿いの帰り道」の節を見てもらう' }).click({ timeout: 2000 });
      }).toPass({ timeout: 15_000 });
      const card = page.locator('.review-card[data-finding-id="f-race"]');
      await expect(card).toBeVisible();

      // Click Source toggle twice rapidly while /frontmatter is held.
      await page.getByTestId('source-toggle').click();
      await page.getByTestId('source-toggle').click();

      // Start ReviewPanel apply (in-flight, held on applyGate).
      const applyPromise = page.waitForResponse(r => r.url().includes('/apply') && r.request().method() === 'POST');
      await card.getByRole('button', { name: '採る', exact: true }).click();
      await page.waitForTimeout(100);

      // Release /frontmatter while apply is still in-flight!
      releaseFrontmatter();
      await page.waitForTimeout(150);

      // Now release /apply so onApplied fires.
      releaseApply();
      expect((await applyPromise).status()).toBe(200);
      await page.waitForTimeout(200);

      // Double-click must not have fired duplicate openSource /frontmatter fetches (1 drawer + at most 1 openSource).
      expect(fmCalls).toBeLessThanOrEqual(2);

      // If Source opened (it shouldn't while reviewApplyBusy), exiting or typing must NEVER revert the applied review.
      if (await page.getByTestId('source-textarea').count()) {
        await expect(page.getByTestId('source-textarea')).toContainText('夕暮れの小道を歩く');
        await page.getByRole('button', { name: '本文に戻る' }).click();
      }
      await expect(page.locator('.ProseMirror')).toContainText('夕暮れの小道を歩く');
      await page.waitForTimeout(900);
      expect(await readFile(reviewNatFinal, 'utf8')).toContain('夕暮れの小道を歩く[^1]。');
      expect(errors).toEqual([]);
    } finally {
      await new Promise(resolve => reviewServer.close(resolve));
      await new Promise(resolve => hermes.close(resolve));
      await rm(reviewTmp, { recursive: true, force: true });
      if (oldUrl === undefined) delete process.env.BRAGI_HERMES_API_URL; else process.env.BRAGI_HERMES_API_URL = oldUrl;
      if (oldKey === undefined) delete process.env.BRAGI_HERMES_API_KEY; else process.env.BRAGI_HERMES_API_KEY = oldKey;
    }
  });

  test('visual evidence captures for Editor and Source (light/dark, 1440/390) have no overflow or console errors', async ({ page }) => {
    const errors = watchErrors(page);
    await mkdir(EVIDENCE, { recursive: true });
    for (const [scheme, viewport, tag] of [
      ['light', { width: 1440, height: 900 }, '1440-light'],
      ['dark', { width: 1440, height: 900 }, '1440-dark'],
      ['light', { width: 390, height: 844 }, '390-light'],
    ] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize(viewport);
      await page.goto(editorUrl('post.md'));
      await expect(page.locator('.ProseMirror')).toContainText('夕方の道を歩く');
      await expectNoHorizontalOverflow(page, viewport.width, 'main.app');
      await page.screenshot({ path: path.join(EVIDENCE, `editor-${tag}.png`) });

      if (viewport.width > 760) {
        await page.getByTestId('source-toggle').click();
      } else {
        await page.locator('.mobile-menu-trigger').click();
        await page.getByRole('button', { name: /Markdown 原文で見る/ }).click();
      }
      await expect(page.getByTestId('source-textarea')).toBeVisible();
      await expectNoHorizontalOverflow(page, viewport.width, 'main.app');
      await page.screenshot({ path: path.join(EVIDENCE, `source-${tag}.png`) });
    }
    expect(errors).toEqual([]);
  });
});

test.describe('M4 Settings MCP agent instructions copy', () => {
  let tmp: string, vault: string, server: any, origin: string;

  test.beforeEach(async () => {
    tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-m4-settings-')));
    vault = path.join(tmp, 'ノート');
    await mkdir(path.join(vault, '記事'), { recursive: true });
    await writeFile(path.join(vault, '記事', '一.md'), '# 一\n\n本文です。\n');
    await mkdir(path.join(vault, '.obsidian'), { recursive: true });
    const bin = path.join(tmp, 'bin');
    await mkdir(bin);
    await writeFile(path.join(bin, 'claude'), '#!/bin/sh\n');
    await chmod(path.join(bin, 'claude'), 0o755);
    const configFile = path.join(tmp, 'app', 'bragi.config.json');
    const scope = { kind: 'obsidian', folders: ['記事'] };
    await mkdir(path.dirname(configFile), { recursive: true });
    await writeFile(configFile, JSON.stringify({ layout: 'plain', vault, drafts: '.bragi/runs', ledger: '.bragi/ledger', proposals: '.bragi/proposals', agent: 'claude', scope }));
    const env = { PATH: bin, APPDATA: path.join(tmp, 'AppData'), BRAGI_AGENT: 'claude' };
    const setup = { configFile, home: tmp, env, keychain: () => null, storeKey: async () => true, lookup: { home: tmp, systemDirs: [] } };
    server = await createEditorServer({
      port: 0, desktopToken: null, webhookUrl: undefined, github: null, taskNotesDir: null, distill: null,
      draftsRoot: path.join(vault, '.bragi', 'runs'),
      ledgerDir: path.join(vault, '.bragi', 'ledger'),
      proposalsDir: path.join(vault, '.bragi', 'proposals'),
      plainRoot: vault, scope, setup,
      activityLog: createActivityLog(path.join(tmp, 'app', 'activation.jsonl')),
    });
    origin = `http://127.0.0.1:${server.address().port}`;
  });

  test.afterEach(async () => {
    if (server) await new Promise(r => server.close(r));
    server = null;
    await rm(tmp, { recursive: true, force: true });
  });

  for (const lang of ['ja', 'en'] as const) {
    const d = (lang === 'ja' ? ja : en) as Record<string, any>;
    test(`copies portable agent instructions (${lang}) via Clipboard API and fallback, without paths or secrets`, async ({ page }) => {
      const errors = watchErrors(page);
      await page.addInitScript(() => {
        const w = window as any;
        w.__copied = [];
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: { writeText: async (text: string) => { w.__copied.push(text); } },
        });
      });

      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(`${origin}/?lang=${lang}#/settings`);
      const copyBtn = page.getByTestId('copy-agent-prompt');
      await expect(copyBtn).toBeVisible();
      await expect(copyBtn).toHaveText(d['settings.mcp.promptCopy']);
      // Settings page must keep Brand Book no-middle-dot rule.
      expect(await page.getByTestId('settings').innerText()).not.toMatch(/[·・]/);

      await copyBtn.click();
      await expect(page.getByTestId('copy-agent-prompt-status')).toContainText(d['settings.mcp.promptCopied']);
      await expect(copyBtn).toBeEnabled();

      const copied: string = await page.evaluate(() => (window as any).__copied[0]);
      expect(copied).toBeTruthy();
      for (const tool of ['list_drafts', 'get_draft', 'get_context', 'get_candidates', 'get_recurrence', 'propose_decision']) {
        expect(copied).toContain(`\`${tool}\``);
      }
      expect(copied).not.toContain(tmp);
      expect(copied).not.toMatch(/\/(?:Users|home|private|tmp|var)\//);
      expect(copied).not.toMatch(/[A-Z]:\\/);
      expect(copied).not.toMatch(/sk-|ghp_|ANTHROPIC_API_KEY/);

      // Fallback path when Clipboard API rejects: execCommand('copy') succeeds cleanly.
      await page.evaluate(() => {
        const w = window as any;
        w.__fallbackCalled = false;
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: { writeText: async () => { throw new Error('denied'); } },
        });
        document.execCommand = (cmd: string) => { if (cmd === 'copy') { w.__fallbackCalled = true; return true; } return false; };
      });
      await copyBtn.click();
      await expect(page.getByTestId('copy-agent-prompt-status')).toContainText(d['settings.mcp.promptCopied']);
      expect(await page.evaluate(() => (window as any).__fallbackCalled)).toBe(true);
      expect(errors).toEqual([]);
    });
  }

  test('visual evidence captures for Settings MCP (light/dark, 1440/390) have no overflow', async ({ page }) => {
    const errors = watchErrors(page);
    await mkdir(EVIDENCE, { recursive: true });
    for (const [scheme, viewport, tag] of [
      ['light', { width: 1440, height: 900 }, '1440-light'],
      ['dark', { width: 1440, height: 900 }, '1440-dark'],
      ['light', { width: 390, height: 844 }, '390-light'],
    ] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize(viewport);
      await page.goto(`${origin}/?lang=ja#/settings`);
      await expect(page.getByTestId('copy-agent-prompt')).toBeVisible();
      await expectNoHorizontalOverflow(page, viewport.width, 'main.settings');
      await page.locator('[data-section="mcp"]').scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(EVIDENCE, `settings-mcp-${tag}.png`) });
    }
    expect(errors).toEqual([]);
  });
});
