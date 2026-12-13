// Polish PR 2: how the editor, the B-1 cards, the decisions rail, ⌘K and the finish screen move.
// Screenshots are written only when BRAGI_EVIDENCE_DIR is set.
import { test, expect, type Page } from '@playwright/test';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createDecision } from '@wle/core';
import { createEditorServer } from '../../server.mjs';

const FAKE_KEY = 'e2e-fake-key';
const json = (value: unknown) => JSON.stringify(value);
const listen = (server: http.Server) => new Promise<number>(resolve => server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port)));
const ARTICLE = '# 終電の設計\n\n駅の時刻表を眺めていると、最後の行だけが妙に重く見える。\n\n## 最後の一本は、逆算で決まる\n\n終電の時刻は、始発から順に積み上げて決めるわけではないらしい。車両基地に戻る時間を足す。\n\nつまり終電とは、何時まで走れるかではなく、何時に止まらなければならないかだ。\n\n## 待つ側の設計\n\n乗り継ぎ駅では、遅れてきた電車を数分だけ待つことがある。\n';
const MEDIUM = 'D-2026-11-17-no-hearsay', DRAFT = 'D-2026-11-18-one-claim';
const FINDINGS = [
  { id: 'f1', quote: '決めるわけではないらしい。', proposal: '決めるわけではない。', rationale: '「らしい」と伝聞にすると、次の段落の言い切りとかみ合いません。', refs: [MEDIUM] },
  { id: 'f2', quote: '何時に止まらなければならないかだ。', proposal: '何時に止まるかだ。', rationale: '文を短くして言い切ります。', refs: [DRAFT] },
];
const LIGHT_MARK = 'rgb(139, 103, 45)', DARK_MARK = 'rgb(212, 173, 99)';

async function startApp() {
  const oldUrl = process.env.BRAGI_HERMES_API_URL, oldKey = process.env.BRAGI_HERMES_API_KEY;
  const inputs: string[] = [];
  const hermes = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(chunk as Buffer);
    if (req.method === 'POST' && req.url === '/v1/runs') { inputs.push(JSON.parse(Buffer.concat(chunks).toString()).input); res.writeHead(202, { 'content-type': 'application/json' }); res.end(json({ run_id: `run-${inputs.length}`, status: 'queued' })); return; }
    const match = req.url?.match(/^\/v1\/runs\/run-(\d+)$/);
    if (req.method === 'GET' && match) {
      const input = inputs[Number(match[1]) - 1];
      let output: unknown = { spans: ['車両基地へ戻る時間を足す。', 'つまり終電とは、何時まで走れるかではなく、何時に止まるかだ。'], rationale: '短く言い切ります。' };
      if (/section_id=s-/.test(input)) {
        const sectionId = input.match(/section_id=(s-[a-f0-9]+)/)![1], sectionSha = input.match(/section_sha=([a-f0-9]{64})/)![1];
        output = { findings: FINDINGS.filter(finding => input.includes(finding.quote)).map(finding => ({ finding_id: finding.id, section_id: sectionId, base_revision: sectionSha, anchor: { quote: finding.quote, occurrence: 1 }, category: 'auto', rationale: finding.rationale, proposal: finding.proposal, decision_required: false, source_refs: finding.refs })) };
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(json({ run_id: `run-${match[1]}`, status: 'completed', output: json(output) })); return;
    }
    if (req.method === 'GET' && req.url?.includes('/events')) { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(''); return; }
    res.writeHead(404); res.end();
  });
  process.env.BRAGI_HERMES_API_URL = `http://127.0.0.1:${await listen(hermes)}`; process.env.BRAGI_HERMES_API_KEY = FAKE_KEY;
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'bragi-polish2-'));
  const drafts = path.join(tmp, 'drafts'), led = path.join(tmp, 'ledger'), proposals = path.join(tmp, 'proposals');
  await cp(path.resolve('../../packages/core/test/fixtures/drafts'), drafts, { recursive: true });
  await writeFile(path.join(drafts, 'editing-sample/editor-run/05_final/e.md'), ARTICLE);
  await mkdir(led, { recursive: true });
  const decision = (id: string, scope: 'medium' | 'draft', body: string) => createDecision(led, { id, scope, medium: scope === 'medium' ? 'エッセイ' : null, draft: scope === 'draft' ? 'editing-sample' : null, kind: 'phrasing', status: 'active', decided_by: '著者', decided_at: id.slice(2, 12), source: 'synthetic', body });
  await decision(MEDIUM, 'medium', '伝聞の語尾で主張をぼかさない。');
  await decision(DRAFT, 'draft', '一文に条件を三つ以上並べない。');
  const answer = { candidates: [{ scope: 'medium', kind: 'phrasing', rule: '伝聞の「らしい」で言い切りを避けない。', why: '「らしい」を二か所で消していた。', evidence: ['E00'] }], recurrence: [] };
  const server = await createEditorServer({ draftsRoot: drafts, port: 0, github: null, taskNotesDir: null, ledgerDir: led, proposalsDir: proposals, distill: async () => json(answer) });
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const run = (await (await fetch(`${origin}/api/dashboard`)).json()).drafts.find((d: { slug: string }) => d.slug === 'editing-sample').editorRuns[0];
  return { origin, base: `${origin}/r/${run.key}`, editor: `${origin}/r/${run.key}/`, close: async () => {
    await new Promise<void>(resolve => server.close(() => resolve())); await new Promise<void>(resolve => hermes.close(() => resolve())); await rm(tmp, { recursive: true, force: true });
    if (oldUrl === undefined) delete process.env.BRAGI_HERMES_API_URL; else process.env.BRAGI_HERMES_API_URL = oldUrl;
    if (oldKey === undefined) delete process.env.BRAGI_HERMES_API_KEY; else process.env.BRAGI_HERMES_API_KEY = oldKey;
  } };
}

function watchErrors(page: Page) {
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  return errors;
}
async function noOverflow(page: Page, name: string) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), `${name}: horizontal overflow`).toBeLessThanOrEqual(0);
}
async function shot(page: Page, name: string) {
  if (!process.env.BRAGI_EVIDENCE_DIR) return;
  await mkdir(process.env.BRAGI_EVIDENCE_DIR, { recursive: true });
  await page.waitForTimeout(600);
  await page.screenshot({ path: path.join(process.env.BRAGI_EVIDENCE_DIR, `${name}.png`) });
}
const startReview = async (page: Page) => {
  await expect(page.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'true');
  await expect(async () => { await page.locator('.ProseMirror > h2').first().hover(); await page.getByRole('button', { name: '「最後の一本は、逆算で決まる」の節を見てもらう' }).click({ timeout: 2000 }); }).toPass({ timeout: 15_000 });
};
const card = (page: Page, id: string) => page.locator(`.review-card[data-finding-id="${id}"]`);
const settled = (page: Page) => expect.poll(() => page.locator('.fold.is-opening, .fold.is-closing, .fold.is-appearing').count()).toBe(0);
async function finishEdited(page: Page, app: Awaited<ReturnType<typeof startApp>>) {
  const first = await (await fetch(`${app.base}/api/drafts/editing-v1`)).json();
  const markdown = ARTICLE.replace('# 終電の設計', '# 終電のしくみ').replace('決めるわけではないらしい。', '決めるわけではない。');
  expect((await fetch(`${app.base}/api/drafts/editing-v1`, { method: 'PUT', headers: { 'content-type': 'application/json', origin: app.origin }, body: json({ state: { markdown, notes: [] }, baseRevision: first.revision }) })).status).toBe(200);
  await page.goto(app.editor);
  await page.locator('header.top').getByRole('button', { name: '直し終えた' }).click();
  await page.getByRole('button', { name: '確定して直し終える' }).click();
  await expect(page.getByRole('heading', { name: '直し終えました' })).toBeVisible();
  await expect(page.locator('article.judgment').first()).toBeVisible();
}

test.describe('B-1 cards', () => {
  let app: Awaited<ReturnType<typeof startApp>>;
  test.beforeEach(async () => { app = await startApp(); });
  test.afterEach(async () => { await app.close(); });

  for (const scheme of ['light', 'dark'] as const) {
    test(`${scheme} 1440: opening a pill grows its card, accepting folds it into its line and washes the new words`, async ({ page }) => {
      const errors = watchErrors(page);
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(app.editor);
      await startReview(page);
      await expect(card(page, 'f1')).toBeVisible();
      // The first card arrives with a fade, not by pushing anything aside.
      await expect(page.locator('.fold').first()).toHaveClass(/is-appearing|is-open/);
      await settled(page);
      await shot(page, `editor-${scheme}-1440`);

      // Opening ② folds ① back into its pill and grows ②; neither leaves a ghost behind.
      await page.locator('[data-pill-finding-id="f2"]').click();
      await expect(card(page, 'f2')).toBeVisible();
      await expect(page.locator('.review-card')).toHaveCount(1);
      await settled(page);
      await expect(page.locator('.review-card-ghost')).toHaveCount(0);
      await expect(page.locator('[data-pill-finding-id="f1"]')).toBeVisible();

      // Accept ②: its line says so at once, the card folds away, and the new words carry the brass wash for a moment.
      await card(page, 'f2').getByRole('button', { name: '採る', exact: true }).click();
      await expect(page.locator('[data-done-action="applied"]')).toContainText('採りました');
      await expect(page.locator('.ProseMirror .review-settled')).toHaveText('何時に止まるかだ。');
      await expect(page.locator('.ProseMirror .review-settled')).toHaveCount(0);
      await expect(page.locator('.ProseMirror')).toContainText('何時に止まるかだ。');
      await settled(page);
      await expect(page.locator('.review-card-ghost')).toHaveCount(0);
      // ① is the one left, and it is the open card again.
      await expect(card(page, 'f1')).toBeVisible();
      await expect(page.locator('.review-card')).toHaveCount(1);

      // Setting ① aside right away: the last card folds, both lines remain, nothing is left mid-fold.
      await card(page, 'f1').getByRole('button', { name: '見送る' }).click();
      await expect(page.locator('[data-done-action]')).toHaveCount(2);
      await expect(page.locator('.review-card')).toHaveCount(0);
      await settled(page);
      await expect(page.locator('.review-card-ghost')).toHaveCount(0);
      await noOverflow(page, `editor ${scheme}`);
      expect(errors).toEqual([]);
    });
  }

  test('prefers-reduced-motion: a decided card leaves at once, with no fold and no lingering wash', async ({ page }) => {
    const errors = watchErrors(page);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(app.editor);
    await startReview(page);
    await expect(card(page, 'f1')).toBeVisible();
    await card(page, 'f1').getByRole('button', { name: '採る', exact: true }).click();
    await expect(page.locator('[data-done-action="applied"]')).toBeVisible();
    await expect(page.locator('.review-card-ghost')).toHaveCount(0);
    await expect(card(page, 'f2')).toBeVisible();
    // The wash is there for the eye but has no duration to play out.
    const wash = await page.locator('.ProseMirror .review-settled').evaluateAll(els => els.map(el => getComputedStyle(el).animationDuration));
    for (const duration of wash) expect(parseFloat(duration)).toBeLessThan(0.01);
    expect(errors).toEqual([]);
  });

  test('390: the card opens under its paragraph and folds with no overflow', async ({ page }) => {
    const errors = watchErrors(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(app.editor);
    await startReview(page);
    await expect(card(page, 'f1')).toBeVisible();
    await settled(page);
    await noOverflow(page, 'editor 390');
    await card(page, 'f1').scrollIntoViewIfNeeded();
    await shot(page, 'editor-390');
    await page.locator('[data-pill-finding-id="f2"]').click();
    await expect(card(page, 'f2')).toBeVisible();
    await settled(page);
    await noOverflow(page, 'editor 390 after switching');
    expect(errors).toEqual([]);
  });
});

test.describe('decisions rail and cards', () => {
  let app: Awaited<ReturnType<typeof startApp>>;
  test.beforeEach(async () => { app = await startApp(); });
  test.afterEach(async () => { await app.close(); });

  test('pointing at a cited decision lights its card, and pointing at or focusing the card lights the decision, with no layout shift', async ({ page }) => {
    const errors = watchErrors(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(app.editor);
    await startReview(page);
    const first = card(page, 'f1');
    await expect(first).toBeVisible();
    await page.getByTestId('inspector-toggle').click();
    await settled(page);
    const rail = page.getByTestId('judgments-rail');
    const cited = rail.locator(`li[data-decision-id="${MEDIUM}"]`);
    await expect(cited).toHaveAttribute('data-status', 'applied');
    await expect(cited).toContainText('この節の ① に効いた');
    const before = { card: await first.boundingBox(), row: await cited.boundingBox() };

    await cited.hover();
    await expect(first).toHaveClass(/is-linked/);
    await expect(cited).toHaveClass(/is-linked/);
    await expect.poll(() => first.evaluate(el => getComputedStyle(el).borderTopColor)).toBe(LIGHT_MARK);
    await shot(page, 'editor-rail-link-1440');
    expect(await first.boundingBox()).toEqual(before.card);
    expect(await cited.boundingBox()).toEqual(before.row);

    await page.locator('.ProseMirror > h1').hover();
    await expect(first).not.toHaveClass(/is-linked/);
    await expect(cited).not.toHaveClass(/is-linked/);

    // From the card's side: the pointer, then keyboard focus.
    await first.locator('.review-card-reason').hover();
    await expect(cited).toHaveClass(/is-linked/);
    await expect(rail.locator(`li[data-decision-id="${DRAFT}"]`)).not.toHaveClass(/is-linked/);
    await page.locator('.ProseMirror > h1').hover();
    await expect(cited).not.toHaveClass(/is-linked/);
    await first.getByRole('button', { name: '採る', exact: true }).focus();
    await expect(cited).toHaveClass(/is-linked/);
    await cited.focus();
    await expect(first).toHaveClass(/is-linked/);
    await page.locator('.ProseMirror > h1').click();
    await expect(cited).not.toHaveClass(/is-linked/);
    expect(errors).toEqual([]);
  });

  test('820: the inspector toggle opens the drawer in place, and its rows light the card too', async ({ page }) => {
    const errors = watchErrors(page);
    await page.setViewportSize({ width: 820, height: 1180 });
    await page.goto(app.editor);
    await startReview(page);
    await expect(card(page, 'f1')).toBeVisible();
    const toggle = page.getByTestId('inspector-toggle');
    const toggleBox = await toggle.boundingBox();
    await toggle.click();
    const drawer = page.getByTestId('judgments-rail');
    await expect(drawer).toBeVisible();
    expect(await toggle.boundingBox()).toEqual(toggleBox);
    await drawer.locator(`li[data-decision-id="${MEDIUM}"]`).hover();
    await expect(card(page, 'f1')).toHaveClass(/is-linked/);
    await page.keyboard.press('Escape');
    await expect(drawer).toHaveCount(0);
    await expect(card(page, 'f1')).not.toHaveClass(/is-linked/);
    expect(errors).toEqual([]);
  });
});

test.describe('⌘K', () => {
  let app: Awaited<ReturnType<typeof startApp>>;
  test.beforeEach(async () => { app = await startApp(); });
  test.afterEach(async () => { await app.close(); });

  test('dark 1440: ask, wait and the diff fade in place; the card never moves off its anchor', async ({ page }) => {
    const errors = watchErrors(page);
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(app.editor);
    await expect(page.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'true');
    await page.evaluate(([a, b]) => {
      const root = document.querySelector('.ProseMirror') as HTMLElement;
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let start: [Node, number] | null = null, end: [Node, number] | null = null, node: Node | null;
      while ((node = walker.nextNode())) {
        const text = node.textContent!;
        if (!start && text.includes(a)) start = [node, text.indexOf(a)];
        if (!end && text.includes(b)) end = [node, text.indexOf(b) + b.length];
      }
      const range = document.createRange(); range.setStart(start![0], start![1]); range.setEnd(end![0], end![1]);
      const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range); root.focus();
    }, ['車両基地に戻る時間を足す。', '何時に止まらなければならないかだ。']);
    await page.keyboard.press('Meta+k');
    const dialog = page.getByRole('dialog', { name: 'インライン依頼' });
    await expect(dialog).toBeVisible();
    const anchored = await dialog.boundingBox();
    await page.getByRole('textbox', { name: '依頼' }).fill('もっと短く');
    await page.getByRole('button', { name: '送る' }).click();
    await expect(dialog.getByTestId('inline-diff-row')).toHaveCount(2);
    const after = await dialog.boundingBox();
    expect(after!.x).toBe(anchored!.x);
    expect(after!.y).toBe(anchored!.y);
    const adopt = dialog.getByRole('button', { name: '採る', exact: true });
    await adopt.focus();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Shift+Tab');
    await expect(adopt).toBeFocused();
    expect(await adopt.evaluate(el => getComputedStyle(el).outlineStyle)).not.toBe('none');
    await shot(page, 'cmdk-dark-1440');
    await noOverflow(page, '⌘K dark');
    expect(errors).toEqual([]);
  });
});

test.describe('finish screen', () => {
  let app: Awaited<ReturnType<typeof startApp>>;
  test.beforeEach(async () => { app = await startApp(); });
  test.afterEach(async () => { await app.close(); });

  const thumbOn = (page: Page, name: string) => expect.poll(async () => {
    const judgment = page.locator('article.judgment').first();
    const [thumb, radio] = await Promise.all([judgment.locator('.judgment-scope-thumb').boundingBox(), judgment.getByRole('radio', { name, exact: true }).boundingBox()]);
    return Boolean(thumb && radio && Math.abs(thumb.x - radio.x) < 1 && Math.abs(thumb.width - radio.width) < 1);
  }).toBe(true);

  for (const scheme of ['light', 'dark'] as const) {
    for (const viewport of [{ width: 1440, height: 900 }, { width: 820, height: 1180 }, { width: 390, height: 844 }]) {
      test(`${scheme} ${viewport.width}: the scope thumb glides, the evidence folds, and 採る draws its check`, async ({ page }) => {
        const errors = watchErrors(page);
        await page.emulateMedia({ colorScheme: scheme });
        await page.setViewportSize(viewport);
        await finishEdited(page, app);
        const judgment = page.locator('article.judgment').first();
        await expect(judgment.locator('.judgment-scope > div')).toHaveClass(/has-indicator/);
        await thumbOn(page, 'エッセイ');
        if (viewport.width === 1440) await shot(page, `finish-${scheme}-1440`);
        await judgment.getByRole('radio', { name: '全体' }).click();
        await expect(judgment.getByRole('radio', { name: '全体' })).toHaveAttribute('aria-checked', 'true');
        await thumbOn(page, '全体');

        const toggle = judgment.getByRole('button', { name: /根拠の直し/ });
        await toggle.click();
        await expect(toggle).toHaveAttribute('aria-expanded', 'true');
        await expect(judgment.locator('.judgment-pair').first()).toBeVisible();
        await settled(page);
        await noOverflow(page, `finish ${scheme} ${viewport.width} evidence open`);
        await toggle.click();
        await expect(judgment.locator('.judgment-pair')).toHaveCount(0);

        await judgment.getByRole('button', { name: '採る', exact: true }).click();
        await expect(judgment.getByText(/台帳に入れました/)).toBeVisible();
        await expect(judgment).toHaveClass(/is-adopted/);
        const check = judgment.locator('.judgment-check path');
        await expect(check).toBeVisible();
        await expect.poll(() => check.evaluate(el => getComputedStyle(el).strokeDashoffset)).toMatch(/^0(px)?$/);
        await noOverflow(page, `finish ${scheme} ${viewport.width}`);
        if (viewport.width === 1440 && scheme === 'dark') await shot(page, 'finish-adopted-dark-1440');
        expect(errors).toEqual([]);
      });
    }
  }

  test('the finish screen settles in with a short stagger, and lands at once under reduced motion', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await finishEdited(page, app);
    const delays = await page.locator('.completion-column > *').evaluateAll(els => els.slice(0, 3).map(el => getComputedStyle(el).animationDelay));
    expect(delays).toEqual(['0s', '0.04s', '0.08s']);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const reduced = await page.locator('.completion-column > *').evaluateAll(els => els.map(el => parseFloat(getComputedStyle(el).animationDuration)));
    for (const duration of reduced) expect(duration).toBeLessThan(0.01);
  });
});

test.describe('list navigation', () => {
  let app: Awaited<ReturnType<typeof startApp>>;
  test.beforeEach(async () => { app = await startApp(); });
  test.afterEach(async () => { await app.close(); });

  test('double presses on the tabs and quick backs never leave a transition stuck or the page out of step with the address', async ({ page }) => {
    const errors = watchErrors(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(app.origin);
    await expect(page.getByRole('heading', { level: 1, name: /の番|書いている/ })).toBeVisible();
    const nav = page.locator('nav.side');
    await nav.getByTestId('side-library-toggle').click();
    const ledger = nav.locator('a[data-view="ledger"]'), mine = nav.locator('a[data-view="mine"]');
    await ledger.dblclick();
    await expect(page.getByRole('heading', { name: '判断台帳', exact: true })).toBeVisible();
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.vt ?? null)).toBeNull();
    expect(await page.evaluate(() => location.hash)).toBe('#/ledger');
    await mine.dblclick();
    await expect(page.getByRole('heading', { level: 1, name: /の番|書いている/ })).toBeVisible();
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.vt ?? null)).toBeNull();
    await ledger.click();
    await mine.click();
    await ledger.click();
    await page.goBack();
    await page.goBack();
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.vt ?? null)).toBeNull();
    const hash = await page.evaluate(() => location.hash);
    if (hash === '#/ledger') await expect(page.getByRole('heading', { level: 1, name: '判断台帳', exact: true })).toBeVisible();
    else await expect(page.getByRole('heading', { level: 1, name: /の番|書いている/ })).toBeVisible();
    expect(errors).toEqual([]);
  });
});
