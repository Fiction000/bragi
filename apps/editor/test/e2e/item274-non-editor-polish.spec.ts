// Item 274 Phase 2A — Non-editor 3 screens (Completion, Onboarding Step 1–3, Settings) polish E2E suite.
// Verifies interactive flows, 375px mobile layout, keyboard navigation, and programmatic layout/hit-target/contrast/diff-gap/anti-slop gates.
import { test, expect, type Page } from '@playwright/test';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
// @ts-expect-error plain .mjs module without types
import { createEditorServer } from '../../server.mjs';
import { testSecrets } from '../fixtures/secret-store.mjs';
// @ts-expect-error plain .mjs module without types
import { createActivityLog } from '../../activity.mjs';
import ja from '../../src/locales/ja.ts';
import en from '../../src/locales/en.ts';

function parseRgb(str: string): [number, number, number] | null {
  const m = /rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/.exec(str);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function relLuminance([r, g, b]: [number, number, number]): number {
  const c = [r, g, b].map(v => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}

function contrastRatio(fg: string, bg: string): number {
  const a = parseRgb(fg), b = parseRgb(bg);
  if (!a || !b) return 0;
  const l1 = relLuminance(a), l2 = relLuminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

async function assertNoSlopAndNoOverflow(page: Page, label: string) {
  const result = await page.evaluate(() => {
    const overflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
    const stripes: string[] = [];
    for (const el of document.querySelectorAll('main *, .setup *')) {
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      const bl = parseFloat(cs.borderLeftWidth);
      if (bl >= 2.5 && cs.borderLeftStyle !== 'none' && !el.closest('blockquote')) {
        stripes.push(`border-left ${bl}px on ${el.tagName}.${(el as HTMLElement).className}`);
      }
    }
    return { overflow, stripes };
  });
  expect(result.overflow, `${label}: horizontal overflow`).toBeLessThanOrEqual(0);
  expect(result.stripes, `${label}: decorative border-left stripes`).toEqual([]);
}

async function assertDelInsGap(page: Page, selector: string, minGap = 4) {
  const gaps = await page.locator(selector).evaluateAll(els => {
    const out: number[] = [];
    for (const el of els) {
      const dels = Array.from(el.querySelectorAll('del'));
      for (const del of dels) {
        const next = del.nextElementSibling;
        if (!next || next.tagName !== 'INS') continue;
        const dr = del.getBoundingClientRect();
        const ir = next.getBoundingClientRect();
        if (dr.width === 0 || ir.width === 0) continue;
        // Only check pairs on the same visual line.
        if (Math.abs(dr.top - ir.top) < 12) {
          out.push(ir.left - dr.right);
        }
      }
    }
    return out;
  });
  expect(gaps.length, `expected at least one adjacent del+ins pair in ${selector}`).toBeGreaterThan(0);
  for (const g of gaps) {
    expect(g, `del/ins gap in ${selector} must be >= ${minGap}px`).toBeGreaterThanOrEqual(minGap - 0.5);
  }
}

test.describe('Item 274 — Completion screen', () => {
  test('EN word-level diff, del/ins gap >= 4px, top outcome bar, C5 write-back persistence, C3 save+undo+fold+>2000, C4 375px single-row masthead', async ({ page }) => {
    const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-274-comp-')));
    const vault = path.join(tmp, 'vault');
    await mkdir(vault, { recursive: true });
    const longPara = 'Long paragraph '.repeat(145).trim() + ' ending.';
    await writeFile(
      path.join(vault, 'notes.md'),
      [
        '# Release Notes',
        '',
        'We plan to align the calm workflow around concrete evidence for the next draft.',
        '',
        'Paragraph two original sentence.',
        '',
        'Paragraph three original sentence.',
        '',
        'Paragraph four original sentence.',
        '',
        longPara,
        '',
      ].join('\n'),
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
      proposalsDir: path.join(vault, '.bragi', 'proposals'),
      plainRoot: vault,
      scope: { kind: 'folder', folders: [''] },
    });
    const origin = `http://127.0.0.1:${server.address().port}`;
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on('console', msg => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
    page.on('pageerror', err => pageErrors.push(err.message));

    try {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(`${origin}/?lang=en`);
      await page.locator('.q-row').first().getByRole('link').first().click();
      await expect(page.locator('.ProseMirror')).toBeVisible();

      // Fetch active run endpoint and apply 5 clean edits (including >2000-char passage) so we exercise word diff, fold, and >2000 message.
      const runBase = page.url().replace(/#.*$/, '').replace(/\/$/, '');
      const draftRes = await page.request.get(`${runBase}/api/drafts/text`);
      const draft = await draftRes.json();
      const updated = (draft.state.markdown as string)
        .replace(
          'We plan to align the calm workflow around concrete evidence for the next draft.',
          'We will unify the editorial workflow around reusable guidance for future drafts.',
        )
        .replace('Paragraph two original sentence.', 'Paragraph two revised sentence.')
        .replace('Paragraph three original sentence.', 'Paragraph three revised sentence.')
        .replace('Paragraph four original sentence.', 'Paragraph four revised sentence.')
        .replace('ending.', 'conclusion.');
      const put = await page.request.put(`${runBase}/api/drafts/text`, {
        headers: { 'content-type': 'application/json', origin },
        data: { state: { markdown: updated, notes: [] }, baseRevision: draft.revision },
      });
      expect(put.status()).toBe(200);

      await page.reload();
      await expect(page.locator('.ProseMirror')).toContainText('reusable guidance');
      await page.getByRole('button', { name: en['finish.button'] }).click();
      await page.locator('dialog[open]').getByRole('button', { name: en['finish.ask.confirm'] }).click();

      // Top outcome summary bar + C5 status
      await expect(page.getByRole('heading', { level: 1, name: en['completion.title'] })).toBeVisible();
      await expect(page.getByTestId('completion-save-status')).toHaveText(en['completion.meta.written']);
      // Primary/secondary actions live in top outcome bar and are not duplicated.
      await expect(page.locator('.completion-actions')).toHaveCount(1);

      // C1 + C2 + C6: word-level diff tokens (never sliced mid-word) and del/ins gap >= 4px.
      const firstPassage = page.getByTestId('diff-passage').first();
      await expect(firstPassage.locator('del').first()).toHaveText('plan to align');
      await expect(firstPassage.locator('ins').first()).toHaveText('will unify');
      await assertDelInsGap(page, '[data-testid="diff-passage"]', 4);

      // C3: initially shows 3 of 5 passages, with expand button for remaining 2.
      await expect(page.getByTestId('diff-passage')).toHaveCount(3);
      const foldBtn = page.getByRole('button', { name: en['completion.diff.more'].other.replace('{n}', '2') });
      await expect(foldBtn).toBeVisible();
      const foldBox = (await foldBtn.boundingBox())!;
      expect(foldBox.height).toBeGreaterThanOrEqual(32);

      // C3: expand -> trigger turns into Cancel -> save -> brass saved state -> undo.
      const saveBox = firstPassage.getByTestId('example-save');
      const trigger = saveBox.getByRole('button', { name: en['example.save'] });
      expect((await trigger.boundingBox())!.height).toBeGreaterThanOrEqual(32);
      await trigger.click();
      await expect(saveBox.getByRole('button', { name: en['example.cancel'] })).toBeVisible();
      await saveBox.locator('input').fill('Prefer crisp verbs');
      await saveBox.getByRole('button', { name: en['example.keep'], exact: true }).click();
      await expect(saveBox.getByRole('status')).toHaveText(en['example.saved']);
      const undoBtn = saveBox.getByRole('button', { name: en['action.undo'] });
      await expect(undoBtn).toBeVisible();
      expect((await undoBtn.boundingBox())!.height).toBeGreaterThanOrEqual(32);
      await undoBtn.click();
      await expect(saveBox.getByRole('button', { name: en['example.save'] })).toBeVisible();

      // Expand remaining passages and verify >2000-char passage shows explicit muted note instead of vanishing silently.
      await foldBtn.click();
      await expect(page.getByTestId('diff-passage')).toHaveCount(5);
      await expect(page.locator('.example-too-long')).toHaveText(en['example.tooLong']);

      // C5: reload preserves Written to original file!
      await page.reload();
      await expect(page.getByRole('heading', { level: 1, name: en['completion.title'] })).toBeVisible();
      await expect(page.getByTestId('completion-save-status')).toHaveText(en['completion.meta.written']);

      // Contrast check on primary button and H1
      const cStats = await page.evaluate(() => {
        const h1 = document.querySelector('.completion h1')!;
        const bar = document.querySelector('.completion-banner')!;
        const btn = document.querySelector('.completion-actions .btn-primary')!;
        return {
          h1Fg: getComputedStyle(h1).color,
          barBg: getComputedStyle(bar).backgroundColor,
          btnFg: getComputedStyle(btn).color,
          btnBg: getComputedStyle(btn).backgroundColor,
        };
      });
      expect(contrastRatio(cStats.h1Fg, cStats.barBg)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(cStats.btnFg, cStats.btnBg)).toBeGreaterThanOrEqual(4.5);
      await assertNoSlopAndNoOverflow(page, 'completion 1440');

      // C4: 375x812 mobile masthead stays single-row (<= 56px) and omits redundant Saved badge; touch targets >= 44px.
      await page.setViewportSize({ width: 375, height: 812 });
      const topBox = (await page.locator('.top').boundingBox())!;
      expect(topBox.height).toBeLessThanOrEqual(56);
      await expect(page.locator('.top .save-state')).toHaveCount(0);
      const mobilePrimary = (await page.locator('.completion-actions .btn-primary').boundingBox())!;
      expect(Math.round(mobilePrimary.height)).toBeGreaterThanOrEqual(44);
      const mobileDotContents = await page.locator('.completion-meta span').evaluateAll(els => els.map(el => getComputedStyle(el, '::after').content));
      expect(mobileDotContents.every(c => c === 'none'), `completion meta ::after on 375px should be none, got ${JSON.stringify(mobileDotContents)}`).toBe(true);
      await assertNoSlopAndNoOverflow(page, 'completion 375');

      expect(consoleErrors).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      await new Promise(resolve => server.close(resolve));
      await rm(tmp, { recursive: true, force: true });
    }
  });

  test('reload restores writeBackIssue notice when finished draft write-back failed or warned', async ({ page }) => {
    const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-274-wb-')));
    const vault = path.join(tmp, 'vault');
    await mkdir(vault, { recursive: true });
    const origFile = path.join(vault, 'note.md');
    await writeFile(origFile, '# Title\n\nOriginal sentence.\n');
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
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(`${origin}/?lang=en`);
      await page.locator('.q-row').first().getByRole('link').first().click();
      await expect(page.locator('.ProseMirror')).toBeVisible();

      const runBase = page.url().replace(/#.*$/, '').replace(/\/$/, '');
      const draftRes = await page.request.get(`${runBase}/api/drafts/text`);
      const draft = await draftRes.json();
      const put = await page.request.put(`${runBase}/api/drafts/text`, {
        headers: { 'content-type': 'application/json', origin },
        data: { state: { markdown: (draft.state.markdown as string).replace('Original', 'Edited'), notes: [] }, baseRevision: draft.revision },
      });
      expect(put.status()).toBe(200);
      // Modify original file externally and finish via API to persist writeBack: { written: false, reason: 'changed' }.
      await writeFile(origFile, '# Title\n\nExternally changed sentence.\n');
      const updatedDraft = await (await page.request.get(`${runBase}/api/drafts/text`)).json();
      const fin = await page.request.post(`${runBase}/api/drafts/text/finish`, {
        headers: { 'content-type': 'application/json', origin },
        data: { baseRevision: updatedDraft.revision },
      });
      expect(fin.status()).toBe(200);
      const finBody = await fin.json();
      expect(finBody.writeBack?.written).toBe(false);
      expect(finBody.writeBack?.reason).toBe('changed');

      await page.reload();
      await expect(page.getByRole('heading', { level: 1, name: en['completion.title'] })).toBeVisible();
      const notice = page.getByTestId('writeback-notice');
      await expect(notice).toBeVisible();
      await expect(notice).toHaveAttribute('data-reason', 'changed');
      await expect(notice).toHaveAttribute('role', 'alert');
      await expect(page.getByTestId('completion-save-status')).toHaveCount(0);
    } finally {
      await new Promise(resolve => server.close(resolve));
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

test.describe('Item 274 — Onboarding Step 1–3', () => {
  test('O1–O5: vignette on obsidian, collapsible Other ways, Step 3 none default + empty key inline recovery + MCP strip + LTR footer', async ({ page }) => {
    const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-274-onb-')));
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
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on('console', msg => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
    page.on('pageerror', err => pageErrors.push(err.message));

    try {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(`${origin}/?lang=en`);

      // O4: Obsidian left panel vignette sits directly on --masthead with dark diff tokens & gap >= 4px.
      const vignetteBg = await page.locator('.setup-vignette').evaluate(el => getComputedStyle(el).backgroundColor);
      expect(vignetteBg).toBe('rgba(0, 0, 0, 0)');
      await assertDelInsGap(page, '.setup-vignette-line', 4);

      // O2: Step 1 2-row local destination list + Try a sample first + collapsible Other ways to start.
      await expect(page.locator('.setup-card-kind')).toHaveCount(2);
      await expect(page.getByRole('radio', { name: en['setup.kind.folder.name'] })).toBeVisible();
      await expect(page.getByRole('radio', { name: en['setup.kind.obsidian.name'] })).toBeVisible();
      await expect(page.getByRole('radio', { name: 'GitHub', exact: true })).toHaveCount(0);
      const otherBtn = page.getByRole('button', { name: en['setup.otherWays'] });
      await expect(otherBtn).toHaveAttribute('aria-expanded', 'false');
      await otherBtn.click();
      await expect(otherBtn).toHaveAttribute('aria-expanded', 'true');
      await expect(page.locator('.hub-links .hub-link')).toHaveCount(2);
      await assertNoSlopAndNoOverflow(page, 'onboarding step1 1440');

      // Step 3 via sample
      await page.getByRole('button', { name: en['setup.sample.link'] }).click();
      await expect(page.getByRole('heading', { name: en['setup.agent.title'] })).toBeVisible();

      // O3: Defaults to Start without an agent
      const noneRadio = page.getByRole('radio', { name: en['setup.agent.none.name'] });
      await expect(noneRadio).toBeChecked();

      // O5: MCP discoverability strip present
      const mcpStrip = page.getByTestId('setup-mcp-strip');
      for (const client of ['Claude Code', 'Cursor', 'Codex', 'Antigravity']) {
        await expect(mcpStrip).toContainText(client);
      }

      // O1: Standard LTR footer order: Back (left) < summary (center) < Start Bragi (right)
      const backBox = (await page.locator('.setup-back').boundingBox())!;
      const sumBox = (await page.locator('.setup-foot-note').boundingBox())!;
      const goBox = (await page.locator('.setup-go').boundingBox())!;
      expect(backBox.x).toBeLessThan(sumBox.x);
      expect(sumBox.x).toBeLessThan(goBox.x);

      // O3: Clicking Anthropic API key shows inline helper; clicking Start Bragi focuses empty key + aria-invalid="true".
      await page.locator('.setup-card[data-agent="anthropic"]').click();
      const keyInput = page.locator('input.setup-key');
      await expect(keyInput).toBeVisible();
      const startBtn = page.getByRole('button', { name: en['setup.start'] });
      await expect(startBtn).toBeEnabled();
      await startBtn.click();
      await expect(keyInput).toHaveAttribute('aria-invalid', 'true');
      await expect(keyInput).toBeFocused();

      // Clicking the inline helper link switches straight back to Start without an agent.
      await page.locator('.setup-inline-action').click();
      await expect(noneRadio).toBeChecked();

      // Hit target check on Look again (>= 32px desktop)
      for (const agent of ['claude', 'codex']) {
        const lookBtn = page.locator(`[data-agent="${agent}"]`).getByRole('button', { name: en['setup.claude.retry'] });
        expect((await lookBtn.boundingBox())!.height).toBeGreaterThanOrEqual(32);
      }

      await assertNoSlopAndNoOverflow(page, 'onboarding step3 1440');
      await page.setViewportSize({ width: 375, height: 812 });
      expect((await page.locator('.setup-go').boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await assertNoSlopAndNoOverflow(page, 'onboarding step3 375');

      expect(consoleErrors).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      await new Promise(resolve => server.close(resolve));
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

test.describe('Item 274 — Settings (Desktop 3-Tab, Mobile 375px, Web-only)', () => {
  test('S1–S8: 3-tab keyboard nav, button parity, Hygiene sliding thumb, none agent preserving key, kept safety note, ink checkboxes & tactile switch, Web 2-tab & 0-tab', async ({ page }) => {
    const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-274-set-')));
    const vault = path.join(tmp, 'notes');
    await mkdir(vault, { recursive: true });
    await writeFile(path.join(vault, 'first.md'), '# First\n\nBody.\n');
    const bin = path.join(tmp, 'bin');
    await mkdir(bin, { recursive: true });
    await writeFile(path.join(bin, 'claude'), '#!/bin/sh\nexit 0\n');
    await chmod(path.join(bin, 'claude'), 0o755);
    const configFile = path.join(tmp, 'app', 'bragi.config.json');
    await mkdir(path.dirname(configFile), { recursive: true });
    const scope = { kind: 'folder', folders: [''] };
    await writeFile(configFile, JSON.stringify({ layout: 'plain', vault, drafts: '.bragi/runs', ledger: '.bragi/ledger', proposals: '.bragi/proposals', agent: 'anthropic', scope }));
    const stored: string[] = ['sk-ant-saved-key-preserved-test-123456'];
    const secrets = testSecrets({ stored });
    const storeDir = path.join(tmp, 'state');

    const receiver = http.createServer((_req, res) => res.writeHead(204).end());
    await new Promise<void>(resolve => receiver.listen(0, '127.0.0.1', resolve));
    const hookUrl = `http://127.0.0.1:${(receiver.address() as any).port}/hook`;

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
      secretStore: secrets,
      setup: {
        configFile,
        home: tmp,
        env: { PATH: bin, APPDATA: path.join(tmp, 'AppData'), BRAGI_AGENT: 'anthropic', BRAGI_ANTHROPIC_API_KEY: stored[0] },
        secrets,
        lookup: { home: tmp, systemDirs: [] },
      },
      activityLog: createActivityLog(path.join(tmp, 'app', 'activation.jsonl')),
    });
    const origin = `http://127.0.0.1:${server.address().port}`;
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on('console', msg => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
    page.on('pageerror', err => pageErrors.push(err.message));

    try {
      await page.addInitScript(() => {
        (window as any).bragiDesktop = { revealWorkspace: async () => true, revealActivityLog: async () => true };
      });
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(`${origin}/?lang=ja#/settings`);

      // S1: 3 tabs with keyboard arrow support
      const tablist = page.getByRole('tablist');
      await expect(tablist.getByRole('tab')).toHaveCount(3);
      await expect(page.getByRole('tab', { name: ja['settings.tab.general'] })).toHaveAttribute('aria-selected', 'true');

      // S2: a.btn-secondary and button.btn-secondary have identical height
      const actionBoxes = await page.locator('[data-section="where"] .settings-actions > .btn-secondary').evaluateAll(els => els.map(e => Math.round(e.getBoundingClientRect().height)));
      expect(actionBoxes.length).toBeGreaterThanOrEqual(2);
      expect(Math.max(...actionBoxes) - Math.min(...actionBoxes)).toBeLessThanOrEqual(1);
      expect(actionBoxes[0]).toBeGreaterThanOrEqual(32);

      // S3: Hygiene uses sliding indicator
      await expect(page.getByTestId('hygiene-auto-group')).toHaveClass(/has-indicator/);
      await expect(page.getByTestId('hygiene-draft-group')).toHaveClass(/has-indicator/);
      await assertNoSlopAndNoOverflow(page, 'settings tab1 1440');

      // Keyboard navigation to Tab 2 (エージェント・MCP)
      await page.getByRole('tab', { name: ja['settings.tab.general'] }).focus();
      await page.keyboard.press('ArrowRight');
      await expect(page.getByRole('tab', { name: ja['settings.tab.agent'] })).toHaveAttribute('aria-selected', 'true');

      // API key safety note is kept when anthropic is selected.
      await expect(page.locator('[data-section="agent"]')).toContainText(ja['settings.key.note.set']);

      // S6: HTTP MCP collapsed by default, endpoint visible inline, expands on click.
      const httpMcp = page.getByTestId('http-mcp');
      await expect(httpMcp).toContainText('http://127.0.0.1:4328/mcp');
      await expect(page.getByTestId('http-mcp-toggle')).toHaveAttribute('aria-expanded', 'false');
      await page.getByTestId('http-mcp-toggle').click();
      await expect(page.getByTestId('http-mcp-toggle')).toHaveAttribute('aria-expanded', 'true');

      // S8: Choosing エージェントを使わない removes agent key (valid for loadSettings) and preserves saved API key!
      const noneRadio = page.locator('[data-section="agent"]').getByRole('radio', { name: ja['settings.agent.none.name'] });
      await noneRadio.check();
      await expect.poll(async () => JSON.parse(await readFile(configFile, 'utf8')).agent).toBeUndefined();
      expect(stored).toEqual(['sk-ant-saved-key-preserved-test-123456']);
      await assertNoSlopAndNoOverflow(page, 'settings tab2 1440');

      // Tab 3 (通知・Webhook): collapsed add form, custom monochrome checkboxes (appearance: none), tactile 40x24 switch.
      await page.getByRole('tab', { name: ja['settings.tab.notifications'] }).click();
      const addToggle = page.getByTestId('webhook-add-toggle');
      await expect(addToggle).toHaveAttribute('aria-expanded', 'false');
      await addToggle.click();
      await expect(addToggle).toHaveAttribute('aria-expanded', 'true');
      const form = page.getByTestId('webhook-form');
      const cbAppearance = await form.locator('input[type="checkbox"]').first().evaluate(el => getComputedStyle(el).appearance);
      expect(cbAppearance).toBe('none');
      await form.locator('input[name="name"]').fill('team-hook');
      await form.locator('input[name="url"]').fill(hookUrl);
      await form.getByRole('button', { name: ja['settings.webhooks.save'] }).click();
      const sw = page.getByTestId('webhook-endpoints').getByRole('switch').first();
      const swLabel = page.getByTestId('webhook-endpoints').locator('.bragi-switch').first();
      await expect(sw).toBeChecked();
      expect((await swLabel.boundingBox())!.height).toBeGreaterThanOrEqual(32);
      const trackBox = (await swLabel.locator('.bragi-switch-track').boundingBox())!;
      expect(Math.round(trackBox.width)).toBe(40);
      expect(Math.round(trackBox.height)).toBe(24);
      await sw.click();
      await expect(sw).not.toBeChecked();
      await assertNoSlopAndNoOverflow(page, 'settings tab3 1440');

      // S7: 375x812 mobile keeps visible H1 and 44px touch targets with zero overflow.
      await page.setViewportSize({ width: 375, height: 812 });
      await expect(page.locator('main.settings h1')).toBeVisible();
      expect((await swLabel.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await assertNoSlopAndNoOverflow(page, 'settings mobile 375');

      // B2: Verify all 3 tabs fit without horizontal clipping at 375px and 320px for both EN and JA.
      for (const [lang, expectedTabs] of [
        ['en', [en['settings.tab.general'], en['settings.tab.agent'], en['settings.tab.notifications']]],
        ['ja', [ja['settings.tab.general'], ja['settings.tab.agent'], ja['settings.tab.notifications']]],
      ] as const) {
        for (const width of [375, 320]) {
          await page.setViewportSize({ width, height: 812 });
          await page.goto(`${origin}/?lang=${lang}#/settings`);
          const tabList = page.getByRole('tablist');
          await expect(tabList.getByRole('tab')).toHaveCount(3);
          for (const label of expectedTabs) {
            await expect(tabList.getByRole('tab', { name: label })).toBeVisible();
          }
          const metrics = await tabList.evaluate(el => ({
            scrollWidth: el.scrollWidth,
            clientWidth: el.clientWidth,
            tabs: Array.from(el.querySelectorAll('[role="tab"]')).map(tab => {
              const r = tab.getBoundingClientRect();
              return { text: tab.textContent, left: r.left, right: r.right };
            }),
          }));
          expect(metrics.scrollWidth, `${lang} ${width}px tablist scrollWidth`).toBeLessThanOrEqual(metrics.clientWidth);
          for (const tab of metrics.tabs) {
            expect(tab.left, `${lang} ${width}px tab "${tab.text}" left`).toBeGreaterThanOrEqual(0);
            expect(tab.right, `${lang} ${width}px tab "${tab.text}" right`).toBeLessThanOrEqual(width);
          }
          await assertNoSlopAndNoOverflow(page, `settings mobile ${lang} ${width}`);
        }
      }

      // Web/Server mode without webhooks -> 0 tabs (no tablist)
      await page.goto('about:blank');
      const webNoHook = await createEditorServer({
        port: 0, desktopToken: null, webhookUrl: undefined, github: null, taskNotesDir: null, distill: null,
        draftsRoot: path.join(vault, '.bragi', 'runs'), ledgerDir: path.join(vault, '.bragi', 'ledger'),
        plainRoot: vault, scope: null,
      });
      try {
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.goto(`http://127.0.0.1:${webNoHook.address().port}/?lang=ja#/settings`);
        await expect(page.getByRole('heading', { level: 1, name: ja['settings.title'] })).toBeVisible();
        await expect(page.getByRole('tablist')).toHaveCount(0);
        await assertNoSlopAndNoOverflow(page, 'settings web-0tab 1440');
        await page.goto('about:blank');
      } finally {
        await new Promise(resolve => webNoHook.close(resolve));
      }

      // Web/Server mode with webhooks -> exactly 2 tabs (General & Notifications)
      const webWithHook = await createEditorServer({
        port: 0, desktopToken: null, webhookUrl: undefined, github: null, taskNotesDir: null, distill: null,
        draftsRoot: path.join(vault, '.bragi', 'runs'), ledgerDir: path.join(vault, '.bragi', 'ledger'),
        plainRoot: vault, scope: null, storeDir, secretStore: secrets,
      });
      try {
        await page.goto(`http://127.0.0.1:${webWithHook.address().port}/?lang=ja#/settings`);
        await expect(page.getByRole('tablist').getByRole('tab')).toHaveCount(2);
        await assertNoSlopAndNoOverflow(page, 'settings web-2tab 1440');
        await page.goto('about:blank');
      } finally {
        await new Promise(resolve => webWithHook.close(resolve));
      }

      // Filter out the expected 404 probe to /api/webhooks in no-webhook web mode.
      const unexpectedConsole = consoleErrors.filter(m => !m.includes('status of 404'));
      expect(unexpectedConsole).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      await new Promise(resolve => server.close(resolve));
      await new Promise(resolve => receiver.close(resolve));
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
