import { test, expect } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const FAKE = `let input = '';
process.stdin.on('data', d => { input += d; });
process.stdin.on('end', () => {
  process.stdout.write(JSON.stringify({ result: JSON.stringify({ findings: [] }) }));
});
`;

let tmp: string;
let server: ChildProcess;
let origin: string;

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
  await expect(page.getByRole('heading', { name: 'どこで書いていますか' })).toBeVisible();

  const entryOverflow = await page.evaluate(() => ({
    scroll: document.documentElement.scrollWidth,
    client: document.documentElement.clientWidth,
  }));
  expect(entryOverflow.scroll).toBeLessThanOrEqual(entryOverflow.client);

  const entryCards = page.locator('.setup-card');
  const entryCardCount = await entryCards.count();
  expect(entryCardCount).toBe(3);

  for (let i = 0; i < entryCardCount; i++) {
    const card = entryCards.nth(i);
    const cardBox = await card.boundingBox();
    expect(cardBox).not.toBeNull();
    expect(cardBox!.x).toBeGreaterThanOrEqual(0);
    expect(cardBox!.x + cardBox!.width).toBeLessThanOrEqual(390);

    const radioBox = await card.locator('.setup-radio').boundingBox();
    expect(radioBox).not.toBeNull();
    expect(radioBox!.x).toBeGreaterThanOrEqual(0);
    expect(radioBox!.x + radioBox!.width).toBeLessThanOrEqual(390);

    const whoBox = await card.locator('.setup-who').boundingBox();
    expect(whoBox).not.toBeNull();
    expect(whoBox!.width).toBeGreaterThanOrEqual(200);
    expect(whoBox!.x + whoBox!.width).toBeLessThanOrEqual(390);
    expect(whoBox!.height).toBeLessThanOrEqual(80);
  }

  await page.getByRole('button', { name: /まずサンプルで試す/ }).click();
  await expect(page.getByRole('heading', { name: 'どのエージェントと書きますか' })).toBeVisible();

  const agentOverflow = await page.evaluate(() => ({
    scroll: document.documentElement.scrollWidth,
    client: document.documentElement.clientWidth,
  }));
  expect(agentOverflow.scroll).toBeLessThanOrEqual(agentOverflow.client);

  const agentCards = page.locator('.setup-card');
  const agentCardCount = await agentCards.count();
  expect(agentCardCount).toBe(2);
  for (let i = 0; i < agentCardCount; i++) {
    const card = agentCards.nth(i);
    const radioBox = await card.locator('.setup-radio').boundingBox();
    expect(radioBox).not.toBeNull();
    expect(radioBox!.x + radioBox!.width).toBeLessThanOrEqual(390);

    const whoBox = await card.locator('.setup-who').boundingBox();
    expect(whoBox).not.toBeNull();
    expect(whoBox!.width).toBeGreaterThanOrEqual(200);
    expect(whoBox!.x + whoBox!.width).toBeLessThanOrEqual(390);
  }

  const backBox = await page.locator('.setup-back').boundingBox();
  const summaryBox = await page.locator('.setup-summary').boundingBox();
  expect(backBox).not.toBeNull();
  expect(summaryBox).not.toBeNull();
  expect(backBox!.x + backBox!.width).toBeLessThanOrEqual(summaryBox!.x + 1);
});

test('390px hinted dashboard wraps hint below title so article title keeps readable width', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(origin);
  await page.getByRole('button', { name: /まずサンプルで試す/ }).click();
  await page.getByRole('button', { name: 'Bragi を始める' }).click();
  await expect(page.getByRole('heading', { name: '下書きの一覧' })).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  const hintedRow = page.locator('.q-row.q-hinted').first();
  await expect(hintedRow).toBeVisible();

  const dashOverflow = await page.evaluate(() => ({
    scroll: document.documentElement.scrollWidth,
    client: document.documentElement.clientWidth,
  }));
  expect(dashOverflow.scroll).toBeLessThanOrEqual(dashOverflow.client);

  const titleBox = await hintedRow.locator('.q-title').boundingBox();
  const hintBox = await hintedRow.locator('.q-hint').boundingBox();
  const closeBox = await hintedRow.locator('.q-hint-close').boundingBox();
  expect(titleBox).not.toBeNull();
  expect(hintBox).not.toBeNull();
  expect(closeBox).not.toBeNull();

  expect(titleBox!.width).toBeGreaterThanOrEqual(200);
  expect(titleBox!.height).toBeLessThanOrEqual(60);
  expect(hintBox!.width).toBeGreaterThanOrEqual(200);
  expect(hintBox!.x + hintBox!.width).toBeLessThanOrEqual(390);
  expect(hintBox!.y).toBeGreaterThanOrEqual(titleBox!.y + titleBox!.height - 2);
  expect(closeBox!.x + closeBox!.width).toBeLessThanOrEqual(390);
});

test('keyboard focus uses the unified ink focus ring on connect controls and Cmd+K input', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(origin);
  await page.getByRole('button', { name: /まずサンプルで試す/ }).click();
  await page.getByRole('button', { name: 'Bragi を始める' }).click();
  await expect(page.getByRole('heading', { name: '下書きの一覧' })).toBeVisible();

  await page.getByRole('link', { name: 'エージェント連携' }).click();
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
  expect(summaryFocus.outlineColor).toBe('rgb(48, 45, 40)');

  await page.getByRole('link', { name: /下書き/ }).click();
  await page.getByText('Bragi へようこそ').first().click();
  const p = page.locator('.ProseMirror p').first();
  await expect(p).toBeVisible();
  await p.click({ clickCount: 3 });
  await page.keyboard.press('Meta+k');
  const cmdkInput = page.locator('.inline-request input');
  if (!(await cmdkInput.isVisible().catch(() => false))) {
    await page.keyboard.press('Control+k');
  }
  await expect(cmdkInput).toBeVisible();
  const inputFocus = await cmdkInput.evaluate(el => ({
    matches: el.matches(':focus-visible'),
    outlineStyle: getComputedStyle(el).outlineStyle,
    outlineColor: getComputedStyle(el).outlineColor,
  }));
  expect(inputFocus.matches).toBe(true);
  expect(inputFocus.outlineStyle).toBe('solid');
  expect(inputFocus.outlineColor).toBe('rgb(48, 45, 40)');
});
