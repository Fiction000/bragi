import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  BragiToolError, COPY_ENTRY_FLAG_READONLY, COPY_ENTRY_FLAG_STALE, COPY_ENTRY_FLAG_UNTRANSLATED,
  deleteCopyChange, generateUlid, getActiveCopySnapshot, getCopyCatalogIndex, getCopyEditEventsSince,
  getCopyShot, getOrCreateDraftChangeSet, listCopyCatalogsIndex, listCopyChanges, listCopyChangeSets,
  listCopyEntryMeta, listCopySnapshots, openStore, queryCopyEntriesIndex, recordCopyEditEvent,
  replaceCopyEntriesIndex, sha256Hex, submitCopySnapshot, transitionCopyChangeSet,
  upsertCopyCatalogIndex, upsertCopyChange, upsertCopyEntryMeta, upsertCopyShot,
  type CopyChangeSetStatus, type Store,
} from '../src/index.ts';
import { tmpdir } from './helpers.ts';

const NOW = '2026-12-12T00:00:00.000Z';
const CAT_1 = 'cat_0123456789abcdef';
const CAT_2 = 'cat_fedcba9876543210';
const ENTRY_1 = 'ce_0123456789abcdef01234567';
const ENTRY_2 = 'ce_1123456789abcdef01234567';
const ENTRY_3 = 'ce_2123456789abcdef01234567';
const ENTRY_4 = 'ce_3123456789abcdef01234567';
const SHOT_1 = 'shot_0123456789abcdef';
const HASH_A = sha256Hex('alpha');
const HASH_B = sha256Hex('beta');

async function freshStore(t: { after: (fn: () => void) => void }): Promise<Store> {
  const store = openStore({ stateDir: path.join(await tmpdir('wle-copy-store-'), 'state'), workspaceKey: 'e'.repeat(32) });
  t.after(() => store.close());
  return store;
}

const ALL_STATUSES: readonly CopyChangeSetStatus[] = ['draft', 'submitted', 'written_back', 'failed', 'discarded'];

const ALLOWED_TRANSITIONS = new Set<string>([
  'draft->draft', 'draft->submitted', 'draft->discarded',
  'submitted->submitted', 'submitted->written_back', 'submitted->failed',
  'written_back->written_back',
  'failed->failed', 'failed->submitted', 'failed->discarded',
  'discarded->discarded',
]);

/** Creates a change set and advances it along legal steps to the desired starting status. */
function seedChangeSetAt(store: Store, catalogId: string, targetStatus: CopyChangeSetStatus): string {
  const { change_set } = getOrCreateDraftChangeSet(store, {
    catalog_id: catalogId,
    adapter: 'xcstrings',
    base_kind: 'file',
    base_ref: HASH_A,
    base_git_sha: 'abc1234',
    created_at: NOW,
  });
  const id = change_set.change_set_id;
  if (targetStatus === 'draft') return id;
  if (targetStatus === 'discarded') {
    transitionCopyChangeSet(store, { change_set_id: id, to: 'discarded', at: NOW });
    return id;
  }
  transitionCopyChangeSet(store, { change_set_id: id, to: 'submitted', mode: 'pr', branch: 'bragi/copy-1', at: NOW });
  if (targetStatus === 'submitted') return id;
  transitionCopyChangeSet(store, { change_set_id: id, to: targetStatus, pr_number: 42, pr_url: 'https://github.com/o/r/pull/42', at: NOW });
  return id;
}

test('copy_change_sets_transition: enforces the complete 5x5 transition matrix (11 allowed, 14 aborted)', async t => {
  const store = await freshStore(t);
  let seq = 0;

  for (const from of ALL_STATUSES) {
    for (const to of ALL_STATUSES) {
      const cat = `cat_${String(seq++).padStart(16, '0')}`;
      const id = seedChangeSetAt(store, cat, from);
      const allowed = ALLOWED_TRANSITIONS.has(`${from}->${to}`);
      if (allowed) {
        const updated = transitionCopyChangeSet(store, {
          change_set_id: id,
          to,
          mode: to === 'submitted' ? 'webhook' : undefined,
          result_json: to === 'failed' ? '{"error":"conflict"}' : undefined,
          at: '2026-12-12T01:00:00.000Z',
        });
        assert.equal(updated.status, to, `${from} -> ${to} should succeed`);
      } else {
        assert.throws(
          () => transitionCopyChangeSet(store, { change_set_id: id, to, at: '2026-12-12T01:00:00.000Z' }),
          /COPY_CHANGE_SET_TRANSITION/,
          `${from} -> ${to} must be rejected by trigger`,
        );
        // Direct SQL UPDATE is also rejected by the SQLite trigger
        assert.throws(
          () => store.db.prepare('UPDATE state.copy_change_sets SET status = ? WHERE change_set_id = ?').run(to, id),
          /COPY_CHANGE_SET_TRANSITION/,
          `raw SQL ${from} -> ${to} must be rejected by trigger`,
        );
        const still = (store.db.prepare('SELECT status FROM state.copy_change_sets WHERE change_set_id = ?').get(id) as { status: string }).status;
        assert.equal(still, from, `status unchanged after rejected ${from} -> ${to}`);
      }
    }
  }

  // Unknown change_set_id throws NOT_FOUND
  assert.throws(
    () => transitionCopyChangeSet(store, { change_set_id: generateUlid('cx_'), to: 'submitted' }),
    (e: unknown) => e instanceof BragiToolError && e.code === 'NOT_FOUND',
  );
});

test('copy_one_draft: at most one draft per catalog_id; new draft allowed after submit/discard; changes CRUD works', async t => {
  const store = await freshStore(t);

  const first = getOrCreateDraftChangeSet(store, {
    catalog_id: CAT_1,
    adapter: 'xcstrings',
    base_kind: 'file',
    base_ref: HASH_A,
    note: '初回',
    created_at: NOW,
  });
  assert.equal(first.created, true);
  assert.match(first.change_set.change_set_id, /^cx_[0-9A-HJKMNP-TV-Z]{26}$/);

  // Second call returns existing draft
  const same = getOrCreateDraftChangeSet(store, {
    catalog_id: CAT_1,
    adapter: 'xcstrings',
    base_kind: 'file',
    base_ref: HASH_B,
  });
  assert.equal(same.created, false);
  assert.equal(same.change_set.change_set_id, first.change_set.change_set_id);

  // Direct SQL insert of a second draft for CAT_1 hits copy_one_draft UNIQUE index
  assert.throws(
    () => store.db.prepare(`INSERT INTO state.copy_change_sets (change_set_id, catalog_id, adapter, base_kind, base_ref, status, created_at)
      VALUES (?, ?, 'xcstrings', 'file', ?, 'draft', ?)`).run(generateUlid('cx_'), CAT_1, HASH_A, NOW),
    /UNIQUE/,
  );

  // Different catalog can have its own draft concurrently
  const otherCat = getOrCreateDraftChangeSet(store, {
    catalog_id: CAT_2,
    adapter: 'snapshot',
    base_kind: 'snapshot',
    base_ref: generateUlid('cs_'),
  });
  assert.equal(otherCat.created, true);

  // Upsert, update, list, delete changes
  const c1 = upsertCopyChange(store, {
    change_set_id: first.change_set.change_set_id,
    entry_id: ENTRY_1,
    locale: 'ja',
    before_value: 'テーマ',
    after_value: '背景の色',
    base_entry_hash: HASH_A,
    source_ref_json: '{"kind":"xcstrings","key":"Theme"}',
    check_json: '{"blocking":[],"warnings":[]}',
    updated_at: NOW,
  });
  assert.equal(c1.form, '');
  assert.equal(c1.after_value, '背景の色');

  // Plural form on same entry & locale is distinct row
  upsertCopyChange(store, {
    change_set_id: first.change_set.change_set_id,
    entry_id: ENTRY_1,
    locale: 'en',
    form: 'plural:one',
    before_value: null,
    after_value: '1 book',
    base_entry_hash: HASH_A,
    source_ref_json: '{"kind":"xcstrings","key":"%lld books"}',
    check_json: '{"blocking":[],"warnings":[]}',
    updated_at: NOW,
  });
  // Update existing change
  upsertCopyChange(store, {
    change_set_id: first.change_set.change_set_id,
    entry_id: ENTRY_1,
    locale: 'ja',
    before_value: 'テーマ',
    after_value: '配色テーマ',
    base_entry_hash: HASH_A,
    source_ref_json: '{"kind":"xcstrings","key":"Theme"}',
    check_json: '{"blocking":[],"warnings":[]}',
    updated_at: '2026-12-12T00:05:00.000Z',
  });
  assert.equal(listCopyChanges(store, first.change_set.change_set_id).length, 2);
  assert.equal(listCopyChanges(store, first.change_set.change_set_id).find(c => c.locale === 'ja')!.after_value, '配色テーマ');

  assert.equal(deleteCopyChange(store, { change_set_id: first.change_set.change_set_id, entry_id: ENTRY_1, locale: 'en', form: 'plural:one' }), true);
  assert.equal(deleteCopyChange(store, { change_set_id: first.change_set.change_set_id, entry_id: ENTRY_1, locale: 'en', form: 'plural:one' }), false);
  assert.equal(listCopyChanges(store, first.change_set.change_set_id).length, 1);

  // Submit first draft; now modifying its changes is refused and a new draft for CAT_1 can be created
  transitionCopyChangeSet(store, { change_set_id: first.change_set.change_set_id, to: 'submitted', mode: 'pr', branch: 'bragi/copy-a', at: NOW });
  assert.throws(
    () => upsertCopyChange(store, {
      change_set_id: first.change_set.change_set_id,
      entry_id: ENTRY_2,
      locale: 'ja',
      after_value: '変更不可',
      base_entry_hash: HASH_A,
      source_ref_json: '{}',
      check_json: '{}',
    }),
    (e: unknown) => e instanceof BragiToolError && e.code === 'SCHEMA_INVALID',
  );
  assert.throws(
    () => deleteCopyChange(store, { change_set_id: first.change_set.change_set_id, entry_id: ENTRY_1, locale: 'ja' }),
    (e: unknown) => e instanceof BragiToolError && e.code === 'SCHEMA_INVALID',
  );

  const nextDraft = getOrCreateDraftChangeSet(store, {
    catalog_id: CAT_1,
    adapter: 'xcstrings',
    base_kind: 'file',
    base_ref: HASH_B,
  });
  assert.equal(nextDraft.created, true);
  assert.notEqual(nextDraft.change_set.change_set_id, first.change_set.change_set_id);

  // listCopyChangeSets filters
  assert.equal(listCopyChangeSets(store, { catalog_id: CAT_1 }).length, 2);
  assert.equal(listCopyChangeSets(store, { catalog_id: CAT_1, status: 'submitted' }).length, 1);
  assert.equal(listCopyChangeSets(store, { status: 'draft' }).length, 2);
});

test('submitCopySnapshot: idempotent replay, request_hash conflict rejection, superseded chain, and 2 MiB size limit', async t => {
  const store = await freshStore(t);

  const catalogV1 = JSON.stringify({ schema: 'bragi.copy-catalog/1', label: 'example.test', entries: [{ label: 'トップ' }] });
  const r1 = submitCopySnapshot(store, {
    catalog_id: CAT_1,
    source_key: 'example-site',
    repo_sha: '8d14070',
    catalog_json: catalogV1,
    submitted_by: 'agent-a',
    idempotency_key: 'snap-1',
    created_at: '2026-12-12T00:00:00.000Z',
  });
  assert.equal(r1.created, true);
  assert.equal(r1.snapshot.status, 'active');
  assert.deepEqual(r1.superseded, []);
  assert.match(r1.snapshot.snapshot_id, /^cs_[0-9A-HJKMNP-TV-Z]{26}$/);

  // Same (submitted_by, idempotency_key) + same payload -> idempotent replay
  const replay = submitCopySnapshot(store, {
    catalog_id: CAT_1,
    source_key: 'example-site',
    repo_sha: '8d14070',
    catalog_json: catalogV1,
    submitted_by: 'agent-a',
    idempotency_key: 'snap-1',
  });
  assert.equal(replay.created, false);
  assert.equal(replay.snapshot.snapshot_id, r1.snapshot.snapshot_id);
  assert.deepEqual(replay.superseded, []);

  // Same (submitted_by, idempotency_key) + different payload / request_hash -> IDEMPOTENCY_CONFLICT
  assert.throws(
    () => submitCopySnapshot(store, {
      catalog_id: CAT_1,
      source_key: 'example-site',
      repo_sha: '9999999',
      catalog_json: catalogV1,
      submitted_by: 'agent-a',
      idempotency_key: 'snap-1',
    }),
    (e: unknown) => e instanceof BragiToolError && e.code === 'IDEMPOTENCY_CONFLICT',
  );
  assert.throws(
    () => submitCopySnapshot(store, {
      catalog_id: CAT_1,
      source_key: 'example-site',
      repo_sha: '8d14070',
      catalog_json: catalogV1,
      request_hash: 'different-explicit-hash',
      submitted_by: 'agent-a',
      idempotency_key: 'snap-1',
    }),
    (e: unknown) => e instanceof BragiToolError && e.code === 'IDEMPOTENCY_CONFLICT',
  );

  // Second snapshot supersedes first
  const catalogV2 = JSON.stringify({ schema: 'bragi.copy-catalog/1', label: 'example.test', entries: [{ label: 'トップv2' }] });
  const r2 = submitCopySnapshot(store, {
    catalog_id: CAT_1,
    source_key: 'example-site',
    repo_sha: 'aaaaaaa',
    catalog_json: catalogV2,
    submitted_by: 'agent-a',
    idempotency_key: 'snap-2',
    created_at: '2026-12-12T01:00:00.000Z',
  });
  assert.equal(r2.created, true);
  assert.deepEqual(r2.superseded, [r1.snapshot.snapshot_id]);

  // Third snapshot supersedes second (chain: r1 -> r2 -> r3)
  const r3 = submitCopySnapshot(store, {
    catalog_id: CAT_1,
    source_key: 'example-site',
    repo_sha: 'bbbbbbb',
    catalog_json: catalogV2,
    submitted_by: 'agent-b',
    idempotency_key: 'snap-1', // different submitted_by allowed
    created_at: '2026-12-12T02:00:00.000Z',
  });
  assert.equal(r3.created, true);
  assert.deepEqual(r3.superseded, [r2.snapshot.snapshot_id]);

  const active = getActiveCopySnapshot(store, CAT_1);
  assert.equal(active?.snapshot_id, r3.snapshot.snapshot_id);
  assert.equal(getActiveCopySnapshot(store, CAT_2), null);

  const all = listCopySnapshots(store, { catalog_id: CAT_1 });
  assert.equal(all.length, 3);
  const byId = new Map(all.map(s => [s.snapshot_id, s]));
  assert.deepEqual([byId.get(r1.snapshot.snapshot_id)!.status, byId.get(r1.snapshot.snapshot_id)!.superseded_by], ['superseded', r2.snapshot.snapshot_id]);
  assert.deepEqual([byId.get(r2.snapshot.snapshot_id)!.status, byId.get(r2.snapshot.snapshot_id)!.superseded_by], ['superseded', r3.snapshot.snapshot_id]);
  assert.deepEqual([byId.get(r3.snapshot.snapshot_id)!.status, byId.get(r3.snapshot.snapshot_id)!.superseded_by], ['active', null]);

  // Over 2 MiB catalog_json rejected with TOO_LARGE
  assert.throws(
    () => submitCopySnapshot(store, {
      catalog_id: CAT_2,
      source_key: 'big',
      repo_sha: '123',
      catalog_json: 'x'.repeat(2 * 1024 * 1024 + 1),
      submitted_by: 'agent-a',
      idempotency_key: 'big-1',
    }),
    (e: unknown) => e instanceof BragiToolError && e.code === 'TOO_LARGE',
  );
});

test('copy index: upsert catalogs, replace entries with FTS5 Japanese trigram, short LIKE, flags, group filter, and pagination', async t => {
  const store = await freshStore(t);

  const cat = upsertCopyCatalogIndex(store, {
    catalog_id: CAT_1,
    source_key: 'sample-app',
    adapter: 'xcstrings',
    file_rel: 'App/Localizable.xcstrings',
    content_hash: HASH_A,
    git_sha: 'e16f7a6c',
    entry_count: 0,
    meta_json: '{"version":"1.0","sourceLanguage":"en"}',
    indexed_at: NOW,
  });
  assert.equal(cat.catalog_id, CAT_1);
  assert.equal(getCopyCatalogIndex(store, CAT_1)?.file_rel, 'App/Localizable.xcstrings');
  assert.equal(getCopyCatalogIndex(store, CAT_2), null);

  upsertCopyCatalogIndex(store, {
    catalog_id: CAT_2,
    source_key: 'web-app',
    adapter: 'json',
    file_rel: 'locales/ja.json',
    content_hash: HASH_B,
    entry_count: 0,
    meta_json: '{"shape":"flat"}',
    indexed_at: NOW,
  });
  assert.equal(listCopyCatalogsIndex(store).length, 2);
  assert.equal(listCopyCatalogsIndex(store, { adapter: 'xcstrings' }).length, 1);
  assert.equal(listCopyCatalogsIndex(store, { source_key: 'web-app' }).length, 1);

  const replaced = replaceCopyEntriesIndex(store, CAT_1, [
    {
      entry_id: ENTRY_1, ord: 0, path_json: '["strings","Reading Reminder"]', label: 'Reading Reminder', group_id: 'settings',
      entry_hash: sha256Hex('e1'), byte_start: 10, byte_end: 90, line_start: 5,
      locales_json: '{"ja":{"unit":{"value":"読書リマインダー"}}}', placeholders_json: '[]', meta_json: '{}',
      flags: 0, search_text: 'Reading Reminder 読書リマインダー 三日後の夜に一度だけ',
    },
    {
      entry_id: ENTRY_2, ord: 1, path_json: '["strings","Theme"]', label: 'Theme', group_id: 'settings',
      entry_hash: sha256Hex('e2'), byte_start: 91, byte_end: 150, line_start: 15,
      locales_json: '{"ja":{"unit":{"value":"テーマ"}}}', placeholders_json: '[]', meta_json: '{}',
      flags: COPY_ENTRY_FLAG_UNTRANSLATED, search_text: 'Theme テーマ 明朝 ゴシック',
    },
    {
      entry_id: ENTRY_3, ord: 2, path_json: '["strings","OldBanner"]', label: 'OldBanner', group_id: 'home',
      entry_hash: sha256Hex('e3'), byte_start: 151, byte_end: 210, line_start: 25,
      locales_json: '{"ja":{"unit":{"value":"旧バナー"}}}', placeholders_json: '[]', meta_json: '{}',
      flags: COPY_ENTRY_FLAG_STALE | COPY_ENTRY_FLAG_READONLY, search_text: 'OldBanner 旧バナー 廃止予定',
    },
    {
      entry_id: ENTRY_4, ord: 3, path_json: '["strings","Start Reading"]', label: 'Start Reading', group_id: 'home',
      entry_hash: sha256Hex('e4'), byte_start: 211, byte_end: 290, line_start: 35,
      locales_json: '{"ja":{"unit":{"value":"読み始める"}}}', placeholders_json: '[]', meta_json: '{}',
      flags: COPY_ENTRY_FLAG_STALE, search_text: 'Start Reading 読み始める ＬＯＧＳ',
    },
  ]);
  assert.equal(replaced.count, 4);
  assert.equal(getCopyCatalogIndex(store, CAT_1)?.entry_count, 4);

  // Japanese FTS5 trigram search (inside a word, >= 3 chars)
  const ftsHit = queryCopyEntriesIndex(store, { catalog_id: CAT_1, query: 'リマインダ' });
  assert.deepEqual(ftsHit.entries.map(e => e.entry_id), [ENTRY_1]);
  assert.equal(ftsHit.total, 1);

  // Verify FTS table actually holds the trigram index directly
  const directFts = store.db.prepare(`SELECT m.entry_id FROM copy_entries_fts f JOIN copy_entries_rowmap m ON m.fts_rowid = f.rowid WHERE copy_entries_fts MATCH '"リマイン"'`).all() as { entry_id: string }[];
  assert.deepEqual(directFts.map(r => r.entry_id), [ENTRY_1]);

  // 1-2 character Japanese & full-width NFKC search (LIKE fallback)
  assert.deepEqual(queryCopyEntriesIndex(store, { catalog_id: CAT_1, query: '明朝' }).entries.map(e => e.entry_id), [ENTRY_2]);
  assert.deepEqual(queryCopyEntriesIndex(store, { catalog_id: CAT_1, query: 'logs' }).entries.map(e => e.entry_id), [ENTRY_4]);

  // Group + flag filters
  assert.deepEqual(queryCopyEntriesIndex(store, { catalog_id: CAT_1, group_id: 'settings' }).entries.map(e => e.entry_id), [ENTRY_1, ENTRY_2]);
  assert.deepEqual(queryCopyEntriesIndex(store, { catalog_id: CAT_1, flags_all: COPY_ENTRY_FLAG_STALE }).entries.map(e => e.entry_id), [ENTRY_3, ENTRY_4]);
  assert.deepEqual(queryCopyEntriesIndex(store, { catalog_id: CAT_1, flags_all: COPY_ENTRY_FLAG_STALE | COPY_ENTRY_FLAG_READONLY }).entries.map(e => e.entry_id), [ENTRY_3]);
  assert.deepEqual(queryCopyEntriesIndex(store, { catalog_id: CAT_1, flags_any: COPY_ENTRY_FLAG_UNTRANSLATED | COPY_ENTRY_FLAG_READONLY }).entries.map(e => e.entry_id), [ENTRY_2, ENTRY_3]);
  assert.deepEqual(queryCopyEntriesIndex(store, { catalog_id: CAT_1, flags_none: COPY_ENTRY_FLAG_STALE }).entries.map(e => e.entry_id), [ENTRY_1, ENTRY_2]);

  // Cursor pagination
  const page1 = queryCopyEntriesIndex(store, { catalog_id: CAT_1, limit: 2 });
  assert.deepEqual(page1.entries.map(e => e.entry_id), [ENTRY_1, ENTRY_2]);
  assert.equal(page1.total, 4);
  assert.ok(page1.next_cursor);
  const page2 = queryCopyEntriesIndex(store, { catalog_id: CAT_1, limit: 2, cursor: page1.next_cursor });
  assert.deepEqual(page2.entries.map(e => e.entry_id), [ENTRY_3, ENTRY_4]);
  assert.equal(page2.next_cursor, null);

  // Re-replacing entries removes stale FTS rows cleanly
  replaceCopyEntriesIndex(store, CAT_1, [
    {
      entry_id: ENTRY_2, ord: 0, path_json: '["strings","Theme"]', label: 'Theme', group_id: 'settings',
      entry_hash: sha256Hex('e2b'), byte_start: 10, byte_end: 50, line_start: 1,
      locales_json: '{}', placeholders_json: '[]', meta_json: '{}', flags: 0, search_text: 'Theme 新しい背景色',
    },
  ]);
  assert.deepEqual(queryCopyEntriesIndex(store, { catalog_id: CAT_1, query: 'リマインダ' }).entries, []);
  assert.deepEqual(queryCopyEntriesIndex(store, { catalog_id: CAT_1, query: '新しい背景' }).entries.map(e => e.entry_id), [ENTRY_2]);
  assert.equal(getCopyCatalogIndex(store, CAT_1)?.entry_count, 1);

  // Unknown catalog rejected
  assert.throws(() => replaceCopyEntriesIndex(store, 'cat_9999999999999999', []), (e: unknown) => e instanceof BragiToolError && e.code === 'NOT_FOUND');
});

test('copy_shots & copy_entry_meta: upsert, read, list, and FK enforcement', async t => {
  const store = await freshStore(t);

  const shot = upsertCopyShot(store, {
    shot_id: SHOT_1,
    catalog_id: CAT_1,
    origin: 'repo',
    rel_path: 'docs/copy-shots/settings@ja-light.png',
    mime: 'image/png',
    byte_size: 42_000,
    sha256: HASH_A,
    created_at: NOW,
  });
  assert.equal(shot.shot_id, SHOT_1);
  assert.equal(getCopyShot(store, SHOT_1)?.rel_path, 'docs/copy-shots/settings@ja-light.png');
  assert.equal(getCopyShot(store, 'shot_ffffffffffffffff'), null);

  const meta = upsertCopyEntryMeta(store, {
    catalog_id: CAT_1,
    entry_id: ENTRY_1,
    group_id: 'settings',
    max_chars_json: '{"ja":16,"en":24}',
    shot_id: SHOT_1,
    shot_rect_json: '{"shot_0123456789abcdef":{"rect":[0.1,0.2,0.5,0.04]}}',
    note: 'ボタン幅に注意',
    updated_at: NOW,
  });
  assert.equal(meta.shot_id, SHOT_1);

  // Update same meta
  const updated = upsertCopyEntryMeta(store, {
    catalog_id: CAT_1,
    entry_id: ENTRY_1,
    group_id: 'settings',
    max_chars_json: '{"ja":12}',
    shot_id: SHOT_1,
    note: '改訂メモ',
    updated_at: '2026-12-12T01:00:00.000Z',
  });
  assert.equal(updated.max_chars_json, '{"ja":12}');
  assert.equal(listCopyEntryMeta(store, CAT_1).length, 1);

  // Unknown shot_id fails FK constraint
  assert.throws(() => upsertCopyEntryMeta(store, {
    catalog_id: CAT_1,
    entry_id: ENTRY_2,
    shot_id: 'shot_deadbeefdeadbeef',
  }), /FOREIGN KEY/);
});

test('copy_edit_events: records ue_* events and streams with cursor, catalog, kind, and actor filters', async t => {
  const store = await freshStore(t);
  const cx1 = generateUlid('cx_');
  const cx2 = generateUlid('cx_');

  const e1 = recordCopyEditEvent(store, {
    catalog_id: CAT_1,
    change_set_id: cx1,
    kind: 'edit',
    entry_id: ENTRY_1,
    locale: 'ja',
    before_value: 'テーマ',
    after_value: '背景の色',
    pairs_json: '[{"id":"E00","before":"テーマ","after":"背景の色"}]',
    actor: 'author',
    occurred_at: '2026-12-12T00:01:00.000Z',
  });
  const e2 = recordCopyEditEvent(store, {
    catalog_id: CAT_1,
    change_set_id: cx1,
    kind: 'submit',
    pairs_json: '[]',
    actor: 'author',
    occurred_at: '2026-12-12T00:02:00.000Z',
  });
  const e3 = recordCopyEditEvent(store, {
    catalog_id: CAT_1,
    change_set_id: cx1,
    kind: 'written_back',
    pairs_json: '[]',
    actor: 'external',
    occurred_at: '2026-12-12T00:03:00.000Z',
  });
  recordCopyEditEvent(store, {
    catalog_id: CAT_2,
    change_set_id: cx2,
    kind: 'edit',
    entry_id: ENTRY_2,
    locale: 'ja',
    before_value: '前',
    after_value: '後',
    pairs_json: '[{"id":"E00","before":"前","after":"後"}]',
    actor: 'author',
    occurred_at: '2026-12-12T00:04:00.000Z',
  });

  assert.match(e1.event_id, /^ue_[0-9A-HJKMNP-TV-Z]{26}$/);
  assert.ok(e2.seq > e1.seq && e3.seq > e2.seq);

  // Cursor pagination for CAT_1
  const p1 = getCopyEditEventsSince(store, { catalog_id: CAT_1, limit: 2 });
  assert.deepEqual(p1.events.map(e => e.event_id), [e1.event_id, e2.event_id]);
  assert.equal(p1.next_cursor, e2.cursor);
  const p2 = getCopyEditEventsSince(store, { catalog_id: CAT_1, cursor: p1.next_cursor!, limit: 2 });
  assert.deepEqual(p2.events.map(e => e.event_id), [e3.event_id]);
  assert.equal(p2.next_cursor, null);

  // Filter include_external: false excludes external actor
  const authorOnly = getCopyEditEventsSince(store, { catalog_id: CAT_1, include_external: false });
  assert.deepEqual(authorOnly.events.map(e => e.kind), ['edit', 'submit']);

  // Filter by kinds
  const onlyEdits = getCopyEditEventsSince(store, { kinds: ['edit'] });
  assert.equal(onlyEdits.events.length, 2);

  // Invalid cursor rejected
  assert.throws(() => getCopyEditEventsSince(store, { cursor: 'bad-cursor' }), /cursor/);

  // Index check: copy_edits_by_catalog is used
  const plan = (store.db.prepare(`EXPLAIN QUERY PLAN SELECT * FROM state.copy_edit_events WHERE catalog_id = ? AND seq > 0 ORDER BY seq`).all(CAT_1) as { detail: string }[]).map(r => r.detail).join(' | ');
  assert.match(plan, /USING INDEX copy_edits_by_catalog\b/);
});

test('queryCopyEntriesIndex: composite cursor (ord, entry_id) never drops entries that share the same ord across pages', async t => {
  const store = await freshStore(t);
  upsertCopyCatalogIndex(store, {
    catalog_id: CAT_1,
    source_key: 'sample-app',
    adapter: 'json',
    file_rel: 'locales/ja.json',
    content_hash: HASH_A,
    entry_count: 3,
    meta_json: '{}',
    indexed_at: NOW,
  });
  replaceCopyEntriesIndex(store, CAT_1, [
    { entry_id: ENTRY_1, ord: 5, path_json: '["a"]', label: 'a', entry_hash: sha256Hex('a'), byte_start: 0, byte_end: 5, line_start: 1, locales_json: '{}', placeholders_json: '[]', meta_json: '{}', search_text: 'a' },
    { entry_id: ENTRY_2, ord: 5, path_json: '["b"]', label: 'b', entry_hash: sha256Hex('b'), byte_start: 6, byte_end: 10, line_start: 2, locales_json: '{}', placeholders_json: '[]', meta_json: '{}', search_text: 'b' },
    { entry_id: ENTRY_3, ord: 5, path_json: '["c"]', label: 'c', entry_hash: sha256Hex('c'), byte_start: 11, byte_end: 15, line_start: 3, locales_json: '{}', placeholders_json: '[]', meta_json: '{}', search_text: 'c' },
  ]);

  const p1 = queryCopyEntriesIndex(store, { catalog_id: CAT_1, limit: 2 });
  assert.deepEqual(p1.entries.map(e => e.entry_id), [ENTRY_1, ENTRY_2]);
  assert.ok(p1.next_cursor);
  const p2 = queryCopyEntriesIndex(store, { catalog_id: CAT_1, limit: 2, cursor: p1.next_cursor });
  assert.deepEqual(p2.entries.map(e => e.entry_id), [ENTRY_3]);
  assert.equal(p2.next_cursor, null);
});

test('replaceCopyEntriesIndex: stores the same NFKC-normalized search_text in copy_entries_fts and copy_entries_index', async t => {
  const store = await freshStore(t);
  upsertCopyCatalogIndex(store, {
    catalog_id: CAT_1,
    source_key: 'sample-app',
    adapter: 'xcstrings',
    file_rel: 'App/Localizable.xcstrings',
    content_hash: HASH_A,
    entry_count: 1,
    meta_json: '{}',
    indexed_at: NOW,
  });
  replaceCopyEntriesIndex(store, CAT_1, [
    {
      entry_id: ENTRY_1, ord: 0, path_json: '["strings","guide"]', label: 'guide',
      entry_hash: sha256Hex('g'), byte_start: 0, byte_end: 10, line_start: 1,
      locales_json: '{}', placeholders_json: '[]', meta_json: '{}',
      search_text: 'ｶﾞｲﾄﾞ画面 ＬＯＧＳ',
    },
  ]);

  const ftsKana = store.db.prepare(`SELECT m.entry_id FROM copy_entries_fts f JOIN copy_entries_rowmap m ON m.fts_rowid = f.rowid WHERE copy_entries_fts MATCH '"ガイド"'`).all() as { entry_id: string }[];
  const ftsAscii = store.db.prepare(`SELECT m.entry_id FROM copy_entries_fts f JOIN copy_entries_rowmap m ON m.fts_rowid = f.rowid WHERE copy_entries_fts MATCH '"logs"'`).all() as { entry_id: string }[];
  assert.deepEqual(ftsKana.map(r => r.entry_id), [ENTRY_1]);
  assert.deepEqual(ftsAscii.map(r => r.entry_id), [ENTRY_1]);
});

test('submitCopySnapshot rejects mismatched catalog_hash and upsertCopyShot rejects unsafe repo rel_path', async t => {
  const store = await freshStore(t);
  const payload = JSON.stringify({ schema: 'bragi.copy-catalog/1', entries: [] });

  assert.throws(
    () => submitCopySnapshot(store, {
      catalog_id: CAT_1,
      source_key: 'example-site',
      repo_sha: 'abc1234',
      catalog_json: payload,
      catalog_hash: sha256Hex('different-payload'),
      submitted_by: 'agent-a',
      idempotency_key: 'bad-hash',
    }),
    (e: unknown) => e instanceof BragiToolError && e.code === 'SCHEMA_INVALID',
  );

  // Matching explicit catalog_hash succeeds
  const ok = submitCopySnapshot(store, {
    catalog_id: CAT_1,
    source_key: 'example-site',
    repo_sha: 'abc1234',
    catalog_json: payload,
    catalog_hash: sha256Hex(payload),
    submitted_by: 'agent-a',
    idempotency_key: 'good-hash',
  });
  assert.equal(ok.created, true);

  for (const badPath of ['/etc/passwd', '../escape.png', 'docs/../secret.png', 'docs\\shot.png', 'docs/a\0b.png', './shot.png', '', null] as Array<string | null>) {
    assert.throws(
      () => upsertCopyShot(store, {
        shot_id: SHOT_1,
        catalog_id: CAT_1,
        origin: 'repo',
        rel_path: badPath,
        mime: 'image/png',
        byte_size: 100,
        sha256: HASH_A,
      }),
      (e: unknown) => e instanceof BragiToolError && e.code === 'SCHEMA_INVALID',
      `expected SCHEMA_INVALID for rel_path=${JSON.stringify(badPath)}`,
    );
  }
});

test('getOrCreateDraftChangeSet: recovers from copy_one_draft UNIQUE race by returning the winning draft', async t => {
  const store = await freshStore(t);
  const winningId = generateUlid('cx_');
  const origPrepare = store.db.prepare.bind(store.db);
  let raced = false;

  const racingStore = Object.create(store, {
    db: {
      value: new Proxy(store.db, {
        get(target, key) {
          if (key === 'prepare') return (sql: string) => {
            if (!raced && sql.includes('INSERT INTO state.copy_change_sets')) {
              raced = true;
              // Simulate a competing draft winning the unique index right before our INSERT runs
              origPrepare(`INSERT INTO state.copy_change_sets (change_set_id, catalog_id, adapter, base_kind, base_ref, status, created_at)
                VALUES (?, ?, 'xcstrings', 'file', ?, 'draft', ?)`).run(winningId, CAT_1, HASH_A, NOW);
            }
            return origPrepare(sql);
          };
          const value = Reflect.get(target, key) as unknown;
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }),
    },
  }) as Store;

  const result = getOrCreateDraftChangeSet(racingStore, {
    catalog_id: CAT_1,
    adapter: 'xcstrings',
    base_kind: 'file',
    base_ref: HASH_B,
  });
  assert.equal(raced, true);
  assert.equal(result.created, false);
  assert.equal(result.change_set.change_set_id, winningId);
});
