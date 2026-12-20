import { test, expect, type Page } from '@playwright/test';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDecision, createExample, examplesDirFor, proposeDecision } from '@wle/core';
// @ts-expect-error plain .mjs server module
import { createEditorServer } from '../../server.mjs';

const EVIDENCE_DIR = process.env.BRAGI_PR2_EVIDENCE_DIR ?? '';
const DAY_MS = 86_400_000;

const FORBIDDEN_JA = [
  '判断台帳',
  '採否待ち',
  '片付けたもの',
  'エージェント・CI',
  'そのほか',
  '公開待ち',
  'ライブラリ',
  '修正事例',
  '直し終えた',
  '確定して直し終える',
];

async function makePr2Fixture() {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-pr2-e2e-'));
  const drafts = path.join(tmp, 'drafts');
  const ledger = path.join(tmp, 'ledger');
  const proposals = path.join(tmp, 'proposals');
  const examples = examplesDirFor(ledger);
  const configFile = path.join(tmp, 'bragi.config.json');
  await mkdir(drafts, { recursive: true });
  await mkdir(ledger, { recursive: true });
  await mkdir(proposals, { recursive: true });
  await mkdir(examples, { recursive: true });

  const now = Date.now();
  const stamp = async (file: string, daysAgo: number) => {
    const d = new Date(now - daysAgo * DAY_MS);
    await utimes(file, d, d);
  };

  // Draft 1: active draft awaiting confirm
  {
    const dir = path.join(drafts, 'draft-launch-notes');
    const run = path.join(dir, 'editor-run-v1');
    await mkdir(path.join(run, '05_final'), { recursive: true });
    const md = path.join(run, '05_final', 'draft.md');
    await writeFile(md, '# Bragi UX 刷新リリースノート\n\n執筆と推敲の記録。\n');
    const listing = path.join(run, 'editor-targets.json');
    await writeFile(listing, JSON.stringify({ targets: [{ id: 't1', title: 'Bragi UX 刷新リリースノート', medium: 'Zenn', version: 'v1', source: '05_final/draft.md' }] }));
    await stamp(md, 0.5);
    await stamp(listing, 0.5);
  }

  // Draft 2: draft with open decision
  {
    const dir = path.join(drafts, 'draft-style-guide');
    const run = path.join(dir, 'editor-run-v1');
    await mkdir(path.join(run, '05_final'), { recursive: true });
    const md = path.join(run, '05_final', 'draft.md');
    await writeFile(md, '# スタイルルールの育て方\n\n本文。\n');
    const listing = path.join(run, 'editor-targets.json');
    await writeFile(listing, JSON.stringify({ targets: [{ id: 't1', title: 'スタイルルールの育て方', medium: 'note', version: 'v1', source: '05_final/draft.md' }] }));
    await writeFile(path.join(dir, 'decisions.md'), '### Q1\n- status: open\n- question: 見出しの語尾\n');
    await stamp(md, 2);
    await stamp(listing, 2);
  }

  // Done 1: finished with open PR
  {
    const dir = path.join(drafts, 'done-release-article');
    const run = path.join(dir, 'editor-run-v1');
    const ed = path.join(run, '05_final', 'editor', 't1');
    await mkdir(ed, { recursive: true });
    const md = path.join(run, '05_final', 'draft.md');
    await writeFile(md, '# 完了済みガイド記事\n\n本文。\n');
    const listing = path.join(run, 'editor-targets.json');
    await writeFile(listing, JSON.stringify({ targets: [{ id: 't1', title: '完了済みガイド記事', medium: 'Zenn', version: 'v1', source: '05_final/draft.md' }] }));
    const fin = path.join(ed, 'finished.json');
    await writeFile(fin, JSON.stringify({ finishedAt: new Date(now - 3 * DAY_MS).toISOString() }));
    await writeFile(path.join(dir, 'article.yaml'), 'repo: example/site\npr: [210]\n');
    await stamp(md, 3);
    await stamp(listing, 3);
    await stamp(fin, 3);
  }

  // Done 2: finished & merged
  {
    const dir = path.join(drafts, 'done-essay-merged');
    const run = path.join(dir, 'editor-run-v1');
    const ed = path.join(run, '05_final', 'editor', 't1');
    await mkdir(ed, { recursive: true });
    const md = path.join(run, '05_final', 'draft.md');
    await writeFile(md, '# 週末エッセイ：道具の言葉\n\n本文。\n');
    const listing = path.join(run, 'editor-targets.json');
    await writeFile(listing, JSON.stringify({ targets: [{ id: 't1', title: '週末エッセイ：道具の言葉', medium: 'note', version: 'v1', source: '05_final/draft.md' }] }));
    const fin = path.join(ed, 'finished.json');
    await writeFile(fin, JSON.stringify({ finishedAt: new Date(now - 6 * DAY_MS).toISOString() }));
    await stamp(md, 6);
    await stamp(listing, 6);
    await stamp(fin, 6);
  }

  // Archived 1: manually archived
  {
    const dir = path.join(drafts, 'archived-spring-memo');
    const run = path.join(dir, 'editor-run-v1');
    await mkdir(path.join(run, '05_final'), { recursive: true });
    const md = path.join(run, '05_final', 'draft.md');
    await writeFile(md, '# 春の構成メモ（アーカイブ済み）\n\n検索テスト用本文。\n');
    const listing = path.join(run, 'editor-targets.json');
    await writeFile(listing, JSON.stringify({ targets: [{ id: 't1', title: '春の構成メモ（アーカイブ済み）', medium: 'X', version: 'v1', source: '05_final/draft.md' }] }));
    await writeFile(path.join(dir, 'status.override.json'), JSON.stringify({ archived: true }));
    await stamp(md, 15);
    await stamp(listing, 15);
  }

  // Style rules (2 active)
  await createDecision(ledger, {
    id: 'D-2026-12-10-pr2-global',
    scope: 'global',
    medium: null,
    draft: null,
    kind: 'phrasing',
    status: 'active',
    decided_by: '著者',
    decided_at: '2026-12-10',
    source: 'sample#Q01',
    body: '推測の語尾で主張をぼかさない。\n\n**理由**：読み手に結論が伝わりにくくなる。',
  });
  await createDecision(ledger, {
    id: 'D-2026-12-11-pr2-medium',
    scope: 'medium',
    medium: 'Zenn',
    draft: null,
    kind: 'structure',
    status: 'active',
    decided_by: '著者',
    decided_at: '2026-12-11',
    source: 'draft-launch-notes',
    body: '見出しは体言止めか短い動詞句で言い切る。',
  });

  // Examples (2 active)
  await createExample(examples, {
    id: 'E-2026-12-10-pr2-global',
    scope: 'global',
    medium: null,
    draft: null,
    status: 'active',
    decided_by: '著者',
    decided_at: '2026-12-10',
    before: '設定画面から変更できるわけではないらしいのだ。',
    after: '設定画面から変更できます。',
    why: '語尾を簡潔に言い切る。',
    source: 'editor:finish',
  });
  await createExample(examples, {
    id: 'E-2026-12-11-pr2-medium',
    scope: 'medium',
    medium: 'Zenn',
    draft: null,
    status: 'active',
    decided_by: '著者',
    decided_at: '2026-12-11',
    before: '## TL;DR',
    after: '## この記事でわかること',
    why: '英語略語を避けて日本語見出しにする。',
    source: 'editor:finish',
  });

  // Suggested rules (2 pending)
  await proposeDecision(proposals, ledger, {
    slug: 'short-headings',
    proposed_by: 'review-agent',
    scope: 'global',
    draft: null,
    medium: null,
    kind: 'phrasing',
    source: 'draft-launch-notes',
    body: 'ボタンのラベルは 1 つの動詞で短く表す。',
  }, '2026-12-17');
  await proposeDecision(proposals, ledger, {
    slug: 'keep-quotes',
    proposed_by: 'review-agent',
    scope: 'medium',
    draft: null,
    medium: 'note',
    kind: 'fact-policy',
    source: 'sample#Q02',
    body: '引用の出典は段落の末尾に明記する。',
  }, '2026-12-18');

  await writeFile(configFile, JSON.stringify({
    vault: tmp,
    drafts: 'drafts',
    hygiene: { autoArchiveDoneDays: null, inactiveDraftDays: 14 },
  }, null, 2));

  const fakeGithub = async () => ({
    'example/site': [
      { url: 'https://github.com/example/site/pull/210', number: 210, state: 'open' as const, repo: 'example/site' },
    ],
  });

  const server = await createEditorServer({
    draftsRoot: drafts,
    ledgerDir: ledger,
    proposalsDir: proposals,
    port: 0,
    github: fakeGithub,
    taskNotesDir: null,
    setup: { configFile, env: { ...process.env, BRAGI_CONFIG: configFile } },
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    tmp,
    origin,
    close: async () => {
      await new Promise(resolve => server.close(resolve));
      await rm(tmp, { recursive: true, force: true });
    },
  };
}

async function auditLayout(page: Page, width: number, label: string, lang: 'ja' | 'en') {
  await expect(page.locator('.fold.is-appearing')).toHaveCount(0);
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    await Promise.allSettled(document.getAnimations().map(a => a.finished));
  });

  // 1. Zero horizontal overflow
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow, `${label}: horizontal overflow at ${width}px`).toBeLessThanOrEqual(0);

  // 2. Zero clipped sidebar / header labels
  const clipped = await page.evaluate(() => {
    const selectors = [
      '.side-label',
      '.side-search-label',
      '.side-group-head',
      '.side-group-toggle-label',
      '.dash-all-switch',
      '.mhead-title',
    ];
    const bad: string[] = [];
    for (const sel of selectors) {
      for (const el of document.querySelectorAll<HTMLElement>(sel)) {
        const st = getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden') continue;
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        if (el.scrollWidth > el.clientWidth + 1) {
          bad.push(`${sel}("${el.textContent?.trim()}") scroll=${el.scrollWidth} > client=${el.clientWidth}`);
        }
      }
    }
    return bad;
  });
  expect(clipped, `${label}: clipped labels at ${width}px`).toEqual([]);

  // 3. Zero header left/right overlap on dashboard views
  const headerOverlap = await page.evaluate(() => {
    const left = document.querySelector<HTMLElement>('.dash-head-left')?.getBoundingClientRect();
    const right = document.querySelector<HTMLElement>('.dash-head-right')?.getBoundingClientRect();
    if (!left || !right || left.width === 0 || right.width === 0) return false;
    const horiz = left.right > right.left + 1 && right.right > left.left + 1;
    const vert = left.bottom > right.top + 1 && right.bottom > left.top + 1;
    return horiz && vert;
  });
  expect(headerOverlap, `${label}: dash-head left/right overlap at ${width}px`).toBe(false);

  // 4. Zero forbidden legacy JA vocabulary anywhere visible
  if (lang === 'ja') {
    const bodyText = await page.locator('body').innerText();
    for (const bad of FORBIDDEN_JA) {
      expect(bodyText, `${label}: forbidden legacy term "${bad}" rendered`).not.toContain(bad);
    }
  }
}

test('PR 2 sidebar IA contract: unified structure, collapsible UI copy persistence, list-header All switch, zero legacy terms', async ({ page }) => {
  const fx = await makePr2Fixture();
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    // Even if stale bragi.side.library.open exists in localStorage, ライブラリ is never rendered
    await page.addInitScript(() => {
      localStorage.setItem('bragi.side.library.open', '1');
    });

    // 1. Without registered copy catalogs: 画面の文言 section is hidden completely
    await page.goto(`${fx.origin}/?lang=ja#/`);
    const side = page.locator('nav.side');
    await expect(side.getByTestId('side-search')).toContainText('原稿を検索');
    await expect(side.getByTestId('side-library-toggle')).toHaveCount(0);
    await expect(side.getByTestId('side-copy-toggle')).toHaveCount(0);
    await expect(side.locator('a[data-view="all"]')).toHaveCount(0);
    await expect(side.locator('[data-group="documents"] .side-group-head')).toHaveText('原稿');
    await expect(side.locator('a[data-view="mine"]')).toContainText('下書き');
    await expect(side.locator('a[data-view="mine"] .side-count')).toHaveText('2');
    await expect(side.locator('a[data-view="done"]')).toHaveText('完了');
    await expect(side.locator('a[data-view="done"] .side-count')).toHaveCount(0);
    await expect(side.locator('[data-group="style"] .side-group-head')).toHaveText('スタイル');
    await expect(side.locator('a[data-view="ledger"]')).toHaveText('スタイルルール');
    await expect(side.locator('a[data-view="examples"]')).toHaveText('修正例');
    await expect(side.locator('a[data-view="proposals"] .side-label')).toHaveText('ルールの提案');
    await expect(side.locator('a[data-view="proposals"] .side-badge')).toHaveText('2');
    await expect(side.locator('.side-foot a[data-view="archived"]')).toHaveText('アーカイブ');
    await expect(side.locator('.side-foot a[data-view="archived"] .side-count')).toHaveCount(0);
    await expect(side.locator('.side-foot a[data-view="settings"]')).toHaveText('設定');

    // Redundant すべての原稿 subtitle is removed from list header; #/all route remains reachable directly
    await expect(page.locator('.dash-all-switch')).toHaveCount(0);
    await page.goto(`${fx.origin}/?lang=ja#/all`);
    await expect(page.getByRole('heading', { level: 1 })).toContainText('すべての原稿');
    await page.goto(`${fx.origin}/?lang=ja#/`);

    // 2. With a registered copy catalog: 画面の文言 appears and remembers open/closed state
    await page.route('**/api/copy/catalogs', route => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        catalogs: [{ catalog_id: 'demo-app', label: 'Bragi iOS', entry_count: 42 }],
      }),
    }));
    await page.reload();
    const copyToggle = side.getByTestId('side-copy-toggle');
    await expect(copyToggle).toBeVisible();
    await expect(copyToggle).toHaveText('画面の文言');
    await expect(copyToggle).toHaveAttribute('aria-expanded', 'true');
    await expect(side.locator('a[data-copy-catalog="demo-app"]')).toContainText('Bragi iOS');
    await copyToggle.click();
    await expect(copyToggle).toHaveAttribute('aria-expanded', 'false');
    await expect(side.locator('a[data-copy-catalog="demo-app"]')).toHaveCount(0);
    expect(await page.evaluate(() => localStorage.getItem('bragi.side.copy.open'))).toBe('0');
    await page.reload();
    await expect(copyToggle).toHaveAttribute('aria-expanded', 'false');
    await copyToggle.click();
    await expect(copyToggle).toHaveAttribute('aria-expanded', 'true');
    expect(await page.evaluate(() => localStorage.getItem('bragi.side.copy.open'))).toBe('1');
  } finally {
    await fx.close();
  }
});

test('PR 2 visual matrix: 7 screens across 1440px & 390px, JA & EN, Light & Dark with zero overflow, clipping, or overlap', async ({ browser }) => {
  test.setTimeout(180_000);
  const fx = await makePr2Fixture();
  try {
    if (EVIDENCE_DIR) await mkdir(EVIDENCE_DIR, { recursive: true });

    const matrix: Array<{ lang: 'ja' | 'en'; scheme: 'light' | 'dark'; width: number; height: number; tag: string }> = [
      { lang: 'ja', scheme: 'light', width: 1440, height: 900, tag: 'ja-light-1440' },
      { lang: 'ja', scheme: 'dark', width: 1440, height: 900, tag: 'ja-dark-1440' },
      { lang: 'en', scheme: 'light', width: 1440, height: 900, tag: 'en-light-1440' },
      { lang: 'en', scheme: 'dark', width: 1440, height: 900, tag: 'en-dark-1440' },
      { lang: 'ja', scheme: 'light', width: 390, height: 844, tag: 'ja-light-390' },
      { lang: 'ja', scheme: 'dark', width: 390, height: 844, tag: 'ja-dark-390' },
      { lang: 'en', scheme: 'light', width: 390, height: 844, tag: 'en-light-390' },
      { lang: 'en', scheme: 'dark', width: 390, height: 844, tag: 'en-dark-390' },
    ];

    for (const cfg of matrix) {
      const context = await browser.newContext({ viewport: { width: cfg.width, height: cfg.height }, colorScheme: cfg.scheme });
      const page = await context.newPage();
      try {
        // Expose 1 mock UI copy catalog so the full sidebar IA (including 画面の文言 / UI copy) is rendered and visually verified
        await page.route('**/api/copy/catalogs', route => route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            catalogs: [{ catalog_id: 'sample-app', label: cfg.lang === 'ja' ? 'サンプルアプリ' : 'Sample App', entry_count: 18 }],
          }),
        }));

        const snap = async (name: string) => {
          await auditLayout(page, cfg.width, `${name}-${cfg.tag}`, cfg.lang);
          if (EVIDENCE_DIR) {
            await page.screenshot({ path: path.join(EVIDENCE_DIR, `${name}-${cfg.tag}.png`) });
          }
        };

        // 1. New sidebar + Drafts list (#/)
        await page.goto(`${fx.origin}/?lang=${cfg.lang}#/`);
        await expect(page.locator('.q-row[data-slug="draft-launch-notes"]')).toBeVisible();
        await snap('01-drafts');

        // Also verify mobile drawer open state on 390px
        if (cfg.width < 1024) {
          await page.locator('.mhead-menu').click();
          await expect(page.locator('#side-drawer')).toBeVisible();
          await snap('01b-drawer');
          await page.keyboard.press('Escape');
          await expect(page.locator('#side-drawer')).toHaveCount(0);
        }

        // 2. Done list (#/done)
        await page.goto(`${fx.origin}/?lang=${cfg.lang}#/done`);
        await expect(page.locator('.q-row[data-slug="done-release-article"]')).toBeVisible();
        await snap('02-done');

        // 3. Style rules (#/ledger)
        await page.goto(`${fx.origin}/?lang=${cfg.lang}#/ledger`);
        await expect(page.locator('tbody tr')).toHaveCount(2);
        const scopeRadios = await page.locator('.ledger-tools [role="radiogroup"] [role="radio"]').allInnerTexts();
        expect(new Set(scopeRadios).size, `03-style-rules-${cfg.tag}: duplicate scope radio labels`).toBe(scopeRadios.length);
        expect(scopeRadios).toContain(cfg.lang === 'ja' ? '共通' : 'Everywhere');
        if (cfg.width < 761) {
          const rowPad = await page.locator('.decision-table tr').first().evaluate(el => {
            const st = getComputedStyle(el);
            return { left: parseFloat(st.paddingLeft), right: parseFloat(st.paddingRight) };
          });
          expect(rowPad.left, `03-style-rules-${cfg.tag}: mobile row left padding`).toBeGreaterThanOrEqual(16);
          expect(rowPad.right, `03-style-rules-${cfg.tag}: mobile row right padding`).toBeGreaterThanOrEqual(16);
          const countBox = await page.locator('.ledger-head-count').boundingBox();
          expect(countBox?.width ?? 0, `03-style-rules-${cfg.tag}: mobile orphaned header count hidden`).toBeLessThanOrEqual(1);
        }
        await snap('03-style-rules');

        // 4. Examples (#/ledger/examples)
        await page.goto(`${fx.origin}/?lang=${cfg.lang}#/ledger/examples`);
        await expect(page.locator('article.example-card')).toHaveCount(2);
        await expect(page.getByRole('checkbox', { name: cfg.lang === 'ja' ? '無効な修正例も表示' : 'Show examples that are off' })).toBeVisible();
        await snap('04-examples');

        // 5. Suggested rules (#/proposals)
        await page.goto(`${fx.origin}/?lang=${cfg.lang}#/proposals`);
        await expect(page.locator('li.cand-row')).toHaveCount(2);
        await snap('05-proposals');

        // 6. Archive (#/archived) + search hitting archived item
        await page.goto(`${fx.origin}/?lang=${cfg.lang}#/archived`);
        await expect(page.locator('.q-row[data-slug="archived-spring-memo"]')).toBeVisible();
        await snap('06-archive');

        await page.goto(`${fx.origin}/?lang=${cfg.lang}#/`);
        if (cfg.width < 1024) {
          await page.locator('.mhead-menu').click();
          await page.locator('#side-drawer').getByTestId('side-search').click();
        } else {
          await page.getByTestId('side-search').click();
        }
        await page.getByRole('searchbox').fill('春の構成メモ');
        await expect(page.locator('.q-row[data-slug="archived-spring-memo"]')).toBeVisible();
        await snap('06b-search-archived');

        // 7. Settings (#/settings)
        await page.goto(`${fx.origin}/?lang=${cfg.lang}#/settings`);
        await expect(page.getByTestId('settings')).toBeVisible();
        await snap('07-settings');
      } finally {
        await context.close();
      }
    }
  } finally {
    await fx.close();
  }
});
