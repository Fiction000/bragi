// Editing an agent's rewrite in place: a click on the yellow words opens them as real text (the original stays as a
// struck widget), typing and IME work as anywhere else, and accept / reject / back-to-proposal are one undo step each.
import { test, expect, webkit, type Page } from '@playwright/test';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { examplesDirFor } from '@wle/core';
import { createEditorServer } from '../../server.mjs';

const fixture = path.resolve('test/fixtures/run');
const QUOTE = 'Replace this phrase.';
const PROPOSAL = 'Use this wording.';
const ORIGINAL = `# Direct edit\n\n${QUOTE}\n\nKeep this paragraph.\n`;
const withText = (text: string) => `# Direct edit\n\n${text}\n\nKeep this paragraph.\n`;

type Draft = { id: string; title: string; markdown: string };
type Proposals = { selection: { from: number; to: number }; items: { id: string; status: string; from: number; to: number; current?: string; touched?: boolean }[]; undo: boolean; redo: boolean };

async function serve(drafts: Draft[] = [{ id: 'direct', title: 'Direct edit', markdown: ORIGINAL }], options: Record<string, unknown> = {}) {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-direct-edit-e2e-'));
  const run = path.join(tmp, 'run');
  await cp(fixture, run, { recursive: true });
  const listing = JSON.parse(await readFile(path.join(run, 'editor-targets.json'), 'utf8'));
  listing.targets = drafts.map(({ id, title }) => ({ id, title, medium: 'Synthetic', version: 'test', source: `05_final/${id}.md` }));
  await writeFile(path.join(run, 'editor-targets.json'), JSON.stringify(listing));
  for (const draft of drafts) await writeFile(path.join(run, `05_final/${draft.id}.md`), draft.markdown);
  const server = await createEditorServer({ run, port: 0, ...options });
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const file = (name: string, id = drafts[0].id) => readFile(path.join(run, '05_final/editor', id, name), 'utf8').catch(() => null);
  const close = async () => { await new Promise<void>(resolve => server.close(() => resolve())); await rm(tmp, { recursive: true, force: true }); };
  return { origin, run, tmp, file, close };
}

async function start(page: Page, origin: string) {
  await page.goto(`${origin}/?__test=1`);
  await expect(page.locator('.ProseMirror')).toContainText('Keep this paragraph.');
  await page.waitForFunction(() => typeof (window as Window & { __bragiInjectSuggestion?: unknown }).__bragiInjectSuggestion === 'function');
}
async function inject(page: Page, quote = QUOTE, replacement = PROPOSAL) {
  expect(await page.evaluate(([q, r]) => (window as Window & { __bragiInjectSuggestion?: (quote: string, replacement: string) => boolean }).__bragiInjectSuggestion?.(q, r) ?? false, [quote, replacement])).toBe(true);
}
const proposals = (page: Page) => page.evaluate(() => (window as Window & { __bragiProposals?: () => unknown }).__bragiProposals!()) as Promise<Proposals>;
const setSelection = (page: Page, from: number, to = from) => page.evaluate(([f, t]) => (window as Window & { __bragiSetSelection?: (from: number, to: number) => void }).__bragiSetSelection!(f, t), [from, to]);
const first = async (page: Page) => (await proposals(page)).items[0];
const pendingWidget = (page: Page) => page.locator('.suggestion-inserted[data-proposal-widget]');
const struckWidget = (page: Page) => page.locator('.suggestion-deleted[data-proposal-widget]');

// The middle-left of character `k` of the yellow proposal widget, in page coordinates.
async function charPoint(page: Page, k: number, selector = '.suggestion-inserted[data-proposal-widget]') {
  return page.evaluate(([index, css]) => {
    const widget = document.querySelector(css as string)!;
    const node = document.createTreeWalker(widget, NodeFilter.SHOW_TEXT).nextNode()!;
    const at = Math.min(index as number, node.textContent!.length - 1);
    const range = document.createRange();
    range.setStart(node, at); range.setEnd(node, at + 1);
    const rect = range.getBoundingClientRect();
    return { x: (index as number) > at ? rect.right - 1 : rect.left + Math.min(2, rect.width * 0.25), y: rect.top + rect.height / 2 };
  }, [k, selector] as const);
}
async function openAt(page: Page, k: number) {
  const point = await charPoint(page, k);
  await page.mouse.click(point.x, point.y);
  await expect.poll(async () => (await first(page))?.status).toBe('adopted');
}
const paragraphText = (page: Page) => page.locator('.ProseMirror p').first();

test('baseline: clicking a character of the yellow proposal and typing edits the proposal in place', async ({ page }) => {
  const app = await serve();
  try {
    await start(page, app.origin);
    await inject(page);
    const point = await charPoint(page, 3, '.suggestion-inserted');
    await page.mouse.click(point.x, point.y);
    await page.keyboard.type('X');
    await expect(page.locator('.suggestion-deleted')).toHaveText(QUOTE);
    await expect.poll(async () => (await (await page.request.get(`${app.origin}/api/drafts/direct`)).json()).state.markdown, { timeout: 5000 }).toBe(withText('UseX this wording.'));
  } finally { await app.close(); }
});

test('baseline: undo right after accepting brings the proposal back', async ({ page }) => {
  const app = await serve();
  try {
    await start(page, app.origin);
    await inject(page);
    await page.getByRole('button', { name: '採用', exact: true }).click();
    await expect(page.locator('.ProseMirror p').first()).toHaveText(PROPOSAL);
    await page.locator('.ProseMirror p').nth(1).click();
    await page.keyboard.press('ControlOrMeta+z');
    await expect(page.locator('.suggestion-deleted')).toHaveText(QUOTE);
    await expect(page.locator('.suggestion-inserted')).toHaveText(PROPOSAL);
    await expect(page.locator('.suggestion-item')).toHaveCount(1);
  } finally { await app.close(); }
});

test('E1 a click on character k puts the caret at from + k; typing there keeps the struck original and the list says it is being edited', async ({ page }) => {
  const app = await serve();
  try {
    await start(page, app.origin);
    await inject(page);
    const { from } = await first(page);
    await openAt(page, 3);
    expect((await proposals(page)).selection).toEqual({ from: from + 3, to: from + 3 });
    await page.keyboard.type('X');
    expect(await first(page)).toMatchObject({ status: 'adopted', current: 'UseX this wording.', touched: true });
    await expect(struckWidget(page)).toHaveText(QUOTE);
    await expect(paragraphText(page)).toHaveText(QUOTE + 'UseX this wording.');
    await expect(page.locator('.suggestion-item.adopted .suggestion-state')).toHaveText('編集中');
    await expect(page.locator('.suggestion-item.adopted ins')).toHaveText('UseX this wording.');
    await expect.poll(() => app.file('nat-final.md')).toBe(withText('UseX this wording.'));
    await expect.poll(async () => JSON.parse((await app.file('suggestions.json')) ?? '[]').map((item: { status: string; current?: string }) => [item.status, item.current])).toEqual([['adopted', 'UseX this wording.']]);
  } finally { await app.close(); }
});

// Japanese input through the browser's own composition path: what is being converted shows, and the commit lands once.
const IME_CASES = [
  { name: 'start', k: 0, whole: false, expected: `改${PROPOSAL}` },
  { name: 'middle', k: 4, whole: false, expected: 'Use 改this wording.' },
  { name: 'end', k: PROPOSAL.length, whole: false, expected: `${PROPOSAL}改` },
  { name: 'whole selection', k: PROPOSAL.length, whole: true, expected: '改' },
];
for (const ime of IME_CASES) {
  test(`E2 IME composition at the ${ime.name} of an opened proposal shows while converting and commits once inside it`, async ({ page }) => {
    const app = await serve();
    try {
      await start(page, app.origin);
      await inject(page);
      await openAt(page, ime.k);
      if (ime.whole) { const { from, to } = await first(page); await setSelection(page, from, to); }
      const puts: string[] = [];
      page.on('request', request => { if (request.method() === 'PUT') puts.push(request.postData() ?? ''); });
      const cdp = await page.context().newCDPSession(page);
      await cdp.send('Input.imeSetComposition', { text: 'か', selectionStart: 1, selectionEnd: 1 });
      await cdp.send('Input.imeSetComposition', { text: 'かい', selectionStart: 2, selectionEnd: 2 });
      await expect(paragraphText(page)).toContainText('かい');
      expect((await first(page)).status).toBe('adopted');
      await cdp.send('Input.insertText', { text: '改' });
      await expect.poll(async () => (await first(page))?.current).toBe(ime.expected);
      expect(await first(page)).toMatchObject({ status: 'adopted', touched: true });
      await expect(struckWidget(page)).toHaveText(QUOTE);
      await expect(paragraphText(page)).toHaveText(QUOTE + ime.expected);
      await expect.poll(() => app.file('nat-final.md')).toBe(withText(ime.expected));
      expect(puts.some(body => { try { return String(JSON.parse(body)?.state?.markdown ?? '').includes('かい'); } catch { return body.includes('かい'); } })).toBe(false);
    } finally { await app.close(); }
  });
}

test('E2 input the browser applies to the DOM itself (execCommand insertText) is read back inside the opened proposal', async ({ page }) => {
  const app = await serve();
  try {
    await start(page, app.origin);
    await inject(page);
    await openAt(page, 0);
    let { from, to } = await first(page);
    await setSelection(page, from + 4, from + 8);
    await page.evaluate(() => document.execCommand('insertText', false, 'that'));
    await expect.poll(async () => (await first(page))?.current).toBe('Use that wording.');
    ({ from, to } = await first(page));
    await setSelection(page, from, to);
    await page.evaluate(() => document.execCommand('insertText', false, '自分の言葉。'));
    await expect.poll(async () => await first(page)).toMatchObject({ status: 'adopted', current: '自分の言葉。' });
    await expect(struckWidget(page)).toHaveText(QUOTE);
    await expect.poll(() => app.file('nat-final.md')).toBe(withText('自分の言葉。'));
  } finally { await app.close(); }
});

test('E3 edit, accept, undo, redo: each is one step and the files follow', async ({ page }) => {
  const app = await serve();
  try {
    await start(page, app.origin);
    await inject(page);
    await openAt(page, PROPOSAL.length);
    await page.keyboard.type(' Mine');
    const edited = `${PROPOSAL} Mine`;
    await expect.poll(() => app.file('nat-final.md')).toBe(withText(edited));
    await page.getByRole('button', { name: '採用', exact: true }).click();
    await expect(page.locator('.suggestion-item')).toHaveCount(0);
    await expect(struckWidget(page)).toHaveCount(0);
    await expect.poll(() => app.file('suggestions.json')).toBe('[]\n');
    expect(await app.file('nat-final.md')).toBe(withText(edited));
    await page.locator('.ProseMirror p').nth(1).click();
    await page.keyboard.press('ControlOrMeta+z');
    expect(await first(page)).toMatchObject({ status: 'adopted', current: edited });
    await expect(struckWidget(page)).toHaveText(QUOTE);
    await expect.poll(async () => JSON.parse((await app.file('suggestions.json')) ?? '[]').map((item: { status: string; current?: string }) => [item.status, item.current])).toEqual([['adopted', edited]]);
    expect(await app.file('nat-final.md')).toBe(withText(edited));
    await page.keyboard.press('ControlOrMeta+Shift+z');
    await expect(page.locator('.suggestion-item')).toHaveCount(0);
    await expect.poll(() => app.file('suggestions.json')).toBe('[]\n');
    expect(await app.file('nat-final.md')).toBe(withText(edited));
  } finally { await app.close(); }
});

test('E3 ⌘Enter accepts the opened proposal the caret is in', async ({ page }) => {
  const app = await serve();
  try {
    await start(page, app.origin);
    await inject(page);
    await openAt(page, PROPOSAL.length);
    await page.keyboard.type('!');
    await page.keyboard.press('ControlOrMeta+Enter');
    await expect(page.locator('.suggestion-item')).toHaveCount(0);
    await expect(paragraphText(page)).toHaveText(`${PROPOSAL}!`);
    await page.keyboard.press('ControlOrMeta+z');
    expect(await first(page)).toMatchObject({ status: 'adopted', current: `${PROPOSAL}!` });
  } finally { await app.close(); }
});

test('E4 edit then reject writes the original bytes back; undo brings the edited words', async ({ page }) => {
  const app = await serve();
  try {
    await start(page, app.origin);
    await inject(page);
    await openAt(page, 0);
    await page.keyboard.type('Please ');
    await expect.poll(() => app.file('nat-final.md')).toBe(withText(`Please ${PROPOSAL}`));
    await page.getByRole('button', { name: '使わない' }).click();
    await expect(page.locator('.suggestion-item')).toHaveCount(0);
    await expect(paragraphText(page)).toHaveText(QUOTE);
    await expect.poll(() => app.file('nat-final.md')).toBe(ORIGINAL);
    await expect.poll(() => app.file('suggestions.json')).toBe('[]\n');
    await page.locator('.ProseMirror p').nth(1).click();
    await page.keyboard.press('ControlOrMeta+z');
    expect(await first(page)).toMatchObject({ status: 'adopted', current: `Please ${PROPOSAL}` });
    await expect.poll(() => app.file('nat-final.md')).toBe(withText(`Please ${PROPOSAL}`));
  } finally { await app.close(); }
});

test('E4 back to the proposal drops the edits in one undoable step', async ({ page }) => {
  const app = await serve();
  try {
    await start(page, app.origin);
    await inject(page);
    await openAt(page, PROPOSAL.length);
    await page.keyboard.type(' Mine');
    await page.getByRole('button', { name: '案に戻す' }).click();
    expect(await first(page)).toMatchObject({ status: 'adopted', current: PROPOSAL, touched: false });
    await expect(page.getByRole('button', { name: '案に戻す' })).toBeDisabled();
    await page.keyboard.press('ControlOrMeta+z');
    expect(await first(page)).toMatchObject({ status: 'adopted', current: `${PROPOSAL} Mine` });
  } finally { await app.close(); }
});

test('E5 a look without typing closes again and never reaches a save, the file, or the changed marks', async ({ page }) => {
  const app = await serve();
  try {
    await start(page, app.origin);
    await inject(page);
    await expect.poll(async () => JSON.parse((await app.file('suggestions.json')) ?? '[]').length).toBe(1);
    await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'saved');
    const before = { file: await app.file('nat-final.md'), sidecar: await app.file('suggestions.json'), changed: await page.locator('[data-changed="true"]').count() };
    const puts: string[] = [];
    page.on('request', request => { if (request.method() === 'PUT') puts.push(request.postData() ?? ''); });
    for (const k of [0, 5, PROPOSAL.length]) {
      await openAt(page, k);
      expect(await page.locator('[data-changed="true"]').count()).toBe(before.changed);
      await page.locator('.ProseMirror p').nth(1).click();
      await expect.poll(async () => (await first(page)).status).toBe('pending');
      await expect(pendingWidget(page)).toHaveText(PROPOSAL);
      await expect(paragraphText(page)).toHaveText(QUOTE + PROPOSAL);
    }
    await page.waitForTimeout(1500);
    expect(puts).toEqual([]);
    await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'saved');
    expect({ file: await app.file('nat-final.md'), sidecar: await app.file('suggestions.json'), changed: await page.locator('[data-changed="true"]').count() }).toEqual(before);
    expect((await proposals(page)).undo).toBe(false);
  } finally { await app.close(); }
});

test('E5 a save that falls while a proposal is open but untouched writes the original, not the proposal', async ({ page }) => {
  const app = await serve();
  try {
    await start(page, app.origin);
    await inject(page);
    await openAt(page, 5);
    // Another answer arrives while the caret still rests in the opened words: the save it brings sees the original.
    await inject(page, 'Keep this paragraph.', 'Keep this one.');
    await expect.poll(async () => JSON.parse((await app.file('suggestions.json')) ?? '[]').length).toBe(2);
    expect((await first(page)).status).toBe('adopted');
    expect(await app.file('nat-final.md')).toBe(ORIGINAL);
    expect(JSON.parse((await app.file('suggestions.json'))!).map((item: { status: string; current?: string }) => [item.status, item.current ?? null])).toEqual([['pending', null], ['pending', null]]);
  } finally { await app.close(); }
});

// The proposal sits after other words in its paragraph, so typing over all of it does not start a paragraph.
const MID = `# Direct edit\n\nLead words. ${QUOTE}\n\nKeep this paragraph.\n`;
for (const input of ['keyboard', 'execCommand', 'ime'] as const) {
  test(`G1 typing over all of an opened proposal in mid-paragraph (${input}) keeps it opened, with the new words in it`, async ({ page }) => {
    const app = await serve([{ id: 'direct', title: 'Direct edit', markdown: MID }]);
    try {
      await start(page, app.origin);
      await inject(page);
      await openAt(page, 3);
      const { from, to } = await first(page);
      await setSelection(page, from, to);
      if (input === 'keyboard') await page.keyboard.type('New words.');
      else if (input === 'execCommand') await page.evaluate(() => document.execCommand('insertText', false, 'New words.'));
      else {
        const cdp = await page.context().newCDPSession(page);
        await cdp.send('Input.imeSetComposition', { text: 'New', selectionStart: 3, selectionEnd: 3 });
        await cdp.send('Input.imeSetComposition', { text: 'New words.', selectionStart: 10, selectionEnd: 10 });
        await cdp.send('Input.insertText', { text: 'New words.' });
      }
      await expect.poll(async () => await first(page)).toMatchObject({ status: 'adopted', current: 'New words.', touched: true });
      await expect(struckWidget(page)).toHaveText(QUOTE);
      await expect.poll(() => app.file('nat-final.md')).toBe(`# Direct edit\n\nLead words. New words.\n\nKeep this paragraph.\n`);
    } finally { await app.close(); }
  });
}

test('G1 typing over the whole paragraph around an opened proposal keeps it opened, with the new words in it', async ({ page }) => {
  const app = await serve([{ id: 'direct', title: 'Direct edit', markdown: MID }]);
  try {
    await start(page, app.origin);
    await inject(page);
    await openAt(page, 3);
    const { from, to } = await first(page);
    await setSelection(page, from - 'Lead words. '.length, to);
    await page.keyboard.type('New words.');
    await expect.poll(async () => await first(page)).toMatchObject({ status: 'adopted', current: 'New words.', touched: true });
    await expect.poll(() => app.file('nat-final.md')).toBe(`# Direct edit\n\nNew words.\n\nKeep this paragraph.\n`);
  } finally { await app.close(); }
});

test('G1 deleting all of an opened proposal says it no longer applies, and undo brings the opened words back', async ({ page }) => {
  const app = await serve([{ id: 'direct', title: 'Direct edit', markdown: MID }]);
  try {
    await start(page, app.origin);
    await inject(page);
    await openAt(page, PROPOSAL.length);
    const { from, to } = await first(page);
    await setSelection(page, from, to);
    await page.keyboard.press('Backspace');
    await expect.poll(async () => (await first(page))?.status).toBe('invalid');
    await expect(page.locator('.suggestion-item.invalid strong')).toHaveText('元の文が変わったので、この提案は使えません');
    await expect.poll(async () => JSON.parse((await app.file('suggestions.json')) ?? '[]').map((item: { status: string }) => item.status)).toEqual(['invalid']);
    await page.keyboard.press('ControlOrMeta+z');
    await expect.poll(async () => await first(page)).toMatchObject({ status: 'adopted', current: PROPOSAL });
    await expect(struckWidget(page)).toHaveText(QUOTE);
  } finally { await app.close(); }
});

for (const k of [0, 1]) {
  test(`G7 a click on the right half of a character outside the BMP (${k}) puts the caret after it, never inside its surrogate pair`, async ({ page }) => {
    const app = await serve();
    try {
      await start(page, app.origin);
      await inject(page, QUOTE, '\u{20BB7}\u{1F600} wording.');
      // Character k is one code point, two UTF-16 units of the text.
      const point = await page.evaluate(index => {
        const node = document.createTreeWalker(document.querySelector('.suggestion-inserted[data-proposal-widget]')!, NodeFilter.SHOW_TEXT).nextNode()!;
        const range = document.createRange();
        range.setStart(node, index * 2); range.setEnd(node, index * 2 + 2);
        const rect = range.getBoundingClientRect();
        return { x: rect.left + rect.width * 0.75, y: rect.top + rect.height / 2 };
      }, k);
      await page.mouse.click(point.x, point.y);
      await expect.poll(async () => (await first(page))?.status).toBe('adopted');
      const { from } = await first(page);
      expect((await proposals(page)).selection.from - from).toBe((k + 1) * 2);
      await page.keyboard.type('!');
      expect((await first(page)).current).toBe(k ? '\u{20BB7}\u{1F600}! wording.' : '\u{20BB7}!\u{1F600} wording.');
    } finally { await app.close(); }
  });
}

test('G4 a decision right after typing in the opened words is its own undo step', async ({ page }) => {
  const app = await serve();
  try {
    await start(page, app.origin);
    await inject(page);
    await openAt(page, PROPOSAL.length);
    await page.keyboard.type('!');
    await page.getByRole('button', { name: '使わない' }).click();
    await expect(paragraphText(page)).toHaveText(QUOTE);
    await page.keyboard.press('ControlOrMeta+z');
    await expect.poll(async () => await first(page)).toMatchObject({ status: 'adopted', current: `${PROPOSAL}!` });
  } finally { await app.close(); }
});

test('E6 typing in the struck original says the proposal no longer applies, and undo makes it pending again', async ({ page }) => {
  const app = await serve();
  try {
    await start(page, app.origin);
    await inject(page);
    const inside = await charPoint(page, 3, '.suggestion-deleted[data-proposal-quote]');
    await page.mouse.click(inside.x, inside.y);
    await page.keyboard.type('Y');
    await expect.poll(async () => (await first(page)).status).toBe('invalid');
    await expect(page.locator('.suggestion-item.invalid strong')).toHaveText('元の文が変わったので、この提案は使えません');
    await expect(pendingWidget(page)).toHaveCount(0);
    await expect(page.locator('.suggestion-item.invalid').getByRole('button', { name: '採用', exact: true })).toBeDisabled();
    await page.keyboard.press('ControlOrMeta+z');
    await expect.poll(async () => (await first(page)).status).toBe('pending');
    await expect(pendingWidget(page)).toHaveText(PROPOSAL);
    await expect(page.locator('.suggestion-item.invalid')).toHaveCount(0);
  } finally { await app.close(); }
});

test('E7 an edited proposal survives a draft switch, and undo right after switching never brings the other draft in', async ({ page }) => {
  const other = '# Other draft\n\nOther text stays.\n';
  const app = await serve([{ id: 'direct', title: 'Direct edit', markdown: ORIGINAL }, { id: 'other', title: 'Other draft', markdown: other }]);
  try {
    await start(page, app.origin);
    await inject(page);
    await openAt(page, PROPOSAL.length);
    await page.keyboard.type(' Mine');
    await expect.poll(() => app.file('nat-final.md')).toBe(withText(`${PROPOSAL} Mine`));
    await page.locator('.doc-title').click();
    await page.getByRole('dialog', { name: /原稿を開く/ }).getByRole('button', { name: /Other draft/ }).click();
    await expect(page.locator('.doc-title')).toHaveText('Other draft');
    await page.locator('.ProseMirror p').first().click();
    await page.keyboard.press('ControlOrMeta+z');
    await page.keyboard.press('ControlOrMeta+z');
    await expect(page.locator('.ProseMirror')).toHaveText('Other draftOther text stays.');
    await page.waitForTimeout(1000);
    expect(await app.file('nat-final.md', 'other')).toBeNull();
    await page.locator('.doc-title').click();
    await page.getByRole('dialog', { name: /原稿を開く/ }).getByRole('button', { name: /Direct edit/ }).click();
    await expect(page.locator('.doc-title')).toHaveText('Direct edit');
    await expect.poll(async () => await first(page)).toMatchObject({ status: 'adopted', current: `${PROPOSAL} Mine` });
    await expect(struckWidget(page)).toHaveText(QUOTE);
    expect((await proposals(page)).undo).toBe(false);
    await page.reload();
    await expect(struckWidget(page)).toHaveText(QUOTE);
    await expect(page.locator('.suggestion-item.adopted ins')).toHaveText(`${PROPOSAL} Mine`);
  } finally { await app.close(); }
});

test('E8 E12 the finish diff and a kept golden example carry the words the writer settled on; a finished article opens nothing', async ({ page }) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-direct-edit-finish-'));
  await cp(path.resolve('../../packages/core/test/fixtures/drafts'), path.join(tmp, 'drafts'), { recursive: true });
  await writeFile(path.join(tmp, 'drafts/editing-sample/editor-run/05_final/e.md'), ORIGINAL);
  const ledgerDir = path.join(tmp, 'ledger');
  const server = await createEditorServer({ draftsRoot: path.join(tmp, 'drafts'), port: 0, github: null, taskNotesDir: null, ledgerDir, distill: null });
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const run = (await (await fetch(`${origin}/api/dashboard`)).json()).drafts.find((draft: { slug: string }) => draft.slug === 'editing-sample').editorRuns[0].key;
    await start(page, `${origin}/r/${run}`);
    await inject(page);
    await openAt(page, PROPOSAL.length);
    await page.keyboard.type(' Mine');
    await page.getByRole('button', { name: '採用', exact: true }).click();
    await inject(page, 'Keep this paragraph.', 'Keep this one.');
    await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'saved');
    await page.getByRole('button', { name: '編集を完了' }).click();
    await page.locator('dialog[open]').getByRole('button', { name: '編集を完了' }).click();
    await expect(page.getByRole('heading', { name: '編集が完了しました' })).toBeVisible();
    // A finished article shows no yellow words to open; the proposal left in it stays undecided.
    await expect(pendingWidget(page)).toHaveCount(0);
    expect((await proposals(page)).items.map(item => item.status)).toEqual(['pending']);
    const row = page.getByTestId('diff-passage').filter({ hasText: 'Mine' });
    await expect(row).toHaveCount(1);
    await row.getByTestId('example-save').getByRole('button', { name: '修正例に追加' }).click();
    await row.getByTestId('example-save').getByRole('button', { name: '追加', exact: true }).click();
    await expect(row.getByTestId('example-save').getByRole('status')).toHaveText(/修正例に追加しました/);
    const files = (await readdir(examplesDirFor(ledgerDir))).filter(name => name.endsWith('.md'));
    expect(files).toHaveLength(1);
    const kept = await readFile(path.join(examplesDirFor(ledgerDir), files[0]), 'utf8');
    expect(kept).toContain(`${PROPOSAL} Mine`);
    expect(kept).toContain(QUOTE);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); await rm(tmp, { recursive: true, force: true }); }
});

test('E11 a double-click selects a word of the opened proposal, and a drag selects inside it', async ({ page }) => {
  const app = await serve();
  try {
    await start(page, app.origin);
    await inject(page);
    const word = await charPoint(page, 10);
    await page.mouse.dblclick(word.x, word.y);
    await expect.poll(async () => (await first(page))?.status).toBe('adopted');
    const { from } = await first(page);
    await expect.poll(async () => (await proposals(page)).selection).toEqual({ from: from + 9, to: from + 16 });
    await page.keyboard.type('phrasing');
    expect(await first(page)).toMatchObject({ status: 'adopted', current: 'Use this phrasing.' });
    await page.keyboard.press('ControlOrMeta+z');
    // Words an edit was undone in stay open on leaving (the history holds steps inside them), so the redo lands on them.
    await page.locator('.ProseMirror p').nth(1).click();
    await expect.poll(async () => await first(page)).toMatchObject({ status: 'adopted', current: PROPOSAL, touched: false });
    await page.keyboard.press('ControlOrMeta+Shift+z');
    await expect.poll(async () => await first(page)).toMatchObject({ status: 'adopted', current: 'Use this phrasing.' });
    expect((await proposals(page)).items).toHaveLength(1);
    await expect(paragraphText(page)).toHaveText(QUOTE + 'Use this phrasing.');
    // Left, the original is back; a new proposal on it is a fresh one for the drag below.
    await page.getByRole('button', { name: '使わない' }).click();
    await expect(paragraphText(page)).toHaveText(QUOTE);
    await inject(page);
    await expect.poll(async () => (await first(page))?.status).toBe('pending');
    // The list comes back with it and moves the text, so measure only once it is there.
    await expect(page.locator('.suggestion-item')).toHaveCount(1);

    const a = await charPoint(page, 0), b = await charPoint(page, 8);
    await page.mouse.move(a.x, a.y);
    await page.mouse.down();
    await page.mouse.move((a.x + b.x) / 2, b.y, { steps: 3 });
    await page.mouse.move(b.x, b.y, { steps: 3 });
    await page.mouse.up();
    await expect.poll(async () => (await first(page))?.status).toBe('adopted');
    const opened = await first(page);
    const { selection } = await proposals(page);
    expect(selection.from).toBe(opened.from);
    expect(selection.to).toBeGreaterThan(opened.from + 6);
    expect(selection.to).toBeLessThanOrEqual(opened.from + 9);
  } finally { await app.close(); }
});

test('E12 read-only text never opens a proposal, and neither does a finished one', async ({ page }) => {
  const readonly = await serve([{ id: 'direct', title: 'Direct edit', markdown: `# Direct edit\n\n${QUOTE}\n\n[ref]: https://example.com/a\n[ref]: https://example.com/b\n` }]);
  try {
    await mkdir(path.join(readonly.run, '05_final/editor/direct'), { recursive: true });
    await writeFile(path.join(readonly.run, '05_final/editor/direct/suggestions.json'), JSON.stringify([{ id: 'saved', quote: QUOTE, replacement: PROPOSAL, status: 'pending' }]));
    await page.goto(`${readonly.origin}/?__test=1`);
    await expect(page.locator('.unsupported')).toBeVisible();
    await expect(pendingWidget(page)).toHaveText(PROPOSAL);
    const point = await charPoint(page, 3);
    await page.mouse.click(point.x, point.y);
    await page.waitForTimeout(300);
    expect((await first(page)).status).toBe('pending');
    await expect(page.locator('.suggestion-item').getByRole('button', { name: '採用', exact: true })).toBeDisabled();
    await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'clean');
  } finally { await readonly.close(); }
});

// A stand-in for the model behind ⌘K and section review: answers in the shape the server asks for, on cue.
async function agentStandIn() {
  let hold: Promise<void> = Promise.resolve();
  let release = () => {};
  const posts: string[] = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const prompt = String(JSON.parse(Buffer.concat(chunks).toString()).messages?.at(-1)?.content ?? '');
    posts.push(prompt);
    await hold;
    const section = prompt.match(/section_id=(s-[a-f0-9]+)\nsection_sha=([a-f0-9]{64})/);
    const quoted = prompt.match(/Quoted text: (.*)\n/);
    const text = section
      ? JSON.stringify({ findings: [{ finding_id: 'f1', section_id: section[1], base_revision: section[2], anchor: { quote: 'Second section text.', occurrence: 1 }, category: 'auto', rationale: '短くします。', proposal: 'Second text.', decision_required: false, source_refs: [] }] })
      : JSON.stringify({ quote: quoted?.[1] ?? '', replacement: `${quoted?.[1] ?? ''} Better.`, rationale: '補いました。' });
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ content: [{ type: 'text', text }] }));
  });
  const port = await new Promise<number>(resolve => server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port)));
  const keys = ['BRAGI_AGENT', 'BRAGI_ANTHROPIC_API_KEY', 'BRAGI_ANTHROPIC_BASE_URL', 'BRAGI_AGENT_MODEL'];
  const saved = Object.fromEntries(Object.keys(process.env).filter(key => key.startsWith('BRAGI_')).map(key => [key, process.env[key]]));
  for (const key of Object.keys(saved)) delete process.env[key];
  Object.assign(process.env, { BRAGI_AGENT: 'anthropic', BRAGI_ANTHROPIC_API_KEY: 'stand-in', BRAGI_ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, BRAGI_AGENT_MODEL: 'stand-in-model' });
  return {
    posts,
    holdAnswers() { hold = new Promise<void>(resolve => { release = resolve; }); },
    releaseAnswers() { release(); hold = Promise.resolve(); },
    async close() { release(); await new Promise<void>(resolve => server.close(() => resolve())); for (const key of keys) delete process.env[key]; Object.assign(process.env, saved); },
  };
}

const REVIEW_DOC = `# Direct edit\n\n${QUOTE}\n\nKeep this paragraph.\n\n## Second\n\nSecond section text.\n`;

test('E12 E13 while ⌘K waits a proposal does not open; an answer that arrives during IME in an opened proposal waits for the commit', async ({ page }) => {
  const agent = await agentStandIn();
  const app = await serve();
  const ask = async () => {
    await page.evaluate(() => { const p = document.querySelectorAll('.ProseMirror p')[1]; const range = document.createRange(); range.selectNodeContents(p); getSelection()!.removeAllRanges(); getSelection()!.addRange(range); });
    // Wait for ProseMirror's selectionchange observer to sync the DOM selection onto paragraph 2 before ⌘K.
    await expect.poll(async () => { const state = await proposals(page); return state.selection.from !== state.selection.to && state.selection.from > (state.items[0]?.to ?? 0); }).toBe(true);
    await page.keyboard.press('ControlOrMeta+k');
    await page.getByRole('textbox', { name: '書き直しの指示' }).fill('補って');
    await page.getByRole('button', { name: '送る' }).click();
  };
  try {
    await start(page, app.origin);
    await inject(page);
    agent.holdAnswers();
    await ask();
    await expect.poll(() => agent.posts.length).toBe(1);
    const point = await charPoint(page, 3);
    await page.mouse.click(point.x, point.y);
    await page.waitForTimeout(300);
    expect((await first(page)).status).toBe('pending');
    agent.releaseAnswers();
    await expect.poll(async () => (await proposals(page)).items.length, { timeout: 10_000 }).toBe(2);
    await page.locator('.suggestion-item').nth(1).getByRole('button', { name: '使わない' }).click();
    await expect(page.locator('.suggestion-item')).toHaveCount(1);

    // An opened proposal with the writer's words in it stays open while they ask about another paragraph.
    await openAt(page, PROPOSAL.length);
    await page.keyboard.type('X');
    agent.holdAnswers();
    await ask();
    await expect.poll(() => agent.posts.length).toBe(2);
    const end = await page.locator('.suggestion-inserted[data-proposal-adopted]').evaluate(element => { const rect = element.getBoundingClientRect(); return { x: rect.right - 1, y: rect.top + rect.height / 2 }; });
    await page.mouse.click(end.x, end.y);
    expect(await first(page)).toMatchObject({ status: 'adopted', current: `${PROPOSAL}X` });
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Input.imeSetComposition', { text: 'か', selectionStart: 1, selectionEnd: 1 });
    agent.releaseAnswers();
    await page.waitForTimeout(1600);
    await cdp.send('Input.imeSetComposition', { text: 'かい', selectionStart: 2, selectionEnd: 2 });
    await expect(paragraphText(page)).toContainText('かい');
    await cdp.send('Input.insertText', { text: '改' });
    await expect.poll(async () => (await proposals(page)).items.map(item => [item.status, item.current ?? null]), { timeout: 10_000 }).toEqual([['adopted', `${PROPOSAL}X改`], ['pending', null]]);
    await expect(struckWidget(page)).toHaveText(QUOTE);
    await expect.poll(() => app.file('nat-final.md')).toBe(withText(`${PROPOSAL}X改`));
  } finally { await app.close(); await agent.close(); }
});

test('E13 stress: 20 proposals arrive while an opened proposal is being composed in; each commit lands once', async ({ page }) => {
  test.setTimeout(60_000);
  const lines = Array.from({ length: 20 }, (_, index) => `Line ${index + 1} is here.`);
  const app = await serve([{ id: 'direct', title: 'Direct edit', markdown: `# Direct edit\n\n${QUOTE}\n\nKeep this paragraph.\n\n${lines.join('\n\n')}\n` }]);
  try {
    await start(page, app.origin);
    await inject(page);
    await openAt(page, PROPOSAL.length);
    const cdp = await page.context().newCDPSession(page);
    for (const [index, line] of lines.entries()) {
      await cdp.send('Input.imeSetComposition', { text: 'あ', selectionStart: 1, selectionEnd: 1 });
      await inject(page, line, `Line ${index + 1} is better.`);
      await cdp.send('Input.imeSetComposition', { text: 'あい', selectionStart: 2, selectionEnd: 2 });
      await cdp.send('Input.insertText', { text: '愛' });
      await expect.poll(async () => (await first(page)).current).toBe(PROPOSAL + '愛'.repeat(index + 1));
    }
    const { items } = await proposals(page);
    expect(items.map(item => item.status)).toEqual(['adopted', ...lines.map(() => 'pending')]);
    await expect(pendingWidget(page)).toHaveCount(20);
    await expect.poll(() => app.file('nat-final.md'), { timeout: 8000 }).toBe(`# Direct edit\n\n${PROPOSAL}${'愛'.repeat(20)}\n\nKeep this paragraph.\n\n${lines.join('\n\n')}\n`);
  } finally { await app.close(); }
});

test('E12 E13 a section review applied while a proposal is open puts the marks back and keeps the edited words', async ({ page }) => {
  test.setTimeout(60_000);
  const agent = await agentStandIn();
  const app = await serve([{ id: 'direct', title: 'Direct edit', markdown: REVIEW_DOC }]);
  try {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await start(page, app.origin);
    await inject(page);
    await inject(page, 'Keep this paragraph.', 'Keep this one.');
    await openAt(page, PROPOSAL.length);
    await page.keyboard.type(' Mine');
    await expect.poll(() => app.file('nat-final.md')).toContain(`${PROPOSAL} Mine`);
    await page.locator('.ProseMirror > h2').hover();
    await page.locator('.section-review-trigger').click();
    await expect(page.locator('.review-card[data-finding-id="f1"]')).toBeVisible({ timeout: 15_000 });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    await page.route('**/api/reviews/*/apply?*', async route => { await gate; await route.continue(); });
    await page.locator('.review-card[data-finding-id="f1"]').getByRole('button', { name: '採用', exact: true }).click();
    // While the review applies, the other proposal cannot be opened.
    const yellow = page.locator('.suggestion-inserted[data-proposal-widget]');
    await expect(yellow).toHaveText('Keep this one.');
    const box = (await yellow.boundingBox())!;
    await page.mouse.click(box.x + 6, box.y + box.height / 2);
    await page.waitForTimeout(300);
    expect((await proposals(page)).items.map(item => item.status)).toEqual(['adopted', 'pending']);
    release();
    await expect(page.locator('.ProseMirror')).toContainText('Second text.');
    await expect.poll(async () => (await proposals(page)).items.map(item => [item.status, item.current ?? null])).toEqual([['adopted', `${PROPOSAL} Mine`], ['pending', null]]);
    await expect(struckWidget(page)).toHaveText(QUOTE);
    await expect(yellow).toHaveText('Keep this one.');
  } finally { await app.close(); await agent.close(); }
});


test('E16 bulk replace with a proposal in the text keeps its undo, and a replace that changes nothing saves nothing', async ({ page }) => {
  const app = await serve([{ id: 'direct', title: 'Direct edit', markdown: `# Direct edit\n\n${QUOTE}\n\nKeep *this* paragraph.\n` }]);
  try {
    await start(page, app.origin);
    await inject(page);
    await expect.poll(async () => JSON.parse((await app.file('suggestions.json')) ?? '[]').length).toBe(1);
    await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'saved');
    const before = await app.file('nat-final.md');
    const puts: string[] = [];
    page.on('request', request => { if (request.method() === 'PUT') puts.push(request.postData() ?? ''); });
    await page.keyboard.press('ControlOrMeta+Shift+h');
    const dialog = page.getByRole('dialog', { name: '検索・置換' });
    // A second newline at the end is written back as one: nothing changed, so nothing is marked, saved or offered to undo.
    await dialog.getByRole('checkbox', { name: '正規表現' }).check();
    await dialog.getByLabel('検索語').fill('(\\n)$');
    await dialog.getByLabel('置換後').fill('$1$1');
    await dialog.getByRole('button', { name: '選択した 1 件を置換' }).click();
    await page.waitForTimeout(1500);
    expect(puts).toEqual([]);
    await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'saved');
    await expect(dialog.getByRole('button', { name: '元に戻す' })).toHaveCount(0);
    await dialog.getByRole('checkbox', { name: '正規表現' }).uncheck();
    await dialog.getByLabel('検索語').fill('Keep');
    await dialog.getByLabel('置換後').fill('Hold');
    await dialog.getByRole('button', { name: '選択した 1 件を置換' }).click();
    await expect(dialog.getByText('1 件を置換しました。')).toBeVisible();
    await expect(dialog.getByRole('button', { name: '元に戻す' })).toBeVisible();
    await expect.poll(() => app.file('nat-final.md')).toBe(`# Direct edit\n\n${QUOTE}\n\nHold *this* paragraph.\n`);
    expect((await first(page)).status).toBe('pending');
    await dialog.getByRole('button', { name: '元に戻す' }).click();
    await expect.poll(() => app.file('nat-final.md')).toBe(before);
    expect((await proposals(page)).items.map(item => item.status)).toEqual(['pending']);
    await expect(pendingWidget(page)).toHaveText(PROPOSAL);
  } finally { await app.close(); }
});

test('E17 only a proposal that opens on a click shows a text cursor; one over formatted words keeps the default', async ({ page }) => {
  const app = await serve([{ id: 'direct', title: 'Direct edit', markdown: `# Direct edit\n\n${QUOTE}\n\nKeep *this* paragraph.\n` }]);
  try {
    await start(page, app.origin);
    await inject(page);
    await inject(page, 'Keep this paragraph.', 'Hold this paragraph.');
    const cursors = () => page.locator('.suggestion-inserted[data-proposal-widget]').evaluateAll(nodes => nodes.map(node => [node.textContent, getComputedStyle(node).cursor]));
    await expect.poll(cursors).toEqual([[PROPOSAL, 'text'], ['Hold this paragraph.', 'auto']]);
  } finally { await app.close(); }
});

test('E18 accept, undo, a look at the proposal, a move away and redo: the redo opens the proposal again, never beside the original', async ({ page }) => {
  const app = await serve();
  try {
    await start(page, app.origin);
    for (const key of ['ControlOrMeta+Shift+z', 'ControlOrMeta+y']) {
      await inject(page);
      await page.getByRole('button', { name: '採用', exact: true }).click();
      await expect(paragraphText(page)).toHaveText(PROPOSAL);
      await page.locator('.ProseMirror p').nth(1).click();
      await page.keyboard.press('ControlOrMeta+z');
      await expect.poll(async () => (await first(page))?.status).toBe('pending');
      await openAt(page, 3);
      await page.locator('.ProseMirror p').nth(1).click();
      await expect.poll(async () => (await first(page)).status).toBe('pending');
      await expect(paragraphText(page)).toHaveText(QUOTE + PROPOSAL);
      await page.keyboard.press(key);
      // The look was the last step, so the redo is the look again: the proposal's words, open and untouched, never
      // beside the original.
      await expect.poll(async () => (await proposals(page)).items.map(item => [item.status, item.current, item.touched]), { message: key }).toEqual([['adopted', PROPOSAL, false]]);
      const text = await paragraphText(page).evaluate(node => { const clone = node.cloneNode(true) as HTMLElement; clone.querySelectorAll('[data-proposal-widget]').forEach(widget => widget.remove()); return clone.textContent; });
      expect(text, key).toBe(PROPOSAL);
      await expect(struckWidget(page)).toHaveText(QUOTE);
      await page.keyboard.press('ControlOrMeta+z');
      await expect.poll(async () => (await first(page)).status).toBe('pending');
      // Back to a clean start for the next key.
      await page.getByRole('button', { name: '使わない', exact: true }).first().click();
      await expect.poll(async () => (await proposals(page)).items.length).toBe(0);
      await expect(paragraphText(page)).toHaveText(QUOTE);
    }
  } finally { await app.close(); }
});

test('E14 pending, opened and no-longer-applicable proposals at 1440 and 390, light and dark: no overflow, no top accent bars', async ({ page }) => {
  test.setTimeout(60_000);
  const dir = process.env.BRAGI_EVIDENCE_DIR ?? path.resolve('test-results');
  await mkdir(dir, { recursive: true }).catch(() => undefined);
  const app = await serve([{ id: 'direct', title: 'Direct edit', markdown: `# Direct edit\n\n${QUOTE}\n\nKeep this paragraph.\n\nThe third line holds a proposal too.\n` }]);
  try {
    await start(page, app.origin);
    await inject(page);
    await inject(page, 'Keep this paragraph.', 'Keep this one.');
    await inject(page, 'The third line', 'A third line');
    await openAt(page, PROPOSAL.length);
    await page.keyboard.type(' Mine');
    const third = page.locator('.ProseMirror p').nth(2);
    const inside = await page.locator('.suggestion-deleted[data-proposal-quote]').last().evaluate(element => { element.scrollIntoView({ block: 'center' }); const range = document.createRange(); range.setStart(element.firstChild!, 1); range.setEnd(element.firstChild!, 2); const rect = range.getBoundingClientRect(); return { x: rect.left + 1, y: rect.top + rect.height / 2 }; });
    await page.mouse.click(inside.x, inside.y);
    await page.keyboard.type('Z');
    await expect(third).toContainText('TZhe third line');
    await page.locator('.ProseMirror h1').click();
    for (const width of [1440, 390]) {
      for (const scheme of ['light', 'dark'] as const) {
        await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
        await page.emulateMedia({ colorScheme: scheme });
        if (width === 390 && !(await page.locator('.suggestion-list.is-open').count())) await page.getByRole('button', { name: '提案を開く' }).click();
        await page.evaluate(() => Promise.all(document.getAnimations().map(animation => animation.finished.catch(() => null))));
        await page.waitForTimeout(150);
        await page.screenshot({ path: path.join(dir, `direct-edit-${width}-${scheme}.png`), fullPage: width === 1440 });
        expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);
        const bars = await page.evaluate(() => [...document.querySelectorAll('.suggestion-list, .suggestion-list *, [data-proposal-widget], [data-proposal-adopted], [data-proposal-quote]')].filter(element => { const style = getComputedStyle(element); return parseFloat(style.borderTopWidth) > 0 && (parseFloat(style.borderTopWidth) > parseFloat(style.borderBottomWidth) || style.borderTopColor !== style.borderBottomColor) && !element.matches('.suggestion-list'); }).map(element => element.className));
        expect(bars).toEqual([]);
        for (const item of await page.locator('.suggestion-item').all()) {
          const rect = (await item.boundingBox())!;
          expect(rect.x).toBeGreaterThanOrEqual(0);
          expect(rect.x + rect.width).toBeLessThanOrEqual(width);
        }
      }
    }
    await expect(page.locator('.suggestion-item.adopted .suggestion-state')).toHaveText('編集中');
    await expect(page.locator('.suggestion-item.invalid strong')).toHaveText('元の文が変わったので、この提案は使えません');
    await expect(page.locator('.suggestion-item.pending')).toHaveCount(1);
  } finally { await app.close(); }
});

// WebKit, run on request (BRAGI_WEBKIT_EXECUTABLE names the build): a tap and a click on the yellow words open them,
// typing lands inside, and the original stays struck.
test('E15 WebKit: a tap or a click opens the proposal and typing edits it in place', async () => {
  const executablePath = process.env.BRAGI_WEBKIT_EXECUTABLE ?? '';
  test.skip(!executablePath || !existsSync(executablePath), 'BRAGI_WEBKIT_EXECUTABLE names no WebKit build');
  const app = await serve();
  let browser: Awaited<ReturnType<typeof webkit.launch>> | undefined;
  try {
    browser = await webkit.launch({ executablePath });
    for (const touch of [true, false]) {
      const context = await browser.newContext({ hasTouch: touch, locale: 'ja-JP', viewport: touch ? { width: 390, height: 844 } : { width: 1440, height: 900 } });
      const page = await context.newPage();
      await start(page, app.origin);
      await inject(page);
      const point = await charPoint(page, 3);
      if (touch) await page.touchscreen.tap(point.x, point.y); else await page.mouse.click(point.x, point.y);
      await expect.poll(async () => (await first(page))?.status).toBe('adopted');
      const { from } = await first(page);
      expect((await proposals(page)).selection).toEqual({ from: from + 3, to: from + 3 });
      await page.keyboard.type('X');
      expect(await first(page)).toMatchObject({ status: 'adopted', current: 'UseX this wording.' });
      await expect(struckWidget(page)).toHaveText(QUOTE);
      await page.getByRole('button', { name: '使わない' }).click();
      await expect(paragraphText(page)).toHaveText(QUOTE);
      await context.close();
    }
  } finally { await browser?.close(); await app.close(); }
});
