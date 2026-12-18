// Brand Book 1 & 4 + Design Polish PR 5 (P1-8, P1-27, P1-31, P1-32, P2-8):
// Obsidian black (`background: var(--accent)`) is reserved for at most ONE primary action per screen
// (Settings has no primary CTA of its own; in a plain folder the one black is the sidebar's 新しく書く). Segmented controls across Dashboard, Finish,
// Ledger (add example), and Settings share the 2px-radius flat track with a 1px ink-bordered
// selected tile instead of black fills or 999px pills.
import { test as base, expect, type Page } from '@playwright/test';
import { chmod, cp, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDecision, deriveCatalogId, openStore, proposeDecision, sha256Hex, upsertCopyShot, workspaceKeyFor } from '@wle/core';
// @ts-expect-error a plain .mjs module without types
import { createEditorServer } from '../../server.mjs';
import { testSecrets } from '../fixtures/secret-store.mjs';

const ARTICLE = '# 終電の設計\n\n駅の時刻表を眺めていると、最後の行だけが妙に重く見える。\n\n終電の時刻は、始発から順に積み上げて決めるわけではないらしい。\n';
const DISTILL_ANSWER = {
  candidates: [
    { scope: 'medium', kind: 'phrasing', rule: '伝聞の「らしい」で言い切りを避けない。', why: '文末を言い切りに直していた。', evidence: ['E00'] },
    { scope: 'global', kind: 'phrasing', rule: '段落の最後は短い言い切りで閉じる。', why: '結語を簡潔にしていた。', evidence: ['E00'] },
  ],
  recurrence: [],
};

// Minimal valid 1x1 PNG bytes (used to register synthetic Light/Dark screenshots in single-black-cta without real app shots)
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

type AppHandle = {
  origin: string;
  editorBase: string;
  copyCatalogId: string;
  copySpreadCatalogId: string;
  close: () => Promise<void>;
};

async function startFixture(): Promise<AppHandle> {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-single-black-')));
  const vault = path.join(tmp, 'ノート');
  await mkdir(path.join(vault, '記事'), { recursive: true });
  await mkdir(path.join(vault, '下書き'), { recursive: true });
  await mkdir(path.join(vault, '.obsidian'), { recursive: true });

  await writeFile(path.join(vault, '記事', 'shuuden.md'), ARTICLE);
  for (let i = 1; i <= 8; i++) {
    const dir = i % 2 === 0 ? '記事' : '下書き';
    await writeFile(path.join(vault, dir, `draft-${i}.md`), `# 下書き ${i}\n\n本文のサンプル ${i}。\n`);
  }

  const bin = path.join(tmp, 'bin');
  await mkdir(bin, { recursive: true });
  await writeFile(path.join(bin, 'claude'), '#!/bin/sh\n');
  await chmod(path.join(bin, 'claude'), 0o755);

  const led = path.join(vault, '.bragi', 'ledger');
  const proposals = path.join(vault, '.bragi', 'proposals');
  await mkdir(led, { recursive: true });
  await mkdir(proposals, { recursive: true });
  await createDecision(led, {
    id: 'D-2026-11-16-pages-q01',
    scope: 'global',
    kind: 'phrasing',
    status: 'active',
    decided_by: '著者',
    decided_at: '2026-11-16',
    source: 'synthetic',
    body: 'ページ番号を本文に書かない。',
  });
  await proposeDecision(proposals, led, {
    slug: 'cand-01',
    proposed_by: 'e2e-agent',
    scope: 'global',
    kind: 'phrasing',
    source: 'synthetic#Q01',
    body: '抽象名詞だけで文を閉じない。',
  }, '2026-12-08');

  const configFile = path.join(tmp, 'app', 'bragi.config.json');
  const scope = { kind: 'obsidian', folders: ['記事', '下書き'] };
  await mkdir(path.dirname(configFile), { recursive: true });
  await writeFile(configFile, JSON.stringify({
    layout: 'plain',
    vault,
    drafts: '.bragi/runs',
    ledger: '.bragi/ledger',
    proposals: '.bragi/proposals',
    agent: 'claude',
    scope,
  }));
  const env = { PATH: bin, APPDATA: path.join(tmp, 'AppData'), BRAGI_AGENT: 'claude' };
  const setup = { configFile, home: tmp, env, secrets: testSecrets(), lookup: { home: tmp, systemDirs: [] } };

  const copyRepo = path.join(tmp, 'copy-repo');
  await mkdir(path.join(copyRepo, 'App'), { recursive: true });
  await mkdir(path.join(copyRepo, 'docs', 'copy-shots'), { recursive: true });
  await cp(
    path.resolve(import.meta.dirname, '../../../../packages/store/test/fixtures/copy/sample-app.xcstrings'),
    path.join(copyRepo, 'App', 'Localizable.xcstrings'),
  );
  await cp(
    path.resolve(import.meta.dirname, '../../../../packages/store/test/fixtures/copy/sample-app.xcstrings'),
    path.join(copyRepo, 'App', 'Spread.xcstrings'),
  );
  await writeFile(path.join(copyRepo, 'docs', 'copy-shots', 'settings@ja-light.png'), TINY_PNG);
  await writeFile(path.join(copyRepo, 'docs', 'copy-shots', 'settings@ja-dark.png'), TINY_PNG);
  const copyCatalogId = deriveCatalogId('sample-app', 'App/Localizable.xcstrings');
  const copySpreadCatalogId = deriveCatalogId('sample-spread', 'App/Spread.xcstrings');
  const copySources = [
    {
      id: 'sample-app',
      label: 'サンプル アプリ',
      adapter: 'xcstrings',
      repo: copyRepo,
      files: ['App/Localizable.xcstrings'],
      locales: ['ja', 'en'],
    },
    {
      id: 'sample-spread',
      label: '見開き サンプル',
      adapter: 'xcstrings',
      repo: copyRepo,
      files: ['App/Spread.xcstrings'],
      screenshots: 'docs/copy-shots',
      locales: ['ja', 'en'],
    },
  ];

  const server = await createEditorServer({
    port: 0,
    desktopToken: null,
    webhookUrl: undefined,
    github: null,
    taskNotesDir: null,
    draftsRoot: path.join(vault, '.bragi', 'runs'),
    ledgerDir: led,
    proposalsDir: proposals,
    plainRoot: vault,
    storeDir: path.join(tmp, 'state'),
    copyWorktreeBaseDir: path.join(tmp, 'worktrees'),
    scope,
    setup,
    copySources,
    distill: async () => JSON.stringify(DISTILL_ANSWER),
  });
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  // Edit one draft via API so both the Dashboard status filter and the Finish screen with 2 distilled candidates are active.
  const dash = await (await fetch(`${origin}/api/dashboard`)).json();
  const target = dash.drafts.find((d: { title: string }) => d.title === '終電の設計');
  const run = target.editorRuns[0];
  const editorBase = `${origin}/r/${run.key}`;
  const targetsRes = await (await fetch(`${editorBase}/api/targets`)).json();
  const targetId = targetsRes[0].id;
  const stateRes = await (await fetch(`${editorBase}/api/drafts/${encodeURIComponent(targetId)}`)).json();
  const edited = ARTICLE.replace('決めるわけではないらしい。', '決めるわけではない。');
  const put = await fetch(`${editorBase}/api/drafts/${encodeURIComponent(targetId)}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({ state: { markdown: edited, notes: [] }, baseRevision: stateRes.revision }),
  });
  if (put.status !== 200) throw new Error(`PUT failed: ${put.status}`);

  // Register synthetic Light/Dark shots + one anchored entry on copySpreadCatalogId for Direction B checks.
  const spreadCatRes = await (await fetch(`${origin}/api/copy/catalogs/${copySpreadCatalogId}`)).json();
  const wsKey = workspaceKeyFor(vault);
  const lightShotSha = sha256Hex(TINY_PNG);
  const lightShotId = `shot_${lightShotSha.slice(0, 16)}`;
  const darkShotId = `shot_${sha256Hex(Buffer.concat([TINY_PNG, Buffer.from('d')])).slice(0, 16)}`;
  const store = openStore({ stateDir: path.join(tmp, 'state'), workspaceKey: wsKey });
  try {
    upsertCopyShot(store, {
      shot_id: lightShotId,
      catalog_id: copySpreadCatalogId,
      origin: 'repo',
      rel_path: 'settings@ja-light.png',
      mime: 'image/png',
      byte_size: TINY_PNG.byteLength,
      sha256: lightShotSha,
    });
    // darkShot intentionally reuses the 1x1 TINY_PNG bytes (same sha256) with a distinct shot_id
    // so Light/Dark variant resolution is exercised without shipping extra binary fixtures.
    upsertCopyShot(store, {
      shot_id: darkShotId,
      catalog_id: copySpreadCatalogId,
      origin: 'repo',
      rel_path: 'settings@ja-dark.png',
      mime: 'image/png',
      byte_size: TINY_PNG.byteLength,
      sha256: lightShotSha,
    });
  } finally {
    store.close();
  }
  const spreadEntry = spreadCatRes.catalog.entries.find((e: { label: string }) => e.label === 'Theme');
  const metaPut = await fetch(`${origin}/api/copy/catalogs/${copySpreadCatalogId}/meta/${spreadEntry.id}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({
      group_id: '設定:表示',
      shot_id: lightShotId,
      shot_rect_json: JSON.stringify({
        [lightShotId]: { rect: [0.1, 0.2, 0.4, 0.08], fill: [0.4, 0] },
        [darkShotId]: { rect: [0.1, 0.2, 0.4, 0.08], fill: [0.4, 0] },
      }),
    }),
  });
  if (metaPut.status !== 200) throw new Error(`spreadEntry meta PUT failed: ${metaPut.status}`);

  return {
    origin,
    editorBase,
    copyCatalogId,
    copySpreadCatalogId,
    close: async () => {
      await new Promise<void>(resolve => server.close(() => resolve()));
      await rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    },
  };
}

const resolveTokenBg = (page: Page, token: string) =>
  page.evaluate(varName => {
    const probe = document.createElement('i');
    probe.style.background = `var(${varName})`;
    document.body.append(probe);
    const color = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return color;
  }, token);

/** Returns every visible page-content element whose computed backgroundColor equals `--accent`. */
async function visibleAccentElements(page: Page) {
  return page.evaluate(() => {
    const probe = document.createElement('i');
    probe.style.background = 'var(--accent)';
    document.body.append(probe);
    const accent = getComputedStyle(probe).backgroundColor;
    probe.remove();

    const isClippedHidden = (el: Element) => {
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

    const hits: { selector: string; text: string; bg: string }[] = [];
    for (const el of document.querySelectorAll('body *')) {
      // Direction B's obsidian mastheads (the list's masthead, the narrow header, the editor's bar, and the copy proof bar)
      // use --masthead/--on-masthead (which share hex values with --accent in light or dark mode), and the 16px circular radio dot uses --border-strong.
      if (el.closest('header.shell-masthead, header.mhead, header.cp-mast, header.cp-mhead') || el.matches('header.top, .settings-radio')) continue;
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) continue;
      if (isClippedHidden(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      if (style.backgroundColor === accent) {
        const cls = typeof (el as HTMLElement).className === 'string'
          ? (el as HTMLElement).className.trim().split(/\s+/).filter(Boolean).map(c => `.${c}`).join('')
          : '';
        hits.push({
          selector: `${el.tagName.toLowerCase()}${cls}`,
          text: (el.textContent ?? '').trim().slice(0, 40),
          bg: style.backgroundColor,
        });
      }
    }
    return { accent, hits };
  });
}

const settled = async (page: Page) => {
  await expect.poll(() => page.locator('.fold.is-opening, .fold.is-closing, .fold.is-appearing').count()).toBe(0);
  await page.evaluate(() => Promise.all(document.getAnimations().map(a => a.finished.catch(() => null))));
};

const maybeShot = async (page: Page, name: string) => {
  const dir = process.env.BRAGI_EVIDENCE_DIR;
  if (!dir) return;
  await mkdir(dir, { recursive: true });
  await page.screenshot({ path: path.join(dir, `${name}.png`), fullPage: true });
};

const noOverflow = async (page: Page, label: string) => {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), `${label}: horizontal overflow`).toBeLessThanOrEqual(0);
};

const assertFramedSegment = async (page: Page, thumbSelector: string, activeBtnSelector: string) => {
  const borderStrong = await resolveTokenBg(page, '--border-strong');
  const surface = await resolveTokenBg(page, '--surface');
  const inkStrong = await resolveTokenBg(page, '--ink-strong');
  const thumb = page.locator(thumbSelector).first();
  await expect(thumb).toBeVisible();
  const thumbStyle = await thumb.evaluate(el => {
    const s = getComputedStyle(el);
    return { bg: s.backgroundColor, borderColor: s.borderTopColor, borderWidth: s.borderTopWidth, radius: parseFloat(s.borderRadius) };
  });
  expect(thumbStyle.bg).toBe(surface);
  expect(thumbStyle.borderColor).toBe(borderStrong);
  expect(thumbStyle.borderWidth).toBe('1px');
  expect(thumbStyle.radius).toBeLessThanOrEqual(2);

  const btn = page.locator(activeBtnSelector).first();
  const btnStyle = await btn.evaluate(el => {
    const s = getComputedStyle(el);
    return { color: s.color, weight: Number(s.fontWeight) };
  });
  expect(btnStyle.color).toBe(inkStrong);
  expect(btnStyle.weight).toBeGreaterThanOrEqual(500);
};

const test = base.extend<{ app: AppHandle }>({
  app: async ({}, use) => {
    const handle = await startFixture();
    try {
      await use(handle);
    } finally {
      await handle.close();
    }
  },
});

for (const scheme of ['light', 'dark'] as const) {
  test.describe(`single-black invariant (${scheme})`, () => {
    test('dashboard and 採否待ち (P1-8 & P2-8): <= 1 black element on the list, none on the 採否待ち view', async ({ page, app }) => {
      await page.emulateMedia({ colorScheme: scheme });
      for (const vp of [{ width: 1440, height: 900 }, { width: 390, height: 844 }] as const) {
        await page.setViewportSize(vp);
        await page.goto(`${app.origin}/?lang=ja`);

        await expect(page.getByRole('heading', { level: 1, name: /^下書き/ })).toBeVisible();
        await settled(page);

        const { hits } = await visibleAccentElements(page);
        expect(hits.length, `Dashboard (${scheme} ${vp.width}) visible --accent elements: ${JSON.stringify(hits)}`).toBeLessThanOrEqual(1);
        // The one black is the first-step card's button while it is open, and otherwise the plain sidebar's 新しく書く.
        const orientShown = await page.locator('.dash-orient-open').isVisible();
        if (hits.length === 1) expect(hits[0].selector).toContain(orientShown ? 'dash-orient-open' : 'side-new');
        await noOverflow(page, `dashboard ${scheme} ${vp.width}`);
        // The list carries no candidates band any more.
        await expect(page.locator('.cand-row')).toHaveCount(0);
        await maybeShot(page, `dashboard-${scheme}-${vp.width}`);

        // Plan C 採否待ち: 採る A in the detail pane is the single obsidian primary; 新しく書く steps down to outline.
        await page.goto(`${app.origin}/?lang=ja#/proposals`);
        await expect(page.locator('.cand-view li.cand-row').first()).toBeVisible();
        await settled(page);
        const pending = await visibleAccentElements(page);
        expect(pending.hits.length, `採否待ち (${scheme} ${vp.width}) visible --accent elements: ${JSON.stringify(pending.hits)}`).toBeLessThanOrEqual(1);
        if (pending.hits.length === 1) expect(pending.hits[0].selector).toContain('cand-adopt');
        await noOverflow(page, `proposals ${scheme} ${vp.width}`);
        await maybeShot(page, `proposals-${scheme}-${vp.width}`);
      }
    });

    test('finish screen (P1-27): <= 1 black element even with 2 judgment scope pickers and SaveAsExample open', async ({ page, app }) => {
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(`${app.editorBase}/?lang=ja`);
      await page.locator('header.top').getByRole('button', { name: '編集を完了' }).click();
      await page.locator('dialog[open]').getByRole('button', { name: '編集を完了' }).click();
      await expect(page.getByRole('heading', { name: '編集が完了しました' })).toBeVisible();
      await expect(page.locator('article.judgment')).toHaveCount(2);
      await expect(page.locator('.completion .btn-primary')).toBeVisible();
      await settled(page);

      for (const vp of [{ width: 1440, height: 900 }, { width: 390, height: 844 }] as const) {
        await page.setViewportSize(vp);
        await settled(page);
        const finish = await visibleAccentElements(page);
        expect(finish.hits.length, `Finish (${scheme} ${vp.width}) visible --accent elements: ${JSON.stringify(finish.hits)}`).toBeLessThanOrEqual(1);
        expect(finish.hits).toHaveLength(1);
        expect(finish.hits[0]?.selector).toContain('btn-primary');
        await assertFramedSegment(page, '.judgment-scope-thumb', '.judgment-scope button.is-on');
        await noOverflow(page, `finish ${scheme} ${vp.width}`);
        await maybeShot(page, `finish-${scheme}-${vp.width}`);
      }

      await page.setViewportSize({ width: 1440, height: 900 });
      const saveTrigger = page.getByRole('button', { name: '修正例に追加' }).first();
      await expect(saveTrigger).toBeVisible();
      await saveTrigger.click();
      await expect(page.locator('.completion .example-scope')).toBeVisible();
      await settled(page);

      const withSave = await visibleAccentElements(page);
      expect(withSave.hits.length, `Finish + SaveAsExample (${scheme}) visible --accent elements: ${JSON.stringify(withSave.hits)}`).toBeLessThanOrEqual(1);
      expect(withSave.hits).toHaveLength(1);
      expect(withSave.hits[0]?.selector).toContain('btn-primary');
      await assertFramedSegment(page, '.completion .example-scope-thumb', '.completion .example-scope button.is-on');
    });

    test('ledger add-example form (P1-31 & P2-8): <= 1 black element (keep CTA only), and no candidates on the ledger', async ({ page, app }) => {
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width: 1440, height: 900 });

      await page.goto(`${app.origin}/?lang=ja#/ledger`);
      await expect(page.getByRole('heading', { level: 1, name: 'スタイルルール' })).toBeVisible();
      await expect(page.locator('.cand-row')).toHaveCount(0);

      await page.goto(`${app.origin}/?lang=ja#/ledger/examples`);
      await page.locator('.example-add-trigger').first().click();
      await expect(page.locator('form.example-add')).toBeVisible();
      await expect(page.locator('.example-scope')).toBeVisible();
      await settled(page);

      for (const vp of [{ width: 1440, height: 900 }, { width: 390, height: 844 }] as const) {
        await page.setViewportSize(vp);
        await settled(page);
        const { hits } = await visibleAccentElements(page);
        expect(hits.length, `Ledger add form (${scheme} ${vp.width}) visible --accent elements: ${JSON.stringify(hits)}`).toBeLessThanOrEqual(1);
        expect(hits).toHaveLength(1);
        expect(hits[0]?.selector).toContain('btn-primary');
        await assertFramedSegment(page, 'form.example-add .example-scope-thumb', 'form.example-add .example-scope button.is-on');
        await noOverflow(page, `ledger ${scheme} ${vp.width}`);
        await maybeShot(page, `ledger-${scheme}-${vp.width}`);
      }
    });

    test('settings (P1-32): no black of its own across language and theme segments', async ({ page, app }) => {
      await page.emulateMedia({ colorScheme: scheme });
      for (const vp of [{ width: 1440, height: 900 }, { width: 390, height: 844 }] as const) {
        await page.setViewportSize(vp);
        await page.goto(`${app.origin}/?lang=ja#/settings`);
        await expect(page.getByRole('heading', { level: 1, name: '設定' })).toBeVisible();
        await expect(page.locator('.settings-segments')).toHaveCount(4);
        await settled(page);

        // Settings has no primary of its own; the one black is the plain sidebar's 新しく書く (hidden in the drawer at 390).
        const { hits } = await visibleAccentElements(page);
        expect(hits.map(h => h.selector), `Settings (${scheme} ${vp.width}) visible --accent elements`).toEqual(vp.width < 1024 ? [] : ['button.side-new']);
        await assertFramedSegment(page, '[data-section="language"] .settings-thumb', '[data-section="language"] .settings-segments button.on');
        await assertFramedSegment(page, '[data-section="theme"] .settings-thumb', '[data-section="theme"] .settings-segments button.on');
        await noOverflow(page, `settings ${scheme} ${vp.width}`);
        await maybeShot(page, `settings-${scheme}-${vp.width}`);
      }
    });

    test('copy proof sheet: <= 1 primary CTA across 1440/390, 0 while confirm sheet is open, no overflow', async ({ page, app }) => {
      await page.emulateMedia({ colorScheme: scheme });
      const countCopyPrimaries = async () => {
        const accent = await visibleAccentElements(page);
        const mastPaperPrimary = await page.evaluate(() => {
          const btn = document.querySelector<HTMLButtonElement>('header.cp-mast .cp-mast-primary');
          if (!btn || btn.disabled) return 0;
          const s = getComputedStyle(btn);
          const r = btn.getBoundingClientRect();
          if (s.display === 'none' || s.visibility === 'hidden' || r.width <= 0 || r.height <= 0) return 0;
          // Stepped down to transparent outline while confirm sheet is open
          if (s.backgroundColor === 'rgba(0, 0, 0, 0)' || s.backgroundColor === 'transparent') return 0;
          return 1;
        });
        return accent.hits.length + mastPaperPrimary;
      };

      // Make one edit via API so the primary CTA is active and confirmable.
      const catRes = await (await fetch(`${app.origin}/api/copy/catalogs/${app.copyCatalogId}`)).json();
      const target = catRes.catalog.entries.find((e: { label: string }) => e.label === 'Settings');
      const putRes = await fetch(`${app.origin}/api/copy/catalogs/${app.copyCatalogId}/changes`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', origin: app.origin },
        body: JSON.stringify({
          entry_id: target.id,
          locale: 'ja',
          before: '設定',
          after: '環境設定',
          base_entry_hash: target.entry_hash,
        }),
      });
      expect(putRes.status).toBe(200);

      for (const vp of [{ width: 1440, height: 900 }, { width: 390, height: 844 }] as const) {
        await page.setViewportSize(vp);
        await page.goto(`${app.origin}/?lang=ja#/copy/${app.copyCatalogId}`);
        await expect(page.getByTestId('copy-proof')).toBeVisible();
        await expect(page.locator(vp.width >= 1024 ? 'header.cp-mast .cp-mast-primary' : '.cp-dock-primary')).toBeEnabled();
        await settled(page);

        const total = await countCopyPrimaries();
        expect(total, `Copy proof (${scheme} ${vp.width}) primary CTA count`).toBeLessThanOrEqual(1);
        expect(total, `Copy proof (${scheme} ${vp.width}) should have 1 active primary CTA`).toBe(1);
        await noOverflow(page, `copy-proof ${scheme} ${vp.width}`);
      }

      // Opening confirm sheet steps down the primary CTA behind it -> 0 primary CTAs.
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.locator('header.cp-mast .cp-mast-primary').click();
      await expect(page.locator('dialog.copy-confirm[open]')).toBeVisible();
      await settled(page);
      expect(await countCopyPrimaries(), `Copy confirm (${scheme}) primary CTA count`).toBe(0);
      await noOverflow(page, `copy-confirm ${scheme} 1440`);
    });

    test('copy spread (Direction B): <= 1 primary CTA across 1440/390, 0 while confirm sheet is open, no overflow', async ({ page, app }) => {
      await page.emulateMedia({ colorScheme: scheme });
      const countCopyPrimaries = async () => {
        const accent = await visibleAccentElements(page);
        const mastPaperPrimary = await page.evaluate(() => {
          const btn = document.querySelector<HTMLButtonElement>('header.cp-mast .cp-mast-primary');
          if (!btn || btn.disabled) return 0;
          const s = getComputedStyle(btn);
          const r = btn.getBoundingClientRect();
          if (s.display === 'none' || s.visibility === 'hidden' || r.width <= 0 || r.height <= 0) return 0;
          if (s.backgroundColor === 'rgba(0, 0, 0, 0)' || s.backgroundColor === 'transparent') return 0;
          return 1;
        });
        return accent.hits.length + mastPaperPrimary;
      };

      const catRes = await (await fetch(`${app.origin}/api/copy/catalogs/${app.copySpreadCatalogId}`)).json();
      const target = catRes.catalog.entries.find((e: { label: string }) => e.label === 'Theme');
      const putRes = await fetch(`${app.origin}/api/copy/catalogs/${app.copySpreadCatalogId}/changes`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', origin: app.origin },
        body: JSON.stringify({
          entry_id: target.id,
          locale: 'ja',
          before: 'テーマ',
          after: '背景の色',
          base_entry_hash: target.entry_hash,
        }),
      });
      expect(putRes.status).toBe(200);

      for (const vp of [{ width: 1440, height: 900 }, { width: 390, height: 844 }] as const) {
        await page.setViewportSize(vp);
        await page.goto(`${app.origin}/?lang=ja#/copy/${app.copySpreadCatalogId}`);
        await expect(page.getByTestId('copy-proof')).toHaveAttribute('data-copy-mode', 'spread');
        await expect(page.locator(vp.width >= 1024 ? 'header.cp-mast .cp-mast-primary' : '.cp-dock-primary')).toBeEnabled();
        await settled(page);

        const total = await countCopyPrimaries();
        expect(total, `Copy spread (${scheme} ${vp.width}) should have 1 active primary CTA`).toBe(1);
        await noOverflow(page, `copy-spread ${scheme} ${vp.width}`);
      }

      await page.setViewportSize({ width: 1440, height: 900 });
      await page.locator('header.cp-mast .cp-mast-primary').click();
      await expect(page.locator('dialog.copy-confirm[open]')).toBeVisible();
      await settled(page);
      expect(await countCopyPrimaries(), `Copy spread confirm (${scheme}) primary CTA count`).toBe(0);
      await noOverflow(page, `copy-spread-confirm ${scheme} 1440`);
    });
  });
}
