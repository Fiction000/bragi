import { test, expect } from '@playwright/test';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
// @ts-expect-error editor is an ESM service
import { createEditorServer } from '../../server.mjs';
import { testSecrets } from '../fixtures/secret-store.mjs';
import ja from '../../src/locales/ja';
import en from '../../src/locales/en';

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
    await expect(page.getByRole('heading', { level: 1, name: ja['hub.initial.headline'] })).toBeVisible();
    await expect(page.locator('.hub-beat-card')).toHaveCount(3);
    await expect(page.locator('.hub-alt-folder')).not.toHaveAttribute('open', '');
    for (const width of [1440, 768, 390]) await shot('workspace', width);
    await page.locator('.hub-alt-folder > summary').click();
    await button(ja['hub.start']).click();
    await expect(page.getByText('Cursor', { exact: true })).toBeVisible();
    await expect(page.locator('.hub-flow-card')).toHaveCount(3);
    await expect(page.locator('.hub-flow')).toContainText('1 チャンネル接続中');
    await expect(page.locator('.hub-flow')).toContainText(/\d+ 件検出済み/);
    await expect(page.locator('.hub-flow')).toContainText(ja['hub.flow.3.write']);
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
    await expect(page.locator('.hub-flow')).toContainText('Git コミット（writing）');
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
    await button('編集を完了').click();
    await page.locator('dialog[open]').getByRole('button', { name: '編集を完了' }).click();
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
    await expect(page.locator('.hub-flow')).toContainText('Webhook 1 件');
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
    await button('編集を完了').click();
    await page.locator('dialog[open]').getByRole('button', { name: '編集を完了' }).click();
    const judgment = page.locator('article.judgment').first();
    await expect(judgment).toContainText('お知らせでは、「開始いたします」を「始めます」にする。');
    const ledger = path.join(home, 'Documents/Bragi/.bragi/ledger');
    expect((await readdir(ledger)).filter(f => f.endsWith('.md'))).toHaveLength(0);
    await judgment.getByRole('button', { name: 'ルールに追加' }).click();
    await expect(judgment).toContainText('ルールに追加しました');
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
    await expect(page.locator('.ProseMirror')).toContainText('Choose “Finish editing”.');
    await expect(page.locator('.ProseMirror')).toContainText('choose “Add rule”.');
    expect(JSON.parse(await readFile(configFile, 'utf8')).agent).toBeUndefined();
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(home, { recursive: true, force: true });
  }
});

test('initial #/setup experience-first zero-config sample CTA, single black CTA, and responsive light/dark layout', async ({ page }, info) => {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-initial-cta-')));
  const configFile = path.join(home, 'app', 'bragi.config.json');
  await mkdir(path.join(home, '.cursor'));
  await writeFile(path.join(home, '.claude.json'), '{}');
  const server = await createEditorServer({
    setup: { home, configFile, env: { PATH: '/usr/bin:/bin', HOME: home, BRAGI_CONFIG: configFile, APPDATA: home }, secrets: testSecrets(), lookup: { home, systemDirs: [] } },
    distill: null, port: 0, github: null, desktopToken: null, webhookUrl: null,
  });
  const origin = 'http://127.0.0.1:' + server.address().port;
  try {
    await page.goto(origin + '/?lang=ja#/setup');
    await expect(page.getByRole('heading', { level: 1, name: ja['hub.initial.headline'] })).toBeVisible();
    await expect(page.locator('.hub-beat-card')).toHaveCount(3);
    // Folder input is hidden behind the quiet disclosure by default.
    await expect(page.locator('.hub-alt-folder')).not.toHaveAttribute('open', '');
    await expect(page.locator('.hub-alt-folder input')).toBeHidden();
    // Detected agent cards appear alongside local folder card.
    await expect(page.locator('[data-agent-card="claude-code"]')).toBeVisible();
    await expect(page.locator('[data-agent-card="cursor"]')).toBeVisible();
    await expect(page.locator('[data-local-folder-card="true"]')).toBeVisible();
    // Plan A SVG icons: 1.25px stroke, no box-shadow or gradients on cards.
    const visualAudit = await page.evaluate(() => {
      const icons = [...document.querySelectorAll('.bragi-icon')].map(el => ({
        viewBox: el.getAttribute('viewBox'),
        strokeWidth: el.getAttribute('stroke-width'),
        fill: el.getAttribute('fill'),
        stroke: el.getAttribute('stroke'),
      }));
      const cardSlop = [...document.querySelectorAll('.hub-beat-card, .hub-connect-card, .hub-cta-box')].map(el => {
        const s = getComputedStyle(el);
        return { shadow: s.boxShadow, bgImage: s.backgroundImage, borderLeftWidth: s.borderLeftWidth, borderTopWidth: s.borderTopWidth };
      });
      const primaryCount = document.querySelectorAll('.btn-primary').length;
      return { icons, cardSlop, primaryCount };
    });
    expect(visualAudit.icons.length).toBeGreaterThanOrEqual(7);
    for (const ic of visualAudit.icons) {
      expect(ic).toEqual({ viewBox: '0 0 16 16', strokeWidth: '1.25', fill: 'none', stroke: 'currentColor' });
    }
    for (const c of visualAudit.cardSlop) {
      expect(c.shadow).toBe('none');
      expect(c.bgImage).toBe('none');
      expect(c.borderLeftWidth).toBe('1px');
      expect(c.borderTopWidth).toBe('1px');
    }
    expect(visualAudit.primaryCount).toBe(1);

    // Check 390 / 768 / 1440px in both light and dark modes for zero horizontal overflow.
    const evidenceDir = process.env.BRAGI_EVIDENCE_DIR ?? info.outputDir;
    const settle = () => page.evaluate(async () => {
      await document.fonts.ready;
      const finite = document.getAnimations().filter(a => a.effect?.getComputedTiming().iterations !== Infinity);
      await Promise.race([
        Promise.all(finite.map(a => a.finished.catch(() => null))),
        new Promise(resolve => setTimeout(resolve, 250)),
      ]);
    });
    for (const scheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
      for (const width of [1440, 768, 390]) {
        await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
        await settle();
        expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `initial-${scheme}-${width}`).toBeLessThanOrEqual(0);
        await page.screenshot({ path: path.join(evidenceDir, `onboarding-initial-${scheme}-${width}.png`), fullPage: true });
      }
    }

    // Secondary CTA reaches #/copy-demo.
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByRole('link', { name: ja['hub.cta.copyDemo'] }).click();
    await expect(page).toHaveURL(/#\/copy-demo$/);

    // Primary CTA auto-creates ~/Documents/Bragi and lands directly in the editor on the sample draft.
    await page.goto(origin + '/?lang=ja#/setup');
    await page.getByRole('button', { name: new RegExp(ja['hub.cta.sample']) }).click();
    await expect(page.locator('.ProseMirror > p').first()).toContainText('開始いたします');
    const saved = JSON.parse(await readFile(configFile, 'utf8'));
    expect(saved.vault).toBe(path.join(home, 'Documents', 'Bragi'));

    // Now #/setup renders initial={false} with 3-step visual flow; capture light + dark screenshots at 390/768/1440px.
    await page.goto(origin + '/?lang=ja#/setup');
    await expect(page.locator('.hub-flow-card')).toHaveCount(3);
    await expect(page.getByRole('button', { name: ja['hub.doctor'] })).toBeEnabled();
    for (const scheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
      for (const width of [1440, 768, 390]) {
        await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
        await settle();
        expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `setup-${scheme}-${width}`).toBeLessThanOrEqual(0);
        await page.screenshot({ path: path.join(evidenceDir, `setup-flow-${scheme}-${width}.png`), fullPage: true });
      }
    }
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(home, { recursive: true, force: true });
  }
});

test('initial #/setup supports custom folder via disclosure, 1-click agent connect, and quiet fallback on agent fetch failure', async ({ page }) => {
  // 1) Custom folder via Local folder card -> opens disclosure, uses custom folder (EN locale).
  const home1 = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-initial-custom-')));
  const customDir = path.join(home1, 'my-manuscripts');
  await mkdir(customDir);
  const config1 = path.join(home1, 'app', 'bragi.config.json');
  const server1 = await createEditorServer({
    setup: { home: home1, configFile: config1, env: { PATH: '', HOME: home1, BRAGI_CONFIG: config1, APPDATA: home1 }, secrets: testSecrets(), lookup: { home: home1, systemDirs: [] } },
    distill: null, port: 0, github: null, desktopToken: null, webhookUrl: null,
  });
  try {
    await page.route('**/api/setup/integrations', async route => {
      const payload = route.request().postDataJSON();
      if (payload?.action === 'agents') return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ code: 'invalid' }) });
      return route.continue();
    });
    await page.goto('http://127.0.0.1:' + server1.address().port + '/?lang=en#/setup');
    await expect(page.getByRole('heading', { level: 1, name: en['hub.initial.headline'] })).toBeVisible();
    // Quiet fallback card appears with no noisy alert when agent fetch fails.
    await expect(page.locator('[data-agent-fallback="true"]')).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
    // Clicking Local folder card opens disclosure and focuses folder input.
    await page.locator('[data-local-folder-card="true"] button').click();
    await expect(page.locator('.hub-alt-folder')).toHaveAttribute('open', '');
    await expect(page.locator('.btn-primary')).toHaveCount(1);
    await page.locator('.hub-alt-folder input').fill(customDir);
    await page.locator('.hub-alt-folder button[type="submit"], .hub-alt-folder form button').last().click();
    await expect(page.locator('.hub-flow-card')).toHaveCount(3);
    expect(JSON.parse(await readFile(config1, 'utf8')).vault).toBe(customDir);
  } finally {
    await new Promise(resolve => server1.close(resolve));
    await rm(home1, { recursive: true, force: true });
  }

  // 2) 1-click detected agent connect on initial screen auto-starts workspace and connects Cursor.
  const home2 = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-initial-connect-')));
  const config2 = path.join(home2, 'app', 'bragi.config.json');
  await mkdir(path.join(home2, '.cursor'));
  const server2 = await createEditorServer({
    setup: { home: home2, configFile: config2, env: { PATH: '/usr/bin:/bin', HOME: home2, BRAGI_CONFIG: config2, APPDATA: home2 }, secrets: testSecrets(), lookup: { home: home2, systemDirs: [] } },
    distill: null, port: 0, github: null, desktopToken: null, webhookUrl: null,
  });
  try {
    await page.unroute('**/api/setup/integrations');
    await page.goto('http://127.0.0.1:' + server2.address().port + '/?lang=ja#/setup');
    const cursorCard = page.locator('[data-agent-card="cursor"]');
    await expect(cursorCard).toBeVisible();
    await cursorCard.getByRole('button').click();
    await expect(page.getByText('設定を確認しました。Cursor を再起動してください。')).toBeVisible();
    await expect(cursorCard).toContainText(ja['hub.current']);
    expect(JSON.parse(await readFile(config2, 'utf8')).vault).toBe(path.join(home2, 'Documents', 'Bragi'));
    expect(await readFile(path.join(home2, '.cursor/skills/bragi-workflow/SKILL.md'), 'utf8')).toContain('submit_draft');
  } finally {
    await new Promise(resolve => server2.close(resolve));
    await rm(home2, { recursive: true, force: true });
  }
});
