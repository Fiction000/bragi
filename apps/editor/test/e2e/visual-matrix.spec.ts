import { test, expect, type Page } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createDecision, proposeDecision } from '@wle/core';
import { createEditorServer } from '../../server.mjs';

// Proof Bar 4 (Track 4B): seven screens at three widths. On every one of the 21 states: no console error, no uncaught page error,
// nothing drawn past the right or left edge, no filesystem path and no raw decision id in the visible text.
// Screenshots are written only when BRAGI_EVIDENCE_DIR is set.
const WIDTHS = [{ width: 1440, height: 900 }, { width: 820, height: 900 }, { width: 390, height: 844 }];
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

// The seven screens never share a failure: each test collects its own errors and reports them with the state that raised them.
function watch(page: Page) {
  const errors: string[] = [];
  page.on('console', message => { if (message.type() === 'error') errors.push(`console: ${message.text()}`); });
  page.on('pageerror', error => errors.push(`pageerror: ${error.message}`));
  return errors;
}

async function proveState(page: Page, errors: string[], name: string, viewport: { width: number; height: number }) {
  const found = await page.evaluate(vw => {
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
    return { overflow: bad.slice(0, 8), text: document.body.innerText };
  }, viewport.width);
  expect(found.overflow, `${name} @${viewport.width}: horizontal overflow`).toEqual([]);
  expect(found.text.match(FILESYSTEM_PATH)?.[0] ?? null, `${name} @${viewport.width}: a filesystem path is visible`).toBeNull();
  expect(found.text.match(RAW_DECISION_ID)?.[0] ?? null, `${name} @${viewport.width}: a raw decision id is visible`).toBeNull();
  expect(errors, `${name} @${viewport.width}: console or page errors`).toEqual([]);
  if (process.env.BRAGI_EVIDENCE_DIR) {
    await mkdir(process.env.BRAGI_EVIDENCE_DIR, { recursive: true });
    await page.screenshot({ path: path.join(process.env.BRAGI_EVIDENCE_DIR, `${name}-${viewport.width}.png`) });
  }
}

type Inline = { output: unknown };
async function startApp(options: { hold?: boolean; empty?: boolean } = {}) {
  const oldUrl = process.env.BRAGI_HERMES_API_URL, oldKey = process.env.BRAGI_HERMES_API_KEY;
  const inputs: string[] = [];
  const inline: Inline = { output: { spans: ['車両基地に戻る時間を足す。', 'つまり終電とは、何時まで走れるかではなく、何時に止まらなければならないかだ。'], rationale: '短く言い切ります。' } };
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

const startReview = async (page: Page) => {
  await expect(page.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'true');
  await expect(async () => { await page.locator('.ProseMirror > h2').first().hover(); await page.getByRole('button', { name: '「最後の一本は、逆算で決まる」の節を見てもらう' }).click({ timeout: 2000 }); }).toPass({ timeout: 15_000 });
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
        await expect(page.getByRole('heading', { name: 'どこで書いていますか' })).toBeVisible();
        await proveState(page, errors, 'a4-setup', viewport);
      } finally { await app.close(); }
    });

    test('2 drafts list with pending candidates (A-1a / A-1b)', async ({ page }) => {
      const errors = watch(page); const app = await startApp();
      try {
        await page.goto(app.origin);
        await expect(page.getByRole('heading', { name: '下書き' })).toBeVisible();
        await expect(page.getByText(/判断の候補が 1 件|打ち消しの一文を足さない/).first()).toBeVisible();
        await proveState(page, errors, 'a1-drafts-list', viewport);
      } finally { await app.close(); }
    });

    test('3 editor with a protected block, decisions in force and an in-body proposal card (B-1a / B-1d / C-1)', async ({ page }) => {
      const errors = watch(page); const app = await startApp();
      try {
        await page.goto(app.editor);
        await expect(page.locator('.protected-block[data-protected="details"]')).toBeVisible();
        await startReview(page);
        const card = page.locator('.review-card[data-finding-id="f1"]');
        await expect(card).toBeVisible();
        // The decision a proposal followed reads as its statement, never as its id.
        await expect(card.locator('.review-effective strong')).toHaveText(HEARSAY);
        if (viewport.width >= 1424) await expect(page.getByTestId('judgments-rail')).toBeVisible();
        else await expect(page.getByTestId('judgments-chip')).toBeVisible();
        await proveState(page, errors, 'b1a-editor-review', viewport);
        if (viewport.width < 1424) { await page.getByTestId('judgments-chip').click(); await expect(page.getByTestId('judgments-pop')).toBeVisible(); await proveState(page, errors, 'b1d-judgments-chip', viewport); }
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
        const dialog = page.getByRole('dialog', { name: 'インライン依頼' });
        await expect(dialog).toBeVisible();
        await page.getByRole('textbox', { name: '依頼' }).fill('もっと短く、言い切りで');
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
        await page.locator('header.top').getByRole('button', { name: '直し終えた' }).click();
        await expect(page.locator('article.judgment').first()).toBeVisible();
        await proveState(page, errors, 'a2-finish', viewport);
      } finally { await app.close(); }
    });

    test('7 ledger with decisions, ledger with none, and Settings (A-3)', async ({ page }) => {
      const errors = watch(page);
      const app = await startApp();
      try {
        await page.goto(`${app.origin}/#/ledger`);
        await expect(page.getByRole('heading', { name: '判断台帳', level: 1 })).toBeVisible();
        await expect(page.locator('.decision-table tbody tr')).toHaveCount(3);
        await proveState(page, errors, 'a3-ledger', viewport);
      } finally { await page.goto('about:blank'); await app.close(); }
      const empty = await startApp({ empty: true });
      try {
        await page.goto(`${empty.origin}/#/ledger`);
        await expect(page.getByRole('heading', { name: '判断台帳', level: 1 })).toBeVisible();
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
