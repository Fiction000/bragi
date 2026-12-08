// Track 2C: the two-tab shell (Drafts, Judgments, and Settings at the right), the pending-candidates queue on the list and
// on the Judgments tab, the old #/connect and #/proposals addresses, and the first-run entry at 390px. The server is started
// the way the desktop app starts it, in a temporary home, over a plain folder of two articles.
import { test, expect, type Page } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
// @ts-expect-error a plain .mjs fixture shared with the unit tests
import { stopServer } from '../fixtures/stop-server.mjs';

let home: string, vault: string, env: NodeJS.ProcessEnv, server: ChildProcess | null, origin: string;
const EVIDENCE = process.env.BRAGI_EVIDENCE_DIR ?? path.resolve('test-results');

async function start(configured = true) {
  const child = server = spawn(process.execPath, [path.resolve('server.mjs'), '--desktop', '--port', '0'], { env: { ...env, ...(configured ? { BRAGI_CONFIG: path.join(home, 'bragi.config.json') } : { BRAGI_CONFIG: path.join(home, 'none', 'bragi.config.json') }) }, stdio: ['ignore', 'pipe', 'pipe'] });
  let errors = '';
  child.stderr!.on('data', c => { errors += c; });
  origin = await new Promise((resolve, reject) => {
    child.stdout!.on('data', c => { const m = /listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(String(c)); if (m) resolve(m[1]); });
    child.on('exit', code => reject(new Error(`server exited ${code}: ${errors}`)));
  });
}

test.beforeEach(async () => {
  home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-shell-')));
  env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'), XDG_CONFIG_HOME: path.join(home, '.config'), TMPDIR: home };
  vault = path.join(home, 'notes');
  await mkdir(path.join(vault, '.bragi', 'ledger'), { recursive: true });
  await writeFile(path.join(vault, 'night-train.md'), '# 夜の鉄道を読む\n\n本文です。\n');
  await writeFile(path.join(vault, 'timetable.md'), '# 時刻表を読む楽しみ\n\n本文です。\n');
  await writeFile(path.join(home, 'bragi.config.json'), JSON.stringify({ layout: 'plain', vault, drafts: '.bragi/runs', ledger: '.bragi/ledger', proposals: '.bragi/proposals' }));
});
test.afterEach(async () => { await stopServer(server); server = null; await rm(home, { recursive: true, force: true }); });

// Elements in the viewport with a fixed position that touch the bottom edge (a bar that would cover the page).
const fixedAtBottom = (page: Page) => page.evaluate(() => [...document.querySelectorAll('body *')].filter(el => {
  const style = getComputedStyle(el);
  return style.position === 'fixed' && style.display !== 'none' && el.getBoundingClientRect().height > 0 && el.getBoundingClientRect().bottom >= innerHeight - 1;
}).map(el => el.className));
const noOverflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);

async function propose(slug: string, body: string, over: Record<string, unknown> = {}) {
  const { proposeDecision } = await import('@wle/core');
  await proposeDecision(path.join(vault, '.bragi', 'proposals'), path.join(vault, '.bragi', 'ledger'), { slug, proposed_by: 'e2e-agent', kind: 'phrasing', source: 'night-train.md', body, ...over }, '2026-12-06');
}
const titleSlug = async (page: Page, title: string) => (await (await page.request.get(`${origin}/api/dashboard`)).json()).drafts.find((d: any) => d.title === title).slug as string;

test('two tabs and Settings: one 60px obsidian bar on a wide screen, two rows on 390 with no fixed bar over Drafts, Judgments or Settings', async ({ page }) => {
  await start();
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(origin);
  const nav = page.getByRole('navigation', { name: 'Bragi' });
  await expect(nav.getByRole('link')).toHaveText([/Bragi/, /^下書き\s*2$/, /^判断\s*0$/, /設定/]);
  await expect(page.getByRole('link', { name: '判断の候補' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'エージェント連携' })).toHaveCount(0);
  expect((await nav.boundingBox())?.height).toBe(60);
  await expect(nav.getByRole('link', { name: /^下書き/ })).toHaveAttribute('aria-current', 'page');
  // The active tab has a 2px paper rule on the obsidian bar (one indicator that glides between tabs); Settings sits at the right edge.
  const tabBox = (await nav.getByRole('link', { name: /^下書き/ }).boundingBox())!;
  const rule = nav.locator('.shell-indicator');
  expect(await rule.evaluate(el => [getComputedStyle(el).backgroundColor, getComputedStyle(el).height])).toEqual(['rgb(246, 243, 236)', '2px']);
  await expect.poll(async () => { const b = (await rule.boundingBox())!; return [Math.round(b.x), Math.round(b.width), Math.round(b.y + b.height)]; }).toEqual([Math.round(tabBox.x), Math.round(tabBox.width), Math.round(tabBox.y + tabBox.height)]);
  // Two candidates waiting, as in Figma A-1: the band is drawn in the screenshots below.
  const slug = await titleSlug(page, '夜の鉄道を読む');
  await propose('no-hedging', '伝聞の語尾（らしい・ようだ）で主張をぼかさない', { draft: slug });
  await propose('one-condition', '一文に条件を三つ以上並べない', { draft: slug });
  await page.reload();
  await expect(page.locator('.cand-banner li.cand-row')).toHaveCount(2);
  const gear = await nav.getByRole('link', { name: '設定' }).boundingBox();
  expect(Math.round(gear!.x + gear!.width)).toBeGreaterThanOrEqual(1440 - 140 - 2);
  await mkdir(EVIDENCE, { recursive: true });
  await page.screenshot({ path: path.join(EVIDENCE, 'drafts-1440.png') });

  await page.setViewportSize({ width: 390, height: 844 });
  for (const [hash, shot] of [['', 'drafts-390'], ['#/ledger', 'ledger-390'], ['#/settings', 'settings-390']] as const) {
    await page.goto(`${origin}/${hash}`);
    await expect(nav.getByRole('link')).toHaveCount(4);
    const bar = await nav.boundingBox();
    expect([bar!.y, Math.round(bar!.height)]).toEqual([0, 97]);
    const [a, b, c] = await Promise.all(['下書き', '判断', '設定'].map(n => nav.getByRole('link', { name: new RegExp(`^${n}`) }).boundingBox()));
    // Row two: two equal tabs. Row one: Settings at the right, the name at the left.
    expect(Math.abs(a!.width - b!.width)).toBeLessThanOrEqual(1);
    expect(a!.y).toBe(b!.y);
    expect(a!.y).toBeGreaterThan(c!.y);
    expect(c!.x + c!.width).toBeGreaterThan(390 - 20);
    expect(await nav.evaluate(el => getComputedStyle(el).position)).not.toBe('fixed');
    expect(await fixedAtBottom(page)).toEqual([]);
    expect(await noOverflow(page)).toBe(true);
    // The last thing on the page is not under anything: scroll to the end and the bottom edge is the page's own.
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    expect(await page.evaluate(() => document.elementFromPoint(innerWidth / 2, innerHeight - 2)?.closest('nav, .setup-foot')?.className ?? null)).toBeNull();
    await page.screenshot({ path: path.join(EVIDENCE, `${shot}.png`) });
  }
});

test('Drafts in a plain folder: two sections, one-phrase second lines with no middle dot, and no band while nothing is waiting', async ({ page }) => {
  await start();
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(origin);
  await expect(page.getByRole('heading', { name: '下書き', exact: true })).toBeVisible();
  await expect(page.locator('.q-section h2')).toHaveText([/書いている/]);
  await expect(page.getByText('エージェント・CI')).toHaveCount(0);
  await expect(page.locator('.q-row')).toHaveCount(2);
  // An untouched file says when it last changed and nothing else: no 書きかけです on every row.
  for (const meta of await page.locator('.q-meta').allInnerTexts()) { expect(meta).not.toMatch(/[・·]/); expect(meta).not.toContain('書きかけ'); expect(meta.trim()).toMatch(/^(たった今|\d+ 分前)$/); }
  await expect(page.locator('.cand')).toHaveCount(0);

  // Finish one: it moves to 確定済み with a quiet 再開する on the right (wide screens only).
  await page.locator('[data-slug] a.open', { hasText: '夜の鉄道を読む' }).click();
  await expect(page.locator('.ProseMirror')).toContainText('本文です');
  await page.getByRole('button', { name: '直し終えた' }).first().click();
  await expect(page.getByRole('heading', { name: '直し終えました' })).toBeVisible();
  await page.goto(origin);
  const finished = page.locator('.q-section[data-section="finished"]');
  await expect(finished.locator('h2')).toContainText('確定済み');
  const row = finished.locator('.q-row');
  await expect(row.locator('.q-meta .q-state')).toHaveText('確定しました');
  const resume = row.getByRole('link', { name: '再開する' });
  const rowMenu = row.locator('.q-row-menu-trigger');
  await expect(resume).toBeVisible();
  await expect(rowMenu).toBeVisible();
  const [rowBox, bodyBox, resumeBox, menuBox] = await Promise.all([
    row.boundingBox(),
    row.locator('.q-body').boundingBox(),
    resume.boundingBox(),
    rowMenu.boundingBox(),
  ]);
  expect(resumeBox!.x).toBeGreaterThanOrEqual(bodyBox!.x + bodyBox!.width);
  expect(resumeBox!.x + resumeBox!.width).toBeGreaterThan(rowBox!.x + rowBox!.width / 2);
  expect(menuBox!.x).toBeGreaterThanOrEqual(resumeBox!.x + resumeBox!.width);
  expect(menuBox!.x + menuBox!.width).toBeGreaterThan(rowBox!.x + rowBox!.width - 80);
  expect(menuBox!.x + menuBox!.width).toBeLessThanOrEqual(rowBox!.x + rowBox!.width);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(resume).toBeHidden();
  await expect(row.locator('.q-title a')).toBeVisible();
  expect(await noOverflow(page)).toBe(true);
});

test('the candidates band on the list: omitted at 0, full on a wide screen, one line with 確かめる › on 390 that lands on the Judgments queue', async ({ page }) => {
  await start();
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(origin);
  const slug = await titleSlug(page, '夜の鉄道を読む');
  await expect(page.locator('.cand')).toHaveCount(0);
  await propose('no-hedging', '伝聞の語尾で主張をぼかさない。', { draft: slug });
  await propose('one-condition', '一文に条件を三つ以上並べない。', { draft: slug, source: 'timetable.md' });
  await page.reload();
  const band = page.locator('.cand-banner');
  await expect(band.getByRole('heading')).toHaveText('この直しから見えた判断が 2 件、あなたの採否を待っています');
  await expect(band.locator('.cand-from').first()).toHaveText('「夜の鉄道を読む」の直しから');
  await expect(band.getByRole('button', { name: '採る' })).toHaveCount(2);
  await expect(band.getByRole('button', { name: '見送る' })).toHaveCount(2);
  await expect(nav(page).getByRole('link', { name: /^判断/ }).locator('.shell-count')).toHaveText('0');
  // The band sits above the sections.
  const [bandBox, sectionBox] = [await band.boundingBox(), await page.locator('.q-section').first().boundingBox()];
  expect(bandBox!.y + bandBox!.height).toBeLessThanOrEqual(sectionBox!.y);
  await page.screenshot({ path: path.join(EVIDENCE, 'drafts-1440-candidates.png') });

  // Passing on one from the band: the same confirmation, the proposal file stays and is marked.
  await band.locator('li.cand-row').first().getByRole('button', { name: '見送る' }).click();
  await page.getByRole('dialog', { name: 'この候補を見送りますか' }).getByRole('button', { name: '見送る' }).click();
  await expect(band.locator('li.cand-row').first().getByRole('status')).toHaveText('見送りました');
  expect((await readdir(path.join(vault, '.bragi', 'ledger'))).length).toBe(0);

  // 390: a single card, and the link opens the Judgments tab on the queue.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(origin);
  const compact = page.locator('.cand-compact');
  await expect(compact).toBeVisible();
  await expect(compact).toContainText('判断の候補が 1 件');
  await expect(compact.getByRole('button')).toHaveCount(0);
  await expect(compact.locator('.cand-from')).toHaveText('「夜の鉄道を読む」の直しから');
  expect(await noOverflow(page)).toBe(true);
  await page.screenshot({ path: path.join(EVIDENCE, 'drafts-390-candidates.png') });
  await compact.getByRole('link', { name: /確かめる/ }).click();
  await expect(page.getByRole('heading', { name: '判断台帳' })).toBeVisible();
  await expect(page).toHaveURL(/#\/ledger$/);
  const queue = page.locator('.cand-section');
  await expect(queue.locator('li.cand-row')).toHaveCount(1);
  await expect(queue.getByRole('heading')).toBeFocused();
  const box = await queue.getByRole('heading').boundingBox();
  expect(box!.y).toBeLessThan(844);
  expect(await noOverflow(page)).toBe(true);
  await page.screenshot({ path: path.join(EVIDENCE, 'ledger-390-candidates.png') });
});

test('adopting on the Judgments tab writes one decision, shows it in the ledger below, and updates the tab count', async ({ page }) => {
  await start();
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(origin);
  await propose('adopt-here', '機能の説明は、押すボタンの名前から書きはじめる。', { draft: await titleSlug(page, '夜の鉄道を読む') });
  await page.goto(`${origin}/#/ledger`);
  await page.reload();
  const queue = page.locator('.cand-section');
  await expect(queue.locator('.cand-from')).toContainText('「夜の鉄道を読む」の直しから');
  await expect(queue.locator('.cand-scope')).toHaveText('記事');
  await expect(page.locator('tbody tr')).toHaveCount(0);
  await queue.getByRole('button', { name: '採る' }).click();
  await page.getByRole('dialog', { name: 'この候補を台帳に入れますか' }).getByRole('button', { name: '採る' }).click();
  await expect(queue.getByRole('status')).toHaveText('採りました');
  await expect(page.locator('tbody tr')).toHaveCount(1);
  await expect(nav(page).getByRole('link', { name: /^判断/ }).locator('.shell-count')).toHaveText('1');
  expect((await readdir(path.join(vault, '.bragi', 'ledger'))).length).toBe(1);
});

const nav = (page: Page) => page.getByRole('navigation', { name: 'Bragi' });

test('old addresses keep working: #/connect opens Settings, #/proposals opens the Judgments tab on the queue', async ({ page }) => {
  await start();
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(origin);
  await propose('old-link', '古いリンクの確認。', { draft: await titleSlug(page, '夜の鉄道を読む') });
  await page.goto(`${origin}/#/connect`);
  await expect(page).toHaveURL(/#\/settings$/);
  await expect(page.getByRole('heading', { level: 1, name: '設定' })).toBeVisible();
  await expect(page.locator('[data-section="mcp"]')).toBeVisible();
  await expect(nav(page).getByRole('link', { name: '設定' })).toHaveAttribute('aria-current', 'page');
  // Opened cold (a bookmark): a fresh load at the old address.
  await page.goto('about:blank');
  await page.goto(`${origin}/#/proposals`);
  await expect(page).toHaveURL(/#\/ledger$/);
  await expect(page.getByRole('heading', { name: '判断台帳' })).toBeVisible();
  await expect(page.locator('.cand-section li.cand-row')).toHaveCount(1);
  await expect(page.locator('.cand-section').getByRole('heading')).toBeFocused();
  await expect(nav(page).getByRole('link', { name: /^判断/ })).toHaveAttribute('aria-current', 'page');
  // Following the old address from the list leaves no dead entry behind: Back returns to the list.
  await page.goto('about:blank');
  await page.goto(origin);
  await expect(page.getByRole('heading', { name: '下書き', exact: true })).toBeVisible();
  await page.evaluate(() => { location.hash = '#/proposals'; });
  await expect(page).toHaveURL(/#\/ledger$/);
  await page.goBack();
  await expect(page.getByRole('heading', { name: '下書き', exact: true })).toBeVisible();
});

test('first-run entry at 390: the sample first, then three single-column source cards; the folder field opens under them once one is chosen', async ({ page }) => {
  await start(false);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(origin);
  const top = page.locator('.setup-top');
  await expect(top.locator('.setup-stepof')).toHaveText('1 / 3どこで書くか');
  await expect(top.locator('.setup-progress span')).toHaveCount(3);
  await expect(top.locator('.setup-progress span.on')).toHaveCount(1);
  const sample = page.getByRole('button', { name: /まずサンプルで試す/ });
  await expect(sample).toContainText('記事 2 本で、直しから判断が育つまでを 3 分で');
  const cards = page.locator('.setup-card-kind');
  await expect(cards).toHaveCount(3);
  const heading = page.getByText('または、自分の原稿から', { exact: true });
  const sampleBox = (await sample.boundingBox())!, headingBox = (await heading.boundingBox())!, boxes = await cards.evaluateAll(els => els.map(e => e.getBoundingClientRect().toJSON()));
  // Order: sample, then the rule, then the cards, one under another.
  expect(sampleBox.y + sampleBox.height).toBeLessThanOrEqual(headingBox.y);
  expect(headingBox.y + headingBox.height).toBeLessThanOrEqual(boxes[0].y);
  for (let i = 0; i < 3; i++) {
    expect(boxes[i].x).toBe(boxes[0].x);
    expect(boxes[i].width).toBe(boxes[0].width);
    expect(boxes[i].right).toBeLessThanOrEqual(390 - 16 + 1);
    if (i) expect(boxes[i].y).toBeGreaterThanOrEqual(boxes[i - 1].y + boxes[i - 1].height);
    // Not a column of single characters: each card is an icon, a one-line name and one line about it.
    expect(boxes[i].height).toBeLessThan(100);
    const name = await cards.nth(i).locator('strong').boundingBox();
    expect(name!.height).toBeLessThan(30);
    expect((await cards.nth(i).locator('.setup-opens').boundingBox())!.height).toBeLessThan(24);
  }
  // No radio circles and no "coming soon" chips: the cards carry a check once chosen, and "soon" is one quiet line.
  await expect(page.locator('.setup-radio')).toHaveCount(0);
  await expect(page.locator('.setup-soon button')).toHaveText(['Notion', 'Google ドキュメント']);
  expect(await page.locator('.setup-soon button').first().evaluate(el => getComputedStyle(el).borderTopStyle)).toBe('none');
  const next = page.getByRole('button', { name: '次へ', exact: true });
  await expect(next).toBeHidden();
  expect(await noOverflow(page)).toBe(true);
  await page.screenshot({ path: path.join(EVIDENCE, 'setup-entry-390.png') });
  // Choosing a card opens the field and a full-width 次へ under the cards.
  await cards.nth(1).click();
  await expect(cards.nth(1)).toHaveClass(/on/);
  await expect(next).toBeVisible();
  const [nextBox, cardBox] = [(await next.boundingBox())!, boxes[2]];
  expect(Math.round(nextBox.width)).toBeGreaterThanOrEqual(Math.round(cardBox.width) - 1);
  expect(nextBox.y).toBeGreaterThan(cardBox.y + cardBox.height);
  expect(await noOverflow(page)).toBe(true);
  // The sample still leads on from here.
  await sample.click();
  await expect(page.getByRole('heading', { name: 'Claude Code とつなぎますか' }).or(page.locator('.setup-cards.two'))).toBeVisible();
});

test('returning from an article re-reads the candidates: one made while the editor was open shows in the band at once', async ({ page }) => {
  await start();
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(origin);
  const slug = await titleSlug(page, '夜の鉄道を読む');
  await expect(page.locator('.q-row')).toHaveCount(2);
  await expect(page.locator('.cand')).toHaveCount(0);
  await page.locator('[data-slug] a.open', { hasText: '夜の鉄道を読む' }).click();
  await expect(page.locator('.ProseMirror')).toContainText('本文です');
  // The list is hidden, not unmounted; a candidate appears on disk meanwhile (a finished draft producing one).
  let expected = '編集中に生まれた候補。';
  await propose('made-in-editor', expected, { draft: slug });
  for (const back of ['link', 'tab', 'history'] as const) {
    if (back === 'link') { await page.getByRole('button', { name: '編集メニュー' }).click(); await page.getByRole('navigation', { name: '編集メニュー' }).getByRole('link', { name: '一覧へ' }).click(); }
    else if (back === 'tab') await page.locator('header.top').getByRole('link', { name: /Bragi/ }).click();
    else { await page.goBack(); }
    await expect(page.locator('.cand-banner li.cand-row')).toHaveCount(1);
    await expect(page.locator('.cand-banner .cand-statement')).toHaveText(expected);
    if (back === 'history') break;
    // Handle it, go back into the article, and return: the faded row of the last visit is gone, nothing waits.
    await page.locator('.cand-banner').getByRole('button', { name: '見送る' }).click();
    await page.getByRole('dialog').getByRole('button', { name: '見送る' }).click();
    await expect(page.locator('.cand-banner').getByRole('status')).toHaveText('見送りました');
    await page.locator('[data-slug] a.open', { hasText: '夜の鉄道を読む' }).click();
    await expect(page.locator('.ProseMirror')).toContainText('本文です');
    expected = `もう一度 ${back}。`;
    await propose(`again-${back}`, expected, { draft: slug });
  }
});
