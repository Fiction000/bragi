import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, open, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  createLocalFsAdapter, createSyncEngine, folderCounts, listIndexPage, openStore, searchIndex, sha256Hex, slugForPath, SyncEngineClosedError,
  type DialectProfile, type DocumentChange, type FileDelta, type SourceAdapter, type Store, type SyncEngineHandle,
} from '../src/index.ts';
import { tmpdir, treeHashes } from './helpers.ts';

const KEY = 'e'.repeat(32);

interface Probe { reads: string[]; waiting: number; lists: number; listHold: Promise<void> | null; unsubscribed: number; emit: (deltas: FileDelta[]) => void; hold: Promise<void> | null }

/** The Local FS adapter with its reads counted, its watcher replaced by `probe.emit`, and reads optionally held. */
function probed(inner: SourceAdapter): { adapter: SourceAdapter; probe: Probe } {
  const probe: Probe = { reads: [], waiting: 0, lists: 0, listHold: null, unsubscribed: 0, emit: () => { throw new Error('not watching'); }, hold: null };
  const adapter: SourceAdapter = {
    source_id: inner.source_id, kind: inner.kind, capabilities: inner.capabilities,
    list: async (...a) => { probe.lists++; const page = await inner.list(...a); if (probe.listHold) await probe.listHold; return page; },
    read: async rel => { if (probe.hold) { probe.waiting++; await probe.hold; } probe.reads.push(rel); return inner.read(rel); },
    write_atomic: (...a) => inner.write_atomic(...a),
    watch_or_sync: async onDelta => { probe.emit = onDelta; return async () => { probe.unsubscribed++; }; },
  };
  return { adapter, probe };
}

async function setup(files: Record<string, string>, { dialect = 'plain' as DialectProfile, stateDir, caseInsensitive }: { dialect?: DialectProfile; stateDir?: string; caseInsensitive?: boolean } = {}) {
  const root = await tmpdir('wle-sync-');
  const vault = path.join(root, 'vault');
  await mkdir(vault);
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(vault, rel)), { recursive: true });
    await writeFile(path.join(vault, rel), text);
  }
  const state = stateDir ?? path.join(root, 'state');
  const store = openStore({ stateDir: state, workspaceKey: KEY });
  const inner = createLocalFsAdapter({ rootPath: vault, dialectProfile: dialect, caseInsensitivePaths: caseInsensitive });
  const { adapter, probe } = probed(inner);
  const engines: SyncEngineHandle[] = [];
  const engine = (opts: { batchSize?: number; watch?: boolean; s?: Store; onError?: (e: unknown) => void } = {}) => {
    const e = createSyncEngine({ store: opts.s ?? store, sources: [{ adapter, source_uri: pathToFileURL(vault).href, root_realpath: vault }], watch: opts.watch ?? true, batchSize: opts.batchSize, onError: opts.onError });
    engines.push(e);
    return e;
  };
  const done = async () => { for (const e of engines) await e.close(); store.close(); await rm(root, { recursive: true, force: true }); };
  return { root, vault, state, store, adapter, inner, probe, engine, done, source_id: adapter.source_id };
}

type Ws = Awaited<ReturnType<typeof setup>>;
const docs = (store: Store) => store.db.prepare(`SELECT doc_id, relative_path, title, content_hash, folder, summary, word_count, placeholders_json, slug, deleted_at, name_rank
  FROM documents ORDER BY relative_path`).all() as Array<Record<string, any>>;
const live = (store: Store) => docs(store).filter(d => d.deleted_at === null);
const idOf = (store: Store, rel: string) => docs(store).find(d => d.relative_path === rel)?.doc_id as string | undefined;
const countsByGroup = (store: Store, source_id: string) => store.db.prepare(`SELECT folder, queue, count(*) AS n FROM documents WHERE source_id = ? AND deleted_at IS NULL
  GROUP BY folder, queue ORDER BY folder, queue`).all(source_id).map(r => ({ folder: r.folder, queue: r.queue, n: Number(r.n) }));
/** Resolves when `check` holds, polling briefly; fails after `ms` so a missed event never hangs the run. */
async function until(check: () => boolean, ms = 5000) {
  const end = Date.now() + ms;
  while (!check()) { if (Date.now() > end) throw new Error('timed out waiting'); await new Promise(res => setTimeout(res, 5)); }
}
const started = async (w: Ws, opts?: Parameters<Ws['engine']>[0]) => { const e = w.engine(opts); await e.start(); await e.reconciled; return e; };
/** Moves a file's mtime by `s` seconds, so a write in the same clock tick still differs. */
const bump = async (file: string, s = 10) => { const st = await stat(file); await utimes(file, st.atime, new Date(st.mtimeMs + s * 1000)); };

test('the first reconcile indexes every file: title, folder, summary, words, placeholders, slug, search and counts; the sources are untouched', async () => {
  const w = await setup({
    'a.md': '---\ntitle: "Front Title"\n---\n# Heading A\n\nFirst **para** with [link](http://x) and 〔著者の確認〕.\n',
    'notes/b.md': '# 第2章\n\n本文です。english words here\n```\n# not a heading\n```\n',
    'notes/deep/c.md': 'no heading at all\n',
  });
  try {
    const before = await treeHashes(w.vault);
    const e = w.engine();
    await e.start();
    assert.deepEqual(await e.ready.then(r => r.documents), 0);
    const r = await e.reconciled;
    assert.equal(r.scanned, 3);
    assert.equal(r.hashed, 3);
    const rows = live(w.store);
    assert.deepEqual(rows.map(d => [d.relative_path, d.title, d.folder]), [
      ['a.md', 'Front Title', ''], ['notes/b.md', '第2章', 'notes'], ['notes/deep/c.md', 'c', 'notes/deep']]);
    const a = rows[0];
    assert.equal(a.content_hash, sha256Hex(await readFile(path.join(w.vault, 'a.md'))));
    assert.match(a.summary, /^First para with link and 〔著者の確認〕\.$/);
    assert.deepEqual(JSON.parse(a.placeholders_json), ['〔著者の確認〕']);
    assert.match(a.slug, /^a-[0-9a-f]{8}$/);
    assert.equal(rows[1].word_count, 2 + 5 + 3, 'Han and kana count one each, English runs one each');
    assert.deepEqual(folderCounts(w.store, w.source_id), countsByGroup(w.store, w.source_id));
    assert.equal(searchIndex(w.store, { query: 'english' }).length, 1, 'the body is searchable');
    assert.equal(searchIndex(w.store, { query: 'not a heading' }).length, 1, 'fenced code is body text');
    assert.ok(e.version() > 0);
    assert.deepEqual(await treeHashes(w.vault), before, 'no source file changed');
  } finally { await w.done(); }
});

test('a later reconcile hashes only files whose mtime or size changed; a touch is read once and then skipped; full rehashes all', async () => {
  const w = await setup({ 'a.md': '# A\n', 'b.md': '# B\n', 'c.md': '# C\n' });
  try {
    const e = await started(w, { watch: false });
    const v0 = e.version();
    assert.deepEqual((await e.reconcile()).hashed, 0, 'nothing changed: nothing is read');
    assert.equal(e.version(), v0, 'nothing written');
    await writeFile(path.join(w.vault, 'b.md'), '# B two\n');
    await bump(path.join(w.vault, 'b.md'));
    const changes: DocumentChange[] = [];
    e.onDocumentChanged(c => changes.push(c));
    assert.equal((await e.reconcile()).hashed, 1);
    assert.equal(live(w.store).find(d => d.relative_path === 'b.md')!.title, 'B two');
    assert.equal(changes.length, 1);
    assert.equal(changes[0].actor, 'external');
    assert.ok(e.version() > v0);
    // Same bytes, new mtime: read once to find nothing changed, then trusted again.
    await bump(path.join(w.vault, 'c.md'));
    const v1 = e.version();
    assert.equal((await e.reconcile()).hashed, 1);
    assert.equal(e.version(), v1, 'a touch changes nothing a list shows');
    assert.equal((await e.reconcile()).hashed, 0);
    assert.equal(changes.length, 1);
    const full = await e.reconcile({ full: true });
    assert.equal(full.hashed, 3);
    assert.equal(changes.length, 1, 'a full pass over unchanged files reports no document change');
  } finally { await w.done(); }
});

test('a file of the same size and a new mtime is rehashed (size alone is not trusted)', async () => {
  const w = await setup({ 'a.md': '# AAAA\n' });
  try {
    const e = await started(w, { watch: false });
    await writeFile(path.join(w.vault, 'a.md'), '# BBBB\n');
    await bump(path.join(w.vault, 'a.md'));
    assert.equal((await e.reconcile()).hashed, 1);
    assert.equal(live(w.store)[0].title, 'BBBB');
  } finally { await w.done(); }
});

test('a deleted file is soft-deleted (off lists, search and counts) and keeps its doc_id when it comes back', async () => {
  const w = await setup({ 'a.md': '# Alpha\n\nunique-body-word\n', 'b.md': '# B\n' });
  try {
    const e = await started(w, { watch: false });
    const id = idOf(w.store, 'a.md');
    await rm(path.join(w.vault, 'a.md'));
    await e.reconcile();
    const gone = docs(w.store).find(d => d.doc_id === id)!;
    assert.ok(gone.deleted_at, 'the row stays, marked deleted');
    assert.equal(searchIndex(w.store, { query: 'unique-body-word' }).length, 0);
    assert.equal(searchIndex(w.store, { query: 'al' }).length, 0);
    assert.equal(listIndexPage(w.store, { source_id: w.source_id }).rows.length, 1);
    assert.deepEqual(folderCounts(w.store, w.source_id), [{ folder: '', queue: 'author', n: 1 }]);
    await writeFile(path.join(w.vault, 'a.md'), '# Alpha again\n');
    await e.reconcile();
    assert.equal(idOf(w.store, 'a.md'), id);
    assert.equal(docs(w.store).find(d => d.doc_id === id)!.deleted_at, null);
    assert.deepEqual(folderCounts(w.store, w.source_id), [{ folder: '', queue: 'author', n: 2 }]);
  } finally { await w.done(); }
});

test('ADR-003: doc_id follows a moved file by content hash, an edited move by inode, and a Thymer note by its guid', async () => {
  const w = await setup({ 'Notes/a.md': '# A\nsame\n', 'Notes/b.md': '# B\n', 'Notes/g.md': '---\nguid: G-1\n---\n# G\n', 'Notes/x.md': '# X\n' }, { dialect: 'thymer' });
  try {
    const e = await started(w, { watch: false });
    const [a, b, g, x] = ['Notes/a.md', 'Notes/b.md', 'Notes/g.md', 'Notes/x.md'].map(r => idOf(w.store, r));
    const v = (r: string) => path.join(w.vault, r);
    await mkdir(v('Notes/moved'));
    // Copied and the original deleted: a new inode, so only the content hash ties them.
    await writeFile(v('Notes/moved/a2.md'), await readFile(v('Notes/a.md')));
    await rm(v('Notes/a.md'));
    await rename(v('Notes/b.md'), v('Notes/b2.md'));
    await writeFile(v('Notes/b2.md'), '# B edited while moving\n');
    // A copy with the same guid but new bytes and a new inode, the original removed.
    await writeFile(v('Notes/g2.md'), '---\nguid: G-1\n---\n# G edited\n');
    await rm(v('Notes/g.md'));
    // An unrelated file appears as another goes: a new document, the old one deleted.
    // Create y.md before unlinking x.md so Linux tmpfs/ext4 cannot recycle x.md's inode for y.md.
    await writeFile(v('Notes/y.md'), '# Y\n');
    await rm(v('Notes/x.md'));
    await e.reconcile();
    assert.equal(idOf(w.store, 'Notes/moved/a2.md'), a);
    assert.equal(idOf(w.store, 'Notes/b2.md'), b);
    assert.equal(idOf(w.store, 'Notes/g2.md'), g);
    assert.notEqual(idOf(w.store, 'Notes/y.md'), x);
    assert.ok(docs(w.store).find(d => d.doc_id === x)!.deleted_at);
    assert.equal(live(w.store).length, 4);
    assert.deepEqual(folderCounts(w.store, w.source_id), countsByGroup(w.store, w.source_id));
  } finally { await w.done(); }
});

/** The facts a list shows, keyed by path: what must match between an index kept up to date and one built from nothing. */
const facts = (store: Store) => {
  // name_rank is compared as a place in the order: only the order of the numbers means anything.
  const rows = live(store);
  const place = new Map([...rows].sort((x, y) => Number(x.name_rank) - Number(y.name_rank)).map((d, i) => [d.doc_id, i]));
  return Object.fromEntries(rows.map(d => [d.relative_path, [d.doc_id, d.title, d.content_hash, d.folder, d.summary, d.word_count, place.get(d.doc_id)]]));
};

for (const damage of ['deleted', 'corrupted'] as const) {
  test(`an index file ${damage} while closed is rebuilt from the sources with the same doc_ids, and no source file changes`, async () => {
    const w = await setup({ 'a.md': '# A\n', 'f/b.md': '# B\nbody\n', 'f/g/c.md': '# 第10章\n', 'd.md': '# 第2章\n' });
    try {
      const e = await started(w, { watch: false });
      const before = facts(w.store);
      const sources = await treeHashes(w.vault);
      await e.close();
      w.store.close();
      const file = path.join(w.state, `${KEY}.index.sqlite`);
      if (damage === 'deleted') await rm(file);
      else {
        // Garbage over the middle of the file: pages the header still points at.
        const size = (await stat(file)).size;
        const fh = await open(file, 'r+');
        await fh.write(Buffer.alloc(8192, 0xa5), 0, 8192, Math.floor(size / 2) - 4096);
        await fh.write(Buffer.alloc(100, 0x5a), 0, 100, 0);
        await fh.close();
      }
      const store = openStore({ stateDir: w.state, workspaceKey: KEY });
      try {
        assert.equal(store.indexRebuilt, true);
        const e2 = await started(w, { s: store, watch: false });
        assert.deepEqual(facts(store), before);
        assert.deepEqual(folderCounts(store, w.source_id), countsByGroup(store, w.source_id));
        await e2.close();
      } finally { store.close(); }
      assert.deepEqual(await treeHashes(w.vault), sources);
    } finally { await rm(w.root, { recursive: true, force: true }); }
  });
}

test('external create, edit, rename and delete while Bragi was closed: the reconciled index equals one built from nothing', async () => {
  const w = await setup({ 'a.md': '# A\n', 'b.md': '# B\n', 'c.md': '# C\n', 'sub/d.md': '# D\n' });
  try {
    const e = await started(w, { watch: false });
    await e.close();
    await writeFile(path.join(w.vault, 'new.md'), '# New\n');
    await writeFile(path.join(w.vault, 'a.md'), '# A edited, longer\n');
    await rename(path.join(w.vault, 'b.md'), path.join(w.vault, 'sub/b-renamed.md'));
    await rm(path.join(w.vault, 'c.md'));
    const sources = await treeHashes(w.vault);
    await started(w, { watch: false });
    const fresh = await setup({});
    try {
      await rm(fresh.vault, { recursive: true });
      const store = openStore({ stateDir: path.join(fresh.root, 'state2'), workspaceKey: KEY });
      try {
        const scratch = createSyncEngine({ store, sources: [{ adapter: w.inner, source_uri: pathToFileURL(w.vault).href }], watch: false });
        await scratch.start();
        await scratch.reconciled;
        await scratch.close();
        const strip = (f: Record<string, unknown[]>) => Object.fromEntries(Object.entries(f).map(([k, v]) => [k, v.slice(1)]));
        assert.deepEqual(strip(facts(w.store)), strip(facts(store)));
        assert.deepEqual(folderCounts(w.store, w.source_id), folderCounts(store, w.source_id));
      } finally { store.close(); }
    } finally { await fresh.done(); }
    assert.deepEqual(await treeHashes(w.vault), sources);
  } finally { await w.done(); }
});

test('watcher deltas: repeats of one path in a batch are read once, a rename moves the doc_id, a removal soft-deletes', async () => {
  const w = await setup({ 'a.md': '# A\n', 'b.md': '# B\n' });
  try {
    const e = await started(w);
    const id = idOf(w.store, 'a.md');
    const changed = new Promise<{ version: number; changed: string[] }>(res => { const off = e.onIndexChanged(ev => { off(); res(ev); }); });
    await writeFile(path.join(w.vault, 'a.md'), '# A2\n');
    await bump(path.join(w.vault, 'a.md'));
    const st = await w.inner.read('a.md');
    w.probe.reads.length = 0;
    const d: FileDelta = { source_id: w.source_id, relative_path: 'a.md', change: 'modified', stat: st.stat };
    w.probe.emit([d, d, d]);
    w.probe.emit([d]);
    const ev = await Promise.race([changed, new Promise<never>((_, rej) => setTimeout(() => rej(new Error('no index change')), 5000))]);
    assert.deepEqual(ev.changed, [id]);
    await e.reconcile();
    assert.deepEqual(w.probe.reads, ['a.md'], 'one read for four deltas of one path');
    await rename(path.join(w.vault, 'a.md'), path.join(w.vault, 'z.md'));
    const zs = await w.inner.read('z.md');
    w.probe.emit([{ source_id: w.source_id, relative_path: 'z.md', previous_path: 'a.md', change: 'renamed', stat: zs.stat }]);
    await rm(path.join(w.vault, 'b.md'));
    w.probe.emit([{ source_id: w.source_id, relative_path: 'b.md', change: 'removed' }]);
    // No reconcile: the deltas alone keep the counts (a reconcile would recount them from the documents).
    await until(() => live(w.store).length === 1 && idOf(w.store, 'z.md') !== undefined);
    assert.deepEqual(folderCounts(w.store, w.source_id), [{ folder: '', queue: 'author', n: 1 }]);
    await e.reconcile();
    assert.equal(idOf(w.store, 'z.md'), id);
    assert.deepEqual(live(w.store).map(r => r.relative_path), ['z.md']);
    assert.deepEqual(folderCounts(w.store, w.source_id), [{ folder: '', queue: 'author', n: 1 }]);
  } finally { await w.done(); }
});

test('an overflow delta lists the whole source again, so changes the OS dropped are still found', async () => {
  const w = await setup({ 'a.md': '# A\n' });
  try {
    const e = await started(w);
    const lists = w.probe.lists;
    await writeFile(path.join(w.vault, 'dropped.md'), '# Never announced\n');
    const changed = new Promise<void>(res => { const off = e.onIndexChanged(() => { off(); res(); }); });
    w.probe.emit([{ source_id: w.source_id, relative_path: 'a.md', change: 'modified' }, { source_id: w.source_id, relative_path: '', change: 'overflow' }]);
    await Promise.race([changed, new Promise<never>((_, rej) => setTimeout(() => rej(new Error('the dropped file was never found')), 5000))]);
    assert.ok(w.probe.lists > lists, 'the source was listed again');
    assert.deepEqual(live(w.store).map(r => r.relative_path), ['a.md', 'dropped.md']);
  } finally { await w.done(); }
});

test('refresh() indexes Bragi\'s own write at once; the OS event for the same write is then skipped without a read', async () => {
  const w = await setup({ 'a.md': '# A\n' });
  try {
    const e = await started(w);
    const before = await w.inner.read('a.md');
    const changes: DocumentChange[] = [];
    e.onDocumentChanged(c => changes.push(c));
    const written = await w.inner.write_atomic('a.md', new TextEncoder().encode('# A by Bragi\n'), before.content_hash, { actor: 'author' });
    const doc = await e.refresh({ source_id: w.source_id, relative_path: 'a.md', expected_hash: written.content_hash });
    assert.equal(doc.title, 'A by Bragi');
    assert.equal(doc.content_hash, written.content_hash);
    assert.deepEqual(changes.map(c => c.actor), ['bragi']);
    const v = e.version();
    w.probe.reads.length = 0;
    const st = (await w.inner.read('a.md')).stat;
    w.probe.emit([{ source_id: w.source_id, relative_path: 'a.md', change: 'modified', stat: st }]);
    await e.reconcile();
    assert.deepEqual(w.probe.reads, [], 'the echo of our own write is not read again');
    assert.equal(e.version(), v);
    assert.equal(changes.length, 1);
    const created = await w.inner.write_atomic('new.md', new TextEncoder().encode('# Created by Bragi\n'), null, { actor: 'author' });
    const fresh = await e.refresh({ source_id: w.source_id, relative_path: 'new.md', expected_hash: created.content_hash });
    assert.equal(fresh.title, 'Created by Bragi');
    assert.deepEqual(changes.map(c => [c.actor, c.before_hash]), [['bragi', before.content_hash], ['bragi', null]]);
    await assert.rejects(e.refresh({ source_id: w.source_id, relative_path: 'missing.md', expected_hash: written.content_hash }), { code: 'NOT_FOUND' });
    // A file that was indexed and is gone by the time it is read is taken off the lists, not left live.
    const newId = idOf(w.store, 'new.md');
    await rm(path.join(w.vault, 'new.md'));
    await assert.rejects(e.refresh({ source_id: w.source_id, relative_path: 'new.md', expected_hash: created.content_hash }), { code: 'NOT_FOUND' });
    assert.ok(docs(w.store).find(d => d.doc_id === newId)!.deleted_at);
    assert.deepEqual(folderCounts(w.store, w.source_id), [{ folder: '', queue: 'author', n: 1 }]);
  } finally { await w.done(); }
});

test('close() during a reconcile: it waits for the running step, nothing is written afterwards, and the watcher is unsubscribed', async () => {
  const files: Record<string, string> = {};
  for (let i = 0; i < 40; i++) files[`n${i}.md`] = `# N${i}\n`;
  const w = await setup(files);
  try {
    let release!: () => void;
    w.probe.hold = new Promise(res => { release = res; });
    const e = w.engine({ batchSize: 5 });
    await e.start();
    await until(() => w.probe.waiting > 0);
    const closing = e.close();
    let closedEarly = false;
    void closing.then(() => { closedEarly = true; });
    await new Promise(res => setTimeout(res, 30));
    assert.equal(closedEarly, false, 'close() waits for the step that is reading');
    release();
    await closing;
    await assert.rejects(e.reconciled, SyncEngineClosedError);
    assert.equal(w.probe.unsubscribed, 1);
    const v = w.store.getIndexVersion();
    w.probe.emit([{ source_id: w.source_id, relative_path: 'n1.md', change: 'modified' }]);
    await new Promise(res => setTimeout(res, 50));
    assert.equal(w.store.getIndexVersion(), v, 'nothing is written after close() returns');
    assert.equal(v, 0, 'the held reconcile stopped before its first write');
    await assert.rejects(e.reconcile(), SyncEngineClosedError);
    await assert.rejects(e.refresh({ source_id: w.source_id, relative_path: 'n1.md', expected_hash: '0'.repeat(64) }), SyncEngineClosedError);
  } finally { await w.done(); }
});

test('a delta arriving while a reconcile runs is applied after it, never dropped and never interleaved', async () => {
  const w = await setup({ 'a.md': '# A\n' });
  try {
    const e = await started(w);
    let release!: () => void;
    // The reconcile lists the old stat, then waits; the file changes and its delta arrives while it waits.
    w.probe.listHold = new Promise(res => { release = res; });
    const running = e.reconcile();
    await until(() => w.probe.lists >= 2);
    await writeFile(path.join(w.vault, 'a.md'), '# A late\n');
    await bump(path.join(w.vault, 'a.md'));
    w.probe.emit([{ source_id: w.source_id, relative_path: 'a.md', change: 'modified' }]);
    w.probe.listHold = null;
    release();
    assert.equal((await running).hashed, 0, 'the reconcile saw the old stat and read nothing');
    // No second reconcile: only the queued delta can bring the new title in.
    await until(() => live(w.store)[0].title === 'A late');
  } finally { await w.done(); }
});

test('the real watcher: a file written outside Bragi shows up in the index without a reconcile', async () => {
  const root = await tmpdir('wle-sync-watch-');
  const vault = path.join(root, 'vault');
  await mkdir(vault);
  const store = openStore({ stateDir: path.join(root, 'state'), workspaceKey: KEY });
  const adapter = createLocalFsAdapter({ rootPath: vault, dialectProfile: 'plain', watchDebounceMs: 30 });
  const e = createSyncEngine({ store, sources: [{ adapter, source_uri: pathToFileURL(vault).href }] });
  try {
    await e.start();
    await e.reconciled;
    const seen = new Promise<void>(res => { const off = e.onIndexChanged(() => { off(); res(); }); });
    await writeFile(path.join(vault, 'outside.md'), '# Outside\n');
    await seen;
    assert.deepEqual(live(store).map(r => r.title), ['Outside']);
  } finally {
    await e.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('name_rank follows Intl.Collator("ja", { numeric: true }), and a renamed title moves only as far as it must', async () => {
  const w = await setup({ '1.md': '# 第10章\n', '2.md': '# 第2章\n', '3.md': '# b\n', '4.md': '# A\n', '5.md': '# あ\n' });
  try {
    const e = await started(w, { watch: false });
    const order = () => listIndexPage(w.store, { source_id: w.source_id, order: 'name_asc' }).rows.map(r => r.title);
    const collator = new Intl.Collator('ja', { numeric: true });
    const expected = ['第10章', '第2章', 'b', 'A', 'あ'].sort(collator.compare);
    assert.deepEqual(order(), expected);
    await writeFile(path.join(w.vault, '3.md'), '# 第1章\n');
    await bump(path.join(w.vault, '3.md'));
    await e.reconcile();
    assert.deepEqual(order(), ['第1章', '第10章', '第2章', 'A', 'あ'].sort(collator.compare));
  } finally { await w.done(); }
});

test('re-indexing after FTS5 has merged its segments: rowids past 2^53 never break a write', async () => {
  const files: Record<string, string> = {};
  for (let i = 0; i < 1200; i++) files[`f${i % 12}/n${i}.md`] = `# N${i}\n\nbody ${i} ${'text '.repeat(20)}\n`;
  const w = await setup(files);
  try {
    const e = await started(w, { watch: false });
    // Every document is dropped from FTS5 and written again; deletes on a contentless_delete table report huge rowids.
    assert.equal((await e.reconcile({ full: true })).hashed, 1200);
    assert.equal((await e.reconcile({ full: true })).hashed, 1200);
    assert.equal(searchIndex(w.store, { query: 'body 1199', limit: 10 }).length, 1);
  } finally { await w.done(); }
});

/** Titles in name_asc order as a reader sees them, and the same titles as the collator orders them. */
function nameOrder(store: Store, source_id: string) {
  const titles = listIndexPage(store, { source_id: source_id as any, order: 'name_asc', limit: 1000 }).rows.map(r => r.title);
  return { seen: titles, want: [...titles].sort(new Intl.Collator('ja', { numeric: true }).compare) };
}

test('onIndexChanged: every listener, in every batch of a reconcile, sees name_asc already in its final order, and the last event carries the final version', async () => {
  const files: Record<string, string> = {};
  for (let i = 0; i < 30; i++) files[`n${String(i).padStart(2, '0')}.md`] = `# 第${30 - i}章\n`;
  const w = await setup(files);
  try {
    const e = w.engine({ batchSize: 4, watch: false });
    const wrong: unknown[] = [];
    let last = -1;
    e.onIndexChanged(ev => { last = ev.version; const o = nameOrder(w.store, w.source_id); if (JSON.stringify(o.seen) !== JSON.stringify(o.want)) wrong.push(o.seen); });
    await e.start();
    await e.reconciled;
    assert.deepEqual(wrong, []);
    assert.equal(last, e.version(), 'nothing changed the order after the last event');
    // One retitled file: the event that announces it already has it in its place.
    await writeFile(path.join(w.vault, 'n29.md'), '# 第99章\n');
    await bump(path.join(w.vault, 'n29.md'));
    await e.reconcile();
    assert.deepEqual(wrong, []);
    assert.equal(last, e.version());
    assert.equal(nameOrder(w.store, w.source_id).seen.at(-1), '第99章');
  } finally { await w.done(); }
});

test('an index whose name_rank does not follow the titles is put right by the next full listing, with a version bump', async () => {
  const w = await setup({ 'a.md': '# B\n', 'b.md': '# A\n' });
  try {
    const e = await started(w, { watch: false });
    w.store.db.exec('UPDATE documents SET name_rank = 0');
    const v = e.version();
    await e.reconcile();
    assert.deepEqual(nameOrder(w.store, w.source_id).seen, ['A', 'B']);
    assert.ok(e.version() > v);
  } finally { await w.done(); }
});

test('case-insensitive source: deltas for Foo.md and foo.md are one change (no UNIQUE error, counted once)', async () => {
  const w = await setup({ 'a.md': '# A\n' }, { caseInsensitive: true });
  try {
    const errors: unknown[] = [];
    const e = await started(w, { onError: err => errors.push(err) });
    await writeFile(path.join(w.vault, 'bar.md'), '# Bar\n');
    w.probe.emit([{ source_id: w.source_id, relative_path: 'Bar.md', change: 'added' }, { source_id: w.source_id, relative_path: 'bar.md', change: 'added' }]);
    await until(() => live(w.store).length === 2 || errors.length > 0);
    await e.reconcile();
    assert.deepEqual(errors, []);
    assert.deepEqual(live(w.store).map(r => r.relative_path), ['a.md', 'bar.md']);
    assert.deepEqual(folderCounts(w.store, w.source_id), [{ folder: '', queue: 'author', n: 2 }]);
  } finally { await w.done(); }
});

test('case-insensitive source: a case-only rename with the same bytes and stat updates the path, file name, slug and search text', async () => {
  const w = await setup({ 'Foo.md': '# Same\n' }, { caseInsensitive: true });
  try {
    const e = await started(w, { watch: false });
    const id = idOf(w.store, 'Foo.md');
    await rename(path.join(w.vault, 'Foo.md'), path.join(w.vault, 'tmp-name.md'));
    await rename(path.join(w.vault, 'tmp-name.md'), path.join(w.vault, 'foo.md'));
    await e.reconcile();
    const row = w.store.db.prepare('SELECT doc_id, relative_path, file_name, slug, search_text FROM documents WHERE deleted_at IS NULL').get() as Record<string, string>;
    assert.equal(row.doc_id, id);
    assert.equal(row.relative_path, 'foo.md');
    assert.equal(row.file_name, 'foo.md');
    assert.equal(row.slug, slugForPath('foo.md'));
    assert.ok(row.search_text.includes(slugForPath('foo.md')));
  } finally { await w.done(); }
});

test('stop() and close() called together both wait for the step that is running', async () => {
  const w = await setup({ 'a.md': '# A\n', 'b.md': '# B\n' });
  try {
    let release!: () => void;
    w.probe.hold = new Promise(res => { release = res; });
    const e = w.engine({ watch: false });
    await e.start();
    await until(() => w.probe.waiting > 0);
    const done = [false, false];
    const calls = [e.stop(), e.close()];
    calls.forEach((p, i) => { void p.then(() => { done[i] = true; }); });
    await new Promise(res => setTimeout(res, 30));
    assert.deepEqual(done, [false, false], 'neither returns while a read is in flight');
    release();
    await Promise.all(calls);
    assert.deepEqual(done, [true, true]);
    await e.close();
  } finally { await w.done(); }
});

test('a moved document leaves its old path: a new file created there before a rebuild gets a doc_id of its own', async () => {
  const w = await setup({ 'a.md': '# A\nunique body\n', 'z.md': '# Z\n' });
  try {
    const e = await started(w, { watch: false });
    const id = idOf(w.store, 'a.md');
    await rename(path.join(w.vault, 'a.md'), path.join(w.vault, 'moved.md'));
    await e.reconcile();
    assert.equal(idOf(w.store, 'moved.md'), id);
    await e.close();
    w.store.close();
    await rm(path.join(w.state, `${KEY}.index.sqlite`));
    await writeFile(path.join(w.vault, 'a.md'), '# A new file\n');
    const store = openStore({ stateDir: w.state, workspaceKey: KEY });
    try {
      const e2 = await started(w, { s: store, watch: false });
      assert.equal(idOf(store, 'moved.md'), id, 'the moved document keeps its doc_id');
      assert.notEqual(idOf(store, 'a.md'), id, 'the new file at the old path is another document');
      await e2.close();
    } finally { store.close(); }
  } finally { await rm(w.root, { recursive: true, force: true }); }
});

test('name_rank: titles that keep landing between the same two neighbours use up the gap and are renumbered, still in order', async () => {
  const w = await setup({ 'a.md': '# A\n', 'c.md': '# C\n' });
  try {
    const e = await started(w, { watch: false });
    // Each title sorts between A and the one before it (AZ, AY, …), halving the same gap every time.
    for (let i = 0; i < 24; i++) await writeFile(path.join(w.vault, `p${String(i).padStart(2, '0')}.md`), `# A${String.fromCharCode(90 - i)}\n`);
    await e.reconcile();
    const o = nameOrder(w.store, w.source_id);
    assert.deepEqual(o.seen, o.want);
    const ranks = w.store.db.prepare('SELECT name_rank FROM documents WHERE deleted_at IS NULL ORDER BY name_rank').all().map(r => r.name_rank);
    assert.equal(new Set(ranks.map(String)).size, ranks.length, 'no two documents share a rank');
  } finally { await w.done(); }
});

test('a listing that names one file twice indexes it once', async () => {
  const w = await setup({ 'a.md': '# A\n', 'b.md': '# B\n' });
  try {
    const list = w.adapter.list;
    w.adapter.list = async (...a) => { const page = await list(...a); return { ...page, items: [...page.items, ...page.items] }; };
    const errors: unknown[] = [];
    await started(w, { watch: false, onError: err => errors.push(err) });
    assert.deepEqual(errors, []);
    assert.deepEqual(live(w.store).map(r => r.relative_path), ['a.md', 'b.md']);
    assert.deepEqual(folderCounts(w.store, w.source_id), [{ folder: '', queue: 'author', n: 2 }]);
  } finally { await w.done(); }
});

test('a deleted row keeps no place in the order: its stale name_rank never makes a quiet reconcile renumber or announce', async () => {
  const w = await setup({ 'a.md': '# A\n', 'b.md': '# B\n', 'c.md': '# C\n' });
  try {
    const e = await started(w, { watch: false });
    await rm(path.join(w.vault, 'b.md'));
    await e.reconcile();
    // An index from before kept ranks on deleted rows that clash with live ones.
    w.store.db.exec("UPDATE documents SET name_rank = (SELECT name_rank FROM documents WHERE title = 'C') WHERE deleted_at IS NOT NULL");
    const v = e.version();
    let events = 0;
    e.onIndexChanged(() => { events++; });
    await e.reconcile();
    assert.equal(e.version(), v);
    assert.equal(events, 0);
    assert.deepEqual(nameOrder(w.store, w.source_id).seen, ['A', 'C']);
  } finally { await w.done(); }
});

test('stop() while start() is opening a watcher: stop waits for it, closes it, and start, ready and reconciled reject', async () => {
  const w = await setup({ 'a.md': '# A\n' });
  try {
    let open!: () => void;
    const opened = new Promise<void>(res => { open = res; });
    let offs = 0;
    w.adapter.watch_or_sync = async () => { await opened; return async () => { offs++; }; };
    const e = w.engine();
    const start = e.start();
    start.catch(() => {});
    let stopped = false;
    const stop = e.stop().then(() => { stopped = true; });
    await new Promise(res => setTimeout(res, 20));
    assert.equal(stopped, false, 'stop() waits for the watcher being opened');
    open();
    await stop;
    assert.equal(offs, 1);
    await assert.rejects(start, SyncEngineClosedError);
    await assert.rejects(e.ready, SyncEngineClosedError);
    await assert.rejects(e.reconciled, SyncEngineClosedError);
  } finally { await w.done(); }
});

test('a watcher that fails to open on a later source closes the ones already open', async () => {
  const w = await setup({ 'a.md': '# A\n' });
  const vault2 = path.join(w.root, 'vault2');
  await mkdir(vault2);
  const second = createLocalFsAdapter({ rootPath: vault2, dialectProfile: 'plain' });
  second.watch_or_sync = async () => { throw new Error('no watcher'); };
  const e = createSyncEngine({ store: w.store, watch: true, sources: [
    { adapter: w.adapter, source_uri: pathToFileURL(w.vault).href, root_realpath: w.vault },
    { adapter: second, source_uri: pathToFileURL(vault2).href, root_realpath: vault2 }] });
  try {
    await assert.rejects(e.start(), /no watcher/);
    assert.equal(w.probe.unsubscribed, 1);
    await assert.rejects(e.ready, /no watcher/);
  } finally { await e.close(); await w.done(); }
});

test('a write that fails while the next batch is being read: the pass settles only after those reads', async () => {
  const w = await setup({ 'a.md': '# Boom\n', 'b.md': '# B\n', 'c.md': '# C\n', 'd.md': '# D\n' });
  try {
    w.store.db.exec("CREATE TEMP TRIGGER boom BEFORE INSERT ON documents WHEN NEW.title = 'Boom' BEGIN SELECT RAISE(ABORT, 'boom'); END");
    let release!: () => void;
    const held = new Promise<void>(res => { release = res; });
    let inFlight = 0;
    const read = w.adapter.read;
    w.adapter.read = async rel => { if (rel === 'c.md' || rel === 'd.md') { inFlight++; await held; inFlight--; } return read(rel); };
    const e = w.engine({ batchSize: 2, watch: false, onError: () => {} });
    let settled = false;
    const run = e.start().then(() => e.reconciled).finally(() => { settled = true; });
    run.catch(() => {});
    await until(() => inFlight === 2);
    await new Promise(res => setTimeout(res, 20));
    assert.equal(settled, false, 'the pass waits for the reads it started');
    release();
    await assert.rejects(run, /boom/);
    assert.equal(inFlight, 0);
  } finally { await w.done(); }
});

test('a file moved onto the path of a deleted document keeps its own doc_id (no UNIQUE error, counted once)', async () => {
  const w = await setup({ 'a.md': '# A\nbody a\n', 'b.md': '# B\nbody b\n' });
  try {
    const e = await started(w, { watch: false });
    const a = idOf(w.store, 'a.md');
    await rm(path.join(w.vault, 'b.md'));
    await e.reconcile();
    await rename(path.join(w.vault, 'a.md'), path.join(w.vault, 'b.md'));
    await e.reconcile();
    assert.deepEqual(live(w.store).map(r => [r.relative_path, r.doc_id]), [['b.md', a]]);
    assert.deepEqual(folderCounts(w.store, w.source_id), [{ folder: '', queue: 'author', n: 1 }]);
    assert.deepEqual(searchIndex(w.store, { query: 'body a' }).map(r => r.doc_id), [a]);
  } finally { await w.done(); }
});

test('an engine closed before it starts rejects ready and reconciled instead of leaving them pending', async () => {
  const w = await setup({ 'a.md': '# A\n' });
  try {
    const e = w.engine({ watch: false });
    await e.close();
    const pending = () => new Promise((_, rej) => setTimeout(() => rej(new Error('still pending')), 500));
    await assert.rejects(Promise.race([e.ready, pending()]), SyncEngineClosedError);
    await assert.rejects(Promise.race([e.reconciled, pending()]), SyncEngineClosedError);
  } finally { await w.done(); }
});

test('start() on a closed engine rejects instead of throwing; a row with half an inode is reported without one', async () => {
  const w = await setup({ 'a.md': '# A\n' });
  try {
    const e = await started(w, { watch: false });
    w.store.db.exec('UPDATE documents SET inode_dev = NULL');
    const doc = await e.refresh({ source_id: w.source_id, relative_path: 'a.md', expected_hash: '' as any });
    assert.equal(doc.inode, null);
    await e.close();
    let p!: Promise<void>;
    assert.doesNotThrow(() => { p = e.start(); });
    await assert.rejects(p, SyncEngineClosedError);
  } finally { await w.done(); }
});
