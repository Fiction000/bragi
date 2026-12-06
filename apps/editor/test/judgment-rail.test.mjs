import { test } from 'node:test';
import assert from 'node:assert/strict';
import { citedPositions, railStatus } from '../src/judgment-rail.mjs';

const proposals = [
  { number: 1, refs: ['D-2026-11-16-pages-q01'] },
  { number: 2, refs: ['https://example.com/x', 'D-2026-11-16-pages-q01：言い切る'] },
  { number: 3, refs: [] },
];

test('citedPositions: the proposals (by their number) whose refs name the decision, id alone or with words after it', () => {
  assert.deepEqual(citedPositions(proposals, 'D-2026-11-16-pages-q01'), [1, 2]);
  assert.deepEqual(citedPositions(proposals, 'D-2026-11-17-other'), []);
  assert.deepEqual(citedPositions(proposals, ''), []);
  assert.deepEqual(citedPositions([], 'D-2026-11-16-pages-q01'), []);
});

test('railStatus: waiting beats everything, then cited, else idle', () => {
  assert.deepEqual(railStatus('D-2026-11-16-pages-q01', { waiting: true, proposals }), { kind: 'passed', numbers: [] });
  assert.deepEqual(railStatus('D-2026-11-16-pages-q01', { waiting: false, proposals }), { kind: 'applied', numbers: [1, 2] });
  assert.deepEqual(railStatus('D-2026-11-17-other', { waiting: false, proposals }), { kind: 'idle', numbers: [] });
});
