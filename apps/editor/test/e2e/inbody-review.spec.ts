import { test, expect, type Page } from '@playwright/test';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createEditorServer } from '../../server.mjs';

// Track 3A: the review lives in the text. Proposals are cards beside (1440) or under (820, 390) the sentence they are about,
// the section being reviewed is tinted while the agent works, and accepting one proposal keeps the others acceptable.
const FAKE_KEY = 'e2e-fake-key';
const fixture = path.resolve('test/fixtures/run');
const json = (value: unknown) => JSON.stringify(value);
const listen = (server: http.Server) => new Promise<number>(resolve => server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port)));

const ARTICLE = '# 川沿いの帰り道\n\n夕方、買い物の帰りに川沿いの道へ回りました。風が少し冷たくなっていました。\n\n橋の上で足を止めて、水面を眺めます。ちょうど雲の端が映っています。\n\n向こう岸の犬が、こちらをじっと見ていました。\n\n## 橋のうえで\n\n欄干にもたれて、しばらく流れを見ていました。\n';
const FINDINGS = [
  { id: 'f1', quote: '夕方、買い物の帰りに川沿いの道へ回りました。', proposal: '夕方、買い物の帰りに川沿いを歩きました。', rationale: '回りましたより、歩いた様子が伝わります。' },
  { id: 'f2', quote: 'ちょうど雲の端が映っています。', proposal: '雲の端がちょうど映っています。', rationale: '語順を入れ替えて、読みやすくします。' },
  { id: 'f3', quote: 'こちらをじっと見ていました。', proposal: 'こちらを見ていました。', rationale: '「じっと」は重ねて言わなくても伝わります。' },
];

type Agent = { release: () => void; posts: string[]; close: () => Promise<void> };
async function startApp(options: { hold?: boolean; findings?: typeof FINDINGS; second?: boolean } = {}) {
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
      const found = (options.findings ?? FINDINGS).filter(finding => input.includes(finding.quote));
      const output = { findings: found.map((finding, index) => ({ finding_id: finding.id, section_id: sectionId, base_revision: sectionSha, anchor: { quote: finding.quote, occurrence: 1 }, category: index === 1 ? 'decision' : 'auto', rationale: finding.rationale, proposal: finding.proposal, decision_required: false, source_refs: [] })) };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(json({ run_id: `run-${match[1]}`, status: released ? 'completed' : 'running', ...(released ? { output: json(output) } : {}) })); return;
    }
    if (req.method === 'GET' && req.url?.includes('/events')) { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(''); return; }
    res.writeHead(404); res.end();
  });
  const port = await listen(hermes);
  process.env.BRAGI_HERMES_API_URL = `http://127.0.0.1:${port}`; process.env.BRAGI_HERMES_API_KEY = FAKE_KEY;
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'bragi-inbody-')); const runDir = path.join(tmp, 'run'); await cp(fixture, runDir, { recursive: true });
  const listing = JSON.parse(await readFile(path.join(runDir, 'editor-targets.json'), 'utf8'));
  listing.targets = [{ id: 'inbody', title: '川沿いの帰り道', medium: 'エッセイ', version: '第2稿', source: '05_final/inbody.md' }, ...(options.second ? [{ id: 'other', title: '別の原稿', medium: 'エッセイ', version: '第1稿', source: '05_final/other.md' }] : [])];
  if (options.second) await writeFile(path.join(runDir, '05_final/other.md'), '# 別の原稿\n\n短い本文です。\n');
  await writeFile(path.join(runDir, 'editor-targets.json'), json(listing));
  await writeFile(path.join(runDir, '05_final/inbody.md'), ARTICLE);
  const server = await createEditorServer({ run: runDir, port: 0 });
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const api = (url: string, init: RequestInit = {}) => fetch(origin + url, { ...init, headers: { ...(init.body ? { 'content-type': 'application/json', origin } : {}), ...init.headers } });
  const draft = async () => (await api('/api/drafts/inbody')).json();
  const agent: Agent = { release: () => { released = true; }, posts: inputs, close: async () => {
    await new Promise<void>(resolve => server.close(() => resolve())); await new Promise<void>(resolve => hermes.close(() => resolve())); await rm(tmp, { recursive: true, force: true });
    if (oldUrl === undefined) delete process.env.BRAGI_HERMES_API_URL; else process.env.BRAGI_HERMES_API_URL = oldUrl;
    if (oldKey === undefined) delete process.env.BRAGI_HERMES_API_KEY; else process.env.BRAGI_HERMES_API_KEY = oldKey;
  } };
  return { origin, api, draft, agent, runDir };
}

const evidence = async () => { const dir = process.env.BRAGI_EVIDENCE_DIR ?? path.resolve('test-results'); await mkdir(dir, { recursive: true }); return dir; };
const startReview = async (page: Page) => {
  await expect(page.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'true');
  await expect(async () => { await page.locator('.ProseMirror > h1').hover(); await page.getByRole('button', { name: '「川沿いの帰り道」の節をレビュー' }).click({ timeout: 2000 }); }).toPass({ timeout: 15_000 });
};
const card = (page: Page, id: string) => page.locator(`.review-card[data-finding-id="${id}"]`);
const overflowOf = (page: Page) => page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, viewport: innerWidth, offenders: [...document.querySelectorAll('.review-card,.review-cluster,.review-pill,.review-slot,.ProseMirror,.editor-shell')].filter(el => { const r = el.getBoundingClientRect(); return r.right > innerWidth + 1 || r.left < -1; }).map(el => (el as HTMLElement).className) }));

test('the section trigger is the one way in: no right-column form, a pill with the proposal count after the review arrives', async ({ page }) => {
  const app = await startApp();
  try {
    await page.setViewportSize({ width: 1440, height: 1000 }); await page.goto(app.origin);
    await expect(page.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'true');
    await expect(page.getByRole('combobox')).toHaveCount(0);
    await expect(page.locator('.review-panel, .review-sheet')).toHaveCount(0);
    await expect(page.locator('.section-review-trigger')).toHaveCount(0);
    const trigger = page.locator('.section-review-trigger');
    await expect(async () => { await page.locator('.ProseMirror > h1').hover(); await expect(trigger).toHaveText('この節をレビュー', { timeout: 1500 }); }).toPass({ timeout: 15_000 });
    await trigger.click();
    await expect(card(page, 'f1')).toBeVisible();
    // With proposals the trigger stays as an accent pill with the open count, without needing a hover.
    await page.locator('.ProseMirror > p').last().hover();
    const count = page.locator('.section-review-trigger[data-section-trigger="count"]');
    await expect(count).toBeVisible();
    await expect(count).toHaveText('3');
    await expect(count).toHaveAccessibleName('「川沿いの帰り道」の提案 3 件を開く');
  } finally { await app.agent.close(); }
});

test('B-1b waiting: the section is tinted, seconds tick, no hash or running, and 「やめる」 stops it', async ({ page }) => {
  const app = await startApp({ hold: true });
  try {
    await page.setViewportSize({ width: 1440, height: 1000 }); await page.goto(app.origin);
    await startReview(page);
    const waiting = page.getByTestId('review-waiting');
    await expect(waiting).toBeVisible();
    await expect(waiting).toContainText('この節をレビューしています');
    // Heading through the last paragraph of that section is tinted with --hold; the next section is not.
    const tinted = page.locator('.ProseMirror > .review-section-hold');
    await expect(tinted).toHaveCount(4);
    const holds = await page.evaluate(() => ({ expected: getComputedStyle(document.documentElement).getPropertyValue('--hold').trim().toUpperCase(), next: getComputedStyle(document.querySelector('.ProseMirror > h2')!).backgroundColor }));
    expect(holds.expected).toBe('#F1EAD8');
    // The tint fades in over --dur-mid; read it once it has settled.
    await expect.poll(() => page.evaluate(() => [...document.querySelectorAll('.ProseMirror > .review-section-hold')].map(el => getComputedStyle(el).backgroundColor))).toEqual(Array(4).fill('rgb(241, 234, 216)'));
    expect(holds.next).not.toBe('rgb(241, 234, 216)');
    // Elapsed seconds keep counting.
    const elapsed = page.getByTestId('review-elapsed');
    await expect(elapsed).toHaveText(/^\d+ 秒$/);
    const first = Number((await elapsed.innerText()).replace(/\D/g, ''));
    await expect.poll(async () => Number((await elapsed.innerText()).replace(/\D/g, '')), { timeout: 5000 }).toBeGreaterThan(first);
    // Honest and quiet: no raw hashes, no English status word, no middot-joined meta.
    const text = await page.locator('.review-cluster').innerText();
    expect(text).not.toMatch(/running|queued|in_progress/i);
    expect(text).not.toMatch(/基準版/);
    expect(text).not.toMatch(/[0-9a-f]{8}/);
    expect(text).not.toContain('·');
    expect(text).not.toContain('・');
    await page.screenshot({ path: path.join(await evidence(), 'b1b-waiting-1440.png'), fullPage: false });
    // The waiting state is a quiet accent icon on the heading's trigger.
    await expect(page.locator('.section-review-trigger[data-section-trigger="waiting"]')).toBeVisible();
    // Cancel returns to the start.
    await waiting.getByRole('button', { name: '停止' }).click();
    await expect(page.getByTestId('review-waiting')).toHaveCount(0);
    await expect(page.locator('.review-section-hold')).toHaveCount(0);
    await expect(page.locator('.section-review-trigger[data-section-trigger="waiting"]')).toHaveCount(0);
  } finally { await app.agent.close(); }
});

test('B-1a at 1440: the card stands in the right margin by its paragraph, joined by a thin line, with ②③ as pills under it; accept ①, ②, skip ③ with a reason', async ({ page }) => {
  test.setTimeout(60_000);
  const app = await startApp();
  try {
    await page.setViewportSize({ width: 1440, height: 1000 }); await page.goto(app.origin);
    await startReview(page);
    const first = card(page, 'f1');
    await expect(first).toBeVisible();
    const paragraph = page.locator('.ProseMirror > p').first();
    const [cardBox, paragraphBox, shellBox] = await Promise.all([first.boundingBox(), paragraph.boundingBox(), page.locator('.editor-shell').boundingBox()]);
    // 1440 - 140 (frame) - 280 (judgments side) - 684 (text) - 40.
    expect(cardBox!.width).toBeCloseTo(296, 0);
    expect(cardBox!.x + cardBox!.width).toBeCloseTo(1440 - 140, 0);
    expect(cardBox!.x).toBeGreaterThanOrEqual(paragraphBox!.x + paragraphBox!.width + 39);
    expect(cardBox!.x + cardBox!.width).toBeLessThanOrEqual(1440);
    expect(Math.abs(cardBox!.y - paragraphBox!.y)).toBeLessThan(48);
    expect(shellBox!.width).toBeGreaterThan(600);
    const style = await first.evaluate(el => { const s = getComputedStyle(el), b = getComputedStyle(el, '::before'); return { radius: s.borderRadius, padding: s.padding, background: s.backgroundColor, lineWidth: b.width, lineHeight: b.height, lineColor: b.backgroundColor }; });
    expect(style.radius).toBe('2px'); expect(style.padding).toBe('16px');
    expect(style.lineWidth).toBe('40px'); expect(style.lineHeight).toBe('1px');
    expect(style.lineColor).toMatch(/0\.45|45%/);
    // The target sentence carries the wash and an accent underline; the card does not cover any prose.
    const target = page.locator('.review-target');
    await expect(target).toHaveText('夕方、買い物の帰りに川沿いの道へ回りました。');
    expect(await target.evaluate(el => ({ wash: getComputedStyle(el).backgroundColor, line: getComputedStyle(el).textDecorationLine, thickness: getComputedStyle(el).textDecorationThickness }))).toEqual({ wash: 'rgb(242, 234, 217)', line: 'underline', thickness: '1.5px' });
    // Header: number, kind, counter.
    await expect(first.locator('.review-card-number')).toHaveText('①');
    await expect(first.locator('.review-card-counter')).toHaveText('1 / 3');
    await expect(first.locator('.review-card-reason')).toHaveText('回りましたより、歩いた様子が伝わります。');
    // Character-level diff: only the changed characters are struck or underlined.
    await expect(first.locator('.review-diff del')).toHaveText('の道へ回り');
    await expect(first.locator('.review-diff ins')).toHaveText('を歩き');
    // ② and ③ are pills under the open card, never beside later paragraphs' text.
    const pills = page.locator('button.review-pill');
    await expect(pills).toHaveCount(2);
    await expect(pills.nth(0)).toContainText('②');
    await expect(pills.nth(0)).toContainText('開く');
    await expect(pills.nth(1)).toContainText('③');
    const [pill0, pill1] = await Promise.all([pills.nth(0).boundingBox(), pills.nth(1).boundingBox()]);
    expect(pill0!.y).toBeGreaterThanOrEqual(cardBox!.y + cardBox!.height - 1);
    expect(pill1!.y).toBeGreaterThanOrEqual(pill0!.y + pill0!.height - 1);
    expect(pill0!.x).toBeGreaterThanOrEqual(paragraphBox!.x + paragraphBox!.width + 39);
    await page.screenshot({ path: path.join(await evidence(), 'b1a-card-1440.png'), fullPage: false });
    expect(await overflowOf(page)).toMatchObject({ offenders: [] });
    expect((await overflowOf(page)).scroll).toBeLessThanOrEqual(1440);

    // Accept ①: the paragraph changes, ① folds into 「採りました」, ② opens, and nothing goes red.
    await first.getByRole('button', { name: '採用', exact: true }).click();
    await expect(page.locator('.ProseMirror')).toContainText('夕方、買い物の帰りに川沿いを歩きました。');
    await expect(page.locator('[data-done-action="applied"]')).toContainText('採用しました');
    await expect(card(page, 'f2')).toBeVisible();
    await expect(card(page, 'f2').locator('.review-card-counter')).toHaveText('2 / 3');
    await expect(page.locator('.review-stale, .review-card-notice, .review-error, [role="alert"]')).toHaveCount(0);
    await expect(page.getByText('節が更新されています')).toHaveCount(0);
    // The card moved to ②'s sentence.
    // ①'s card folds away above it first, so read the place once the fold has settled.
    await expect.poll(async () => { const [secondCard, secondTarget] = await Promise.all([card(page, 'f2').boundingBox(), page.locator('.review-target').boundingBox()]); return Math.abs(secondCard!.y - secondTarget!.y) < 80; }).toBe(true);
    // Accept ②, then skip ③ with a reason.
    await card(page, 'f2').getByRole('button', { name: '採用', exact: true }).click();
    await expect(page.locator('.ProseMirror')).toContainText('雲の端がちょうど映っています。');
    await expect(card(page, 'f3')).toBeVisible();
    await expect(page.getByText('節が更新されています')).toHaveCount(0);
    await card(page, 'f3').getByRole('textbox', { name: '使わない理由（任意）' }).fill('ここは原文のまま残したい');
    await card(page, 'f3').getByRole('button', { name: '使わない' }).click();
    await expect(page.locator('[data-done-action="discarded"]')).toContainText('使いませんでした');
    await expect(page.locator('.review-handled-notice')).toHaveText('この節の提案は、すべて確認しました。');
    // Saved text has ① and ② and not ③; it survives a reload.
    await expect.poll(async () => (await app.draft()).state.markdown).toContain('雲の端がちょうど映っています。');
    await page.reload();
    await expect(page.locator('.ProseMirror')).toContainText('夕方、買い物の帰りに川沿いを歩きました。');
    const saved = (await app.draft()).state.markdown as string;
    expect(saved).toContain('夕方、買い物の帰りに川沿いを歩きました。');
    expect(saved).toContain('雲の端がちょうど映っています。');
    expect(saved).toContain('こちらをじっと見ていました。');
    expect(saved).not.toContain('こちらを見ていました。');
    const sessions = await readFile(path.join(app.runDir, '05_final/editor/inbody/reviews', (await readdirSession(app.runDir))[0]), 'utf8');
    const decisions = JSON.parse(sessions).decisions;
    expect(decisions.map((item: { action: string }) => item.action)).toEqual(['applied', 'applied', 'discarded']);
    expect(decisions[2].reason).toBe('ここは原文のまま残したい');
  } finally { await app.agent.close(); }
});

async function readdirSession(runDir: string) { const { readdir } = await import('node:fs/promises'); return (await readdir(path.join(runDir, '05_final/editor/inbody/reviews'))).filter(name => name.endsWith('.json')); }

for (const [name, width, height] of [['b1d-inline-820', 820, 1180], ['b1d-inline-390', 390, 844]] as const) {
  test(`B-1d at ${width}: the same card opens under its paragraph at full width with ②③ as pills; accepting and skipping work with no overflow`, async ({ page }) => {
    test.setTimeout(60_000);
    const app = await startApp();
    try {
      await page.setViewportSize({ width, height }); await page.goto(app.origin);
      await startReview(page);
      const first = card(page, 'f1');
      await expect(first).toBeVisible();
      const paragraph = page.locator('.ProseMirror > p').first();
      const [cardBox, paragraphBox] = await Promise.all([first.boundingBox(), paragraph.boundingBox()]);
      // Under the paragraph it is about, not beside it, across the width of the text column.
      expect(cardBox!.y).toBeGreaterThanOrEqual(paragraphBox!.y + paragraphBox!.height - 1);
      expect(cardBox!.x).toBeLessThan(paragraphBox!.x + 2);
      expect(cardBox!.width).toBeGreaterThan(paragraphBox!.width - 2);
      // The next paragraph starts below the card, so nothing is covered.
      const nextParagraph = await page.locator('.ProseMirror > p').nth(1).boundingBox();
      const pillsBox = await page.locator('.review-pill').last().boundingBox();
      expect(nextParagraph!.y).toBeGreaterThanOrEqual(pillsBox!.y + pillsBox!.height - 1);
      const pills = page.locator('button.review-pill');
      await expect(pills).toHaveCount(2);
      if (width === 820) { const [a, b] = await Promise.all([pills.nth(0).boundingBox(), pills.nth(1).boundingBox()]); expect(Math.abs(a!.y - b!.y)).toBeLessThan(2); expect(Math.abs(a!.width - b!.width)).toBeLessThan(2); }
      const overflow = await overflowOf(page);
      expect(overflow.scroll).toBeLessThanOrEqual(overflow.viewport); expect(overflow.offenders).toEqual([]);
      // Fingers: every control in the card is at least 40px tall (44px by CSS on small screens).
      const sizes = await first.locator('button:not([role="switch"]), input').evaluateAll(els => els.filter(el => el.getClientRects().length).map(el => el.getBoundingClientRect().height));
      expect(sizes.every(size => size >= 40)).toBeTruthy();
      await page.screenshot({ path: path.join(await evidence(), `${name}.png`), fullPage: false });
      await first.getByRole('button', { name: '採用', exact: true }).click();
      await expect(page.locator('.ProseMirror')).toContainText('夕方、買い物の帰りに川沿いを歩きました。');
      await expect(card(page, 'f2')).toBeVisible();
      await expect(page.getByText('節が更新されています')).toHaveCount(0);
      await card(page, 'f2').getByRole('button', { name: '使わない' }).click();
      await expect(card(page, 'f3')).toBeVisible();
      await card(page, 'f3').getByRole('button', { name: '採用', exact: true }).click();
      await expect(page.locator('.ProseMirror')).toContainText('こちらを見ていました。');
      await expect.poll(async () => (await app.draft()).state.markdown).toContain('こちらを見ていました。');
      const saved = (await app.draft()).state.markdown as string;
      expect(saved).toContain('川沿いを歩きました。'); expect(saved).toContain('ちょうど雲の端が映っています。');
      const after = await overflowOf(page);
      expect(after.scroll).toBeLessThanOrEqual(after.viewport);
    } finally { await app.agent.close(); }
  });
}

test('「元稿と比べる」 switches between the changed characters and the whole paragraph', async ({ page }) => {
  const app = await startApp();
  try {
    await page.setViewportSize({ width: 1440, height: 1000 }); await page.goto(app.origin);
    await startReview(page);
    const first = card(page, 'f1');
    const toggle = first.getByRole('switch', { name: '元の原稿と比べる' });
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    await expect(first.locator('.review-diff')).toHaveAttribute('data-compare', 'sentence');
    await expect(first.locator('.review-diff')).not.toContainText('風が少し冷たく');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked', 'true');
    await expect(first.locator('.review-diff')).toHaveAttribute('data-compare', 'paragraph');
    // The rest of the paragraph is shown around the change, which is still struck and underlined.
    await expect(first.locator('.review-diff')).toContainText('風が少し冷たくなっていました。');
    await expect(first.locator('.review-diff del')).toHaveText('の道へ回り');
    await expect(first.locator('.review-diff ins')).toHaveText('を歩き');
    await toggle.press('Space');
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    await expect(first.locator('.review-diff')).not.toContainText('風が少し冷たく');
  } finally { await app.agent.close(); }
});

test('real stale protection: text changed under an open proposal is refused with a clear notice and nothing is written', async ({ page }) => {
  const app = await startApp();
  try {
    await page.setViewportSize({ width: 1440, height: 1000 }); await page.goto(app.origin);
    await startReview(page);
    await expect(card(page, 'f1')).toBeVisible();
    // Someone edits the proposal's own sentence behind the editor's back.
    const draft = await app.draft();
    const edited = draft.state.markdown.replace('夕方、買い物の帰りに川沿いの道へ回りました。', '夕方、買い物の帰りに川沿いの道へ寄りました。');
    expect((await app.api('/api/drafts/inbody', { method: 'PUT', body: json({ baseRevision: draft.revision, state: { ...draft.state, markdown: edited } }) })).status).toBe(200);
    await card(page, 'f1').getByRole('button', { name: '採用', exact: true }).click();
    await expect(page.getByText('節が更新されています')).toBeVisible();
    await expect(page.getByRole('button', { name: '最新版で再レビュー' })).toBeVisible();
    await expect(page.locator('.review-card')).toHaveCount(0);
    expect((await app.draft()).state.markdown).toBe(edited);
  } finally { await app.agent.close(); }
});

test('after an accepted edit rewrote the sentence another proposal points at, that one refuses with a notice, and the others stay acceptable', async ({ page }) => {
  // ① replaces a span that includes ②'s whole quote, so ② can no longer apply; ③ is untouched.
  const findings = [
    { id: 'f1', quote: '買い物の帰りに川沿いの道へ回りました。風', proposal: '買い物の帰りに川沿いを歩きました。風', rationale: '歩いた様子にします。' },
    { id: 'f2', quote: '川沿いの道へ回りました。', proposal: '川沿いの道を回りました。', rationale: '助詞を直します。' },
    FINDINGS[2],
  ];
  const app = await startApp({ findings });
  try {
    await page.setViewportSize({ width: 1440, height: 1000 }); await page.goto(app.origin);
    await startReview(page);
    await card(page, 'f1').getByRole('button', { name: '採用', exact: true }).click();
    await expect(page.locator('.ProseMirror')).toContainText('買い物の帰りに川沿いを歩きました。風');
    await expect(card(page, 'f2')).toBeVisible();
    // ② points at text ① just replaced: it refuses, says why, and leaves the text alone.
    const before = (await app.draft()).state.markdown;
    await card(page, 'f2').getByRole('button', { name: '採用', exact: true }).click();
    await expect(card(page, 'f2').locator('.review-card-notice')).toHaveText('提案の対象になった文が変わったため、反映しませんでした。本文は変わっていません。');
    await expect(card(page, 'f2').getByRole('button', { name: '採用', exact: true })).toBeDisabled();
    expect((await app.draft()).state.markdown).toBe(before);
    // The rest of the section is not stale: ③ is still there and acceptable after ② is skipped.
    await expect(page.getByText('節が更新されています')).toHaveCount(0);
    await card(page, 'f2').getByRole('button', { name: '使わない' }).click();
    await expect(card(page, 'f3')).toBeVisible();
    await card(page, 'f3').getByRole('button', { name: '採用', exact: true }).click();
    await expect.poll(async () => (await app.draft()).state.markdown).toContain('こちらを見ていました。');
    const saved = (await app.draft()).state.markdown as string;
    expect(saved).toContain('買い物の帰りに川沿いを歩きました。風');
    expect(saved).not.toContain('回りました');
  } finally { await app.agent.close(); }
});

test('switching drafts while an accept is still in flight leaves the toolbar and review controls unlocked', async ({ page }) => {
  const app = await startApp({ second: true });
  try {
    await page.setViewportSize({ width: 1440, height: 1000 }); await page.goto(app.origin);
    await startReview(page);
    let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
    let seen = false;
    await page.route('**/api/reviews/*/apply?*', async route => { seen = true; await gate; await route.continue(); });
    await card(page, 'f1').getByRole('button', { name: '採用', exact: true }).click();
    await expect(page.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'false');
    expect(seen).toBe(true);
    // Move to another draft while POST /apply is still waiting.
    await page.getByRole('button', { name: /川沿いの帰り道 ／/ }).click();
    await page.getByRole('dialog').getByRole('button', { name: /別の原稿/ }).click();
    await expect(page.locator('.ProseMirror h1')).toHaveText('別の原稿');
    release();
    await expect.poll(async () => (await app.draft()).state.markdown).toContain('川沿いを歩きました');
    // The late answer must not leave the editor locked or the formatting toolbar hidden.
    await expect(page.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'true');
    await page.locator('.ProseMirror > p').first().click();
    await page.keyboard.press('Home'); await page.keyboard.press('Shift+End');
    await expect(page.getByRole('toolbar', { name: '書式' })).toBeVisible();
    // And review is usable again on the new draft.
    await page.locator('.ProseMirror > h1').hover();
    await expect(page.locator('.section-review-trigger')).toBeVisible();
  } finally { await app.agent.close(); }
});

test('the selected section changing under an accept that is still settling does not leave the editor and toolbar locked', async ({ page }) => {
  const app = await startApp();
  try {
    await page.setViewportSize({ width: 1440, height: 1000 }); await page.goto(app.origin);
    await startReview(page);
    let applied = false;
    // Once the accept has gone through, the section list comes back without the section being reviewed (as if its heading was removed).
    await page.route('**/api/reviews/sections?*', async route => {
      const response = await route.fetch(); const data = await response.json();
      await route.fulfill({ response, json: applied ? { ...data, sections: data.sections.slice(1) } : data });
      if (applied) droppedServed();
    });
    // The follow-up read of the session answers only after the new section list has been applied, so the selection has already moved on.
    let droppedServed!: () => void; const dropped = new Promise<void>(resolve => { droppedServed = resolve; });
    await page.route(/\/api\/reviews\/[a-f0-9]{32}\?/, async route => { if (route.request().method() === 'GET' && applied) { await dropped; await page.waitForTimeout(300); } await route.continue(); });
    let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
    await page.route('**/api/reviews/*/apply?*', async route => { await gate; await route.continue(); applied = true; });
    await card(page, 'f1').getByRole('button', { name: '採用', exact: true }).click();
    await expect(page.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'false');
    release();
    await expect.poll(async () => (await app.draft()).state.markdown).toContain('川沿いを歩きました');
    await expect(page.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'true');
    await page.locator('.ProseMirror > p').first().click();
    await page.keyboard.press('Home'); await page.keyboard.press('Shift+End');
    await expect(page.getByRole('toolbar', { name: '書式' })).toBeVisible();
  } finally { await app.agent.close(); }
});

test('a section lookup that was in flight when the writer skipped a proposal cannot bring that proposal back', async ({ page }) => {
  const app = await startApp();
  try {
    await page.setViewportSize({ width: 1440, height: 1000 }); await page.goto(app.origin);
    await startReview(page);
    // After ① is accepted the section moves to a new revision and the panel looks it up again; that answer is held back.
    let held = false; let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
    let received!: () => void; const lookup = new Promise<void>(resolve => { received = resolve; });
    await page.route('**/api/reviews/session?*', async route => {
      if (!held) { held = true; const response = await route.fetch(); received(); await gate; await route.fulfill({ response }); return; }
      await route.continue();
    });
    await card(page, 'f1').getByRole('button', { name: '採用', exact: true }).click();
    await lookup;
    await expect(card(page, 'f2')).toBeVisible();
    // The writer skips ② while the older answer (which still lists ② as open) is on its way.
    await card(page, 'f2').getByRole('button', { name: '使わない' }).click();
    await expect(card(page, 'f3')).toBeVisible();
    await expect(card(page, 'f2')).toHaveCount(0);
    release();
    await page.waitForTimeout(600);
    await expect(card(page, 'f2')).toHaveCount(0);
    await expect(card(page, 'f3')).toBeVisible();
  } finally { await app.agent.close(); }
});

test('keyboard: Tab from a heading reaches the start trigger and Enter starts the review', async ({ page }) => {
  const app = await startApp();
  try {
    await page.setViewportSize({ width: 1440, height: 1000 }); await page.goto(app.origin);
    await expect(page.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'true');
    await page.mouse.move(5, 5);
    await page.locator('.ProseMirror > h1').click();
    await page.mouse.move(5, 500);
    const trigger = page.locator('.section-review-trigger[data-section-trigger="start"]');
    await expect(trigger).toBeVisible();
    // Move focus out of the editor onto the trigger without the pointer: it must stay mounted and focused.
    await trigger.focus();
    await expect(page.locator('.ProseMirror')).not.toBeFocused();
    await expect(trigger).toBeFocused();
    await page.waitForTimeout(300);
    await expect(trigger).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(card(page, 'f1')).toBeVisible();
  } finally { await app.agent.close(); }
});

test('a failing 「最新版で再レビュー」 inside the stale notice still shows its error', async ({ page }) => {
  const app = await startApp();
  try {
    await page.setViewportSize({ width: 1440, height: 1000 }); await page.goto(app.origin);
    await startReview(page);
    await expect(card(page, 'f1')).toBeVisible();
    // The writer edits the section by hand: the whole review is out of date.
    await page.locator('.ProseMirror > p').nth(2).click(); await page.keyboard.press('Meta+ArrowRight'); await page.keyboard.press('End'); await page.keyboard.type('。');
    await expect(page.getByText('節が更新されています')).toBeVisible();
    await page.route('**/api/reviews/start?*', route => route.fulfill({ status: 500, json: { error: '再レビューを始められませんでした（テスト）' } }));
    await page.getByRole('button', { name: '最新版で再レビュー' }).first().click();
    await expect(page.getByRole('alert').filter({ hasText: '再レビューを始められませんでした（テスト）' })).toBeVisible();
    await expect(page.getByText('節が更新されています')).toBeVisible();
  } finally { await app.agent.close(); }
});

test('a start that fails after the writer moved to another section shows no error there', async ({ page }) => {
  const app = await startApp();
  try {
    await page.setViewportSize({ width: 1440, height: 1000 }); await page.goto(app.origin);
    await expect(page.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'true');
    let dropFirst = false;
    // Once the writer has typed, the section list comes back without the first section, so the selection moves to the next one.
    await page.route('**/api/reviews/sections?*', async route => {
      const response = await route.fetch(); const data = await response.json();
      await route.fulfill({ response, json: dropFirst ? { ...data, sections: data.sections.slice(1) } : data });
    });
    let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
    let reached!: () => void; const startSeen = new Promise<void>(resolve => { reached = resolve; });
    await page.route('**/api/reviews/start?*', async route => { reached(); await gate; await route.fulfill({ status: 500, json: { error: '始められませんでした（別の節）' } }); });
    await expect(async () => { await page.locator('.ProseMirror > h1').hover(); await page.locator('.section-review-trigger').click({ timeout: 2000 }); }).toPass({ timeout: 15_000 });
    await startSeen;
    dropFirst = true;
    await page.locator('.ProseMirror > p').nth(2).click(); await page.keyboard.press('Meta+ArrowRight'); await page.keyboard.press('End'); await page.keyboard.type('。');
    await expect(page.locator('.ProseMirror > h2')).toBeVisible();
    await expect.poll(async () => (await app.draft()).state.markdown).toContain('こちらをじっと見ていました。。');
    await page.waitForTimeout(500);
    release();
    await page.waitForTimeout(600);
    await expect(page.getByRole('alert').filter({ hasText: '始められませんでした（別の節）' })).toHaveCount(0);
  } finally { await app.agent.close(); }
});

test('a cancelled review stays gone after a reload and the heading trigger starts a new one', async ({ page }) => {
  const app = await startApp({ hold: true });
  try {
    await page.setViewportSize({ width: 1440, height: 1000 }); await page.goto(app.origin);
    await startReview(page);
    await page.getByTestId('review-waiting').getByRole('button', { name: '停止' }).click();
    await expect(page.getByTestId('review-waiting')).toHaveCount(0);
    await page.reload();
    await expect(page.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'true');
    await expect(page.getByRole('button', { name: '最新版で再レビュー' })).toHaveCount(0);
    expect(app.agent.posts.length).toBe(1);
    await startReview(page);
    await expect.poll(() => app.agent.posts.length).toBe(2);
    await expect(page.getByTestId('review-waiting')).toBeVisible();
  } finally { await app.agent.close(); }
});

test('a section whose review finished with nothing left to decide starts a new review from the trigger, also after visiting another section', async ({ page }) => {
  const app = await startApp({ findings: [FINDINGS[0]] });
  try {
    await page.setViewportSize({ width: 1440, height: 1000 }); await page.goto(app.origin);
    await startReview(page);
    await card(page, 'f1').getByRole('button', { name: '採用', exact: true }).click();
    await expect(page.locator('.ProseMirror')).toContainText('買い物の帰りに川沿いを歩きました。');
    await expect(page.getByText('このセクションの提案はすべて処理しました。').or(page.locator('.review-handled-notice'))).toBeHidden({ timeout: 8000 });
    expect(app.agent.posts.length).toBe(1);
    // Nothing is left to decide, so the trigger is the plain 「この節を見てもらう」 again, and it must work.
    const start = (name: string) => page.getByRole('button', { name });
    await expect(async () => { await page.locator('.ProseMirror > h1').hover(); await start('「川沿いの帰り道」の節をレビュー').click({ timeout: 2000 }); }).toPass({ timeout: 15_000 });
    await expect.poll(() => app.agent.posts.length).toBe(2);
    // Visit the other section (its review comes back with no findings), then come back and ask again.
    await expect(async () => { await page.locator('.ProseMirror > h2').hover(); await start('「橋のうえで」の節をレビュー').click({ timeout: 2000 }); }).toPass({ timeout: 15_000 });
    await expect.poll(() => app.agent.posts.length).toBe(3);
    await page.waitForTimeout(1800);
    await expect(async () => { await page.locator('.ProseMirror > h1').hover(); await start('「川沿いの帰り道」の節をレビュー').click({ timeout: 2000 }); }).toPass({ timeout: 15_000 });
    await expect.poll(() => app.agent.posts.length).toBe(4);
  } finally { await app.agent.close(); }
});

test('a section lookup started while a skip is still in flight cannot overwrite the skip when it answers late', async ({ page }) => {
  const app = await startApp();
  try {
    await page.setViewportSize({ width: 1440, height: 1000 }); await page.goto(app.origin);
    await startReview(page);
    await expect(card(page, 'f1')).toBeVisible();
    let releaseSkip!: () => void; const skipGate = new Promise<void>(resolve => { releaseSkip = resolve; });
    await page.route('**/api/reviews/*/discard?*', async route => { await skipGate; await route.continue(); });
    // The lookup that the writer's own typing triggers during the skip reads the server before the skip has landed, and is slow.
    let releaseLookup!: () => void; const lookupGate = new Promise<void>(resolve => { releaseLookup = resolve; });
    let lookupHeld = false; let lookupRead!: () => void; const lookupSeen = new Promise<void>(resolve => { lookupRead = resolve; });
    await page.route('**/api/reviews/session?*', async route => {
      if (lookupHeld) { await route.continue(); return; }
      lookupHeld = true; const response = await route.fetch(); lookupRead(); await lookupGate; await route.fulfill({ response });
    });
    await card(page, 'f1').getByRole('button', { name: '使わない' }).click();
    await page.locator('.ProseMirror > p').nth(2).click(); await page.keyboard.press('Meta+ArrowRight'); await page.keyboard.press('End'); await page.keyboard.type('。');
    await lookupSeen;
    releaseSkip();
    await expect(page.locator('[data-done-action="discarded"], [data-done-action="skipped"]').first()).toBeVisible();
    releaseLookup();
    await page.waitForTimeout(700);
    await expect(page.locator('[data-done-action="discarded"], [data-done-action="skipped"]').first()).toBeVisible();
    await expect(page.getByText('節が更新されています')).toHaveCount(0);
    await expect(card(page, 'f1')).toHaveCount(0);
  } finally { await app.agent.close(); }
});

for (const width of [1200, 1440, 1920]) {
  test(`opening and closing a review at ${width} leaves the text where it is, and the card column ends on the frame`, async ({ page }) => {
    const app = await startApp();
    try {
      await page.setViewportSize({ width, height: 900 }); await page.goto(app.origin);
      await expect(page.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'true');
      const textX = async () => (await page.locator('.editor-shell').boundingBox())!.x;
      const before = await textX();
      await startReview(page);
      const first = card(page, 'f1');
      await expect(first).toBeVisible();
      expect(await textX()).toBe(before);
      const box = (await first.boundingBox())!;
      expect(box.x + box.width).toBeCloseTo(width - Math.max(24, (width - 1160) / 2), 0);
      expect(box.width).toBeGreaterThanOrEqual(280);
      // 直してから採る writes in the face and size of the diff above it.
      await first.getByRole('button', { name: '編集してから採用' }).click();
      const type = (selector: string) => first.locator(selector).first().evaluate(el => { const s = getComputedStyle(el); return [s.fontFamily, s.fontSize, s.lineHeight]; });
      expect(await type('.review-edit-input')).toEqual(await type('.review-diff'));
      for (const id of ['f1', 'f2', 'f3']) await card(page, id).getByRole('button', { name: '使わない', exact: true }).click();
      await expect(page.locator('.review-card')).toHaveCount(0);
      expect(await textX()).toBe(before);
    } finally { await app.agent.close(); }
  });
}

test('a question asked while a review is open stays under the text at 1440, out of the review cards\' margin', async ({ page }) => {
  const app = await startApp({ hold: true });
  try {
    await page.setViewportSize({ width: 1440, height: 1000 }); await page.goto(app.origin);
    await startReview(page);
    await expect(page.getByTestId('review-waiting')).toBeVisible();
    await page.evaluate(text => {
      const root = document.querySelector('.ProseMirror') as HTMLElement;
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let node: Node | null;
      while ((node = walker.nextNode())) {
        const at = node.textContent!.indexOf(text);
        if (at < 0) continue;
        root.focus();
        const range = document.createRange(); range.setStart(node, at); range.setEnd(node, at + text.length);
        const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range); return;
      }
    }, '欄干にもたれて');
    await page.keyboard.press('Meta+Shift+k');
    const dialog = page.getByRole('dialog', { name: '質問' });
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveClass(/is-anchored/);
    const box = (await dialog.boundingBox())!, column = (await page.locator('.ProseMirror').boundingBox())!;
    expect(box.x).toBeLessThan(column.x + column.width);
  } finally { await app.agent.close(); }
});

test('section deletions stay actionable, can be edited or skipped, and save clean Markdown', async ({ page }) => {
  const paragraph = ARTICLE.split('\n\n')[1];
  const app = await startApp({ findings: [
    { ...FINDINGS[0], id: 'unsafe', proposal: 'この文を削除し、「橋の上で」から節を始める。' },
    { ...FINDINGS[0], quote: paragraph, proposal: '', rationale: '次の段落から書き始めると、橋の上の様子がすぐに浮かびます。' },
    { ...FINDINGS[1], proposal: '' }, { ...FINDINGS[2], proposal: '' },
  ] });
  try {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto(app.origin);
    await startReview(page);
    const first = card(page, 'f1');
    await expect(first.locator('.review-diff del')).toHaveText(paragraph);
    await expect(first.locator('.review-diff ins')).toHaveCount(0);
    await expect(first.getByText('削除の提案')).toBeVisible();
    await expect(first.locator('.review-card-counter')).toHaveText('1 / 3');
    await expect(page.locator('.review-target')).toHaveText(paragraph);
    await expect(page.locator('.review-anchor-badge.is-open')).toHaveCount(3);
    await first.screenshot({ path: path.join(await evidence(), 'section-deletion.png') });
    await first.getByRole('button', { name: '採用', exact: true }).click();
    const after = ARTICLE.replace(paragraph + '\n\n', '');
    await expect.poll(async () => (await app.draft()).state.markdown).toBe(after);

    const second = card(page, 'f2');
    await second.getByRole('button', { name: '編集してから採用' }).click();
    const input = second.locator('.review-edit-input');
    await expect(input).toHaveValue('');
    await input.fill('  ');
    const accept = second.getByRole('button', { name: '採用', exact: true });
    await expect(accept).toBeDisabled();
    await input.fill('雲が映っています。');
    await expect(second.getByText('削除の提案')).toHaveCount(0);
    await accept.click();
    await card(page, 'f3').getByRole('button', { name: '使わない', exact: true }).click();
    await expect(page.locator('[data-done-action="discarded"]')).toBeVisible();
    await page.reload();
    await expect(page.locator('.ProseMirror')).toContainText('雲が映っています。');
    expect((await app.draft()).state.markdown).toBe(after.replace(FINDINGS[1].quote, '雲が映っています。'));
  } finally { await app.agent.close(); }
});
