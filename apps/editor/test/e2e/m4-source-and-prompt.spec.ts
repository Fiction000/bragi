// M4: Whole-article raw Markdown (Source) toggle & Settings MCP agent instructions copy.
import { test, expect, type Page } from '@playwright/test';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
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
