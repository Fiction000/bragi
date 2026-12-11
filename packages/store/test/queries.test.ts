import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, rm, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  createLocalFsAdapter, createSyncEngine, folderCounts, indexPageSql, indexSearchSql, listIndexPage, openStore, queueCounts, searchIndex,
  type IndexPageQuery, type Store,
} from '../src/index.ts';
import { tmpdir } from './helpers.ts';

/** 120 files in three folders with distinct mtimes (two share one, to exercise the tie-break), indexed by a SyncEngine. */
async function indexed() {
  const root = await tmpdir('wle-q-');
  const vault = path.join(root, 'vault');
  const folders = ['', 'essays', 'essays/long'];
  for (const f of folders) await mkdir(path.join(vault, f), { recursive: true });
  const base = Date.UTC(2026, 0, 1) / 1000;
  for (let i = 0; i < 120; i++) {
    const rel = path.join(folders[i % 3], `doc-${i}.md`);
    await writeFile(path.join(vault, rel), `# ${i % 2 ? '記事' : 'Note'} ${i}\n\n本文 body-${i} 100% under_score "quoted" text.\n`);
    const t = base + (i === 7 ? 8 : i);
    await utimes(path.join(vault, rel), t, t);
  }
  const store = openStore({ stateDir: path.join(root, 'state'), workspaceKey: 'f'.repeat(32) });
  const adapter = createLocalFsAdapter({ rootPath: vault, dialectProfile: 'plain' });
  const engine = createSyncEngine({ store, sources: [{ adapter, source_uri: pathToFileURL(vault).href }], watch: false });
  await engine.start();
  await engine.reconciled;
  await engine.close();
  return { store, source_id: adapter.source_id, done: async () => { store.close(); await rm(root, { recursive: true, force: true }); } };
}

const plan = (store: Store, sql: string, params: Array<string | number>) =>
  (store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>).map(r => r.detail).join('\n');

test('every list order walks a composite index and never sorts in a temporary B-tree', async () => {
  const w = await indexed();
  try {
    const cases: Array<[Omit<IndexPageQuery, 'source_id'>, string]> = [
      [{}, 'documents_by_updated'],
      [{ queue: 'author' }, 'documents_by_queue_updated'],
      [{ queue: 'author', order: 'name_asc' }, 'documents_by_queue_name'],
      [{ order: 'name_asc' }, 'documents_by_name_rank'],
      [{ folder: 'essays' }, 'documents_by_folder'],
      [{ queue: 'author', stage: 'writing' }, 'documents_by_queue_updated'],
    ];
    for (const [q, index] of cases) {
      const first = indexPageSql({ source_id: w.source_id, ...q });
      const page = listIndexPage(w.store, { source_id: w.source_id, ...q, limit: 5 });
      const next = indexPageSql({ source_id: w.source_id, ...q, limit: 5, cursor: page.next_cursor });
      for (const { sql, params } of [first, next]) {
        const detail = plan(w.store, sql, params);
        assert.match(detail, new RegExp(`USING INDEX ${index}\\b`), `${JSON.stringify(q)}:\n${detail}`);
        assert.doesNotMatch(detail, /TEMP B-TREE/, `${JSON.stringify(q)}:\n${detail}`);
      }
    }
    for (const query of ['a', 'ab', 'body-1']) {
      const detail = plan(w.store, indexSearchSql({ query, source_id: w.source_id })!.sql, indexSearchSql({ query, source_id: w.source_id })!.params);
      assert.match(detail, /USING INDEX documents_by_updated/, detail);
      assert.doesNotMatch(detail, /TEMP B-TREE/, detail);
    }
  } finally { await w.done(); }
});

test('keyset pages cover every live document exactly once, in order, also across a tie in updated_ms', async () => {
  const w = await indexed();
  try {
    for (const q of [{}, { order: 'name_asc' as const }, { queue: 'author' as const }, { folder: 'essays' }]) {
      const all = listIndexPage(w.store, { source_id: w.source_id, ...q, limit: 1000 }).rows;
      const paged = [];
      let cursor: string | null = null;
      do {
        const page = listIndexPage(w.store, { source_id: w.source_id, ...q, limit: 7, cursor });
        paged.push(...page.rows);
        cursor = page.next_cursor;
      } while (cursor);
      assert.deepEqual(paged.map(r => r.doc_id), all.map(r => r.doc_id), JSON.stringify(q));
      assert.equal(new Set(paged.map(r => r.doc_id)).size, paged.length);
    }
    const newest = listIndexPage(w.store, { source_id: w.source_id, limit: 3 }).rows.map(r => r.title);
    assert.deepEqual(newest, ['記事 119', 'Note 118', '記事 117']);
    assert.equal(listIndexPage(w.store, { source_id: w.source_id, folder: 'essays/long', limit: 1000 }).rows.length, 40);
    assert.throws(() => listIndexPage(w.store, { source_id: w.source_id, order: 'name_asc', cursor: listIndexPage(w.store, { source_id: w.source_id, limit: 1 }).next_cursor }), RangeError);
    assert.throws(() => listIndexPage(w.store, { source_id: w.source_id, limit: 0 }), RangeError);
  } finally { await w.done(); }
});

test('folder and queue counts come from folder_counts and agree with the documents', async () => {
  const w = await indexed();
  try {
    assert.deepEqual(folderCounts(w.store, w.source_id), [
      { folder: '', queue: 'author', n: 40 }, { folder: 'essays', queue: 'author', n: 40 }, { folder: 'essays/long', queue: 'author', n: 40 }]);
    assert.deepEqual(queueCounts(w.store, w.source_id), { author: 120, agents: 0, rest: 0, published: 0, archived: 0 });
    const detail = plan(w.store, 'SELECT folder, queue, n FROM folder_counts WHERE source_id = ? ORDER BY folder, queue', [w.source_id]);
    assert.doesNotMatch(detail, /TEMP B-TREE|SCAN/, detail);
  } finally { await w.done(); }
});

test('search: one or two characters match title, folder and slug; three and up also the body; typed punctuation never breaks a query', async () => {
  const w = await indexed();
  try {
    assert.equal(searchIndex(w.store, { query: '記', limit: 1000 }).length, 60, '1 character: titles');
    assert.equal(searchIndex(w.store, { query: '記事', limit: 1000 }).length, 60, '2 characters: titles');
    assert.equal(searchIndex(w.store, { query: 'NO', limit: 1000 }).length, 60, 'case-insensitive');
    assert.equal(searchIndex(w.store, { query: 'long', limit: 1000 }).length, 40, 'folder names are searched');
    assert.equal(searchIndex(w.store, { query: 'body-11', limit: 1000 }).length, 11, 'body text through trigrams: body-11 and body-110..119');
    assert.equal(searchIndex(w.store, { query: '本文 body-42', limit: 1000 }).length, 1);
    assert.equal(searchIndex(w.store, { query: '%', limit: 1000 }).length, 0, '% is a character, not a wildcard (no title has one)');
    assert.equal(searchIndex(w.store, { query: '_', limit: 1000 }).length, 0, '_ is a character, not a wildcard');
    assert.equal(searchIndex(w.store, { query: '100%', limit: 1000 }).length, 120, 'a body with "100%" is found');
    assert.equal(searchIndex(w.store, { query: '"quoted"', limit: 1000 }).length, 120);
    for (const query of ['"', '""', "'", '"unclosed', 'a"b"c', 'NEAR(x y)', 'title:Note', '*', '^Note', '(((', ')', 'AND', 'body OR', '-x', 'x\\y', '\0nul', '；全角！', '🙂🙂🙂']) {
      assert.doesNotThrow(() => searchIndex(w.store, { query }), query);
    }
    assert.equal(searchIndex(w.store, { query: 'title:Note', limit: 1000 }).length, 0, 'a column filter typed as text is matched as text');
    assert.deepEqual(searchIndex(w.store, { query: '   ' }), []);
    assert.equal(searchIndex(w.store, { query: '\u2469\u0030', limit: 1000 }).length, 120, 'two characters that NFKC makes three (\u2469 is 10) reach the body');
    const hits = searchIndex(w.store, { query: 'body-11', limit: 2 });
    assert.deepEqual(hits.map(h => h.title), ['記事 119', 'Note 118'], 'newest first');
    // Folder and queue are filtered in SQL, before the limit; offset gives the next page in the same order.
    const inLong = searchIndex(w.store, { query: '記', limit: 1000, folder: 'essays/long' });
    assert.ok(inLong.length > 0 && inLong.every(h => h.folder === 'essays/long'));
    assert.deepEqual(searchIndex(w.store, { query: '記', limit: 1, folder: 'essays/long' }).map(h => h.folder), ['essays/long'], 'one row and in the folder, however many newer rows are elsewhere');
    const queue = searchIndex(w.store, { query: '記', limit: 1000 })[0].queue;
    assert.ok(searchIndex(w.store, { query: '記', limit: 1000, queue }).every(h => h.queue === queue));
    assert.equal(searchIndex(w.store, { query: '記', limit: 1000, queue: queue === 'archived' ? 'published' : 'archived' }).length, 0, 'a queue nobody is in has no hits');
    const all = searchIndex(w.store, { query: '記', limit: 1000 }).map(h => h.doc_id);
    const paged = [...searchIndex(w.store, { query: '記', limit: 25 }), ...searchIndex(w.store, { query: '記', limit: 25, offset: 25 }), ...searchIndex(w.store, { query: '記', limit: 25, offset: 50 })].map(h => h.doc_id);
    assert.deepEqual(paged, all);
    assert.throws(() => searchIndex(w.store, { query: '記', offset: -1 }), RangeError);
  } finally { await w.done(); }
});
