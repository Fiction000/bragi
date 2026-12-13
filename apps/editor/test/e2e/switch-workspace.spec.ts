// Settings → open another place, in the desktop app's setup. The server runs in this process with a temporary home and a
// stand-in `claude`; nothing here reads or writes the real Keychain, settings or Claude files.
//   - going back out of the flow leaves the settings file, both places and the screen as they were,
//   - opening the other place starts the page over on it: its list, its judgments, its article (with no undo into the old
//     one), and an unsaved copy kept in this browser for the old place's article at the same address never opens there,
//   - the agent and the appearance chosen before are still chosen.
// With BRAGI_EVIDENCE_DIR set it also saves the screens at 1440 and 390, light and dark.
import { test, expect, type Page } from '@playwright/test';
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
// @ts-expect-error a plain .mjs module without types
import { createEditorServer } from '../../server.mjs';
import { testSecrets } from '../fixtures/secret-store.mjs';
import ja from '../../src/locales/ja.ts';

const d = ja as Record<string, any>;
const SAME = '同じ名前.md';
const decision = (id: string, text: string) => `---\nid: ${id}\nscope: global\nkind: fact-policy\nstatus: active\ndecided_by: Sam\ndecided_at: 2026-12-05\nsource: written by hand\n---\n\n${text}\n`;
let tmp: string, a: string, b: string, configFile: string, server: any, origin: string;

async function start() {
  tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-switch-e2e-')));
  a = path.join(tmp, 'ノート');
  for (const [dir, file, body] of [['記事', SAME, 'A の本文です。'], ['記事', 'A だけ.md', '本文です。']]) {
    await mkdir(path.join(a, dir), { recursive: true });
    await writeFile(path.join(a, dir, file), `# ${file === SAME ? 'A の記事' : 'A だけ'}\n\n${body}\n`);
  }
  await mkdir(path.join(a, '.obsidian'), { recursive: true });
  await mkdir(path.join(a, '.bragi', 'ledger'), { recursive: true });
  await writeFile(path.join(a, '.bragi', 'ledger', 'D-2026-12-05-only-a.md'), decision('D-2026-12-05-only-a', 'A-DECISION: A だけの判断。'));
  b = path.join(tmp, '原稿');
  await mkdir(path.join(b, '記事'), { recursive: true });
  await writeFile(path.join(b, '記事', SAME), '# B の記事\n\nB の本文です。\n');
  await writeFile(path.join(b, 'B だけ.md'), '# B だけ\n\n本文です。\n');
  await mkdir(path.join(b, '.bragi', 'ledger'), { recursive: true });
  await writeFile(path.join(b, '.bragi', 'ledger', 'D-2026-12-05-only-b.md'), decision('D-2026-12-05-only-b', 'B-DECISION: B だけの判断。'));
  const bin = path.join(tmp, 'bin');
  await mkdir(bin);
  await writeFile(path.join(bin, 'claude'), '#!/bin/sh\n');
  await chmod(path.join(bin, 'claude'), 0o755);
  configFile = path.join(tmp, 'app', 'bragi.config.json');
  const scope = { kind: 'obsidian', folders: ['記事'] };
  await mkdir(path.dirname(configFile), { recursive: true });
  await writeFile(configFile, JSON.stringify({ layout: 'plain', vault: a, drafts: '.bragi/runs', ledger: '.bragi/ledger', proposals: '.bragi/proposals', agent: 'claude', claudeBin: path.join(bin, 'claude'), author: 'Sam', lang: 'ja', scope }, null, 2) + '\n');
  const env = { PATH: bin, BRAGI_AGENT: 'claude' };
  const setup = { configFile, home: tmp, env, secrets: testSecrets(), lookup: { home: tmp, systemDirs: [] } };
  server = await createEditorServer({
    port: 0, desktopToken: null, webhookUrl: undefined, github: null, taskNotesDir: null, distill: null,
    draftsRoot: path.join(a, '.bragi', 'runs'), ledgerDir: path.join(a, '.bragi', 'ledger'), proposalsDir: path.join(a, '.bragi', 'proposals'),
    plainRoot: a, scope, setup,
  });
  origin = `http://127.0.0.1:${server.address().port}`;
  // The server copies the place's files while it starts answering; the first list read is where that copy is done.
  await fetch(`${origin}/api/dashboard`);
}

test.afterEach(async () => { if (server) await new Promise(resolve => server.close(resolve)); server = null; if (tmp) await rm(tmp, { recursive: true, force: true }); });

const listing = async (dir: string) => (await readdir(dir, { recursive: true })).sort();
const article = async (title: string) => {
  const list = await (await fetch(`${origin}/api/dashboard`)).json();
  const found = list.drafts.find((x: any) => x.title === title);
  expect(found, `${title} in ${list.drafts.map((x: any) => x.title)}`).toBeTruthy();
  const key = found.editorRuns[0].key;
  const response = await fetch(`${origin}/r/${key}/api/targets`);
  const [target] = await response.json();
  return { key, id: target.id as string, workspace: response.headers.get('x-editor-workspace')! };
};

// Settings → open another place → the folder card → a path → the range step of that folder.
async function lookAtB(page: Page) {
  await page.getByRole('button', { name: d['settings.where.open'] }).click();
  await expect(page.getByRole('heading', { level: 1, name: d['setup.relocate.title'] })).toBeVisible();
  await expect(page.getByText(d['setup.relocate.sub'])).toBeVisible();
  // Opening another place does not ask for the agent again.
  await expect(page.getByRole('navigation', { name: d['setup.steps'] })).toHaveCount(0);
  await expect(page.locator('.setup-stepof')).toHaveCount(0);
  await page.getByRole('radio', { name: d['setup.kind.folder.name'] }).check();
  await page.getByLabel(d['setup.folderPath']).fill(b);
  await page.locator('.setup-reveal-go').click();
  await expect(page.getByRole('heading', { name: d['setup.folder.title'] })).toBeVisible();
  await expect(page.locator('.setup-vault-name')).toHaveText('原稿');
}

test('going back out of "open another place" changes nothing: the settings file, both places and Settings are as they were', async ({ page }) => {
  await start();
  const config = await readFile(configFile);
  const [beforeA, beforeB] = [await listing(a), await listing(b)];
  await page.goto(`${origin}/#/settings`);
  await expect(page.getByTestId('settings-workspace')).toHaveText(d['settings.where.obsidian'].replace('{name}', 'ノート'));
  await lookAtB(page);
  await page.getByRole('button', { name: new RegExp(d['setup.back']) }).click();
  await expect(page.getByRole('heading', { level: 1, name: d['setup.relocate.title'] })).toBeVisible();
  await page.getByRole('button', { name: new RegExp(d['setup.back']) }).click();
  await expect(page.getByRole('heading', { level: 1, name: d['settings.title'] })).toBeVisible();
  await expect(page.getByTestId('settings-workspace')).toHaveText(d['settings.where.obsidian'].replace('{name}', 'ノート'));
  await expect(page.getByTestId('settings-count')).toHaveText('1 つのフォルダから 2 本');
  expect(await readFile(configFile)).toEqual(config);
  expect(await listing(a)).toEqual(beforeA);
  expect(await listing(b)).toEqual(beforeB);
  // A folder that cannot be opened is refused on the range step, and nothing changes either.
  await page.getByRole('button', { name: d['settings.where.open'] }).click();
  await page.getByRole('radio', { name: d['setup.kind.folder.name'] }).check();
  await page.getByLabel(d['setup.folderPath']).fill(path.join(tmp, 'ない'));
  await page.locator('.setup-reveal-go').click();
  await expect(page.getByRole('alert')).toHaveText(d['setup.err.missing']);
  expect(await readFile(configFile)).toEqual(config);
});

test('opening another place starts over on it: its list, judgments and article, with the agent and appearance kept and nothing of the old place', async ({ page }) => {
  await start();
  const sameA = await article('A の記事');
  const opened = await (await fetch(`${origin}/r/${sameA.key}/api/drafts/${encodeURIComponent(sameA.id)}`)).json();
  // An unsaved copy of A's article from before copies were filed by place, and the appearance chosen in Settings.
  const unsaved = { state: { ...opened.state, markdown: `${opened.state.markdown}\nA の保存していない直し\n` }, suggestions: opened.suggestions, baseRevision: opened.revision, savedAt: new Date().toISOString() };
  await page.addInitScript(([key, value]) => { if (!sessionStorage.getItem('seeded')) { sessionStorage.setItem('seeded', '1'); localStorage.setItem(key, value); localStorage.setItem('bragi.theme', 'dark'); } }, [`wle:${sameA.key}:${sameA.id}`, JSON.stringify(unsaved)]);
  await page.goto(`${origin}/#/settings`);
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.evaluate(() => { (window as any).beforeSwitch = true; });
  await lookAtB(page);
  await page.getByRole('button', { name: d['setup.relocate.open'] }).click();

  // The page started over at the list of the new place.
  await expect(page).toHaveURL(`${origin}/`);
  await expect(page.getByText('B の記事').first()).toBeVisible();
  await expect(page.getByText('B だけ').first()).toBeVisible();
  await expect(page.getByText('A だけ')).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).beforeSwitch)).toBeUndefined();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  const saved = JSON.parse(await readFile(configFile, 'utf8'));
  expect(saved).toMatchObject({ vault: b, agent: 'claude', author: 'Sam', lang: 'ja', scope: { kind: 'folder' } });
  // The unsaved copy is now filed under the place it was made in.
  expect(await page.evaluate(([key, tag]) => [localStorage.getItem(`wle:${key}`), Boolean(localStorage.getItem(`wle@${tag}:${key}`))], [`${sameA.key}:${sameA.id}`, sameA.workspace])).toEqual([null, true]);

  // Judgments: only the new place's.
  await page.getByTestId('side-library-toggle').click();
  await page.locator('nav.side a[data-view="ledger"]').click();
  await expect(page.getByText('B-DECISION').first()).toBeVisible();
  await expect(page.getByText('A-DECISION')).toHaveCount(0);

  // The article at the same address is the new place's, with nothing of A's copy, and undo has nothing of A to go back to.
  const sameB = await article('B の記事');
  expect(sameB.key).toBe(sameA.key);
  expect(sameB.workspace).not.toBe(sameA.workspace);
  await page.goto(`${origin}/r/${sameB.key}/`);
  const editor = page.locator('.ProseMirror');
  await expect(editor).toContainText('B の本文です。');
  await expect(editor).not.toContainText('A の');
  await editor.click();
  await page.keyboard.press('ControlOrMeta+z');
  await page.keyboard.press('ControlOrMeta+z');
  await expect(editor).toContainText('B の本文です。');
  await expect(editor).not.toContainText('A の');
  // It can be edited and saved in the new place.
  await editor.locator('p').first().click();
  await page.keyboard.press('End');
  await page.keyboard.type('追記');
  await expect.poll(async () => (await (await fetch(`${origin}/r/${sameB.key}/api/drafts/${encodeURIComponent(sameB.id)}`)).json()).state.markdown, { timeout: 10000 }).toContain('B の本文です。追記');
  expect(await readFile(path.join(a, '記事', SAME), 'utf8')).toBe('# A の記事\n\nA の本文です。\n');

  // Settings: the new place, the agent as before.
  await page.goto(`${origin}/#/settings`);
  await expect(page.getByTestId('settings-workspace')).toHaveText('原稿');
  await expect(page.getByRole('radiogroup', { name: d['settings.agent.title'] }).getByRole('radio', { name: /Claude Code/ })).toBeChecked();
});

const evidence = process.env.BRAGI_EVIDENCE_DIR;
test('the screens of opening another place at 1440 and 390, light and dark', async ({ page }) => {
  test.skip(!evidence, 'BRAGI_EVIDENCE_DIR is not set');
  await start();
  for (const theme of ['light', 'dark'] as const) for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await page.goto(`${origin}/`);
    await page.evaluate(mode => localStorage.setItem('bragi.theme', mode), theme);
    await page.goto('about:blank');
    await page.goto(`${origin}/#/settings`);
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await expect(page.getByRole('button', { name: d['settings.where.open'] })).toBeVisible();
    const shot = async (name: string) => {
      // The steps slide and fade in, and the panel's vignette loops: wait until the step's own motion has settled.
      await page.waitForFunction(() => document.getAnimations().every(x => x.playState !== 'running' || (x.effect?.getComputedTiming().iterations ?? 1) === Infinity));
      await page.waitForTimeout(150);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      expect(overflow, `${name} ${theme} ${width}`).toBeLessThanOrEqual(0);
      await page.screenshot({ path: path.join(evidence!, `${name}-${theme}-${width}.png`), fullPage: true });
    };
    await shot('1-settings');
    await page.getByRole('button', { name: d['settings.where.open'] }).click();
    await page.getByRole('radio', { name: d['setup.kind.folder.name'] }).check();
    await page.getByLabel(d['setup.folderPath']).fill(b);
    await shot('2-where');
    await page.locator('.setup-reveal-go').click();
    await expect(page.getByRole('heading', { name: d['setup.folder.title'] })).toBeVisible();
    await shot('3-range');
  }
});
