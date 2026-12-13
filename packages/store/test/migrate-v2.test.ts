import { test } from 'node:test';
import assert from 'node:assert/strict';
import { constants, existsSync, openSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  deliverOutboxBatch, enqueueWebhookEvent, generateDocId, generateUlid, INDEX_SCHEMA_VERSION, loadSqlite, openStore,
  sha256Hex, STATE_MIGRATIONS, STATE_SCHEMA_VERSION, StoreError, upsertWebhookEndpoint, verifyBragiWebhookSignature,
  webhookIdempotencyKey, type DatabaseSync, type Store,
} from '../src/index.ts';
import { migrateState, stateVersion, withMigrationLock } from '../src/migrate.ts';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { tmpdir } from './helpers.ts';

const KEY = 'a'.repeat(32);
const NOW = '2026-12-12T00:00:00.000Z';
const T0 = Date.parse('2026-12-12T00:00:00.000Z');
const URL_SECRET = 'http://127.0.0.1:9/hook';
const SIGNING = 'copy-migration-secret';
const SECRETS: Record<string, string> = { 'keychain:v1-url': URL_SECRET, 'keychain:v1-sign': SIGNING };
const storeUrl = pathToFileURL(path.resolve(import.meta.dirname, '../src/index.ts')).href;

const V1_TABLES = [
  'doc_aliases', 'doc_links', 'proposals', 'review_results',
  'user_edit_events', 'webhook_endpoints', 'webhook_outbox', 'import_records',
] as const;

function openRaw(file: string): DatabaseSync {
  return new (loadSqlite().DatabaseSync)(file);
}

/** Creates a genuine v1 state.sqlite using STATE_MIGRATIONS[0] and fills every v1 table with representative rows. */
async function createV1StateFile(workspaceKey = KEY) {
  const stateDir = path.join(await tmpdir('wle-v1-mig-'), 'state');
  await mkdir(stateDir, { recursive: true });
  const stateFile = path.join(stateDir, `${workspaceKey}.state.sqlite`);
  const db = openRaw(stateFile);
  db.exec(STATE_MIGRATIONS[0]!);
  const put = db.prepare('INSERT INTO schema_meta (key, value) VALUES (?, ?)');
  put.run('schema_version', '1');
  put.run('kind', 'state');
  put.run('workspace_key', workspaceKey);

  const docA = generateDocId();
  const docB = generateDocId();
  const hashA = sha256Hex('doc-a');
  const hashB = sha256Hex('doc-b');

  db.prepare(`INSERT INTO doc_aliases (alias, doc_id, origin, created_at) VALUES (?, ?, 'auto', ?)`).run('slug:article-a', docA, NOW);
  db.prepare(`INSERT INTO doc_aliases (alias, doc_id, origin, created_at) VALUES (?, ?, 'human', ?)`).run('slug:article-b', docB, NOW);
  db.prepare(`INSERT INTO doc_links (a_doc_id, b_doc_id, kind, decided_by, decided_at) VALUES (?, ?, 'same_work', 'author', ?)`).run(docA, docB, NOW);

  const ptPending = generateUlid('pt_');
  const ptAccepted = generateUlid('pt_');
  const ptStale = generateUlid('pt_');
  db.prepare(`INSERT INTO proposals (proposal_id, kind, canonical, doc_id, base_hash, expected_before, replacement, rationale, category,
      author_agent, idempotency_key, request_hash, status, resolved_by, resolved_at, applied_hash, stale_reason, created_at, updated_at)
    VALUES (?, 'text_patch', 'sqlite', ?, ?, '元の文', '新しい文', '明快にする', 'style', 'reviewer', 'k-pending', 'rh1', 'pending', NULL, NULL, NULL, NULL, ?, ?)`).run(
    ptPending, docA, hashA, NOW, NOW);
  db.prepare(`INSERT INTO proposals (proposal_id, kind, canonical, doc_id, base_hash, expected_before, replacement, rationale, category,
      author_agent, idempotency_key, request_hash, status, resolved_by, resolved_at, applied_hash, stale_reason, created_at, updated_at)
    VALUES (?, 'text_patch', 'sqlite', ?, ?, '旧表現', '新表現', '統一', 'auto', 'reviewer', 'k-accepted', 'rh2', 'accepted', 'author', ?, ?, NULL, ?, ?)`).run(
    ptAccepted, docA, hashA, NOW, hashB, NOW, NOW);
  db.prepare(`INSERT INTO proposals (proposal_id, kind, canonical, doc_id, base_hash, expected_before, replacement, rationale, category,
      author_agent, idempotency_key, request_hash, status, resolved_by, resolved_at, applied_hash, stale_reason, created_at, updated_at)
    VALUES (?, 'text_patch', 'sqlite', ?, ?, '古い段落', '更新案', '構成改善', 'structure', 'reviewer', 'k-stale', 'rh3', 'stale', NULL, NULL, NULL, 'base_changed', ?, ?)`).run(
    ptStale, docB, hashB, NOW, NOW);

  db.prepare(`INSERT INTO review_results (review_result_id, doc_id, base_hash, report_ref, status, author_agent, request_id, summary, findings_json, questions_json, idempotency_key, request_hash, created_at)
    VALUES (?, ?, ?, 'reports/r1.md', 'ok', 'reviewer', 'rq_1', '問題なし', '[]', '[]', 'rr-k1', 'rr-h1', ?)`).run(
    generateUlid('rr_'), docA, hashA, NOW);

  db.prepare(`INSERT INTO user_edit_events (event_id, doc_id, run_ref, kind, before_hash, after_hash, pairs_json, pairs_count, proposal_id, actor, occurred_at, durable_ref)
    VALUES (?, ?, 'run-1', 'save', ?, ?, '[{"id":"E00","before":"a","after":"b"}]', 1, NULL, 'author', ?, 'nat-final.md')`).run(
    generateUlid('ue_'), docA, hashA, hashB, NOW);

  const endpointId = generateUlid('we_');
  db.prepare(`INSERT INTO webhook_endpoints (endpoint_id, name, url_secret_ref, signing_secret_ref, event_types_json, legacy_v1, enabled, created_at)
    VALUES (?, 'legacy-orca', 'keychain:v1-url', 'keychain:v1-sign', '["review.requested","doc.finalized"]', 0, 1, ?)`).run(endpointId, NOW);

  const pendingPayload = JSON.stringify({
    schema_version: 2, event: 'review.requested', event_id: 'ev-pending', occurred_at: NOW, doc_id: docA,
    workspace: { id: 'ws_1', name: 'Vault' }, actor: 'author', data: { note: 'v1 pending' },
  });
  const retryPayload = JSON.stringify({
    schema_version: 2, event: 'doc.finalized', event_id: 'ev-retry', occurred_at: NOW, doc_id: docB,
    workspace: { id: 'ws_1', name: 'Vault' }, actor: 'author', data: { note: 'v1 retry' },
  });
  const sentPayload = JSON.stringify({
    schema_version: 2, event: 'review.requested', event_id: 'ev-sent', occurred_at: NOW, doc_id: docA,
    workspace: { id: 'ws_1', name: 'Vault' }, actor: 'author', data: { note: 'v1 sent' },
  });

  db.prepare(`INSERT INTO webhook_outbox (event_id, endpoint_id, event_type, doc_id, payload_json, idempotency_key, status, attempts, next_retry_at, last_status, last_error, created_at, sent_at)
    VALUES ('ev-pending', ?, 'review.requested', ?, ?, 'review:d1:h1:r1', 'pending', 0, ?, NULL, NULL, ?, NULL)`).run(endpointId, docA, pendingPayload, NOW, NOW);
  db.prepare(`INSERT INTO webhook_outbox (event_id, endpoint_id, event_type, doc_id, payload_json, idempotency_key, status, attempts, next_retry_at, last_status, last_error, created_at, sent_at)
    VALUES ('ev-retry', ?, 'doc.finalized', ?, ?, 'finalized:d2:h2', 'retry', 2, ?, 503, 'HTTP 503', ?, NULL)`).run(endpointId, docB, retryPayload, NOW, NOW);
  db.prepare(`INSERT INTO webhook_outbox (event_id, endpoint_id, event_type, doc_id, payload_json, idempotency_key, status, attempts, next_retry_at, last_status, last_error, created_at, sent_at)
    VALUES ('ev-sent', ?, 'review.requested', ?, ?, 'review:d1:h0:r0', 'sent', 1, ?, 200, NULL, ?, ?)`).run(endpointId, docA, sentPayload, NOW, NOW, NOW);

  db.prepare(`INSERT INTO import_records (import_id, origin, origin_id, import_fingerprint, normalized_hash, origin_modified_at, doc_id, imported_hash, status, created_at)
    VALUES (?, 'apple_notes', 'x-coredata://note-1', 'fp-1', 'nh-1', ?, ?, ?, 'imported', ?)`).run(
    generateUlid('im_'), NOW, docA, hashA, NOW);

  const snapshot = Object.fromEntries(V1_TABLES.map(t => [t, db.prepare(`SELECT * FROM ${t} ORDER BY 1`).all().map(r => ({ ...r }))]));
  const proposalsMaster = db.prepare(`SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name LIKE 'proposals%' ORDER BY type, name`).all().map(r => ({ ...r }));
  db.close();

  return { stateDir, stateFile, snapshot, proposalsMaster, ids: { docA, docB, ptPending, ptAccepted, ptStale, endpointId } };
}

function dumpV1Tables(store: Store) {
  return Object.fromEntries(V1_TABLES.map(t => [t, store.db.prepare(`SELECT * FROM state.${t} ORDER BY 1`).all().map(r => ({ ...r }))]));
}

test('schema constants: INDEX_SCHEMA_VERSION is 3 and STATE_SCHEMA_VERSION is 2', () => {
  assert.equal(INDEX_SCHEMA_VERSION, 3);
  assert.equal(STATE_SCHEMA_VERSION, 2);
  assert.equal(STATE_MIGRATIONS.length, 2);
});

test('migrate v1→v2 (1): preserves 100% of rows and column values across all v1 tables', async t => {
  const { stateDir, snapshot } = await createV1StateFile();
  const store = openStore({ stateDir, workspaceKey: KEY });
  t.after(() => store.close());

  const ver = (store.db.prepare(`SELECT value FROM state.schema_meta WHERE key = 'schema_version'`).get() as { value: string }).value;
  assert.equal(ver, '2');

  const after = dumpV1Tables(store);
  for (const table of V1_TABLES) {
    assert.equal(after[table].length, snapshot[table].length, `row count preserved for ${table}`);
    assert.deepEqual(after[table], snapshot[table], `all column values preserved for ${table}`);
  }
});

test('migrate v1→v2 (1b): succeeds cleanly even when PRAGMA foreign_keys = ON', async () => {
  const { stateFile, snapshot } = await createV1StateFile();
  const db = openRaw(stateFile);
  try {
    db.exec('PRAGMA foreign_keys = ON');
    migrateState(db, KEY);
    const ver = (db.prepare(`SELECT value FROM schema_meta WHERE key = 'schema_version'`).get() as { value: string }).value;
    assert.equal(ver, '2');
    for (const table of V1_TABLES) {
      const rows = db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all().map(r => ({ ...r }));
      assert.deepEqual(rows, snapshot[table], `FK=ON preserves ${table}`);
    }
  } finally {
    db.close();
  }
});

test('migrate v1→v2 (2): proposals_transition still aborts regressions and sqlite_master SQL for proposals* is unchanged', async t => {
  const { stateDir, proposalsMaster, ids } = await createV1StateFile();
  const store = openStore({ stateDir, workspaceKey: KEY });
  t.after(() => store.close());

  const afterMaster = store.db.prepare(`SELECT type, name, tbl_name, sql FROM state.sqlite_master WHERE name LIKE 'proposals%' ORDER BY type, name`).all().map(r => ({ ...r }));
  assert.deepEqual(afterMaster, proposalsMaster);

  // accepted → pending must still abort via proposals_transition
  assert.throws(
    () => store.db.prepare(`UPDATE state.proposals SET status = 'pending' WHERE proposal_id = ?`).run(ids.ptAccepted),
    /illegal proposal transition/,
  );
  // legal transition pending → stale still works
  store.db.prepare(`UPDATE state.proposals SET status = 'stale', stale_reason = 'base_changed' WHERE proposal_id = ?`).run(ids.ptPending);
  const status = (store.db.prepare(`SELECT status FROM state.proposals WHERE proposal_id = ?`).get(ids.ptPending) as { status: string }).status;
  assert.equal(status, 'stale');
});

test('migrate v1→v2 (3): webhook_outbox keeps outbox_due & UNIQUE, delivers v1 pending/retry rows, supports copy.* without auto-subscribing old endpoints', async t => {
  const { stateDir, ids } = await createV1StateFile();
  const store = openStore({ stateDir, workspaceKey: KEY });
  t.after(() => store.close());

  // outbox_due index exists and is used by due query
  const idx = store.db.prepare(`SELECT name, sql FROM state.sqlite_master WHERE type = 'index' AND name = 'outbox_due'`).get() as { name: string; sql: string } | undefined;
  assert.ok(idx, 'outbox_due index must exist');
  const plan = (store.db.prepare(`EXPLAIN QUERY PLAN SELECT event_id FROM state.webhook_outbox WHERE status IN ('pending','retry') AND next_retry_at <= ?`).all(NOW) as { detail: string }[]).map(r => r.detail).join(' | ');
  assert.match(plan, /USING INDEX outbox_due\b/);

  // UNIQUE(endpoint_id, idempotency_key) still enforced
  assert.throws(
    () => store.db.prepare(`INSERT INTO state.webhook_outbox (event_id, endpoint_id, event_type, doc_id, payload_json, idempotency_key, status, next_retry_at, created_at)
      VALUES ('ev-dup', ?, 'review.requested', ?, '{}', 'review:d1:h1:r1', 'pending', ?, ?)`).run(ids.endpointId, ids.docA, NOW, NOW),
    /UNIQUE/,
  );

  // Pre-existing v1 pending & retry rows deliver cleanly after migration
  const delivered: Array<{ event: string; deliveryId: string; body: string; sig: string; ts: string }> = [];
  const outcomes = await deliverOutboxBatch(store, {
    resolveSecret: ref => SECRETS[ref],
    now: () => T0,
    fetchImpl: (async (_url: URL, init: RequestInit) => {
      const h = init.headers as Record<string, string>;
      delivered.push({ event: h['X-Bragi-Event'], deliveryId: h['X-Bragi-Delivery-Id'], body: init.body as string, sig: h['X-Bragi-Signature-256'], ts: h['X-Bragi-Timestamp'] });
      return new Response(null, { status: 204 });
    }) as typeof fetch,
  });
  assert.deepEqual(outcomes.map(o => [o.event_id, o.status]).sort(), [['ev-pending', 'sent'], ['ev-retry', 'sent']]);
  assert.deepEqual(delivered.map(d => d.deliveryId).sort(), ['ev-pending', 'ev-retry']);

  // New idempotency keys
  assert.equal(webhookIdempotencyKey({ event: 'copy.submitted', change_set_id: 'cx_01ABC', attempt_no: 1 }), 'copy:cx_01ABC:submitted:1');
  assert.equal(webhookIdempotencyKey({ event: 'copy.submitted', change_set_id: 'cx_01ABC', attempt_no: 2 }), 'copy:cx_01ABC:submitted:2');
  assert.equal(webhookIdempotencyKey({ event: 'copy.review_requested', catalog_id: 'cat_0123456789abcdef', base_ref: 'cs_01', request_id: 'rq_9' }), 'copyreview:cat_0123456789abcdef:cs_01:rq_9');

  // Existing v1 endpoint does NOT auto-subscribe to copy.* events
  const noSubs = enqueueWebhookEvent(store, {
    event: 'copy.submitted',
    doc_id: 'cat_0123456789abcdef',
    workspace: { id: 'ws_1', name: 'Vault' },
    doc: { title: 'example.test' },
    actor: 'author',
    data: { change_set_id: 'cx_01ABC' },
    idempotency_key: webhookIdempotencyKey({ event: 'copy.submitted', change_set_id: 'cx_01ABC', attempt_no: 1 }),
    occurred_at: NOW,
  });
  assert.deepEqual(noSubs.enqueued, [], 'existing v1 endpoint must not receive copy.submitted');

  // New endpoint explicitly subscribing to copy.* receives and delivers both events
  const copyEp = upsertWebhookEndpoint(store, {
    name: 'copy-worker',
    url_secret_ref: 'keychain:v1-url',
    signing_secret_ref: 'keychain:v1-sign',
    event_types: ['copy.submitted', 'copy.review_requested'],
  });
  const enq1 = enqueueWebhookEvent(store, {
    event: 'copy.submitted',
    doc_id: 'cat_0123456789abcdef',
    workspace: { id: 'ws_1', name: 'Vault' },
    doc: { title: 'example.test' },
    actor: 'author',
    data: { change_set_id: 'cx_01ABC', changes: [] },
    idempotency_key: webhookIdempotencyKey({ event: 'copy.submitted', change_set_id: 'cx_01ABC', attempt_no: 1 }),
    occurred_at: NOW,
  });
  const enq2 = enqueueWebhookEvent(store, {
    event: 'copy.review_requested',
    doc_id: 'cat_0123456789abcdef',
    workspace: { id: 'ws_1', name: 'Vault' },
    doc: { title: 'example.test' },
    actor: 'author',
    data: { catalog_id: 'cat_0123456789abcdef' },
    idempotency_key: webhookIdempotencyKey({ event: 'copy.review_requested', catalog_id: 'cat_0123456789abcdef', base_ref: 'cs_01', request_id: 'rq_9' }),
    occurred_at: NOW,
  });
  assert.deepEqual(enq1.enqueued.map(e => e.endpoint_id), [copyEp.endpoint_id]);
  assert.deepEqual(enq2.enqueued.map(e => e.endpoint_id), [copyEp.endpoint_id]);

  // Duplicate enqueue is skipped
  const dup = enqueueWebhookEvent(store, {
    event: 'copy.submitted',
    doc_id: 'cat_0123456789abcdef',
    workspace: { id: 'ws_1', name: 'Vault' },
    actor: 'author',
    data: { change_set_id: 'cx_01ABC' },
    idempotency_key: webhookIdempotencyKey({ event: 'copy.submitted', change_set_id: 'cx_01ABC', attempt_no: 1 }),
    occurred_at: NOW,
  });
  assert.deepEqual([dup.enqueued.length, dup.skipped], [0, [copyEp.endpoint_id]]);

  delivered.length = 0;
  const copyOutcomes = await deliverOutboxBatch(store, {
    resolveSecret: ref => SECRETS[ref],
    now: () => T0,
    fetchImpl: (async (_url: URL, init: RequestInit) => {
      const h = init.headers as Record<string, string>;
      delivered.push({ event: h['X-Bragi-Event'], deliveryId: h['X-Bragi-Delivery-Id'], body: init.body as string, sig: h['X-Bragi-Signature-256'], ts: h['X-Bragi-Timestamp'] });
      return new Response(null, { status: 200 });
    }) as typeof fetch,
  });
  assert.equal(copyOutcomes.length, 2);
  assert.deepEqual(delivered.map(d => d.event).sort(), ['copy.review_requested', 'copy.submitted']);
  for (const d of delivered) {
    assert.equal(verifyBragiWebhookSignature({ secret: SIGNING, timestampSec: d.ts, rawBody: d.body, signature: d.sig, nowSec: T0 / 1000 }), true);
  }
});

function runChild(body: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise(resolve => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', body], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => { stdout += d; });
    child.stderr.on('data', (d: Buffer) => { stderr += d; });
    child.on('exit', code => resolve({ code, stdout, stderr }));
  });
}

test('migrate v1→v2 (4): sequential and concurrent multi-process opens migrate idempotently once', async () => {
  const { stateDir, snapshot } = await createV1StateFile();
  const body = `
    import { openStore } from ${JSON.stringify(storeUrl)};
    const s = openStore({ stateDir: ${JSON.stringify(stateDir)}, workspaceKey: ${JSON.stringify(KEY)}, busyTimeoutMs: 10000 });
    const v = s.db.prepare("SELECT value FROM state.schema_meta WHERE key = 'schema_version'").get().value;
    s.close();
    console.log(v);
  `;
  const results = await Promise.all(Array.from({ length: 4 }, () => runChild(body)));
  for (const r of results) assert.deepEqual([r.code, r.stdout.trim()], [0, '2'], r.stderr);

  // Reopen again sequentially
  const s = openStore({ stateDir, workspaceKey: KEY });
  try {
    assert.deepEqual(dumpV1Tables(s), snapshot);
  } finally {
    s.close();
  }

  // Only one pre-migration backup file should have been created across all 5 opens
  const backups = readdirSync(stateDir).filter(f => f.startsWith(`${KEY}.state.v1-`) && f.endsWith('.sqlite'));
  assert.equal(backups.length, 1, `expected exactly 1 backup, found: ${backups.join(', ')}`);
});

test('migrate v1→v2 (5): unknown newer version (99) is rejected with STATE_SCHEMA_UNSUPPORTED and bytes untouched', async () => {
  const stateDir = path.join(await tmpdir('wle-v99-'), 'state');
  const s = openStore({ stateDir, workspaceKey: KEY });
  s.close();
  const stateFile = path.join(stateDir, `${KEY}.state.sqlite`);

  const raw = openRaw(stateFile);
  raw.exec(`PRAGMA journal_mode = DELETE`);
  raw.exec(`UPDATE schema_meta SET value = '99' WHERE key = 'schema_version'`);
  raw.close();

  const beforeBytes = await readFile(stateFile);
  const filesBefore = readdirSync(stateDir).sort();

  assert.throws(
    () => openStore({ stateDir, workspaceKey: KEY }),
    (e: unknown) => e instanceof StoreError && e.code === 'STATE_SCHEMA_UNSUPPORTED',
  );
  assert.deepEqual(await readFile(stateFile), beforeBytes, 'state.sqlite bytes must not change');
  assert.deepEqual(readdirSync(stateDir).filter(f => /^state\.v/.test(f)), [], 'no backup created on rejected version');
  assert.deepEqual(readdirSync(stateDir).filter(f => !f.endsWith('.index.lock')).sort(), filesBefore.filter(f => !f.endsWith('.index.lock')));

  // Direct stateVersion check too
  const ro = openRaw(stateFile);
  try {
    assert.throws(() => stateVersion(ro, KEY), (e: unknown) => e instanceof StoreError && e.code === 'STATE_SCHEMA_UNSUPPORTED');
  } finally {
    ro.close();
  }
});

test('migrate v1→v2 (6a): VACUUM INTO creates one valid v1 backup before migration and handles filename collisions', async () => {
  const { stateDir, stateFile, snapshot } = await createV1StateFile();

  // Pre-create a colliding filename for a fixed timestamp to verify suffix disambiguation
  const fixedNow = new Date('2026-12-12T12:34:56.789Z');
  const expectedBase = `${KEY}.state.v1-2026-12-12T12-34-56-789Z.sqlite`;
  const collidingPath = path.join(stateDir, expectedBase);
  writeFileSync(collidingPath, 'existing-backup-sentinel');

  const db = openRaw(stateFile);
  try {
    migrateState(db, KEY, { now: () => fixedNow });
  } finally {
    db.close();
  }

  // Original colliding file untouched
  assert.equal(readFileSync(collidingPath, 'utf8'), 'existing-backup-sentinel');

  // New suffixed backup created
  const suffixed = path.join(stateDir, `${KEY}.state.v1-2026-12-12T12-34-56-789Z-1.sqlite`);
  assert.ok(existsSync(suffixed), `expected suffixed backup ${suffixed}`);

  // Backup is a valid v1 SQLite database with all pre-migration data and no v2 tables
  const backupDb = openRaw(suffixed);
  try {
    const qc = (backupDb.prepare('PRAGMA quick_check').all() as { quick_check: string }[]).map(r => ({ ...r }));
    assert.deepEqual(qc, [{ quick_check: 'ok' }]);
    const v = (backupDb.prepare(`SELECT value FROM schema_meta WHERE key = 'schema_version'`).get() as { value: string }).value;
    assert.equal(v, '1');
    const tables = (backupDb.prepare(`SELECT name FROM sqlite_schema WHERE type = 'table'`).all() as { name: string }[]).map(r => r.name);
    assert.ok(!tables.includes('copy_snapshots'), 'v1 backup must not contain v2 tables');
    for (const table of V1_TABLES) {
      const rows = backupDb.prepare(`SELECT * FROM ${table} ORDER BY 1`).all().map(r => ({ ...r }));
      assert.deepEqual(rows, snapshot[table], `backup preserves ${table}`);
    }
  } finally {
    backupDb.close();
  }
});

test('migrate v1→v2 (6b): VACUUM INTO backup failure aborts migration and leaves v1 state.sqlite completely untouched', async () => {
  const { stateDir, stateFile, snapshot } = await createV1StateFile();
  const db = openRaw(stateFile);
  const prepare = db.prepare.bind(db);
  const failingDb = new Proxy(db, {
    get(target, key) {
      if (key === 'prepare') return (sql: string) => {
        if (/^VACUUM\s+INTO\b/i.test(sql)) {
          return {
            run(targetFile: string) {
              for (const s of ['', '-wal', '-shm', '-journal']) writeFileSync(`${targetFile}${s}`, 'partial');
              throw new Error('simulated disk full during backup');
            },
          };
        }
        return prepare(sql);
      };
      const value = Reflect.get(target, key) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as DatabaseSync;

  try {
    assert.throws(() => migrateState(failingDb, KEY), /simulated disk full during backup/);
  } finally {
    db.close();
  }

  // No partial backup or tmp files left behind
  assert.deepEqual(readdirSync(stateDir).filter(f => f.includes('.v1-') || f.includes('.tmp.sqlite') || f.endsWith('.migrate.lock')), []);

  // Original state.sqlite is still intact at v1 with all original rows
  const verify = openRaw(stateFile);
  try {
    assert.equal((verify.prepare(`SELECT value FROM schema_meta WHERE key = 'schema_version'`).get() as { value: string }).value, '1');
    const tables = (verify.prepare(`SELECT name FROM sqlite_schema WHERE type = 'table'`).all() as { name: string }[]).map(r => r.name);
    assert.ok(!tables.includes('copy_snapshots'));
    for (const table of V1_TABLES) {
      assert.deepEqual(verify.prepare(`SELECT * FROM ${table} ORDER BY 1`).all().map(r => ({ ...r })), snapshot[table]);
    }
  } finally {
    verify.close();
  }
});

test('migrate v1→v2 (6c): migration SQL failure rolls back transaction, leaves v1 intact, and preserves the v1 backup', async () => {
  const { stateDir, stateFile, snapshot } = await createV1StateFile();
  const db = openRaw(stateFile);
  const exec = db.exec.bind(db);
  const failingDb = new Proxy(db, {
    get(target, key) {
      if (key === 'exec') return (sql: string) => {
        if (sql.includes('CREATE TABLE copy_snapshots')) {
          // Execute a valid part then fail mid-migration to prove full transactional rollback
          exec('CREATE TABLE copy_partial_should_rollback (id INTEGER PRIMARY KEY) STRICT');
          throw new Error('simulated migration SQL error');
        }
        return exec(sql);
      };
      const value = Reflect.get(target, key) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as DatabaseSync;

  try {
    assert.throws(() => migrateState(failingDb, KEY), /simulated migration SQL error/);
  } finally {
    db.close();
  }

  // Backup exists and is valid v1
  const backups = readdirSync(stateDir).filter(f => f.startsWith(`${KEY}.state.v1-`) && f.endsWith('.sqlite'));
  assert.equal(backups.length, 1);

  // Original state.sqlite is still intact at v1 without the partial table
  const verify = openRaw(stateFile);
  try {
    assert.equal((verify.prepare(`SELECT value FROM schema_meta WHERE key = 'schema_version'`).get() as { value: string }).value, '1');
    const tables = (verify.prepare(`SELECT name FROM sqlite_schema WHERE type = 'table'`).all() as { name: string }[]).map(r => r.name);
    assert.ok(!tables.includes('copy_partial_should_rollback'));
    assert.ok(!tables.includes('copy_snapshots'));
    for (const table of V1_TABLES) {
      assert.deepEqual(verify.prepare(`SELECT * FROM ${table} ORDER BY 1`).all().map(r => ({ ...r })), snapshot[table]);
    }
  } finally {
    verify.close();
  }
});

test('index v3: rebuildIndex drops and recreates copy_* index tables cleanly and sources.kind CHECK is unchanged', async t => {
  const stateDir = path.join(await tmpdir('wle-idx-v3-'), 'state');
  const store = openStore({ stateDir, workspaceKey: KEY });
  t.after(() => store.close());

  const mainTables = (store.db.prepare(`SELECT name FROM main.sqlite_schema WHERE type = 'table'`).all() as { name: string }[]).map(r => r.name);
  for (const tbl of ['copy_catalogs_index', 'copy_entries_index', 'copy_entries_fts', 'copy_entries_rowmap']) {
    assert.ok(mainTables.includes(tbl), `missing ${tbl}`);
  }
  // sources.kind CHECK still rejects copy adapter kinds
  assert.throws(
    () => store.db.prepare(`INSERT INTO sources (source_id, kind, source_uri, dialect_profile, capabilities_json, created_at, updated_at)
      VALUES ('src_0123456789abcdef', 'xcstrings', 'file:///x', 'plain', '{}', ?, ?)`).run(NOW, NOW),
    /CHECK/,
  );

  // Insert copy index rows then rebuildIndex() must cleanly drop and recreate all index tables
  store.db.prepare(`INSERT INTO copy_catalogs_index (catalog_id, source_key, adapter, file_rel, content_hash, git_sha, entry_count, meta_json, indexed_at)
    VALUES ('cat_0123456789abcdef', 'sample-app', 'xcstrings', 'Localizable.xcstrings', ?, 'sha1', 1, '{}', ?)`).run(sha256Hex('f'), NOW);
  store.db.prepare(`INSERT INTO copy_entries_index (entry_id, catalog_id, ord, path_json, label, group_id, entry_hash, byte_start, byte_end, line_start, locales_json, placeholders_json, meta_json, flags, search_text)
    VALUES ('ce_0123456789abcdef01234567', 'cat_0123456789abcdef', 0, '["strings","k"]', 'k', 'settings', ?, 0, 10, 1, '{}', '[]', '{}', 0, 'k')`).run(sha256Hex('e'));
  store.db.prepare(`INSERT INTO copy_entries_rowmap (fts_rowid, entry_id) VALUES (1, 'ce_0123456789abcdef01234567')`).run();
  store.db.prepare(`INSERT INTO copy_entries_fts (rowid, search_text) VALUES (1, '設定画面の文言')`).run();

  store.rebuildIndex();
  assert.equal((store.db.prepare('SELECT count(*) AS n FROM copy_catalogs_index').get() as { n: number }).n, 0);
  assert.equal((store.db.prepare('SELECT count(*) AS n FROM copy_entries_index').get() as { n: number }).n, 0);
  assert.equal((store.db.prepare(`SELECT value FROM schema_meta WHERE key = 'schema_version'`).get() as { value: string }).value, '3');
});

test('migrate v1→v2 (7): concurrent direct migrateState across multiple processes serializes via migration lock and creates exactly 1 backup', async () => {
  const { stateDir, stateFile, snapshot } = await createV1StateFile();
  const migrateUrl = pathToFileURL(path.resolve(import.meta.dirname, '../src/migrate.ts')).href;
  const gateFile = path.join(stateDir, 'go.flag');
  const body = `
    import { existsSync } from 'node:fs';
    import { loadSqlite } from ${JSON.stringify(storeUrl)};
    import { migrateState } from ${JSON.stringify(migrateUrl)};
    const { DatabaseSync } = loadSqlite();
    const db = new DatabaseSync(${JSON.stringify(stateFile)});
    db.exec('PRAGMA busy_timeout = 10000');
    while (!existsSync(${JSON.stringify(gateFile)})) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
    migrateState(db, ${JSON.stringify(KEY)});
    const v = db.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get().value;
    db.close();
    console.log(v);
  `;
  const children = Array.from({ length: 4 }, () => runChild(body));
  // Let all 4 children spin up and park on the gate so they race directly on migrateState().
  await new Promise(r => setTimeout(r, 200));
  writeFileSync(gateFile, 'go');
  const results = await Promise.all(children);
  for (const r of results) assert.deepEqual([r.code, r.stdout.trim()], [0, '2'], r.stderr);

  const backups = readdirSync(stateDir).filter(f => f.startsWith(`${KEY}.state.v1-`) && f.endsWith('.sqlite'));
  assert.equal(backups.length, 1, `expected deterministically 1 backup across concurrent direct migrateState calls, got: ${backups.join(', ')}`);
  assert.deepEqual(readdirSync(stateDir).filter(f => f.endsWith('.migrate.lock') || f.includes('.tmp.sqlite')), []);

  const verify = openRaw(stateFile);
  try {
    for (const table of V1_TABLES) {
      assert.deepEqual(verify.prepare(`SELECT * FROM ${table} ORDER BY 1`).all().map(r => ({ ...r })), snapshot[table]);
    }
  } finally {
    verify.close();
  }
});

test('migrate v1→v2 (7b): stale migration lock from a dead process is reclaimed and cleaned up', async () => {
  const { stateDir, stateFile } = await createV1StateFile();
  const lockFile = `${stateFile}.migrate.lock`;
  // Write a stale lock owned by a non-existent PID with old timestamp
  writeFileSync(lockFile, JSON.stringify({ pid: 999999999, createdAt: Date.now() - 120_000 }));

  const db = openRaw(stateFile);
  try {
    migrateState(db, KEY, { staleLockMs: 1000 });
    assert.equal((db.prepare(`SELECT value FROM schema_meta WHERE key = 'schema_version'`).get() as { value: string }).value, '2');
  } finally {
    db.close();
  }
  assert.equal(existsSync(lockFile), false, 'lock file removed after migration');
});

test('migrate v1→v2 (7c): live migration lock held past lockTimeoutMs throws STORE_BUSY without touching lock or v1 DB', async () => {
  const { stateFile } = await createV1StateFile();
  const lockFile = `${stateFile}.migrate.lock`;
  const lockContent = JSON.stringify({ pid: process.pid, createdAt: Date.now() });
  writeFileSync(lockFile, lockContent);

  const db = openRaw(stateFile);
  try {
    assert.throws(
      () => migrateState(db, KEY, { lockTimeoutMs: 40, staleLockMs: 60_000 }),
      (e: unknown) => e instanceof StoreError && e.code === 'STORE_BUSY',
    );
    assert.equal((db.prepare(`SELECT value FROM schema_meta WHERE key = 'schema_version'`).get() as { value: string }).value, '1');
  } finally {
    db.close();
  }
  assert.equal(readFileSync(lockFile, 'utf8'), lockContent, 'live lock file must not be removed by waiter');
});

test('migrate v1→v2 (8): VACUUM INTO writes to a unique tmp and links atomically, never deleting a colliding target backup', async () => {
  const { stateDir, stateFile, snapshot } = await createV1StateFile();
  const fixedNow = new Date('2026-12-12T12:34:56.789Z');
  const baseName = `${KEY}.state.v1-2026-12-12T12-34-56-789Z.sqlite`;
  const racedName = `${KEY}.state.v1-2026-12-12T12-34-56-789Z-1.sqlite`;
  const finalName = `${KEY}.state.v1-2026-12-12T12-34-56-789Z-2.sqlite`;
  const basePath = path.join(stateDir, baseName);
  const racedPath = path.join(stateDir, racedName);
  const finalPath = path.join(stateDir, finalName);

  writeFileSync(basePath, 'pre-existing-backup-must-survive');

  const db = openRaw(stateFile);
  const prepare = db.prepare.bind(db);
  let vacuumArg = '';
  const racingDb = new Proxy(db, {
    get(target, key) {
      if (key === 'prepare') return (sql: string) => {
        if (/^VACUUM\s+INTO\b/i.test(sql)) {
          const stmt = prepare(sql);
          return {
            run(arg: string) {
              vacuumArg = arg;
              // Simulate another process creating -1.sqlite right as VACUUM INTO executes
              writeFileSync(racedPath, 'raced-winner-backup-must-survive');
              return stmt.run(arg);
            },
          };
        }
        return prepare(sql);
      };
      const value = Reflect.get(target, key) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as DatabaseSync;

  try {
    migrateState(racingDb, KEY, { now: () => fixedNow });
  } finally {
    db.close();
  }

  assert.notEqual(vacuumArg, basePath, 'VACUUM INTO must write to a unique temp path, not final target');
  assert.notEqual(vacuumArg, racedPath, 'VACUUM INTO must write to a unique temp path, not raced target');
  assert.equal(readFileSync(basePath, 'utf8'), 'pre-existing-backup-must-survive', 'pre-existing backup untouched');
  assert.equal(readFileSync(racedPath, 'utf8'), 'raced-winner-backup-must-survive', 'raced backup must never be deleted');
  assert.ok(existsSync(finalPath), `new backup published at ${finalPath}`);
  assert.deepEqual(readdirSync(stateDir).filter(f => f.includes('.tmp.sqlite')), [], 'tmp file cleaned up');

  const backupDb = openRaw(finalPath);
  try {
    assert.equal((backupDb.prepare(`SELECT value FROM schema_meta WHERE key = 'schema_version'`).get() as { value: string }).value, '1');
    for (const table of V1_TABLES) {
      assert.deepEqual(backupDb.prepare(`SELECT * FROM ${table} ORDER BY 1`).all().map(r => ({ ...r })), snapshot[table]);
    }
  } finally {
    backupDb.close();
  }
});

test('migrate v1→v2 (9): two workspaces sharing one stateDir produce distinct stem-prefixed backups', async () => {
  const keyA = '1'.repeat(32);
  const keyB = '2'.repeat(32);
  const stateDir = path.join(await tmpdir('wle-shared-dir-'), 'state');
  await mkdir(stateDir, { recursive: true });
  const fixedNow = new Date('2026-12-12T12:34:56.789Z');

  for (const key of [keyA, keyB]) {
    const file = path.join(stateDir, `${key}.state.sqlite`);
    const db = openRaw(file);
    db.exec(STATE_MIGRATIONS[0]!);
    const put = db.prepare('INSERT INTO schema_meta (key, value) VALUES (?, ?)');
    put.run('schema_version', '1');
    put.run('kind', 'state');
    put.run('workspace_key', key);
    migrateState(db, key, { now: () => fixedNow });
    db.close();
  }

  const backupA = path.join(stateDir, `${keyA}.state.v1-2026-12-12T12-34-56-789Z.sqlite`);
  const backupB = path.join(stateDir, `${keyB}.state.v1-2026-12-12T12-34-56-789Z.sqlite`);
  assert.ok(existsSync(backupA), `missing workspace A backup ${backupA}`);
  assert.ok(existsSync(backupB), `missing workspace B backup ${backupB}`);

  for (const [backup, expectedKey] of [[backupA, keyA], [backupB, keyB]] as const) {
    const b = openRaw(backup);
    try {
      assert.equal((b.prepare(`SELECT value FROM schema_meta WHERE key = 'workspace_key'`).get() as { value: string }).value, expectedKey);
    } finally {
      b.close();
    }
  }
});

test('migrate lock (10): Windows transient EPERM/EBUSY/EACCES retries and succeeds; timeout yields STORE_BUSY; POSIX EPERM fails fast', async () => {
  const dir = await tmpdir('wle-win-lock-');
  const file = path.join(dir, `${KEY}.state.sqlite`);
  const makeErr = (code: string) => Object.assign(new Error(`${code}: open`), { code });

  // 1. Windows transient EPERM -> EBUSY -> EACCES recovers on the 4th attempt and cleans up lock file.
  const transientCodes = ['EPERM', 'EBUSY', 'EACCES'];
  const sleeps: number[] = [];
  let attempts = 0;
  let workCalls = 0;
  const res = withMigrationLock(
    file,
    () => {
      workCalls++;
      assert.ok(existsSync(`${file}.migrate.lock`), 'lock file must exist while work runs');
      return 'ok';
    },
    { lockTimeoutMs: 5_000 },
    {
      platform: 'win32',
      sleep: (ms) => { sleeps.push(ms); },
      openLock: (lockPath) => {
        const idx = attempts++;
        if (idx < transientCodes.length) throw makeErr(transientCodes[idx]!);
        return openSync(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
      },
    },
  );
  assert.equal(res, 'ok');
  assert.equal(workCalls, 1);
  assert.equal(attempts, 4);
  assert.deepEqual(sleeps, [5, 10, 15]);
  assert.equal(existsSync(`${file}.migrate.lock`), false, 'lock file removed after work');

  // 2. Windows persistent EPERM past lockTimeoutMs throws STORE_BUSY preserving the EPERM cause.
  let busyAttempts = 0;
  assert.throws(
    () => withMigrationLock(
      file,
      () => 'never',
      { lockTimeoutMs: 15 },
      {
        platform: 'win32',
        openLock: () => {
          busyAttempts++;
          throw makeErr('EPERM');
        },
      },
    ),
    (err: unknown) => err instanceof StoreError && err.code === 'STORE_BUSY' && (err.cause as NodeJS.ErrnoException)?.code === 'EPERM',
  );
  assert.ok(busyAttempts >= 2, `expected retries before deadline, got ${busyAttempts}`);

  // 3. POSIX (linux/darwin) EPERM is a real permission failure and must rethrow immediately without retrying.
  for (const plat of ['linux', 'darwin'] as const) {
    let posixAttempts = 0;
    const posixSleeps: number[] = [];
    assert.throws(
      () => withMigrationLock(
        file,
        () => 'never',
        { lockTimeoutMs: 5_000 },
        {
          platform: plat,
          sleep: (ms) => { posixSleeps.push(ms); },
          openLock: () => {
            posixAttempts++;
            throw makeErr('EPERM');
          },
        },
      ),
      (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'EPERM',
    );
    assert.equal(posixAttempts, 1, `${plat} must not retry EPERM`);
    assert.deepEqual(posixSleeps, [], `${plat} must not sleep on EPERM`);
  }
});
