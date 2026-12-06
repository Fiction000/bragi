import { test } from 'node:test';
import assert from 'node:assert/strict';
import { citedPositions, railStatus, statementFor } from '../src/judgment-rail.mjs';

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

test('citedPositions: an id that is the start of a longer id does not match it (tone vs tone-soft), in either direction', () => {
  const both = [{ number: 1, refs: ['D-2026-11-16-tone-soft'] }, { number: 2, refs: ['D-2026-11-16-tone'] }, { number: 3, refs: ['D-2026-11-16-tone：やわらかく'] }];
  assert.deepEqual(citedPositions(both, 'D-2026-11-16-tone'), [2, 3]);
  assert.deepEqual(citedPositions(both, 'D-2026-11-16-tone-soft'), [1]);
});

test('statementFor: the statement of the decision a source ref names; the longest id wins; unknown stays empty', () => {
  const items = [{ id: 'D-2026-11-16-tone', statement: '丁寧に' }, { id: 'D-2026-11-16-tone-soft', statement: 'やわらかく' }];
  assert.equal(statementFor('D-2026-11-16-tone-soft', items), 'やわらかく');
  assert.equal(statementFor('D-2026-11-16-tone：理由', items), '丁寧に');
  assert.equal(statementFor('D-2026-11-17-other', items), '');
  assert.equal(statementFor('D-2026-11-16-tone', []), '');
});
