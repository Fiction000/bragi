// First launch by integration, from an empty HOME, in Japanese and in English: an Obsidian vault narrowed to its articles,
// a git clone whose finished article is committed (and never pushed), and the sample through to the agent's first reply.
// The server is started the way the desktop app starts it (--desktop, BRAGI_CONFIG); the agent is a stand-in `claude` on PATH.
import { test, expect, type Page } from '@playwright/test';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import ja from '../../src/locales/ja.ts';
import en from '../../src/locales/en.ts';
// @ts-expect-error a plain .mjs fixture shared with the unit tests
import { makeVault } from '../fixtures/vault.mjs';
// @ts-expect-error a plain .mjs fixture shared with the unit tests
import { stopServer } from '../fixtures/stop-server.mjs';

// /api/setup as it reads on a machine without any CLI: every CLI card not found, and no path.
const notFound = (facts: { agents: { kind: string }[] }) => ({ ...facts, agents: facts.agents.map(a => (a.kind === 'cli' ? { ...a, detected: false, bin: undefined } : a)) });

const FAKE = `import { appendFileSync } from 'node:fs';
// The connection check Bragi makes before it saves the choice: installed, and signed in.
if (process.argv.includes('--version')) { console.log('2.1.0 (Claude Code)'); process.exit(0); }
if (process.argv[2] === 'auth') { console.log(JSON.stringify({ loggedIn: true })); process.exit(0); }
// Bragi starts the CLI with an allow-listed environment only, so the fake finds its files beside itself.
const here = (name) => new URL('../' + name, import.meta.url).pathname.replace(/^\\/([A-Za-z]:)/, '$1');
let input = '';
process.stdin.on('data', d => { input += d; });
process.stdin.on('end', () => {
  appendFileSync(here('prompts.jsonl'), JSON.stringify(input) + '\\n');
  let result;
  const pair = input.match(/\\[(E\\d+)\\]/);
  if (pair) result = { candidates: [], recurrence: [] };
  else {
    const sectionId = input.match(/section_id=(s-[a-f0-9]+)/)[1];
    const sectionSha = input.match(/section_sha=([a-f0-9]{64})/)[1];
    const body = input.split(/section_sha=[a-f0-9]{64}\\n\\n/)[1];
    const quote = body.split('\\n').find(l => l.trim() && !l.startsWith('#')).match(/^[^。.]+[。.]/)[0];
    result = { findings: [{ finding_id: 'f1', section_id: sectionId, base_revision: sectionSha, anchor: { quote, occurrence: 1 }, category: 'auto', rationale: 'FAKE-RATIONALE', proposal: quote.replace(/[。.]$/, '') + ' (改)。', decision_required: false, source_refs: [] }] };
  }
  process.stdout.write(JSON.stringify({ result: JSON.stringify(result) }));
});
`;

let tmp: string, home: string, server: ChildProcess, origin: string, log: string;
const gitEnv = () => ({ ...process.env, HOME: home, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' });
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env: gitEnv(), encoding: 'utf8' }).trim();

for (const lang of ['ja', 'en'] as const) {
  const d: Record<string, any> = lang === 'ja' ? ja : en;
  const say = (key: string, n?: number) => {
    const entry = d[key];
    const text = typeof entry === 'string' ? entry : n === 1 ? entry.one : entry.other;
    return text.replace('{n}', String(n));
  };

  test.describe(`first launch (${lang})`, () => {
    test.use({ locale: lang === 'en' ? 'en-US' : 'ja-JP' });

    test.beforeEach(async () => {
      tmp = await mkdtemp(path.join(os.tmpdir(), 'bragi-onboarding-'));
      home = path.join(tmp, 'home');
      const bin = path.join(tmp, 'bin');
      log = path.join(tmp, 'prompts.jsonl');
      await mkdir(home, { recursive: true });
      await mkdir(bin);
      await writeFile(path.join(bin, 'fake-claude.mjs'), FAKE);
      await writeFile(path.join(bin, 'claude'), `#!/bin/sh\nexec "${process.execPath}" "${path.join(bin, 'fake-claude.mjs')}" "$@"\n`);
      await chmod(path.join(bin, 'claude'), 0o755);
      const env: NodeJS.ProcessEnv = { PATH: `${bin}${path.delimiter}${process.env.PATH}`, HOME: home, TMPDIR: tmp, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', BRAGI_CONFIG: path.join(home, 'Library', 'Bragi', 'bragi.config.json') };
      server = spawn(process.execPath, [path.resolve('server.mjs'), '--desktop', '--port', '0'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      let errors = '';
      server.stderr!.on('data', c => { errors += c; });
      origin = await new Promise((resolve, reject) => {
        server.stdout!.on('data', c => { const m = /listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(String(c)); if (m) resolve(m[1]); });
        server.on('exit', code => reject(new Error(`server exited ${code}: ${errors}`)));
      });
    });
    test.afterEach(async () => { await stopServer(server); await rm(tmp, { recursive: true, force: true }); });

    const pickKind = (page: Page, kind: 'obsidian' | 'folder') => page.getByRole('radio', { name: d[`setup.kind.${kind}.name`] });
    async function whereAndNext(page: Page, kind: 'obsidian' | 'folder', folder: string) {
      await page.goto(`${origin}/?lang=${lang}`);
      await expect(page.getByRole('heading', { name: d['setup.where.title'] })).toBeVisible();
      await pickKind(page, kind).check();
      await page.getByRole('textbox', { name: d['setup.folderPath'] }).fill(folder);
      await page.getByRole('button', { name: d['setup.next'] }).click();
    }
    const rowChecked = (page: Page, label: string) => page.getByRole('row').filter({ hasText: label }).first().getByRole('checkbox');
    // A vault opens on the range step with nothing ticked; these two hold the fixture's five articles.
    async function tickArticles(page: Page) {
      for (const on of ['Drafts', 'Notes/Books']) await rowChecked(page, on).check();
    }
    async function toAgentAndStart(page: Page) {
      await expect(page.getByRole('heading', { name: d['setup.agent.title'] })).toBeVisible();
      await expect(page.getByRole('radio', { name: 'Claude Code' })).toBeChecked();
      await page.getByRole('button', { name: d['setup.start'] }).click();
    }
    async function reviewFirstSection(page: Page) {
      const heading = page.locator('.ProseMirror > h2').first();
      await expect(heading).toBeVisible();
      await heading.hover();
      await page.locator('.section-review-trigger').click();
      await expect(page.getByText('FAKE-RATIONALE')).toBeVisible({ timeout: 15_000 });
    }

    test('an Obsidian vault starts with nothing ticked, and ticking the two article folders lists only the five articles', async ({ page }) => {
      const vault = path.join(home, 'vault');
      await makeVault(vault);
      await whereAndNext(page, 'obsidian', vault);
      await expect(page.getByRole('heading', { name: d['setup.obsidian.title'] })).toBeVisible();
      const labels = ['Drafts', 'Notes/Books', 'Daily', 'Templates', d['setup.root.obsidian']];
      const all = page.getByRole('button', { name: d['setup.pick.all'] });
      const none = page.getByRole('button', { name: d['setup.pick.none'] });
      const go = page.getByRole('button', { name: d['setup.go.scope'] });
      for (const label of labels) await expect(rowChecked(page, label)).not.toBeChecked();
      await expect(page.getByText(say('setup.pick.selected', 0), { exact: true })).toBeVisible();
      await expect(page.getByText(d['setup.pick.hint'], { exact: true })).toBeVisible();
      await expect(none).toBeDisabled();
      await expect(go).toBeDisabled();

      await all.click();
      for (const label of labels) await expect(rowChecked(page, label)).toBeChecked();
      await expect(page.getByText(say('setup.pick.selected', 5), { exact: true })).toBeVisible();
      await expect(page.getByText(say('setup.count', 13), { exact: true })).toBeVisible();
      await expect(all).toBeDisabled();
      await expect(go).toBeEnabled();

      await none.click();
      for (const label of labels) await expect(rowChecked(page, label)).not.toBeChecked();
      await expect(none).toBeDisabled();
      await expect(go).toBeDisabled();

      await tickArticles(page);
      for (const off of ['Daily', 'Templates', d['setup.root.obsidian']]) await expect(rowChecked(page, off)).not.toBeChecked();
      await expect(page.getByRole('row').filter({ hasText: 'Daily' }).locator('.setup-pill')).toHaveText(d['setup.tag.daily']);
      await expect(page.getByRole('row').filter({ hasText: 'Templates' }).locator('.setup-pill')).toHaveText(d['setup.tag.template']);
      await expect(page.getByText(say('setup.count', 5), { exact: true })).toBeVisible();
      await page.getByRole('button', { name: d['setup.go.scope'] }).click();
      await toAgentAndStart(page);

      await expect(page.locator('.q-row')).toHaveCount(5);
      await expect(page.locator('.dash-scope')).toContainText('vault');
      const saved = JSON.parse(await readFile(path.join(home, 'Library', 'Bragi', 'bragi.config.json'), 'utf8'));
      expect(saved.scope).toEqual({ kind: 'obsidian', folders: ['Drafts', 'Notes/Books'] });
      // Nothing the vault did not already hold was added to it, apart from Bragi's own folder.
      expect((await readdir(vault)).filter(n => n.endsWith('.md'))).toHaveLength(1);

      // The range can be changed from the list, and only the range step is shown.
      await page.getByRole('button', { name: d['dash.scope.change'] }).click();
      await expect(page.getByRole('heading', { name: d['setup.obsidian.title'] })).toBeVisible();
      await rowChecked(page, 'Notes/Books').uncheck();
      await expect(page.getByText(say('setup.count', 2), { exact: true })).toBeVisible();
      await page.getByRole('button', { name: d['setup.rescope.save'] }).click();
      await expect(page.locator('.q-row')).toHaveCount(2);
    });

    test('step 1 consolidates local sources to Folder / Local Git repo and Obsidian Vault without a standalone GitHub card', async ({ page }) => {
      await page.goto(`${origin}/?lang=${lang}`);
      const cards = page.locator('.setup-card-kind');
      await expect(cards).toHaveCount(2);
      await expect(pickKind(page, 'folder')).toBeVisible();
      await expect(pickKind(page, 'obsidian')).toBeVisible();
      await expect(page.getByRole('radio', { name: 'GitHub', exact: true })).toHaveCount(0);
    });

    test('a local git clone opens through Folder / Local Git repo, and legacy github scope still commits once and pushes nothing', async ({ page }) => {
      test.setTimeout(90_000);
      const remote = path.join(tmp, 'remote.git');
      const repo = path.join(home, 'blog');
      git(tmp, 'init', '--bare', '-b', 'main', remote);
      await mkdir(path.join(repo, 'content', 'posts'), { recursive: true });
      await mkdir(path.join(repo, 'content', 'pages'), { recursive: true });
      await writeFile(path.join(repo, 'content', 'posts', 'timetable.md'), '# 時刻表メモ\n\n前書き。\n\n## 始発\n\n駅の掲示板を見ると、始発は五時十二分に出ます。\n');
      await writeFile(path.join(repo, 'content', 'posts', 'last-train.md'), '# 終電の話\n\n本文です。\n');
      await writeFile(path.join(repo, 'content', 'pages', 'about.md'), '# このサイトについて\n\n本文です。\n');
      git(home, 'init', '-b', 'main', repo);
      git(repo, 'config', 'user.name', 'Test Writer');
      git(repo, 'config', 'user.email', 'writer@example.com');
      git(repo, 'add', '.');
      git(repo, 'commit', '-m', 'first');
      git(repo, 'remote', 'add', 'origin', remote);
      git(repo, 'push', 'origin', 'main');
      const remoteBefore = git(remote, 'rev-parse', 'main');
      const countBefore = Number(git(repo, 'rev-list', '--count', 'HEAD'));

      // Step 1 opens a local git repository cleanly via Folder / Local Git repo.
      await whereAndNext(page, 'folder', repo);
      await expect(page.getByRole('heading', { name: d['setup.folder.title'] })).toBeVisible();
      await expect(page.locator('.setup-vault-name')).toHaveText('blog');

      // Backwards compatibility: existing/API-configured legacy `github` scope still works end-to-end.
      const res = await page.request.post(`${origin}/api/setup`, {
        headers: { origin },
        data: { folder: repo, scope: { kind: 'github', folders: ['content/posts'] }, agent: 'claude', lang },
      });
      expect(res.status()).toBe(200);
      await page.goto(`${origin}/?lang=${lang}`);

      await expect(page.locator('.q-row')).toHaveCount(2);
      await page.getByText('時刻表メモ').first().click();
      await reviewFirstSection(page);
      await page.getByRole('button', { name: d['action.accept'] }).first().click();
      await expect(page.getByRole('status').filter({ hasText: d['save.saved'] })).toBeVisible();
      await page.getByRole('button', { name: d['finish.button'] }).first().click();
      await page.getByRole('dialog').getByRole('button', { name: d['finish.ask.confirm'] }).click();

      await expect(page.getByRole('status').filter({ hasText: d['finish.git.done'].split('{sha}')[0] })).toBeVisible({ timeout: 15_000 });
      expect(Number(git(repo, 'rev-list', '--count', 'HEAD'))).toBe(countBefore + 1);
      expect(git(repo, '-c', 'core.quotepath=off', 'show', '--name-only', '--format=', 'HEAD')).toBe('content/posts/timetable.md');
      expect(git(repo, 'status', '--porcelain')).toBe('');
      expect(git(remote, 'rev-parse', 'main'), 'the remote was never pushed to').toBe(remoteBefore);
    });

    test('a folder that is not a git clone is still refused by the legacy github API contract', async ({ page }) => {
      const plain = path.join(home, 'plain');
      await mkdir(plain);
      await writeFile(path.join(plain, 'a.md'), '# 読書メモ\n');
      const res = await page.request.post(`${origin}/api/setup`, {
        headers: { origin },
        data: { folder: plain, scope: { kind: 'github', folders: [''] }, agent: 'claude', lang },
      });
      expect(res.status()).toBe(400);
      expect((await res.json()).code).toBe('notRepo');
    });

    // Holds the range previews that follow (the first `first` of them) until release(); `arrived` settles once one is waiting.
    async function holdPreviews(page: Page, first = Infinity) {
      let seen = 0, open!: () => void, arrive!: () => void;
      const gate = new Promise<void>(resolve => { open = resolve; });
      const arrived = new Promise<void>(resolve => { arrive = resolve; });
      await page.route('**/api/setup/preview', async route => {
        if (seen++ < first) { arrive(); await gate; }
        await route.continue().catch(() => {});
      });
      return { arrived, release: open };
    }
    const summary = (name: string, n: number) => say('setup.summary', n).replace('{name}', name);
    async function manyFolder(): Promise<string> {
      const dir = path.join(home, 'many');
      await mkdir(path.join(dir, 'a'), { recursive: true });
      await mkdir(path.join(dir, 'b'));
      await Promise.all(Array.from({ length: 505 }, (_, i) => writeFile(path.join(dir, i < 300 ? 'a' : 'b', `n${i}.md`), `# n${i}\n`)));
      return dir;
    }

    test('while a range is being counted the old count is gone and the button waits for the new one', async ({ page }) => {
      const vault = path.join(home, 'vault');
      await makeVault(vault);
      await whereAndNext(page, 'obsidian', vault);
      await tickArticles(page);
      await expect(page.getByText(say('setup.count', 5), { exact: true })).toBeVisible();
      const go = page.getByRole('button', { name: d['setup.go.scope'] });
      await expect(go).toBeEnabled();

      const held = await holdPreviews(page);
      await rowChecked(page, 'Notes/Books').uncheck();
      await held.arrived;
      await expect(go).toBeDisabled();
      await expect(page.getByText(say('setup.count', 5), { exact: true })).toHaveCount(0);
      held.release();
      await expect(page.getByText(say('setup.count', 2), { exact: true })).toBeVisible();
      await expect(go).toBeEnabled();
      await go.click();
      await expect(page.getByText(summary('vault', 2), { exact: true })).toBeVisible();
    });

    test('a condition the server refuses leaves no count and no way forward, and fixing it brings both back', async ({ page }) => {
      const vault = path.join(home, 'vault');
      await makeVault(vault);
      await whereAndNext(page, 'obsidian', vault);
      await tickArticles(page);
      await expect(page.getByText(say('setup.count', 5), { exact: true })).toBeVisible();
      const go = page.getByRole('button', { name: d['setup.go.scope'] });
      await page.getByRole('button', { name: d['setup.fm.toggle'] }).click();
      await page.getByRole('textbox', { name: d['setup.fm.key'] }).fill('bad key');
      await page.getByRole('textbox', { name: d['setup.fm.value'] }).fill('x');
      await expect(page.getByRole('alert')).toHaveText(d['setup.err.scope']);
      await expect(go).toBeDisabled();
      await expect(page.getByText(say('setup.count', 5), { exact: true })).toHaveCount(0);

      await page.getByRole('textbox', { name: d['setup.fm.key'] }).fill('status');
      await expect(page.getByText(d['setup.count.none'], { exact: true })).toBeVisible();
      await expect(page.getByRole('alert')).toHaveCount(0);
      await expect(go).toBeDisabled();

      await page.getByRole('textbox', { name: d['setup.fm.key'] }).fill('');
      await expect(page.getByText(say('setup.count', 5), { exact: true })).toBeVisible();
      await expect(go).toBeEnabled();
    });

    test('a count that arrives after the range has moved on does not replace the newer one', async ({ page }) => {
      const vault = path.join(home, 'vault');
      await makeVault(vault);
      await whereAndNext(page, 'obsidian', vault);
      await tickArticles(page);
      await expect(page.getByText(say('setup.count', 5), { exact: true })).toBeVisible();
      const held = await holdPreviews(page, 1);
      await rowChecked(page, 'Notes/Books').uncheck();   // Drafts only: 2, held
      await held.arrived;
      await rowChecked(page, 'Daily').check();           // Daily and Drafts: 7, answered at once
      await expect(page.getByText(say('setup.count', 7), { exact: true })).toBeVisible();
      held.release();
      await page.waitForTimeout(300);
      await expect(page.getByText(say('setup.count', 7), { exact: true })).toBeVisible();
      await expect(page.getByText(say('setup.count', 2), { exact: true })).toHaveCount(0);
      await expect(page.getByRole('button', { name: d['setup.go.scope'] })).toBeEnabled();
    });

    test('a folder over 500: choosing one waits for its count, and the next screen carries that count', async ({ page }) => {
      const many = await manyFolder();
      await whereAndNext(page, 'folder', many);
      await expect(page.getByRole('heading', { name: d['setup.over.title'] })).toBeVisible();
      const go = page.getByRole('button', { name: d['setup.go.folder'] });
      await expect(go).toBeDisabled();
      const held = await holdPreviews(page);
      await page.getByRole('radio', { name: 'b', exact: true }).check();
      await held.arrived;
      await expect(go).toBeDisabled();
      held.release();
      await expect(page.getByText(say('setup.count', 205), { exact: true })).toBeVisible();
      await expect(go).toBeEnabled();
      await go.click();
      await expect(page.getByText(summary('many', 205), { exact: true })).toBeVisible();
    });

    test('changing the range of a folder over 500 starts on the folder already chosen', async ({ page }) => {
      const many = await manyFolder();
      await whereAndNext(page, 'folder', many);
      await page.getByRole('radio', { name: 'b', exact: true }).check();
      await expect(page.getByText(say('setup.count', 205), { exact: true })).toBeVisible();
      await page.getByRole('button', { name: d['setup.go.folder'] }).click();
      await toAgentAndStart(page);
      await page.getByRole('button', { name: d['dash.scope.change'] }).click();
      await expect(page.getByRole('heading', { name: d['setup.over.title'] })).toBeVisible();
      await expect(page.getByRole('radio', { name: 'b', exact: true })).toBeChecked();
      await expect(page.getByRole('radio', { name: 'a', exact: true })).not.toBeChecked();
      await expect(page.getByText(say('setup.count', 205), { exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: d['setup.rescope.save'] })).toBeEnabled();
    });

    test('a folder over 500 narrowed to a subfolder names that subfolder on the list', async ({ page }) => {
      const dir = path.join(home, 'many-nested');
      await mkdir(path.join(dir, 'a'), { recursive: true });
      await mkdir(path.join(dir, 'b', 'nested'), { recursive: true });
      await Promise.all([
        ...Array.from({ length: 500 }, (_, i) => writeFile(path.join(dir, 'a', `a${i}.md`), `# a${i}\n`)),
        ...Array.from({ length: 2 }, (_, i) => writeFile(path.join(dir, 'b', `b${i}.md`), `# b${i}\n`)),
        writeFile(path.join(dir, 'b', 'nested', 'c0.md'), '# c0\n'),
      ]);
      await whereAndNext(page, 'folder', dir);
      await page.getByRole('radio', { name: 'b', exact: true }).check();
      await expect(page.getByText(say('setup.count', 3), { exact: true })).toBeVisible();
      await page.getByRole('button', { name: d['setup.go.folder'] }).click();
      await toAgentAndStart(page);
      const expected = d['dash.scope.line'].replace('{root}', 'many-nested').replace('{folders}', 'b').replace('{n}', '3');
      await expect(page.locator('.dash-scope')).toContainText(expected);
    });

    test('a vault folder selection can retry preview after a failure and continue', async ({ page }) => {
      const vault = path.join(home, 'solo-vault');
      await mkdir(path.join(vault, '.obsidian'), { recursive: true });
      await mkdir(path.join(vault, 'posts'), { recursive: true });
      await writeFile(path.join(vault, 'posts', 'one.md'), '# First\n\nBody.\n');
      await writeFile(path.join(vault, 'posts', 'two.md'), '# Second\n\nBody.\n');

      let attempts = 0;
      await page.route('**/api/setup/preview', async route => {
        if (attempts++ === 0) return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'preview down' }) });
        return route.continue();
      });

      await whereAndNext(page, 'obsidian', vault);
      await expect(page.getByRole('heading', { name: d['setup.obsidian.title'] })).toBeVisible();
      await page.getByRole('checkbox', { name: 'posts', exact: true }).check();
      await expect(page.getByRole('alert')).toHaveText('preview down');
      const go = page.getByRole('button', { name: d['setup.go.scope'] });
      await expect(go).toBeDisabled();
      const retry = page.getByRole('button', { name: d['action.retry'] });
      await expect(retry).toBeVisible();
      await retry.click();
      await expect(page.getByRole('alert')).toHaveCount(0);
      await expect(page.getByText(say('setup.count', 2), { exact: true })).toBeVisible();
      expect(attempts).toBe(2);
      await expect(go).toBeEnabled();
      await go.click();
      await toAgentAndStart(page);
      await expect(page.locator('.q-row')).toHaveCount(2);
    });

    test('a folder with .md files deeper than three levels warns on the scope screen and on the list', async ({ page }) => {
      const deep = path.join(home, 'deep-notes');
      await mkdir(path.join(deep, 'a', 'b', 'c'), { recursive: true });
      await writeFile(path.join(deep, 'top.md'), '# Top\n\nBody.\n');
      await writeFile(path.join(deep, 'a', 'b', 'c', 'hidden.md'), '# Hidden\n\nBody.\n');
      await whereAndNext(page, 'folder', deep);
      await expect(page.getByRole('heading', { name: d['setup.folder.title'] })).toBeVisible();
      await expect(page.getByText(d['dash.scope.limitDeep'])).toBeVisible();
      await page.getByRole('button', { name: d['setup.go.folder'] }).click();
      await toAgentAndStart(page);
      await expect(page.locator('.q-row')).toHaveCount(1);
      await expect(page.locator('.dash-warnings')).toContainText(d['dash.scope.limitDeep']);
    });

    // The desktop app has a folder picker, so the range step can ask the server again ("change", "open as Obsidian").
    // This stands in for it with a picker that answers at once; the folder inspection that follows is what the tests hold.
    async function withPicker(page: Page, folder: string) {
      await page.addInitScript(f => { (window as unknown as { bragiDesktop: unknown }).bragiDesktop = { chooseFolder: async () => f }; }, folder);
    }
    // Lets the first `after` folder inspections through and holds the rest; `count()` is every inspection the page has asked for.
    async function holdInspect(page: Page, after: number) {
      let seen = 0, open!: () => void, arrive!: () => void;
      const gate = new Promise<void>(resolve => { open = resolve; });
      const arrived = new Promise<void>(resolve => { arrive = resolve; });
      await page.route(/\/api\/setup\/inspect/, async route => {
        if (seen++ >= after) { arrive(); await gate; }
        await route.continue().catch(() => {});
      });
      return { arrived, release: open, count: () => seen };
    }
    // A switched-off control, pressed anyway: React drops a click on one, so its handler is called the way a press that came in before
    // the page had been redrawn would reach it.
    const pressDisabled = (button: ReturnType<Page['getByRole']>) => button.evaluate(el => {
      const key = Object.keys(el).find(k => k.startsWith('__reactProps$'))!;
      (el as unknown as Record<string, { onClick: (e: { preventDefault(): void }) => void }>)[key].onClick({ preventDefault() {} });
    });
    async function rangeStepOfVault(page: Page) {
      const vault = path.join(home, 'vault');
      await makeVault(vault);
      await withPicker(page, vault);
      const held = await holdInspect(page, 1);
      await page.goto(`${origin}/?lang=${lang}`);
      await pickKind(page, 'folder').check();
      await page.getByRole('button', { name: d['setup.next'] }).click();
      await expect(page.getByRole('heading', { name: d['setup.folder.title'] })).toBeVisible();
      return {
        held,
        change: page.getByRole('button', { name: d['setup.change'], exact: true }),
        asObsidian: page.getByRole('button', { name: d['setup.folder.asObsidian'] }),
        back: page.getByRole('button', { name: d['setup.back'] }),
        go: page.getByRole('button', { name: d['setup.go.folder'] }),
      };
    }

    test('while the range step waits for a folder to be read, nothing on it can start another read', async ({ page }) => {
      const s = await rangeStepOfVault(page);
      for (const idle of [s.change, s.asObsidian, s.back, s.go]) await expect(idle).toBeEnabled();
      await s.change.click();
      await s.held.arrived;
      for (const waiting of [s.change, s.asObsidian, s.back, s.go]) await expect(waiting).toBeDisabled();
      s.held.release();
      for (const idle of [s.change, s.asObsidian, s.back, s.go]) await expect(idle).toBeEnabled();
    });

    test('a press that comes in while a folder is being read starts nothing, and the answer is read as what was asked', async ({ page }) => {
      const s = await rangeStepOfVault(page);
      await s.change.click();
      await s.held.arrived;
      expect(s.held.count()).toBe(2);
      await pressDisabled(s.change);
      await pressDisabled(s.asObsidian);
      await pressDisabled(s.back);
      await page.waitForTimeout(300);
      expect(s.held.count(), 'no second read was asked for').toBe(2);
      s.held.release();
      // Still the folder range it was asked as (not the Obsidian one the press tried to switch to), and the page works on from there.
      await expect(s.asObsidian).toBeEnabled();
      await expect(page.getByRole('heading', { name: d['setup.folder.title'] })).toBeVisible();
      await expect(page.getByRole('heading', { name: d['setup.obsidian.title'] })).toHaveCount(0);
      await s.asObsidian.click();
      await expect(page.getByRole('heading', { name: d['setup.obsidian.title'] })).toBeVisible();
      await expect(rowChecked(page, 'Drafts')).not.toBeChecked();
    });

    test('changing the range of a folder whose .md files are gone cannot be saved', async ({ page }) => {
      const dir = path.join(home, 'memo');
      await mkdir(dir);
      await writeFile(path.join(dir, 'memo.md'), '# 読書メモ\n\n本文です。\n');
      await whereAndNext(page, 'folder', dir);
      await page.getByRole('button', { name: d['setup.go.folder'] }).click();
      await toAgentAndStart(page);
      await expect(page.locator('.q-row')).toHaveCount(1);
      const save = page.getByRole('button', { name: d['setup.rescope.save'] });
      await page.getByRole('button', { name: d['dash.scope.change'] }).click();
      await expect(page.getByRole('heading', { name: d['setup.folder.title'] })).toBeVisible();
      await expect(save).toBeEnabled();
      await page.getByRole('button', { name: d['setup.back'] }).click();
      await expect(page.locator('.q-row')).toHaveCount(1);

      await rm(path.join(dir, 'memo.md'));
      await page.getByRole('button', { name: d['dash.scope.change'] }).click();
      await expect(page.getByRole('heading', { name: d['setup.folder.title'] })).toBeVisible();
      await expect(page.getByText(d['setup.folder.empty'])).toBeVisible();
      await expect(save).toBeDisabled();
    });

    test('looking for the agent again waits for its answer, and a second press meanwhile asks nothing more', async ({ page }) => {
      let calls = 0, open!: () => void, arrive!: () => void;
      const gate = new Promise<void>(resolve => { open = resolve; });
      const arrived = new Promise<void>(resolve => { arrive = resolve; });
      await page.route('**/api/setup', async route => {
        if (route.request().method() !== 'GET') return route.continue();
        const n = calls++;
        const real = await route.fetch();
        if (n === 0) return route.fulfill({ response: real, json: notFound(await real.json()) });
        arrive(); await gate;
        return route.fulfill({ response: real });
      });
      await page.goto(`${origin}/?lang=${lang}`);
      await page.getByRole('button', { name: d['setup.sample.link'] }).click();
      const claude = page.locator('[data-agent="claude"]');
      await expect(claude.getByText(d['setup.claude.missing'])).toBeVisible();
      const retry = claude.getByRole('button', { name: d['setup.claude.retry'] });
      await retry.click();
      await arrived;
      await expect(retry).toBeDisabled();
      await pressDisabled(retry);
      await page.waitForTimeout(300);
      expect(calls, 'no second look was asked for').toBe(2);
      open();
      await expect(claude.getByText(d['setup.claude.found'])).toBeVisible();
      await expect(retry).toHaveCount(0);
    });

    test('looking for the agent again with the server out of reach says so, and nothing is left unhandled', async ({ page }) => {
      const problems: string[] = [];
      page.on('pageerror', e => problems.push(e.message));
      let calls = 0;
      await page.route('**/api/setup', async route => {
        if (route.request().method() !== 'GET') return route.continue();
        if (calls++ === 0) { const real = await route.fetch(); return route.fulfill({ response: real, json: notFound(await real.json()) }); }
        return route.abort();
      });
      await page.goto(`${origin}/?lang=${lang}`);
      await page.getByRole('button', { name: d['setup.sample.link'] }).click();
      const claude = page.locator('[data-agent="claude"]');
      await expect(claude.getByText(d['setup.claude.missing'])).toBeVisible();
      await claude.getByRole('button', { name: d['setup.claude.retry'] }).click();
      await expect(page.getByRole('alert')).toHaveText(d['setup.loadFailed']);
      expect(problems).toEqual([]);
    });

    test('Codex keeps an unsaved model when checking for Claude again', async ({ page }) => {
      await rm(path.join(tmp, 'bin/claude'));
      await writeFile(path.join(tmp, 'bin/codex'), '#!/bin/sh\n', { mode: 0o755 });
      await page.goto(`${origin}/?lang=${lang}`);
      await page.getByRole('button', { name: d['setup.sample.link'] }).click();
      await page.getByRole('radio', { name: 'Codex' }).check();
      const input = page.getByLabel(d['agent.model.label']);
      await input.fill('custom-v2');
      const retry = page.locator('[data-agent="claude"]').getByRole('button', { name: d['setup.claude.retry'] });
      await Promise.all([page.waitForResponse(r => r.url().endsWith('/api/setup')), retry.click()]);
      await expect(retry).toBeEnabled();
      await expect(input).toHaveValue('custom-v2');
    });

    test('the sample: from nothing to the agent\'s first reply, without choosing a folder', async ({ page }) => {
      test.setTimeout(90_000);
      await page.goto(`${origin}/?lang=${lang}`);
      await page.getByRole('button', { name: d['setup.sample.link'] }).click();
      await expect(page.getByRole('heading', { name: d['setup.agent.title'] })).toBeVisible();
      await expect(page.getByText(d['setup.summary.sample'].replace('{path}', '~/Documents/Bragi'))).toBeVisible();
      await page.getByRole('button', { name: d['setup.start'] }).click();

      const dir = path.join(home, 'Documents', 'Bragi');
      await expect(page.locator('.q-row')).toHaveCount(2);
      // The first row carries the one-line invitation; following it opens the sample.
      await page.getByRole('link', { name: d['dash.hint.title'] }).click();
      await reviewFirstSection(page);
      expect((await readdir(dir)).sort()).toEqual(['.bragi', ...(lang === 'ja' ? ['Bragi へようこそ.md', '次の下書き 提案の使い方.md'] : ['Welcome to Bragi.md', 'Your next draft - using suggestions.md'])].sort());
      expect((await readFile(log, 'utf8')).trim().split('\n').length).toBeGreaterThanOrEqual(1);
    });

    test('the Soon cards say so on screen, and the list hint can be closed for good', async ({ page }) => {
      await page.goto(`${origin}/?lang=${lang}`);
      await page.getByRole('button', { name: d['setup.soon.notion'] }).click();
      await expect(page.getByRole('status').filter({ hasText: d['setup.soon.said'].replace('{name}', d['setup.soon.notion']) })).toBeVisible();
      await page.getByRole('button', { name: d['setup.soon.gdocs'] }).click();
      await expect(page.getByRole('status').filter({ hasText: d['setup.soon.said'].replace('{name}', d['setup.soon.gdocs']) })).toBeVisible();
      expect(await page.evaluate(() => [localStorage.getItem('bragi.soon.notion'), localStorage.getItem('bragi.soon.gdocs')])).toEqual(['1', '1']);
      await page.getByRole('button', { name: d['setup.sample.link'] }).click();
      await page.getByRole('button', { name: d['setup.start'] }).click();
      await expect(page.getByRole('link', { name: d['dash.hint.title'] })).toBeVisible();
      await page.getByRole('button', { name: d['dash.hint.dismiss'] }).click();
      await expect(page.getByRole('link', { name: d['dash.hint.title'] })).toHaveCount(0);
      await page.reload();
      await expect(page.locator('.q-row')).toHaveCount(2);
      await expect(page.getByRole('link', { name: d['dash.hint.title'] })).toHaveCount(0);
    });

    test('starting without an agent completes Step 3 without Claude login or API key, opens the sample list, and leaves Settings ready', async ({ page }) => {
      await page.route('**/api/setup', async route => {
        if (route.request().method() !== 'GET') return route.continue();
        const real = await route.fetch();
        return route.fulfill({ response: real, json: notFound(await real.json()) });
      });
      await page.goto(`${origin}/?lang=${lang}`);
      await page.getByRole('button', { name: d['setup.sample.link'] }).click();
      await expect(page.getByRole('heading', { name: d['setup.agent.title'] })).toBeVisible();
      await expect(page.getByRole('radio', { name: d['setup.agent.none.name'] })).toBeChecked();
      await expect(page.getByRole('button', { name: d['setup.start'] })).toBeEnabled();
      await page.getByRole('radio', { name: d['settings.agent.api'] }).check();
      await page.getByRole('button', { name: d['setup.start'] }).click();
      await expect(page.locator('input.setup-key')).toHaveAttribute('aria-invalid', 'true');
      await page.getByRole('radio', { name: d['setup.agent.none.name'] }).check();
      await expect(page.getByRole('button', { name: d['setup.start'] })).toBeEnabled();
      await page.getByRole('button', { name: d['setup.start'] }).click();

      await expect(page.locator('.q-row')).toHaveCount(2);
      const saved = JSON.parse(await readFile(path.join(home, 'Library', 'Bragi', 'bragi.config.json'), 'utf8'));
      expect('agent' in saved).toBe(false);

      await page.goto(`${origin}/?lang=${lang}#/settings`);
      await page.getByRole('tab', { name: d['settings.tab.agent'] }).click();
      const cards = page.getByRole('radiogroup', { name: d['settings.agent.title'] });
      await expect(cards.getByRole('radio', { name: d['settings.agent.none.name'] })).toBeChecked();
      await expect(cards.getByRole('radio', { name: /Codex/ })).not.toBeChecked();
      await expect(cards.getByRole('radio', { name: /Claude Code/ })).not.toBeChecked();
      await expect(cards.getByRole('radio', { name: d['settings.agent.api'] })).not.toBeChecked();
    });
  });
}
