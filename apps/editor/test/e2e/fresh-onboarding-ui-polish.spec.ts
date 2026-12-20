// Regression suite for PR-B (item 269):
// P1-1: Step 3 agent picker overflow, heading/radio collision, default NO_AGENT, EN vignette space
// P1-2: Desktop Settings 4-button layout collapse
// P1-3: Settings HTTP MCP command/server name and empty webhook default name
// P1-4: Inline comment margin textarea auto-grow (typing + reload + no adjacent overlap)
// P1-5: Finish screen no-agent guidance card (desktop settings link / CLI env hint)
// P1-6: CLI/CMS finish screen accurate save copy (not write-back) and CLI agent error hint
import { test, expect, type Page } from '@playwright/test';
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
// @ts-expect-error plain .mjs module without types
import { createEditorServer } from '../../server.mjs';
import { testSecrets } from '../fixtures/secret-store.mjs';
// @ts-expect-error plain .mjs module without types
import { createActivityLog } from '../../activity.mjs';
// @ts-expect-error plain .mjs module without types
import { ProviderError } from '../../providers/errors.mjs';
import ja from '../../src/locales/ja.ts';
import en from '../../src/locales/en.ts';

const SHOT_DIR = process.env.BRAGI_PRB_SCREENSHOT_DIR || '';

async function maybeShot(page: Page, name: string, fullPage = false) {
  if (!SHOT_DIR) return;
  await page.evaluate(async () => {
    await document.fonts.ready;
    await Promise.allSettled(document.getAnimations({ subtree: true }).map(a => a.finished));
  });
  await mkdir(SHOT_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SHOT_DIR, name), fullPage });
}

function intersects(a: { x: number; y: number; width: number; height: number }, b: { x: number; y: number; width: number; height: number }, pad = 0) {
  return a.x < b.x + b.width - pad && a.x + a.width > b.x + pad && a.y < b.y + b.height - pad && a.y + a.height > b.y + pad;
}

test.describe('P1-1: Step 3 agent picker layout, default choice, and EN vignette', () => {
  for (const lang of ['ja', 'en'] as const) {
    const d = (lang === 'ja' ? ja : en) as Record<string, string>;
    test(`${lang}: no CLI defaults to Start without an agent, input stays inside card, zero heading/radio overlap`, async ({ page }) => {
      const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-prb-step3-')));
      const emptyBin = path.join(tmp, 'empty-bin');
      await mkdir(emptyBin, { recursive: true });
      const configFile = path.join(tmp, 'app', 'bragi.config.json');
      await mkdir(path.dirname(configFile), { recursive: true });
      const server = await createEditorServer({
        port: 0,
        desktopToken: null,
        webhookUrl: undefined,
        github: null,
        taskNotesDir: null,
        distill: null,
        setup: {
          configFile,
          home: tmp,
          env: { PATH: emptyBin, APPDATA: path.join(tmp, 'AppData') },
          secrets: testSecrets(),
          lookup: { home: tmp, systemDirs: [] },
        },
      });
      const origin = `http://127.0.0.1:${server.address().port}`;
      try {
        for (const vp of [{ width: 1280, height: 800 }, { width: 1540, height: 1020 }]) {
          await page.setViewportSize(vp);
          await page.goto(`${origin}/?lang=${lang}`);
          if (lang === 'en') {
            const vignette = await page.locator('.setup-vignette-line').innerText();
            expect(vignette).not.toContain('doesdrag.');
            expect(vignette).toContain('does drag.');
          }
          await page.getByRole('button', { name: d['setup.sample.link'] }).click();
          await expect(page.getByRole('heading', { name: d['setup.agent.title'] })).toBeVisible();

          // Default choice when no CLI and no API key is configured must be NO_AGENT so Start Bragi is immediately enabled.
          await expect(page.getByRole('radio', { name: d['setup.agent.none.name'] })).toBeChecked();
          await expect(page.getByRole('button', { name: d['setup.start'] })).toBeEnabled();

          // Switch to Anthropic API key card to reveal input.setup-key and verify geometry.
          await page.locator('.setup-card[data-agent="anthropic"]').click();
          const keyInput = page.locator('input.setup-key');
          await expect(keyInput).toBeVisible();
          // Start Bragi stays clickable with inline helper; pressing with empty key marks aria-invalid and focuses keyInput.
          await expect(page.getByRole('button', { name: d['setup.start'] })).toBeEnabled();
          await expect(page.locator('.setup-key-hint')).toBeVisible();
          await page.evaluate(() => Promise.allSettled(document.getAnimations({ subtree: true }).map(a => a.finished)));

          const cards = page.locator('.agent-picker .setup-card');
          const cardCount = await cards.count();
          expect(cardCount).toBeGreaterThanOrEqual(3);

          const keyBox = await keyInput.boundingBox();
          const keyCardBox = await page.locator('.setup-card[data-agent="anthropic"]').boundingBox();
          expect(keyBox).not.toBeNull();
          expect(keyCardBox).not.toBeNull();
          // Strictly contained inside its parent card.
          expect(keyBox!.x).toBeGreaterThanOrEqual(keyCardBox!.x - 1);
          expect(keyBox!.x + keyBox!.width).toBeLessThanOrEqual(keyCardBox!.x + keyCardBox!.width + 1);
          expect(keyBox!.y + keyBox!.height).toBeLessThanOrEqual(keyCardBox!.y + keyCardBox!.height + 1);

          // Zero intersection with sibling cards and zero heading/radio collision inside every card.
          for (let i = 0; i < cardCount; i++) {
            const card = cards.nth(i);
            const cBox = await card.boundingBox();
            expect(cBox).not.toBeNull();
            const agentAttr = await card.getAttribute('data-agent');
            if (agentAttr !== 'anthropic') {
              expect(intersects(keyBox!, cBox!, 1), `input.setup-key must not intersect sibling card ${agentAttr}`).toBe(false);
            }
            const headBox = await card.locator('.setup-card-head strong').boundingBox();
            const trailingBox = await card.locator('.setup-radio, .setup-acts').first().boundingBox();
            expect(headBox).not.toBeNull();
            expect(trailingBox).not.toBeNull();
            expect(intersects(headBox!, trailingBox!, 0), `heading must not collide with trailing control in card ${agentAttr}`).toBe(false);
          }

          const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
          expect(overflow).toBeLessThanOrEqual(0);
          if (vp.width === 1280) await maybeShot(page, `step3-agent-${lang}-1280.png`);
        }
      } finally {
        await new Promise(resolve => server.close(resolve));
        await rm(tmp, { recursive: true, force: true });
      }
    });
  }
});

test.describe('P1-2 & P1-3: Desktop Settings 4-button layout, HTTP MCP snippet, and Webhook default name', () => {
  for (const lang of ['ja', 'en'] as const) {
    test(`${lang}: 4-button Desktop Settings keeps workspace name readable with zero overlap and clean MCP/Webhook defaults`, async ({ page }) => {
      const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-prb-settings-')));
      const vault = path.join(tmp, 'Bragi');
      await mkdir(vault, { recursive: true });
      await writeFile(path.join(vault, 'first.md'), '# First\n\nBody.\n');
      await writeFile(path.join(vault, 'second.md'), '# Second\n\nBody.\n');
      const configFile = path.join(tmp, 'app', 'bragi.config.json');
      const scope = { kind: 'sample', folders: [''] };
      await mkdir(path.dirname(configFile), { recursive: true });
      await writeFile(configFile, JSON.stringify({ layout: 'plain', vault, drafts: '.bragi/runs', ledger: '.bragi/ledger', proposals: '.bragi/proposals', scope }));
      const storeDir = path.join(tmp, 'state');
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
        storeDir,
        secretStore: testSecrets(),
        setup: {
          configFile,
          home: tmp,
          env: { PATH: '', APPDATA: path.join(tmp, 'AppData') },
          secrets: testSecrets(),
          lookup: { home: tmp, systemDirs: [] },
        },
        activityLog: createActivityLog(path.join(tmp, 'app', 'activation.jsonl')),
      });
      const origin = `http://127.0.0.1:${server.address().port}`;
      try {
        await page.addInitScript(() => {
          (window as unknown as { bragiDesktop: unknown }).bragiDesktop = {
            revealWorkspace: async () => true,
            revealActivityLog: async () => true,
          };
        });

        for (const vp of [{ width: 1280, height: 800 }, { width: 1440, height: 900 }]) {
          await page.setViewportSize(vp);
          await page.goto(`${origin}/?lang=${lang}#/settings`);
          const where = page.locator('[data-section="where"]');
          await expect(where).toBeVisible();
          // Desktop mode renders 4 controls inside .settings-actions (3 buttons/links + Show in Finder)
          await expect(where.locator('.settings-actions > *')).toHaveCount(4);

          const mainBox = await where.locator('.settings-main').boundingBox();
          const actionsBox = await where.locator('.settings-actions').boundingBox();
          expect(mainBox).not.toBeNull();
          expect(actionsBox).not.toBeNull();
          expect(mainBox!.width, `.settings-main must not be crushed at ${vp.width}px`).toBeGreaterThanOrEqual(160);
          expect(intersects(mainBox!, actionsBox!, 1), `.settings-main must not overlap .settings-actions at ${vp.width}px`).toBe(false);

          const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
          expect(overflow).toBeLessThanOrEqual(0);
          if (vp.width === 1280) await maybeShot(page, `desktop-settings-${lang}-1280.png`);
        }

        // P1-3: HTTP MCP command/server name and Webhook default name
        const dict = (lang === 'ja' ? ja : en) as Record<string, string>;
        await page.getByRole('tab', { name: dict['settings.tab.agent'] }).click();
        const httpMcp = page.getByTestId('http-mcp');
        await expect(httpMcp).toBeVisible();
        await page.getByTestId('http-mcp-toggle').click();
        await expect(httpMcp).toContainText('bragi-mcp --http');
        await expect(httpMcp).toContainText('"bragi"');
        await expect(httpMcp).not.toContainText('wle-mcp');
        await expect(httpMcp).not.toContainText('writing-local-editor');
        await httpMcp.scrollIntoViewIfNeeded();
        await maybeShot(page, `settings-http-mcp-${lang}.png`);

        await page.getByRole('tab', { name: dict['settings.tab.notifications'] }).click();
        await page.getByTestId('webhook-add-toggle').click();
        const webhookName = page.getByTestId('webhook-form').locator('input[name="name"]');
        await expect(webhookName).toHaveValue('');
        const placeholder = await webhookName.getAttribute('placeholder');
        expect(placeholder && placeholder.trim().length > 0).toBe(true);
        expect((placeholder ?? '').toLowerCase()).not.toContain('orca');
        await page.locator('[data-section="webhooks"]').scrollIntoViewIfNeeded();
        await maybeShot(page, `settings-mcp-webhooks-${lang}.png`);
      } finally {
        await new Promise(resolve => server.close(resolve));
        await rm(tmp, { recursive: true, force: true });
      }
    });
  }
});

test.describe('P1-4: Inline comment margin textarea auto-grow', () => {
  for (const lang of ['ja', 'en'] as const) {
    const d = (lang === 'ja' ? ja : en) as Record<string, string>;
    test(`${lang}: 4-line margin comments auto-grow without clipping before and after reload, with zero overlap`, async ({ page }) => {
      const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-prb-notes-')));
      const vault = path.join(tmp, 'vault');
      await mkdir(vault, { recursive: true });
      await writeFile(
        path.join(vault, 'article.md'),
        '# Sample\n\nFirst paragraph for editing.\n\nSecond paragraph for editing.\n\nThird paragraph.\n',
      );
      const server = await createEditorServer({
        port: 0,
        desktopToken: null,
        webhookUrl: undefined,
        github: null,
        taskNotesDir: null,
        distill: null,
        draftsRoot: path.join(vault, '.bragi', 'runs'),
        ledgerDir: path.join(vault, '.bragi', 'ledger'),
        plainRoot: vault,
        scope: { kind: 'folder', folders: [''] },
      });
      const origin = `http://127.0.0.1:${server.address().port}`;
      try {
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.goto(`${origin}/?lang=${lang}`);
        await page.locator('.q-row').first().getByRole('link').first().click();
        await expect(page.locator('.ProseMirror')).toBeVisible();

        // Edit first two paragraphs so both show the add-note trigger.
        const p0 = page.locator('.ProseMirror p').nth(0);
        await p0.click();
        await page.keyboard.press('End');
        await page.keyboard.insertText(' Updated one.');

        const p1 = page.locator('.ProseMirror p').nth(1);
        await p1.click();
        await page.keyboard.press('End');
        await page.keyboard.insertText(' Updated two.');

        const noteText1 = lang === 'ja'
          ? '1行目：導入の前置きを削って結論から入る。\n2行目：読者が最初に知りたい要点を明示する。\n3行目：抽象的な修飾語を減らす。\n4行目：言い切りでリズムを整える。'
          : 'Line 1: Cut the throat-clearing opener.\nLine 2: Lead with the concrete takeaway.\nLine 3: Trim filler adjectives.\nLine 4: Keep the closing punchy.';
        const noteText2 = lang === 'ja'
          ? '1行目：過剰な敬語をやめて簡潔な文体にする。\n2行目：主語と述語の距離を縮める。\n3行目：重複する語尾を整理する。\n4行目：前段とのつながりを滑らかにする。'
          : 'Line 1: Drop overly formal phrasing.\nLine 2: Keep subject and verb close.\nLine 3: Remove repeated endings.\nLine 4: Smooth the transition.';

        // Add first note
        await p0.hover();
        await page.locator('.add-note').first().click({ force: true });
        const ta0 = page.locator('.note textarea').nth(0);
        await ta0.fill(noteText1);

        // Add second note
        await p1.hover();
        await page.locator('.add-note').first().click({ force: true });
        const ta1 = page.locator('.note textarea').nth(1);
        await ta1.fill(noteText2);

        const assertNotesFitAndNoOverlap = async (stage: string) => {
          const notes = page.locator('.note');
          await expect(notes).toHaveCount(2);
          for (let i = 0; i < 2; i++) {
            const metrics = await page.locator('.note textarea').nth(i).evaluate((el: HTMLTextAreaElement) => ({
              scrollHeight: el.scrollHeight,
              clientHeight: el.clientHeight,
            }));
            expect(metrics.scrollHeight, `${stage} note ${i} must not clip (scrollHeight=${metrics.scrollHeight}, clientHeight=${metrics.clientHeight})`).toBeLessThanOrEqual(metrics.clientHeight + 2);
          }
          const box0 = await notes.nth(0).boundingBox();
          const box1 = await notes.nth(1).boundingBox();
          expect(box0).not.toBeNull();
          expect(box1).not.toBeNull();
          expect(box0!.y + box0!.height, `${stage}: adjacent notes must not overlap`).toBeLessThanOrEqual(box1!.y + 1);
        };

        await assertNotesFitAndNoOverlap('while-typing');
        await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'saved', { timeout: 5000 });
        await expect(page.locator('.save-state')).toHaveText(d['save.saved']);

        // Reload and verify auto-grow persists immediately on load without clipping or overlap.
        await page.reload();
        await expect(page.locator('.ProseMirror')).toBeVisible();
        await expect(page.locator('.note textarea')).toHaveCount(2);
        await assertNotesFitAndNoOverlap('after-reload');
        await maybeShot(page, `editor-comments-${lang}.png`);
      } finally {
        await new Promise(resolve => server.close(resolve));
        await rm(tmp, { recursive: true, force: true });
      }
    });
  }
});

test.describe('P1-5 & P1-6: Finish screen (No-Agent card and CLI/CMS accurate copy)', () => {
  for (const lang of ['ja', 'en'] as const) {
    const d = (lang === 'ja' ? ja : en) as Record<string, string>;
    test(`${lang}: Desktop/Setup finish without an agent shows Settings guidance card and accurate write-back copy`, async ({ page }) => {
      const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-prb-noagent-')));
      const vault = path.join(tmp, 'Bragi');
      await mkdir(vault, { recursive: true });
      await writeFile(path.join(vault, 'draft.md'), '# Draft\n\nOriginal paragraph.\n');
      const configFile = path.join(tmp, 'app', 'bragi.config.json');
      const scope = { kind: 'folder', folders: [''] };
      await mkdir(path.dirname(configFile), { recursive: true });
      await writeFile(configFile, JSON.stringify({ layout: 'plain', vault, drafts: '.bragi/runs', ledger: '.bragi/ledger', proposals: '.bragi/proposals', scope }));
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
        setup: {
          configFile,
          home: tmp,
          env: { PATH: '', APPDATA: path.join(tmp, 'AppData') },
          secrets: testSecrets(),
          lookup: { home: tmp, systemDirs: [] },
        },
      });
      const origin = `http://127.0.0.1:${server.address().port}`;
      try {
        await page.setViewportSize({ width: 1280, height: 800 });
        await page.goto(`${origin}/?lang=${lang}`);
        await page.locator('.q-row').first().getByRole('link').first().click();
        await expect(page.locator('.ProseMirror')).toBeVisible();
        await page.locator('.ProseMirror p').first().click();
        await page.keyboard.press('End');
        await page.keyboard.insertText(' Revised.');
        await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'saved', { timeout: 5000 });
        await page.getByRole('button', { name: d['finish.button'] }).click();
        await page.locator('dialog[open]').getByRole('button', { name: d['finish.ask.confirm'] }).click();

        await expect(page.getByRole('heading', { name: d['completion.title'] })).toBeVisible();
        // Plain mode actually wrote back -> completion.meta.written is accurate here.
        await expect(page.getByTestId('completion-save-status')).toHaveText(d['completion.meta.written']);
        // P1-5: No-agent card is shown in right column with a direct Settings link.
        const offCard = page.getByTestId('judgments-off');
        await expect(offCard).toBeVisible();
        await expect(offCard.locator('a[href*="#/settings"]')).toBeVisible();
        await expect(offCard).toContainText(d['example.save']);
        await maybeShot(page, `finish-no-agent-${lang}.png`);
      } finally {
        await new Promise(resolve => server.close(resolve));
        await rm(tmp, { recursive: true, force: true });
      }
    });

    test(`${lang}: CLI/CMS finish does not claim original file was overwritten and points missing-agent error to BRAGI_AGENT`, async ({ page }) => {
      const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-prb-cli-')));
      const draftsRoot = path.join(tmp, 'drafts');
      const runDir = path.join(draftsRoot, 'sample-doc', 'run-1');
      await mkdir(path.join(runDir, '05_final'), { recursive: true });
      await writeFile(path.join(runDir, '05_final', 'draft.md'), '# Sample Article\n\nThis is an astonishingly clear paragraph.\n');
      await writeFile(
        path.join(runDir, 'editor-targets.json'),
        JSON.stringify({ targets: [{ id: 'v1', title: 'Sample Article', medium: 'Blog', version: 'v1', source: '05_final/draft.md' }] }),
      );
      const server = await createEditorServer({
        port: 0,
        desktopToken: null,
        webhookUrl: undefined,
        github: null,
        taskNotesDir: null,
        draftsRoot,
        ledgerDir: path.join(tmp, 'ledger'),
        proposalsDir: path.join(tmp, 'proposals'),
        distill: async () => { throw new ProviderError('not_installed', 'claude-cli'); },
      });
      const origin = `http://127.0.0.1:${server.address().port}`;
      try {
        await page.setViewportSize({ width: 1280, height: 800 });
        await page.goto(`${origin}/?lang=${lang}`);
        await page.locator('.q-row').first().getByRole('link').first().click();
        await expect(page.locator('.ProseMirror')).toBeVisible();
        await page.locator('.ProseMirror p').first().click();
        await page.keyboard.press('End');
        await page.keyboard.insertText(' Edited by author.');
        await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'saved', { timeout: 5000 });
        await page.getByRole('button', { name: d['finish.button'] }).click();
        await page.locator('dialog[open]').getByRole('button', { name: d['finish.ask.confirm'] }).click();

        await expect(page.getByRole('heading', { name: d['completion.title'] })).toBeVisible();
        // P1-6: CLI/CMS mode (writeBack == null) must NOT claim original file was overwritten; show accurate finalized-copy text.
        await expect(page.getByText(d['completion.meta.written'])).toHaveCount(0);
        await expect(page.getByTestId('completion-save-status')).toHaveText(d['completion.meta.saved']);
        // The CLI recovery message names the missing program and the provider setting.
        const alert = page.locator('.judgments-failed');
        await expect(alert).toBeVisible();
        await expect(alert).toContainText('BRAGI_AGENT');
        await expect(alert).toContainText(d['agent.error.not_installed.cli'].replace('{name}', 'Claude Code'));
        await expect(alert).not.toContainText(lang === 'ja' ? '「内蔵 AI エージェント」' : 'in Settings');
        await maybeShot(page, `finish-cli-cms-${lang}.png`);
      } finally {
        await new Promise(resolve => server.close(resolve));
        await rm(tmp, { recursive: true, force: true });
      }
    });

    test(`${lang}: failed plain write-back does not falsely show completion.written after reload`, async ({ page }) => {
      const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-prb-wb-reload-')));
      const vault = path.join(tmp, 'Bragi');
      await mkdir(vault, { recursive: true });
      const filePath = path.join(vault, 'draft.md');
      await writeFile(filePath, '# Draft\n\nOriginal paragraph.\n');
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
        scope: { kind: 'folder', folders: [''] },
      });
      const origin = `http://127.0.0.1:${server.address().port}`;
      try {
        await page.setViewportSize({ width: 1280, height: 800 });
        await page.goto(`${origin}/?lang=${lang}`);
        await page.locator('.q-row').first().getByRole('link').first().click();
        await expect(page.locator('.ProseMirror')).toBeVisible();
        await page.locator('.ProseMirror p').first().click();
        await page.keyboard.press('End');
        await page.keyboard.insertText(' Revised.');
        await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'saved', { timeout: 5000 });

        // Trigger a real server-side write-back failure (external modification right as /finish arrives).
        await page.route('**/api/drafts/*/finish', async route => {
          await writeFile(filePath, '# Draft\n\nModified externally before write-back.\n');
          await route.continue();
        });
        await page.getByRole('button', { name: d['finish.button'] }).click();
        await page.locator('dialog[open]').getByRole('button', { name: d['finish.ask.confirm'] }).click();

        await expect(page.getByRole('heading', { name: d['completion.title'] })).toBeVisible();
        await expect(page.getByTestId('writeback-notice')).toBeVisible();
        await expect(page.getByText(d['completion.meta.written'])).toHaveCount(0);

        // Reloading the finished draft must restore the write-back failure notice and NOT falsely claim it was updated.
        await page.reload();
        await expect(page.getByRole('heading', { name: d['completion.title'] })).toBeVisible();
        await expect(page.getByTestId('writeback-notice')).toBeVisible();
        await expect(page.getByTestId('writeback-notice')).toHaveAttribute('data-reason', 'changed');
        await expect(page.getByText(d['completion.meta.written'])).toHaveCount(0);
        await expect(page.getByTestId('completion-save-status')).toHaveCount(0);
      } finally {
        await page.unrouteAll({ behavior: 'ignoreErrors' });
        await new Promise(resolve => server.close(resolve));
        await rm(tmp, { recursive: true, force: true });
      }
    });

    test(`${lang}: --run-only mode (no ledger) hides the no-agent guidance card on finish`, async ({ page }) => {
      const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-prb-runonly-')));
      const run = path.join(tmp, 'run');
      await cp(path.resolve('test/fixtures/run'), run, { recursive: true });
      const server = await createEditorServer({
        run,
        port: 0,
        desktopToken: null,
        webhookUrl: undefined,
        github: null,
        taskNotesDir: null,
        distill: null,
      });
      const origin = `http://127.0.0.1:${server.address().port}`;
      try {
        await page.setViewportSize({ width: 1280, height: 800 });
        await page.goto(`${origin}/?lang=${lang}`);
        await expect(page.locator('.ProseMirror')).toBeVisible();
        await page.locator('.ProseMirror p').first().click();
        await page.keyboard.press('End');
        await page.keyboard.insertText(' Edited in run-only mode.');
        await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'saved', { timeout: 5000 });
        const judgmentsSettled = page.waitForResponse(r => r.url().includes('/judgments') && r.request().method() === 'GET');
        await page.getByRole('button', { name: d['finish.button'] }).click();
        await page.locator('dialog[open]').getByRole('button', { name: d['finish.ask.confirm'] }).click();

        await judgmentsSettled;
        await expect(page.getByRole('heading', { name: d['completion.title'] })).toBeVisible();
        await expect(page.getByText(d['completion.meta.written'])).toHaveCount(0);
        await expect(page.getByTestId('completion-save-status')).toHaveText(d['completion.meta.saved']);
        await expect(page.getByTestId('judgments-off')).toHaveCount(0);
      } finally {
        await new Promise(resolve => server.close(resolve));
        await rm(tmp, { recursive: true, force: true });
      }
    });
  }
});
