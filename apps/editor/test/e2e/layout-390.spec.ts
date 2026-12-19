import { test, expect, type Page } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { chmod, cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createEditorServer } from '../../server.mjs';

const FAKE = `let input = '';
// The connection check Bragi makes before it saves the choice: installed, and signed in.
if (process.argv.includes('--version')) { console.log('2.1.0 (Claude Code)'); process.exit(0); }
if (process.argv[2] === 'auth') { console.log(JSON.stringify({ loggedIn: true })); process.exit(0); }
process.stdin.on('data', d => { input += d; });
process.stdin.on('end', () => {
  process.stdout.write(JSON.stringify({ result: JSON.stringify({ findings: [] }) }));
});
`;

let tmp: string;
let server: ChildProcess;
let origin: string;

// Inspect layout bounding rects directly so overflow is caught even under html/body { overflow-x: clip }.
async function expectVisibleBoundsWithinViewport(page: Page, viewportWidth: number, rootSelector: string) {
  const clipped = await page.evaluate(
    ({ rootSel, vw }) => {
      const root = document.querySelector(rootSel);
      if (!root) return [`missing root ${rootSel}`];
      const bad: string[] = [];
      const nodes = [root, ...root.querySelectorAll('*')];
      for (const el of nodes) {
        const style = getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;
        if (el.classList.contains('sr-only')) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;
        if (rect.left < -1 || rect.right > vw + 1) {
          const tag = `${el.tagName.toLowerCase()}${el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\s+/).join('.') : ''}`;
          bad.push(`${tag} [${rect.left.toFixed(1)}, ${rect.right.toFixed(1)}] > ${vw}`);
        }
      }
      return bad;
    },
    { rootSel: rootSelector, vw: viewportWidth },
  );
  expect(clipped, `Elements overflow ${viewportWidth}px viewport`).toEqual([]);
}

test.beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'bragi-layout-390-'));
  const home = path.join(tmp, 'home');
  const bin = path.join(tmp, 'bin');
  await mkdir(home, { recursive: true });
  await mkdir(bin, { recursive: true });
  await writeFile(path.join(bin, 'fake-claude.mjs'), FAKE);
  await writeFile(path.join(bin, 'claude'), `#!/bin/sh\nexec "${process.execPath}" "${path.join(bin, 'fake-claude.mjs')}" "$@"\n`);
  await chmod(path.join(bin, 'claude'), 0o755);

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    HOME: home,
    TMPDIR: tmp,
    BRAGI_CONFIG: path.join(home, 'Library', 'Bragi', 'bragi.config.json'),
  };
  server = spawn(process.execPath, [path.resolve('server.mjs'), '--desktop', '--port', '0'], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let errors = '';
  server.stderr!.on('data', d => { errors += d; });
  origin = await new Promise((resolve, reject) => {
    server.stdout!.on('data', d => {
      const m = /listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(String(d));
      if (m) resolve(m[1]);
    });
    server.on('exit', code => reject(new Error(`server exited ${code}: ${errors}`)));
  });
});

test.afterEach(async () => {
  server.kill();
  await rm(tmp, { recursive: true, force: true });
});

test('390px setup entry and agent step keep cards, descriptions, radios, and footer inside viewport without vertical splitting', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(origin);
  await expect(page.getByRole('heading', { name: '原稿の保存先を選ぶ' })).toBeVisible();

  await expectVisibleBoundsWithinViewport(page, 390, '.setup');

  const entryCards = page.locator('.setup-card');
  const entryCardCount = await entryCards.count();
  expect(entryCardCount).toBe(3);

  for (let i = 0; i < entryCardCount; i++) {
    const card = entryCards.nth(i);
    const cardBox = await card.boundingBox();
    expect(cardBox).not.toBeNull();
    expect(cardBox!.x).toBeGreaterThanOrEqual(0);
    expect(cardBox!.x + cardBox!.width).toBeLessThanOrEqual(390);

    // Polish PR 1: an entry card is an icon, its name and one line about what it opens; no radio circle, no "who" line.
    // The check that marks the chosen card sits inside the card's right edge.
    await expect(card.locator('.setup-radio')).toHaveCount(0);
    const opensBox = await card.locator('.setup-opens').boundingBox();
    const checkBox = await card.locator('.setup-source-go').boundingBox();
    expect(opensBox).not.toBeNull();
    expect(opensBox!.x + opensBox!.width).toBeLessThanOrEqual(checkBox!.x);
    expect(checkBox!.x + checkBox!.width).toBeLessThanOrEqual(cardBox!.x + cardBox!.width);
    expect(opensBox!.height).toBeLessThanOrEqual(24);
    await expect(card.locator('.setup-who')).toHaveCount(0);
  }

  await page.getByRole('button', { name: /まずサンプルで試す/ }).click();
  await expect(page.getByRole('heading', { name: '使うエージェントを選ぶ' })).toBeVisible();

  await expectVisibleBoundsWithinViewport(page, 390, '.setup');

  const agentCards = page.locator('.setup-card');
  const agentCardCount = await agentCards.count();
  expect(agentCardCount).toBeGreaterThanOrEqual(2);
  for (let i = 0; i < agentCardCount; i++) {
    const card = agentCards.nth(i);
    const radioBox = await card.locator('.setup-radio').boundingBox();
    expect(radioBox).not.toBeNull();
    expect(radioBox!.x + radioBox!.width).toBeLessThanOrEqual(390);

    const whoBox = await card.locator('.setup-opens').boundingBox();
    expect(whoBox).not.toBeNull();
    expect(whoBox!.width).toBeGreaterThanOrEqual(200);
    expect(whoBox!.x + whoBox!.width).toBeLessThanOrEqual(390);
  }

  const backBox = await page.locator('.setup-back').boundingBox();
  const summaryBox = await page.locator('.setup-summary').boundingBox();
  expect(backBox).not.toBeNull();
  expect(summaryBox).not.toBeNull();
  // On 390px mobile, summary stacks cleanly above the Back/Start action row (never overlaps Back).
  const separated = (backBox!.x + backBox!.width <= summaryBox!.x + 1) || (summaryBox!.y + summaryBox!.height <= backBox!.y + 1);
  expect(separated).toBe(true);
});

test('390px first-step card stacks its words over its one way in, with the close button inside the screen', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(origin);
  await page.getByRole('button', { name: /まずサンプルで試す/ }).click();
  await page.getByRole('button', { name: 'Bragi を始める' }).click();
  await expect(page.getByRole('heading', { level: 1, name: /下書き/ })).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  const card = page.locator('.dash-orient');
  await expect(card).toBeVisible();
  await expectVisibleBoundsWithinViewport(page, 390, '.dash');

  const noteBox = await card.locator('.dash-orient-note').boundingBox();
  const openBox = await card.getByRole('link', { name: '最近の原稿を開く' }).boundingBox();
  const closeBox = await card.getByRole('button', { name: '閉じる' }).boundingBox();
  expect(noteBox!.width).toBeGreaterThanOrEqual(240);
  expect(openBox!.y).toBeGreaterThanOrEqual(noteBox!.y + noteBox!.height - 2);
  expect(openBox!.x + openBox!.width).toBeLessThanOrEqual(390);
  expect(closeBox!.x + closeBox!.width).toBeLessThanOrEqual(390);
  expect(closeBox!.width).toBeGreaterThanOrEqual(44);
  // The rows under it keep readable title room on 1-line layout alongside the ring, menu trigger, and timestamp.
  expect((await page.locator('.q-row .q-title').first().boundingBox())!.width).toBeGreaterThanOrEqual(200);
});

test('390px editor keeps its text gutter, a 44px note lane on the right, and the plus-layer inside the viewport', async ({ page }) => {
  const runTmp = await mkdtemp(path.join(os.tmpdir(), 'bragi-run-390-'));
  const runDir = path.join(runTmp, 'run');
  await cp(path.resolve('test/fixtures/run'), runDir, { recursive: true });
  const runServer = await createEditorServer({ run: runDir, port: 0 });
  const runOrigin = `http://127.0.0.1:${(runServer.address() as { port: number }).port}`;
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(runOrigin);
    const editor = page.locator('.ProseMirror');
    await expect(editor).toBeVisible();

    const shellBox = await page.locator('.editor-shell').boundingBox();
    expect(shellBox).not.toBeNull();
    const leftMargin = shellBox!.x;
    const rightMargin = 390 - (shellBox!.x + shellBox!.width);
    expect(leftMargin).toBeGreaterThanOrEqual(0);
    expect(rightMargin).toBeGreaterThanOrEqual(0);
    // R2-B8: the right gutter is a 44px lane for the margin's note button, so the thumb never lands in the text.
    expect(leftMargin).toBeGreaterThanOrEqual(16);
    expect(Math.abs(rightMargin - 44)).toBeLessThanOrEqual(2);

    // One unambiguous primary action: the masthead's. The end-of-text duplicate is gone.
    await expect(page.locator('.actions')).toHaveCount(0);
    await expect(page.locator('header.top').getByRole('button', { name: '編集を完了' })).toBeVisible();

    // Typing creates a changed paragraph and shows the margin add-note button; it must fit inside 390px.
    const firstParagraph = editor.locator('p').first();
    await firstParagraph.click();
    await page.keyboard.press('End');
    await page.keyboard.insertText('追記');
    const addNote = page.locator('.add-note').first();
    await expect(addNote).toBeVisible();
    const plusBox = await page.locator('.plus-layer').boundingBox();
    const addNoteBox = await addNote.boundingBox();
    expect(plusBox).not.toBeNull();
    expect(addNoteBox).not.toBeNull();
    expect(plusBox!.x + plusBox!.width).toBeLessThanOrEqual(390);
    expect(addNoteBox!.x + addNoteBox!.width).toBeLessThanOrEqual(390);
    expect(addNoteBox!.x).toBeGreaterThanOrEqual(shellBox!.x + shellBox!.width - 1);
    expect(Math.min(addNoteBox!.width, addNoteBox!.height)).toBeGreaterThanOrEqual(44);
    await expectVisibleBoundsWithinViewport(page, 390, '.app');

    // Focusing a margin note textarea shows a subtle bottom border without an outer 2px outline box.
    await addNote.click();
    const noteArea = page.locator('.note textarea').first();
    await expect(noteArea).toBeVisible();
    await noteArea.click();
    const noteFocus = await noteArea.evaluate(el => ({
      outlineStyle: getComputedStyle(el).outlineStyle,
      borderBottomColor: getComputedStyle(el).borderBottomColor,
    }));
    expect(noteFocus.outlineStyle).toBe('none');
    expect(noteFocus.borderBottomColor).toBe('rgb(28, 25, 22)');
  } finally {
    await new Promise<void>(resolve => runServer.close(() => resolve()));
    await rm(runTmp, { recursive: true, force: true });
  }
});

test('clicking ProseMirror does not draw an outer 2px outline box around the manuscript', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(origin);
  await page.getByRole('button', { name: /まずサンプルで試す/ }).click();
  await page.getByRole('button', { name: 'Bragi を始める' }).click();
  await page.getByText('Bragi へようこそ').first().click();

  const editor = page.locator('.ProseMirror');
  await expect(editor).toBeVisible();
  await editor.locator('p').first().click();
  const editorOutline = await editor.evaluate(el => getComputedStyle(el).outlineStyle);
  expect(editorOutline).toBe('none');
});

test('keyboard focus uses the unified ink ring on light surfaces and high-contrast inverse ring on dark toolbars', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(origin);
  await page.getByRole('button', { name: /まずサンプルで試す/ }).click();
  await page.getByRole('button', { name: 'Bragi を始める' }).click();
  await expect(page.getByRole('heading', { level: 1, name: /下書き/ })).toBeVisible();

  await page.getByRole('link', { name: '設定' }).click();
  await page.getByRole('tab', { name: 'エージェント・MCP' }).click();
  const summary = page.locator('.connect-manual summary');
  await expect(summary).toBeVisible();
  await summary.focus();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Shift+Tab');
  const summaryFocus = await summary.evaluate(el => ({
    matches: el.matches(':focus-visible'),
    outlineStyle: getComputedStyle(el).outlineStyle,
    outlineColor: getComputedStyle(el).outlineColor,
  }));
  expect(summaryFocus.matches).toBe(true);
  expect(summaryFocus.outlineStyle).toBe('solid');
  expect(summaryFocus.outlineColor).toBe('rgb(43, 39, 35)');

  await page.locator('nav.side a[data-view="mine"]').click();
  await page.getByTestId('dash-all-switch').click();
  await page.getByText('Bragi へようこそ').first().click();
  const p = page.locator('.ProseMirror p').first();
  await expect(p).toBeVisible();
  await p.click({ clickCount: 3 });
  await page.keyboard.press('ControlOrMeta+k');
  const cmdkInput = page.locator('.inline-request input');
  await expect(cmdkInput).toBeVisible();
  const inputFocus = await cmdkInput.evaluate(el => ({
    matches: el.matches(':focus-visible'),
    outlineStyle: getComputedStyle(el).outlineStyle,
    outlineColor: getComputedStyle(el).outlineColor,
  }));
  expect(inputFocus.matches).toBe(true);
  expect(inputFocus.outlineStyle).toBe('solid');
  expect(inputFocus.outlineColor).toBe('rgb(43, 39, 35)');

  // Verify dark-surface toolbar buttons receive a light focus ring distinct from their dark container background.
  await page.keyboard.press('Escape');
  await p.click({ clickCount: 3 });
  const darkButton = page.locator('.writer-selection-tools button').first();
  await expect(darkButton).toBeVisible();
  await darkButton.focus();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Shift+Tab');
  const darkFocus = await darkButton.evaluate(el => {
    const bar = el.closest('.writer-selection-tools')!;
    return {
      matches: el.matches(':focus-visible'),
      outlineStyle: getComputedStyle(el).outlineStyle,
      outlineColor: getComputedStyle(el).outlineColor,
      barBg: getComputedStyle(bar).backgroundColor,
    };
  });
  expect(darkFocus.matches).toBe(true);
  expect(darkFocus.outlineStyle).toBe('solid');
  expect(darkFocus.outlineColor).not.toBe(darkFocus.barBg);
  expect(darkFocus.outlineColor).toBe('rgb(246, 243, 236)');
});
