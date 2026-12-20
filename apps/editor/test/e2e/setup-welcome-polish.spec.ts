// Design Polish PR 8 (P1-1..4, P1-6, P1-7):
// Setup & Welcome polish across 1440×900 and 390×844 in Light and Dark modes:
// - P1-1: Single black (--accent) button at a time; sample card drops to outline once Next is ready.
// - P1-2: 390px progress bar sits cleanly inside the obsidian masthead (bottom: 0, height >= 2px, visible in Light & Dark).
// - P1-3: Setup prose uses text-wrap: pretty and word-break: auto-phrase without 1-2 character orphaned lines.
// - P1-4: Step 3 hides the raw claude binary path behind a closed <details> and title attribute.
// - P1-6: 390px step 2 keeps var(--space-4) breathing room between h1 and the chosen repository/folder row.
// - P1-7: Welcome "Soon: Notion / Google Docs" buttons render as quiet text without underlines.
import { test, expect, type Page } from '@playwright/test';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import ja from '../../src/locales/ja.ts';
import en from '../../src/locales/en.ts';
// @ts-expect-error a plain .mjs fixture shared with the unit tests
import { stopServer } from '../fixtures/stop-server.mjs';

const RAW_PATH_RE = /(?:\/(?:Users|usr|private|tmp|var|opt|home)\/|[A-Za-z]:\\)/;

type SetupApp = {
  origin: string;
  repo: string;
  claudePath: string;
  close: () => Promise<void>;
};

async function startSetupFixture(): Promise<SetupApp> {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-setup-polish-')));
  const home = path.join(tmp, 'home');
  const bin = path.join(tmp, 'bin');
  const repo = path.join(home, 'blog');
  const articles = path.join(repo, 'articles');
  await mkdir(articles, { recursive: true });
  await mkdir(bin, { recursive: true });

  const claudePath = path.join(bin, 'claude');
  await writeFile(claudePath, '#!/bin/sh\nexit 0\n');
  await chmod(claudePath, 0o755);

  const titles = ['駅の音について', '終電の設計', '時刻表の余白', '冬のホーム', '朝の連絡通路', '古い改札', '車窓のメモ'];
  for (let i = 0; i < titles.length; i++) {
    await writeFile(
      path.join(articles, `article-${i + 1}.md`),
      `---\ntitle: ${titles[i]}\n---\n\n本文のサンプル ${i + 1}。\n`,
    );
  }

  const gitEnv = { ...process.env, HOME: home, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8' });
  git(home, 'init', '-b', 'draft/winter-essays', repo);
  git(repo, 'config', 'user.name', 'Test Writer');
  git(repo, 'config', 'user.email', 'writer@example.com');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'init');

  const config = path.join(home, 'Library', 'Bragi', 'bragi.config.json');
  const env: NodeJS.ProcessEnv = {
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    HOME: home,
    TMPDIR: tmp,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    BRAGI_CONFIG: config,
  };
  const server: ChildProcess = spawn(process.execPath, [path.resolve('server.mjs'), '--desktop', '--port', '0'], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let errors = '';
  server.stderr!.on('data', d => { errors += d; });
  const origin = await new Promise<string>((resolve, reject) => {
    server.stdout!.on('data', d => {
      const m = /listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(String(d));
      if (m) resolve(m[1]);
    });
    server.on('exit', code => reject(new Error(`server exited ${code}: ${errors}`)));
  });

  return {
    origin,
    repo,
    claudePath,
    close: async () => {
      await stopServer(server);
      await rm(tmp, { recursive: true, force: true });
    },
  };
}

const resolveTokenColor = (page: Page, token: string) =>
  page.evaluate(name => {
    const probe = document.createElement('i');
    probe.style.backgroundColor = `var(${name})`;
    document.body.append(probe);
    const color = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return color;
  }, token);

/** Returns visible <button> elements whose computed backgroundColor equals `--accent`. */
async function visibleAccentButtons(page: Page) {
  return page.evaluate(() => {
    const probe = document.createElement('i');
    probe.style.backgroundColor = 'var(--accent)';
    document.body.append(probe);
    const accent = getComputedStyle(probe).backgroundColor;
    probe.remove();

    const isHiddenAncestor = (el: Element) => {
      for (let cur: Element | null = el.parentElement; cur && cur !== document.body; cur = cur.parentElement) {
        const s = getComputedStyle(cur);
        if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) === 0) return true;
        if (s.overflow === 'hidden' || s.overflowY === 'hidden' || s.overflowX === 'hidden') {
          const r = cur.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) return true;
        }
      }
      return false;
    };

    const hits: { selector: string; text: string }[] = [];
    for (const el of document.querySelectorAll('button')) {
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) continue;
      if (isHiddenAncestor(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      if (style.backgroundColor === accent) {
        const cls = el.className.trim().split(/\s+/).filter(Boolean).map(c => `.${c}`).join('');
        hits.push({ selector: `button${cls}`, text: (el.textContent ?? '').trim().slice(0, 40) });
      }
    }
    return { accent, hits };
  });
}

/** Splits an element's rendered text into visual lines using Range.getClientRects(). */
async function visualLines(page: Page, selector: string): Promise<string[]> {
  return page.locator(selector).first().evaluate(el => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const lines: { top: number; text: string }[] = [];
    const range = document.createRange();
    let node: Text | null;
    while ((node = walker.nextNode() as Text | null)) {
      const str = node.nodeValue ?? '';
      for (let i = 0; i < str.length; i++) {
        range.setStart(node, i);
        range.setEnd(node, i + 1);
        const rect = range.getClientRects()[0];
        if (!rect || rect.width === 0) continue;
        const last = lines[lines.length - 1];
        if (!last || Math.abs(rect.top - last.top) > rect.height * 0.5) {
          lines.push({ top: rect.top, text: str[i] });
        } else {
          last.text += str[i];
        }
      }
    }
    return lines.map(l => l.text.trim()).filter(Boolean);
  });
}

const settle = async (page: Page) => {
  await page.evaluate(() => Promise.all(document.getAnimations().map(a => a.finished.catch(() => null))));
};

const maybeShot = async (page: Page, name: string) => {
  const dir = process.env.BRAGI_EVIDENCE_DIR;
  if (!dir) return;
  await mkdir(dir, { recursive: true });
  await settle(page);
  await page.screenshot({ path: path.join(dir, `${name}.png`) });
};

let app!: SetupApp;
test.beforeEach(async () => { app = await startSetupFixture(); });
test.afterEach(async () => { if (app) await app.close(); });

for (const scheme of ['light', 'dark'] as const) {
  for (const vp of [{ width: 1440, height: 900 }, { width: 390, height: 844 }] as const) {
    test(`setup & welcome polish (${scheme} ${vp.width}×${vp.height})`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
      await page.setViewportSize(vp);
      await page.goto(`${app.origin}/?lang=ja`);
      await expect(page.getByRole('heading', { name: 'どこで書いていますか' })).toBeVisible();
      await settle(page);

      // P1-7: "近日 Notion / Google ドキュメント" has no underline and uses --ink-muted.
      const inkMuted = await resolveTokenColor(page, '--ink-muted');
      const soonButtons = page.locator('.setup-soon button');
      await expect(soonButtons).toHaveCount(2);
      for (let i = 0; i < 2; i++) {
        const s = await soonButtons.nth(i).evaluate(el => {
          const cs = getComputedStyle(el);
          return { decoration: cs.textDecorationLine, color: cs.color };
        });
        expect(s.decoration, `soon button ${i} must not be underlined`).toBe('none');
        expect(s.color, `soon button ${i} must use --ink-muted`).toBe(inkMuted);
      }

      // P1-1 (before choosing): only the sample CTA is black (--accent).
      const accent = await resolveTokenColor(page, '--accent');
      const beforePick = await visibleAccentButtons(page);
      expect(beforePick.hits).toHaveLength(1);
      expect(beforePick.hits[0].selector).toContain('.setup-sample-card');
      await maybeShot(page, `welcome-${scheme}-${vp.width}`);

      // P1-1 (card picked, path empty): disabled Next is NOT --accent; still only 1 black button.
      await page.getByRole('radio', { name: 'GitHub' }).check();
      const pathInput = page.getByRole('textbox', { name: 'フォルダのパス' });
      await expect(pathInput).toBeVisible();
      const nextBtn = page.getByRole('button', { name: '次へ', exact: true });
      await expect(nextBtn).toBeDisabled();
      await settle(page);
      const afterPickEmpty = await visibleAccentButtons(page);
      expect(afterPickEmpty.hits, `picked/empty (${scheme} ${vp.width})`).toHaveLength(1);
      expect(afterPickEmpty.hits[0].selector).toContain('.setup-sample-card');

      // P1-1 (path filled, Next enabled): sample CTA drops to outline; Next is the SOLE --accent button.
      await pathInput.fill(app.repo);
      await expect(nextBtn).toBeEnabled();
      await settle(page);
      const afterFill = await visibleAccentButtons(page);
      expect(afterFill.hits, `filled (${scheme} ${vp.width})`).toHaveLength(1);
      expect(afterFill.hits[0].selector).toContain('.setup-reveal-go');
      const sampleBg = await page.locator('.setup-sample-card').evaluate(el => getComputedStyle(el).backgroundColor);
      expect(sampleBg).not.toBe(accent);
      await maybeShot(page, `step1-filled-${scheme}-${vp.width}`);

      // Step 2: scope
      await nextBtn.click();
      await expect(page.getByRole('heading', { name: '記事のフォルダを選ぶ' })).toBeVisible();
      await expect(page.getByText('7 本が一覧に並びます')).toBeVisible();
      await settle(page);
      await maybeShot(page, `step2-scope-${scheme}-${vp.width}`);

      // P1-2: 390px progress bar sits cleanly inside masthead and contrasts with masthead background.
      if (vp.width === 390) {
        const topBox = (await page.locator('.setup-top').boundingBox())!;
        const progressBox = (await page.locator('.setup-progress').boundingBox())!;
        expect(progressBox.height).toBeGreaterThanOrEqual(2);
        expect(progressBox.y).toBeGreaterThanOrEqual(topBox.y);
        expect(progressBox.y + progressBox.height).toBeLessThanOrEqual(topBox.y + topBox.height - 1 + 0.5);

        const mastheadBg = await resolveTokenColor(page, '--masthead');
        const onMasthead = await resolveTokenColor(page, '--on-masthead');
        const mastheadRule = await resolveTokenColor(page, '--masthead-rule');
        const doneBg = await page.locator('.setup-progress span.on').first().evaluate(el => getComputedStyle(el).backgroundColor);
        const undoneBg = await page.locator('.setup-progress span:not(.on)').first().evaluate(el => getComputedStyle(el).backgroundColor);
        expect(doneBg).toBe(onMasthead);
        expect(doneBg).not.toBe(mastheadBg);
        expect(undoneBg).toBe(mastheadRule);
        expect(undoneBg).not.toBe(mastheadBg);
        expect(undoneBg).not.toBe(doneBg);

        // P1-6: breathing room between h1 and .setup-where on 390px step 2.
        const h1Box = (await page.locator('.setup h1').boundingBox())!;
        const whereBox = (await page.locator('.setup-where').boundingBox())!;
        expect(whereBox.y - (h1Box.y + h1Box.height), `390 ${scheme} h1-to-where gap`).toBeGreaterThanOrEqual(14);
      }

      // P1-3: text-wrap: pretty and word-break: auto-phrase on setup prose, and no 1-2 char orphan lines.
      const commitStyle = await page.locator('.setup-commit').evaluate(el => {
        const cs = getComputedStyle(el);
        return { textWrap: cs.textWrap, wordBreak: cs.wordBreak };
      });
      expect(commitStyle.textWrap).toBe('pretty');
      expect(commitStyle.wordBreak).toBe('auto-phrase');
      const commitLines = await visualLines(page, '.setup-commit');
      expect(commitLines.at(-1)!.length, `commit lines: ${JSON.stringify(commitLines)}`).toBeGreaterThan(2);

      const countLines = await visualLines(page, '.setup-count');
      expect(countLines.at(-1)!.length, `footer count lines: ${JSON.stringify(countLines)}`).toBeGreaterThan(2);

      // Step 3: agent
      await page.getByRole('button', { name: 'この範囲で進む' }).click();
      await expect(page.getByRole('heading', { name: 'どのエージェントと書きますか' })).toBeVisible();
      await settle(page);
      await maybeShot(page, `step3-agent-${scheme}-${vp.width}`);

      // P1-3 (step 3): API key description wraps without 1-2 char orphan lines.
      const keyCardWho = page.locator('.setup-card').nth(1).locator('.setup-who');
      const keyWhoStyle = await keyCardWho.evaluate(el => {
        const cs = getComputedStyle(el);
        return { textWrap: cs.textWrap, wordBreak: cs.wordBreak };
      });
      expect(keyWhoStyle.textWrap).toBe('pretty');
      expect(keyWhoStyle.wordBreak).toBe('auto-phrase');
      const keyWhoLines = await visualLines(page, '.setup-card:nth-child(2) .setup-who');
      expect(keyWhoLines.at(-1)!.length, `step3 who lines: ${JSON.stringify(keyWhoLines)}`).toBeGreaterThan(2);

      // P1-4: show detection status without exposing the raw Claude path.
      await expect(page.locator('[data-agent="claude"]').getByText(ja['setup.claude.found'])).toBeVisible();
      const visibleText = await page.locator('.setup').innerText();
      expect(visibleText, 'step 3 must not expose raw paths by default').not.toMatch(RAW_PATH_RE);
      expect(visibleText).not.toContain(app.claudePath);

      const details = page.locator('.setup-path-details');
      await expect(details).toBeVisible();
      await expect(details).not.toHaveAttribute('open', '');
      await expect(details.locator('.setup-path-code')).toBeHidden();
      await expect(page.locator('.setup-claude-detail')).toHaveAttribute('title', app.claudePath);

      // Expanding <details> reveals the path on demand.
      await details.locator('summary').click();
      await expect(details).toHaveAttribute('open', '');
      await expect(details.locator('.setup-path-code')).toBeVisible();
      await expect(details.locator('.setup-path-code')).toHaveText(app.claudePath);
    });
  }
}

test('step 3 hides raw claude path in English and displays natural copy', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${app.origin}/?lang=en`);
  await page.getByRole('button', { name: /Try a sample first/ }).click();
  await expect(page.getByRole('heading', { name: en['setup.agent.title'] })).toBeVisible();
  await expect(page.locator('[data-agent="claude"]').getByText(en['setup.claude.found'])).toBeVisible();
  const visibleText = await page.locator('.setup').innerText();
  expect(visibleText).not.toMatch(RAW_PATH_RE);
  expect(visibleText).not.toContain(app.claudePath);
  const details = page.locator('.setup-path-details');
  await expect(details.locator('summary')).toHaveText('Details');
  await details.locator('summary').click();
  await expect(details.locator('.setup-path-code')).toHaveText(app.claudePath);
});

test('desktop folder picker mode: selecting a source card immediately shifts black primary CTA to Next', async ({ page }) => {
  await page.addInitScript(f => {
    (window as unknown as { bragiDesktop: unknown }).bragiDesktop = { chooseFolder: async () => f };
  }, app.repo);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${app.origin}/?lang=ja`);
  await page.getByRole('radio', { name: 'GitHub' }).check();
  await expect(page.getByRole('button', { name: '次へ', exact: true })).toBeEnabled();
  await settle(page);
  const { hits } = await visibleAccentButtons(page);
  expect(hits).toHaveLength(1);
  expect(hits[0].selector).toContain('.setup-reveal-go');
});
