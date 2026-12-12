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
});
