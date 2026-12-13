import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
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
  opts: { finished?: boolean; edited?: boolean; finishedAt?: string } = {},
) {
  const sourceRel = target.source ?? `05_final/${target.id}.md`;
  const sourceAbs = path.join(runDir, sourceRel);
  await mkdir(path.dirname(sourceAbs), { recursive: true });
  await writeFile(sourceAbs, body);
  if (opts.finished || opts.edited) {
    const edDir = path.join(runDir, '05_final', 'editor', target.id);
    await mkdir(edDir, { recursive: true });
    if (opts.edited) await writeFile(path.join(edDir, 'nat-final.md'), body + '\nedited\n');
    if (opts.finished) await writeFile(path.join(edDir, 'finished.json'), JSON.stringify({ id: target.id, finishedAt: opts.finishedAt ?? '2026-12-12T06:43:43.000Z' }));
  }
}

async function writeRun(
  articleDir: string,
  runName: string,
  targets: Array<{ id: string; title: string; medium?: string; optional?: boolean; body?: string; finished?: boolean; edited?: boolean; finishedAt?: string }>,
  opts: { selection?: 'any' | 'all'; listedAt?: Date } = {},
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
  const listingPath = path.join(runDir, 'editor-targets.json');
  await writeFile(listingPath, JSON.stringify(listing, null, 2));
  if (opts.listedAt) await utimes(listingPath, opts.listedAt, opts.listedAt);
  for (const t of targets) {
    await writeTarget(runDir, { id: t.id, title: t.title, medium: t.medium, optional: t.optional }, t.body ?? `# ${t.title}\n`, { finished: t.finished, edited: t.edited, finishedAt: t.finishedAt });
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
    // Explicit selection="all": 1 of 2 finished -> awaiting-confirm
    await writeRun(path.join(root, 'explicit-all-partial'), 'editor-run', [
      { id: 'part-1', title: 'Part 1', finished: true },
      { id: 'part-2', title: 'Part 2', finished: false },
    ], { selection: 'all' });

    const result = await scanDrafts(root, { indexFile: null });
    scanResultSchema.parse(result);
    const by = Object.fromEntries(result.drafts.map((d) => [d.slug, d]));

    assert.deepEqual([by['req-done-opt-open'].stage, by['req-done-opt-open'].waitingOn], ['confirmed', 'none']);
    assert.deepEqual([by['req-open-opt-done'].stage, by['req-open-opt-done'].waitingOn], ['awaiting-confirm', 'author']);
    assert.deepEqual([by['all-opt-one-done'].stage, by['all-opt-one-done'].waitingOn], ['confirmed', 'none']);
    assert.deepEqual([by['all-opt-none-done'].stage, by['all-opt-none-done'].waitingOn], ['awaiting-confirm', 'author']);
    assert.deepEqual([by['explicit-all-partial'].stage, by['explicit-all-partial'].waitingOn], ['awaiting-confirm', 'author']);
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

test('item 204: non-repo multi-target runs without explicit selection/optional complete once any required target finishes; repo-backed and unconfirmed stay awaiting-confirm', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'bragi-item204-multi-'));
  try {
    const root = path.join(tmp, 'drafts');
    // Real-vault shape 1: main X thread confirmed + optional reply left open (no selection/optional flags)
    await writeRun(path.join(root, 'mcp-watch-x'), 'editor-run', [
      { id: 'x-thread-5', title: 'MCPウォッチ X 5投スレッド', medium: 'SNS（X）', finished: true },
      { id: 'x-reply-sources', title: '任意 6ポスト目（一次ソース一覧返信案）', medium: 'SNS（X）', finished: false },
    ]);
    // Real-vault shape 2: A/B/LinkedIn variants with 1/3 confirmed (no selection flag)
    await writeRun(path.join(root, 'seo-aeo-x'), 'editor-run', [
      { id: 'x-post-a', title: 'SEO/AEO 学び（X 単発・本命）', medium: 'SNS（X）', finished: true },
      { id: 'x-post-b', title: 'SEO/AEO 学び（X 単発・コンパクト版）', medium: 'SNS（X）', finished: false },
      { id: 'linkedin-l', title: 'SEO/AEO 学び（LinkedIn版）', medium: 'SNS（LinkedIn）', finished: false },
    ]);
    // Real-vault shape 3: Zenn main confirmed + companion X thread left open in v3
    await writeRun(path.join(root, 'zenn-plus-x'), 'editor-run-v3', [
      { id: 'zenn-main', title: 'Zenn本編：Stitch Loop 一次実戦レビュー', medium: 'Zenn', finished: true },
      { id: 'x-thread', title: 'X告知スレッド（6投）', medium: 'SNS（X）', finished: false },
    ]);
    // Must STAY in author queue: 0/2 finished even when nat-final.md has edits
    await writeRun(path.join(root, 'zenn-editing'), 'editor-run-v2', [
      { id: 'zenn-main', title: 'Bragi OSS ローンチ記事', medium: 'Zenn', finished: false, edited: true },
      { id: 'x-thread', title: 'Bragi OSS X告知スレッド', medium: 'SNS（X）', finished: false },
    ]);
    // Must STAY in author queue: repo-backed multi-page batch with 1/2 finished
    const repoBatch = path.join(root, 'repo-batch');
    await writeRun(repoBatch, 'editor-run-v1', [
      { id: 'page-1', title: 'LP Page 1', medium: 'LP', finished: true },
      { id: 'page-2', title: 'LP Page 2', medium: 'LP', finished: false },
    ]);
    await writeFile(path.join(repoBatch, 'article.yaml'), 'medium: LP\nrepo: example/site\nbranch: feat/batch\n');

    const result = await scanDrafts(root, { indexFile: null, github: async () => ({ 'example/site': [] }) });
    scanResultSchema.parse(result);
    const by = Object.fromEntries(result.drafts.map((d) => [d.slug, d]));

    assert.deepEqual([by['mcp-watch-x'].stage, by['mcp-watch-x'].waitingOn], ['confirmed', 'none']);
    assert.deepEqual([by['seo-aeo-x'].stage, by['seo-aeo-x'].waitingOn], ['confirmed', 'none']);
    assert.deepEqual([by['zenn-plus-x'].stage, by['zenn-plus-x'].waitingOn], ['confirmed', 'none']);
    assert.equal(by['zenn-plus-x'].edited, false);

    assert.deepEqual([by['zenn-editing'].stage, by['zenn-editing'].waitingOn, by['zenn-editing'].edited], ['awaiting-confirm', 'author', true]);
    assert.deepEqual([by['repo-batch'].stage, by['repo-batch'].waitingOn], ['awaiting-confirm', 'author']);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('item 204: versioned run confirmed AFTER an untouched newer run was listed supersedes the stale untouched run, while genuinely newer or edited runs still win', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'bragi-item204-ver-'));
  try {
    const root = path.join(tmp, 'drafts');
    // Repo-backed shape: v4 listed at 12:44:34Z (untouched), v3 confirmed AFTER at 12:47:02Z
    const siteDir = path.join(root, 'site-story');
    await writeRun(siteDir, 'editor-run-v3', [
      { id: 'all-pages', title: 'example.org v3', medium: 'Site', finished: true, edited: true, finishedAt: '2026-12-12T12:47:02.165Z' },
    ], { listedAt: new Date('2026-12-12T09:19:16.000Z') });
    await writeRun(siteDir, 'editor-run-v4', [
      { id: 'all-pages', title: 'example.org v4', medium: 'Site', finished: false },
    ], { listedAt: new Date('2026-12-12T12:44:34.000Z') });
    await writeFile(path.join(siteDir, 'article.yaml'), 'repo: example/site\n');

    // Non-repo shape: v3 listed before v2 was confirmed -> confirmed (waitingOn: none)
    const nonRepoDir = path.join(root, 'non-repo-copy');
    await writeRun(nonRepoDir, 'editor-run-v2', [
      { id: 'basics', title: 'Basics v2', medium: 'Site', finished: true, edited: true, finishedAt: '2026-12-06T07:11:56.000Z' },
    ], { listedAt: new Date('2026-12-05T04:05:58.000Z') });
    await writeRun(nonRepoDir, 'editor-run-v3', [
      { id: 'basics', title: 'Basics v3', medium: 'Site', finished: false },
    ], { listedAt: new Date('2026-12-05T06:16:16.000Z') });

    // Genuine new revision AFTER finish: v3 listed 2h after v2 finished -> stays awaiting-confirm
    const newerRevDir = path.join(root, 'genuine-new-rev');
    await writeRun(newerRevDir, 'editor-run-v2', [
      { id: 'post', title: 'Post v2', medium: 'note', finished: true, edited: true, finishedAt: '2026-11-29T06:52:24.000Z' },
    ], { listedAt: new Date('2026-11-29T05:35:44.000Z') });
    await writeRun(newerRevDir, 'editor-run-v3', [
      { id: 'post', title: 'Post v3', medium: 'note', finished: false },
    ], { listedAt: new Date('2026-11-29T08:57:34.000Z') });

    // Newer run that HAS edits stays active even if older run was confirmed later
    const editedNewerDir = path.join(root, 'edited-newer-rev');
    await writeRun(editedNewerDir, 'editor-run-v3', [
      { id: 'post', title: 'Post v3', medium: 'note', finished: true, edited: true, finishedAt: '2026-12-12T12:47:02.000Z' },
    ], { listedAt: new Date('2026-12-12T09:00:00.000Z') });
    await writeRun(editedNewerDir, 'editor-run-v4', [
      { id: 'post', title: 'Post v4', medium: 'note', finished: false, edited: true },
    ], { listedAt: new Date('2026-12-12T12:44:34.000Z') });

    const result = await scanDrafts(root, { indexFile: null, github: async () => ({ 'example/site': [] }) });
    scanResultSchema.parse(result);
    const by = Object.fromEntries(result.drafts.map((d) => [d.slug, d]));

    assert.deepEqual([by['site-story'].stage, by['site-story'].waitingOn], ['pr-unknown', 'agent']);
    assert.equal(by['site-story'].hasRepo, true);
    assert.deepEqual([by['non-repo-copy'].stage, by['non-repo-copy'].waitingOn], ['confirmed', 'none']);
    assert.equal(by['non-repo-copy'].hasRepo, undefined);
    assert.deepEqual([by['genuine-new-rev'].stage, by['genuine-new-rev'].waitingOn], ['awaiting-confirm', 'author']);
    assert.deepEqual([by['edited-newer-rev'].stage, by['edited-newer-rev'].waitingOn], ['awaiting-confirm', 'author']);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('item 204 review regression: repo-backed draft with no PR keeps v4 active when v3 is only 1/2 finished and exposes hasRepo/listedAt/finishedAt', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'bragi-item204-repo-parity-'));
  try {
    const root = path.join(tmp, 'drafts');
    const dir = path.join(root, 'repo-partial-v3');
    await writeRun(dir, 'editor-run-v3', [
      { id: 'page-1', title: 'Page 1 v3', medium: 'LP', finished: true, edited: true, finishedAt: '2026-12-12T12:47:02.000Z' },
      { id: 'page-2', title: 'Page 2 v3', medium: 'LP', finished: false },
    ], { listedAt: new Date('2026-12-12T09:19:16.000Z') });
    await writeRun(dir, 'editor-run-v4', [
      { id: 'page-1', title: 'Page 1 v4', medium: 'LP', finished: false },
      { id: 'page-2', title: 'Page 2 v4', medium: 'LP', finished: false },
    ], { listedAt: new Date('2026-12-12T12:44:34.000Z') });
    await writeFile(path.join(dir, 'article.yaml'), 'medium: LP\nrepo: example/site\n');

    const result = await scanDrafts(root, { indexFile: null, github: async () => ({ 'example/site': [] }) });
    scanResultSchema.parse(result);
    const d = result.drafts[0];
    assert.equal(d.hasRepo, true);
    assert.equal(d.prs.length, 0);
    assert.equal(d.stage, 'awaiting-confirm');
    assert.equal(d.waitingOn, 'author');
    assert.equal(d.title, 'Page 1 v4');
    assert.ok(d.editorRuns.every((r) => typeof r.listedAt === 'string'));
    assert.equal(d.editorRuns.find((r) => r.relPath.endsWith('v3'))?.targets[0].finishedAt, '2026-12-12T12:47:02.000Z');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
