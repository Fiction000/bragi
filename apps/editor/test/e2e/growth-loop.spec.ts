import { test, expect, type Page } from '@playwright/test';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createDecision } from '@wle/core';
import { createEditorServer } from '../../server.mjs';

// Track 3C: the growth loop closes. What the writer took and set aside in the review reaches the distillation, the decisions
// in force stand quietly beside the text (1440) or in one chip (820, 390), and the ledger names each decision's article.
const FAKE_KEY = 'e2e-fake-key';
const json = (value: unknown) => JSON.stringify(value);
const listen = (server: http.Server) => new Promise<number>(resolve => server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port)));

const ARTICLE = '# 終電の設計\n\n駅の時刻表を眺めていると、最後の行だけが妙に重く見える。\n\n## 最後の一本は、逆算で決まる\n\n終電の時刻は、始発から順に積み上げて決めるわけではないらしい。車両基地に戻る時間を足す。\n\nつまり終電とは、何時まで走れるかではなく、何時に止まらなければならないかだ。\n\n## 待つ側の設計\n\n乗り継ぎ駅では、遅れてきた電車を数分だけ待つことがある。\n';
const GLOBAL = 'D-2026-11-16-pages-q01', MEDIUM = 'D-2026-11-17-no-hearsay', DRAFT = 'D-2026-11-18-one-claim';
const FINDINGS = [
  { id: 'f1', quote: '決めるわけではないらしい。', proposal: '決めるわけではない。', rationale: '「らしい」と伝聞にすると、次の段落の言い切りとかみ合いません。', refs: [MEDIUM] },
  { id: 'f2', quote: '何時に止まらなければならないかだ。', proposal: '何時に止まるかだ。', rationale: '文を短くして言い切ります。', refs: [DRAFT] },
];

async function startApp(options: { hold?: boolean } = {}) {
  const oldUrl = process.env.BRAGI_HERMES_API_URL, oldKey = process.env.BRAGI_HERMES_API_KEY;
  const inputs: string[] = [];
  let released = !options.hold;
  const hermes = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(chunk as Buffer);
    if (req.method === 'POST' && req.url === '/v1/runs') { inputs.push(JSON.parse(Buffer.concat(chunks).toString()).input); res.writeHead(202, { 'content-type': 'application/json' }); res.end(json({ run_id: `run-${inputs.length}`, status: 'queued' })); return; }
    const match = req.url?.match(/^\/v1\/runs\/run-(\d+)$/);
    if (req.method === 'GET' && match) {
      const input = inputs[Number(match[1]) - 1];
      const sectionId = input.match(/section_id=(s-[a-f0-9]+)/)![1], sectionSha = input.match(/section_sha=([a-f0-9]{64})/)![1];
      const found = FINDINGS.filter(finding => input.includes(finding.quote));
      const output = { findings: found.map(finding => ({ finding_id: finding.id, section_id: sectionId, base_revision: sectionSha, anchor: { quote: finding.quote, occurrence: 1 }, category: 'auto', rationale: finding.rationale, proposal: finding.proposal, decision_required: false, source_refs: finding.refs })) };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(json({ run_id: `run-${match[1]}`, status: released ? 'completed' : 'running', ...(released ? { output: json(output) } : {}) })); return;
    }
    if (req.method === 'GET' && req.url?.includes('/events')) { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(''); return; }
    res.writeHead(404); res.end();
  });
  process.env.BRAGI_HERMES_API_URL = `http://127.0.0.1:${await listen(hermes)}`; process.env.BRAGI_HERMES_API_KEY = FAKE_KEY;
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'bragi-growth-'));
  const drafts = path.join(tmp, 'drafts'), led = path.join(tmp, 'ledger');
  await cp(path.resolve('../../packages/core/test/fixtures/drafts'), drafts, { recursive: true });
  await writeFile(path.join(drafts, 'editing-sample/editor-run/05_final/e.md'), ARTICLE);
  const decision = (id: string, scope: 'global' | 'medium' | 'draft', body: string, source: string) => createDecision(led, { id, scope, medium: scope === 'medium' ? 'エッセイ' : null, draft: scope === 'draft' ? 'editing-sample' : null, kind: 'phrasing', status: 'active', decided_by: '著者', decided_at: id.slice(2, 12), source, body });
  await decision(GLOBAL, 'global', 'ページ番号を本文に書かない。', 'drafts/editing-sample/editor-run/editing-v1#E00 (title: 合成データ：直し中の記事)');
  await decision(MEDIUM, 'medium', '伝聞の語尾で主張をぼかさない。', 'drafts/removed-essay/editor-run/e#E01 (title: 消えたエッセイ)');
  await decision(DRAFT, 'draft', '一文に条件を三つ以上並べない。', 'drafts/removed-too/copy-review-report-x.md#Q02');
  // Not in force for this article: another medium's decision, and a retired one.
  await createDecision(led, { id: 'D-2026-11-19-column-only', scope: 'medium', medium: 'コラム', kind: 'phrasing', status: 'active', decided_by: '著者', decided_at: '2026-11-19', source: 'synthetic', body: 'コラムだけの判断。' });
  const prompts: string[] = [];
  const server = await createEditorServer({ draftsRoot: drafts, port: 0, github: null, taskNotesDir: null, ledgerDir: led, distill: async (prompt: string) => { prompts.push(prompt); return json({ candidates: [], recurrence: [] }); } });
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const run = (await (await fetch(`${origin}/api/dashboard`)).json()).drafts.find((d: { slug: string }) => d.slug === 'editing-sample').editorRuns[0];
  return { origin, editor: `${origin}/r/${run.key}/`, prompts, release: () => { released = true; }, close: async () => {
    await new Promise<void>(resolve => server.close(() => resolve())); await new Promise<void>(resolve => hermes.close(() => resolve())); await rm(tmp, { recursive: true, force: true });
    if (oldUrl === undefined) delete process.env.BRAGI_HERMES_API_URL; else process.env.BRAGI_HERMES_API_URL = oldUrl;
    if (oldKey === undefined) delete process.env.BRAGI_HERMES_API_KEY; else process.env.BRAGI_HERMES_API_KEY = oldKey;
  } };
}

const evidence = async () => { const dir = process.env.BRAGI_EVIDENCE_DIR ?? path.resolve('test-results'); await mkdir(dir, { recursive: true }); return dir; };
const startReview = async (page: Page) => {
  await expect(page.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'true');
  await expect(async () => { await page.locator('.ProseMirror > h2').first().hover(); await page.getByRole('button', { name: '「最後の一本は、逆算で決まる」の節をレビュー' }).click({ timeout: 2000 }); }).toPass({ timeout: 15_000 });
};
const row = (page: Page, id: string) => page.locator(`[data-testid="judgments-rail"] li[data-decision-id="${id}"]`);
const overflow = (page: Page) => page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, viewport: innerWidth }));

test('1440: the margin lists the decisions in force, says they were handed to the section while it waits, and which card each one reached', async ({ page }) => {
  const app = await startApp({ hold: true });
  try {
    await page.setViewportSize({ width: 1440, height: 1000 }); await page.goto(app.editor);
    // Plan 2 (A+C): right inspector starts closed; open it via top-bar toggle.
    await expect(page.getByTestId('judgments-rail')).toHaveCount(0);
    await page.getByTestId('inspector-toggle').click();
    const rail = page.getByTestId('judgments-rail');
    await expect(rail).toBeVisible();
    await expect(rail.getByRole('heading')).toHaveText('適用中のルール3');
    await expect(rail.locator('li')).toHaveCount(3);
    await expect(rail).not.toContainText('コラムだけの判断');
    // At rest each rule is only its statement: no 「この記事ではまだ」 repeated down the margin (Wave 2, F25).
    for (const id of [GLOBAL, MEDIUM, DRAFT]) await expect(row(page, id)).not.toContainText('この記事ではまだ');
    // Right 360px inspector sits to the right of the text column inside the viewport.
    const box = (await rail.boundingBox())!, shell = (await page.locator('.editor-shell').boundingBox())!;
    expect(box.width).toBeLessThanOrEqual(360 + 1); expect(box.x).toBeGreaterThanOrEqual(shell.x + shell.width - 1); expect(box.x + box.width).toBeLessThanOrEqual(1440 + 1);
    await expect(page.getByTestId('judgments-chip')).toHaveCount(0);

    await startReview(page);
    await expect(page.getByTestId('review-waiting')).toBeVisible();
    for (const id of [GLOBAL, MEDIUM, DRAFT]) await expect(row(page, id)).toContainText('この節のレビューに渡しました');

    app.release();
    await expect(page.locator('.review-card[data-finding-id="f1"]')).toBeVisible();
    await expect(row(page, MEDIUM)).toContainText('この節の提案 ① で使用');
    await expect(row(page, DRAFT)).toContainText('この節の提案 ② で使用');
    await expect(row(page, GLOBAL)).toContainText('この原稿では未使用');
    await expect(row(page, MEDIUM).locator('.judgments-status')).toHaveCSS('color', 'rgb(122, 90, 36)');
    await page.screenshot({ path: path.join(await evidence(), 'b1a-active-judgments-1440.png') });
    // Setting the first proposal aside takes ① back out of the margin.
    await page.locator('.review-card[data-finding-id="f1"]').getByRole('button', { name: '使わない' }).click();
    await expect(row(page, MEDIUM)).toContainText('この原稿では未使用');
    await expect(row(page, DRAFT)).toContainText('この節の提案 ② で使用');
    expect(await overflow(page)).toEqual({ scroll: 1440, viewport: 1440 });
    // The trigger stays above its heading instead of landing on the column.
    const trigger = page.locator('.section-review-trigger[data-section-trigger="start"]');
    await expect(async () => {
      await page.locator('.ProseMirror > h2').last().scrollIntoViewIfNeeded();
      await page.locator('.ProseMirror > h2').last().hover();
      await expect(trigger).toBeVisible({ timeout: 1000 });
    }).toPass({ timeout: 10_000 });
    const t = (await trigger.boundingBox())!;
    const shellNow = (await page.locator('.editor-shell').boundingBox())!;
    const railNow = (await rail.boundingBox())!;
    expect(t.x).toBeGreaterThanOrEqual(0);
    expect(t.x + t.width).toBeLessThanOrEqual(railNow.x);
    expect(railNow.x).toBeGreaterThanOrEqual(shellNow.x + shellNow.width - 1);

    await row(page, GLOBAL).scrollIntoViewIfNeeded();
    await rail.getByRole('link', { name: 'スタイルルールを開く' }).click();
    await expect(page.getByRole('heading', { name: 'スタイルルール', level: 1 })).toBeVisible();
    expect(new URL(page.url()).hash).toBe('#/ledger');
  } finally { await app.close(); }
});

for (const width of [820, 390]) {
  test(`${width}: the top-bar inspector toggle opens the right drawer cleanly with no overflow`, async ({ page }) => {
    const app = await startApp();
    try {
      await page.setViewportSize({ width, height: 900 }); await page.goto(app.editor);
      const toggle = page.getByTestId('inspector-toggle');
      await expect(toggle).toBeVisible();
      await expect(toggle).toContainText('3');
      await expect(page.getByTestId('judgments-rail')).toHaveCount(0);
      expect(await overflow(page)).toEqual({ scroll: width, viewport: width });
      await toggle.click();
      const drawer = page.getByTestId('judgments-rail');
      await expect(drawer).toBeVisible();
      await expect(drawer.locator('li')).toHaveCount(3);
      const box = (await drawer.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0); expect(box.x + box.width).toBeLessThanOrEqual(width + 1);
      expect(await overflow(page)).toEqual({ scroll: width, viewport: width });
      await page.screenshot({ path: path.join(await evidence(), `b1d-judgments-chip-${width}.png`) });
      await page.keyboard.press('Escape');
      await expect(drawer).toHaveCount(0);
      await toggle.click();
      await drawer.getByRole('link', { name: 'スタイルルールを開く' }).click();
      await expect(page.getByRole('heading', { name: 'スタイルルール', level: 1 })).toBeVisible();
    } finally { await app.close(); }
  });
}

test('a rejected proposal with the writer\'s reason, and a taken one, reach the distillation when the draft is finished', async ({ page }) => {
  const app = await startApp();
  try {
    await page.setViewportSize({ width: 1440, height: 1000 }); await page.goto(app.editor);
    await startReview(page);
    const first = page.locator('.review-card[data-finding-id="f1"]');
    await expect(first).toBeVisible();
    await first.getByRole('textbox', { name: /使わない理由/ }).fill('「らしい」は筆者の距離感。残したい。');
    await first.getByRole('button', { name: '使わない' }).click();
    await page.locator('.review-card[data-finding-id="f2"]').getByRole('button', { name: '採用', exact: true }).click();
    await expect(page.locator('.review-pill.is-done')).toHaveCount(2);
    await page.getByRole('button', { name: '編集を完了' }).first().click();
    await page.locator('dialog[open]').getByRole('button', { name: '編集を完了' }).click();
    await expect(page.getByRole('heading', { name: /この直しから見つかったルール案/ }).first()).toBeVisible();
    await expect.poll(() => app.prompts.length).toBe(1);
    const prompt = app.prompts[0];
    expect(prompt).toMatch(/却下した提案（本文には入っていない。書き手が望んだ案ではない）\n {2}元の文: 決めるわけではないらしい。\n {2}却下された提案: 決めるわけではない。/);
    expect(prompt).toContain('書き手が見送った理由: 「らしい」は筆者の距離感。残したい。');
    expect(prompt).toMatch(/採った提案（本文に反映済み）\n {2}元の文: 何時に止まらなければならないかだ。\n {2}提案: 何時に止まるかだ。/);
    await expect(page.getByTestId('judgments-review-summary')).toHaveText('レビューの提案を 1 件採用し、1 件は使いませんでした。使わなかった理由 1 件も参考にしています。');
  } finally { await app.close(); }
});

test('the ledger names each decision by its article title: the list\'s title, the one stored with it, or an honest "gone" - never a path', async ({ page }) => {
  const app = await startApp();
  try {
    await page.setViewportSize({ width: 1440, height: 1000 }); await page.goto(`${app.origin}/#/ledger`);
    const source = (id: string) => page.locator(`tr[data-id="${id}"] .ledger-source`);
    await expect(source(GLOBAL)).toHaveText('「合成データ：直し中の記事」から');
    await expect(source(MEDIUM)).toHaveText('「消えたエッセイ」から');
    await expect(source(DRAFT)).toHaveText('元の原稿は見つかりません');
    await expect(page.locator(`tr[data-id="${DRAFT}"] .cell-scope .scope-chip`)).toHaveText('合成データ：直し中の記事');
    await expect(page.locator(`tr[data-id="${DRAFT}"] .cell-scope .scope-chip`)).toHaveAttribute('title', 'この原稿：合成データ：直し中の記事');
    // Read the table once every cell has its title: before that the scope cell may still show the slug.
    const text = await page.locator('.decision-table').innerText();
    expect(text).not.toMatch(/drafts\/|editor-run|\.md|#E0|title:|editing-sample/);
    await page.screenshot({ path: path.join(await evidence(), 'ledger-provenance-1440.png') });
  } finally { await app.close(); }
});
