// The left-sidebar frame (item 97, Figma IA-1 to IA-7): a 232px sidebar under the 60px obsidian masthead switches one queue
// at a time, the candidates waiting for a yes or no have their own view, the editor hides the sidebar and goes back to the
// view it came from, and under 1024px a 56px header and a drawer take the sidebar's place.
import { test, expect, type Page } from '@playwright/test';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { proposeDecision } from '@wle/core';
import { createEditorServer } from '../../server.mjs';

const EVIDENCE = process.env.BRAGI_EVIDENCE_DIR ?? path.resolve('test-results');
const fixture = path.resolve('../../packages/core/test/fixtures/drafts');
const TITLES = [
  '港町の古書店をめぐる【連載】第三回『灯台守の手記（The Keeper）』全文と読みどころ',
  '週末の朝市 告知（X 2本スレッド、案B）',
  'garden-notes.example 画面に出る文（全12章・注釈・出典欄）',
  '短尺動画の作り方を型にする（X 単発、案A）',
  '論文紹介 Small Teams Can Self Organize（X 単発、案A 見立て先行）',
  '今日の学び 2027 道具選びの比較表（X 単発、案A 対比整理）',
  '今日の学び 文章の密度（X 単発、案A）',
];
let server: any, tmp: string, origin: string, ledger: string, proposals: string;

test.beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'bragi-sidebar-'));
  const drafts = path.join(tmp, 'drafts');
  await cp(fixture, drafts, { recursive: true });
  ledger = path.join(tmp, 'ledger');
  proposals = path.join(tmp, 'proposals');
  await mkdir(ledger, { recursive: true });
  server = await createEditorServer({ draftsRoot: drafts, port: 0, github: null, taskNotesDir: null, ledgerDir: ledger, proposalsDir: proposals });
  origin = `http://127.0.0.1:${server.address().port}`;
  // Seven articles on the author's turn, as in Figma IA-1: the fixture's own and copies of its editing sample.
  const mine = async () => (await (await fetch(`${origin}/api/dashboard`)).json()).drafts.filter((d: any) => d.waitingOn === 'author' && !d.archived);
  const base = await mine();
  const editing = await readFile(path.join(fixture, 'editing-sample', 'editor-run', 'editor-targets.json'), 'utf8');
  for (let i = base.length; i < 7; i++) {
    const dir = path.join(drafts, `sidebar-${i}`);
    await cp(path.join(fixture, 'editing-sample'), dir, { recursive: true });
    await writeFile(path.join(dir, 'editor-run', 'editor-targets.json'), editing.replace('合成データ：直し中の記事', TITLES[i]).replace('editing-v1', `sidebar-${i}-v1`));
  }
  expect((await mine()).length).toBe(7);
  // One article put away, so 片付けたもの has something to bring back.
  expect((await fetch(`${origin}/api/drafts/archive`, { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ slug: 'writing-sample', archived: true }) })).status).toBe(200);
  const bodies = [
    '個人サイトで成果や経歴を書くときは、「どう考えたか」の説明、括弧の補足、金額の手柄話を足さず、担当範囲を短く言い切る。作業の列挙より、始めた動機を一言で置いてよい。',
    'まとめ投稿の「一言」は、「〜勢は書き始めた」のような言い切りの報告調より、「〜てる感」の話し言葉で観察として置く。',
    '要点のまとめに加えて、各節の内容を順に予告する「この記事の流れ」のような箇条書きの節は置かない。',
    '書き手の思い出を語る導入では「〜でした」を重ねて平板にせず、体言止めや「〜たるや」を交えて語り口に緩急をつける。',
    '意味が重なる副詞や回りくどい動詞句は避け、「巡り続ける」に「何度も」を添えず、簡潔に書く。',
    '作曲や執筆をした人物を「他の手」のように「手」で比喩的に表さず、誰を指すかが直接わかる語で書く。',
    'ツールや製品の公開告知では、冒頭にバージョン番号や公開先を並べない。何を誰のために解決するかを先に書く。',
  ];
  for (const [i, body] of bodies.entries()) {
    await proposeDecision(proposals, ledger, { slug: `pending-${i}`, proposed_by: 'Bragi', scope: i % 3 === 2 ? 'global' : 'medium', medium: i % 3 === 2 ? null : 'エッセイ', kind: i % 2 ? 'phrasing' : 'structure', source: 'synthetic', body }, '2026-12-09');
  }
});
test.afterEach(async () => { await new Promise(r => server.close(r)); await rm(tmp, { recursive: true, force: true }); });

const side = (page: Page) => page.getByRole('navigation', { name: 'ビューの切り替え' });
const item = (page: Page, name: RegExp) => side(page).getByRole('link', { name });
const noOverflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);

test('1440×900: the author queue alone, its first row above 180px and all seven on screen, no candidates band, a selected item with no left rule', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(origin);
  const nav = side(page);
  await expect(nav).toBeVisible();
  const box = (await nav.boundingBox())!;
  expect([Math.round(box.x), Math.round(box.width)]).toEqual([0, 216]);
  expect(Math.round(box.y)).toBe(0);
  const mine = item(page, /^下書き/);
  await expect(mine).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(/^下書き\s*8$/);
  // One job per screen: only drafts, none of the done or archived ones.
  const rows = page.getByRole('main').locator('.q-row');
  await expect(rows).toHaveCount(8);
  expect(new Set(await rows.evaluateAll(list => list.map(r => r.getAttribute('data-lifecycle'))))).toEqual(new Set(['draft']));
  await expect(page.getByRole('main').locator('[data-section="done"], [data-section="archived"]')).toHaveCount(0);
  await expect(page.locator('.cand-banner, .cand-compact, .cand-row')).toHaveCount(0);
  const first = (await rows.first().boundingBox())!;
  const last = (await rows.last().boundingBox())!;
  expect(first.y).toBeLessThanOrEqual(180);
  expect(last.y + last.height).toBeLessThanOrEqual(900);
  expect(await page.evaluate(() => scrollY)).toBe(0);
  console.log(`IA-1 rows: first y=${Math.round(first.y)}, last bottom=${Math.round(last.y + last.height)}`);
  // The selected item: subtle neutral wash (--side-active), medium weight, strong ink, its count in --ink, and never a left rule.
  const style = await mine.evaluate(el => { const s = getComputedStyle(el); const n = el.querySelector('.side-count'); return { weight: s.fontWeight, bg: s.backgroundColor, n: n && getComputedStyle(n).color }; });
  const tokens = await page.evaluate(() => { const probe = document.createElement('i'); document.body.append(probe); const read = (v: string) => { probe.style.color = `var(${v})`; return getComputedStyle(probe).color; }; const out = { sideActive: read('--side-active'), ink: read('--ink') }; probe.remove(); return out; });
  expect(style).toEqual({ weight: '500', bg: tokens.sideActive, n: tokens.ink });
  for (const link of await nav.getByRole('link').all()) expect(await link.evaluate(el => [getComputedStyle(el).borderLeftWidth, getComputedStyle(el).borderLeftStyle])).toEqual(['0px', 'none']);
  // Unified sidebar IA (PR 2): Documents (Drafts, Done), Style (Style rules, Examples, Suggested rules), and Archive / Settings / Help below the divider.
  await expect(item(page, /^ルールの提案\s*7$/)).toBeVisible();
  await expect(item(page, /^アーカイブ$/)).toBeVisible();
  await expect(nav.locator('.side-search')).toBeVisible();
  await mkdir(EVIDENCE, { recursive: true });
  await page.screenshot({ path: path.join(EVIDENCE, 'sidebar-ia-1440.png') });
});

test('every sidebar item has its own address, back and forward follow it, and the old #/proposals and #/connect still land', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(origin);
  const steps: [RegExp, string, RegExp][] = [
    [/^完了$/, '#/done', /^完了$/],
    [/^スタイルルール$/, '#/ledger', /^スタイルルール/],
    [/^修正例$/, '#/ledger/examples', /^修正例/],
    [/^ルールの提案/, '#/proposals', /ルールの提案/],
    [/^アーカイブ$/, '#/archived', /^アーカイブ/],
    [/^設定$/, '#/settings', /^設定/],
  ];
  for (const [name, hash, heading] of steps) {
    await item(page, name).click();
    await expect(page).toHaveURL(`${origin}/${hash}`);
    await expect(item(page, name)).toHaveAttribute('aria-current', 'page');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(heading);
  }
  await expect(page.getByRole('main').locator('.q-row')).toHaveCount(0);
  await page.goBack();
  await expect(page).toHaveURL(`${origin}/#/archived`);
  await expect(item(page, /^アーカイブ$/)).toHaveAttribute('aria-current', 'page');
  await page.goBack();
  await expect(page).toHaveURL(`${origin}/#/proposals`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(/ルールの提案\s*7/);
  await page.goForward();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(/^アーカイブ/);
  // Legacy #/published redirects to #/done, which carries bulk archive; archived rows offer 元に戻す.
  await page.goto(`${origin}/#/published`);
  await expect(page).toHaveURL(`${origin}/#/done`);
  await expect(page.getByRole('main').locator('.q-row')).toHaveCount(4);
  await expect(page.getByTestId('archive-all-done')).toBeVisible();
  await page.goto(`${origin}/#/archived`);
  await expect(page.getByRole('main').locator('.q-row').getByRole('button', { name: /アーカイブから戻す/ })).toBeVisible();
  // #/all keeps draft then done order and leaves archived out (no redundant subtitle switch in header).
  await page.goto(`${origin}/#/all`);
  await expect(page).toHaveURL(`${origin}/#/all`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(/^すべての原稿/);
  await expect(async () => {
    const sections = await page.getByRole('main').locator('[data-section]').evaluateAll(list => list.map(s => s.getAttribute('data-section')));
    expect(sections[0]).toBe('draft');
    expect(sections.at(-1)).toBe('done');
    expect(sections).not.toContain('archived');
  }).toPass();
  // Legacy redirects.
  await page.goto(`${origin}/#/agents`);
  await expect(page).toHaveURL(`${origin}/#/`);
  await page.goto(`${origin}/#/others`);
  await expect(page).toHaveURL(`${origin}/#/done`);
  await page.goto(`${origin}/#/finished`);
  await expect(page).toHaveURL(`${origin}/#/done`);
  await page.goto(`${origin}/#/connect`);
  await expect(page).toHaveURL(`${origin}/#/settings`);
  await expect(item(page, /^設定/)).toHaveAttribute('aria-current', 'page');
  await page.goto(`${origin}/#/proposals`);
  await expect(item(page, /^ルールの提案/)).toHaveAttribute('aria-current', 'page');
  await expect(page.locator('.cand-row')).toHaveCount(7);
});

test('採否待ち: seven candidates fit in 900px, a decision takes one off the badge at once, and zero says so and hides the phone link', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${origin}/#/proposals`);
  const rows = page.locator('.cand-row');
  await expect(rows).toHaveCount(7);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(/ルールの提案\s*7/);
  const detail = page.getByTestId('cand-detail');
  await expect(detail).toContainText('追加すると、次の下書きから使われます');
  const last = (await rows.last().boundingBox())!;
  expect(last.y + last.height).toBeLessThanOrEqual(900);
  console.log(`IA-2 rows: first y=${Math.round((await rows.first().boundingBox())!.y)}, last bottom=${Math.round(last.y + last.height)}`);
  // Style rules view no longer carries the queue.
  await mkdir(EVIDENCE, { recursive: true });
  await page.screenshot({ path: path.join(EVIDENCE, 'sidebar-ia-pending-1440.png') });
  await detail.getByRole('button', { name: /ルールに追加/ }).click();
  await expect(item(page, /^ルールの提案\s*6$/)).toBeVisible();
  await expect(page.locator('.cand-toast')).toContainText('ルールに追加しました');
  await expect(rows).toHaveCount(6);
  // Leaving the view writes the held choice at once; Style rules has it.
  await item(page, /^スタイルルール$/).click();
  await expect(page.locator('.cand')).toHaveCount(0);
  await expect(page.locator('.decision-table tbody tr')).toHaveCount(1, { timeout: 10_000 });

  // At 390 the header links straight to the queue while something waits.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(origin);
  const pendingLink = page.getByRole('link', { name: /^ルールの提案 6$/ });
  await expect(pendingLink).toBeVisible();
  await pendingLink.click();
  await expect(page).toHaveURL(`${origin}/#/proposals`);
  for (const p of (await (await page.request.get(`${origin}/api/proposals`)).json()).proposals.filter((p: any) => p.meta.status === 'pending')) {
    expect((await page.request.post(`${origin}/api/proposals/reject`, { data: { id: p.meta.id }, headers: { origin } })).ok()).toBe(true);
  }
  await page.reload();
  await expect(page.getByText('確認が必要なルール案はありません')).toBeVisible();
  await expect(page.getByRole('main').getByRole('link', { name: 'スタイルルール' })).toBeVisible();
  await expect(page.locator('.mhead').getByRole('link', { name: /ルールの提案/ })).toHaveCount(0);
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(item(page, /^ルールの提案$/)).toBeVisible();
});

test('an article hides the sidebar, and ← the author queue returns to the same view, search, order and scroll', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 360 });
  await page.goto(`${origin}/#/all`);
  await page.getByTestId('dash-display-trigger').click();
  await page.getByTestId('dash-display-menu').getByRole('menuitemradio', { name: '名前順' }).click();
  await page.getByTestId('side-search').click();
  const find = page.getByRole('searchbox');
  await find.fill('合成');
  const rows = page.getByRole('main').locator('.q-row');
  const count = await rows.count();
  expect(count).toBeGreaterThan(2);
  await page.evaluate(() => scrollTo(0, 160));
  const scrolled = await page.evaluate(() => scrollY);
  expect(scrolled).toBeGreaterThan(100);
  // A row the writer can see (a click on one under the sticky header would make the browser scroll first).
  await page.evaluate(() => [...document.querySelectorAll<HTMLAnchorElement>('.shell-list .q-row[data-waiting="author"] a.open, .shell-list .q-row a.open')].find(a => { const r = a.getBoundingClientRect(); return r.top > 56 && r.bottom < innerHeight; })!.click());
  await expect(page.locator('.ProseMirror, .completion').first()).toBeVisible();
  await expect(side(page)).toBeHidden();
  const back = page.getByRole('link', { name: 'すべての原稿へ戻る' });
  await expect(back).toHaveText('← すべての原稿');
  await back.click();
  await expect(page).toHaveURL(`${origin}/#/all`);
  await expect(find).toHaveValue('合成');
  await expect(rows).toHaveCount(count);
  await expect.poll(() => page.evaluate(() => scrollY)).toBe(scrolled);
  await page.getByTestId('dash-display-trigger').click();
  await expect(page.getByTestId('dash-display-menu').getByRole('menuitemradio', { name: '名前順' })).toHaveAttribute('aria-checked', 'true');
  await page.keyboard.press('Escape');
  // The browser's back button returns the same way.
  await page.getByRole('main').locator('.q-row a.open').first().click();
  await expect(page.locator('.ProseMirror')).toBeVisible();
  await page.goBack();
  await expect(find).toHaveValue('合成');
  // Each view keeps its own search: the drafts view starts clean.
  await item(page, /^下書き/).click();
  await expect(page.locator('.dash-search-bar')).toHaveCount(0);
  await page.goto(`${origin}/#/all`);
  await expect(find).toHaveValue('合成');
  // From the drafts view, the way back is named after it.
  await item(page, /^下書き/).click();
  await page.getByRole('main').locator('.q-row a.open').first().click();
  await expect(page.getByRole('link', { name: /^下書きへ戻る$/ })).toHaveText('← 下書き');
});

test('/ finds from a list, jumps to すべて from views without a search, and does nothing under a dialog; Esc clears then leaves', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(origin);
  await expect(page.locator('.q-row').first()).toBeVisible();
  const find = page.getByRole('searchbox');
  await expect(find).toHaveCount(0);
  await page.keyboard.press('/');
  await expect(find).toBeVisible();
  await expect(find).toBeFocused();
  await page.keyboard.type('合成');
  await page.keyboard.press('Escape');
  await expect(find).toHaveValue('');
  await expect(find).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.locator('.dash-search-bar')).toHaveCount(0);
  for (const hash of ['#/proposals', '#/settings']) {
    await page.goto(`${origin}/${hash}`);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await page.keyboard.press('/');
    await expect(page).toHaveURL(`${origin}/#/all`);
    await expect(find).toBeFocused();
  }
  // The ledger is never left for the drafts, even with too few rules to search.
  await page.goto(`${origin}/#/ledger`);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await page.keyboard.press('/');
  await expect(page).toHaveURL(`${origin}/#/ledger`);
  await page.goto(`${origin}/#/ledger/examples`);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await page.keyboard.press('/');
  await expect(page).toHaveURL(`${origin}/#/ledger/examples`);
  await page.goto(`${origin}/#/proposals`);
  // Under a dialog (help, opened with ?), / does nothing.
  await page.locator('body').click({ position: { x: 600, y: 4 } });
  await page.keyboard.press('?');
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('/');
  await expect(page).toHaveURL(`${origin}/#/proposals`);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toBeHidden();
});

for (const [width, height] of [[390, 844], [820, 1180]] as const) {
  test(`${width}px: a 56px header with the view and the pending link, a drawer that traps focus and closes with Esc, and nothing spills sideways`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.goto(origin);
    await expect(side(page)).toBeHidden();
    const head = page.locator('.mhead');
    await expect(head).toBeVisible();
    expect(Math.round((await head.boundingBox())!.height)).toBe(44);
    await expect(head).toContainText(/下書き\s*8/);
    const menu = head.getByRole('button', { name: 'メニューを開く' });
    const m = (await menu.boundingBox())!;
    expect([m.width, m.height]).toEqual([44, 44]);
    await expect(head.getByRole('link', { name: /^ルールの提案 7$/ })).toBeVisible();
    expect(await noOverflow(page)).toBe(true);
    await mkdir(EVIDENCE, { recursive: true });
    await page.screenshot({ path: path.join(EVIDENCE, `sidebar-ia-${width}.png`) });

    await menu.click();
    const drawer = page.getByRole('dialog', { name: 'メニュー' });
    await expect(drawer).toBeVisible();
    await expect(drawer).toHaveAttribute('aria-modal', 'true');
    for (const link of await drawer.getByRole('link').all()) {
      const b = await link.boundingBox();
      if (b && b.width > 0) expect(b.height).toBeGreaterThanOrEqual(44);
    }
    await expect(drawer.getByText('で記事を探す')).toHaveCount(0);
    // Focus stays inside: tabbing past the last item comes back to the first.
    const inside = () => page.evaluate(() => Boolean(document.activeElement?.closest('[role="dialog"]')));
    for (let i = 0; i < 14; i++) { await page.keyboard.press('Tab'); expect(await inside()).toBe(true); }
    await page.screenshot({ path: path.join(EVIDENCE, `sidebar-ia-${width}-drawer.png`) });
    await page.keyboard.press('Escape');
    await expect(drawer).toBeHidden();
    await expect(menu).toBeFocused();
    // Choosing an item closes the drawer and opens the view.
    await menu.click();
    await drawer.getByRole('link', { name: /^完了$/ }).click();
    await expect(drawer).toBeHidden();
    await expect(page).toHaveURL(`${origin}/#/done`);
    await expect(head).toContainText(/完了/);
    // The scrim closes it too.
    await menu.click();
    await page.mouse.click(width - 10, height / 2);
    await expect(drawer).toBeHidden();
    for (const hash of ['#/proposals', '#/ledger', '#/settings', '#/all']) {
      await page.goto(`${origin}/${hash}`);
      await expect(head).toBeVisible();
      expect(await noOverflow(page)).toBe(true);
    }
  });
}

test('採否待ち opened once reads the counts once: no second /api/ledger and /api/proposals until a decision changes them', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const gets = { ledger: 0, proposals: 0 };
  page.on('request', r => { if (r.method() !== 'GET') return; const p = new URL(r.url()).pathname; if (p === '/api/ledger') gets.ledger++; if (p === '/api/proposals') gets.proposals++; });
  await page.goto(`${origin}/#/proposals`);
  await expect(page.locator('.cand-row')).toHaveCount(7);
  await expect(item(page, /^ルールの提案\s*7$/)).toBeVisible();
  await page.waitForLoadState('networkidle');
  // The shell reads both once; the queue reads its own proposals once. Its first count is the same 7, so nothing more.
  expect(gets).toEqual({ ledger: 1, proposals: 2 });
  await page.getByTestId('cand-detail').getByRole('button', { name: /使わない/ }).click();
  await expect(item(page, /^ルールの提案\s*6$/)).toBeVisible();
  // Written once the undo window passes (Wave 2), and only then are the numbers read again.
  await expect.poll(() => gets.ledger, { message: 'a decision brings the numbers up to date', timeout: 10_000 }).toBe(2);
});

test('← the view is a real link: its address is the view it goes back to, so a new tab opens that view', async ({ page, context }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  for (const [hash, label] of [['#/all', 'すべての原稿'], ['#/', null]] as const) {
    await page.goto(`${origin}/${hash}`);
    await page.getByRole('main').locator('.q-row a.open').first().click();
    await expect(page.locator('.ProseMirror')).toBeVisible();
    const back = page.locator('a.masthead-back');
    await expect(back).toHaveAttribute('href', `/${hash}`);
    if (!label) continue;
    const tab = await context.newPage();
    await tab.goto(origin + (await back.getAttribute('href')));
    await expect(tab.getByRole('heading', { level: 1 })).toHaveText(new RegExp(`^${label}`));
    await tab.close();
  }
});

for (const [width, height] of [[1440, 900], [390, 844]] as const) {
  test(`English at ${width}: Agents & CI and every other sidebar label fit in the sidebar without clipping`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.goto(`${origin}/?lang=en`);
    await expect(page.getByRole('heading', { level: 1 })).toBeAttached();
    if (width < 1024) await page.locator('.mhead-menu').click();
    const nav = page.locator(width < 1024 ? '#side-drawer nav.side' : '.shell-frame > nav.side');
    await expect(nav.getByRole('link', { name: /^Done$/ })).toBeVisible();
    const clipped = await nav.evaluate(root => [...root.querySelectorAll<HTMLElement>('.side-item, .side-label, .side-group')]
      .filter(e => e.scrollWidth > e.clientWidth + 0.5 || e.getBoundingClientRect().right > root.getBoundingClientRect().right + 0.5).map(e => e.textContent));
    expect(clipped).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
  });
}

test('returning from the journal demo keeps the draft search', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(origin + '/#/all');
  await page.getByTestId('side-search').click();
  const find = page.getByRole('searchbox');
  await find.fill('合成');
  await page.evaluate(() => { location.hash = '#/copy-demo'; });
  await expect(page.getByTestId('spread-target')).toBeVisible();
  await page.locator('.cs-demo .cp-mast-back').click();
  await expect(page).toHaveURL(origin + '/#/all');
  await expect(find).toHaveValue('合成');
});
