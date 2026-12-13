// Unified Plan A SVG icon system (21 icons, 1.25px stroke) across sidebar, list sections,
// editor topbar, and decision ledger, plus 390/768/1440px light/dark visual regression audit.
import { test, expect, type Page } from '@playwright/test';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDecision } from '@wle/core';
import { createEditorServer } from '../../server.mjs';

type FixtureDraft = {
  slug: string;
  title: string;
  medium: string | null;
  minutesAgo: number;
  stage?: 'awaiting-confirm' | 'writing' | 'published';
  archived?: boolean;
};

const DRAFTS: FixtureDraft[] = [
  { slug: 'site-copy', title: 'garden.example 全ページ改稿コピー v4', medium: 'garden.example', minutesAgo: 10 },
  { slug: 'zenn-article', title: 'Zenn本編：静的解析とローカル編集ワークフロー', medium: 'Zenn (技術記事)', minutesAgo: 25 },
  { slug: 'sns-thread', title: 'UI の引き算についての短いスレッド', medium: 'SNS (X @example_author)', minutesAgo: 40 },
  { slug: 'note-essay', title: '活版印刷と画面の罫線についてのメモ', medium: 'ノート', minutesAgo: 60 },
  { slug: 'poetry-piece', title: '文芸ノート：冬の朝の余白を読む', medium: '文芸ノート', minutesAgo: 80 },
  { slug: 'unknown-proj', title: 'Booklog 読書記録の設計メモ', medium: 'Booklog', minutesAgo: 100 },
  { slug: 'agent-draft', title: 'エージェント推敲中の記事', medium: 'Zenn', minutesAgo: 120, stage: 'writing' },
  { slug: 'pub-draft', title: '公開済みの記録', medium: 'garden.example', minutesAgo: 180, stage: 'published' },
  { slug: 'arch-draft', title: '片付けた古いメモ', medium: 'note', minutesAgo: 240, archived: true },
];

async function seedDrafts(root: string, nowMs: number) {
  for (const item of DRAFTS) {
    const dir = path.join(root, item.slug);
    const ts = new Date(nowMs - item.minutesAgo * 60_000);
    if (item.stage === 'writing') {
      await mkdir(dir, { recursive: true });
      const brief = path.join(dir, 'brief.md');
      await writeFile(brief, `# ${item.title}\n\n作業中。\n`);
      if (item.medium) await writeFile(path.join(dir, 'article.yaml'), `medium: ${JSON.stringify(item.medium)}\n`);
      await utimes(brief, ts, ts);
      continue;
    }
    if (item.stage === 'published') {
      await mkdir(dir, { recursive: true });
      const brief = path.join(dir, 'brief.md');
      await writeFile(brief, `# ${item.title}\n`);
      await writeFile(path.join(dir, 'status.override.json'), JSON.stringify({ stage: 'published' }));
      if (item.medium) await writeFile(path.join(dir, 'article.yaml'), `medium: ${JSON.stringify(item.medium)}\n`);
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
    await writeFile(md, `# ${item.title}\n\n静かな紙面で推敲するための本文テキストです。\n\n二つ目の段落でリズムを確かめます。\n`);
    const brief = path.join(dir, 'brief.md');
    await writeFile(brief, `# ${item.title}\n`);
    if (item.archived) await writeFile(path.join(dir, 'status.override.json'), JSON.stringify({ archived: true }));
    await utimes(md, ts, ts);
    await utimes(brief, ts, ts);
  }
}

async function seedLedger(dir: string) {
  const base = {
    status: 'active' as const,
    decided_by: '著者',
    decided_at: '2026-12-10',
    source: 'synthetic#Q01',
  };
  await createDecision(dir, {
    ...base,
    id: 'D-2026-12-10-draft',
    scope: 'draft',
    medium: null,
    draft: 'poetry-piece',
    kind: 'fact',
    body: '初版の収録数は一次資料で確定できる範囲だけを書く。\n\n**なぜ**：推測を事実として残さないため。',
  });
  await createDecision(dir, {
    ...base,
    id: 'D-2026-12-10-medium',
    scope: 'medium',
    medium: '文芸ノート',
    draft: null,
    kind: 'fact-policy',
    body: '根拠表にない心情・評価・因果は書かない。\n\n**なぜ**：根拠なく事実のように書かないため。',
  });
  await createDecision(dir, {
    ...base,
    id: 'D-2026-12-10-global',
    scope: 'global',
    medium: null,
    draft: null,
    kind: 'phrasing',
    body: 'Markdown は「マークダウンファイル」と表記する。\n\n**なぜ**：想定読者にとって平易な日本語にするため。',
  });
}

async function assertPlanAIcons(page: Page, selector: string) {
  const icons = await page.locator(selector).evaluateAll(list =>
    list.map(el => ({
      name: el.getAttribute('data-icon'),
      viewBox: el.getAttribute('viewBox'),
      strokeWidth: el.getAttribute('stroke-width'),
      fill: el.getAttribute('fill'),
      stroke: el.getAttribute('stroke'),
      ariaHidden: el.getAttribute('aria-hidden'),
    })),
  );
  expect(icons.length).toBeGreaterThan(0);
  for (const ic of icons) {
    expect(ic.viewBox, `${ic.name}: viewBox`).toBe('0 0 16 16');
    expect(ic.strokeWidth, `${ic.name}: stroke-width`).toBe('1.25');
    expect(ic.fill, `${ic.name}: fill`).toBe('none');
    expect(ic.stroke, `${ic.name}: stroke`).toBe('currentColor');
    expect(ic.ariaHidden, `${ic.name}: aria-hidden`).toBe('true');
  }
}

async function assertNoOverflow(page: Page, width: number, label: string) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  expect(overflow, `${label}: horizontal overflow at ${width}px`).toBeLessThanOrEqual(0);
}

let tmp: string;
let server: any;
let origin: string;

test.beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'bragi-icons-e2e-'));
  const drafts = path.join(tmp, 'drafts');
  const ledger = path.join(tmp, 'ledger');
  await mkdir(drafts, { recursive: true });
  await mkdir(ledger, { recursive: true });
  await seedDrafts(drafts, Date.now());
  await seedLedger(ledger);
  server = await createEditorServer({
    draftsRoot: drafts,
    ledgerDir: ledger,
    port: 0,
    github: null,
    taskNotesDir: null,
  });
  origin = `http://127.0.0.1:${server.address().port}`;
});

test.afterEach(async () => {
  await new Promise(r => server.close(r));
  await rm(tmp, { recursive: true, force: true });
});

test('sidebar, list sections, editor topbar, and decision ledger render unified Plan A icons without visual slop', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(origin);
  await expect(page.locator('.q-group')).toHaveCount(6);

  // 1. Sidebar icons: every nav item has a 1.25px Plan A icon, active item uses --accent-text
  const sideIcons = await page.locator('.shell-frame > nav.side a.side-item').evaluateAll(links =>
    links.map(a => ({
      view: a.getAttribute('data-view') ?? a.getAttribute('href'),
      current: a.getAttribute('aria-current'),
      icon: a.querySelector('.bragi-icon')?.getAttribute('data-icon') ?? null,
      iconColor: a.querySelector('.bragi-icon') ? getComputedStyle(a.querySelector('.bragi-icon')!).color : null,
    })),
  );
  expect(sideIcons.map(s => [s.view, s.icon])).toEqual([
    ['mine', 'my-turn'],
    ['agents', 'agent-ci'],
    ['published', 'published'],
    ['all', 'all-drafts'],
    ['proposals', 'proposals'],
    ['ledger', 'ledger'],
    ['/#/copy-demo', 'ui-copy'],
    ['archived', 'archived'],
    ['settings', 'settings'],
  ]);
  expect(sideIcons[0].current).toBe('page');
  expect(sideIcons[0].iconColor).not.toBe(sideIcons[1].iconColor);
  await assertPlanAIcons(page, '.shell-frame > nav.side .bragi-icon');

  // 2. List heading & category section headings
  await expect(page.locator('.dash-view-title .bragi-icon')).toHaveAttribute('data-icon', 'my-turn');
  const sectionIcons = await page.locator('.q-group').evaluateAll(groups =>
    groups.map(g => {
      const btn = g.querySelector('.q-group-toggle')!;
      const icon = g.querySelector('.q-group-icon')!;
      const s = getComputedStyle(btn);
      return {
        key: g.getAttribute('data-category'),
        icon: icon.getAttribute('data-icon'),
        borderTop: s.borderTopWidth,
        borderLeft: s.borderLeftWidth,
        shadow: s.boxShadow,
        bgImage: s.backgroundImage,
      };
    }),
  );
  expect(sectionIcons.map(s => [s.key, s.icon])).toEqual([
    ['site:garden.example', 'ch-site'],
    ['zenn', 'ch-zenn'],
    ['x', 'ch-sns'],
    ['medium:note', 'ch-note'],
    ['custom:文芸ノート', 'ch-poetry'],
    ['custom:booklog', 'all-drafts'],
  ]);
  for (const s of sectionIcons) {
    expect(s.borderTop).toBe('0px');
    expect(s.borderLeft).toBe('0px');
    expect(s.shadow).toBe('none');
    expect(s.bgImage).toBe('none');
  }
  await assertPlanAIcons(page, 'main.dash .bragi-icon');

  // 3. Editor topbar (open garden.example draft)
  await page.locator('.q-row[data-slug="site-copy"] a.open').click();
  await expect(page.locator('.ProseMirror')).toBeVisible();
  await expect(page.locator('.top .doc-medium .bragi-icon')).toHaveAttribute('data-icon', 'ch-site');
  await expect(page.locator('.top .source-toggle .bragi-icon')).toHaveAttribute('data-icon', 'editor-source');
  await expect(page.locator('.top .finish-primary .bragi-icon')).toHaveAttribute('data-icon', 'editor-done');
  // Brand mark ThreeStrings inside judgments chip stays intact (not replaced by .bragi-icon)
  await expect(page.locator('.top .judgments-chip .bragi-icon')).toHaveCount(0);
  await assertPlanAIcons(page, '.top .bragi-icon');

  // 4. Decision ledger tabs + scope column
  await page.goto(`${origin}/#/ledger`);
  await expect(page.locator('tbody tr')).toHaveCount(3);
  await expect(page.locator('#ledger-view-rules .bragi-icon')).toHaveAttribute('data-icon', 'ledger');
  await expect(page.locator('#ledger-view-examples .bragi-icon')).toHaveAttribute('data-icon', 'editor-source');
  await expect(page.locator('tr[data-scope="draft"] .cell-scope-icon')).toHaveAttribute('data-icon', 'ch-note');
  await expect(page.locator('tr[data-scope="medium"] .cell-scope-icon')).toHaveAttribute('data-icon', 'ch-poetry');
  await expect(page.locator('tr[data-scope="global"] .cell-scope-icon')).toHaveAttribute('data-icon', 'ch-site');
  await assertPlanAIcons(page, 'main.ledger .bragi-icon');
});

test('responsive 390 / 768 / 1440px in light and dark modes have zero overflow across list, editor, and ledger', async ({ page }) => {
  const evidenceDir = process.env.BRAGI_EVIDENCE_DIR;
  if (evidenceDir) await mkdir(evidenceDir, { recursive: true });

  const viewports = [
    { width: 1440, height: 900 },
    { width: 768, height: 1024 },
    { width: 390, height: 844 },
  ] as const;

  const settle = () => page.evaluate(async () => {
    await document.fonts.ready;
    const finite = document.getAnimations().filter(a => a.effect?.getComputedTiming().iterations !== Infinity);
    await Promise.race([
      Promise.all(finite.map(a => a.finished.catch(() => null))),
      new Promise(resolve => setTimeout(resolve, 250)),
    ]);
  });

  // Discover editor URL once
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(origin);
  const editorHref = await page.locator('.q-row[data-slug="site-copy"] a.open').getAttribute('href');
  expect(editorHref).toBeTruthy();

  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    for (const vp of viewports) {
      await page.setViewportSize(vp);

      // List view
      await page.goto(origin);
      await expect(page.locator('.q-group').first()).toBeVisible();
      await settle();
      await assertNoOverflow(page, vp.width, `list-${scheme}`);
      if (evidenceDir) {
        await page.screenshot({ path: path.join(evidenceDir, `list-${vp.width}-${scheme}.png`) });
      }

      // Editor view
      await page.goto(`${origin}${editorHref}`);
      await expect(page.locator('.ProseMirror')).toBeVisible();
      await settle();
      await assertNoOverflow(page, vp.width, `editor-${scheme}`);
      if (evidenceDir) {
        await page.screenshot({ path: path.join(evidenceDir, `editor-${vp.width}-${scheme}.png`) });
      }

      // Ledger view
      await page.goto(`${origin}/#/ledger`);
      await expect(page.locator('tbody tr')).toHaveCount(3);
      await settle();
      await assertNoOverflow(page, vp.width, `ledger-${scheme}`);
      if (evidenceDir) {
        await page.screenshot({ path: path.join(evidenceDir, `ledger-${vp.width}-${scheme}.png`) });
      }
    }
  }
});
