import { test, expect } from '@playwright/test';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createEditorServer } from '../../server.mjs';

const FAKE_KEY = 'review-e2e-test-key';
const fixture = path.resolve('test/fixtures/run');
const json = value => JSON.stringify(value);
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

async function withReviewFixture(page, markdown, findings, check, extraTargets = [], beforeStart = async () => {}) {
  const oldUrl = process.env.BRAGI_HERMES_API_URL, oldKey = process.env.BRAGI_HERMES_API_KEY;
  let input = '';
  const hermes = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (req.method === 'POST' && req.url === '/v1/runs') {
      input = JSON.parse(Buffer.concat(chunks).toString()).input;
      res.writeHead(202, { 'content-type': 'application/json' });
      res.end(json({ run_id: 'review-e2e-run', status: 'queued' }));
      return;
    }
    if (req.method === 'GET' && req.url === '/v1/runs/review-e2e-run') {
      const sectionId = input.match(/section_id=(s-[a-f0-9]+)/)[1];
      const sectionSha = input.match(/section_sha=([a-f0-9]{64})/)[1];
      const result = { findings: findings.map(finding => ({ ...finding, section_id: sectionId, base_revision: sectionSha })) };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(json({ run_id: 'review-e2e-run', status: 'completed', output: json(result) }));
      return;
    }
    if (req.method === 'GET' && req.url === '/v1/runs/review-e2e-run/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('');
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const port = await listen(hermes);
  process.env.BRAGI_HERMES_API_URL = `http://127.0.0.1:${port}`;
  process.env.BRAGI_HERMES_API_KEY = FAKE_KEY;
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'bragi-review-suggestions-'));
  const runDir = path.join(tmp, 'run');
  await cp(fixture, runDir, { recursive: true });
  const targetId = 'review-sample';
  const targetFile = path.join(runDir, 'editor-targets.json');
  const listing = JSON.parse(await readFile(targetFile, 'utf8'));
  listing.targets = [{ id: targetId, title: 'Review sample', medium: 'Synthetic', version: 'test', source: '05_final/review-sample.md' }, ...extraTargets.map(({ markdown: content, ...target }) => target)];
  await writeFile(targetFile, json(listing));
  await writeFile(path.join(runDir, '05_final/review-sample.md'), markdown);
  for (const target of extraTargets) await writeFile(path.join(runDir, target.source), target.markdown);
  const server = await createEditorServer({ run: runDir, port: 0 });
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    await page.goto(origin);
    await expect(page.getByRole('combobox', { name: 'レビューする節' })).toBeVisible();
    await beforeStart();
    await page.getByRole('button', { name: 'この節をレビュー' }).click();
    await expect(page.locator('.review-finding')).toHaveCount(findings.length, { timeout: 10000 });
    await check({ origin, targetId, runDir });
  } finally {
    await new Promise(resolve => server.close(resolve));
    await new Promise(resolve => hermes.close(resolve));
    await rm(tmp, { recursive: true, force: true });
    if (oldUrl === undefined) delete process.env.BRAGI_HERMES_API_URL; else process.env.BRAGI_HERMES_API_URL = oldUrl;
    if (oldKey === undefined) delete process.env.BRAGI_HERMES_API_KEY; else process.env.BRAGI_HERMES_API_KEY = oldKey;
  }
}

const original = '# Review sample\n\nFirst sentence is unclear.\n\nA second sentence needs support.\n\nA note belongs beside this sentence.\n';
const findings = [
  { finding_id: 'finding-one', anchor: { quote: 'First sentence is unclear.', occurrence: 1 }, category: 'auto', rationale: '一文を短くします。', proposal: 'First sentence is clear.', decision_required: false, source_refs: [] },
  { finding_id: 'finding-two', anchor: { quote: 'A second sentence needs support.', occurrence: 1 }, category: 'decision', rationale: '表現を整えます。', proposal: 'A second sentence has support.', decision_required: true, source_refs: [] },
  { finding_id: 'finding-note', anchor: { quote: 'A note belongs beside this sentence.', occurrence: 1 }, category: 'decision', rationale: 'この指摘には本文の置換案がありません。', proposal: '', decision_required: true, source_refs: [] },
];

test('review proposals map through edits in the same section and accept from panel or body into saved markdown', async ({ page }) => {
  await withReviewFixture(page, original, findings, async ({ origin, targetId }) => {
    const editor = page.locator('.ProseMirror');
    await expect(page.locator('.suggestion-deleted')).toHaveCount(2);
    await expect(page.locator('.review-navigator')).toContainText('2件の有効な提案');
    await expect(page.locator('.review-finding').filter({ hasText: 'この指摘には本文の置換案がありません。' })).toContainText('メモ');
    await page.getByRole('button', { name: '次へ' }).click();
    const noteParagraph = editor.locator('p').filter({ hasText: 'A note belongs beside this sentence.' });
    await expect(noteParagraph).toHaveCount(1);
    await noteParagraph.evaluate(element => {
      const range = document.createRange();
      range.selectNodeContents(element);
      range.collapse(false);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      element.closest('.ProseMirror').focus();
    });
    await page.keyboard.insertText(' Human edit.');
    await expect(page.locator('.suggestion-deleted')).toHaveCount(2);
    await page.locator('.review-finding').filter({ hasText: 'First sentence is unclear.' }).getByRole('button', { name: '採る' }).click();
    await expect(editor).toContainText('First sentence is clear.');
    await page.locator('[data-suggestion-accept]').click();
    await expect(editor).toContainText('A second sentence has support.');
    await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'saved', { timeout: 10000 });
    const saved = await (await page.request.get(`${origin}/api/drafts/${targetId}`)).json();
    expect(saved.state.markdown).toBe('# Review sample\n\nFirst sentence is clear.\n\nA second sentence has support.\n\nA note belongs beside this sentence. Human edit.\n');
    expect(saved.suggestions.map(item => item.status).sort()).toEqual(['accepted', 'accepted', 'pending']);
    await expect(page.locator('.suggestion-list .suggestion-item')).toHaveCount(0);
    await page.reload();
    await expect(page.locator('.suggestion-deleted')).toHaveCount(0);
    await expect(page.locator('.review-panel')).toContainText('提案を採りました');
  });
});

test('duplicate quotes in other sections do not suppress or misplace the selected review finding', async ({ page }) => {
  const markdown = '# First section\n\nRepeated phrase.\n\n# Second section\n\nRepeated phrase.\n';
  const finding = { ...findings[0], finding_id: 'duplicate-quote', anchor: { quote: 'Repeated phrase.', occurrence: 1 }, proposal: 'Revised phrase.' };
  await withReviewFixture(page, markdown, [finding], async () => {
    await expect(page.locator('.suggestion-deleted')).toHaveCount(1);
    await expect(page.locator('.suggestion-deleted')).toHaveText('Repeated phrase.');
  });
});

test('duplicate quotes in other sections restore the reviewed occurrence after reload', async ({ page }) => {
  const markdown = '# First section\n\nRepeated phrase.\n\n# Second section\n\nRepeated phrase.\n';
  const finding = { ...findings[0], finding_id: 'duplicate-quote', anchor: { quote: 'Repeated phrase.', occurrence: 1 }, proposal: 'Revised phrase.' };
  await withReviewFixture(page, markdown, [finding], async () => {
    await expect(page.locator('.suggestion-deleted')).toHaveCount(1);
    await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'saved', { timeout: 10000 });
    await page.reload();
    await expect(page.locator('.suggestion-deleted')).toHaveCount(1);
    await expect(page.locator('.suggestion-deleted')).toHaveText('Repeated phrase.');
  });
});

test('a null session response clears stale review UI after the section revision changes', async ({ page }) => {
  await withReviewFixture(page, original, [findings[0]], async () => {
    await page.route('**/api/reviews/session?*', route => route.fulfill({ status: 200, contentType: 'application/json', body: 'null' }));
    const note = page.locator('.ProseMirror p').filter({ hasText: 'A note belongs beside this sentence.' });
    await note.evaluate(element => {
      const range = document.createRange();
      range.selectNodeContents(element);
      range.collapse(false);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      element.closest('.ProseMirror').focus();
    });
    await page.keyboard.insertText(' Changed.');
    await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'saved', { timeout: 10000 });
    await expect(page.locator('.review-finding')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'この節をレビュー' })).toBeVisible();
  });
});

test('completed review session recreates missing suggestions when reopened', async ({ page }) => {
  await withReviewFixture(page, original, [findings[0]], async ({ targetId, runDir }) => {
    await expect(page.locator('.suggestion-deleted')).toHaveCount(1);
    await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'saved', { timeout: 10000 });
    await writeFile(path.join(runDir, '05_final', 'editor', targetId, 'suggestions.json'), json([]));
    await page.reload();
    await expect(page.locator('.suggestion-deleted')).toHaveCount(1);
    await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'saved', { timeout: 10000 });
  });
});

test('reject saves review status in the sidecar without a second decision request', async ({ page }) => {
  const finding = findings[0];
  await withReviewFixture(page, original, [finding], async ({ origin, targetId }) => {
    await expect(page.locator('.suggestion-deleted')).toHaveCount(1);
    let decisionPosts = 0;
    page.on('request', request => { if (request.url().includes('/api/reviews/') && request.url().includes('/discard?') && request.method() === 'POST') decisionPosts++; });
    await page.locator('.review-finding').filter({ hasText: finding.rationale }).getByRole('button', { name: '捨てる' }).click();
    await expect(page.locator('.suggestion-deleted')).toHaveCount(0);
    await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'saved', { timeout: 10000 });
    expect(decisionPosts).toBe(0);
    await expect(page.locator('.suggestion-list .suggestion-item')).toHaveCount(0);
    const saved = await (await page.request.get(`${origin}/api/drafts/${targetId}`)).json();
    expect(saved.suggestions).toHaveLength(1);
    expect(saved.suggestions[0].status).toBe('rejected');
    await page.reload();
    await expect(page.locator('.suggestion-deleted')).toHaveCount(0);
    await expect(page.locator('.review-panel')).toContainText('提案を見送りました');
  });
});

test('failed decision transport cannot prevent switching after rejection is saved', async ({ page }) => {
  const finding = findings[0];
  await withReviewFixture(page, original, [finding], async ({ origin }) => {
    await expect(page.locator('.suggestion-deleted')).toHaveCount(1);
    let decisionPosts = 0;
    await page.route('**/api/reviews/*/discard?*', async route => { decisionPosts++; await route.fulfill({ status: 400, body: '{}' }); });
    await page.locator('.review-finding').filter({ hasText: finding.rationale }).getByRole('button', { name: '捨てる' }).click();
    await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'saved', { timeout: 10000 });
    await page.getByRole('button', { name: /Review sample/ }).click();
    await page.getByRole('button', { name: /Other sample/ }).click();
    await expect(page.locator('.doc-title')).toContainText('Other sample', { timeout: 10000 });
    expect(decisionPosts).toBe(0);
    const saved = await (await page.request.get(`${origin}/api/drafts/review-sample`)).json();
    expect(saved.suggestions[0].status).toBe('rejected');
  }, [{ id: 'other', title: 'Other sample', medium: 'Synthetic', version: 'test', source: '05_final/other.md', markdown: 'Other draft.\n' }]);
});

test('starting a newer review replaces the prior session pending suggestions', async ({ page }) => {
  const finding = { ...findings[0], anchor: { quote: 'First sentence is unclear.', occurrence: 1 } };
  await withReviewFixture(page, original, [finding], async ({ origin, targetId }) => {
    await expect(page.locator('.suggestion-deleted')).toHaveCount(1);
    await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'saved', { timeout: 10000 });
    const draft = await (await page.request.get(`${origin}/api/drafts/${targetId}`)).json();
    const changed = draft.state.markdown.replace('First sentence is unclear.', 'Intro: First sentence is unclear.');
    const saved = await page.request.put(`${origin}/api/drafts/${targetId}`, { headers: { origin }, data: { baseRevision: draft.revision, state: { ...draft.state, markdown: changed } } });
    expect(saved.ok()).toBeTruthy();
    await page.reload();
    await expect(page.getByRole('button', { name: '最新版で再レビュー' })).toBeVisible();
    const oldSuggestion = await (await page.request.get(`${origin}/api/drafts/${targetId}`)).json();
    const oldId = oldSuggestion.suggestions[0].id;
    await page.getByRole('button', { name: '最新版で再レビュー' }).click();
    await expect(page.locator('.review-meta')).not.toContainText(oldId.slice(7, 15));
    await expect.poll(async () => {
      const current = await (await page.request.get(`${origin}/api/drafts/${targetId}`)).json();
      return current.suggestions.length;
    }, { timeout: 10000 }).toBe(1);
    await expect.poll(async () => {
      const current = await (await page.request.get(`${origin}/api/drafts/${targetId}`)).json();
      return current.suggestions[0]?.id;
    }, { timeout: 10000 }).not.toBe(oldId);
    await expect(page.locator('.review-finding')).toHaveCount(1, { timeout: 10000 });
    await expect(page.locator('.suggestion-deleted')).toHaveCount(1);
    await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'saved', { timeout: 10000 });
    const current = await (await page.request.get(`${origin}/api/drafts/${targetId}`)).json();
    expect(current.suggestions).toHaveLength(1);
    expect(current.suggestions[0].id).not.toBe(oldId);
    expect(current.suggestions[0].session_id).toBeTruthy();
  });
});

test('findings without proposals can be dismissed as notes', async ({ page }) => {
  const finding = findings[2];
  await withReviewFixture(page, original, [finding], async () => {
    const row = page.locator('.review-finding').filter({ hasText: finding.rationale });
    await expect(row).toContainText('メモ');
    await row.getByRole('button', { name: '捨てる' }).click();
    await expect(row).toContainText('メモを処理しました。');
  });
});

test('accepted review suggestions are not recreated when the replacement retains the original quote', async ({ page }) => {
  const markdown = '# Quote retention\n\nAn old phrase remains.\n';
  const finding = { ...findings[0], finding_id: 'quote-retained', anchor: { quote: 'An old phrase', occurrence: 1 }, proposal: 'An old phrase, rewritten.' };
  await withReviewFixture(page, markdown, [finding], async ({ origin, targetId }) => {
    await page.locator('.review-finding').filter({ hasText: finding.rationale }).getByRole('button', { name: '採る' }).click();
    await expect(page.locator('.review-finding')).toContainText('提案を採りました');
    await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'saved', { timeout: 10000 });
    await page.reload();
    await expect(page.locator('.suggestion-deleted')).toHaveCount(0);
    const saved = await (await page.request.get(`${origin}/api/drafts/${targetId}`)).json();
    expect(saved.state.markdown).toBe('# Quote retention\n\nAn old phrase, rewritten. remains.\n');
  });
});

test('rejecting a review suggestion does not recreate it after save or reload', async ({ page }) => {
  const finding = findings[0];
  await withReviewFixture(page, original, [finding], async ({ origin, targetId }) => {
    await expect(page.locator('.suggestion-deleted')).toHaveCount(1);
    await page.locator('.review-finding').filter({ hasText: finding.rationale }).getByRole('button', { name: '捨てる' }).click();
    await expect(page.locator('.suggestion-deleted')).toHaveCount(0);
    await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'saved', { timeout: 10000 });
    await page.reload();
    await expect(page.locator('.review-panel')).toContainText('提案を見送りました');
    await expect(page.locator('.suggestion-deleted')).toHaveCount(0);
    const saved = await (await page.request.get(`${origin}/api/drafts/${targetId}`)).json();
    expect(saved.state.markdown).toBe(original);
    expect(saved.suggestions).toHaveLength(1);
    expect(saved.suggestions[0].status).toBe('rejected');
  });
});

test('accept all valid review suggestions in one undo transaction', async ({ page }) => {
  const all = findings.slice(0, 2);
  await withReviewFixture(page, original, all, async ({ origin, targetId }) => {
    const editor = page.locator('.ProseMirror');
    await expect(page.locator('.suggestion-deleted')).toHaveCount(2);
    await page.getByRole('button', { name: '全部採る' }).click();
    await expect(editor).toContainText('First sentence is clear.');
    await expect(editor).toContainText('A second sentence has support.');
    await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'saved', { timeout: 10000 });
    let saved = await (await page.request.get(`${origin}/api/drafts/${targetId}`)).json();
    expect(saved.state.markdown).toBe('# Review sample\n\nFirst sentence is clear.\n\nA second sentence has support.\n\nA note belongs beside this sentence.\n');
    await editor.press('Control+z');
    await expect(editor).toContainText('First sentence is unclear.');
    await expect(editor).toContainText('A second sentence needs support.');
    await expect(page.locator('.suggestion-deleted')).toHaveCount(2);
    await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'saved', { timeout: 10000 });
    saved = await (await page.request.get(`${origin}/api/drafts/${targetId}`)).json();
    expect(saved.state.markdown).toBe(original);
    expect(saved.suggestions).toHaveLength(2);
    const sections = await (await page.request.get(`${origin}/api/reviews/sections?target=${targetId}`)).json();
    await expect.poll(async () => {
      const session = await (await page.request.get(`${origin}/api/reviews/session?target=${targetId}&sectionId=${sections.sections[0].section_id}`)).json();
      return session.decisions.length;
    }).toBe(0);
    await page.reload();
    await expect(page.locator('.suggestion-deleted')).toHaveCount(2);
    await expect(page.locator('.review-navigator')).toContainText('2件の有効な提案');
  });
});

test('a session lookup that resolves after a review starts does not drop the started review', async ({ page }) => {
  await withReviewFixture(page, original, [findings[0]], async () => {
    await page.waitForTimeout(2500);
    await expect(page.locator('.review-finding')).toHaveCount(1);
    await expect(page.getByRole('button', { name: 'この節をレビュー' })).toHaveCount(0);
  }, [], async () => {
    await page.route('**/api/reviews/session?*', async route => { await new Promise(resolve => setTimeout(resolve, 1500)); await route.fulfill({ status: 200, contentType: 'application/json', body: 'null' }); });
    const note = page.locator('.ProseMirror p').filter({ hasText: 'A note belongs beside this sentence.' });
    await note.evaluate(element => {
      const range = document.createRange();
      range.selectNodeContents(element);
      range.collapse(false);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      element.closest('.ProseMirror').focus();
    });
    await page.keyboard.insertText(' Changed.');
  });
});

test('accept all is disabled while a review is starting', async ({ page }) => {
  await withReviewFixture(page, original, [findings[0]], async () => {
    const note = page.locator('.ProseMirror p').filter({ hasText: 'A note belongs beside this sentence.' });
    await note.evaluate(element => {
      const range = document.createRange();
      range.selectNodeContents(element);
      range.collapse(false);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      element.closest('.ProseMirror').focus();
    });
    await page.keyboard.insertText(' Changed.');
    await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'saved', { timeout: 10000 });
    const restart = page.getByRole('button', { name: '最新版で再レビュー' });
    await expect(restart).toBeVisible({ timeout: 10000 });
    await expect(page.getByRole('button', { name: '全部採る' })).toBeEnabled();
    await page.route('**/api/reviews/start?*', async route => { await new Promise(resolve => setTimeout(resolve, 1500)); await route.continue(); });
    await restart.click();
    await expect(page.getByRole('button', { name: '全部採る' })).toBeDisabled();
  });
});

test('a finding answered with a judgment candidate shows as done instead of offering actions', async ({ page }) => {
  await withReviewFixture(page, original, findings, async ({ origin }) => {
    await page.route(/\/api\/reviews\/(session|[a-f0-9]{32})\?/, async route => {
      if (route.request().method() !== 'GET') return route.continue();
      const response = await route.fetch();
      const data = await response.json();
      if (data && Array.isArray(data.decisions)) data.decisions = [...data.decisions, { findingId: 'finding-two', action: 'proposed', proposalId: 'synthetic-proposal', created: true, at: '2026-11-29T00:00:00.000Z' }];
      await route.fulfill({ response, body: JSON.stringify(data) });
    });
    await page.reload();
    const item = page.locator('.review-finding').filter({ hasText: '表現を整えます。' });
    await expect(item.getByText('判断の候補を作成しました')).toBeVisible({ timeout: 10000 });
    await expect(item.getByRole('button', { name: '採る' })).toHaveCount(0);
  });
});
