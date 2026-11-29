import { test, expect } from '@playwright/test';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createEditorServer } from '../../server.mjs';

const fixture = path.resolve('test/fixtures/run');
const json = value => JSON.stringify(value);

test('switching targets flushes edits made during an in-flight suggestion save', async ({ page }) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-suggestion-race-e2e-'));
  const run = path.join(tmp, 'run');
  await cp(fixture, run, { recursive: true });
  const listing = JSON.parse(await readFile(path.join(run, 'editor-targets.json'), 'utf8'));
  listing.targets = [
    { id: 'suggestion-sample', title: 'Suggestion sample', medium: 'Synthetic', version: 'test', source: '05_final/suggestion-sample.md' },
    { id: 'other-sample', title: 'Other sample', medium: 'Synthetic', version: 'test', source: '05_final/other-sample.md' },
  ];
  await writeFile(path.join(run, 'editor-targets.json'), json(listing));
  await writeFile(path.join(run, '05_final/suggestion-sample.md'), '# Suggestion sample\n\nReplace this phrase.\n\nKeep this paragraph.\n');
  await writeFile(path.join(run, '05_final/other-sample.md'), '# Other sample\n\nOther text.\n');
  const server = await createEditorServer({ run, port: 0 });
  const origin = `http://127.0.0.1:${server.address().port}`;
  let releaseDraftPut!: () => void;
  let notifyDraftPut!: () => void;
  const draftPutRelease = new Promise<void>(resolve => { releaseDraftPut = resolve; });
  const draftPutSeen = new Promise<void>(resolve => { notifyDraftPut = resolve; });
  let held = false;
  try {
    await page.route(`${origin}/api/drafts/suggestion-sample`, async route => {
      if (route.request().method() === 'PUT' && !held) { held = true; notifyDraftPut(); await draftPutRelease; }
      await route.continue();
    });
    await page.goto(`${origin}/?__test=1`);
    const editor = page.locator('.ProseMirror');
    await expect(editor).toContainText('Keep this paragraph.');
    await page.waitForFunction(() => typeof (window as Window & { __bragiInjectSuggestion?: unknown }).__bragiInjectSuggestion === 'function');
    expect(await page.evaluate(() => (window as Window & { __bragiInjectSuggestion?: (quote: string, replacement: string) => boolean }).__bragiInjectSuggestion?.('Replace this phrase.', 'Use this wording.') ?? false)).toBe(true);
    await page.locator('[data-suggestion-accept]').click();
    await draftPutSeen;
    await editor.locator('p').nth(1).click();
    await page.keyboard.press('End');
    await page.keyboard.insertText(' changed');
    await page.getByRole('button', { name: /Suggestion sample/ }).click();
    await page.getByRole('button', { name: /Other sample/ }).click();
    releaseDraftPut();
    await expect(page.locator('.doc-title')).toContainText('Suggestion sample');
    await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'saved', { timeout: 8000 });
    await page.getByRole('button', { name: /Other sample/ }).click();
    await expect(page.locator('.doc-title')).toContainText('Other sample');
    const saved = await (await page.request.get(`${origin}/api/drafts/suggestion-sample`)).json();
    expect(saved.state.markdown).toBe('# Suggestion sample\n\nUse this wording.\n\nKeep this paragraph. changed\n');
    expect(saved.suggestions).toEqual([]);
  } finally {
    releaseDraftPut();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(tmp, { recursive: true, force: true });
  }
});

test('readonly suggestions cannot be rejected into an unsavable dirty state', async ({ page }) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-suggestion-readonly-e2e-'));
  const run = path.join(tmp, 'run');
  await cp(fixture, run, { recursive: true });
  const listing = JSON.parse(await readFile(path.join(run, 'editor-targets.json'), 'utf8'));
  listing.targets = [{ id: 'suggestion-sample', title: 'Suggestion sample', medium: 'Synthetic', version: 'test', source: '05_final/suggestion-sample.md' }];
  await writeFile(path.join(run, 'editor-targets.json'), json(listing));
  await writeFile(path.join(run, '05_final/suggestion-sample.md'), '# Suggestion sample\n\nReplace this phrase.\n\n| unsupported | syntax |\n| --- | --- |');
  await mkdir(path.join(run, '05_final/editor/suggestion-sample'), { recursive: true });
  await writeFile(path.join(run, '05_final/editor/suggestion-sample/suggestions.json'), json([
    { id: 'suggestion-1', quote: 'Replace this phrase.', replacement: 'Use this wording.', status: 'pending' },
  ]));
  const server = await createEditorServer({ run, port: 0 });
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    await page.goto(origin);
    await expect(page.locator('.unsupported')).toBeVisible();
    await expect(page.locator('.suggestion-item')).toBeVisible();
    await expect(page.getByRole('button', { name: '捨てる' })).toBeDisabled();
    await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'clean');
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(tmp, { recursive: true, force: true });
  }
});
