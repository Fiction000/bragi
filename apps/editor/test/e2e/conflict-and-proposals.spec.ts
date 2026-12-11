// PR 2B-2: the file changed outside Bragi (band → 3-way panel → resolve), and an agent's propose_patch proposal from the
// sidecar store accepted in the editor and finished into the file.
import { test, expect, type Page } from '@playwright/test';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createEditorServer } from '../../server.mjs';
import { slugFor } from '../../plain.mjs';
import { readProposalState, seedProposals } from '../store-proposal-seed.mjs';
import ja from '../../src/locales/ja.ts';
import en from '../../src/locales/en.ts';

const EVIDENCE = process.env.BRAGI_EVIDENCE_DIR ?? path.resolve('test-results');
const ARTICLE = '# Story\n\nThe opening line.\n\nThe middle part stays.\n\nThe closing line.\n';
let tmp: string, root: string, storeDir: string, server: any, origin: string;

test.beforeEach(async () => {
  tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-pr2b2-e2e-')));
  root = path.join(tmp, 'notes');
  storeDir = path.join(tmp, 'state');
  await mkdir(root);
  await writeFile(path.join(root, 'story.md'), ARTICLE);
});
test.afterEach(async () => { await new Promise(r => server.close(r)); await rm(tmp, { recursive: true, force: true }); });

const listen = async () => {
  server = await createEditorServer({ draftsRoot: path.join(root, '.bragi', 'runs'), ledgerDir: path.join(root, '.bragi', 'ledger'), plainRoot: root, storeDir, port: 0, github: null, taskNotesDir: null, distill: null });
  origin = `http://127.0.0.1:${server.address().port}`;
};
const editorDir = () => path.join(root, '.bragi', 'runs', slugFor('story.md'), 'v1', '05_final', 'editor', 'text');
const open = async (page: Page, lang: string) => {
  await page.goto(`${origin}/?lang=${lang}`);
  await page.locator('.q-row').filter({ has: page.getByRole('heading', { name: 'Story', exact: true }) }).getByRole('link', { name: 'Story', exact: true }).click();
  await expect(page.locator('.ProseMirror')).toContainText('The opening line.');
};

// Nothing in the panel reaches past the viewport or is cut by a clipping box: the dialog, each row and each cell.
async function assertNoOverflow(page: Page) {
  const report = await page.evaluate(() => {
    const vw = document.documentElement.clientWidth;
    const dialog = document.querySelector('.conflict-dialog') as HTMLElement;
    const grid = dialog.querySelector('.conflict-grid') as HTMLElement;
    const box = dialog.getBoundingClientRect();
    const bad: string[] = [];
    if (box.left < 0 || box.right > vw + 0.5) bad.push(`dialog ${box.left}-${box.right} / ${vw}`);
    if (grid.scrollWidth > grid.clientWidth + 1) bad.push(`grid scroll ${grid.scrollWidth} > ${grid.clientWidth}`);
    for (const el of dialog.querySelectorAll<HTMLElement>('.conflict-row, .conflict-cell, .conflict-cell p, .conflict-actions button')) {
      const r = el.getBoundingClientRect();
      if (r.width === 0) continue;
      if (r.left < box.left - 0.5 || r.right > box.right + 0.5) bad.push(`${el.className} ${r.left}-${r.right} outside ${box.left}-${box.right}`);
      if (el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).overflowX !== 'visible') bad.push(`${el.className} clipped ${el.scrollWidth} > ${el.clientWidth}`);
    }
    return { bad, docScroll: document.documentElement.scrollWidth, vw };
  });
  expect(report.bad).toEqual([]);
  expect(report.docScroll).toBeLessThanOrEqual(report.vw);
}

for (const [lang, d, viewport, resolution] of [
  ['ja', ja, { width: 1440, height: 900 }, 'keep_author'],
  ['en', en, { width: 390, height: 844 }, 'adopt_external'],
] as const) {
  test(`${lang} ${viewport.width}px: a file changed outside shows the band, the 3-way panel resolves it (${resolution}) and keeps the other version`, async ({ page }) => {
    await listen();
    await page.setViewportSize(viewport);
    await open(page, lang);
    await page.locator('.ProseMirror p').first().click();
    await page.keyboard.press('End');
    await page.keyboard.insertText(' Mine.');
    await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'saved');
    await expect(page.getByTestId('conflict-band')).toHaveCount(0);

    // Someone edits the same paragraph in another app; coming back to the window asks again.
    await writeFile(path.join(root, 'story.md'), ARTICLE.replace('The opening line.', 'The opening line, edited outside.'));
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    const band = page.getByTestId('conflict-band');
    await expect(band).toBeVisible();
    await expect(band).toContainText(d['conflict.band.title'] as string);
    // Quiet: no accent bar on top of the notice.
    expect(await band.evaluate(el => getComputedStyle(el).borderTopWidth === getComputedStyle(el).borderBottomWidth && getComputedStyle(el).borderTopColor === getComputedStyle(el).borderBottomColor)).toBe(true);

    await band.getByRole('button', { name: d['conflict.band.review'] as string }).click();
    const panel = page.getByTestId('conflict-panel');
    await expect(panel).toBeVisible();
    await expect(panel).toContainText(d['conflict.kept'] as string);
    const row = panel.locator('.conflict-row[data-status="conflict"]');
    await expect(row).toHaveCount(1);
    await expect(row.locator('[data-side="base"]')).toContainText('The opening line.');
    await expect(row.locator('[data-side="external"]')).toContainText('The opening line, edited outside.');
    await expect(row.locator('[data-side="author"]')).toContainText('The opening line. Mine.');
    await assertNoOverflow(page);
    await page.screenshot({ path: path.join(EVIDENCE, `pr2b2-conflict-panel-${lang}-${viewport.width}.png`), fullPage: false });

    const resolve = page.waitForRequest(r => r.url().endsWith('/resolve-conflict') && r.method() === 'POST');
    await panel.getByRole('button', { name: d[resolution === 'keep_author' ? 'conflict.keepAuthor' : 'conflict.adoptExternal'] as string }).click();
    const sent = (await resolve).postDataJSON();
    expect(sent.expectedExternalHash).toMatch(/^[0-9a-f]{64}$/);
    await expect(panel).toHaveCount(0);
    await expect(band).toHaveCount(0);
    await expect(page.getByTestId('conflict-resolved')).toContainText(d['conflict.resolved'] as string);
    await expect(page.locator('.error')).toHaveCount(0);

    const files = await readdir(editorDir());
    if (resolution === 'keep_author') {
      const stash = files.find(f => /^nat-final\.external-.*\.md$/.test(f));
      expect(stash, 'the outside version is kept').toBeTruthy();
      expect(await readFile(path.join(editorDir(), stash!), 'utf8')).toContain('edited outside');
      await expect(page.locator('.ProseMirror')).toContainText('The opening line. Mine.');
      // Finishing now writes the writer's version back, with no conflict in the way.
      await page.getByRole('button', { name: d['finish.button'] as string }).first().click();
      await page.getByRole('button', { name: d['finish.ask.confirm'] as string }).click();
      await expect(page.getByRole('heading', { name: d['completion.title'] as string })).toBeVisible();
      await expect(page.getByTestId('writeback-notice')).toHaveCount(0);
      expect(await readFile(path.join(root, 'story.md'), 'utf8')).toContain('The opening line. Mine.');
    } else {
      const stash = files.find(f => /^nat-final\.conflict-.*\.md$/.test(f));
      expect(stash, 'the writer\'s version is kept').toBeTruthy();
      expect(await readFile(path.join(editorDir(), stash!), 'utf8')).toContain('The opening line. Mine.');
      await expect(page.locator('.ProseMirror')).toContainText('The opening line, edited outside.');
    }
  });
}

test('the 3-way panel fits a 390px phone and a 1440px desktop without clipping, in ja and en', async ({ page }) => {
  await listen();
  for (const [lang, d] of [['ja', ja], ['en', en]] as const) {
    await page.setViewportSize({ width: 1440, height: 900 });
    await open(page, lang);
    await page.locator('.ProseMirror p').first().click();
    await page.keyboard.press('End');
    await page.keyboard.insertText(' A much longer sentence the writer added, long enough to wrap across several lines in a narrow column.');
    await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'saved');
    await writeFile(path.join(root, 'story.md'), ARTICLE.replace('The opening line.', `The opening line, edited outside ${lang} with a_very_long_unbroken_token_${'x'.repeat(80)}.`));
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.getByTestId('conflict-band').getByRole('button', { name: d['conflict.band.review'] as string }).click();
    await expect(page.getByTestId('conflict-panel')).toBeVisible();
    await assertNoOverflow(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await assertNoOverflow(page);
    await page.getByTestId('conflict-panel').getByRole('button', { name: d['conflict.manual'] as string }).click();
    await expect(page.getByTestId('conflict-panel').locator('textarea')).toHaveValue(/Mine|longer sentence/);
    await page.screenshot({ path: path.join(EVIDENCE, `pr2b2-conflict-manual-${lang}-390.png`), fullPage: false });
    await page.getByTestId('conflict-panel').getByRole('button', { name: d['conflict.back'] as string }).click();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('conflict-panel')).toHaveCount(0);
    // Back to the original for the next language.
    await writeFile(path.join(root, 'story.md'), ARTICLE);
    await rm(path.join(root, '.bragi'), { recursive: true, force: true });
  }
});

for (const [lang, d] of [['ja', ja], ['en', en]] as const) {
  test(`${lang}: an agent's propose_patch proposal waits in the editor, one click accepts it, and finishing writes it to the file`, async ({ page }) => {
    const { ids: [proposalId] } = await seedProposals({ root, storeDir, rel: 'story.md', patches: [{ expected_before: 'middle part stays', replacement: 'middle part moves', rationale: 'Livelier verb.' }], agent: 'copy-reviewer' });
    await listen();
    await page.setViewportSize({ width: 1440, height: 900 });
    await open(page, lang);
    const list = page.locator('.suggestion-list');
    const item = list.locator(`[data-suggestion-id="${proposalId}"]`);
    await expect(item).toBeVisible();
    await expect(item.getByTestId('store-proposal')).toContainText('copy-reviewer');
    await expect(page.locator('.suggestion-deleted')).toHaveText('middle part stays');

    await item.getByRole('button', { name: d['action.adopt'] as string }).click();
    await expect(page.locator('.ProseMirror')).toContainText('The middle part moves.');
    await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'saved');
    await expect.poll(async () => (await readProposalState({ root, storeDir })).proposals[0].status).toBe('accepted');
    expect(JSON.parse(await readFile(path.join(editorDir(), 'suggestions.json'), 'utf8'))).toEqual([]);

    await page.getByRole('button', { name: d['finish.button'] as string }).first().click();
    await page.getByRole('button', { name: d['finish.ask.confirm'] as string }).click();
    await expect(page.getByRole('heading', { name: d['completion.title'] as string })).toBeVisible();
    expect(await readFile(path.join(root, 'story.md'), 'utf8')).toBe(ARTICLE.replace('middle part stays', 'middle part moves'));
    const rows = await readProposalState({ root, storeDir });
    expect(rows.proposals).toHaveLength(1);
    expect(rows.proposals[0]).toMatchObject({ proposal_id: proposalId, status: 'accepted', resolved_by: 'author' });
    expect(rows.events.filter(e => e.kind === 'accept_patch').map(e => e.proposal_id)).toEqual([proposalId]);
    expect(rows.outbox.map(e => e.event_type)).toEqual(['proposal.accepted']);
  });
}
