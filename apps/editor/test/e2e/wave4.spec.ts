// Wave 4 of the /impeccable pass: search and replace keeps its actions on screen and says when it deletes, focus comes back from
// what the ⋯ menu opened, help fits on one desktop screen, the switcher marks the open version, the phone bar names its
// judgments, the ledger's filters stack evenly on a phone, and the last small targets and faint ⋯ are fixed.
import { test, expect, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
// @ts-expect-error shared plain .mjs fixture
import { stopServer } from '../fixtures/stop-server.mjs';
import { openLibrary, ARTICLE, type Library } from './wave3-fixture.ts';

const QA = process.env.BRAGI_EVIDENCE_DIR ?? path.resolve('test-results/wave4');
const VIEWPORTS = { 1440: { width: 1440, height: 900 }, 390: { width: 390, height: 844 } } as const;
type Width = keyof typeof VIEWPORTS;

let lib: Library;
const contexts: BrowserContext[] = [];
test.beforeEach(async () => { lib = await openLibrary(); });
let plain: { server: ChildProcess; home: string } | null = null;
test.afterEach(async () => {
  for (const c of contexts.splice(0)) await c.close();
  await lib.close();
  if (plain) { await stopServer(plain.server); await rm(plain.home, { recursive: true, force: true }); plain = null; }
});

/** A plain folder of Markdown drafts served as the desktop app serves it: its rows carry a ⋯ menu on every width. */
const openPlain = async () => {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'wle-wave4-plain-')));
  const vault = path.join(home, 'Vault');
  await mkdir(path.join(vault, '.bragi', 'ledger'), { recursive: true });
  await mkdir(path.join(vault, 'Blog'), { recursive: true });
  for (let i = 1; i <= 3; i++) await writeFile(path.join(vault, `Blog/draft-${i}.md`), `# 下書き ${i}\n\n本文 ${i}。\n`);
  await writeFile(path.join(home, 'bragi.config.json'), JSON.stringify({ layout: 'plain', vault, drafts: '.bragi/runs', ledger: '.bragi/ledger', proposals: '.bragi/proposals', scope: { kind: 'obsidian', folders: ['Blog'] } }));
  const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config'), TMPDIR: home, BRAGI_CONFIG: path.join(home, 'bragi.config.json') };
  const server = spawn(process.execPath, [path.resolve('server.mjs'), '--desktop', '--port', '0'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  plain = { server, home };
  let out = '';
  return new Promise<string>((resolve, reject) => {
    server.stdout!.on('data', chunk => { out += String(chunk); const m = /listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(out); if (m) resolve(m[1]); });
    server.on('exit', code => reject(new Error(`server exited ${code}`)));
  });
};

const open = async (browser: Browser, url: string, width: Width = 1440, colorScheme: 'light' | 'dark' = 'light') => {
  const context = await browser.newContext({ viewport: VIEWPORTS[width], locale: 'ja-JP', colorScheme });
  contexts.push(context);
  const page = await context.newPage();
  await page.goto(url);
  return page;
};
const openEditor = async (browser: Browser, width: Width = 1440, colorScheme: 'light' | 'dark' = 'light') => {
  const page = await open(browser, `${lib.editor}/`, width, colorScheme);
  await expect(page.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'true');
  return page;
};
/** A second version of the article, so the switcher has somewhere else to go. */
const addVersion = async () => {
  const run = path.join(lib.tmp, 'drafts/editing-sample/editor-run');
  await writeFile(path.join(run, '05_final/f.md'), ARTICLE);
  await writeFile(path.join(run, 'editor-targets.json'), JSON.stringify({ targets: [
    { id: 'editing-v1', title: 'AIと一緒に書いた記事を、最後に人が読み直すための長い題名', medium: 'エッセイ', version: '第1稿', source: '05_final/e.md' },
    { id: 'editing-v2', title: '二つ目の版', medium: 'エッセイ', version: '第2稿', source: '05_final/f.md' },
  ] }));
};
const settled = async (page: Page) => { for (let i = 0; i < 2; i++) { await page.evaluate(() => Promise.all(document.getAnimations().map(a => a.finished.catch(() => null)))); await page.waitForTimeout(120); } };
const shot = async (page: Page, name: string) => { await mkdir(QA, { recursive: true }); await settled(page); await page.screenshot({ path: path.join(QA, name) }); };
const rect = async (l: Locator) => (await l.boundingBox())!;
const menu = async (page: Page, item: string | RegExp) => {
  await page.getByRole('button', { name: '編集メニュー' }).click();
  await page.getByRole('menuitem', { name: item, exact: typeof item === 'string' }).click();
};
const activeClass = (page: Page) => page.evaluate(() => (document.activeElement as HTMLElement | null)?.className ?? '');

/** WCAG contrast of an element's text against what is painted behind it, every opacity on the way applied. */
const contrastOf = async (l: Locator) => { await settled(l.page()); return l.evaluate(el => {
  const parse = (c: string) => { const m = c.match(/[\d.]+/g)!.map(Number); return { r: m[0], g: m[1], b: m[2], a: m[3] ?? 1 }; };
  const over = (top: { r: number; g: number; b: number; a: number }, under: { r: number; g: number; b: number }) => ({ r: top.r * top.a + under.r * (1 - top.a), g: top.g * top.a + under.g * (1 - top.a), b: top.b * top.a + under.b * (1 - top.a), a: 1 });
  let bg = { r: 255, g: 255, b: 255, a: 1 };
  const layers: { r: number; g: number; b: number; a: number }[] = [];
  for (let at: Element | null = el; at; at = at.parentElement) layers.push(parse(getComputedStyle(at).backgroundColor));
  for (const layer of layers.reverse()) if (layer.a > 0) bg = over(layer, bg);
  let alpha = 1;
  for (let at: Element | null = el; at; at = at.parentElement) alpha *= Number(getComputedStyle(at).opacity);
  const fg = parse(getComputedStyle(el).color);
  const seen = over({ ...fg, a: fg.a * alpha }, bg);
  const lum = (c: { r: number; g: number; b: number }) => { const f = (v: number) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b); };
  const [a, b] = [lum(seen), lum(bg)].sort((x, y) => y - x);
  return (a + 0.05) / (b + 0.05);
}); };

test.describe('search and replace', () => {
  test('R3-F1 with many matches the action row stays inside the window and only the list scrolls, at 1440×900 and 390×844', async ({ browser }) => {
    for (const width of [1440, 390] as const) {
      const page = await openEditor(browser, width);
      await menu(page, '検索・置換');
      const sheet = page.locator('.search-replace');
      await sheet.getByLabel('検索語', { exact: true }).fill('段落');
      await expect.poll(() => sheet.locator('.search-hits li').count()).toBeGreaterThanOrEqual(12);
      await sheet.getByLabel('置換後', { exact: true }).fill('節');
      const action = sheet.locator('footer button').first();
      await expect(action).toHaveText(/選択した \d+ 件を置換/);
      await expect(action).toBeInViewport({ ratio: 1 });
      const inner = await page.evaluate(() => innerHeight);
      expect((await rect(action)).y + (await rect(action)).height, `${width} action inside the window`).toBeLessThanOrEqual(inner);
      expect((await rect(sheet)).y + (await rect(sheet)).height, `${width} sheet inside the window`).toBeLessThanOrEqual(inner);
      const scroll = await sheet.evaluate(el => ({ sheet: el.scrollHeight - el.clientHeight, hits: (el.querySelector('.search-hits') as HTMLElement).scrollHeight - (el.querySelector('.search-hits') as HTMLElement).clientHeight }));
      expect(scroll.sheet, `${width} the sheet itself does not scroll`).toBeLessThanOrEqual(1);
      expect(scroll.hits, `${width} the list scrolls`).toBeGreaterThan(0);
      await shot(page, `search-many-${width}-light.png`);
    }
  });

  test('R3-F4 an empty replacement says it deletes, in a quiet danger button, and a hit can be shown in the text without replacing', async ({ browser }) => {
    const page = await openEditor(browser);
    await page.keyboard.press('ControlOrMeta+Shift+KeyH');
    const sheet = page.locator('.search-replace');
    await sheet.getByLabel('検索語', { exact: true }).fill('時刻表の読み方');
    await expect(sheet.locator('.search-hits li')).toHaveCount(1);
    await expect(sheet.locator('.search-delete-cue')).toHaveText('（削除）');
    const action = sheet.locator('footer button').first();
    await expect(action).toHaveText('選択した 1 件を削除');
    await expect(action).not.toHaveClass(/btn-primary/);
    await expect(action).toHaveClass(/search-delete/);
    expect(await contrastOf(sheet.locator('.search-delete-cue'))).toBeGreaterThanOrEqual(4.5);
    expect(await contrastOf(action)).toBeGreaterThanOrEqual(4.5);
    await shot(page, 'search-delete-1440-light.png');
    await sheet.getByLabel('置換後', { exact: true }).fill('時刻表');
    await expect(sheet.locator('.search-delete-cue')).toHaveCount(0);
    await expect(action).toHaveText('選択した 1 件を置換');
    await expect(action).toHaveClass(/btn-primary/);
    // 場所を見る: the dialog steps aside and the hit is selected in the text; nothing is replaced.
    await sheet.getByRole('button', { name: /場所を見る/ }).first().click();
    await expect(sheet).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => getSelection()?.toString())).toBe('時刻表の読み方');
    await expect(page.locator('.ProseMirror h2').first()).toHaveText('時刻表の読み方');
    await expect(page.locator('.ProseMirror h2').first()).toBeInViewport();
  });

  test('R4-B1 場所を見る from the ⋯ menu leaves focus in the text, not on ⋯, and the hit in view once the sheet is gone', async ({ browser }) => {
    const page = await openEditor(browser, 390);
    await menu(page, '検索・置換');
    const sheet = page.locator('.search-replace');
    await sheet.getByLabel('検索語', { exact: true }).fill('帰り道');
    await expect(sheet.locator('.search-hits li')).toHaveCount(1);
    await sheet.getByRole('button', { name: /場所を見る/ }).first().click();
    await expect(sheet).toHaveCount(0);
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
    const at = await page.evaluate(() => { const a = document.activeElement; return { tag: a?.tagName, cls: (a as HTMLElement | null)?.className ?? '', inText: Boolean(a?.closest('.ProseMirror')) }; });
    expect(at.cls).not.toContain('mobile-menu-trigger');
    expect(at.tag).not.toBe('BODY');
    expect(at.inText).toBe(true);
    await expect(page.locator('.app')).not.toHaveClass(/has-expanded-mobile-sheet/);
    await expect.poll(() => page.evaluate(() => getSelection()?.toString())).toBe('帰り道');
    await expect(page.locator('.ProseMirror h3', { hasText: '帰り道' })).toBeInViewport();
  });

  test('R3-F8 a broken pattern is a plain sentence in the danger colour, not the engine\'s message', async ({ browser }) => {
    for (const scheme of ['light', 'dark'] as const) {
      const page = await openEditor(browser, 1440, scheme);
      await page.keyboard.press('ControlOrMeta+Shift+KeyH');
      const sheet = page.locator('.search-replace');
      await sheet.getByRole('checkbox', { name: '正規表現' }).check();
      await sheet.getByLabel('検索語', { exact: true }).fill('(');
      const error = sheet.locator('.search-error');
      await expect(error).toHaveText('正規表現の形が正しくありません。記号をそのまま探すときは「正規表現」をオフにしてください。');
      await expect(error).not.toContainText('Invalid');
      const colours = await error.evaluate(el => { const probe = document.createElement('span'); probe.style.color = 'var(--danger)'; el.append(probe); const danger = getComputedStyle(probe).color; probe.remove(); return { own: getComputedStyle(el).color, danger }; });
      expect(colours.own).toBe(colours.danger);
      expect(await contrastOf(error)).toBeGreaterThanOrEqual(4.5);
      await shot(page, `search-regex-error-1440-${scheme}.png`);
    }
  });
});

test.describe('the ⋯ menu and what it opens', () => {
  test('R3-F2 search and the switcher opened from ⋯ give focus back to ⋯ on Escape, on desktop and phone', async ({ browser }) => {
    await addVersion();
    for (const width of [1440, 390] as const) {
      const page = await openEditor(browser, width);
      await menu(page, '検索・置換');
      await expect(page.locator('.search-replace').getByLabel('検索語', { exact: true })).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(page.locator('.search-replace')).toHaveCount(0);
      expect(await activeClass(page), `${width} search`).toContain('mobile-menu-trigger');
      await menu(page, /別の版を開く/);
      await expect(page.getByRole('dialog', { name: /原稿を開く/ })).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog', { name: /原稿を開く/ })).toHaveCount(0);
      expect(await activeClass(page), `${width} switcher`).toContain('mobile-menu-trigger');
    }
  });

  test('R3-F6/F7 ⋯ names the section review like the pill, and a phone shows no key caps in it', async ({ browser }) => {
    const page = await openEditor(browser);
    await page.getByRole('button', { name: '編集メニュー' }).click();
    await expect(page.getByRole('menuitem', { name: 'この節を見てもらう' })).toBeVisible();
    await expect(page.locator('.mobile-editor-menu kbd').first()).toBeVisible();
    const phone = await openEditor(browser, 390);
    await phone.getByRole('button', { name: '編集メニュー' }).click();
    await expect(phone.getByRole('menuitem', { name: 'この節を見てもらう' })).toBeVisible();
    for (const kbd of await phone.locator('.mobile-editor-menu kbd').all()) await expect(kbd).toBeHidden();
    await shot(phone, 'editor-menu-390-light.png');
  });

  test('R3-F7 片付ける sits in the middle of its row in the phone list menu', async ({ browser }) => {
    const page = await open(browser, `${lib.origin}/#/all`, 390);
    await page.locator('.q-row-menu-trigger').first().click();
    const archive = page.locator('.q-menu-archive').first();
    await expect(archive).toBeVisible();
    expect(await archive.evaluate(el => getComputedStyle(el).alignItems)).toBe('center');
    const text = await archive.evaluate(el => { const r = document.createRange(); r.selectNodeContents(el); const t = r.getBoundingClientRect(); const b = el.getBoundingClientRect(); return { top: t.top - b.top, bottom: b.bottom - t.bottom }; });
    expect(Math.abs(text.top - text.bottom)).toBeLessThanOrEqual(2);
    await shot(page, 'dash-row-menu-390-light.png');
  });

  test('R3-F9 with one version the switcher marks it as open and says there is nowhere else; ⋯ offers no switch; ⌘O is a key cap', async ({ browser }) => {
    const page = await openEditor(browser);
    await page.getByRole('button', { name: '編集メニュー' }).click();
    await expect(page.getByRole('menuitem', { name: /別の版を開く/ })).toBeDisabled();
    await page.keyboard.press('Escape');
    await page.keyboard.press('ControlOrMeta+o');
    const switcher = page.getByRole('dialog', { name: /原稿を開く/ });
    await expect(switcher).toBeVisible();
    await expect(switcher.locator('h2')).toHaveText('原稿を開く');
    await expect(switcher.locator('kbd.switcher-kbd')).toHaveText('⌘O');
    const current = switcher.locator('[aria-current="true"]');
    await expect(current).toHaveCount(1);
    await expect(current).toContainText('表示中');
    await expect(switcher.getByText('ほかに開ける版はありません')).toBeVisible();
    await shot(page, 'switcher-single-1440-light.png');
    const phone = await openEditor(browser, 390);
    await phone.locator('.doc-title').click();
    await expect(phone.locator('kbd.switcher-kbd')).toBeHidden();
  });

  test('R3-F9 with two versions the open one is marked and the other is offered', async ({ browser }) => {
    await addVersion();
    const page = await openEditor(browser);
    await menu(page, /別の版を開く/);
    const switcher = page.getByRole('dialog', { name: /原稿を開く/ });
    await expect(switcher.locator('[aria-current="true"]')).toContainText('長い題名');
    await expect(switcher.locator('button:not([aria-current]):not(.switcher-close)')).toContainText('二つ目の版');
    await expect(switcher.getByText('ほかに開ける版はありません')).toHaveCount(0);
    await shot(page, 'switcher-two-1440-light.png');
  });
});

test.describe('help', () => {
  test('R3-F3 at 1440×900 every row of help shows without scrolling; on a phone a fade says more lies below', async ({ browser }) => {
    const page = await openEditor(browser);
    await menu(page, /使い方とキー操作/);
    const body = page.locator('.help-body');
    await expect(body).toBeVisible();
    const size = await body.evaluate(el => ({ scroll: el.scrollHeight, client: el.clientHeight }));
    expect(size.scroll, 'no overflow at 1440×900').toBeLessThanOrEqual(size.client);
    for (const name of ['見送る', 'このガイドを開く']) await expect(body.getByText(name, { exact: true })).toBeInViewport({ ratio: 1 });
    await expect(body).not.toHaveClass(/has-more/);
    await shot(page, 'help-1440-light.png');
    const phone = await openEditor(browser, 390);
    await menu(phone, /使い方とキー操作/);
    const small = phone.locator('.help-body');
    await expect(small).toHaveClass(/has-more/);
    const fade = await small.evaluate(el => { const s = getComputedStyle(el, '::after'); return { image: s.backgroundImage, mask: getComputedStyle(el.closest('.help-dialog')!).maskImage }; });
    expect(fade.image).toContain('linear-gradient');
    expect(fade.mask).toBe('none');
    await shot(phone, 'help-390-light.png');
    await small.evaluate(el => el.scrollTo({ top: el.scrollHeight }));
    await expect(small).not.toHaveClass(/has-more/);
  });
});

test.describe('the editor bar and margins', () => {
  test('R3-F5 on a phone the judgments chip names itself 判断 n, 44px tall, overlapping nothing', async ({ browser }) => {
    const page = await openEditor(browser, 390);
    const chip = page.getByTestId('judgments-chip');
    // The short word is drawn after the book; the long label is set aside.
    await expect(chip.locator('.judgments-chip-label')).toBeHidden();
    expect(await chip.evaluate(el => getComputedStyle(el, '::after').content)).toMatch(/^"判断 \d+"$/);
    const box = await rect(chip);
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
    for (const other of await page.locator('header.top :is(.save-state, .diff-legend-trigger, .doc-title, .mobile-menu-trigger, .finish-primary)').all()) {
      if (!(await other.isVisible())) continue;
      const o = await rect(other);
      const area = Math.max(0, Math.min(o.x + o.width, box.x + box.width) - Math.max(o.x, box.x)) * Math.max(0, Math.min(o.y + o.height, box.y + box.height) - Math.max(o.y, box.y));
      expect(area).toBe(0);
    }
    await expect(page.getByTestId('judgments-chip')).toHaveAttribute('aria-label', /効いている判断/);
    await shot(page, 'editor-bar-390-light.png');
    const wide = await openEditor(browser, 1440);
    await wide.setViewportSize({ width: 1100, height: 900 });
    await expect(wide.getByTestId('judgments-chip')).toContainText('効いている判断');
  });

  test('R3-F11 the phone bar drops the B emblem beside ←; the phone judgments list peeks; 1440 keeps the kept-blocks note apart', async ({ browser }) => {
    const page = await openEditor(browser, 390);
    await expect(page.locator('header.top .masthead-back')).toBeVisible();
    await expect(page.locator('header.top .masthead-brand')).toBeHidden();
    await page.getByTestId('judgments-chip').click();
    const pop = page.getByTestId('judgments-pop');
    await expect(pop).toHaveClass(/has-more/);
    const max = await pop.evaluate(el => parseFloat(getComputedStyle(el).maxHeight));
    expect(max).toBeLessThanOrEqual(Math.min(844 * 0.62, 460) + 1);
    await shot(page, 'editor-judgments-pop-390-light.png');
    const wide = await openEditor(browser);
    const notice = await rect(wide.locator('header.top .protected-notice'));
    const right = await rect(wide.locator('header.top .masthead-right'));
    expect(right.x - (notice.x + notice.width), 'room between the note and 保存済み').toBeGreaterThanOrEqual(16);
    expect(await wide.locator('header.top .protected-notice').evaluate(el => getComputedStyle(el).borderRightStyle)).toBe('solid');
    await shot(wide, 'editor-masthead-1440-light.png');
  });

  test('R3-F11/B1 heading jump leaves room for the dot, and a filter with no match leaves the combobox closed with nothing to point at', async ({ browser }) => {
    const page = await openEditor(browser);
    await page.keyboard.press('ControlOrMeta+Shift+KeyO');
    const jump = page.getByRole('dialog', { name: '見出しへ移動' });
    const h1 = jump.locator('.heading-jump-item[data-level="1"]').first();
    expect(parseFloat(await h1.evaluate(el => getComputedStyle(el).paddingLeft))).toBeGreaterThanOrEqual(22);
    expect(parseFloat(await jump.locator('.heading-jump-item[data-level="2"]').first().evaluate(el => getComputedStyle(el).paddingLeft))).toBeGreaterThanOrEqual(34);
    const find = jump.getByRole('combobox');
    await expect(find).toHaveAttribute('aria-expanded', 'true');
    await expect(find).toHaveAttribute('aria-controls', /.+/);
    await find.fill('どこにもない見出し');
    await expect(jump.getByText('一致する見出しはありません')).toBeVisible();
    await expect(find).toHaveAttribute('aria-expanded', 'false');
    expect(await find.getAttribute('aria-controls')).toBeNull();
    await shot(page, 'heading-jump-none-1440-light.png');
  });

  test('R3-F11 a heading list taller than its box fades at the foot while more lies below', async ({ browser }) => {
    const many = Array.from({ length: 24 }, (_, i) => `## 見出し${i + 1}\n\n本文${i + 1}。\n`).join('\n');
    await writeFile(path.join(lib.tmp, 'drafts/editing-sample/editor-run/05_final/e.md'), `# 長い目次\n\n${many}`);
    const page = await openEditor(browser);
    await page.keyboard.press('ControlOrMeta+Shift+KeyO');
    const list = page.locator('.heading-jump-list');
    await expect(list).toHaveClass(/has-more/);
    expect(await list.evaluate(el => getComputedStyle(el, '::after').backgroundImage)).toContain('linear-gradient');
    await shot(page, 'heading-jump-long-1440-light.png');
    // The fade adds no height: toggling it near the foot must not move the end of the list and flip it back.
    const heights = await list.evaluate(el => [0, 12, 8, 4, 0].map(gap => { el.scrollTop = el.scrollHeight - el.clientHeight - gap; el.classList.add('has-more'); const on = el.scrollHeight; el.classList.remove('has-more'); const off = el.scrollHeight; el.classList.add('has-more'); return on - off; }));
    expect(heights).toEqual([0, 0, 0, 0, 0]);
    await list.evaluate(el => el.scrollTo({ top: el.scrollHeight }));
    await expect(list).not.toHaveClass(/has-more/);
  });

  test('R3-B3 on a phone 編集 on a kept block is a 44px target', async ({ browser }) => {
    const page = await openEditor(browser, 390);
    const edit = page.locator('.ProseMirror .protected-edit').first();
    await expect(edit).toBeVisible();
    const box = await rect(edit);
    expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
  });
});

test.describe('the list and the ledger', () => {
  test('R3-F10 at 390px 範囲 and 種類 each stack their label over a full-width track, inside the screen, 44px tall', async ({ browser }) => {
    for (const scheme of ['light', 'dark'] as const) {
      const page = await open(browser, `${lib.origin}/#/ledger`, 390, scheme);
      await expect(page.locator('tbody tr')).toHaveCount(15);
      const tracks: { x: number; right: number }[] = [];
      for (const name of ['範囲', '種類']) {
        const group = page.getByRole('radiogroup', { name });
        const label = await rect(group.locator('.ledger-filter-label'));
        const track = await rect(group.locator('.seg-track'));
        expect(track.y, `${name} track under its label`).toBeGreaterThanOrEqual(label.y + label.height - 1);
        expect(Math.abs(track.x - label.x), `${name} label and track share a left edge`).toBeLessThanOrEqual(1);
        tracks.push({ x: track.x, right: track.x + track.width });
        for (const radio of await group.getByRole('radio').all()) {
          const box = await rect(radio);
          expect(box.x + box.width).toBeLessThanOrEqual(390);
          expect(box.height).toBeGreaterThanOrEqual(44);
        }
      }
      expect(Math.abs(tracks[0].x - tracks[1].x)).toBeLessThanOrEqual(1);
      expect(Math.abs(tracks[0].right - tracks[1].right)).toBeLessThanOrEqual(1);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      await shot(page, `ledger-390-${scheme}.png`);
    }
  });

  test('R3-B3 on a phone 絞り込みを戻す is a 44px target', async ({ browser }) => {
    const page = await open(browser, `${lib.origin}/#/all`, 390);
    await page.getByRole('searchbox', { name: '記事を探す' }).fill('どこにもない記事の名前');
    const clear = page.getByRole('button', { name: '絞り込みを戻す' });
    await expect(clear).toBeVisible();
    expect((await rect(clear)).height).toBeGreaterThanOrEqual(44);
    await shot(page, 'dash-nomatch-390-light.png');
  });

  test('R3-B4 on a desktop the row ⋯ reads at 4.5:1 at rest, by day and by night', async ({ browser }) => {
    const origin = await openPlain();
    for (const scheme of ['light', 'dark'] as const) {
      const page = await open(browser, `${origin}/#/all`, 1440, scheme);
      await expect(page.locator('.q-row').first()).toBeVisible();
      await page.mouse.move(0, 0);
      const trigger = page.locator('.q-row-menu-trigger').first();
      await expect(trigger).toBeVisible();
      expect(await contrastOf(trigger), `⋯ ${scheme}`).toBeGreaterThanOrEqual(4.5);
      await shot(page, `dash-all-1440-${scheme}.png`);
    }
  });

  test('an Escape that closes help over an open row menu leaves the menu open', async ({ browser }) => {
    const origin = await openPlain();
    const page = await open(browser, `${origin}/#/all`);
    await page.locator('.q-row').first().hover();
    await page.locator('.q-row-menu-trigger').first().click();
    await expect(page.locator('.row-menu-list')).toBeVisible();
    await page.keyboard.press('?');
    const help = page.locator('dialog.help-dialog');
    await expect(help).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(help).toHaveCount(0);
    await expect(page.locator('.row-menu-list')).toBeVisible();
  });

  test('retiring down to one example keeps the search box, so a search that now finds nothing can still be cleared', async ({ browser }) => {
    const page = await open(browser, `${lib.origin}/#/ledger/examples`);
    await expect(page.locator('.example-card')).toHaveCount(3);
    const find = page.getByRole('searchbox', { name: '修正事例を探す' });
    await find.fill('る');
    await expect(page.locator('.example-card')).toHaveCount(2);
    for (let left = 2; left > 0; left--) {
      await page.locator('.example-card').first().getByRole('button', { name: /^この事例を取り消す：/ }).click();
      await page.getByRole('dialog', { name: 'この事例を取り消しますか' }).getByRole('button', { name: '取り消す' }).click();
      await expect(page.locator('.example-card')).toHaveCount(left - 1);
    }
    await expect(find).toBeVisible();
    await expect(find).toHaveValue('る');
  });
});
