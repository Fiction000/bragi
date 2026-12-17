import { test, expect, type Page } from '@playwright/test';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createEditorServer } from '../../server.mjs';

const EVIDENCE_DIR = process.env.BRAGI_PR1_EVIDENCE_DIR ?? '';
const DAY_MS = 86_400_000;

async function makeCmsFixture() {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-pr1-e2e-'));
  const drafts = path.join(tmp, 'drafts');
  const configFile = path.join(tmp, 'bragi.config.json');
  await mkdir(drafts, { recursive: true });

  const now = Date.now();
  const stamp = async (file: string, daysAgo: number) => {
    const d = new Date(now - daysAgo * DAY_MS);
    await utimes(file, d, d);
  };

  // 1. Fresh draft with AI working (active review session)
  {
    const dir = path.join(drafts, 'ai-active-draft');
    const run = path.join(dir, 'editor-run-v1');
    const reviews = path.join(run, '05_final', 'editor', 't1', 'reviews');
    await mkdir(reviews, { recursive: true });
    const md = path.join(run, '05_final', 'draft.md');
    await writeFile(md, '# AI が下書きを確認中の原稿\n\n本文です。\n');
    const listing = path.join(run, 'editor-targets.json');
    await writeFile(listing, JSON.stringify({ targets: [{ id: 't1', title: 'AI が下書きを確認中の原稿', medium: 'Zenn', version: 'v1', source: '05_final/draft.md' }] }));
    await writeFile(path.join(reviews, `${'1'.repeat(32)}.json`), JSON.stringify({ id: '1'.repeat(32), status: 'running' }));
    await stamp(md, 0.1);
    await stamp(listing, 0.1);
  }

  // 2. Stale draft (18 days old, no due, no open decisions -> triggers inactive draft banner + preselected in Clean up)
  {
    const dir = path.join(drafts, 'stale-draft-18d');
    const run = path.join(dir, 'editor-run-v1');
    await mkdir(path.join(run, '05_final'), { recursive: true });
    const md = path.join(run, '05_final', 'draft.md');
    await writeFile(md, '# 18日間止まっている下書き\n\n続きを書く予定のメモ。\n');
    const listing = path.join(run, 'editor-targets.json');
    await writeFile(listing, JSON.stringify({ targets: [{ id: 't1', title: '18日間止まっている下書き', medium: 'note', version: 'v1', source: '05_final/draft.md' }] }));
    await stamp(md, 18);
    await stamp(listing, 18);
  }

  // 3. Stale draft WITH due date (20 days old -> excluded from default cleanup selection)
  {
    const dir = path.join(drafts, 'stale-with-due');
    const run = path.join(dir, 'editor-run-v1');
    await mkdir(path.join(run, '05_final'), { recursive: true });
    const md = path.join(run, '05_final', 'draft.md');
    await writeFile(md, '# 期限つき下書き\n\n本文。\n');
    const listing = path.join(run, 'editor-targets.json');
    await writeFile(listing, JSON.stringify({ targets: [{ id: 't1', title: '期限つき下書き', medium: 'X', version: 'v1', source: '05_final/draft.md' }] }));
    await writeFile(path.join(dir, 'status.override.json'), JSON.stringify({ due: '2026-12-30' }));
    await stamp(md, 20);
    await stamp(listing, 20);
  }

  // 4. Done draft with OPEN recorded PR and CI failure (floats to top of Done!)
  {
    const dir = path.join(drafts, 'done-open-pr');
    const run = path.join(dir, 'editor-run-v1');
    const ed = path.join(run, '05_final', 'editor', 't1');
    await mkdir(ed, { recursive: true });
    const md = path.join(run, '05_final', 'draft.md');
    await writeFile(md, '# CI 確認中の完了原稿\n\n本文。\n');
    const listing = path.join(run, 'editor-targets.json');
    await writeFile(listing, JSON.stringify({ targets: [{ id: 't1', title: 'CI 確認中の完了原稿', medium: 'Zenn', version: 'v1', source: '05_final/draft.md' }] }));
    const fin = path.join(ed, 'finished.json');
    const finIso = new Date(now - 2 * DAY_MS).toISOString();
    await writeFile(fin, JSON.stringify({ finishedAt: finIso }));
    await writeFile(path.join(dir, 'article.yaml'), 'repo: example/site\npr: [201]\n');
    await stamp(md, 2);
    await stamp(listing, 2);
    await stamp(fin, 2);
  }

  // 5. Done draft with MERGED recorded PR (22 days old -> eligible for 14-day auto-archive!)
  {
    const dir = path.join(drafts, 'done-merged-22d');
    const run = path.join(dir, 'editor-run-v1');
    const ed = path.join(run, '05_final', 'editor', 't1');
    await mkdir(ed, { recursive: true });
    const md = path.join(run, '05_final', 'draft.md');
    await writeFile(md, '# マージ済み完了原稿（22日前）\n\n本文。\n');
    const listing = path.join(run, 'editor-targets.json');
    await writeFile(listing, JSON.stringify({ targets: [{ id: 't1', title: 'マージ済み完了原稿（22日前）', medium: 'Zenn', version: 'v1', source: '05_final/draft.md' }] }));
    const fin = path.join(ed, 'finished.json');
    const finIso = new Date(now - 22 * DAY_MS).toISOString();
    await writeFile(fin, JSON.stringify({ finishedAt: finIso }));
    await writeFile(path.join(dir, 'article.yaml'), 'repo: example/site\npr: [165]\n');
    await stamp(md, 22);
    await stamp(listing, 22);
    await stamp(fin, 22);
  }

  // 6. Done draft with GUESSED PR only (must NOT show PR badge!)
  {
    const dir = path.join(drafts, 'done-guessed-pr');
    const run = path.join(dir, 'editor-run-v1');
    const ed = path.join(run, '05_final', 'editor', 't1');
    await mkdir(ed, { recursive: true });
    const md = path.join(run, '05_final', 'draft.md');
    await writeFile(md, '# 推測 PR を持たない完了原稿\n\n本文。\n');
    const listing = path.join(run, 'editor-targets.json');
    await writeFile(listing, JSON.stringify({ targets: [{ id: 't1', title: '推測 PR を持たない完了原稿', medium: 'note', version: 'v1', source: '05_final/draft.md' }] }));
    const fin = path.join(ed, 'finished.json');
    const finIso = new Date(now - 5 * DAY_MS).toISOString();
    await writeFile(fin, JSON.stringify({ finishedAt: finIso }));
    const rep = path.join(dir, 'copy-review-report.md');
    await writeFile(rep, 'status: ok\nSee https://github.com/example/site/pull/999\n');
    await stamp(md, 5);
    await stamp(listing, 5);
    await stamp(fin, 5);
    await stamp(rep, 5);
  }

  // 7. Manually archived draft (searchable even from Drafts view, shows Manual tag in Archive)
  {
    const dir = path.join(drafts, 'manual-archived-alpha');
    const run = path.join(dir, 'editor-run-v1');
    await mkdir(path.join(run, '05_final'), { recursive: true });
    const md = path.join(run, '05_final', 'draft.md');
    await writeFile(md, '# 手動アーカイブ済みの記録\n\n検索で見つかる原稿。\n');
    const listing = path.join(run, 'editor-targets.json');
    await writeFile(listing, JSON.stringify({ targets: [{ id: 't1', title: '手動アーカイブ済みの記録', medium: 'X', version: 'v1', source: '05_final/draft.md' }] }));
    const ov = path.join(dir, 'status.override.json');
    await writeFile(ov, JSON.stringify({ archived: true }));
    await stamp(md, 10);
    await stamp(listing, 10);
    await stamp(ov, 10);
  }

  await writeFile(configFile, JSON.stringify({
    vault: tmp,
    drafts: 'drafts',
    hygiene: { autoArchiveDoneDays: null, inactiveDraftDays: 14 },
  }, null, 2));

  const fakeGithub = async () => ({
    'example/site': [
      {
        url: 'https://github.com/example/site/pull/201',
        number: 201,
        state: 'open' as const,
        repo: 'example/site',
        ci: { state: 'failure' as const, total: 1, failing: ['lint'], pending: 0 },
      },
      {
        url: 'https://github.com/example/site/pull/165',
        number: 165,
        state: 'merged' as const,
        repo: 'example/site',
        mergedAt: new Date(now - 22 * DAY_MS).toISOString(),
      },
      {
        url: 'https://github.com/example/site/pull/999',
        number: 999,
        state: 'merged' as const,
        repo: 'example/site',
        mergedAt: new Date(now - 5 * DAY_MS).toISOString(),
      },
    ],
  });

  const server = await createEditorServer({
    draftsRoot: drafts,
    port: 0,
    github: fakeGithub,
    taskNotesDir: null,
    setup: { configFile, env: { ...process.env, BRAGI_CONFIG: configFile } },
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    tmp,
    drafts,
    configFile,
    origin,
    close: async () => {
      await new Promise(resolve => server.close(resolve));
      await rm(tmp, { recursive: true, force: true });
    },
  };
}

async function expectNoOverflow(page: Page, width: number, label: string) {
  await page.evaluate(() => Promise.all(document.getAnimations().map(a => a.finished.catch(() => null))));
  const diff = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(diff, `${label}: horizontal overflow at ${width}px`).toBeLessThanOrEqual(0);
}

test('PR1 end-to-end: Drafts banner/AI badge, Done PR badges/open-PR top ordering, Settings hygiene preview & auto-archive, Archive auto/manual + restore opt-out, Search includes Archive, URL redirects', async ({ page }) => {
  const fx = await makeCmsFixture();
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${fx.origin}/?lang=ja`);

    // 1. Drafts view: 3 drafts, AI badge only on ai-active-draft, inactive draft banner shown
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(/^下書き\s*3$/);
    await expect(page.locator('.q-row[data-slug="ai-active-draft"]').getByTestId('badge-ai')).toHaveText('AI 作業中');
    await expect(page.locator('.q-row[data-slug="stale-draft-18d"]').getByTestId('badge-ai')).toHaveCount(0);
    await expect(page.getByTestId('inactive-drafts-banner')).toContainText('14 日以上動いていない下書きが 2 件あります');

    // Clean up preselects stale-draft-18d but NOT stale-with-due (has due date)
    await page.getByTestId('inactive-review-btn').click();
    await expect(page.getByTestId('select-bar')).toBeVisible();
    await expect(page.locator('.q-row[data-slug="stale-draft-18d"] .q-select-box')).toBeChecked();
    await expect(page.locator('.q-row[data-slug="stale-with-due"] .q-select-box')).not.toBeChecked();
    await page.getByTestId('select-bar').getByRole('button', { name: 'キャンセル' }).click();

    // Search from Drafts finds manually archived draft with アーカイブ tag
    await page.getByTestId('side-search').click();
    const searchBox = page.getByRole('searchbox');
    await searchBox.fill('手動アーカイブ');
    await expect(page.locator('.q-row[data-slug="manual-archived-alpha"]')).toBeVisible();
    await expect(page.locator('.q-row[data-slug="manual-archived-alpha"]').getByTestId('search-archived-tag')).toHaveText('アーカイブ');
    await searchBox.fill('');

    // 2. Legacy URL redirects -> #/done, Done view puts open PR first & hides guessed PR #999
    await page.goto(`${fx.origin}/#/published`);
    await expect(page).toHaveURL(`${fx.origin}/#/done`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(/^完了$/);
    await page.getByRole('group', { name: '並べ方' }).getByRole('button', { name: '更新順' }).click();
    const doneSlugs = await page.locator('.q-row[data-slug]').evaluateAll(els => els.map(e => e.getAttribute('data-slug')));
    expect(doneSlugs[0]).toBe('done-open-pr');
    await expect(page.locator('.q-row[data-slug="done-open-pr"]')).toContainText('PR #201');
    await expect(page.locator('.q-row[data-slug="done-open-pr"]')).toContainText('CI 失敗');
    await expect(page.locator('.q-row[data-slug="done-merged-22d"]')).toContainText('PR #165 マージ済み');
    await expect(page.locator('.q-row[data-slug="done-guessed-pr"]')).not.toContainText('PR #999');

    // 3. Settings -> Keeping drafts tidy: preview count before enabling 14-day auto-archive
    await page.goto(`${fx.origin}/#/settings`);
    const hygieneSection = page.locator('section[data-section="hygiene"]');
    await expect(hygieneSection).toBeVisible();
    await hygieneSection.locator('button[data-hygiene-auto="14"]').click();
    await expect(page.getByTestId('hygiene-auto-preview')).toHaveText('いま 1 件が対象です');
    await page.getByTestId('hygiene-auto-apply').click();
    await expect(page.getByTestId('hygiene-auto-apply')).toHaveCount(0);

    // 4. First-time auto-archive notice on Drafts, then Archive distinguishes Automatic vs Manual
    await page.goto(`${fx.origin}/#/`);
    await expect(page.getByTestId('auto-archive-notice')).toContainText('1 件をアーカイブに移しました');
    await page.getByTestId('auto-archive-notice').getByRole('button', { name: '表示' }).click();
    await expect(page).toHaveURL(`${fx.origin}/#/archived`);
    await expect(page.locator('.q-row[data-slug="done-merged-22d"]').getByTestId('archive-source-auto')).toContainText('自動 ·');
    await expect(page.locator('.q-row[data-slug="manual-archived-alpha"]').getByTestId('archive-source-manual')).toHaveText('手動');

    // Restoring an auto-archived item writes archived: false so it stays out of Archive across reload
    await page.locator('.q-row[data-slug="done-merged-22d"]').getByRole('button', { name: /を一覧に戻す$/ }).click();
    await expect(page.locator('.q-row[data-slug="done-merged-22d"]')).toHaveCount(0);
    await page.reload();
    await expect(page.locator('.q-row[data-slug="done-merged-22d"]')).toHaveCount(0);
    await page.goto(`${fx.origin}/#/done`);
    await expect(page.locator('.q-row[data-slug="done-merged-22d"]')).toBeVisible();
  } finally {
    await fx.close();
  }
});

test('PR1 visual matrix: desktop (1440px) & mobile (390px), JA/EN, light/dark screenshots with zero overflow', async ({ browser }) => {
  const fx = await makeCmsFixture();
  try {
    if (EVIDENCE_DIR) await mkdir(EVIDENCE_DIR, { recursive: true });

    const matrix: Array<{ lang: 'ja' | 'en'; scheme: 'light' | 'dark'; width: number; height: number; tag: string }> = [
      { lang: 'ja', scheme: 'light', width: 1440, height: 900, tag: 'ja-light-1440' },
      { lang: 'ja', scheme: 'dark', width: 1440, height: 900, tag: 'ja-dark-1440' },
      { lang: 'en', scheme: 'light', width: 1440, height: 900, tag: 'en-light-1440' },
      { lang: 'en', scheme: 'dark', width: 390, height: 844, tag: 'en-dark-390' },
      { lang: 'ja', scheme: 'light', width: 390, height: 844, tag: 'ja-light-390' },
      { lang: 'ja', scheme: 'dark', width: 390, height: 844, tag: 'ja-dark-390' },
    ];

    // Turn on 14-day auto-archive for Archive screenshot contrast (auto vs manual) after capturing Settings preview
    for (const cfg of matrix) {
      const context = await browser.newContext({ viewport: { width: cfg.width, height: cfg.height }, colorScheme: cfg.scheme });
      const page = await context.newPage();
      try {
        // 1. Drafts view (age, stale banner, AI working badge)
        await page.goto(`${fx.origin}/?lang=${cfg.lang}#/`);
        await expect(page.getByTestId('badge-ai')).toBeVisible();
        await expectNoOverflow(page, cfg.width, `drafts-${cfg.tag}`);
        if (EVIDENCE_DIR) await page.screenshot({ path: path.join(EVIDENCE_DIR, `01-drafts-${cfg.tag}.png`) });

        // 2. Done view (PR badges, CI failure, bulk archive)
        await page.goto(`${fx.origin}/?lang=${cfg.lang}#/done`);
        await expect(page.locator('.q-row[data-slug="done-open-pr"]')).toBeVisible();
        await expectNoOverflow(page, cfg.width, `done-${cfg.tag}`);
        if (EVIDENCE_DIR) await page.screenshot({ path: path.join(EVIDENCE_DIR, `02-done-${cfg.tag}.png`) });

        // 3. Settings view (Keeping drafts tidy + preview count)
        await page.goto(`${fx.origin}/?lang=${cfg.lang}#/settings`);
        await expect(page.locator('section[data-section="hygiene"]')).toBeVisible();
        await page.locator('section[data-section="hygiene"] button[data-hygiene-auto="14"]').click();
        await expect(page.getByTestId('hygiene-auto-preview')).toBeVisible();
        await page.locator('section[data-section="hygiene"]').scrollIntoViewIfNeeded();
        await expectNoOverflow(page, cfg.width, `settings-${cfg.tag}`);
        if (EVIDENCE_DIR) await page.screenshot({ path: path.join(EVIDENCE_DIR, `03-settings-hygiene-${cfg.tag}.png`) });

        // 4. Search hitting archived draft
        await page.goto(`${fx.origin}/?lang=${cfg.lang}#/`);
        if (cfg.width < 1024) {
          await page.locator('.mhead-menu').click();
          await page.locator('#side-drawer').getByTestId('side-search').click();
        } else {
          await page.getByTestId('side-search').click();
        }
        await page.getByRole('searchbox').fill('手動アーカイブ');
        await expect(page.getByTestId('search-archived-tag')).toBeVisible();
        await expectNoOverflow(page, cfg.width, `search-archived-${cfg.tag}`);
        if (EVIDENCE_DIR) await page.screenshot({ path: path.join(EVIDENCE_DIR, `04-search-archived-${cfg.tag}.png`) });
      } finally {
        await context.close();
      }
    }

    // Now enable 14-day auto-archive and capture Archive view (Automatic + Manual side by side) in JA/EN light/dark desktop & mobile
    const enableRes = await fetch(`${fx.origin}/api/settings/hygiene`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: fx.origin },
      body: JSON.stringify({ autoArchiveDoneDays: 14, inactiveDraftDays: 14 }),
    });
    expect(enableRes.status).toBe(200);

    for (const cfg of [
      { lang: 'ja', scheme: 'light', width: 1440, height: 900, tag: 'ja-light-1440' },
      { lang: 'en', scheme: 'dark', width: 1440, height: 900, tag: 'en-dark-1440' },
      { lang: 'ja', scheme: 'light', width: 390, height: 844, tag: 'ja-light-390' },
      { lang: 'en', scheme: 'dark', width: 390, height: 844, tag: 'en-dark-390' },
    ] as const) {
      const context = await browser.newContext({ viewport: { width: cfg.width, height: cfg.height }, colorScheme: cfg.scheme });
      const page = await context.newPage();
      try {
        await page.goto(`${fx.origin}/?lang=${cfg.lang}#/archived`);
        await expect(page.getByTestId('archive-source-auto')).toBeVisible();
        await expect(page.getByTestId('archive-source-manual')).toBeVisible();
        await expectNoOverflow(page, cfg.width, `archive-${cfg.tag}`);
        if (EVIDENCE_DIR) await page.screenshot({ path: path.join(EVIDENCE_DIR, `05-archive-${cfg.tag}.png`) });
      } finally {
        await context.close();
      }
    }
  } finally {
    await fx.close();
  }
});
