import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { generateDocId, generateUlid, normalizeSearchText, openStore, pathKeyFor, sha256Hex, sourceIdFor, type Store } from '../src/index.ts';
import { tmpdir } from './helpers.ts';

const NOW = '2026-12-11T00:00:00.000Z';

async function freshStore(): Promise<Store> {
  return openStore({ stateDir: path.join(await tmpdir(), 'state'), workspaceKey: 'b'.repeat(32) });
}

function addSource(s: Store, uri = 'file:///vault') {
  const source_id = sourceIdFor(uri);
  s.db.prepare(`INSERT INTO sources (source_id, kind, source_uri, root_realpath, dialect_profile, capabilities_json, created_at, updated_at)
    VALUES (?, 'local_fs', ?, '/vault', 'plain', '{}', ?, ?)`).run(source_id, uri, NOW, NOW);
  return source_id;
}

function addDoc(s: Store, source_id: string, rel: string, over: Record<string, string | number | null> = {}) {
  const row: Record<string, string | number | null> = {
    doc_id: generateDocId(), source_id, relative_path: rel, path_key: pathKeyFor(rel), dialect_profile: 'plain', title: rel,
    content_hash: sha256Hex(rel), byte_size: 10, mtime_ns: 1, enc_bom: 0, enc_eol: 'lf', frontmatter_json: '{}', folder: '',
    updated_ms: 1, indexed_at: NOW, search_text: normalizeSearchText(rel), ...over,
  };
  const cols = Object.keys(row);
  s.db.prepare(`INSERT INTO documents (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...Object.values(row));
  return row.doc_id as string;
}

const names = (s: Store, schema: 'main' | 'state', type: string) =>
  (s.db.prepare(`SELECT name FROM ${schema}.sqlite_schema WHERE type = ? AND name NOT LIKE 'sqlite_%' ORDER BY name`).all(type) as { name: string }[]).map(r => r.name);

test('schema: every index and state table, index and trigger exists in its own file; titles_fts is gone', async () => {
  const s = await freshStore();
  const mainTables = names(s, 'main', 'table');
  for (const t of ['schema_meta', 'index_meta', 'sources', 'documents', 'folder_counts', 'documents_fts', 'documents_rowmap', 'ast_nodes', 'sync_state', 'decisions_index']) assert.ok(mainTables.includes(t), t);
  assert.ok(!mainTables.some(t => t.startsWith('titles_fts')));
  assert.deepEqual(names(s, 'state', 'table').filter(t => !t.startsWith('sqlite_')),
    ['copy_change_sets', 'copy_changes', 'copy_edit_events', 'copy_entry_meta', 'copy_shots', 'copy_snapshots', 'doc_aliases', 'doc_links', 'import_records', 'proposals', 'review_results', 'schema_meta', 'user_edit_events', 'webhook_endpoints', 'webhook_outbox']);
  assert.deepEqual(names(s, 'state', 'index'), ['aliases_by_doc', 'copy_edits_by_catalog', 'copy_one_draft', 'copy_snapshots_by_catalog', 'edits_by_doc', 'imports_by_origin', 'outbox_due', 'proposals_pending']);
  assert.deepEqual(names(s, 'state', 'trigger'), ['copy_change_sets_transition', 'proposals_transition']);
  for (const i of ['documents_by_updated', 'documents_by_folder', 'documents_by_queue_updated', 'documents_by_queue_name', 'documents_by_name_rank', 'documents_by_hash', 'documents_by_inode', 'documents_by_ext']) {
    assert.ok(names(s, 'main', 'index').includes(i), i);
  }
  const syncCols = (s.db.prepare(`SELECT name FROM pragma_table_info('sync_state')`).all() as { name: string }[]).map(r => r.name);
  assert.ok(!syncCols.includes('mtime_ns') && !syncCols.includes('size') && !syncCols.includes('content_hash'));
  s.close();
});

test('schema: STRICT types, CHECK and UNIQUE constraints refuse bad rows', async () => {
  const s = await freshStore();
  const src = addSource(s);
  addDoc(s, src, 'notes/a.md');
  const refuses = (over: Record<string, string | number | null>, rel = `x/${Math.random()}.md`) => assert.throws(() => addDoc(s, src, rel, over));
  refuses({ byte_size: 'ten' });                  // STRICT: text into INTEGER
  refuses({ queue: 'inbox' });
  refuses({ finished: 2 });
  refuses({ edited: -1 });
  refuses({ archived: 3 });
  refuses({ open_decisions: -1 });
  refuses({ word_count: -5 });
  refuses({ content_hash: 'short' });
  refuses({ doc_id: 'nope_123' });
  refuses({ enc_eol: 'cr' });
  assert.throws(() => addDoc(s, src, 'Notes/A.md', { path_key: pathKeyFor('notes/a.md') }), /UNIQUE/);
  const got = s.db.prepare(`SELECT queue, finished, edited, archived, word_count, placeholders_json, summary, name_rank FROM documents`).get();
  assert.deepEqual({ ...got }, { queue: 'author', finished: 0, edited: 0, archived: 0, word_count: 0, placeholders_json: '[]', summary: '', name_rank: 0 });
  assert.throws(() => s.db.prepare(`INSERT INTO folder_counts VALUES (?, 'notes', 'author', -1)`).run(src), /CHECK/);
  assert.throws(() => s.db.prepare(`INSERT INTO folder_counts VALUES (?, 'notes', 'later', 1)`).run(src), /CHECK/);
  s.close();
});

function addProposal(s: Store, status = 'pending') {
  const id = generateUlid('pt_');
  s.db.prepare(`INSERT INTO state.proposals (proposal_id, kind, canonical, doc_id, base_hash, expected_before, replacement, rationale, category,
    author_agent, idempotency_key, request_hash, status, created_at, updated_at)
    VALUES (?, 'text_patch', 'sqlite', ?, ?, 'before', 'after', 'why', 'style', 'agent', ?, 'h', ?, ?, ?)`)
    .run(id, generateDocId(), sha256Hex('x'), id, status, NOW, NOW);
  return id;
}
const move = (s: Store, id: string, status: string) =>
  s.db.prepare(`UPDATE state.proposals SET status = ?, resolved_at = CASE WHEN ? IN ('accepted','rejected') THEN ? ELSE resolved_at END WHERE proposal_id = ?`).run(status, status, NOW, id);
const statusOf = (s: Store, id: string) => (s.db.prepare(`SELECT status FROM state.proposals WHERE proposal_id = ?`).get(id) as { status: string }).status;

test('schema: proposals_transition allows pending→stale→pending→accepted and aborts every illegal transition', async () => {
  const s = await freshStore();
  const ok = addProposal(s);
  for (const next of ['stale', 'pending', 'accepted']) { move(s, ok, next); assert.equal(statusOf(s, ok), next); }
  const illegal: Array<[string[], string]> = [[['accepted'], 'pending'], [['rejected'], 'accepted'], [['superseded'], 'pending'], [['stale'], 'accepted']];
  for (const [path, to] of illegal) {
    const id = addProposal(s);
    for (const step of path) move(s, id, step);
    assert.throws(() => move(s, id, to), /illegal proposal transition/, `${path.join('→')}→${to}`);
    assert.equal(statusOf(s, id), path.at(-1));
  }
  assert.throws(() => addProposal(s, 'accepted'), /CHECK/, 'accepted without resolved_at');
  s.close();
});

test('schema: FTS5 trigram finds Japanese inside words; contentless_delete removes and replaces rows', async () => {
  const s = await freshStore();
  const src = addSource(s);
  const doc = addDoc(s, src, 'a.md');
  s.db.prepare(`INSERT INTO documents_rowmap (fts_rowid, doc_id) VALUES (1, ?)`).run(doc);
  s.db.prepare(`INSERT INTO documents_fts (rowid, title, headings, body) VALUES (1, '取材メモ', '第一章', '今日の編集記録を残す')`).run();
  const hits = (q: string) => (s.db.prepare(`SELECT m.doc_id FROM documents_fts f JOIN documents_rowmap m ON m.fts_rowid = f.rowid WHERE documents_fts MATCH ?`).all(q) as { doc_id: string }[]).map(r => r.doc_id);
  assert.deepEqual(hits('"集記録"'), [doc]);
  assert.deepEqual(hits('title:"取材メ"'), [doc]);
  s.db.prepare(`INSERT OR REPLACE INTO documents_fts (rowid, title, headings, body) VALUES (1, '取材メモ', '第一章', '別の原稿に差し替えた')`).run();
  assert.deepEqual(hits('"集記録"'), []);
  assert.deepEqual(hits('"差し替"'), [doc]);
  s.db.prepare(`DELETE FROM documents_fts WHERE rowid = 1`).run();
  assert.deepEqual(hits('"差し替"'), []);
  s.close();
});

test('schema: search_text LIKE finds 1–2 character Japanese terms in the middle of a word', async () => {
  const s = await freshStore();
  const src = addSource(s);
  const doc = addDoc(s, src, 'logs/edit.md', { title: '編集記録', search_text: normalizeSearchText('編集記録 logs edit') });
  addDoc(s, src, 'other.md', { title: '別件', search_text: normalizeSearchText('別件 other') });
  const like = (q: string) => (s.db.prepare(`SELECT doc_id FROM documents WHERE search_text LIKE '%' || ? || '%'`).all(normalizeSearchText(q)) as { doc_id: string }[]).map(r => r.doc_id);
  assert.deepEqual(like('記録'), [doc]);
  assert.deepEqual(like('録'), [doc]);
  assert.deepEqual(like('ＬＯＧＳ'), [doc]);
  s.close();
});

test('schema: list queries use the composite indexes (EXPLAIN QUERY PLAN)', async () => {
  const s = await freshStore();
  const plan = (sql: string) => (s.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map(r => r.detail).join(' | ');
  const cases: Array<[string, string]> = [
    [`SELECT doc_id FROM documents WHERE source_id = 'src_x' AND deleted_at IS NULL ORDER BY updated_ms DESC LIMIT 50`, 'documents_by_updated'],
    [`SELECT doc_id FROM documents WHERE source_id = 'src_x' AND deleted_at IS NULL AND folder = 'a' ORDER BY updated_ms DESC LIMIT 50`, 'documents_by_folder'],
    [`SELECT doc_id FROM documents WHERE source_id = 'src_x' AND deleted_at IS NULL AND queue = 'author' ORDER BY updated_ms DESC LIMIT 50`, 'documents_by_queue_updated'],
    [`SELECT doc_id FROM documents WHERE source_id = 'src_x' AND deleted_at IS NULL AND queue = 'author' ORDER BY name_rank LIMIT 50`, 'documents_by_queue_name'],
    [`SELECT doc_id FROM documents WHERE source_id = 'src_x' AND deleted_at IS NULL ORDER BY name_rank LIMIT 50`, 'documents_by_name_rank'],
    [`SELECT doc_id FROM documents WHERE content_hash = 'h'`, 'documents_by_hash'],
    [`SELECT doc_id FROM documents WHERE inode_dev = 1 AND inode_ino = 2`, 'documents_by_inode'],
    [`SELECT doc_id FROM documents WHERE external_id = 'guid'`, 'documents_by_ext'],
  ];
  for (const [sql, index] of cases) {
    const p = plan(sql);
    assert.match(p, new RegExp(`USING (COVERING )?INDEX ${index}\\b`), `${index}: ${p}`);
    assert.doesNotMatch(p, /USE TEMP B-TREE FOR ORDER BY/, `${index} sorts in memory: ${p}`);
  }
  s.close();
});

test('schema: folder_counts is keyed per source/folder/queue and goes away with its source', async () => {
  const s = await freshStore();
  const src = addSource(s);
  const up = s.db.prepare(`INSERT INTO folder_counts (source_id, folder, queue, n) VALUES (?, ?, ?, ?)
    ON CONFLICT (source_id, folder, queue) DO UPDATE SET n = excluded.n`);
  up.run(src, 'notes', 'author', 3);
  up.run(src, 'notes', 'author', 4);
  up.run(src, 'notes', 'published', 1);
  assert.deepEqual(s.db.prepare(`SELECT queue, n FROM folder_counts ORDER BY queue`).all().map(r => ({ ...r })), [{ queue: 'author', n: 4 }, { queue: 'published', n: 1 }]);
  s.db.prepare(`DELETE FROM sources WHERE source_id = ?`).run(src);
  assert.equal((s.db.prepare(`SELECT count(*) AS n FROM folder_counts`).get() as { n: number }).n, 0);
  s.close();
});

test('schema: index_version starts at 0 and only goes up', async () => {
  const s = await freshStore();
  assert.equal(s.getIndexVersion(), 0);
  assert.deepEqual([s.bumpIndexVersion(), s.bumpIndexVersion(), s.getIndexVersion()], [1, 2, 2]);
  assert.throws(() => s.db.prepare(`INSERT INTO index_meta (id, version) VALUES (2, 0)`).run(), /CHECK/);
  s.close();
});
