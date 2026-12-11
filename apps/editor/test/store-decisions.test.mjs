import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pendingStoreDecisions, readConflictResponse, settleStoreDecisions } from '../src/store-decisions.mjs';

const decision = status => ({ quote: 'old', replacement: 'new', status });

test('undo, autosave, redo: the decision is held while its proposal is back, and sent once it is gone again', () => {
  const decisions = new Map([['p1', decision('accepted')]]);
  // Undo brought p1 back: the autosave sends nothing, and the decision is still there.
  assert.deepEqual(pendingStoreDecisions(decisions, ['p1']), []);
  assert.equal(decisions.has('p1'), true);
  // Redo took it away again: the next save sends it.
  assert.deepEqual(pendingStoreDecisions(decisions, []), [{ id: 'p1', quote: 'old', replacement: 'new', source: 'store_proposal', status: 'accepted' }]);
});

test('a decision the server could not resolve for now (503) stays to be sent again; resolved, 404 and 409 are forgotten', () => {
  const decisions = new Map([['ok', decision('accepted')], ['busy', decision('accepted')], ['gone', decision('rejected')], ['taken', decision('rejected')], ['silent', decision('accepted')]]);
  const sent = pendingStoreDecisions(decisions, []);
  const { failed } = settleStoreDecisions(decisions, sent, [
    { id: 'ok', resolved: true },
    { id: 'busy', resolved: false, status: 503 },
    { id: 'gone', resolved: false, status: 404 },
    { id: 'taken', resolved: false, status: 409 },
  ]);
  assert.deepEqual(failed, ['busy']);
  assert.deepEqual([...decisions.keys()], ['busy']);
  assert.deepEqual(pendingStoreDecisions(decisions, []).map(item => item.id), ['busy'], 'it goes out with the next save');
  // Changed meanwhile (the writer undid and decided the other way): the newer decision is kept.
  decisions.set('busy', decision('rejected'));
  settleStoreDecisions(decisions, sent, [{ id: 'busy', resolved: true }]);
  assert.equal(decisions.get('busy').status, 'rejected');
});

test('readConflictResponse: an unanswered question keeps what is on screen', () => {
  const conflict = { conflicted: true, diff: { blocks: [] } };
  assert.deepEqual(readConflictResponse(200, conflict), { ok: true, conflict });
  assert.deepEqual(readConflictResponse(200, { conflicted: false }), { ok: true, conflict: null });
  assert.deepEqual(readConflictResponse(404, null), { ok: true, conflict: null });
  assert.equal(readConflictResponse(500, { error: 'x' }).ok, false);
  assert.equal(readConflictResponse(0, null).ok, false, 'offline');
  assert.equal(readConflictResponse(200, null).ok, false, 'an unreadable body');
});
