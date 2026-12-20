// T3 activation from nothing: an empty HOME and no settings, the real server started the way the desktop app starts it
// (--desktop, BRAGI_CONFIG). Everything after the start is done on screen: choose the folder, open the sample, review a
// section, finish (the .md is written back), adopt a judgment, then review a second article and see the judgment reach the
// agent's prompt. The agent is a stand-in `claude` on PATH, so the app finds it the same way it finds the real one.
import { test, expect } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import ja from '../../src/locales/ja.ts';

const RULE = '機能の説明は、押すボタンの名前から書きはじめる。';

const FAKE = `import { appendFileSync, existsSync } from 'node:fs';
// Bragi starts the CLI with an allow-listed environment only, so the fake finds its files beside itself.
const here = (name) => new URL('../' + name, import.meta.url).pathname.replace(/^\\/([A-Za-z]:)/, '$1');
// The connection check Bragi makes before it saves the choice: installed, and signed in unless 'signed-out' says otherwise.
if (process.argv.includes('--version')) { console.log('2.1.0 (Claude Code)'); process.exit(0); }
if (process.argv[2] === 'auth') { console.log(JSON.stringify({ loggedIn: !existsSync(here('signed-out')) })); process.exit(existsSync(here('signed-out')) ? 1 : 0); }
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

let tmp: string, server: ChildProcess, origin: string, notes: string, log: string;

test.beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'bragi-first-run-'));
  const home = path.join(tmp, 'home'), bin = path.join(tmp, 'bin');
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

// The three steps for a plain folder: where (the path typed, as there is no desktop folder picker here), range, agent.
async function setUpFolder(page, folder: string) {
  // The folder field opens once a source is chosen.
  await page.getByRole('radio', { name: 'フォルダ' }).check();
  await page.getByRole('textbox', { name: 'フォルダのパス' }).fill(folder);
  await page.getByRole('button', { name: '次へ' }).click();
}
async function startWithFolder(page, folder: string) {
  await setUpFolder(page, folder);
  await page.getByRole('button', { name: 'このフォルダで進む' }).click();
  await page.getByRole('button', { name: 'Bragi を始める' }).click();
}

async function reviewFirstSection(page) {
  const heading = page.locator('.ProseMirror > h2').first();
  await expect(heading).toBeVisible();
  await heading.hover();
  await page.locator('.section-review-trigger').click();
  await expect(page.getByText('前置きを削ります。')).toBeVisible({ timeout: 15_000 });
}

test('first launch to a judgment reaching the next article, on screen only', async ({ page }) => {
  test.setTimeout(90_000);
  expect((await (await fetch(`${origin}/api/dashboard`)).json()).error).toBe('Setup needed');
  await page.goto(origin);
  await expect(page.getByRole('heading', { name: '原稿の保存先を選ぶ' })).toBeVisible();
  await setUpFolder(page, notes);
  await page.getByRole('button', { name: 'このフォルダで進む' }).click();
  await expect(page.locator('[data-agent="claude"]').getByText(ja['setup.claude.found'])).toBeVisible();
  await expect(page.locator('.setup-path-details')).not.toHaveAttribute('open', '');
  await expect(page.locator('.setup-path-code')).toBeHidden();
  await page.locator('.setup-path-details summary').click();
  await expect(page.locator('.setup-path-code')).toHaveText(/\/claude$/);
  await page.getByRole('button', { name: 'Bragi を始める' }).click();

  await page.getByText('Bragi へようこそ').first().click();
  await reviewFirstSection(page);
  expect((await prompts()).at(-1)).not.toContain('Decisions the writer adopted');
  await page.getByRole('button', { name: '採用' }).first().click();
  await expect(page.locator('.ProseMirror')).not.toContainText('節の見出しの横にある');
  await expect(page.getByRole('status').filter({ hasText: '保存済み' })).toBeVisible();
  await page.getByRole('button', { name: '編集を完了' }).click();
  await page.locator('dialog[open]').getByRole('button', { name: '編集を完了' }).click();

  await expect(page.getByRole('heading', { name: /この直しから見つかったルール案/ })).toBeVisible({ timeout: 15_000 });
  const judgment = page.locator('article.judgment').first();
  await expect(judgment).toContainText(RULE);
  await judgment.getByRole('button', { name: 'ルールに追加' }).click();
  await expect(judgment.getByText(/ルールに追加しました/)).toBeVisible();

  const written = await readFile(path.join(notes, 'Bragi へようこそ.md'), 'utf8');
  expect(written).toContain('「この節をレビュー」を押すと、エージェントが直しを提案します。');
  expect(written).not.toContain('節の見出しの横にある');
  expect(await readdir(path.join(notes, '.bragi', 'backups'))).toHaveLength(1);

  await writeFile(path.join(notes, '時刻表メモ.md'), '# 時刻表メモ\n\n前書き。\n\n## 始発\n\n駅の掲示板を見ると、始発は五時十二分に出ます。\n');
  await page.goto(origin);
  await page.getByText('時刻表メモ').first().click();
  await reviewFirstSection(page);
  await expect(page.getByTestId('review-judgments')).toHaveText('スタイルルール 1 件を使っています');
  const last = (await prompts()).at(-1)!;
  expect(last).toContain('Decisions the writer adopted');
  expect(last).toContain(RULE);
});

test('a folder that does not exist is refused on screen and nothing is written', async ({ page }) => {
  await page.goto(origin);
  await setUpFolder(page, path.join(notes, 'missing'));
  await expect(page.getByRole('alert')).toHaveText('そのフォルダは見つかりません。');
  await expect(page.getByRole('heading', { name: '原稿の保存先を選ぶ' })).toBeVisible();
  expect(await readdir(notes)).toEqual([]);
});

test('Claude Code installed but not logged in: the review says to log in, not only that it failed', async ({ page }) => {
  await writeFile(path.join(tmp, 'logged-out'), '');
  await page.goto(origin);
  await startWithFolder(page, notes);
  await page.getByText('Bragi へようこそ').first().click();
  await expect(async () => { await page.locator('.ProseMirror > h2').first().hover(); await page.locator('.section-review-trigger').click({ timeout: 2000 }); }).toPass({ timeout: 15_000 });
  await expect(page.getByRole('alert')).toContainText('ターミナルで claude を一度起動してログインしてから', { timeout: 15_000 });
});

test('an overloaded agent reads as a usage limit, never as the agent\'s own words, even ones that mention /login', async ({ page }) => {
  await writeFile(path.join(tmp, 'overloaded'), '');
  await page.goto(origin);
  await startWithFolder(page, notes);
  await page.getByText('Bragi へようこそ').first().click();
  await expect(async () => { await page.locator('.ProseMirror > h2').first().hover(); await page.locator('.section-review-trigger').click({ timeout: 2000 }); }).toPass({ timeout: 15_000 });
  const alert = page.getByRole('alert');
  await expect(alert).toContainText('利用の上限に達しました。しばらく待ってから試してください。', { timeout: 15_000 });
  await expect(alert).not.toContainText('API Error');
  await expect(alert).not.toContainText('ログインしてから');
});

// A3-4: the agent step is drawn from the registry, and the choice is checked with the agent itself before it is saved.
test('the one CLI found is chosen for the writer, and the check passes on to setup', async ({ page }) => {
  await page.goto(origin);
  await setUpFolder(page, notes);
  await page.getByRole('button', { name: 'このフォルダで進む' }).click();
  await expect(page.getByRole('radio', { name: 'Claude Code' })).toBeChecked();
  await expect(page.getByRole('radio', { name: 'Anthropic API キー' })).not.toBeChecked();
  await expect(page.getByRole('button', { name: 'Bragi を始める' })).toBeEnabled();
});

test('signed out of Claude Code: the check refuses before saving, says how to sign in, and the settings file is byte for byte as it was', async ({ page }) => {
  await writeFile(path.join(tmp, 'signed-out'), '');
  const configFile = path.join(tmp, 'home', 'Library', 'Bragi', 'bragi.config.json');
  const before = await readFile(configFile);
  await page.goto(origin);
  await startWithFolder(page, notes);
  await expect(page.getByRole('alert')).toContainText('ターミナルで claude を一度起動してログインしてから', { timeout: 15_000 });
  await expect(page.getByRole('heading', { name: '使うエージェントを選ぶ' })).toBeVisible();
  expect(await readFile(configFile)).toEqual(before);
  expect(await readdir(notes)).toEqual([]);
  // Signed in now: the same press sets up.
  await rm(path.join(tmp, 'signed-out'));
  await page.getByRole('button', { name: 'Bragi を始める' }).click();
  await expect(page.getByText('Bragi へようこそ').first()).toBeVisible({ timeout: 15_000 });
  expect(JSON.parse(await readFile(configFile, 'utf8')).agent).toBe('claude');
});

test('a key of the wrong shape is refused on screen and nothing is written', async ({ page }) => {
  const configFile = path.join(tmp, 'home', 'Library', 'Bragi', 'bragi.config.json');
  const before = await readFile(configFile);
  await page.goto(origin);
  await setUpFolder(page, notes);
  await page.getByRole('button', { name: 'このフォルダで進む' }).click();
  await page.getByRole('radio', { name: 'Anthropic API キー' }).check();
  const key = page.getByRole('textbox', { name: 'Anthropic API キー' }).or(page.locator('input.setup-key'));
  await expect(key).toHaveAttribute('placeholder', 'sk-ant-…');
  await key.fill('not-a-key');
  await page.getByRole('button', { name: 'Bragi を始める' }).click();
  await expect(page.getByRole('alert')).toHaveText('Anthropic の API キーの形ではありません。');
  expect(await readFile(configFile)).toEqual(before);
  expect(await readdir(notes)).toEqual([]);
});

test('Enter while composing in the folder path input does not inspect or advance, while a plain Enter does', async ({ page }) => {
  const inspectRequests: string[] = [];
  page.on('request', req => { if (req.url().includes('/api/setup/inspect')) inspectRequests.push(req.url()); });
  await page.goto(origin);
  await page.getByRole('radio', { name: 'フォルダ' }).check();
  const pathInput = page.getByRole('textbox', { name: 'フォルダのパス' });
  await pathInput.fill(notes);

  for (const ime of [{ isComposing: true, keyCode: 13 }, { isComposing: false, keyCode: 229 }]) {
    await pathInput.evaluate((element, { isComposing, keyCode }) => {
      const event = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true, isComposing });
      Object.defineProperty(event, 'keyCode', { get: () => keyCode });
      element.dispatchEvent(event);
    }, ime);
    await expect(pathInput, `IME Enter (${JSON.stringify(ime)}) keeps the folder path step open`).toBeVisible();
    expect(inspectRequests, `IME Enter (${JSON.stringify(ime)}) must not call /api/setup/inspect`).toHaveLength(0);
  }

  await pathInput.press('Enter');
  await expect(page.getByRole('button', { name: 'このフォルダで進む' })).toBeVisible();
  expect(inspectRequests).toHaveLength(1);
});
