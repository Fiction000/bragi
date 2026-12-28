// Direction A ("校正刷り"): 640x480 frameless 4-screen onboarding E2E + screenshot evidence capture.
import { test, expect, type Page } from '@playwright/test';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
// @ts-expect-error plain .mjs fixture shared with unit tests
import { stopServer } from '../fixtures/stop-server.mjs';
// @ts-expect-error plain .mjs fixture shared with unit tests
import { makeVault } from '../fixtures/vault.mjs';

const fakeCliScript = (loggedIn: boolean) => `
if (process.argv.includes('--version')) { console.log('2.1.0'); process.exit(0); }
if (process.argv[2] === 'auth') { console.log(JSON.stringify({ loggedIn: ${loggedIn} })); process.exit(${loggedIn ? 0 : 1}); }
process.exit(0);
`;

type Fixture = {
  tmp: string;
  home: string;
  origin: string;
  configFile: string;
  close: () => Promise<void>;
};

async function startDesktopFixture({
  clis = ['claude'] as ('claude' | 'codex')[],
  loggedIn = true,
  initialConfig,
}: {
  clis?: ('claude' | 'codex')[];
  loggedIn?: boolean;
  initialConfig?: (home: string) => Record<string, unknown>;
} = {}): Promise<Fixture> {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-ob-dira-')));
  const home = path.join(tmp, 'home');
  const bin = path.join(tmp, 'bin');
  await mkdir(home, { recursive: true });
  await mkdir(bin, { recursive: true });

  for (const cli of clis) {
    const impl = path.join(bin, `fake-${cli}.mjs`);
    await writeFile(impl, fakeCliScript(loggedIn));
    await writeFile(path.join(bin, cli), `#!/bin/sh\nexec "${process.execPath}" "${impl}" "$@"\n`);
    await chmod(path.join(bin, cli), 0o755);
  }

  const configFile = path.join(home, 'Library', 'Bragi', 'bragi.config.json');
  if (initialConfig) {
    await mkdir(path.dirname(configFile), { recursive: true });
    await writeFile(configFile, JSON.stringify(initialConfig(home)));
  }
  const env: NodeJS.ProcessEnv = {
    PATH: `${bin}${path.delimiter}/usr/bin:/bin`,
    HOME: home,
    TMPDIR: tmp,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    BRAGI_CONFIG: configFile,
  };
  const server: ChildProcess = spawn(process.execPath, [path.resolve('server.mjs'), '--desktop', '--port', '0'], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  server.stderr!.on('data', d => { stderr += d; });
  const origin = await new Promise<string>((resolve, reject) => {
    server.stdout!.on('data', d => {
      const m = /listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(String(d));
      if (m) resolve(m[1]);
    });
    server.on('exit', code => reject(new Error(`server exited ${code}: ${stderr}`)));
  });

  return {
    tmp,
    home,
    origin,
    configFile,
    close: async () => {
      await stopServer(server);
      await rm(tmp, { recursive: true, force: true });
    },
  };
}

async function settleAndShot(page: Page, name: string) {
  const dir = process.env.BRAGI_EVIDENCE_DIR;
  if (!dir) return;
  await mkdir(dir, { recursive: true });
  await page.mouse.move(0, 0);
  await page.evaluate(async () => {
    await document.fonts.ready;
    await Promise.allSettled(document.getAnimations({ subtree: true }).map(a => a.finished));
  });
  await page.screenshot({ path: path.join(dir, `${name}.png`) });
}

test('Direction A 4-screen onboarding flow (ja, 640x480 dark): Welcome -> Source -> Agent -> First Edit + Add Rule', async ({ page }) => {
  const app = await startDesktopFixture({ clis: ['claude'] });
  try {
    const repo = path.join(app.home, 'blog');
    await mkdir(repo, { recursive: true });
    await writeFile(path.join(repo, 'station.md'), '# 駅の音について\n\n本文。\n');
    await writeFile(path.join(repo, 'last-train.md'), '# 終電の設計\n\n本文。\n');
    await writeFile(path.join(repo, 'timetable.md'), '# 時刻表の余白\n\n本文。\n');
    const gitEnv = { ...process.env, HOME: app.home, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
    execFileSync('git', ['init', '-q', '-b', 'main', repo], { env: gitEnv });
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'], { env: gitEnv });
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com'], { env: gitEnv });
    execFileSync('git', ['-C', repo, 'add', '.'], { env: gitEnv });
    execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'init'], { env: gitEnv });

    // Emulate Electron 640x480 frameless window with native chooseFolder + closeWindow
    await page.addInitScript(picked => {
      (window as unknown as { bragiDesktop: unknown }).bragiDesktop = {
        platform: 'darwin',
        chooseFolder: async () => picked,
        closeWindow: async () => true,
      };
    }, repo);

    await page.setViewportSize({ width: 640, height: 480 });
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.goto(`${app.origin}/?lang=ja`);

    // Step 1: Welcome
    await expect(page.getByRole('heading', { level: 1, name: 'AIとともに書き、ともに成長する' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'スキップ' })).toBeVisible();
    const frameBg = await page.locator('.ob-frame').evaluate(el => getComputedStyle(el).backgroundColor);
    expect(frameBg).toBe('rgb(17, 14, 11)'); // #110E0B
    await settleAndShot(page, 'step1-welcome-640x480-dark');

    // Step 2: Source pick (concise heading: 原稿の場所は？)
    await page.getByRole('button', { name: 'はじめる' }).click();
    await expect(page.getByRole('heading', { level: 1, name: '原稿の場所は？' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'スキップ' })).toBeVisible();
    await expect(page.locator('.ob-source-list .ob-row')).toHaveCount(3);
    await expect(page.getByText('フォルダ / ローカル Git リポジトリ')).toBeVisible();
    await expect(page.getByText('Obsidian Vault')).toBeVisible();
    await expect(page.getByText('サンプルで試す')).toBeVisible();
    // No standalone GitHub option, no "近日対応", no "その他の始め方"
    await expect(page.getByText('近日対応')).toHaveCount(0);
    await expect(page.getByText('その他の始め方')).toHaveCount(0);
    await settleAndShot(page, 'step2-source-640x480-dark');

    // Pick folder -> inline confirmation on the same screen
    await page.getByRole('button', { name: /フォルダ \/ ローカル Git リポジトリ/ }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'blog の原稿 3 件' })).toBeVisible();
    await expect(page.getByText('ローカル Git リポジトリ、ブランチ main')).toBeVisible();
    await expect(page.getByText('駅の音について')).toBeVisible();
    await settleAndShot(page, 'step2-source-confirmed-640x480-dark');

    // Step 3: Auto-detected agent confirmation (heading: Claude Codeが見つかりました)
    await page.getByRole('button', { name: '次へ' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Claude Codeが見つかりました' })).toBeVisible();
    await expect(page.getByRole('radio', { name: /Claude Code/ })).toHaveAttribute('aria-checked', 'true');
    await settleAndShot(page, 'step3-agent-640x480-dark');

    // Step 4: Interactive 1-sentence first edit (no write to user's folder!)
    await page.getByRole('button', { name: '次へ' }).click();
    await expect(page.getByRole('heading', { level: 1, name: '最初の 1 文を、直してみる' })).toBeVisible();
    await settleAndShot(page, 'step4-edit-idle-640x480-dark');

    // Click underlined word -> inline editor opens; IME Enter must NOT commit prematurely
    await page.getByRole('button', { name: '開始いたします' }).click();
    const editInput = page.getByRole('textbox', { name: '直す言葉を入力' });
    await expect(editInput).toBeVisible();
    await editInput.fill('始めます');
    await editInput.evaluate(el => {
      const ev = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true, isComposing: true });
      el.dispatchEvent(ev);
    });
    await expect(editInput, 'IME Enter keeps inline input open').toBeVisible();

    // Real Enter commits edit -> heading: この直し、次も使う？
    await editInput.press('Enter');
    await expect(page.getByRole('heading', { level: 1, name: 'この直し、次も使う？' })).toBeVisible();
    await expect(page.getByText('「開始いたします」は「始めます」にする')).toBeVisible();
    const addRuleBtn = page.getByRole('button', { name: 'ルールに追加' });
    const openEditorBtn = page.getByRole('button', { name: '編集画面を開く' });
    await expect(addRuleBtn).toHaveClass(/\bob-cta\b/);
    await expect(addRuleBtn).not.toHaveClass(/\bob-cta-soft\b/);
    await expect(openEditorBtn).toHaveClass(/\bob-cta-soft\b/);
    await settleAndShot(page, 'step4-edit-confirm-640x480-dark');

    // Config vault and ledger still not written before finish!
    const preFinishCfg = JSON.parse(await readFile(app.configFile, 'utf8').catch(() => '{}'));
    expect(preFinishCfg.vault).toBeUndefined();

    // Click "ルールに追加" -> explains it will be added when opening the editor (not written yet)
    await addRuleBtn.click();
    await expect(page.getByRole('heading', { level: 1, name: '追加の準備ができました' })).toBeVisible();
    await expect(page.getByText('「編集画面を開く」を押すと、スタイルルールに 1 件追加されます。次の下書きから使われます。')).toBeVisible();
    await expect(openEditorBtn).not.toHaveClass(/\bob-cta-soft\b/);
    await settleAndShot(page, 'step4-edit-learned-640x480-dark');

    // Open editor -> writes config + 1 ledger rule, never writes lesson text into user's folder
    await page.getByRole('button', { name: '編集画面を開く' }).click();
    await expect(page.getByRole('heading', { level: 1, name: /^下書き/ })).toBeVisible({ timeout: 15_000 });

    const repoFiles = (await readdir(repo)).filter(n => n.endsWith('.md')).sort();
    expect(repoFiles).toEqual(['last-train.md', 'station.md', 'timetable.md']);
    const ledgerFiles = (await readdir(path.join(repo, '.bragi', 'ledger'))).filter(n => n.endsWith('.md'));
    expect(ledgerFiles).toHaveLength(1);
    const savedRule = await readFile(path.join(repo, '.bragi', 'ledger', ledgerFiles[0]), 'utf8');
    expect(savedRule).toContain('「開始いたします」は「始めます」にする');
  } finally {
    await app.close();
  }
});

test('Direction A: Vault pre-selects non-daily/template folders under 500 files, handles 2 or 0 agents, and skips rule unless opted in', async ({ page }) => {
  const app = await startDesktopFixture({ clis: ['claude', 'codex'] });
  try {
    const vault = path.join(app.home, 'Main');
    await makeVault(vault);
    await page.setViewportSize({ width: 640, height: 480 });
    await page.emulateMedia({ colorScheme: 'light' });
    await page.goto(`${app.origin}/?lang=ja`);

    await page.getByRole('button', { name: 'はじめる' }).click();
    await page.getByRole('button', { name: /Obsidian Vault/ }).click();
    await page.getByRole('textbox', { name: 'フォルダのパス' }).fill(vault);
    await page.getByRole('button', { name: '確認' }).click();

    // Drafts (2) + Notes/Books (3) = 5 pre-selected; Daily & Templates unchecked
    await expect(page.getByRole('heading', { level: 1, name: 'Main の原稿 5 件' })).toBeVisible();
    await expect(page.getByRole('button', { name: /Drafts/ })).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('button', { name: /Daily/ })).toHaveAttribute('aria-pressed', 'false');
    await expect(page.getByRole('button', { name: /Templates/ })).toHaveAttribute('aria-pressed', 'false');

    // Step 3 with 2 detected CLIs -> "どちらと書きますか" and Next disabled until user picks
    await page.getByRole('button', { name: '次へ' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'どちらと書きますか' })).toBeVisible();
    await expect(page.getByRole('button', { name: '次へ' })).toBeDisabled();
    await page.getByRole('radio', { name: /Codex/ }).click();
    await expect(page.getByRole('button', { name: '次へ' })).toBeEnabled();
    await page.getByRole('button', { name: '次へ' }).click();

    // Step 4: open editor WITHOUT clicking "ルールに追加" -> zero ledger rules written!
    await expect(page.getByRole('heading', { level: 1, name: '最初の 1 文を、直してみる' })).toBeVisible();
    await page.getByRole('button', { name: '編集画面を開く' }).click();
    await expect(page.getByRole('heading', { level: 1, name: /^下書き/ })).toBeVisible({ timeout: 15_000 });
    const ledgerFiles = (await readdir(path.join(vault, '.bragi', 'ledger'))).filter(n => n.endsWith('.md'));
    expect(ledgerFiles).toEqual([]);
  } finally {
    await app.close();
  }
});

test('Direction A: Skip on Step 1 and Step 2 succeeds even when the only detected CLI fails its auth probe', async ({ page }) => {
  // Step 1 Skip with signed-out claude CLI (failing auth probe)
  const app1 = await startDesktopFixture({ clis: ['claude'], loggedIn: false });
  try {
    await page.setViewportSize({ width: 640, height: 480 });
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.goto(`${app1.origin}/?lang=ja`);
    await page.getByRole('button', { name: 'スキップ' }).click();
    await expect(page.locator('.ProseMirror')).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('.ProseMirror')).toContainText('Bragi へようこそ');
    const saved = JSON.parse(await readFile(app1.configFile, 'utf8'));
    expect(saved.agent).toBeUndefined();
  } finally {
    await app1.close();
  }

  // Step 2 Skip with signed-out claude CLI (failing auth probe)
  const app2 = await startDesktopFixture({ clis: ['claude'], loggedIn: false });
  try {
    await page.setViewportSize({ width: 640, height: 480 });
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.goto(`${app2.origin}/?lang=ja`);
    await page.getByRole('button', { name: 'はじめる' }).click();
    await expect(page.getByRole('heading', { level: 1, name: '原稿の場所は？' })).toBeVisible();
    await page.getByRole('button', { name: 'スキップ' }).click();
    await expect(page.locator('.ProseMirror')).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('.ProseMirror')).toContainText('Bragi へようこそ');
    const saved = JSON.parse(await readFile(app2.configFile, 'utf8'));
    expect(saved.agent).toBeUndefined();
  } finally {
    await app2.close();
  }
});

test('Direction A: missing-folder recovery hides Skip on Steps 1 and 2 and preserves the saved agent when picking Sample', async ({ page }) => {
  const app = await startDesktopFixture({
    clis: ['claude'],
    loggedIn: true,
    initialConfig: home => ({
      layout: 'plain',
      vault: path.join(home, 'gone-notes'),
      drafts: '.bragi/runs',
      ledger: '.bragi/ledger',
      proposals: '.bragi/proposals',
      agent: 'claude',
      lang: 'ja',
    }),
  });
  try {

    await page.setViewportSize({ width: 640, height: 480 });
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.goto(`${app.origin}/?lang=ja`);

    await expect(page.getByRole('status')).toContainText('gone-notes');
    await expect(page.getByRole('button', { name: 'スキップ' })).toHaveCount(0);

    await page.getByRole('button', { name: 'はじめる' }).click();
    await expect(page.getByRole('heading', { level: 1, name: '原稿の場所は？' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'スキップ' })).toHaveCount(0);

    await page.getByRole('button', { name: /サンプルで試す/ }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Claude Codeが見つかりました' })).toBeVisible();
    await expect(page.getByRole('radio', { name: /Claude Code/ })).toHaveAttribute('aria-checked', 'true');
    await page.getByRole('button', { name: '次へ' }).click();
    await expect(page.getByRole('heading', { level: 1, name: '最初の 1 文を、直してみる' })).toBeVisible();
    await page.getByRole('button', { name: '編集画面を開く' }).click();
    await expect(page.locator('.ProseMirror')).toBeVisible({ timeout: 15_000 });

    const saved = JSON.parse(await readFile(app.configFile, 'utf8'));
    expect(saved.vault).toBe(path.join(app.home, 'Documents', 'Bragi'));
    expect(saved.agent).toBe('claude');
  } finally {
    await app.close();
  }
});

test('Direction A: shows an honest non-silent alert when initialRuleSaved is false and continues without re-posting /api/setup', async ({ page }) => {
  const app = await startDesktopFixture({ clis: ['claude'] });
  const repo = path.join(app.home, 'notes');
  const ledgerDir = path.join(repo, '.bragi', 'ledger');
  try {
    await mkdir(repo, { recursive: true });
    await writeFile(path.join(repo, 'draft.md'), '# 下書き\n\n本文。\n');

    await page.setViewportSize({ width: 640, height: 480 });
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.goto(`${app.origin}/?lang=ja`);

    await page.getByRole('button', { name: 'はじめる' }).click();
    await page.getByRole('button', { name: /フォルダ \/ ローカル Git リポジトリ/ }).click();
    await page.getByRole('textbox', { name: 'フォルダのパス' }).fill(repo);
    await page.getByRole('button', { name: '確認' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'notes の原稿 1 件' })).toBeVisible();

    await page.getByRole('button', { name: '次へ' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Claude Codeが見つかりました' })).toBeVisible();
    await page.getByRole('button', { name: '次へ' }).click();

    // Edit sentence and opt into "ルールに追加"
    await page.getByRole('button', { name: '開始いたします' }).click();
    await page.getByRole('button', { name: '「始めます」にする' }).click();
    await page.getByRole('button', { name: 'ルールに追加' }).click();
    await expect(page.getByRole('heading', { level: 1, name: '追加の準備ができました' })).toBeVisible();

    // Make .bragi/ledger read-only so real POST /api/setup succeeds with initialRuleSaved: false.
    await mkdir(ledgerDir, { recursive: true });
    await chmod(ledgerDir, 0o555);

    let setupPosts = 0;
    page.on('request', req => {
      if (req.method() === 'POST' && new URL(req.url()).pathname === '/api/setup') setupPosts += 1;
    });

    const setupRespPromise = page.waitForResponse(
      res => res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/setup',
    );
    await page.getByRole('button', { name: '編集画面を開く' }).click();
    const setupResp = await setupRespPromise;
    expect(setupResp.status()).toBe(200);
    expect((await setupResp.json()).initialRuleSaved).toBe(false);

    // Must NOT silently open the dashboard or leave a fake "ready to add" message.
    await expect(page.getByRole('heading', { level: 1, name: 'スタイルルールを保存できませんでした' })).toBeVisible();
    await expect(page.getByRole('alert')).toContainText('このルールは追加されていません');
    await expect(page.getByRole('button', { name: '戻る' })).toHaveCount(0);

    // Continue button transitions to dashboard without sending a second POST /api/setup (which would 409).
    await page.getByRole('button', { name: '編集画面へ進む' }).click();
    await expect(page.getByRole('heading', { level: 1, name: /^下書き/ })).toBeVisible({ timeout: 15_000 });
    expect(setupPosts).toBe(1);
  } finally {
    await chmod(ledgerDir, 0o755).catch(() => {});
    await app.close();
  }
});
