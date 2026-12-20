import { test, expect, type Page } from '@playwright/test';
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
// @ts-expect-error a plain .mjs module without types
import { createEditorServer } from '../../server.mjs';
import { testSecrets } from '../fixtures/secret-store.mjs';
// @ts-expect-error a plain .mjs module without types
import { createActivityLog } from '../../activity.mjs';

const EVIDENCE_DIR = process.env.BRAGI_EVIDENCE_DIR || '';

async function maybeShot(page: Page, name: string, fullPage = false) {
  if (!EVIDENCE_DIR) return;
  await page.evaluate(() => Promise.all(document.getAnimations({ subtree: true }).filter(a => a.effect?.getComputedTiming().iterations !== Infinity).map(a => a.finished.catch(() => {}))));
  await mkdir(EVIDENCE_DIR, { recursive: true });
  await page.screenshot({ path: path.join(EVIDENCE_DIR, name), fullPage });
}

function unsetAgentEnv() {
  const saved: Record<string, string | undefined> = {};
  for (const key of ['BRAGI_AGENT', 'BRAGI_CLAUDE_BIN', 'BRAGI_ANTHROPIC_API_KEY', 'BRAGI_HERMES_API_URL', 'BRAGI_HERMES_API_KEY', 'HERMES_API_URL', 'HERMES_API_KEY']) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  return () => {
    for (const [key, val] of Object.entries(saved)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  };
}

async function startPlain({ desktop = true, sample = false, extraFiles = [] as [string, string][] } = {}) {
  const restore = unsetAgentEnv();
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-def-e2e-')));
  const vault = path.join(tmp, 'notes');
  await mkdir(vault, { recursive: true });
  if (extraFiles.length === 0) {
    await writeFile(path.join(vault, 'first.md'), '---\ntitle: First Draft\n---\n\nこれはサンプルの最初の段落です。\n\n## 次の節\n\n二番目の段落です。\n');
    await writeFile(path.join(vault, 'second.md'), '---\ntitle: Second Draft\n---\n\n別の原稿の本文です。\n');
  } else {
    for (const [rel, body] of extraFiles) {
      const full = path.join(vault, rel);
      await mkdir(path.dirname(full), { recursive: true });
      await writeFile(full, body);
    }
  }
  const configFile = path.join(tmp, 'app', 'bragi.config.json');
  await mkdir(path.dirname(configFile), { recursive: true });
  const scope = { kind: sample ? 'sample' : 'folder', folders: [''] };
  await writeFile(configFile, JSON.stringify({ layout: 'plain', vault, drafts: '.bragi/runs', ledger: '.bragi/ledger', proposals: '.bragi/proposals', scope }));
  const emptyBin = path.join(tmp, 'empty-bin');
  await mkdir(emptyBin, { recursive: true });
  const env = { PATH: emptyBin, APPDATA: path.join(tmp, 'AppData') };
  const setup = { configFile, home: tmp, env, secrets: testSecrets({ stored: [] }), lookup: { home: tmp, systemDirs: [] } };
  const server = await createEditorServer({
    port: 0,
    desktopToken: null,
    webhookUrl: undefined,
    github: null,
    taskNotesDir: null,
    distill: null,
    draftsRoot: path.join(vault, '.bragi', 'runs'),
    ledgerDir: path.join(vault, '.bragi', 'ledger'),
    proposalsDir: path.join(vault, '.bragi', 'proposals'),
    plainRoot: vault,
    scope,
    ...(desktop ? { setup, activityLog: createActivityLog(path.join(tmp, 'app', 'activation.jsonl')) } : {}),
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    tmp,
    vault,
    origin,
    close: async () => {
      await new Promise(resolve => server.close(resolve));
      await rm(tmp, { recursive: true, force: true });
      restore();
    },
  };
}

async function startSetup() {
  const restore = unsetAgentEnv();
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-def-setup-')));
  const configFile = path.join(tmp, 'app', 'bragi.config.json');
  await mkdir(path.dirname(configFile), { recursive: true });
  await writeFile(configFile, '{}\n');
  const emptyBin = path.join(tmp, 'empty-bin');
  await mkdir(emptyBin, { recursive: true });
  const env = { PATH: emptyBin, APPDATA: path.join(tmp, 'AppData') };
  const server = await createEditorServer({
    port: 0,
    desktopToken: null,
    github: null,
    taskNotesDir: null,
    setup: { configFile, home: tmp, env, secrets: testSecrets({ stored: [] }), lookup: { home: tmp, systemDirs: [] } },
    activityLog: createActivityLog(path.join(tmp, 'app', 'activation.jsonl')),
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    tmp,
    origin,
    close: async () => {
      await new Promise(resolve => server.close(resolve));
      await rm(tmp, { recursive: true, force: true });
      restore();
    },
  };
}

test('DEF-01: agent=none shows localized setup guidance on Cmd+K, Cmd+Shift+K, and disables menu review without 503', async ({ page }) => {
  const app = await startPlain({ desktop: true, sample: true });
  const consoleErrors: string[] = [];
  const badPosts: string[] = [];
  page.on('console', msg => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
  page.on('request', req => {
    if (req.method() === 'POST' && /\/api\/(edits|asks|reviews)/.test(req.url())) badPosts.push(req.url());
  });
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${app.origin}/?lang=ja`);
    await page.locator('[data-testid="untouched-files"] a.open').first().click();
    await expect(page.locator('.ProseMirror')).toBeVisible();

    const paragraph = page.locator('.ProseMirror p').first();
    await paragraph.click();
    await page.keyboard.press('Meta+a');
    await paragraph.click();
    await page.keyboard.press('Meta+k');

    const dialog = page.locator('.inline-request');
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('エージェントがまだ設定されていません');
    await expect(dialog).toContainText('「エージェント・MCP」');
    await expect(dialog).not.toContainText('Agent API is not configured');
    await expect(dialog.locator('a[href="/#/settings"]')).toBeVisible();
    const fit1440 = await page.evaluate(() => {
      const box = document.querySelector('.inline-request')!.getBoundingClientRect();
      return { overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth, inside: box.left >= 0 && box.right <= window.innerWidth };
    });
    expect(fit1440).toEqual({ overflow: false, inside: true });
    await maybeShot(page, 'def01-noagent-cmdk-1440-ja.png');

    await page.setViewportSize({ width: 375, height: 812 });
    const fit375 = await page.evaluate(() => {
      const box = document.querySelector('.inline-request')!.getBoundingClientRect();
      return {
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        noticeOverflow: (() => { const p = document.querySelector('.inline-request-notice')!; return p.scrollWidth > p.clientWidth; })(),
        inside: box.left >= 0 && box.right <= window.innerWidth,
      };
    });
    expect(fit375).toEqual({ overflow: false, noticeOverflow: false, inside: true });
    await maybeShot(page, 'def01-noagent-cmdk-375-ja.png');
    await page.setViewportSize({ width: 1440, height: 900 });

    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);

    await page.keyboard.press('Meta+Shift+k');
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('エージェントがまだ設定されていません');
    await expect(dialog).toContainText('「エージェント・MCP」');
    await expect(dialog.locator('a[href="/#/settings"]')).toBeVisible();
    await page.keyboard.press('Escape');

    await page.getByRole('button', { name: '編集メニュー' }).click();
    const reviewItem = page.getByRole('menuitem', { name: /この節をレビュー/ });
    await expect(reviewItem).toBeDisabled();
    await expect(reviewItem).toContainText('エージェント未設定');
    await maybeShot(page, 'def01-noagent-menu-1440-ja.png');

    expect(badPosts).toEqual([]);
    expect(consoleErrors).toEqual([]);
  } finally {
    await app.close();
  }
});

test('DEF-01: CLI mode shows BRAGI_AGENT=claude guidance and handles 503 code agent_unconfigured cleanly', async ({ page }) => {
  const app = await startPlain({ desktop: false });
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${app.origin}/?lang=ja`);
    await page.locator('[data-testid="untouched-files"] a.open').first().click();
    await expect(page.locator('.ProseMirror')).toBeVisible();

    await page.locator('.ProseMirror p').first().click();
    await page.keyboard.press('Meta+k');
    const dialog = page.locator('.inline-request');
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('BRAGI_AGENT=claude');
    await expect(dialog).not.toContainText('BRAGI_CLAUDE_BIN');
    await expect(dialog).not.toContainText('Agent API is not configured');
    await page.keyboard.press('Escape');

    // Defense-in-depth: if /api/edits/enabled raced and returned true, a 503 agent_unconfigured response is still localized.
    await page.route('**/api/edits/enabled', route => route.fulfill({ json: { enabled: true, agent: 'mock' } }));
    await page.route('**/api/edits', route => route.fulfill({ status: 503, json: { error: 'Agent API is not configured', code: 'agent_unconfigured' } }));
    await page.reload();
    await expect(page.locator('.ProseMirror')).toBeVisible();
    const p = page.locator('.ProseMirror p').first();
    await p.click();
    await page.evaluate(() => {
      const el = document.querySelector('.ProseMirror p');
      if (!el?.firstChild) return;
      const range = document.createRange();
      range.setStart(el.firstChild, 0);
      range.setEnd(el.firstChild, Math.min(4, el.firstChild.textContent?.length ?? 0));
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
    });
    await page.keyboard.press('Meta+k');
    await expect(dialog.locator('input')).toBeVisible();
    await dialog.locator('input').fill('短くして');
    await dialog.locator('input').press('Enter');
    await expect(dialog.locator('.inline-request-error')).toContainText('BRAGI_AGENT=claude');
    await expect(dialog).not.toContainText('BRAGI_CLAUDE_BIN');
    await expect(dialog).not.toContainText('Agent API is not configured');
  } finally {
    await app.close();
  }
});

test('DEF-01: /api/reviews/enabled failure does not falsely show agent-unconfigured in the editor menu', async ({ page }) => {
  const app = await startPlain({ desktop: true, sample: true });
  try {
    await page.route('**/api/reviews/enabled*', route => route.fulfill({ status: 500, json: { error: 'boom' } }));
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${app.origin}/?lang=ja`);
    await page.locator('[data-testid="untouched-files"] a.open').first().click();
    await expect(page.locator('.ProseMirror')).toBeVisible();
    await page.getByRole('button', { name: '編集メニュー' }).click();
    const reviewItem = page.getByRole('menuitem', { name: /この節をレビュー/ });
    await expect(reviewItem).toBeVisible();
    await expect(reviewItem).toBeEnabled();
    await expect(reviewItem).not.toContainText('エージェント未設定');
  } finally {
    await app.close();
  }
});

test('PR #179 gate blocker 1: /api/edits/enabled and /api/asks/enabled 500 do not block Cmd+K or Cmd+Shift+K', async ({ page }) => {
  const app = await startPlain({ desktop: true, sample: true });
  try {
    await page.route('**/api/edits/enabled', route => route.fulfill({ status: 500, json: { error: 'boom' } }));
    await page.route('**/api/asks/enabled', route => route.fulfill({ status: 500, json: { error: 'boom' } }));
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${app.origin}/?lang=ja`);
    await page.locator('[data-testid="untouched-files"] a.open').first().click();
    await expect(page.locator('.ProseMirror')).toBeVisible();

    await page.evaluate(() => {
      const el = document.querySelector('.ProseMirror p');
      if (!el?.firstChild) return;
      const range = document.createRange();
      range.setStart(el.firstChild, 0);
      range.setEnd(el.firstChild, Math.min(4, el.firstChild.textContent?.length ?? 0));
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
      (document.querySelector('.ProseMirror') as HTMLElement)?.focus();
    });

    await page.keyboard.press('Meta+k');
    const inlineDialog = page.locator('.inline-request');
    await expect(inlineDialog).toBeVisible();
    await expect(inlineDialog.locator('.inline-request-notice')).toHaveCount(0);
    await expect(inlineDialog.locator('input')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(inlineDialog).toHaveCount(0);

    await page.keyboard.press('Meta+Shift+k');
    const askCard = page.locator('.ask-card');
    await expect(askCard).toBeVisible();
    await expect(page.locator('.inline-request-notice')).toHaveCount(0);
  } finally {
    await app.close();
  }
});

test('PR #179 gate blocker 2: re-probes enabled endpoints on focus and shortcut press after agent setup in another tab', async ({ page }) => {
  const app = await startPlain({ desktop: true, sample: true });
  let enabled = false;
  try {
    await page.route('**/api/edits/enabled', route => route.fulfill({ json: { enabled, agent: enabled ? 'mock' : null } }));
    await page.route('**/api/asks/enabled', route => route.fulfill({ json: { enabled, agent: enabled ? 'mock' : null } }));
    await page.route('**/api/reviews/enabled*', route => route.fulfill({ json: { enabled, agent: enabled ? 'mock' : null } }));
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${app.origin}/?lang=ja`);
    await page.locator('[data-testid="untouched-files"] a.open').first().click();
    await expect(page.locator('.ProseMirror')).toBeVisible();

    const selectWord = () => page.evaluate(() => {
      const el = document.querySelector('.ProseMirror p');
      if (!el?.firstChild) return;
      const range = document.createRange();
      range.setStart(el.firstChild, 0);
      range.setEnd(el.firstChild, Math.min(4, el.firstChild.textContent?.length ?? 0));
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
      (document.querySelector('.ProseMirror') as HTMLElement)?.focus();
    });

    await selectWord();
    await page.keyboard.press('Meta+k');
    await expect(page.locator('.inline-request-notice')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('.inline-request')).toHaveCount(0);

    // Agent is configured in another tab while this tab still holds false.
    enabled = true;

    // Shortcut press itself re-probes and immediately opens the real input dialog.
    await selectWord();
    await page.keyboard.press('Meta+k');
    await expect(page.locator('.inline-request input')).toBeVisible();
    await expect(page.locator('.inline-request-notice')).toHaveCount(0);
    await page.keyboard.press('Escape');

    // Switch back to false, verify menu disables, then flip true and trigger focus re-probe.
    enabled = false;
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.getByRole('button', { name: '編集メニュー' }).click();
    const reviewItem = page.getByRole('menuitem', { name: /この節をレビュー/ });
    await expect(reviewItem).toBeDisabled();
    await expect(reviewItem).toContainText('エージェント未設定');
    await page.keyboard.press('Escape');

    enabled = true;
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.getByRole('button', { name: '編集メニュー' }).click();
    await expect(reviewItem).toBeEnabled();
    await expect(reviewItem).not.toContainText('エージェント未設定');
    await page.keyboard.press('Escape');

    // Flip false -> true for Cmd+Shift+K without a focus event in between.
    enabled = false;
    const askRefreshed = page.waitForResponse(r => r.url().includes('/api/asks/enabled'));
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await askRefreshed;
    await page.keyboard.press('Meta+Shift+k');
    await expect(page.locator('.inline-request-notice')).toBeVisible();
    await page.keyboard.press('Escape');
    enabled = true;
    await page.keyboard.press('Meta+Shift+k');
    await expect(page.locator('.ask-card')).toBeVisible();
    await expect(page.locator('.inline-request-notice')).toHaveCount(0);
  } finally {
    await app.close();
  }
});

test('DEF-02: Setup input is never crushed <= 700px and primary controls stay >= 44px across 641-760px and phones', async ({ page }) => {
  const app = await startSetup();
  const folder = path.join(app.tmp, 'sample-folder');
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, 'hello.md'), '# Hello\n\nBody text.\n');
  try {
    for (const vp of [
      { width: 641, height: 900, shot1: 'def02-setup-step1-641x900-ja.png', shot3: 'def02-setup-step3-641x900-ja.png' },
      { width: 700, height: 900 },
      { width: 375, height: 812, shot1: 'def02-setup-step1-375x812-ja.png' },
      { width: 320, height: 667 },
    ]) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.goto(`${app.origin}/?lang=ja`);
      await page.locator('.setup-card-kind').first().click();
      const input = page.locator('.setup-path-input');
      await expect(input).toBeVisible();
      await page.waitForTimeout(250);
      const metrics1 = await page.evaluate(() => {
        const h = (sel: string) => Math.round(document.querySelector(sel)?.getBoundingClientRect().height ?? 0);
        return {
          input: h('.setup-path-input'),
          go: h('.setup-reveal-go'),
          other: h('.setup-other-toggle'),
          overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        };
      });
      expect(metrics1.input, `${vp.width} input`).toBeGreaterThanOrEqual(44);
      expect(metrics1.go, `${vp.width} reveal-go`).toBeGreaterThanOrEqual(44);
      expect(metrics1.other, `${vp.width} other-toggle`).toBeGreaterThanOrEqual(44);
      expect(metrics1.overflow, `${vp.width} step1 overflow`).toBe(false);
      if (vp.shot1) await maybeShot(page, vp.shot1);

      await input.fill(folder);
      await page.locator('.setup-reveal-go').click();
      await expect(page.locator('.setup-back')).toBeVisible();
      expect(Math.round((await page.locator('.setup-back').boundingBox())?.height ?? 0), `${vp.width} step2 back`).toBeGreaterThanOrEqual(44);
      await page.locator('.setup-go').click();
      for (const agent of ['claude', 'codex']) {
        const card = page.locator(`[data-agent="${agent}"]`);
        for (const selector of ['.setup-act-btn', '.setup-act-quiet']) {
          const control = card.locator(selector);
          await expect(control).toBeVisible();
          expect(Math.round((await control.boundingBox())!.height), `${vp.width} ${agent} ${selector}`).toBeGreaterThanOrEqual(44);
        }
      }
      const metrics3 = await page.evaluate(() => {
        const h = (sel: string) => Math.round(document.querySelector(sel)?.getBoundingClientRect().height ?? 0);
        return {
          back: h('.setup-back'),
          overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        };
      });
      expect(metrics3.back, `${vp.width} step3 back`).toBeGreaterThanOrEqual(44);
      expect(metrics3.overflow, `${vp.width} step3 overflow`).toBe(false);
      if (vp.shot3) await maybeShot(page, vp.shot3);
    }
  } finally {
    await app.close();
  }
});

test('DEF-03: Settings at 320x667 has zero label/control overlap across JA/EN and Light/Dark', async ({ page }) => {
  const app = await startPlain({ desktop: true, sample: true });
  try {
    await page.setViewportSize({ width: 320, height: 667 });
    for (const lang of ['ja', 'en'] as const) {
      for (const scheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme: scheme });
        await page.goto(`${app.origin}/?lang=${lang}#/settings`);
        await expect(page.locator('.settings-row.is-single').first()).toBeVisible();
        await page.evaluate(s => document.documentElement.setAttribute('data-theme', s), scheme);
        const result = await page.evaluate(() => {
          const overlaps: string[] = [];
          for (const row of document.querySelectorAll('.settings-row.is-single')) {
            const h2 = row.querySelector('h2')?.getBoundingClientRect();
            const seg = row.querySelector('.settings-segments')?.getBoundingClientRect();
            if (!h2 || !seg) continue;
            const xOverlap = Math.min(h2.right, seg.right) - Math.max(h2.left, seg.left);
            const yOverlap = Math.min(h2.bottom, seg.bottom) - Math.max(h2.top, seg.top);
            if (xOverlap > 0 && yOverlap > 0) overlaps.push(`${row.querySelector('h2')?.textContent}: ${Math.round(xOverlap)}x${Math.round(yOverlap)}`);
          }
          return {
            overlaps,
            overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
          };
        });
        expect(result.overlaps, `${lang}/${scheme} overlaps`).toEqual([]);
        expect(result.overflow, `${lang}/${scheme} overflow`).toBe(false);
        if (lang === 'ja') await maybeShot(page, `def03-settings-320x667-ja-${scheme}.png`, true);
      }
    }
  } finally {
    await app.close();
  }
});

test('DEF-08: Read-only folder is caught on Step 1 before advancing, and selecting a writable folder recovers', async ({ page }) => {
  const app = await startSetup();
  const readonlyDir = path.join(app.tmp, 'readonly-dir');
  const writableDir = path.join(app.tmp, 'writable-dir');
  await mkdir(readonlyDir, { recursive: true });
  await mkdir(writableDir, { recursive: true });
  await writeFile(path.join(readonlyDir, 'a.md'), '# Locked\n\nText.\n');
  await writeFile(path.join(writableDir, 'b.md'), '# Open\n\nText.\n');
  await chmod(readonlyDir, 0o555);
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${app.origin}/?lang=ja`);
    await page.locator('.setup-card-kind').first().click();
    await page.locator('.setup-path-input').fill(readonlyDir);
    await page.locator('.setup-reveal-go').click();

    await expect(page.locator('.setup-error')).toHaveText('そのフォルダには書き込めません。');
    await expect(page.locator('.setup-path-input')).toBeVisible();
    await expect(page.locator('.setup-stepof')).toContainText('1 / 3');
    await maybeShot(page, 'def08-readonly-early-1440-ja.png');

    await page.locator('.setup-path-input').fill(writableDir);
    await page.locator('.setup-reveal-go').click();
    await expect(page.locator('.setup-stepof')).toContainText('2 / 3');
    await expect(page.locator('.setup-error')).toHaveCount(0);
  } finally {
    await chmod(readonlyDir, 0o755).catch(() => {});
    await app.close();
  }
});

test('DEF-09: Dashboard untouched files heading aligns with other sections and spaces label and count', async ({ page }) => {
  const app = await startPlain({ desktop: true, sample: true });
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    for (const lang of ['ja', 'en'] as const) {
      await page.goto(`${app.origin}/?lang=${lang}`);
      const head = page.locator('[data-testid="untouched-files"] .q-untouched-head');
      await expect(head).toBeVisible();
      const layout = await page.evaluate(() => {
        const box = document.querySelector('.q-untouched-head')!;
        const h2 = box.querySelector('h2')!;
        const count = box.querySelector('.q-count')!;
        const csBox = getComputedStyle(box);
        const csH2 = getComputedStyle(h2);
        const range = document.createRange();
        range.selectNodeContents(h2.firstChild!);
        const labelRect = range.getBoundingClientRect();
        const countRect = count.getBoundingClientRect();
        return {
          paddingLeft: parseFloat(csBox.paddingLeft),
          fontSize: parseFloat(csH2.fontSize),
          height: box.getBoundingClientRect().height,
          labelToCountGap: countRect.left - labelRect.right,
        };
      });
      expect(layout.paddingLeft, `${lang} paddingLeft`).toBe(20);
      expect(layout.fontSize, `${lang} fontSize`).toBe(12);
      expect(layout.height, `${lang} height`).toBe(28);
      expect(layout.labelToCountGap, `${lang} gap`).toBeGreaterThanOrEqual(6);
      await maybeShot(page, `def09-dashboard-untouched-1440-${lang}.png`);
    }

    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto(`${app.origin}/?lang=ja`);
    const head375 = page.locator('[data-testid="untouched-files"] .q-untouched-head');
    await expect(head375).toBeVisible();
    const mobileLayout = await page.evaluate(() => {
      const box = document.querySelector('.q-untouched-head')!;
      const row = document.querySelector('[data-testid="untouched-files"] .q-row')!;
      const csBox = getComputedStyle(box);
      const csRow = getComputedStyle(row);
      return {
        paddingLeft: csBox.paddingLeft,
        paddingRight: csBox.paddingRight,
        rowPaddingLeft: csRow.paddingLeft,
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      };
    });
    expect(mobileLayout.paddingLeft).toBe('16px');
    expect(mobileLayout.paddingRight).toBe('16px');
    expect(mobileLayout.paddingLeft).toBe(mobileLayout.rowPaddingLeft);
    expect(mobileLayout.overflow).toBe(false);
    await maybeShot(page, 'def09-dashboard-untouched-375-ja.png');
  } finally {
    await app.close();
  }
});

test('DEF-10: Finish confirm dialog reports frontmatter-only edits and reverts to unchanged when restored', async ({ page }) => {
  const app = await startPlain({ desktop: true, sample: true });
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${app.origin}/?lang=ja`);
    await page.locator('[data-testid="untouched-files"] a.open').first().click();
    await expect(page.locator('.ProseMirror')).toBeVisible();

    await page.locator('.fm-toggle').click();
    const titleInput = page.locator('.fm-row[data-key="title"] input');
    await expect(titleInput).toBeVisible();
    await titleInput.fill('After Title Only');
    await titleInput.blur();
    await expect(page.locator('.fm-save')).toContainText('保存済み');

    await page.locator('.finish-primary').click();
    const dialog = page.locator('dialog.finish-confirm[open]');
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('「原稿の情報」の変更を保存し、この原稿を完了にします。');
    await expect(dialog).not.toContainText('変更はありません');
    await maybeShot(page, 'def10-frontmatter-finish-1440-ja.png');

    await dialog.getByRole('button', { name: '編集に戻る' }).click();
    await titleInput.fill('First Draft');
    await titleInput.blur();
    await expect(page.locator('.fm-save')).toContainText('保存済み');

    await page.locator('.finish-primary').click();
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('変更はありません。このまま完了にします。');
  } finally {
    await app.close();
  }
});
