import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickNextDraft } from '../src/finish-summary.mjs';

test('pickNextDraft uses latest versioned run numerically (v10 > v2 > v1) and skips drafts whose latest run is finished', () => {
  const v10Unfinished = {
    title: '記事A',
    waitingOn: 'author',
    stage: 'awaiting-confirm',
    editorRuns: [
      { key: 'k-v1', relPath: 'a/editor-run-v1', targets: [{ finished: false }] },
      { key: 'k-v2', relPath: 'a/editor-run-v2', targets: [{ finished: false }] },
      { key: 'k-v10', relPath: 'a/editor-run-v10', targets: [{ finished: false }] },
    ],
  };
  const v2Finished = {
    title: '記事B',
    waitingOn: 'author',
    stage: 'awaiting-confirm',
    editorRuns: [
      { key: 'b-v1', relPath: 'b/editor-run-v1', targets: [{ finished: false }] },
      { key: 'b-v2', relPath: 'b/editor-run-v2', targets: [{ finished: true }] },
    ],
  };
  assert.deepEqual(pickNextDraft([v10Unfinished], '/r/other/'), { title: '記事A', href: '/r/k-v10/' });
  assert.equal(pickNextDraft([v2Finished], '/r/other/'), null, 'abandoned v1 does not make v2-finished draft look unfinished');
});

test('run-selection helpers: openRunOf, targetProgressOf, pickInitialTarget, slugFromApiBase', async () => {
  const mod = await import('../src/run-selection.mjs');
  // openRunOf picks latest numeric versioned run
  const multiVer = {
    editorRuns: [
      { key: 'k1', relPath: 'slug/editor-run-v1', targets: [{ id: 'a', finished: false }] },
      { key: 'k2', relPath: 'slug/editor-run-v2', targets: [{ id: 'a', finished: false }] },
      { key: 'k10', relPath: 'slug/editor-run-v10', targets: [{ id: 'a', finished: true }, { id: 'b', finished: false }] },
    ],
  };
  assert.equal(mod.openRunOf(multiVer)?.key, 'k10');
  assert.deepEqual(mod.targetProgressOf(multiVer), { done: 1, total: 2 });

  // Single-target run returns null progress
  assert.equal(mod.targetProgressOf({ editorRuns: [{ key: 's', relPath: 'slug/editor-run', targets: [{ id: 'a', finished: false }] }] }), null);

  // Distinct non-versioned runs preserve unfinished run selection
  const distinct = {
    editorRuns: [
      { key: 'ra', relPath: 'slug/run-a', targets: [{ id: 'a', finished: true }] },
      { key: 'rb', relPath: 'slug/run-b', targets: [{ id: 'b', finished: false }] },
    ],
  };
  assert.equal(mod.openRunOf(distinct)?.key, 'rb');
  assert.deepEqual(mod.targetProgressOf(distinct), { done: 1, total: 2 });

  // pickInitialTarget prefers first unfinished target, falls back to items[0]
  assert.equal(mod.pickInitialTarget([{ id: 'x-post-a', finished: true }, { id: 'x-post-b', finished: false }])?.id, 'x-post-b');
  assert.equal(mod.pickInitialTarget([{ id: 'x-post-a', finished: true }, { id: 'x-post-b', finished: true }])?.id, 'x-post-a');
  assert.equal(mod.pickInitialTarget([]), null);

  // slugFromApiBase decodes base64url run keys
  const key = Buffer.from('seo-aeo-google-ai-guide-x-20261211/editor-run', 'utf8').toString('base64url');
  assert.equal(mod.slugFromApiBase(`/r/${key}`), 'seo-aeo-google-ai-guide-x-20261211');
  const rootKey = Buffer.from('single-slug', 'utf8').toString('base64url');
  assert.equal(mod.slugFromApiBase(`/r/${rootKey}`), 'single-slug');
  assert.equal(mod.slugFromApiBase(''), null);

  // item 204: activeEditorRuns selects older run confirmed AFTER an untouched newer run was listed
  const olderConfirmedAfterUntouched = [
    { key: 'k3', relPath: 'site/editor-run-v3', listedAt: '2026-12-12T09:19:16.000Z', targets: [{ id: 'p', finished: true, finishedAt: '2026-12-12T12:47:02.000Z', editedAt: '2026-12-12T12:47:02.000Z' }] },
    { key: 'k4', relPath: 'site/editor-run-v4', listedAt: '2026-12-12T12:44:34.000Z', targets: [{ id: 'p', finished: false }] },
  ];
  assert.equal(mod.activeEditorRuns(olderConfirmedAfterUntouched)[0]?.key, 'k3');

  // Genuine newer run created after finish still wins
  const newerCreatedAfterFinish = [
    { key: 'k2', relPath: 'note/editor-run-v2', listedAt: '2026-11-29T05:35:44.000Z', targets: [{ id: 'p', finished: true, finishedAt: '2026-11-29T06:52:24.000Z' }] },
    { key: 'k3', relPath: 'note/editor-run-v3', listedAt: '2026-11-29T08:57:34.000Z', targets: [{ id: 'p', finished: false }] },
  ];
  assert.equal(mod.activeEditorRuns(newerCreatedAfterFinish)[0]?.key, 'k3');

  // isRunFinished honors defaultSelection="any" for non-repo runs when selection is omitted
  assert.equal(mod.isRunFinished({ targets: [{ id: 'a', finished: true }, { id: 'b', finished: false }] }, 'any'), true);
  assert.equal(mod.isRunFinished({ selection: 'all', targets: [{ id: 'a', finished: true }, { id: 'b', finished: false }] }, 'any'), false);
  assert.equal(mod.isRunFinished({ targets: [{ id: 'a', finished: false }, { id: 'b', optional: true, finished: true }] }, 'any'), false);
});

test('item 204 review regression: client run selection matches core for repo-backed drafts with no PR yet', async () => {
  const mod = await import('../src/run-selection.mjs');

  // Repo-backed draft with no PR: v3 is 1/2 finished with finishedAt > v4.listedAt, v4 is untouched 0/2.
  // Core treats v3 as unfinished (defaultSelection="all"), so v4 MUST win in openRunOf, targetProgressOf, and pickNextDraft.
  const repoVersioned = {
    title: 'Page 1 v4',
    waitingOn: 'author',
    stage: 'awaiting-confirm',
    hasRepo: true,
    prs: [],
    editorRuns: [
      {
        key: 'k-v3',
        relPath: 'repo-partial/editor-run-v3',
        listedAt: '2026-12-12T09:19:16.000Z',
        targets: [
          { id: 'page-1', finished: true, finishedAt: '2026-12-12T12:47:02.000Z', editedAt: '2026-12-12T12:47:02.000Z' },
          { id: 'page-2', finished: false },
        ],
      },
      {
        key: 'k-v4',
        relPath: 'repo-partial/editor-run-v4',
        listedAt: '2026-12-12T12:44:34.000Z',
        targets: [
          { id: 'page-1', finished: false },
          { id: 'page-2', finished: false },
        ],
      },
    ],
  };
  assert.equal(mod.openRunOf(repoVersioned)?.key, 'k-v4');
  assert.deepEqual(mod.targetProgressOf(repoVersioned), { done: 0, total: 2 });
  assert.deepEqual(pickNextDraft([repoVersioned], '/r/other/'), { title: 'Page 1 v4', href: '/r/k-v4/' });

  // Multiple non-versioned runs on a repo-backed draft with no PR: partly finished run-a is NOT skipped as finished.
  const repoMultiDistinct = {
    title: 'Repo Multi',
    waitingOn: 'author',
    stage: 'awaiting-confirm',
    hasRepo: true,
    prs: [],
    editorRuns: [
      {
        key: 'k-a',
        relPath: 'repo-multi/run-a',
        targets: [
          { id: 't1', finished: true },
          { id: 't2', finished: false },
        ],
      },
      {
        key: 'k-b',
        relPath: 'repo-multi/run-b',
        targets: [{ id: 't3', finished: false }],
      },
    ],
  };
  assert.equal(mod.openRunOf(repoMultiDistinct)?.key, 'k-a');
  assert.deepEqual(pickNextDraft([repoMultiDistinct], '/r/other/'), { title: 'Repo Multi', href: '/r/k-a/' });

  // Contrast: non-repo draft without hasRepo/prs still treats 1/2 v3 finished after untouched v4 as active v3
  const nonRepoVersioned = { ...repoVersioned, hasRepo: undefined };
  assert.equal(mod.openRunOf(nonRepoVersioned)?.key, 'k-v3');
  assert.deepEqual(mod.targetProgressOf(nonRepoVersioned), { done: 1, total: 2 });
});
