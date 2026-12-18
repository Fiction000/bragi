// T7: the activation log from the screen. The server is started the way the desktop app starts it (--desktop,
// BRAGI_CONFIG) with a stand-in `claude`; the writer finds the log from the list, a ⌘K request after an adoption says
// how many judgments it carried, and the summary command reads the file that came out. A server mode list has no link.
import { test, expect } from '@playwright/test';
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createEditorServer } from '../../server.mjs';

const FAKE = `let input = '';
// The connection check Bragi makes before it saves the choice: installed, and signed in.
if (process.argv.includes('--version')) { console.log('2.1.0 (Claude Code)'); process.exit(0); }
if (process.argv[2] === 'auth') { console.log(JSON.stringify({ loggedIn: true })); process.exit(0); }
process.stdin.on('data', d => { input += d; });
process.stdin.on('end', () => {
  const pair = input.match(/\\[(E\\d+)\\]/);
  let result;
  if (input.includes('Return only JSON with exactly these keys')) result = { quote: JSON.parse(input.match(/"quote":("(?:[^"\\\\]|\\\\.)*")/)[1]), replacement: 'ZZREPLACEMENT', rationale: 'ZZREASON' };
  else if (pair) result = { candidates: [{ scope: 'global', kind: 'phrasing', rule: 'ZZRULE ボタン名から書きはじめる。', why: 'ZZWHY', evidence: [pair[1]] }], recurrence: [] };
  else {
    const sectionId = input.match(/section_id=(s-[a-f0-9]+)/)[1], sectionSha = input.match(/section_sha=([a-f0-9]{64})/)[1];
    result = { findings: [{ finding_id: 'f1', section_id: sectionId, base_revision: sectionSha, anchor: { quote: 'ZZBODY', occurrence: 1 }, category: 'auto', rationale: '前置きを削ります。', proposal: 'ZZFIXED', decision_required: false, source_refs: [] }] };
  }
  process.stdout.write(JSON.stringify({ result: JSON.stringify(result) }));
});
`;

const WORDS = {
  ja: { open: '操作ログの保存場所を見る', copy: 'パスをコピー', copied: 'コピーしました', note: '外部には送信しません', judged: 'スタイルルール 1 件を使っています' },
  en: { open: 'Activity log', copy: 'Copy path', copied: 'Copied', note: 'Nothing is sent anywhere', judged: 'Using 1 style rule' },
};

let tmp: string, server: ChildProcess, origin: string, notes: string, logFile: string;

async function startDesktop() {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'bragi-activity-e2e-'));
  const home = path.join(tmp, 'home'), bin = path.join(tmp, 'bin'), data = path.join(home, 'userData');
  notes = path.join(home, 'notes');
  logFile = path.join(data, 'activation.jsonl');
  await mkdir(notes, { recursive: true });
  await mkdir(bin);
  await writeFile(path.join(bin, 'fake-claude.mjs'), FAKE);
  await writeFile(path.join(bin, 'claude'), `#!/bin/sh\nexec "${process.execPath}" "${path.join(bin, 'fake-claude.mjs')}" "$@"\n`);
  await chmod(path.join(bin, 'claude'), 0o755);
  await writeFile(path.join(notes, 'one.md'), '# ZZONE\n\n## ZZH\n\nZZBODY です。\n');
  const env: NodeJS.ProcessEnv = { PATH: `${bin}${path.delimiter}${process.env.PATH}`, HOME: home, TMPDIR: tmp, BRAGI_CONFIG: path.join(data, 'bragi.config.json') };
  server = spawn(process.execPath, [path.resolve('server.mjs'), '--desktop', '--port', '0'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  origin = await new Promise((resolve, reject) => {
    server.stdout!.on('data', d => { const m = /listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(String(d)); if (m) resolve(m[1]); });
    server.on('exit', code => reject(new Error(`server exited ${code}`)));
  });
  const response = await fetch(`${origin}/api/setup`, { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ folder: notes, agent: 'claude' }) });
  expect(response.status).toBe(200);
}

test.afterEach(async () => {
  server?.kill();
  if (tmp) await rm(tmp, { recursive: true, force: true });
});

for (const lang of ['ja', 'en'] as const) {
  test(`desktop (${lang}): the list shows where the log is, and it can be copied`, async ({ page, context }) => {
    await startDesktop();
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
    await page.goto(`${origin}/?lang=${lang}`);
    await page.getByRole('button', { name: WORDS[lang].open }).click();
    await expect(page.getByTestId('activity-path')).toHaveText(logFile);
    await expect(page.getByTestId('activity-log')).toContainText(WORDS[lang].note);
    await page.getByRole('button', { name: WORDS[lang].copy }).click();
    await expect(page.getByRole('button', { name: WORDS[lang].copied })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(logFile);
    if (lang === 'en') expect(await page.getByTestId('activity-log').innerText()).not.toMatch(/[぀-ヿ一-鿿]/);
    await page.setViewportSize({ width: 375, height: 800 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
    await page.screenshot({ path: path.join(process.env.WLE_EVIDENCE_DIR ?? 'test-results/evidence', `activity-log-${lang}-phone.png`), fullPage: true });
    // A later look that fails shows only the failure, not the earlier answer beside it.
    await page.route('**/api/activity/info', route => route.fulfill({ status: 500, body: '{}' }));
    await page.getByRole('button', { name: WORDS[lang].open }).click();
    await expect(page.getByTestId('activity-log').getByRole('alert')).toBeVisible();
    await expect(page.getByTestId('activity-path')).toHaveCount(0);
  });

  test(`desktop (${lang}): in the shell the button asks the app to show the file, and shows the path if that fails`, async ({ page }) => {
    await startDesktop();
    await page.addInitScript(() => {
      const w = window as any;
      w.revealed = 0; w.revealOk = true;
      w.bragiDesktop = { chooseFolder: async () => null, revealActivityLog: async () => { w.revealed++; return w.revealOk; } };
    });
    await page.goto(`${origin}/?lang=${lang}`);
    const button = page.getByRole('button', { name: WORDS[lang].open });
    await button.click();
    await expect.poll(() => page.evaluate(() => (window as any).revealed)).toBe(1);
    await expect(page.getByTestId('activity-path')).toHaveCount(0);
    await page.evaluate(() => { (window as any).revealOk = false; });
    await button.click();
    await expect(page.getByTestId('activity-path')).toHaveText(logFile);
  });

  test(`server mode (${lang}): the list has no activity log link`, async ({ page }) => {
    tmp = await mkdtemp(path.join(os.tmpdir(), 'bragi-activity-e2e-'));
    await cp(path.resolve('../../packages/core/test/fixtures/drafts'), path.join(tmp, 'drafts'), { recursive: true });
    const plain = await createEditorServer({ draftsRoot: path.join(tmp, 'drafts'), port: 0, github: null, taskNotesDir: null });
    try {
      const asked: string[] = [];
      page.on('request', r => { if (r.url().includes('/api/activity')) asked.push(r.url()); });
      await page.goto(`http://127.0.0.1:${(plain.address() as any).port}/?lang=${lang}`);
      await expect(page.getByRole('heading', { name: lang === 'ja' ? '下書き' : 'Drafts', exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: WORDS[lang].open })).toHaveCount(0);
      expect(asked).toEqual([]);
    } finally { await new Promise(r => plain.close(r)); }
  });
}

async function selectText(page: import('@playwright/test').Page, exact: string) {
  await page.locator('.ProseMirror').evaluate((root, text) => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node: Node | null;
    while ((node = walker.nextNode())) {
      const at = node.textContent!.indexOf(text);
      if (at < 0) continue;
      const range = document.createRange(); range.setStart(node, at); range.setEnd(node, at + text.length);
      const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range); (root as HTMLElement).focus(); return;
    }
    throw new Error(`Text not found: ${text}`);
  }, exact);
}

test('review, finish, adopt, then ⌘K on the next article: the screen says the judgment went with it, and the summary reads the log', async ({ page }) => {
  test.setTimeout(90_000);
  await startDesktop();
  await page.goto(origin);
  const ask = async () => {
    await selectText(page, 'ZZSECOND');
    await page.keyboard.press('ControlOrMeta+k');
    await page.getByRole('textbox', { name: '書き直しの指示' }).fill('短くして');
    await page.getByRole('button', { name: '送る' }).click();
    await expect(page.locator('.suggestion-item')).toBeVisible({ timeout: 15_000 });
  };
  await writeFile(path.join(notes, 'two.md'), '# ZZTWO\n\nZZSECOND の段落です。\n');
  await page.goto(origin);
  await page.getByText('ZZTWO').first().click();
  await ask();
  await expect(page.getByTestId('inline-judgments')).toHaveCount(0);
  const dropped = page.waitForResponse(r => r.request().method() === 'PUT' && (r.request().postData() ?? '').includes('"suggestions":[]') && r.ok());
  await page.getByRole('button', { name: '使わない' }).first().click();
  await dropped;

  await page.goto(origin);
  await page.getByText('ZZONE').first().click();
  await page.locator('.ProseMirror > h2').first().hover();
  await page.locator('.section-review-trigger').click();
  await expect(page.getByText('前置きを削ります。')).toBeVisible({ timeout: 15_000 });
  await page.getByRole('button', { name: '採用' }).first().click();
  await expect(page.getByRole('status').filter({ hasText: '保存済み' })).toBeVisible();
  await page.getByRole('button', { name: '編集を完了' }).click();
  await page.locator('dialog[open]').getByRole('button', { name: '編集を完了' }).click();
  const judgment = page.locator('article.judgment').first();
  await judgment.getByRole('button', { name: 'ルールに追加' }).click({ timeout: 15_000 });
  await expect(judgment.getByText(/ルールに追加しました/)).toBeVisible();

  for (const lang of ['ja', 'en'] as const) {
    await page.goto(`${origin}/?lang=${lang}`);
    await page.getByText('ZZTWO').first().click();
    await selectText(page, 'ZZSECOND');
    await page.keyboard.press('ControlOrMeta+k');
    await page.locator('.inline-request input').fill('shorter');
    const stored = page.waitForResponse(r => r.request().method() === 'PUT' && (r.request().postData() ?? '').includes('"judgments":1') && r.ok());
    await page.locator('.inline-request button[type="submit"]').click();
    await expect(page.getByTestId('inline-judgments')).toHaveText(WORDS[lang].judged, { timeout: 15_000 });
    // It stays with the suggestion across a reload.
    await stored;
    await page.reload();
    await expect(page.getByTestId('inline-judgments')).toHaveText(WORDS[lang].judged);
    const cleared = page.waitForResponse(r => r.request().method() === 'PUT' && (r.request().postData() ?? '').includes('"suggestions":[]') && r.ok());
    await page.locator('.suggestion-item button').nth(1).click();
    await cleared;
  }

  const text = await readFile(logFile, 'utf8');
  expect(text).not.toMatch(/ZZ|\/|[぀-ヿ一-鿿]/);
  const events = text.trim().split('\n').map(line => JSON.parse(line));
  expect(events.find(e => e.event === 'candidate_adopt').from).toBe('finish');
  const out = JSON.parse(execFileSync(process.execPath, [path.resolve('scripts/activation-median.mjs'), logFile, '--json'], { encoding: 'utf8' }));
  expect(out.activated).toBe(1);
  expect(out.medianSeconds).toBeGreaterThan(0);
});
