import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeBlockEditPairs, generateDocId, getUserEditsSince, openStore, reconcileEditLogOnStartup, recordUserEdit, sha256Hex, type Store } from '../src/index.ts';
import { tmpdir } from './helpers.ts';

const KEY = 'e'.repeat(32);
const open = async () => openStore({ stateDir: await tmpdir(), workspaceKey: KEY });
const h = (s: string) => sha256Hex(s);

function edit(store: Store, doc_id: string, before: string, after: string, extra: Partial<Parameters<typeof recordUserEdit>[1]> = {}) {
  return recordUserEdit(store, { doc_id, run_ref: 'run-1', kind: 'save', before_hash: h(before), after_hash: h(after),
    pairs: computeBlockEditPairs(before, after), actor: 'author', durable_ref: 'nat-final.md', ...extra });
}

test('edit-log: block pairs are the changed paragraphs, adjacent changes joined', () => {
  assert.deepEqual(computeBlockEditPairs('A\n\nB\n\nC\n\nD', 'A\n\nB2\n\nC2\n\nD\n\nE'), [
    { id: 'E00', before: 'B\n\nC', after: 'B2\n\nC2' },
    { id: 'E01', before: '', after: 'E' },
  ]);
  assert.deepEqual(computeBlockEditPairs('同じ\r\n\r\n本文', '同じ\n\n本文'), []);
  assert.deepEqual(computeBlockEditPairs('A\n\nB', 'B'), [{ id: 'E00', before: 'A', after: '' }]);
});

test('edit-log: recordUserEdit appends and returns a ue: cursor', async () => {
  const store = await open();
  const doc = generateDocId();
  const first = edit(store, doc, 'a', 'b');
  const second = edit(store, doc, 'b', 'c');
  assert.match(first.event_id, /^ue_/);
  assert.equal(first.cursor, `ue:${first.seq}`);
  assert.ok(second.seq > first.seq);
  assert.throws(() => edit(store, doc, 'c', 'd', { actor: 'bragi' as never }));
  store.close();
});

test('edit-log: getUserEditsSince pages by cursor and filters by doc, hash, time, kind and actor', async () => {
  const store = await open();
  const doc = generateDocId();
  const other = generateDocId();
  const e1 = edit(store, doc, 'v1', 'v2', { occurred_at: '2026-12-01T00:00:00.000Z' });
  edit(store, other, 'x', 'y', { occurred_at: '2026-11-30T00:00:00.000Z' });
  const e3 = edit(store, doc, 'v2', 'v3', { kind: 'external_change', actor: 'external', occurred_at: '2026-12-02T00:00:00.000Z' });
  const e4 = edit(store, doc, 'v3', 'v4', { kind: 'finish', occurred_at: '2026-12-03T00:00:00.000Z' });

  const mine = getUserEditsSince(store, { doc_id: doc });
  assert.deepEqual(mine.events.map(e => e.event_id), [e1.event_id, e4.event_id], 'external edits are hidden by default');
  assert.equal(mine.next_cursor, null);
  assert.deepEqual(mine.events[0].pairs, [{ id: 'E00', before: 'v1', after: 'v2' }]);
  assert.equal(mine.events[0].cursor, e1.cursor);
  assert.equal(mine.events[0].proposal_id, null);

  assert.deepEqual(getUserEditsSince(store, { doc_id: doc, include_external: true }).events.map(e => e.event_id), [e1.event_id, e3.event_id, e4.event_id]);
  assert.deepEqual(getUserEditsSince(store, { cursor: e1.cursor, include_external: true }).events.map(e => e.seq), [e1.seq + 1, e3.seq, e4.seq]);
  assert.deepEqual(getUserEditsSince(store, { doc_id: doc, since_hash: h('v2'), include_external: true }).events.map(e => e.event_id), [e3.event_id, e4.event_id]);
  assert.deepEqual(getUserEditsSince(store, { since_time: '2026-12-02T00:00:00.000Z' }).events.map(e => e.event_id), [e4.event_id]);
  assert.deepEqual(getUserEditsSince(store, { doc_id: doc, kinds: ['finish'] }).events.map(e => e.event_id), [e4.event_id]);

  const page = getUserEditsSince(store, { include_external: true, limit: 2 });
  assert.equal(page.events.length, 2);
  assert.equal(page.next_cursor, page.events[1].cursor);
  const rest = getUserEditsSince(store, { include_external: true, cursor: page.next_cursor!, limit: 2 });
  assert.deepEqual(rest.events.map(e => e.event_id), [e3.event_id, e4.event_id]);
  assert.equal(rest.next_cursor, null);

  assert.throws(() => getUserEditsSince(store, { since_hash: h('v2') }), /doc_id/);
  assert.throws(() => getUserEditsSince(store, { cursor: 'seq:1' }), /cursor/);
  assert.throws(() => getUserEditsSince(store, { limit: 201 }), /limit/);
  assert.throws(() => getUserEditsSince(store, { limit: 0 }), /limit/);
  assert.throws(() => getUserEditsSince(store, { doc_id: doc, since_hash: h('never') }), /since_hash/);
  store.close();
});

test('edit-log: startup fills in an edit a crash dropped, once', async () => {
  const store = await open();
  const doc = generateDocId();
  const source = '冒頭\n\n本文';
  const saved = '冒頭\n\n直した本文';
  edit(store, doc, source, saved);
  const crashed = '冒頭\n\n直した本文\n\n追記';
  const args = { doc_id: doc, run_ref: 'run-1', durable_ref: 'nat-final.md', currentText: crashed, currentHash: h(crashed), previousText: saved };
  const filled = reconcileEditLogOnStartup(store, args);
  assert.ok(filled);
  const events = getUserEditsSince(store, { doc_id: doc }).events;
  assert.equal(events.length, 2);
  assert.equal(events[1].before_hash, h(saved));
  assert.equal(events[1].after_hash, h(crashed));
  assert.deepEqual(events[1].pairs, [{ id: 'E00', before: '', after: '追記' }]);
  assert.equal(reconcileEditLogOnStartup(store, args), null, 'idempotent');
  assert.equal(getUserEditsSince(store, { doc_id: doc }).events.length, 2);

  const fresh = generateDocId();
  assert.equal(reconcileEditLogOnStartup(store, { ...args, doc_id: fresh, currentText: source, currentHash: h(source), previousText: source }), null, 'nothing to fill');
  assert.ok(reconcileEditLogOnStartup(store, { ...args, doc_id: fresh, previousText: source }), 'a first edit with no record is filled from the source');
  store.close();
});
