// From the repo root: npm run build && node docs/make-screenshots.mjs
// Requires Playwright Chromium. All drafts and agent suggestions are fictional.
import { chromium } from '@playwright/test';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createEditorServer } from '../apps/editor/server.mjs';
import { createDecision, proposeDecision } from '@wle/core';

const out = path.join(import.meta.dirname, 'images');
const base = await mkdtemp(path.join(os.tmpdir(), 'bragi-docs-'));
const plainRoot = path.join(base, 'Field notes');
const state = path.join(plainRoot, '.bragi');
const ledgerDir = path.join(state, 'ledger');
const proposalsDir = path.join(state, 'proposals');
const title = 'The last ferry';
const selected = 'The departure of the ferry was announced by three short blasts.';
const story = [
  'At six, the ticket clerk put a saucer over his tea and walked down to the landing. I followed him with my bicycle.',
  selected,
  'Nobody moved. Across the water, a girl in a yellow coat came running down the hill, one hand on her hat.',
  '“Every Thursday,” the clerk said.',
  'He leaned my bicycle against the rail and went back for his tea.',
];

async function seed() {
  await mkdir(plainRoot);
  for (const [name, body] of [
    [title, story.join('\n\n')],
    ['A tide table in the kitchen', 'My father kept the tide table next to the stove.'],
    ['Bread for the night shift', 'The first loaves came out at midnight.'],
    ['Notes on a folded map', 'Each crease marks a place we stopped.'],
    ['The bell at low water', 'At low water we could walk to the island.'],
  ]) await writeFile(path.join(plainRoot, name + '.md'), '# ' + name + '\n\n' + body + '\n');

  for (const [slug, body] of [
    ['open', 'Start instructions with the button to press.'],
    ['dialogue', 'Use one short sentence per editing step.'],
    ['ending', 'State the concrete outcome at the end of a paragraph.'],
  ]) await createDecision(ledgerDir, {
    id: 'D-2026-11-15-' + slug, scope: 'global', kind: 'phrasing', status: 'active',
    decided_by: 'Sam', decided_at: '2026-11-15', source: 'manual', body,
  });
  await proposeDecision(proposalsDir, ledgerDir, {
    slug: 'time', proposed_by: 'Bragi', scope: 'global', kind: 'phrasing',
    source: 'editor', body: 'Spell out the time of day in narrative prose.',
  }, '2026-11-21');
}

for (const key of Object.keys(process.env)) if (key.startsWith('BRAGI_')) delete process.env[key];
// Open the rewrite prompt without submitting a request or invoking a local agent.
Object.assign(process.env, { BRAGI_AUTHOR: 'Sam', BRAGI_AGENT: 'claude', BRAGI_CLAUDE_BIN: path.join(base, 'unused') });
let browser, server;
try {
  await seed();
  server = await createEditorServer({
    port: 0, github: null, taskNotesDir: null, plainRoot, scope: { kind: 'folder', folders: [''] },
    draftsRoot: path.join(state, 'runs'), ledgerDir, proposalsDir,
    distill: async () => JSON.stringify({
      candidates: [{
        scope: 'global', kind: 'phrasing', rule: 'Name the person doing the action.',
        why: 'The captain now sounds the horn in the revised sentence.', evidence: ['E00'],
      }], recurrence: [],
    }),
  });
  const origin = 'http://127.0.0.1:' + server.address().port;
  browser = await chromium.launch(
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
      ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH }
      : undefined,
  );
  const page = await browser.newPage({
    viewport: { width: 1080, height: 640 }, deviceScaleFactor: 2,
    locale: 'en-US', colorScheme: 'light', reducedMotion: 'reduce',
  });
  page.setDefaultTimeout(6000);
  const shoot = async (file, height) => {
    await page.setViewportSize({ width: 1080, height });
    await page.mouse.move(0, 0);
    await page.evaluate(() => document.fonts.ready);
    console.log(file, await page.locator('body').innerText());
    await page.screenshot({ path: path.join(out, file + '.png'), animations: 'disabled' });
  };
  await page.goto(origin + '/?lang=en');
  const row = page.locator('.q-row').filter({ hasText: title });
  await page.locator('.dash-orient-close').click();
  await row.getByRole('link').first().click();
  await page.locator('.ProseMirror').waitFor();
  await page.goto(origin + '/');
  await row.waitFor();
  await shoot('list', 540);
  await row.getByRole('link').first().click();
  const passage = page.locator('.ProseMirror p').filter({ hasText: selected });
  await passage.click();
  await passage.evaluate(p => window.getSelection().selectAllChildren(p));
  await page.keyboard.press('Meta+k');
  const prompt = page.getByRole('dialog', { name: 'Rewrite request' });
  await prompt.getByRole('textbox').fill('Make the captain the subject. Keep the three blasts.');
  await shoot('editor', 660);
  await page.keyboard.press('Escape');

  await passage.evaluate(p => window.getSelection().selectAllChildren(p));
  const saved = page.waitForResponse(r => r.request().method() === 'PUT' && r.url().endsWith('/api/drafts/text'));
  await page.keyboard.insertText('The captain sounded three short blasts.');
  await saved;
  await page.locator('.finish-primary').click();
  await page.locator('dialog[open]').getByRole('button', { name: 'Finish editing' }).click();
  await page.locator('article.judgment').waitFor();
  await shoot('completion', 560);
  await page.goto(origin + '/?lang=en#/proposals');
  await page.getByRole('button', { name: 'Add rule' }).first().waitFor();
  await shoot('proposals', 510);
  await page.getByText('Name the person doing the action.', { exact: true }).first().click();
  await page.getByRole('button', { name: 'Add rule' }).first().click();
  await page.locator('.cand-toast').waitFor();
  await page.locator('a[data-view="ledger"]').click();
  await page.getByText('Use one short sentence per editing step.').waitFor();
  await shoot('ledger', 520);
} finally {
  await browser?.close();
  if (server) await new Promise(resolve => server.close(resolve));
  await rm(base, { recursive: true, force: true });
}
