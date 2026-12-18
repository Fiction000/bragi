// Track 2A: the whole growth loop inside the built-in sample, with nothing done outside the app. Sample 1 is reviewed and
// finished, the finish screen shows what changed and the judgment is adopted, one click opens sample 2, and the adopted
// judgment is on the review there. The agent is a stand-in `claude` on PATH.
import { test, expect } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import ja from '../../src/locales/ja.ts';
import en from '../../src/locales/en.ts';

const RULE = '機能の説明は、押すボタンの名前から書きはじめる。';

const FAKE = `import { appendFileSync, existsSync } from 'node:fs';
// The connection check Bragi makes before it saves the choice: installed, and signed in.
if (process.argv.includes('--version')) { console.log('2.1.0 (Claude Code)'); process.exit(0); }
if (process.argv[2] === 'auth') { console.log(JSON.stringify({ loggedIn: true })); process.exit(0); }
// Bragi starts the CLI with an allow-listed environment only, so the fake finds its files beside itself.
const here = (name) => new URL('../' + name, import.meta.url).pathname.replace(/^\\/([A-Za-z]:)/, '$1');
let input = '';
process.stdin.on('data', d => { input += d; });
process.stdin.on('end', () => {
  // What the real CLI prints when it is installed but nobody has logged in.
  if (existsSync(here('logged-out'))) return void process.stdout.write(JSON.stringify({ is_error: true, result: 'Not logged in · Please run /login' }));
  if (existsSync(here('overloaded'))) return void process.stdout.write(JSON.stringify({ is_error: true, result: 'API Error: 529 Overloaded. See /login docs elsewhere' }));
  appendFileSync(here('prompts.jsonl'), JSON.stringify(input) + '\\n');
  let result;
  const pair = input.match(/\\[(E\\d+)\\]/);
  if (pair) result = { candidates: [{ scope: 'global', kind: 'phrasing', rule: ${JSON.stringify(RULE)}, why: 'ボタン名を先に出していた。', evidence: [pair[1]] }], recurrence: [] };
  else {
    const sectionId = input.match(/section_id=(s-[a-f0-9]+)/)[1];
    const sectionSha = input.match(/section_sha=([a-f0-9]{64})/)[1];
    const body = input.split(/section_sha=[a-f0-9]{64}\\n\\n/)[1];
    const quote = body.split('\\n').find(l => l.trim() && !l.startsWith('#')).match(/^[^。]+。/)[0];
    result = { findings: [{ finding_id: 'f1', section_id: sectionId, base_revision: sectionSha, anchor: { quote, occurrence: 1 }, category: 'auto', rationale: '前置きを削ります。', proposal: quote.replace(/^.*?「/, '「'), decision_required: false, source_refs: [] }] };
  }
  process.stdout.write(JSON.stringify({ result: JSON.stringify(result) }));
});
`;

let tmp: string, server: ChildProcess, origin: string, notes: string, log: string, home: string;

test.beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'bragi-sample-loop-'));
  home = path.join(tmp, 'home');
  const bin = path.join(tmp, 'bin');
  notes = path.join(home, 'notes');
  log = path.join(tmp, 'prompts.jsonl');
  await mkdir(notes, { recursive: true });
  await mkdir(bin);
  await writeFile(path.join(bin, 'fake-claude.mjs'), FAKE);
  await writeFile(path.join(bin, 'claude'), `#!/bin/sh\nexec "${process.execPath}" "${path.join(bin, 'fake-claude.mjs')}" "$@"\n`);
  await chmod(path.join(bin, 'claude'), 0o755);
  const env: NodeJS.ProcessEnv = { PATH: `${bin}${path.delimiter}${process.env.PATH}`, HOME: home, TMPDIR: tmp, BRAGI_CONFIG: path.join(home, 'Library', 'Bragi', 'bragi.config.json') };
  server = spawn(process.execPath, [path.resolve('server.mjs'), '--desktop', '--port', '0'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let errors = '';
  server.stderr!.on('data', d => { errors += d; });
  origin = await new Promise((resolve, reject) => {
    server.stdout!.on('data', d => { const m = /listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(String(d)); if (m) resolve(m[1]); });
    server.on('exit', code => reject(new Error(`server exited ${code}: ${errors}`)));
  });
});

test.afterEach(async () => {
  server.kill();
  await rm(tmp, { recursive: true, force: true });
});

const prompts = async () => (await readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line) as string);

async function startSample(page, lang: 'ja' | 'en' = 'ja') {
  await page.goto(`${origin}/?lang=${lang}`);
  const d = lang === 'ja' ? ja : en;
  await page.getByRole('button', { name: d['setup.sample.link'] }).click();
  await page.getByRole('button', { name: d['setup.start'] }).click();
  await expect(page.locator('.q-row').first()).toBeVisible();
}
const openSample = (page) => page.getByRole('link', { name: ja['dash.hint.title'] }).click();
async function reviewFirstSection(page) {
  const heading = page.locator('.ProseMirror > h2').first();
  await expect(heading).toBeVisible();
  // The pill mounts once the article has laid out; a hover that lands earlier is tried again.
  await expect(async () => {
    await heading.hover();
    await expect(page.locator('.section-review-trigger')).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 15_000 });
  await page.locator('.section-review-trigger').click();
  await expect(page.getByText('前置きを削ります。')).toBeVisible({ timeout: 15_000 });
}

test('sample 1 to sample 2: finish, see the changes, adopt the judgment, and it is on the review of the next article', async ({ page }, info) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await startSample(page);
  const dir = path.join(home, 'Documents', 'Bragi');
  expect((await readdir(dir)).sort()).toEqual(['.bragi', 'Bragi へようこそ.md', '次の下書き 提案の使い方.md'].sort());
  await expect(page.locator('.q-row')).toHaveCount(2);
  await openSample(page);
  await expect(page.locator('.doc-title')).toContainText('Bragi へようこそ');

  await reviewFirstSection(page);
  expect((await prompts()).at(-1)).not.toContain('Decisions the writer adopted');
  await page.getByRole('button', { name: '採用' }).first().click();
  await expect(page.getByRole('status').filter({ hasText: '保存済み' })).toBeVisible();
  await page.getByRole('button', { name: '編集を完了' }).click();
  await page.locator('dialog[open]').getByRole('button', { name: '編集を完了' }).click();

  await expect(page.getByRole('heading', { name: '編集が完了しました' })).toBeVisible();
  await expect(page.locator('.completion')).not.toContainText(home);
  await expect(page.locator('.completion')).not.toContainText('·');
  // What changed: the removed preamble is struck, and what is left of the sentence is plain text around it.
  const passage = page.getByTestId('diff-passage');
  await expect(passage).toHaveCount(1);
  await expect(passage.locator('del')).toContainText('節の見出しの横にある');
  await expect(page.getByRole('button', { name: /すべての直しを見る/ })).toHaveCount(0);

  // Before anything is adopted the way on is offered, and it is the one primary button on the screen.
  const primary = page.getByRole('link', { name: '次の原稿を編集 →' });
  await expect(primary).toBeVisible();
  await expect(page.locator('.completion .btn-primary')).toHaveCount(1);
  await expect(page.locator('.completion-next p')).toHaveText('「次の下書き：提案の採り方」を開きます。');

  const judgment = page.locator('article.judgment').first();
  await expect(judgment).toContainText(RULE, { timeout: 15_000 });
  await judgment.getByRole('button', { name: 'ルールに追加' }).click();
  await expect(judgment.getByText(/ルールに追加しました/)).toBeVisible();
  await expect(judgment).toHaveClass(/is-adopted/);
  await expect(judgment.getByRole('button', { name: '元に戻す' })).toBeVisible();
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: path.join(process.env.BRAGI_EVIDENCE_DIR ?? info.outputDir, 'finish-1440-after-adopt.png'), fullPage: true });

  await primary.click();
  await expect(page.locator('.doc-title')).toContainText('次の下書き：提案の採り方');
  await reviewFirstSection(page);
  await expect(page.getByTestId('review-judgments')).toHaveText('判断 1 件を踏まえています');
  const last = (await prompts()).at(-1)!;
  expect(last).toContain('Decisions the writer adopted');
  expect(last).toContain(RULE);
});

test('taking an adopted judgment back removes it from the ledger and the next review no longer carries it', async ({ page }) => {
  test.setTimeout(90_000);
  await startSample(page);
  await openSample(page);
  await reviewFirstSection(page);
  await page.getByRole('button', { name: '採用' }).first().click();
  await expect(page.getByRole('status').filter({ hasText: '保存済み' })).toBeVisible();
  await page.getByRole('button', { name: '編集を完了' }).click();
  await page.locator('dialog[open]').getByRole('button', { name: '編集を完了' }).click();
  const judgment = page.locator('article.judgment').first();
  await expect(judgment).toContainText(RULE, { timeout: 15_000 });
  await judgment.getByRole('button', { name: 'ルールに追加' }).click();
  await judgment.getByRole('button', { name: '元に戻す' }).click();
  await expect(judgment.getByText('ルールから外しました')).toBeVisible();
  await expect(judgment).not.toHaveClass(/is-adopted/);
  // A reload keeps it taken back: the ledger is the record.
  await page.reload();
  await expect(page.locator('article.judgment').first().getByText('ルールから外しました')).toBeVisible();

  await page.getByRole('link', { name: '次の原稿を編集 →' }).click();
  await reviewFirstSection(page);
  await expect(page.getByTestId('review-judgments')).toHaveCount(0);
  expect((await prompts()).at(-1)).not.toContain(RULE);
});

test('with nobody else to write the way on is the draft list, and a finish with no text change says so', async ({ page }) => {
  test.setTimeout(60_000);
  await startSample(page);
  const dir = path.join(home, 'Documents', 'Bragi');
  await rm(path.join(dir, '次の下書き 提案の使い方.md'));
  await page.goto(origin);
  await expect(page.locator('.q-row')).toHaveCount(1);
  await openSample(page);
  await page.getByRole('button', { name: '編集を完了' }).first().click();
  await page.locator('dialog[open]').getByRole('button', { name: '編集を完了' }).click();
  await expect(page.getByRole('heading', { name: '編集が完了しました' })).toBeVisible();
  await expect(page.getByText('文章を変えずに編集を完了しました。')).toBeVisible();
  await expect(page.getByTestId('diff-passage')).toHaveCount(0);
  await expect(page.getByRole('link', { name: '次の原稿を編集 →' })).toHaveCount(0);
  const back = page.locator('.completion .btn-primary');
  await expect(back).toHaveCount(1);
  await expect(back).toHaveText('下書き一覧へ戻る');
  await expect(page.getByRole('button', { name: '編集を再開' })).toBeVisible();
  await back.click();
  await expect(page.locator('.q-row')).toHaveCount(1);
});

test('more than three edited passages: three shown, the toggle shows all and folds back', async ({ page }) => {
  test.setTimeout(60_000);
  await startSample(page);
  await openSample(page);
  const base = new URL(page.url()).pathname.replace(/\/$/, '');
  await page.evaluate(async base => {
    const draft = await (await fetch(`${base}/api/drafts/text`)).json();
    const markdown = draft.state.markdown.replace(/。/g, 'です。');
    const r = await fetch(`${base}/api/drafts/text`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ state: { ...draft.state, markdown }, baseRevision: draft.revision }) });
    if (!r.ok) throw new Error(String(r.status));
  }, base);
  await page.reload();
  await page.getByRole('button', { name: '編集を完了' }).first().click();
  await page.locator('dialog[open]').getByRole('button', { name: '編集を完了' }).click();
  await expect(page.getByRole('heading', { name: '編集が完了しました' })).toBeVisible();
  await expect(page.getByTestId('diff-passage')).toHaveCount(3);
  const toggle = page.getByRole('button', { name: /すべての変更を見る（\d+ か所）/ });
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  const total = Number((await toggle.textContent())!.match(/(\d+) か所/)![1]);
  expect(total).toBeGreaterThan(3);
  await toggle.click();
  await expect(page.getByTestId('diff-passage')).toHaveCount(total);
  await page.getByRole('button', { name: '最初の 3 か所だけ表示' }).click();
  await expect(page.getByTestId('diff-passage')).toHaveCount(3);
});

for (const width of [1440, 390]) {
  test(`the finish screen has no horizontal overflow at ${width}px`, async ({ page }, info) => {
    test.setTimeout(90_000);
    await page.setViewportSize({ width, height: 900 });
    await startSample(page);
    await openSample(page);
    // The review panel is a different surface at 390px; the finish screen is the subject here, so the edit goes in through the API.
    const base = new URL(page.url()).pathname.replace(/\/$/, '');
    await page.evaluate(async base => {
      const draft = await (await fetch(`${base}/api/drafts/text`)).json();
      const r = await fetch(`${base}/api/drafts/text`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ state: { ...draft.state, markdown: draft.state.markdown.replace(/。/g, 'です。') }, baseRevision: draft.revision }) });
      if (!r.ok) throw new Error(String(r.status));
    }, base);
    await page.reload();
    await page.evaluate(() => (document.querySelector('.top') as HTMLElement | null)?.scrollIntoView());
    await page.getByRole('button', { name: '編集を完了' }).first().evaluate((el: HTMLButtonElement) => el.click());
    await page.locator('dialog[open]').getByRole('button', { name: '編集を完了' }).click();
    await expect(page.getByRole('heading', { name: '編集が完了しました' })).toBeVisible();
    const judgment = page.locator('article.judgment').first();
    await expect(judgment).toContainText(RULE, { timeout: 15_000 });
    await judgment.getByRole('button', { name: 'ルールに追加' }).click();
    await expect(judgment).toHaveClass(/is-adopted/);
    await page.evaluate(() => window.scrollTo(0, 0));
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    const column = await page.locator('.completion').boundingBox();
    expect(column!.width).toBeLessThanOrEqual(width === 1440 ? 1160 : 760);
    await page.screenshot({ path: path.join(process.env.BRAGI_EVIDENCE_DIR ?? info.outputDir, `finish-${width}.png`), fullPage: true });
  });
}

test('English: the same loop reads in English and lands on the second sample', async ({ page }) => {
  test.setTimeout(60_000);
  await startSample(page, 'en');
  await expect(page.locator('.q-row')).toHaveCount(2);
  await page.getByRole('link', { name: en['dash.hint.title'] }).click();
  await page.getByRole('button', { name: 'Finish editing' }).first().click();
  await page.locator('dialog[open]').getByRole('button', { name: 'Finish editing' }).click();
  await expect(page.getByRole('heading', { name: 'Editing finished' })).toBeVisible();
  await expect(page.getByText('You finished without changing the text.')).toBeVisible();
  await page.getByRole('link', { name: 'Edit the next draft →' }).click();
  await expect(page.locator('.doc-title')).toContainText('Your next draft: taking suggestions');
});

// The judgments list and the ledger are stood in for, so two adopted cards and the order of the answers are under the test's control.
const card = (id: string, rule: string) => ({ proposalId: `P-${id}`, scope: 'global', medium: null, kind: 'phrasing', rule, why: '', evidence: [], status: 'adopted', adoptedAs: id });
async function finishWithAdopted(page, { retire, ledger }: { retire: (route: any) => Promise<void>; ledger: (route: any) => Promise<void> }) {
  await page.route('**/judgments', route => route.request().method() === 'GET'
    ? route.fulfill({ json: { status: 'done', draft: 'x', candidates: [card('D-1', '規則その一。'), card('D-2', '規則その二。')], recurrence: [] } }) : route.continue());
  await page.route('**/api/ledger/retire', retire);
  await page.route('**/api/ledger', ledger);
  await startSample(page);
  await openSample(page);
  await page.getByRole('button', { name: '編集を完了' }).first().click();
  await page.locator('dialog[open]').getByRole('button', { name: '編集を完了' }).click();
  await expect(page.getByRole('heading', { name: '編集が完了しました' })).toBeVisible();
  await expect(page.locator('article.judgment.is-adopted')).toHaveCount(2);
}
const ledgerBody = (retired: string[]) => ({ decisions: ['D-1', 'D-2'].map(id => ({ meta: { id, status: retired.includes(id) ? 'retired' : 'active' } })) });

test('undoing two adopted cards in a row: a late, older ledger answer cannot bring the first one back', async ({ page }) => {
  test.setTimeout(60_000);
  const held: any[] = [];
  let hold = false;
  await finishWithAdopted(page, {
    retire: route => route.fulfill({ json: {} }),
    ledger: async route => { if (hold) held.push(route); else await route.fulfill({ json: ledgerBody([]) }); },
  });
  hold = true;
  const one = page.locator('article.judgment', { hasText: '規則その一' }), two = page.locator('article.judgment', { hasText: '規則その二' });
  await one.getByRole('button', { name: '元に戻す' }).click();
  await expect(one.getByText('ルールから外しました')).toBeVisible();
  await two.getByRole('button', { name: '元に戻す' }).click();
  await expect(two.getByText('ルールから外しました')).toBeVisible();
  await expect.poll(() => held.length).toBe(2);
  // The newer read (both retired) answers first, then the older one (only the first retired).
  await held[1].fulfill({ json: ledgerBody(['D-1', 'D-2']) });
  await held[0].fulfill({ json: ledgerBody(['D-1']) });
  await page.waitForTimeout(300);
  await expect(page.locator('article.judgment.is-adopted')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '元に戻す' })).toHaveCount(0);
  await expect(page.getByText('ルールから外しました')).toHaveCount(2);
});

test('the ledger read failing after a successful undo still shows the card as taken out', async ({ page }) => {
  test.setTimeout(60_000);
  let fail = false;
  await finishWithAdopted(page, {
    retire: route => route.fulfill({ json: {} }),
    ledger: route => (fail ? route.fulfill({ status: 500, json: {} }) : route.fulfill({ json: ledgerBody([]) })),
  });
  fail = true;
  const one = page.locator('article.judgment', { hasText: '規則その一' });
  await one.getByRole('button', { name: '元に戻す' }).click();
  await expect(one.getByText('ルールから外しました')).toBeVisible();
  await expect(one).not.toHaveClass(/is-adopted/);
  await page.waitForTimeout(300);
  await expect(one.getByText('ルールから外しました')).toBeVisible();
  await expect(page.locator('article.judgment.is-adopted')).toHaveCount(1);
});

test('an undo the ledger refuses says so and leaves the card adopted', async ({ page }) => {
  test.setTimeout(60_000);
  await finishWithAdopted(page, {
    retire: route => route.fulfill({ status: 500, body: 'nope' }),
    ledger: route => route.fulfill({ json: ledgerBody([]) }),
  });
  const one = page.locator('article.judgment', { hasText: '規則その一' });
  await one.getByRole('button', { name: '元に戻す' }).click();
  await expect(one.getByRole('alert')).toHaveText('元に戻せませんでした');
  await expect(one).toHaveClass(/is-adopted/);
  await expect(one.getByRole('button', { name: '元に戻す' })).toBeEnabled();
});
