import { test, expect } from '@playwright/test';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
// @ts-expect-error editor is an ESM service
import { createEditorServer } from '../../server.mjs';
import { testSecrets } from '../fixtures/secret-store.mjs';
import ja from '../../src/locales/ja';

test('local setup, channels, MCP, return checks and a human-approved decision', async ({ page }, info) => {
  test.setTimeout(90000);
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-hub-')));
  const configFile = path.join(home, 'app', 'bragi.config.json');
  const repo = path.join(home, 'blog');
  await mkdir(path.join(home, '.cursor'));
  await mkdir(repo);
  execFileSync('git', ['init', '-q', '-b', 'writing', repo]);
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test']);
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com']);
  await mkdir(path.join(repo, 'posts'));
  await writeFile(path.join(repo, 'posts', 'first.md'), '# First article');
  await writeFile(path.join(repo, 'ja.json'), '{"save":"保存"}');
  const sent: string[] = [];
  const env = { PATH: '/usr/bin:/bin', HOME: home, BRAGI_CONFIG: configFile, APPDATA: home };
  const server = await createEditorServer({
    setup: { home, configFile, env, secrets: testSecrets(), lookup: { home, systemDirs: [] } },
    distill: null, port: 0, github: null, desktopToken: null, webhookUrl: null,
    webhookFetch: async (_url: string, init: RequestInit) => { sent.push(String(init.body)); return new Response(null, { status: 204 }); },
  });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const shot = async (state: string, width: number) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await page.evaluate(() => document.fonts.ready);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), state + width).toBeLessThanOrEqual(0);
    await page.screenshot({ path: path.join(process.env.BRAGI_EVIDENCE_DIR ?? info.outputDir, state + '-' + width + '.png'), fullPage: true });
  };
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  try {
    await page.goto(origin + '/?lang=ja');
    await expect(page.getByRole('link', { name: /チャンネルと連携/ })).toBeVisible();
    for (const width of [1440, 768, 390]) await shot('welcome', width);
    await page.getByRole('link', { name: /チャンネルと連携/ }).click();
    for (const width of [1440, 768, 390]) await shot('workspace', width);
    await button(ja['hub.start']).click();
    await expect(page.getByText('Cursor', { exact: true })).toBeVisible();
    await page.getByText(/チャンネルを追加/).click();
    const form = page.locator('.hub details form').first();
    for (const [kind, name, folder] of [['notes', 'X', ''], ['blog', '週末のブログ', repo], ['json', 'アプリ', repo]]) {
      await form.locator('select').selectOption(kind);
      await form.getByLabel(ja['hub.label']).fill(name);
      await form.getByLabel(ja['hub.folder']).fill(folder);
      if (kind === 'json') await form.getByLabel(ja['hub.file']).fill('ja.json');
      if (kind === 'json') for (const width of [1440, 768, 390]) {
        await form.getByLabel(ja['hub.folder']).fill('');
        await shot('add-copy', width);
        await form.getByLabel(ja['hub.folder']).fill(folder);
      }
      await form.getByRole('button', { name: ja['hub.save'] }).click();
      await expect(page.getByText(name, { exact: true })).toBeVisible();
    }
    await page.getByText(/チャンネルを追加/).click();
    await page.locator('.hub-line').filter({ hasText: '週末のブログ' }).getByRole('button', { name: ja['hub.open'] }).click();
    await expect(page.getByText(/writing.*コミット/)).toBeVisible();
    await page.getByText(/writing.*コミット/).click();
    await button(ja['hub.test']).click();
    await expect(page.getByText(ja['hub.tested'])).toBeVisible();
    await button(ja['hub.save']).click();
    await expect(page.getByText(ja['hub.saved'])).toBeVisible();
    for (const width of [1440, 768, 390]) await shot('git', width);
    const blog = JSON.parse(await readFile(configFile, 'utf8'));
    expect(blog.git.commit).toBe(true);
    expect(blog.scope.folders).toEqual(['posts']);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByRole('button', { name: /サンプル原稿を開く/ }).click();
    const draft = page.locator('.ProseMirror > p').first();
    await draft.click();
    await page.keyboard.insertText('追記。');
    await expect(page.getByRole('status').filter({ hasText: '保存済み' })).toBeVisible();
    await button('直し終えた').click();
    await button('確定して直し終える').click();
    await expect(page.getByRole('status').filter({ hasText: ja['finish.git.done'].split('{sha}')[0] })).toBeVisible();
    const files = execFileSync('git', ['-C', repo, '-c', 'core.quotepath=off', 'show', '--name-only', '--format=', 'HEAD'], { encoding: 'utf8' });
    expect(files.trim()).toBe('posts/お知らせの一文を直す.md');
    // The saved commit preference survives a detached HEAD, but the unavailable option must disappear.
    execFileSync('git', ['-C', repo, 'checkout', '-q', '--detach']);
    await page.goto(origin + '/#/setup');
    await expect(page.getByText(ja['hub.gitNote'])).toBeVisible();
    await expect(page.getByRole('radio', { name: ja['hub.write'] })).toBeChecked();
    await expect(page.getByRole('radio', { name: /コミット/ })).toHaveCount(0);
    await button(ja['hub.test']).click();
    await expect(page.getByText(ja['hub.tested'])).toBeVisible();
    expect(JSON.parse(await readFile(configFile, 'utf8')).git.commit).toBe(true);
    await page.locator('.hub-line').filter({ hasText: 'ワークスペース' }).getByRole('button', { name: ja['hub.open'] }).click();
    await expect(page.getByText(ja['hub.gitNote'])).toBeVisible();
    for (const name of ['Claude Code', 'Antigravity', 'Codex', 'Cursor', 'Orca']) await expect(page.locator('.hub-line strong').filter({ hasText: name })).toBeVisible();
    const cursor = page.locator('.hub-line').filter({ hasText: 'Cursor' }).first();
    await cursor.getByRole('button').click();
    await expect(cursor).toContainText('MCP · 設定済み');
    await expect(cursor).toContainText('スキル · 設定済み');
    await expect(page.getByText('設定を確認しました。Cursor を再起動してください。')).toBeVisible();
    expect(await readFile(path.join(home, '.cursor/skills/bragi-workflow/SKILL.md'), 'utf8')).toContain('submit_draft');
    await button(ja['hub.doctor']).click();
    await expect(page.locator('.hub-checks')).toContainText('MCP サーバー · 正常', { timeout: 15000 });
    for (const width of [1440, 768, 390]) await shot('channels', width);
    await page.getByText(ja['hub.notify']).click();
    const hook = page.getByTestId('webhook-form');
    await hook.locator('input[name=url]').fill('http://127.0.0.1:9999/private-hook');
    await hook.getByRole('button', { name: ja['settings.webhooks.save'] }).click();
    await button(ja['hub.testWebhook']).click();
    await expect(page.getByText(ja['hub.checked'])).toBeVisible();
    expect(sent).toEqual([]);
    expect(await page.content()).not.toContain('private-hook');
    for (const width of [1440, 768, 390]) await shot('webhook', width);
    await page.getByRole('button', { name: /サンプル原稿を開く/ }).click();
    const line = page.locator('.ProseMirror > p').first();
    await expect(line).toContainText('開始いたします');
    for (const width of [390, 768, 1440]) await shot('sample', width);
    await line.click();
    await page.keyboard.press('Home');
    await page.keyboard.press('Shift+End');
    await page.keyboard.insertText('明日の読書会は、午後三時に始めます。');
    await expect(page.getByRole('status').filter({ hasText: '保存済み' })).toBeVisible();
    await button('直し終えた').click();
    await button('確定して直し終える').click();
    const judgment = page.locator('article.judgment').first();
    await expect(judgment).toContainText('お知らせでは、「開始いたします」を「始めます」にする。');
    const ledger = path.join(home, 'Documents/Bragi/.bragi/ledger');
    expect((await readdir(ledger)).filter(f => f.endsWith('.md'))).toHaveLength(0);
    await judgment.getByRole('button', { name: '採る' }).click();
    await expect(judgment).toContainText('台帳に入れました');
    expect((await readdir(ledger)).filter(f => f.endsWith('.md'))).toHaveLength(1);
    await expect.poll(() => sent.join('')).toContain('doc.finalized');
    for (const width of [1440, 768, 390]) await shot('adopted', width);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(home, { recursive: true, force: true });
  }
});

test('one click from the first screen opens the exercise without an agent or an existing config', async ({ page }) => {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-lesson-')));
  const configFile = path.join(home, 'app', 'bragi.config.json');
  const server = await createEditorServer({
    setup: { home, configFile, env: { PATH: '', HOME: home }, secrets: testSecrets(), lookup: { home, systemDirs: [] } },
    distill: null, port: 0, github: null, desktopToken: null, webhookUrl: null,
  });
  try {
    await page.goto('http://127.0.0.1:' + server.address().port + '/?lang=en');
    await page.getByRole('button', { name: 'Try one edit without an agent' }).click();
    await expect(page.locator('.ProseMirror > p').first()).toContainText('will commence at three');
    await expect(page.locator('.ProseMirror')).toContainText('Choose “Finish editing”, then “Confirm and finish”.');
    await expect(page.locator('.ProseMirror')).toContainText('choose “Accept”.');
    expect(JSON.parse(await readFile(configFile, 'utf8')).agent).toBeUndefined();
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(home, { recursive: true, force: true });
  }
});
