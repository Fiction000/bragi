import { test, expect, type Page } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createDecision, proposeDecision } from '@wle/core';
import { createEditorServer } from '../../server.mjs';

// Proof Bar 4 (Track 4B): seven screens at three widths. On every one of the 21 states: no console error, no uncaught page error,
// nothing drawn past the right or left edge, no filesystem path and no raw decision id in the visible text, no middot in the metadata
// lines, and no legacy vermilion (#A34432) left in any stylesheet.
// Screenshots are written only when BRAGI_EVIDENCE_DIR is set.
const WIDTHS = [{ width: 1440, height: 900 }, { width: 820, height: 1180 }, { width: 390, height: 844 }];
const FAKE_KEY = 'e2e-fake-key';
const json = (value: unknown) => JSON.stringify(value);
const listen = (server: http.Server) => new Promise<number>(resolve => server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port)));

const ARTICLE = '# 終電の設計\n\n駅の時刻表を眺めていると、最後の行だけが妙に重く見える。\n\n## 最後の一本は、逆算で決まる\n\n終電の時刻は、始発から順に積み上げて決めるわけではないらしい。車両基地に戻る時間を足す。\n\nつまり終電とは、何時まで走れるかではなく、何時に止まらなければならないかだ。\n\n<details>\n  <summary>調べた路線の一覧</summary>\n  山手線、中央線、京浜東北線の三路線。\n</details>\n\n## 待つ側の設計\n\n乗り継ぎ駅では、遅れてきた電車を数分だけ待つことがある。\n';
const GLOBAL = 'D-2026-11-16-pages-q01', MEDIUM = 'D-2026-11-17-no-hearsay', DRAFT = 'D-2026-11-18-one-claim';
const HEARSAY = '伝聞の語尾で主張をぼかさない';
const FINDINGS = [
  { id: 'f1', quote: '決めるわけではないらしい。', proposal: '決めるわけではない。', rationale: '「らしい」と伝聞にすると、次の段落の言い切りとかみ合いません。', refs: [MEDIUM] },
  { id: 'f2', quote: '何時に止まらなければならないかだ。', proposal: '何時に止まるかだ。', rationale: '文を短くして言い切ります。', refs: [DRAFT] },
];

const FILESYSTEM_PATH = /(\/Users\/|\/var\/folders\/|\/private\/var\/|\/tmp\/)/;
const RAW_DECISION_ID = /\bD-\d{4}-\d{2}-\d{2}-/;
const MIDDOT = /\u00B7|\s\u30FB\s/;
const METADATA = '.top, .shell-masthead, .mhead, .protected-head, .review-card-head, .judgments-list, .finish-diff-head, .judgment-meta, .doc-medium';
const rgb = (hex: string) => { const n = parseInt(hex.slice(1), 16); return `rgb(${n >> 16}, ${(n >> 8) & 255}, ${n & 255})`; };

// The seven screens never share a failure: each test collects its own errors and reports them with the state that raised them.
function watch(page: Page) {
  const errors: string[] = [];
  page.on('console', message => { if (message.type() === 'error') errors.push(`console: ${message.text()}`); });
  page.on('pageerror', error => errors.push(`pageerror: ${error.message}`));
  return errors;
}

async function proveState(page: Page, errors: string[], name: string, viewport: { width: number; height: number }, evidenceName = name) {
  const found = await page.evaluate(([vw, selector]) => {
    const bad: string[] = [];
    // A box that scrolls on its own (a wide table inside an overflow-x container) may be wider than the screen; what it holds is not drawn past the edge.
    const clippedBy = (el: Element) => { for (let up = el.parentElement; up && up !== document.documentElement; up = up.parentElement) { const x = getComputedStyle(up).overflowX; if (x === 'auto' || x === 'scroll' || x === 'hidden' || x === 'clip') { const r = up.getBoundingClientRect(); if (r.left >= -1 && r.right <= vw + 1) return true; } } return false; };
    for (const el of document.body.querySelectorAll('*')) {
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0' || el.classList.contains('sr-only')) continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      if ((r.left < -1 || r.right > vw + 1) && !clippedBy(el)) bad.push(`${el.tagName.toLowerCase()}.${String((el as HTMLElement).className).slice(0, 40)} [${r.left.toFixed(0)}, ${r.right.toFixed(0)}]`);
    }
    if (document.documentElement.scrollWidth > vw + 1) bad.push(`document scrollWidth ${document.documentElement.scrollWidth}`);
    const metadata = [...document.querySelectorAll(selector)].map(el => (el as HTMLElement).innerText).join('\n');
    const css = [...document.styleSheets].flatMap(sheet => { try { return [...sheet.cssRules].map(rule => rule.cssText); } catch { return []; } }).join('\n');
    return { overflow: bad.slice(0, 8), text: document.body.innerText, metadata, legacy: /a34432/i.test(css) };
  }, [viewport.width, METADATA] as [number, string]);
  expect(found.overflow, `${name} @${viewport.width}: horizontal overflow`).toEqual([]);
  expect(found.text.match(FILESYSTEM_PATH)?.[0] ?? null, `${name} @${viewport.width}: a filesystem path is visible`).toBeNull();
  expect(found.text.match(RAW_DECISION_ID)?.[0] ?? null, `${name} @${viewport.width}: a raw decision id is visible`).toBeNull();
  expect(found.metadata.match(MIDDOT)?.[0] ?? null, `${name} @${viewport.width}: a middot joins metadata`).toBeNull();
  expect(found.legacy, `${name} @${viewport.width}: legacy #A34432 is still in a stylesheet`).toBe(false);
  expect(errors, `${name} @${viewport.width}: console or page errors`).toEqual([]);
  if (process.env.BRAGI_EVIDENCE_DIR) {
    await mkdir(process.env.BRAGI_EVIDENCE_DIR, { recursive: true });
    await page.screenshot({ path: path.join(process.env.BRAGI_EVIDENCE_DIR, `${evidenceName}-${viewport.width}.png`) });
  }
}

type Inline = { output: unknown };
async function startApp(options: { hold?: boolean; empty?: boolean } = {}) {
  const oldUrl = process.env.BRAGI_HERMES_API_URL, oldKey = process.env.BRAGI_HERMES_API_KEY;
  const inputs: string[] = [];
  const inline: Inline = { output: { spans: ['車両基地へ戻る時間を足す。', 'つまり終電とは、何時まで走れるかではなく、何時に止まるかだ。'], rationale: '短く言い切ります。' } };
  let released = !options.hold;
  const hermes = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(chunk as Buffer);
    if (req.method === 'POST' && req.url === '/v1/runs') { inputs.push(JSON.parse(Buffer.concat(chunks).toString()).input); res.writeHead(202, { 'content-type': 'application/json' }); res.end(json({ run_id: `run-${inputs.length}`, status: 'queued' })); return; }
    const match = req.url?.match(/^\/v1\/runs\/run-(\d+)$/);
    if (req.method === 'GET' && match) {
      const input = inputs[Number(match[1]) - 1];
      let output: unknown = inline.output;
      if (/section_id=s-/.test(input)) {
        const sectionId = input.match(/section_id=(s-[a-f0-9]+)/)![1], sectionSha = input.match(/section_sha=([a-f0-9]{64})/)![1];
        output = { findings: FINDINGS.filter(finding => input.includes(finding.quote)).map(finding => ({ finding_id: finding.id, section_id: sectionId, base_revision: sectionSha, anchor: { quote: finding.quote, occurrence: 1 }, category: 'auto', rationale: finding.rationale, proposal: finding.proposal, decision_required: false, source_refs: finding.refs })) };
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(json({ run_id: `run-${match[1]}`, status: released ? 'completed' : 'running', ...(released ? { output: json(output) } : {}) })); return;
    }
    if (req.method === 'GET' && req.url?.includes('/events')) { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(''); return; }
    res.writeHead(404); res.end();
  });
  process.env.BRAGI_HERMES_API_URL = `http://127.0.0.1:${await listen(hermes)}`; process.env.BRAGI_HERMES_API_KEY = FAKE_KEY;
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'bragi-matrix-'));
  const drafts = path.join(tmp, 'drafts'), led = path.join(tmp, 'ledger'), proposals = path.join(tmp, 'proposals');
  await cp(path.resolve('../../packages/core/test/fixtures/drafts'), drafts, { recursive: true });
  await writeFile(path.join(drafts, 'editing-sample/editor-run/05_final/e.md'), ARTICLE);
  const decision = (id: string, scope: 'global' | 'medium' | 'draft', body: string, source: string) => createDecision(led, { id, scope, medium: scope === 'medium' ? 'エッセイ' : null, draft: scope === 'draft' ? 'editing-sample' : null, kind: 'phrasing', status: 'active', decided_by: '著者', decided_at: id.slice(2, 12), source, body });
  await mkdir(led, { recursive: true });
  if (!options.empty) {
    await decision(GLOBAL, 'global', 'ページ番号を本文に書かない。', 'drafts/editing-sample/editor-run/editing-v1#E00 (title: 合成データ：直し中の記事)');
    await decision(MEDIUM, 'medium', `${HEARSAY}。`, 'drafts/removed-essay/editor-run/e#E01 (title: 消えたエッセイ)');
    await decision(DRAFT, 'draft', '一文に条件を三つ以上並べない。', 'drafts/removed-too/copy-review-report-x.md#Q02');
    await proposeDecision(proposals, led, { slug: 'no-negation-tail', proposed_by: 'Bragi', scope: 'medium', medium: 'エッセイ', kind: 'phrasing', source: 'synthetic', body: '打ち消しの一文を足さない。' }, '2026-11-15');
  }
  const answer = { candidates: [{ scope: 'medium', kind: 'phrasing', rule: '要点まとめの見出しは「この記事でわかること」と書く。', why: '見出しを日本語に直していた。', evidence: ['E00'] }], recurrence: [] };
  const server = await createEditorServer({ draftsRoot: drafts, port: 0, github: null, taskNotesDir: null, ledgerDir: led, proposalsDir: proposals, distill: async () => json(answer) });
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const run = (await (await fetch(`${origin}/api/dashboard`)).json()).drafts.find((d: { slug: string }) => d.slug === 'editing-sample').editorRuns[0];
  return { origin, base: `${origin}/r/${run.key}`, editor: `${origin}/r/${run.key}/`, release: () => { released = true; }, posts: inputs, close: async () => {
    await new Promise<void>(resolve => server.close(() => resolve())); await new Promise<void>(resolve => hermes.close(() => resolve())); await rm(tmp, { recursive: true, force: true });
    if (oldUrl === undefined) delete process.env.BRAGI_HERMES_API_URL; else process.env.BRAGI_HERMES_API_URL = oldUrl;
    if (oldKey === undefined) delete process.env.BRAGI_HERMES_API_KEY; else process.env.BRAGI_HERMES_API_KEY = oldKey;
  } };
}

// The desktop server the way the app starts it: with no settings it asks where the writer writes (A-4); with a settings file it opens Settings (A-3).
async function startDesktop(withSettings: boolean) {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-matrix-desktop-')));
  const home = path.join(tmp, 'home'), vault = path.join(home, 'notes'), bin = path.join(tmp, 'bin');
  await mkdir(vault, { recursive: true }); await mkdir(bin);
  await writeFile(path.join(vault, '一.md'), '# 一\n\n本文です。\n');
  const config = path.join(home, 'Library', 'Bragi', 'bragi.config.json');
  if (withSettings) { await mkdir(path.dirname(config), { recursive: true }); await writeFile(config, json({ layout: 'plain', vault, drafts: '.bragi/runs', ledger: '.bragi/ledger', proposals: '.bragi/proposals', agent: 'claude', scope: { kind: 'folder', folders: [] } })); }
  const child: ChildProcess = spawn(process.execPath, [path.resolve('server.mjs'), '--desktop', '--port', '0'], { env: { PATH: `${bin}${path.delimiter}${process.env.PATH}`, HOME: home, TMPDIR: tmp, BRAGI_CONFIG: config }, stdio: ['ignore', 'pipe', 'pipe'] });
  let errors = '';
  child.stderr!.on('data', d => { errors += d; });
  const origin = await new Promise<string>((resolve, reject) => {
    child.stdout!.on('data', d => { const m = /listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(String(d)); if (m) resolve(m[1]); });
    child.on('exit', code => reject(new Error(`server exited ${code}: ${errors}`)));
  });
  return { origin, close: async () => { child.removeAllListeners('exit'); child.kill(); await rm(tmp, { recursive: true, force: true }); } };
}

// Brand Book 5.4: the protected block is an engraved double hairline (outer --rule, 3px of paper, inner --border on --sunken), in monospace, never dashed.
async function expectDoubleRule(page: Page, scheme: 'light' | 'dark' = 'light') {
  const block = page.locator('.protected-block[data-protected="details"]');
  await expect(block).toBeVisible();
  const look = await block.evaluate(el => {
    const outer = getComputedStyle(el), plate = getComputedStyle(el.querySelector('.protected-plate')!), body = getComputedStyle(el.querySelector('.protected-body')!);
    return { outerStyle: outer.borderTopStyle, outerWidth: outer.borderTopWidth, outerColor: outer.borderTopColor, outerRadius: outer.borderTopLeftRadius, gap: outer.paddingTop, outerBg: outer.backgroundColor, plateStyle: plate.borderTopStyle, plateWidth: plate.borderTopWidth, plateColor: plate.borderTopColor, plateBg: plate.backgroundColor, font: body.fontFamily };
  });
  expect(look).toMatchObject({ outerStyle: 'solid', outerWidth: '1px', outerRadius: '2px', gap: '3px', outerBg: 'rgba(0, 0, 0, 0)', plateStyle: 'solid', plateWidth: '1px' });
  expect(look.font).toContain('M PLUS 1 Code');
  expect(look.outerColor).toBe(scheme === 'dark' ? rgb('#4F473E') : rgb('#BFB8AB'));
  expect(look.plateColor).toBe(scheme === 'dark' ? rgb('#37312A') : rgb('#D9D3C7'));
  expect(look.plateBg).toBe(scheme === 'dark' ? rgb('#161311') : rgb('#EEE9DE'));
}

const startReview = async (page: Page) => {
  await expect(page.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'true');
  await expect(async () => { await page.locator('.ProseMirror > h2').first().hover(); await page.getByRole('button', { name: '「最後の一本は、逆算で決まる」の節をレビュー' }).click({ timeout: 2000 }); }).toPass({ timeout: 15_000 });
};
async function selectAcross(page: Page, from: string, to: string) {
  await page.evaluate(([a, b]) => {
    const root = document.querySelector('.ProseMirror') as HTMLElement;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let start: [Node, number] | null = null, end: [Node, number] | null = null, node: Node | null;
    while ((node = walker.nextNode())) {
      const text = node.textContent!;
      if (!start && text.includes(a)) start = [node, text.indexOf(a)];
      if (!end && text.includes(b)) end = [node, text.indexOf(b) + b.length];
    }
    if (!start || !end) throw new Error('Text not found');
    const range = document.createRange(); range.setStart(start[0], start[1]); range.setEnd(end[0], end[1]);
    const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range); root.focus();
  }, [from, to]);
}

for (const viewport of WIDTHS) {
  test.describe(`${viewport.width}px`, () => {
    test.use({ viewport });

    test('1 setup entry (A-4)', async ({ page }) => {
      const errors = watch(page); const app = await startDesktop(false);
      try {
        await page.goto(app.origin);
        await expect(page.getByRole('heading', { name: '原稿の保存先を選ぶ' })).toBeVisible();
        await proveState(page, errors, 'a4-setup', viewport);
      } finally { await app.close(); }
    });

    test('2 drafts list with pending candidates (A-1a / A-1b)', async ({ page }) => {
      const errors = watch(page); const app = await startApp();
      try {
        await page.goto(app.origin);
        await expect(page.getByRole('heading', { level: 1, name: /^下書き/ })).toBeVisible();
        // The waiting candidates show as the sidebar's brass badge, or as the narrow header's 採否待ち link.
        await expect(page.locator('nav.side:not(.is-drawer) a[data-view="proposals"] .side-badge:visible, .mhead-pending:visible').first()).toBeVisible();
        await proveState(page, errors, 'a1-drafts-list', viewport);
      } finally { await app.close(); }
    });

    test('3 editor with a protected block, decisions in force and an in-body proposal card (B-1a / B-1d / C-1)', async ({ page }) => {
      const errors = watch(page); const app = await startApp();
      try {
        await page.goto(app.editor);
        await expect(page.locator('.protected-block[data-protected="details"]')).toBeVisible();
        await expectDoubleRule(page);
        await startReview(page);
        const card = page.locator('.review-card[data-finding-id="f1"]');
        await expect(card).toBeVisible();
        // The decision a proposal followed reads as its statement, never as its id.
        await expect(card.locator('.review-effective strong')).toHaveText(HEARSAY);
        // Plan 2 (A+C): right inspector is closed by default and opens via the top bar toggle.
        await expect(page.getByTestId('inspector-toggle')).toBeVisible();
        await expect(page.getByTestId('judgments-rail')).toHaveCount(0);
        await proveState(page, errors, 'b1a-editor-review', viewport);
        await page.getByTestId('inspector-toggle').click();
        await expect(page.getByTestId('judgments-rail')).toBeVisible();
        await proveState(page, errors, 'b1d-inspector-open', viewport);
      } finally { await app.close(); }
    });

    test('4 editor waiting state (B-1b)', async ({ page }) => {
      const errors = watch(page); const app = await startApp({ hold: true });
      try {
        await page.goto(app.editor);
        await startReview(page);
        await expect(page.getByTestId('review-waiting')).toBeVisible();
        await proveState(page, errors, 'b1b-waiting', viewport);
      } finally { await app.close(); }
    });

    test('5 editor multi-paragraph ⌘K result (B-1c)', async ({ page }) => {
      const errors = watch(page); const app = await startApp();
      try {
        await page.goto(app.editor);
        await expect(page.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'true');
        await selectAcross(page, '車両基地に戻る時間を足す。', '何時に止まらなければならないかだ。');
        await page.keyboard.press('Meta+k');
        const dialog = page.getByRole('dialog', { name: '書き直しの依頼' });
        await expect(dialog).toBeVisible();
        await page.getByRole('textbox', { name: '書き直しの指示' }).fill('もっと短く、言い切りで');
        await page.getByRole('button', { name: '送る' }).click();
        await expect(dialog.getByTestId('inline-diff-row')).toHaveCount(2);
        await proveState(page, errors, 'b1c-cmdk-multiline', viewport);
      } finally { await app.close(); }
    });

    test('6 finish screen with the diff summary and a judgment card (A-2)', async ({ page }) => {
      const errors = watch(page); const app = await startApp();
      try {
        const first = await (await fetch(`${app.base}/api/drafts/editing-v1`)).json();
        const markdown = ARTICLE.replace('# 終電の設計', '# 終電のしくみ').replace('決めるわけではないらしい。', '決めるわけではない。').replace('何時に止まらなければならないかだ。', '何時に止まるかだ。');
        const put = await fetch(`${app.base}/api/drafts/editing-v1`, { method: 'PUT', headers: { 'content-type': 'application/json', origin: app.origin }, body: json({ state: { markdown, notes: [] }, baseRevision: first.revision }) });
        expect(put.status).toBe(200);
        await page.goto(app.editor);
        await page.locator('header.top').getByRole('button', { name: '編集を完了' }).click();
        await page.locator('dialog[open]').getByRole('button', { name: '編集を完了' }).click();
        await expect(page.locator('article.judgment').first()).toBeVisible();
        const columns = await page.locator('.completion-column').evaluate(el => getComputedStyle(el).gridTemplateColumns.split(' ').length);
        expect(columns, `finish @${viewport.width}: ${viewport.width >= 960 ? 'two columns' : 'one column'}`).toBe(viewport.width >= 960 ? 2 : 1);
        if (viewport.width >= 960) {
          // The primary action sits under the judgments, inside a 900px-high window.
          const cta = (await page.locator('.completion-actions .btn-primary').first().boundingBox())!;
          expect(cta.y + cta.height, 'finish: the primary action fits above the 900px fold').toBeLessThanOrEqual(900);
          const [diff, judgments] = await Promise.all([page.locator('.finish-diff').boundingBox(), page.locator('.judgments').boundingBox()]);
          expect(judgments!.x).toBeGreaterThan(diff!.x + diff!.width);
          expect(cta.x).toBeGreaterThanOrEqual(judgments!.x - 1);
        }
        const card = await page.locator('article.judgment').first().evaluate(el => { const s = getComputedStyle(el); return { border: s.borderTopWidth, radius: s.borderTopLeftRadius, shadow: s.boxShadow }; });
        expect(card).toEqual({ border: '1px', radius: '2px', shadow: 'none' });
        await proveState(page, errors, 'a2-finish', viewport);
      } finally { await app.close(); }
    });

    test('7 ledger with decisions, ledger with none, and Settings (A-3)', async ({ page }) => {
      const errors = watch(page);
      const app = await startApp();
      try {
        await page.goto(`${app.origin}/#/ledger`);
        await expect(page.getByRole('heading', { name: 'スタイルルール', level: 1 })).toBeVisible();
        await expect(page.locator('.decision-table tbody tr')).toHaveCount(3);
        await proveState(page, errors, 'a3-ledger', viewport);
      } finally { await page.goto('about:blank'); await app.close(); }
      const empty = await startApp({ empty: true });
      try {
        await page.goto(`${empty.origin}/#/ledger`);
        await expect(page.getByRole('heading', { name: 'スタイルルール', level: 1 })).toBeVisible();
        await expect(page.locator('.dash-empty')).toBeVisible();
        await expect(page.locator('.decision-table')).toHaveCount(0);
        await proveState(page, errors, 'a3-ledger-empty', viewport);
      } finally { await page.goto('about:blank'); await empty.close(); }
      const desktop = await startDesktop(true);
      try {
        await page.goto(`${desktop.origin}/#/settings`);
        await expect(page.locator('main.settings')).toBeVisible();
        await proveState(page, errors, 'a3-settings', viewport);
      } finally { await desktop.close(); }
    });
  });
}

// Direction B dark (Brand Book 9): the screens that matter at night keep the night paper and the darker obsidian masthead,
// draw nothing past the edge and raise no console error.
const DARK = { paper: rgb('#1B1815'), masthead: rgb('#110F0D') };
const DARK_STATES: { name: string; width: number; height: number; screen: 'drafts' | 'editor' | 'finish' | 'settings' }[] = [
  { name: 'drafts', width: 1440, height: 900, screen: 'drafts' },
  { name: 'editor', width: 1440, height: 900, screen: 'editor' },
  { name: 'finish', width: 1440, height: 900, screen: 'finish' },
  { name: 'settings', width: 1440, height: 900, screen: 'settings' },
  { name: 'editor', width: 390, height: 844, screen: 'editor' },
  { name: 'finish', width: 390, height: 844, screen: 'finish' },
];
test.describe('dark', () => {
  for (const state of DARK_STATES) {
    test(`${state.name} @${state.width}`, async ({ page }) => {
      await page.setViewportSize({ width: state.width, height: state.height });
      await page.emulateMedia({ colorScheme: 'dark' });
      const errors = watch(page);
      const viewport = { width: state.width, height: state.height };
      const settings = state.screen === 'settings' ? await startDesktop(true) : null;
      const app = settings ? null : await startApp();
      try {
        if (settings) { await page.goto(`${settings.origin}/#/settings`); await expect(page.locator('main.settings')).toBeVisible(); }
        else if (state.screen === 'drafts') { await page.goto(app!.origin); await expect(page.getByRole('heading', { level: 1, name: /^下書き/ })).toBeVisible(); }
        else if (state.screen === 'editor') {
          await page.goto(app!.editor);
          await expectDoubleRule(page, 'dark');
          await startReview(page);
          await expect(page.locator('.review-card[data-finding-id="f1"]')).toBeVisible();
          const card = await page.locator('.review-card[data-finding-id="f1"]').evaluate(el => { const s = getComputedStyle(el); return { bg: s.backgroundColor, shadow: s.boxShadow, radius: s.borderTopLeftRadius, number: getComputedStyle(el.querySelector('.review-card-number')!).color }; });
          expect(card).toEqual({ bg: rgb('#24201C'), shadow: 'none', radius: '2px', number: rgb('#E0BC72') });
          expect(await page.locator('.review-card[data-finding-id="f1"] .review-diff del').first().evaluate(el => getComputedStyle(el).color)).toBe(rgb('#C0B9AC'));
          // The second proposal is folded under the first; opening it shows a diff with an insertion, in brass with a brass underline.
          await page.locator('[data-pill-finding-id="f2"]').click();
          const ins = page.locator('.review-card[data-finding-id="f2"] .review-diff ins').first();
          await expect(ins).toBeVisible();
          expect(await ins.evaluate(el => { const s = getComputedStyle(el); return { color: s.color, line: s.textDecorationColor, kind: s.textDecorationLine }; })).toEqual({ color: rgb('#E0BC72'), line: rgb('#D4AD63'), kind: 'underline' });
        } else {
          const first = await (await fetch(`${app!.base}/api/drafts/editing-v1`)).json();
          const markdown = ARTICLE.replace('# 終電の設計', '# 終電のしくみ').replace('決めるわけではないらしい。', '決めるわけではない。').replace('何時に止まらなければならないかだ。', '何時に止まるかだ。');
          expect((await fetch(`${app!.base}/api/drafts/editing-v1`, { method: 'PUT', headers: { 'content-type': 'application/json', origin: app!.origin }, body: json({ state: { markdown, notes: [] }, baseRevision: first.revision }) })).status).toBe(200);
          await page.goto(app!.editor);
          await page.locator('header.top').getByRole('button', { name: '編集を完了' }).click();
          await page.locator('dialog[open]').getByRole('button', { name: '編集を完了' }).click();
          await expect(page.locator('article.judgment').first()).toBeVisible();
        }
        const look = await page.evaluate(() => ({
          paper: getComputedStyle(document.documentElement).getPropertyValue('--paper').trim().toLowerCase(),
          body: getComputedStyle(document.body).backgroundColor,
          topBar: document.querySelector('header.top') ? getComputedStyle(document.querySelector('header.top')!).backgroundColor : null,
          side: document.querySelector('nav.side') ? getComputedStyle(document.querySelector('nav.side')!).backgroundColor : null,
        }));
        expect(look.paper).toBe('#1b1815');
        expect(look.body).toBe(DARK.paper);
        if (look.topBar) expect(look.topBar).toBe(DARK.paper);
        if (look.side) expect(look.side).toBe(rgb('#161311'));
        await proveState(page, errors, `dark-${state.screen}`, viewport);
        if (process.env.BRAGI_EVIDENCE_DIR) {
          await mkdir(process.env.BRAGI_EVIDENCE_DIR, { recursive: true });
          const file = state.screen === 'editor' && state.width === 1440 ? 'editor-dark-1440.png' : `${state.screen}-dark-${state.width}.png`;
          await page.screenshot({ path: path.join(process.env.BRAGI_EVIDENCE_DIR, file) });
          if (state.screen === 'editor' && state.width === 1440) {
            await page.locator('.review-card').first().screenshot({ path: path.join(process.env.BRAGI_EVIDENCE_DIR, 'review-card-dark.png') });
            await page.locator('.protected-block').first().screenshot({ path: path.join(process.env.BRAGI_EVIDENCE_DIR, 'protected-dark-1440.png') });
          }
        }
      } finally { await page.goto('about:blank'); await (settings ?? app!).close(); }
    });
  }

  test('the ⌘K card keeps its overlay shadow and brass insertions at night', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: 'dark' });
    const errors = watch(page); const app = await startApp();
    try {
      await page.goto(app.editor);
      await expect(page.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'true');
      await selectAcross(page, '車両基地に戻る時間を足す。', '何時に止まらなければならないかだ。');
      await page.keyboard.press('Meta+k');
      const dialog = page.getByRole('dialog', { name: '書き直しの依頼' });
      await expect(dialog).toBeVisible();
      await page.getByRole('textbox', { name: '書き直しの指示' }).fill('もっと短く、言い切りで');
      await page.getByRole('button', { name: '送る' }).click();
      await expect(dialog.getByTestId('inline-diff-row')).toHaveCount(2);
      const look = await dialog.evaluate(el => { const s = getComputedStyle(el); return { bg: s.backgroundColor, border: s.borderTopColor, radius: s.borderTopLeftRadius, shadow: s.boxShadow }; });
      expect(look).toMatchObject({ bg: rgb('#24201C'), border: rgb('#4F473E'), radius: '2px' });
      expect(look.shadow).not.toBe('none');
      expect(await dialog.locator('ins').first().evaluate(el => getComputedStyle(el).color)).toBe(rgb('#E0BC72'));
      expect(await dialog.locator('del').first().evaluate(el => getComputedStyle(el).color)).toBe(rgb('#C0B9AC'));
      await proveState(page, errors, 'dark-cmdk', { width: 1440, height: 900 });
      if (process.env.BRAGI_EVIDENCE_DIR) { await mkdir(process.env.BRAGI_EVIDENCE_DIR, { recursive: true }); await page.screenshot({ path: path.join(process.env.BRAGI_EVIDENCE_DIR, 'cmdk-dark-1440.png') }); }
    } finally { await page.goto('about:blank'); await app.close(); }
  });
});
