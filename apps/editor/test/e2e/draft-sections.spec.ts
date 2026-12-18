// CMS drafts list section grouping, normalization, collapse/expand, 3-way view toggle,
// localStorage persistence, search integration, and responsive light/dark layout checks.
import { test, expect, type Page } from '@playwright/test';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createEditorServer } from '../../server.mjs';

type FixtureDraft = {
  slug: string;
  title: string;
  medium: string | null;
  minutesAgo: number;
  stage?: 'awaiting-confirm' | 'writing' | 'published';
  archived?: boolean;
};

const SAMPLE_DRAFTS: FixtureDraft[] = [
  // garden.example (3) — newest overall
  { slug: 'site-workflow', title: '個人サイトと編集台帳を分けて運用する理由', medium: 'garden.example', minutesAgo: 12 },
  { slug: 'site-typography', title: '日本語ウェブの行長と余白を見直す', medium: 'GARDEN.EXAMPLE (ブログ)', minutesAgo: 95 },
  { slug: 'site-archive', title: '2026年の制作ログまとめ', medium: 'garden.example', minutesAgo: 420 },
  // Zenn (3) — mixed raw medium spelling + parenthetical note
  { slug: 'zenn-ci-speed', title: 'GitHub Actions のテストを 4 分台まで縮めた記録', medium: 'Zenn (技術記事・未公開下書き用)', minutesAgo: 25 },
  { slug: 'zenn-sqlite-fts', title: 'SQLite FTS5 でローカル全文検索を組むときの注意点', medium: 'Zenn', minutesAgo: 210 },
  { slug: 'zenn-ts-strip', title: 'Node 22 の型ストリップ実行を実案件で試した', medium: 'zenn', minutesAgo: 540 },
  // X (3) — SNS (X) + X記事 merged into one X section while keeping sub-meta detail
  { slug: 'x-post-design', title: 'UI の引き算についての短いメモ（X 単発）', medium: 'SNS (X @example_author)', minutesAgo: 40 },
  { slug: 'x-article-ai', title: 'AI エージェントと推敲の境界線をどこに引くか', medium: 'X記事 (@example_author)', minutesAgo: 150 },
  { slug: 'x-post-books', title: '今週読み返した本 3 冊（X スレッド）', medium: 'SNS (X @example_author)', minutesAgo: 310 },
  // ノート (2) — ノート + note merged
  { slug: 'note-reading', title: '活版印刷と画面の罫線についてのメモ', medium: 'ノート', minutesAgo: 65 },
  { slug: 'note-daily', title: '朝の散歩で思いついた構成案', medium: 'note', minutesAgo: 600 },
  // Other custom projects (2)
  { slug: 'lit-essay', title: '文芸ノート：短い連作の余白を読む', medium: '文芸ノート', minutesAgo: 180 },
  { slug: 'app-release', title: 'Booklog 読書記録画面の文言見直し', medium: 'Booklog', minutesAgo: 260 },
  // Unclassified (1) -> その他
  { slug: 'unclassified-memo', title: 'まだ掲載先を決めていない下書き', medium: null, minutesAgo: 720 },
  // Non-author queues so other tabs (agents / published / all / archived) are also exercised
  { slug: 'agent-guide', title: 'Vault Guide：デイリーノート運用の見直し', medium: 'Vault Guide', minutesAgo: 55, stage: 'writing' },
  { slug: 'published-verse', title: 'Short Verse：冬の朝の短い記録', medium: 'Short Verse', minutesAgo: 900, stage: 'published' },
  { slug: 'archived-zenn', title: '片付けた Zenn 下書き', medium: 'Zenn', minutesAgo: 1200, archived: true },
];

async function createDraftFixtures(root: string, nowMs: number) {
  for (const item of SAMPLE_DRAFTS) {
    const dir = path.join(root, item.slug);
    const ts = new Date(nowMs - item.minutesAgo * 60_000);
    if (item.stage === 'writing') {
      await mkdir(dir, { recursive: true });
      const brief = path.join(dir, 'brief.md');
      await writeFile(brief, `# ${item.title}\n\n作業中のメモ。\n`);
      if (item.medium) {
        await writeFile(path.join(dir, 'article.yaml'), `medium: ${JSON.stringify(item.medium)}\n`);
      }
      await utimes(brief, ts, ts);
      continue;
    }
    if (item.stage === 'published') {
      await mkdir(dir, { recursive: true });
      const brief = path.join(dir, 'brief.md');
      await writeFile(brief, `# ${item.title}\n`);
      await writeFile(path.join(dir, 'status.override.json'), JSON.stringify({ stage: 'published' }));
      if (item.medium) {
        await writeFile(path.join(dir, 'article.yaml'), `medium: ${JSON.stringify(item.medium)}\n`);
      }
      await utimes(brief, ts, ts);
      continue;
    }
    const runDir = path.join(dir, 'editor-run');
    await mkdir(path.join(runDir, '05_final'), { recursive: true });
    const target: Record<string, unknown> = {
      id: `${item.slug}-v1`,
      title: item.title,
      version: '第1稿',
      source: '05_final/draft.md',
    };
    if (item.medium !== null) target.medium = item.medium;
    await writeFile(path.join(runDir, 'editor-targets.json'), JSON.stringify({ targets: [target] }));
    const md = path.join(runDir, '05_final', 'draft.md');
    await writeFile(md, `# ${item.title}\n\n本文のテスト。\n`);
    const brief = path.join(dir, 'brief.md');
    await writeFile(brief, `# ${item.title}\n`);
    if (item.archived) {
      await writeFile(path.join(dir, 'status.override.json'), JSON.stringify({ archived: true }));
    }
    await utimes(md, ts, ts);
    await utimes(brief, ts, ts);
    await utimes(path.join(runDir, 'editor-targets.json'), ts, ts);
  }
}

async function expectNoOverflowOrClipping(page: Page, width: number, label: string) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  expect(overflow, `${label}: horizontal overflow`).toBeLessThanOrEqual(0);
  const bad = await page.evaluate(vw => {
    const out: string[] = [];
    for (const el of document.querySelectorAll('.dash-head *, .q-group-toggle, .q-group-toggle *, .q-row, .q-meta *')) {
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') continue;
      if (el.classList.contains('sr-only')) continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      if (r.right > vw + 1 || r.left < -1) {
        out.push(`${el.tagName.toLowerCase()}.${String(el.className).trim()} [${r.left.toFixed(1)}, ${r.right.toFixed(1)}]`);
      }
    }
    return out;
  }, width);
  expect(bad, `${label}: elements spill past ${width}px`).toEqual([]);
}

let tmp: string;
let server: any;
let origin: string;

test.beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'bragi-sections-e2e-'));
  const drafts = path.join(tmp, 'drafts');
  await mkdir(drafts, { recursive: true });
  await createDraftFixtures(drafts, Date.now());
  server = await createEditorServer({ draftsRoot: drafts, port: 0, github: null, taskNotesDir: null });
  origin = `http://127.0.0.1:${server.address().port}`;
});

test.afterEach(async () => {
  await new Promise(r => server.close(r));
  await rm(tmp, { recursive: true, force: true });
});

test('default 分類表示 groups normalized projects/mediums in newest-first order with quiet letterpress headings and sub-meta detail', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(origin);

  await expect(page.getByRole('heading', { level: 1 })).toHaveText(/^下書き\s*15$/);
  const sort = page.getByRole('group', { name: '並べ替え' });
  await expect(sort.getByRole('button')).toHaveText(['カテゴリ別', '更新順', '名前順']);
  await expect(sort.getByRole('button', { name: 'カテゴリ別' })).toHaveAttribute('aria-pressed', 'true');

  // Verify section order (newest updated section first) and normalized labels + counts
  const groups = page.locator('.q-group');
  const summary = await groups.evaluateAll(list => list.map(g => ({
    key: g.getAttribute('data-category'),
    name: g.querySelector('.q-group-name')?.textContent,
    count: g.querySelector('.q-group-count')?.textContent,
    slugs: [...g.querySelectorAll('.q-row')].map(r => r.getAttribute('data-slug')),
  })));

  expect(summary).toEqual([
    { key: 'site:garden.example', name: 'garden.example', count: '3', slugs: ['site-workflow', 'site-typography', 'site-archive'] },
    { key: 'zenn', name: 'Zenn', count: '3', slugs: ['zenn-ci-speed', 'zenn-sqlite-fts', 'zenn-ts-strip'] },
    { key: 'x', name: 'X', count: '3', slugs: ['x-post-design', 'x-article-ai', 'x-post-books'] },
    { key: 'custom:vault guide', name: 'Vault Guide', count: '1', slugs: ['agent-guide'] },
    { key: 'medium:note', name: 'ノート', count: '2', slugs: ['note-reading', 'note-daily'] },
    { key: 'custom:文芸ノート', name: '文芸ノート', count: '1', slugs: ['lit-essay'] },
    { key: 'custom:booklog', name: 'Booklog', count: '1', slugs: ['app-release'] },
    { key: '__other__', name: 'その他', count: '1', slugs: ['unclassified-memo'] },
  ]);

  // Plan 2 (A+C): inside grouped sections (X, Zenn), redundant medium sub-meta is omitted for 1-line density;
  // switching to flat 更新順 keeps the medium label available on rows.
  await expect(page.locator('.q-row[data-slug="x-post-design"]')).toBeVisible();
  await expect(page.locator('.q-row[data-slug="x-article-ai"]')).toBeVisible();
  await expect(page.locator('.q-row[data-slug="zenn-ci-speed"]')).toBeVisible();

  // Bragi design discipline: no top border, no left border, no box shadow on section headings or containers
  const headingStyles = await page.locator('.q-group-toggle').first().evaluate(el => {
    const s = getComputedStyle(el);
    const parent = getComputedStyle(el.closest('.q-group')!);
    return {
      borderTopWidth: s.borderTopWidth,
      borderLeftWidth: s.borderLeftWidth,
      boxShadow: s.boxShadow,
      parentBorderTop: parent.borderTopWidth,
      parentBorderLeft: parent.borderLeftWidth,
      parentShadow: parent.boxShadow,
    };
  });
  expect(headingStyles).toEqual({
    borderTopWidth: '0px',
    borderLeftWidth: '0px',
    boxShadow: 'none',
    parentBorderTop: '0px',
    parentBorderLeft: '0px',
    parentShadow: 'none',
  });
});

test('sections collapse and expand via pointer and keyboard, keeping aria-expanded accurate', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(origin);

  const zennGroup = page.locator('.q-group[data-category="zenn"]');
  const zennToggle = zennGroup.locator('.q-group-toggle');
  await expect(zennToggle).toHaveAttribute('aria-expanded', 'true');
  await expect(zennGroup.locator('.q-row')).toHaveCount(3);

  // Pointer collapse
  await zennToggle.click();
  await expect(zennToggle).toHaveAttribute('aria-expanded', 'false');
  await expect(zennGroup.locator('.q-row')).toHaveCount(0);
  // Other sections remain open
  await expect(page.locator('.q-group[data-category="site:garden.example"] .q-row')).toHaveCount(3);

  // Keyboard expand with Enter, then collapse with Space
  await zennToggle.focus();
  await page.keyboard.press('Enter');
  await expect(zennToggle).toHaveAttribute('aria-expanded', 'true');
  await expect(zennGroup.locator('.q-row')).toHaveCount(3);

  await page.keyboard.press('Space');
  await expect(zennToggle).toHaveAttribute('aria-expanded', 'false');
  await expect(zennGroup.locator('.q-row')).toHaveCount(0);
});

test('1-click switching between 分類表示 / 更新順 / 名前順 persists across reload via localStorage', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(origin);

  const sort = page.getByRole('group', { name: '並べ替え' });
  await expect(page.locator('.q-group')).toHaveCount(8);

  // Switch to 更新順
  await sort.getByRole('button', { name: '更新順' }).click();
  await expect(sort.getByRole('button', { name: '更新順' })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.q-group')).toHaveCount(0);
  const byUpdated = await page.locator('.q-row').evaluateAll(list => list.map(r => r.getAttribute('data-slug')));
  expect(byUpdated[0]).toBe('site-workflow');
  expect(byUpdated[1]).toBe('zenn-ci-speed');
  expect(byUpdated[2]).toBe('x-post-design');

  // Reload keeps 更新順
  await page.reload();
  await expect(page.getByRole('group', { name: '並べ替え' }).getByRole('button', { name: '更新順' })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.q-group')).toHaveCount(0);

  // Switch to 名前順 and reload
  await page.getByRole('group', { name: '並べ替え' }).getByRole('button', { name: '名前順' }).click();
  await expect(page.getByRole('group', { name: '並べ替え' }).getByRole('button', { name: '名前順' })).toHaveAttribute('aria-pressed', 'true');
  await page.reload();
  await expect(page.getByRole('group', { name: '並べ替え' }).getByRole('button', { name: '名前順' })).toHaveAttribute('aria-pressed', 'true');
  const titles = await page.locator('.q-row[data-waiting="author"] .q-title').allInnerTexts();
  expect(await page.evaluate(list => {
    const c = new Intl.Collator('ja', { numeric: true, sensitivity: 'base' });
    return list.every((t, i) => i === 0 || c.compare(list[i - 1], t) <= 0);
  }, titles)).toBe(true);

  // Switch back to 分類表示 and reload
  await page.getByRole('group', { name: '並べ替え' }).getByRole('button', { name: 'カテゴリ別' }).click();
  await expect(page.locator('.q-group')).toHaveCount(8);
  await page.reload();
  await expect(page.getByRole('group', { name: '並べ替え' }).getByRole('button', { name: 'カテゴリ別' })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.q-group')).toHaveCount(8);
});

test('search filter hides empty sections, updates per-section counts, handles 0 matches, and other tabs render cleanly', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(origin);

  const find = page.getByRole('searchbox', { name: '原稿を検索' });
  await find.fill('SQLite');
  await expect(page.locator('.q-group')).toHaveCount(1);
  await expect(page.locator('.q-group[data-category="zenn"] .q-group-count')).toHaveText('1');
  await expect(page.locator('.dash-find-count')).toHaveText('17 件中 1 件');

  // Searching by normalized category/medium name narrows to matching section
  await find.fill('note');
  await expect(page.locator('.q-group')).toHaveCount(1);
  await expect(page.locator('.q-group[data-category="medium:note"] .q-group-count')).toHaveText('2');

  // Zero-match empty state + reset
  await find.fill('存在しないキーワードxyz');
  await expect(page.locator('.q-group')).toHaveCount(0);
  await expect(page.locator('.dash-nomatch')).toContainText('条件に合う原稿はありません。');
  await page.getByRole('button', { name: '絞り込みを解除' }).click();
  await expect(page.locator('.q-group')).toHaveCount(8);

  // Other CMS tabs render cleanly with grouped sections and no errors (including legacy redirects)
  for (const [hash, expectedCategory] of [
    ['#/agents', 'custom:vault guide'],
    ['#/done', 'custom:short verse'],
    ['#/published', 'custom:short verse'],
    ['#/all', 'site:garden.example'],
    ['#/archived', 'zenn'],
  ] as const) {
    await page.goto(`${origin}/${hash}`);
    await expect(page.locator(`.q-group[data-category="${expectedCategory}"]`)).toBeVisible();
  }
});

test('responsive light & dark screenshots across 390px, 768px, and 1440px with no overflow or clipping', async ({ page }) => {
  const shotDir = process.env.BRAGI_ITEM181_SCREENSHOT_DIR;
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    for (const [width, height] of [[1440, 900], [768, 1024], [390, 844]] as const) {
      await page.setViewportSize({ width, height });
      await page.goto(origin);
      await expect(page.locator('.q-group')).toHaveCount(8);
      // Wait for animations to settle before inspecting geometry / capturing screenshot
      await page.evaluate(() => Promise.all(document.getAnimations().map(a => a.finished.catch(() => null))));
      await expectNoOverflowOrClipping(page, width, `${scheme}-${width}`);
      if (shotDir) {
        await mkdir(shotDir, { recursive: true });
        await page.screenshot({ path: path.join(shotDir, `list-sections-${scheme}-${width}.png`), fullPage: false });
      }
    }
  }
});
