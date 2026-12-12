import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { deriveStage, scanDrafts, scanResultSchema, type PrInfo, type StageFacts } from '../src/index.ts';

const pr = (number: number, state: PrInfo['state']): PrInfo => ({
  url: `https://github.com/example/site/pull/${number}`,
  number,
  state,
  repo: 'example/site',
});

const facts = (over: Partial<StageFacts> = {}): StageFacts => ({
  reports: [],
  editorRuns: [],
  prs: [],
  override: null,
  ...over,
});

async function writeTarget(
  runDir: string,
  target: { id: string; title: string; medium?: string; source?: string; optional?: boolean },
  body: string,
  opts: { finished?: boolean; edited?: boolean } = {},
) {
  const sourceRel = target.source ?? `05_final/${target.id}.md`;
  const sourceAbs = path.join(runDir, sourceRel);
  await mkdir(path.dirname(sourceAbs), { recursive: true });
  await writeFile(sourceAbs, body);
  if (opts.finished || opts.edited) {
    const edDir = path.join(runDir, '05_final', 'editor', target.id);
    await mkdir(edDir, { recursive: true });
    if (opts.edited) await writeFile(path.join(edDir, 'nat-final.md'), body + '\nedited\n');
    if (opts.finished) await writeFile(path.join(edDir, 'finished.json'), JSON.stringify({ id: target.id, finishedAt: '2026-12-12T06:43:43.000Z' }));
  }
}

async function writeRun(
  articleDir: string,
  runName: string,
  targets: Array<{ id: string; title: string; medium?: string; optional?: boolean; body?: string; finished?: boolean; edited?: boolean }>,
  opts: { selection?: 'any' | 'all' } = {},
) {
  const runDir = path.join(articleDir, runName);
  await mkdir(runDir, { recursive: true });
  const listing: Record<string, unknown> = {
    ...(opts.selection ? { selection: opts.selection } : {}),
    targets: targets.map((t) => ({
      id: t.id,
      title: t.title,
      medium: t.medium ?? 'SNS',
      version: 'v1',
      source: `05_final/${t.id}.md`,
      ...(t.optional !== undefined ? { optional: t.optional } : {}),
    })),
  };
  await writeFile(path.join(runDir, 'editor-targets.json'), JSON.stringify(listing, null, 2));
  for (const t of targets) {
    await writeTarget(runDir, { id: t.id, title: t.title, medium: t.medium, optional: t.optional }, t.body ?? `# ${t.title}\n`, { finished: t.finished, edited: t.edited });
  }
}

test('multi-target selection="any": finished when any target has finished.json', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'bragi-sel-any-'));
  try {
    const root = path.join(tmp, 'drafts');
    // 1 of 3 finished -> confirmed (no repo/PR)
    await writeRun(
      path.join(root, 'ab-done'),
      'editor-run',
      [
        { id: 'x-post-a', title: 'Main X post', finished: true },
        { id: 'x-post-b', title: 'Compact X post', finished: false },
        { id: 'linkedin-l', title: 'LinkedIn post', finished: false },
      ],
      { selection: 'any' },
    );
    // 0 of 2 finished -> awaiting-confirm
    await writeRun(
      path.join(root, 'ab-open'),
      'editor-run',
      [
        { id: 'x-thread-a', title: 'Thread A', finished: false },
        { id: 'x-single-b', title: 'Single B', finished: false },
      ],
      { selection: 'any' },
    );
    const result = await scanDrafts(root, { indexFile: null });
    scanResultSchema.parse(result);
    const by = Object.fromEntries(result.drafts.map((d) => [d.slug, d]));

    assert.equal(by['ab-done'].stage, 'confirmed');
    assert.equal(by['ab-done'].stageLabel, '確定済み');
    assert.equal(by['ab-done'].waitingOn, 'none');
    assert.equal(by['ab-done'].editorRuns[0].selection, 'any');

    assert.equal(by['ab-open'].stage, 'awaiting-confirm');
    assert.equal(by['ab-open'].waitingOn, 'author');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('multi-target optional=true: optional targets do not block completion; required targets still do; all-optional finishes when any is finished', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'bragi-opt-'));
  try {
    const root = path.join(tmp, 'drafts');
    // Required finished + optional unfinished -> confirmed
    await writeRun(path.join(root, 'req-done-opt-open'), 'editor-run', [
      { id: 'x-thread-5', title: 'Main thread', finished: true },
      { id: 'x-reply-sources', title: 'Optional sources reply', optional: true, finished: false },
    ]);
    // Required unfinished + optional finished -> awaiting-confirm
    await writeRun(path.join(root, 'req-open-opt-done'), 'editor-run', [
      { id: 'x-thread-5', title: 'Main thread', finished: false },
      { id: 'x-reply-sources', title: 'Optional sources reply', optional: true, finished: true },
    ]);
    // All optional, one finished -> confirmed
    await writeRun(path.join(root, 'all-opt-one-done'), 'editor-run', [
      { id: 'opt-a', title: 'Option A', optional: true, finished: true },
      { id: 'opt-b', title: 'Option B', optional: true, finished: false },
    ]);
    // All optional, none finished -> awaiting-confirm
    await writeRun(path.join(root, 'all-opt-none-done'), 'editor-run', [
      { id: 'opt-a', title: 'Option A', optional: true, finished: false },
      { id: 'opt-b', title: 'Option B', optional: true, finished: false },
    ]);
    // Default (no selection, no optional): 1 of 2 finished -> awaiting-confirm (existing contract preserved)
    await writeRun(path.join(root, 'default-partial'), 'editor-run', [
      { id: 'part-1', title: 'Part 1', finished: true },
      { id: 'part-2', title: 'Part 2', finished: false },
    ]);

    const result = await scanDrafts(root, { indexFile: null });
    scanResultSchema.parse(result);
    const by = Object.fromEntries(result.drafts.map((d) => [d.slug, d]));

    assert.deepEqual([by['req-done-opt-open'].stage, by['req-done-opt-open'].waitingOn], ['confirmed', 'none']);
    assert.deepEqual([by['req-open-opt-done'].stage, by['req-open-opt-done'].waitingOn], ['awaiting-confirm', 'author']);
    assert.deepEqual([by['all-opt-one-done'].stage, by['all-opt-one-done'].waitingOn], ['confirmed', 'none']);
    assert.deepEqual([by['all-opt-none-done'].stage, by['all-opt-none-done'].waitingOn], ['awaiting-confirm', 'author']);
    assert.deepEqual([by['default-partial'].stage, by['default-partial'].waitingOn], ['awaiting-confirm', 'author']);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('non-PR completed drafts become confirmed (waitingOn: none); repo-backed or PR-linked completed drafts stay pr-unknown / gate-ci', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'bragi-nonpr-'));
  try {
    const root = path.join(tmp, 'drafts');
    // Non-PR SNS draft (medium only in article.yaml, no repo, no PRs)
    const snsDir = path.join(root, 'sns-done');
    await writeRun(snsDir, 'editor-run', [{ id: 'x-post', title: 'X post', finished: true }]);
    await writeFile(path.join(snsDir, 'article.yaml'), 'medium: SNS\n');

    // Repo-backed draft with no PR found -> pr-unknown
    const repoDir = path.join(root, 'repo-done-no-pr');
    await writeRun(repoDir, 'editor-run-v1', [{ id: 'intro', title: 'Repo intro', finished: true }]);
    await writeFile(path.join(repoDir, 'article.yaml'), 'repo: example/site\nbranch: none-yet\nmedium: Site\n');

    const result = await scanDrafts(root, { indexFile: null, github: async () => ({ 'example/site': [] }) });
    const by = Object.fromEntries(result.drafts.map((d) => [d.slug, d]));

    assert.deepEqual([by['sns-done'].stage, by['sns-done'].stageLabel, by['sns-done'].waitingOn], ['confirmed', '確定済み', 'none']);
    assert.deepEqual([by['repo-done-no-pr'].stage, by['repo-done-no-pr'].stageLabel, by['repo-done-no-pr'].waitingOn], ['pr-unknown', 'PR不明', 'agent']);

    // Closed-only PR still keeps pr-unknown
    const closedOnly = deriveStage(facts({
      editorRuns: [{ relPath: 'x/editor-run', targets: [{ id: 'a', title: 'A', medium: null, finished: true, placeholders: [] }] }],
      prs: [pr(9, 'closed')],
    }));
    assert.deepEqual([closedOnly.stage, closedOnly.waitingOn], ['pr-unknown', 'agent']);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('versioned editor-run-vN: compares numerically (v10 > v2 > v1) and uses only latest run for stage, title, medium, placeholders, edited', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'bragi-ver-'));
  try {
    const root = path.join(tmp, 'drafts');
    const article = path.join(root, 'multi-ver');
    await writeRun(article, 'editor-run-v1', [
      { id: 'doc', title: 'Old v1 title', medium: 'OldMedium', body: '〔著者の体験：古い未記入〕\n', finished: false, edited: true },
    ]);
    await writeRun(article, 'editor-run-v2', [
      { id: 'doc', title: 'Old v2 title', medium: 'MidMedium', body: 'v2 body\n', finished: false },
    ]);
    await writeRun(article, 'editor-run-v10', [
      { id: 'doc', title: 'Latest v10 title', medium: 'Zenn', body: 'Clean v10 body\n', finished: true },
    ]);

    // Non-versioned distinct runs are both kept active
    const distinct = path.join(root, 'distinct-runs');
    await writeRun(distinct, 'run-a', [{ id: 'a', title: 'Run A', finished: true }]);
    await writeRun(distinct, 'run-b', [{ id: 'b', title: 'Run B', finished: false }]);

    const result = await scanDrafts(root, { indexFile: null });
    const by = Object.fromEntries(result.drafts.map((d) => [d.slug, d]));

    assert.equal(by['multi-ver'].stage, 'confirmed');
    assert.equal(by['multi-ver'].waitingOn, 'none');
    assert.equal(by['multi-ver'].title, 'Latest v10 title');
    assert.equal(by['multi-ver'].medium, 'Zenn');
    assert.deepEqual(by['multi-ver'].placeholders, []);
    assert.equal(by['multi-ver'].openDecisions, 0);
    assert.equal(by['multi-ver'].edited, false);

    assert.equal(by['distinct-runs'].stage, 'awaiting-confirm');
    assert.equal(by['distinct-runs'].waitingOn, 'author');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('empty targets list is never considered finished', () => {
  const res = deriveStage(facts({
    editorRuns: [{ relPath: 'x/editor-run', targets: [] }],
  }));
  assert.equal(res.stage, 'writing');
  assert.equal(res.waitingOn, 'agent');
});
