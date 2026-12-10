import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs, { existsSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { chmod, mkdir, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { SourceError, createLocalFsAdapter, sha256Hex, type FileDelta, type LocalFsAdapterOptions, type SourceErrorCode } from '../src/index.ts';
import { tmpdir, treeHashes } from './helpers.ts';

const isCode = (code: SourceErrorCode) => (e: unknown) => e instanceof SourceError && e.code === code;
const u8 = (s: string) => new TextEncoder().encode(s);
const BOM = new Uint8Array([0xef, 0xbb, 0xbf]);
const cat = (...parts: Uint8Array[]) => new Uint8Array(Buffer.concat(parts));

async function vault(files: Record<string, string | Uint8Array> = {}) {
  const root = await tmpdir();
  for (const [rel, body] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await writeFile(path.join(root, rel), body);
  }
  return root;
}
const adapterFor = (rootPath: string, extra: Partial<LocalFsAdapterOptions> = {}) => createLocalFsAdapter({ rootPath, dialectProfile: 'plain', ...extra });

async function listAll(adapter: ReturnType<typeof createLocalFsAdapter>, ...args: [undefined?, Parameters<typeof adapter.list>[1]?, Parameters<typeof adapter.list>[2]?]) {
  const out: string[] = [];
  let cursor: string | null | undefined = undefined;
  let pages = 0;
  do {
    const page = await adapter.list(cursor, args[1], args[2]);
    out.push(...page.items.map(i => i.relative_path));
    cursor = page.cursor;
    pages++;
  } while (cursor !== null && pages < 100);
  return { paths: out, pages };
}

const tempLeftovers = async (dir: string) => (await readdir(dir)).filter(f => f.endsWith('.tmp'));

test('local-fs: capabilities describe a bidirectional local source', async () => {
  const a = adapterFor(await vault(), { dialectProfile: 'obsidian', caseInsensitivePaths: true });
  assert.equal(a.kind, 'local_fs');
  assert.match(a.source_id, /^src_[0-9a-f]{16}$/);
  assert.deepEqual(a.capabilities, { bidirectional: true, import_only: false, supports_watch: true, supports_history: false, supports_pr: false,
    dialect: 'obsidian', max_batch_size: 1000, max_file_bytes: 2 * 1024 * 1024, case_insensitive_paths: true });
});

test('local-fs: list pages through 1,200 files until the cursor is null', async () => {
  const files: Record<string, string> = {};
  for (let i = 0; i < 1200; i++) files[`d${String(i % 7)}/n${String(i).padStart(4, '0')}.md`] = `# ${i}\n`;
  const root = await vault(files);
  const { paths, pages } = await listAll(adapterFor(root));
  assert.equal(paths.length, 1200);
  assert.equal(new Set(paths).size, 1200);
  assert.equal(pages, 2);
  const small = await listAll(adapterFor(root, { maxBatchSize: 500 }));
  assert.equal(small.paths.length, 1200, 'no 500-file ceiling');
  assert.equal(small.pages, 3);
  assert.deepEqual(small.paths, paths);
});

test('local-fs: paging one by one over NFD and NFC Japanese names loses and repeats nothing', async () => {
  const names = ['が.md'.normalize('NFD'), 'か日記.md', 'きょう.md'.normalize('NFD'), 'か.md'];
  const root = await vault(Object.fromEntries([...names.map(n => [n, n]), ...names.map(n => [`${n.replace('.md', '')}/x.md`, 'x'])]));
  const { paths } = await listAll(adapterFor(root, { maxBatchSize: 1 }));
  const nfc = names.map(n => n.normalize('NFC'));
  const expected = [...nfc, ...nfc.map(n => `${n.replace('.md', '')}/x.md`)].sort((a, b) => {
    const x = a.split('/'), y = b.split('/');
    for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
    return x.length - y.length;
  });
  assert.deepEqual(paths, expected);
});

test('local-fs: maxBatchSize below 1 is refused', async () => {
  const root = await vault();
  for (const n of [0, -1, 1.5, Number.NaN]) assert.throws(() => adapterFor(root, { maxBatchSize: n }), RangeError, String(n));
});

test('local-fs: list skips dot entries, node_modules, symlinks, other extensions and the attachment folder', async (t: TestContext) => {
  const root = await vault({ 'a.md': 'a', 'b.mdx': 'b', 'c.txt': 'c', '.hidden.md': 'x', '.obsidian/app.json': '{}', 'node_modules/p/readme.md': 'x',
    'files/img.md': 'x', 'notes/n.md': 'n', 'notes/.trash/t.md': 't' });
  try { await symlink(path.join(root, 'a.md'), path.join(root, 'link.md')); await symlink(path.join(root, 'notes'), path.join(root, 'linked'), 'junction'); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'EPERM') return t.skip('symlinks need privileges'); throw e; }
  assert.deepEqual((await listAll(adapterFor(root))).paths, ['a.md', 'b.mdx', 'files/img.md', 'notes/n.md']);
  assert.deepEqual((await listAll(adapterFor(root, { dialectProfile: 'obsidian', attachmentFolderPath: 'files' }))).paths, ['a.md', 'notes/n.md']);
  assert.deepEqual((await listAll(adapterFor(root, { dialectProfile: 'obsidian', attachmentFolderPath: 'Files/', caseInsensitivePaths: true }))).paths, ['a.md', 'notes/n.md']);
  assert.deepEqual((await listAll(adapterFor(root, { dialectProfile: 'obsidian', attachmentFolderPath: 'Files', caseInsensitivePaths: false }))).paths, ['a.md', 'files/img.md', 'notes/n.md']);
  assert.deepEqual((await listAll(adapterFor(root, { scope: { folders: ['notes'] } }))).paths, ['notes/n.md']);
  assert.deepEqual((await listAll(adapterFor(root), undefined, { folders: ['files'] })).paths, ['files/img.md']);
});

test('local-fs: thymer lists only the mirror folders unless asked', async () => {
  const root = await vault({ 'Notes/a.md': 'a', 'Journal/j.md': 'j', 'Tasks/t.md': 't', 'Reports/r.md': 'r', 'Media/m.md': 'm', 'top.md': 'x' });
  const a = adapterFor(root, { dialectProfile: 'thymer' });
  assert.deepEqual((await listAll(a)).paths, ['Journal/j.md', 'Notes/a.md', 'Reports/r.md', 'Tasks/t.md']);
  assert.deepEqual((await listAll(a, undefined, { folders: ['Media'] })).paths, ['Media/m.md']);
});

test('local-fs: list filters on a frontmatter value and returns stat when asked', async () => {
  const root = await vault({ 'a.md': '---\nstatus: draft\n---\nA', 'b.md': '---\ntags: [x, "draft"]\n---\nB', 'c.md': '---\nstatus: done\n---\nC' });
  const a = adapterFor(root);
  assert.deepEqual((await listAll(a, undefined, { frontmatter: { key: 'status', value: 'draft' } })).paths, ['a.md']);
  assert.deepEqual((await listAll(a, undefined, { frontmatter: { key: 'tags', value: 'draft' } })).paths, ['b.md']);
  await writeFile(path.join(root, 'huge.md'), `---\nstatus: draft\n---\n${'x'.repeat(4096)}`);
  assert.deepEqual((await listAll(adapterFor(root, { maxFileBytes: 1024 }), undefined, { frontmatter: { key: 'status', value: 'draft' } })).paths, ['a.md'], 'an unreadable file does not match and does not fail the list');
  const page = await a.list(null, undefined, { stat: true });
  const s = await stat(path.join(root, 'a.md'), { bigint: true });
  assert.deepEqual(page.items[0], { relative_path: 'a.md', stat: { size: Number(s.size), mtime_ns: s.mtimeNs, dev: s.dev, ino: s.ino } });
  assert.equal((await a.list()).items[0].stat, undefined);
  assert.deepEqual((await a.list()).limits, { deeper: false });
});

test('local-fs: read returns raw bytes, hash, stat and encoding', async () => {
  const bytes = cat(BOM, u8('---\r\ntitle: x\r\n---\r\n本文\r\n'));
  const root = await vault({ 'notes/a.md': bytes, 'big.md': 'x'.repeat(2048) });
  const a = adapterFor(root);
  const r = await a.read('notes/a.md');
  assert.deepEqual(r.bytes, bytes);
  assert.equal(r.content_hash, sha256Hex(bytes));
  assert.deepEqual(r.encoding, { charset: 'utf-8', bom: true, eol: 'crlf', trailingNewlines: 1 });
  assert.equal(r.stat.size, bytes.length);
  await assert.rejects(a.read('missing.md'), isCode('NOT_FOUND'));
  await assert.rejects(a.read('notes'), isCode('NOT_FOUND'));
  await assert.rejects(a.read('../x.md'), isCode('PATH_TRAVERSAL'));
  await assert.rejects(adapterFor(root, { maxFileBytes: 1024 }).read('big.md'), isCode('TOO_LARGE'));
  await assert.rejects(adapterFor(root, { scope: { folders: ['other'] } }).read('notes/a.md'), isCode('OUTSIDE_SCOPE'));
});

test('local-fs: read and write refuse symlinks', async (t: TestContext) => {
  const root = await vault({ 'real/a.md': 'a' });
  const outside = await vault({ 'secret.md': 's' });
  try { await symlink(path.join(outside, 'secret.md'), path.join(root, 'link.md')); await symlink(outside, path.join(root, 'out'), 'junction'); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'EPERM') return t.skip('symlinks need privileges'); throw e; }
  const a = adapterFor(root);
  const before = await treeHashes(outside);
  await assert.rejects(a.read('link.md'), isCode('SYMLINK_FORBIDDEN'));
  await assert.rejects(a.read('out/secret.md'), isCode('SYMLINK_FORBIDDEN'));
  await assert.rejects(a.write_atomic('out/new.md', u8('x'), null), isCode('SYMLINK_FORBIDDEN'));
  await assert.rejects(a.write_atomic('link.md', u8('x'), sha256Hex('s')), isCode('SYMLINK_FORBIDDEN'));
  assert.deepEqual(await treeHashes(outside), before);
});

test('local-fs: write_atomic creates, replaces with CAS and keeps the file mode', async () => {
  const root = await vault({ 'notes/a.md': 'old\n' });
  const a = adapterFor(root);
  if (process.platform !== 'win32') await chmod(path.join(root, 'notes/a.md'), 0o640);
  const w = await a.write_atomic('notes/a.md', u8('new\n'), sha256Hex('old\n'));
  assert.equal(w.content_hash, sha256Hex('new\n'));
  assert.equal(w.byte_size, 4);
  assert.equal(w.backup_ref, null);
  assert.equal(await readFile(path.join(root, 'notes/a.md'), 'utf8'), 'new\n');
  if (process.platform !== 'win32') assert.equal((await stat(path.join(root, 'notes/a.md'))).mode & 0o777, 0o640);
  await a.write_atomic('notes/b.md', u8('b\n'), null);
  assert.equal(await readFile(path.join(root, 'notes/b.md'), 'utf8'), 'b\n');
  await assert.rejects(a.write_atomic('notes/b.md', u8('again'), null), isCode('EXISTS'));
  await assert.rejects(a.write_atomic('notes/c.md', u8('c'), sha256Hex('x')), isCode('NOT_FOUND'));
  await assert.rejects(a.write_atomic('notes/a.md', u8('lost\n'), sha256Hex('old\n')), (e: unknown) => isCode('STALE_BASE_HASH')(e) && (e as SourceError).detail.current_hash === sha256Hex('new\n'));
  await assert.rejects(a.write_atomic('notes/x.txt', u8('t'), null), isCode('DIALECT_VIOLATION'));
  await assert.rejects(a.write_atomic('notes/d.md', u8('x'.repeat(2 * 1024 * 1024 + 1)), null), isCode('TOO_LARGE'));
  await assert.rejects(a.write_atomic('nofolder/d.md', u8('d'), null), isCode('NOT_FOUND'));
  assert.deepEqual(await tempLeftovers(path.join(root, 'notes')), []);
});

test('local-fs: a change landing just before rename is STALE_BASE_HASH and the source keeps every byte', async () => {
  const root = await vault({ 'a.md': 'base\n', 'b.md': 'base\n' });
  const external = u8('changed in Obsidian\n');
  const a = adapterFor(root, { onBeforeRename: () => writeFileSync(path.join(root, 'a.md'), external) });
  await assert.rejects(a.write_atomic('a.md', u8('mine\n'), sha256Hex('base\n')),
    (e: unknown) => isCode('STALE_BASE_HASH')(e) && (e as SourceError).detail.current_hash === sha256Hex(external));
  assert.deepEqual(new Uint8Array(await readFile(path.join(root, 'a.md'))), external);
  assert.deepEqual(await tempLeftovers(root), []);

  const del = adapterFor(root, { onBeforeRename: () => rmSync(path.join(root, 'b.md')) });
  await assert.rejects(del.write_atomic('b.md', u8('mine\n'), sha256Hex('base\n')), (e: unknown) => isCode('STALE_BASE_HASH')(e) && (e as SourceError).detail.current_hash === null);
  assert.equal(existsSync(path.join(root, 'b.md')), false);

  const racing = adapterFor(root, { onBeforeRename: () => writeFileSync(path.join(root, 'new.md'), 'theirs') });
  await assert.rejects(racing.write_atomic('new.md', u8('mine'), null), isCode('EXISTS'));
  assert.equal(await readFile(path.join(root, 'new.md'), 'utf8'), 'theirs');
  assert.deepEqual(await tempLeftovers(root), []);
});

test('local-fs: a write refused just before rename leaves no backup behind', async () => {
  const root = await vault({ 'a.md': 'base\n' });
  const backupDir = await tmpdir();
  const a = adapterFor(root, { backupDir, onBeforeRename: () => writeFileSync(path.join(root, 'a.md'), 'theirs\n') });
  await assert.rejects(a.write_atomic('a.md', u8('mine\n'), sha256Hex('base\n'), { backup: true, actor: 'author' }), isCode('STALE_BASE_HASH'));
  assert.deepEqual(await readdir(backupDir), []);
  assert.equal(await readFile(path.join(root, 'a.md'), 'utf8'), 'theirs\n');
});

test('local-fs: a backup whose temp file cannot be written leaves no empty generation folder behind', async t => {
  const root = await vault({ 'notes/a.md': 'v1\n' });
  const backupDir = await tmpdir();
  const a = adapterFor(root, { backupDir });
  // The adapter imports openSync by name; syncBuiltinESMExports() makes the patched function reach that binding.
  const original = fs.openSync;
  t.after(() => { fs.openSync = original; syncBuiltinESMExports(); });
  fs.openSync = ((file: fs.PathLike, ...rest: unknown[]) => {
    if (String(file).startsWith(backupDir)) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    return Reflect.apply(original, fs, [file, ...rest]);
  }) as typeof fs.openSync;
  syncBuiltinESMExports();
  await assert.rejects(a.write_atomic('notes/a.md', u8('v2\n'), sha256Hex('v1\n'), { backup: true, actor: 'author' }), /disk full/);
  assert.deepEqual(await readdir(backupDir), []);
  assert.equal(await readFile(path.join(root, 'notes', 'a.md'), 'utf8'), 'v1\n');
});

test('local-fs: backup keeps the replaced bytes outside the source', async () => {
  const root = await vault({ 'notes/a.md': 'v1\n' });
  const backupDir = await tmpdir();
  const a = adapterFor(root, { backupDir });
  const w = await a.write_atomic('notes/a.md', u8('v2\n'), sha256Hex('v1\n'), { backup: true, actor: 'author' });
  assert.ok(w.backup_ref);
  assert.equal(await readFile(w.backup_ref, 'utf8'), 'v1\n');
  assert.ok(!path.relative(backupDir, w.backup_ref).startsWith('..'));
  assert.equal((await a.write_atomic('notes/b.md', u8('b'), null, { backup: true, actor: 'author' })).backup_ref, null);
  assert.equal((await a.write_atomic('notes/a.md', u8('v3\n'), sha256Hex('v2\n'))).backup_ref, null);
});

test('local-fs: BOM, CRLF and mixed files write back byte for byte, a changed BOM or EOL is refused', async () => {
  const cases: Record<string, Uint8Array> = {
    'bom.md': cat(BOM, u8('---\ntitle: x\n---\n本文\n')),
    'crlf.md': u8('a\r\nb\r\n\r\n\r\n'),
    'mixed.md': u8('a\r\nb\nc'),
    'none.md': u8('末尾改行なし'),
  };
  const root = await vault(cases);
  const a = adapterFor(root);
  for (const [rel, bytes] of Object.entries(cases)) {
    const edited = cat(bytes, rel === 'crlf.md' ? u8('d\r\n') : u8('追記'));
    await a.write_atomic(rel, edited, sha256Hex(bytes));
    assert.deepEqual(new Uint8Array(await readFile(path.join(root, rel))), edited, rel);
  }
  const bomNow = new Uint8Array(await readFile(path.join(root, 'bom.md')));
  await assert.rejects(a.write_atomic('bom.md', bomNow.subarray(3), sha256Hex(bomNow)), isCode('ENCODING_CHANGED'));
  const crlfNow = new Uint8Array(await readFile(path.join(root, 'crlf.md')));
  await assert.rejects(a.write_atomic('crlf.md', u8('a\nb\n'), sha256Hex(crlfNow)), isCode('ENCODING_CHANGED'));
  assert.deepEqual(new Uint8Array(await readFile(path.join(root, 'crlf.md'))), crlfNow);
});

test('local-fs: dialect rules guard writes', async () => {
  const thymer = await readFile(path.join(import.meta.dirname, 'fixtures', 'thymer-sample.md'));
  const root = await vault({ 'Notes/t.md': thymer, 'o.md': 'see [[A]]\n' });
  const t = adapterFor(root, { dialectProfile: 'thymer' });
  await assert.rejects(t.write_atomic('Notes/t.md', u8(thymer.toString().replace('guid: 1A2B3C4D', 'guid: X')), sha256Hex(thymer)), isCode('DIALECT_VIOLATION'));
  await assert.rejects(t.write_atomic('Notes/会議：議事録.md', u8('x'), null), isCode('DIALECT_VIOLATION'));
  const o = adapterFor(root, { dialectProfile: 'obsidian' });
  await assert.rejects(o.write_atomic('o.md', u8('see A\n'), sha256Hex('see [[A]]\n')), isCode('DIALECT_VIOLATION'));
  await assert.rejects(o.write_atomic('a#b.md', u8('x'), null), isCode('DIALECT_VIOLATION'));
  assert.deepEqual(new Uint8Array(await readFile(path.join(root, 'Notes/t.md'))), new Uint8Array(thymer));
});

test('local-fs: reading and listing never touch the source tree', async () => {
  const root = await vault({ 'a.md': 'a', 'n/b.md': cat(BOM, u8('b\r\n')) });
  const before = await treeHashes(root);
  const a = adapterFor(root);
  await listAll(a, undefined, undefined, { stat: true });
  await a.read('a.md');
  await a.read('n/b.md');
  await assert.rejects(a.write_atomic('a.md', u8('x'), sha256Hex('wrong')), isCode('STALE_BASE_HASH'));
  assert.deepEqual(await treeHashes(root), before);
});

function collect(adapter: ReturnType<typeof createLocalFsAdapter>) {
  const batches: FileDelta[][] = [];
  let wake: (() => void) | null = null;
  const stop = adapter.watch_or_sync(deltas => { batches.push(deltas); wake?.(); });
  const until = async (pred: () => boolean, ms = 8000) => {
    const deadline = Date.now() + ms;
    while (!pred() && Date.now() < deadline) await new Promise<void>(r => { wake = r; setTimeout(r, 50); });
    return pred();
  };
  return { batches, stop, until };
}

test('local-fs: watch debounces events and folds repeats of one path', async () => {
  const root = await vault({ 'a.md': 'a' });
  const w = collect(adapterFor(root, { watchDebounceMs: 150 }));
  const unsubscribe = await w.stop;
  try {
    await new Promise(r => setTimeout(r, 300));
    for (let i = 0; i < 5; i++) await writeFile(path.join(root, 'a.md'), `a${i}`);
    await writeFile(path.join(root, 'b.md'), 'b');
    await writeFile(path.join(root, '.hidden.md'), 'h');
    await writeFile(path.join(root, 'c.txt'), 'c');
    const seen = () => new Set(w.batches.flat().map(d => d.relative_path));
    assert.ok(await w.until(() => seen().has('a.md') && seen().has('b.md')), JSON.stringify(w.batches.map(b => b.map(d => [d.relative_path, d.change]))));
    for (const batch of w.batches) assert.equal(new Set(batch.map(d => d.relative_path)).size, batch.length, 'one delta per path per batch');
    assert.ok(!seen().has('.hidden.md') && !seen().has('c.txt'));
    assert.ok(w.batches.length <= 3, `debounced into few batches, got ${w.batches.length}`);
  } finally { await unsubscribe(); }
});

test('local-fs: polling reports added, modified and removed files', async () => {
  const root = await vault({ 'a.md': 'a', 'b.md': 'b' });
  const w = collect(adapterFor(root, { forcePolling: true, pollIntervalMs: 50, watchDebounceMs: 20 }));
  const unsubscribe = await w.stop;
  try {
    await writeFile(path.join(root, 'a.md'), 'a changed and longer');
    await rm(path.join(root, 'b.md'));
    await writeFile(path.join(root, 'c.md'), 'c');
    const all = () => w.batches.flat();
    assert.ok(await w.until(() => all().length >= 3), JSON.stringify(all().map(d => [d.relative_path, d.change])));
    const byPath = Object.fromEntries(all().map(d => [d.relative_path, d.change]));
    assert.deepEqual(byPath, { 'a.md': 'modified', 'b.md': 'removed', 'c.md': 'added' });
  } finally { await unsubscribe(); }
});

test('local-fs: more than 2,000 changes in one batch become a single overflow delta', async () => {
  const root = await vault();
  const w = collect(adapterFor(root, { forcePolling: true, pollIntervalMs: 50, watchDebounceMs: 20 }));
  const unsubscribe = await w.stop;
  try {
    await new Promise(r => setTimeout(r, 120));
    await mkdir(path.join(root, 'bulk'));
    const writes = [];
    for (let i = 0; i < 2001; i++) writes.push(path.join(root, 'bulk', `f${i}.md`));
    for (const f of writes) writeFileSync(f, 'x');
    assert.ok(await w.until(() => w.batches.length > 0, 15000));
    const first = w.batches.find(b => b.length > 0);
    assert.deepEqual(first, [{ source_id: adapterFor(root).source_id, relative_path: '', change: 'overflow' }]);
  } finally { await unsubscribe(); }
});

test('local-fs: unsubscribing stops deliveries', async () => {
  const root = await vault();
  const w = collect(adapterFor(root, { forcePolling: true, pollIntervalMs: 30, watchDebounceMs: 10 }));
  await (await w.stop)();
  await writeFile(path.join(root, 'late.md'), 'x');
  await new Promise(r => setTimeout(r, 200));
  assert.deepEqual(w.batches, []);
});
