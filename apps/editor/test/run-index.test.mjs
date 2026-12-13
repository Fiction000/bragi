// run-index.mjs on its own: the list cache and follow() against a stand-in for the bridge and its SyncEngine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRunIndex } from '../run-index.mjs';
import { materialize } from '../plain.mjs';
import { listScoped } from '../scope.mjs';

async function folder(files) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-run-index-')));
  for (const [name, text] of Object.entries(files)) await writeFile(path.join(root, name), text);
  return root;
}

/** The engine's version only moves when emit() says the index changed; doc ids are the paths themselves. */
function standIn(root) {
  const listeners = new Set();
  let version = 1;
  const engine = { ready: Promise.resolve(), reconciled: Promise.resolve(), version: () => version, onIndexChanged: fn => { listeners.add(fn); return () => listeners.delete(fn); } };
  const bridge = { syncEngine: () => engine, indexedDocs: () => [{ rel: 'a.md', title: 'A', updatedMs: 1, marks: [] }], pathsOf: ids => ids };
  return { bridge, emit: ids => { version++; for (const fn of listeners) fn({ version, changed: ids }); }, draftsRoot: path.join(root, '.bragi', 'runs') };
}
const turns = async (n = 5) => { for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r)); };

test('a listing still in flight when a file is added does not become the cached list', async () => {
  const root = await folder({ 'a.md': '# A\n' });
  try {
    let hold = null;
    // The file list is read first and handed back only when the test lets it go: the add lands in between.
    const list = async (dir, scope) => { const listed = await listScoped(dir, scope); await hold; return listed; };
    const s = standIn(root);
    const index = createRunIndex({ bridge: s.bridge, root, draftsRoot: s.draftsRoot, list });
    let release;
    hold = new Promise(r => { release = r; });
    const stale = index.listing(null);
    await turns();
    await writeFile(path.join(root, 'new.md'), '# New\n');
    index.moved();
    release();
    await stale;
    hold = null;
    assert.deepEqual((await index.listing(null)).files.sort(), ['a.md', 'new.md']);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('two lists at once after an outside edit both wait for the opened run to be brought up to date', async () => {
  const root = await folder({ 'a.md': '# A\n', 'b.md': '# B\n' });
  try {
    const s = standIn(root);
    await materialize(root, 'a.md');
    await materialize(root, 'b.md');
    let started, release;
    const onStart = new Promise(r => { started = r; });
    const hold = new Promise(r => { release = r; });
    const index = createRunIndex({
      bridge: s.bridge,
      root,
      draftsRoot: s.draftsRoot,
      materialize: async (r, rel) => { started(); await hold; return materialize(r, rel); },
    });
    await writeFile(path.join(root, 'a.md'), '# A edited\n');
    s.emit(['a.md']);
    // Hold the first materialize until both callers are waiting and b.md has been emitted.
    const first = index.follow();
    await onStart;
    let secondDone = false;
    const second = index.follow().then(() => { secondDone = true; });
    await turns();
    assert.equal(secondDone, false, 'the second caller waits for the pass already running');
    // Another file changes while the first pass is held: the same pass follows it too.
    await writeFile(path.join(root, 'b.md'), '# B edited\n');
    s.emit(['b.md']);
    release();
    await second;
    assert.match(index.signature(), /\.2$/, 'and sees both revisions');
    await first;
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a pass that outlives its index writes no further run: the files after the close are left alone', async () => {
  const root = await folder({ 'a.md': '# A\n', 'b.md': '# B\n' });
  try {
    const s = standIn(root);
    await materialize(root, 'a.md');
    await materialize(root, 'b.md');
    let started, release;
    const onStart = new Promise(r => { started = r; });
    const hold = new Promise(r => { release = r; });
    const index = createRunIndex({
      bridge: s.bridge,
      root,
      draftsRoot: s.draftsRoot,
      materialize: async (r, rel) => { started(); await hold; return materialize(r, rel); },
    });
    await writeFile(path.join(root, 'a.md'), '# A edited\n');
    await writeFile(path.join(root, 'b.md'), '# B edited\n');
    s.emit(['a.md', 'b.md']);
    const pass = index.follow();
    await onStart;
    index.close();
    release();
    await pass;
    assert.match(index.signature(), /\.1$/, 'the write already under way finishes; b is not written');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('an index closed while a pass looks for the run writes nothing for it', async () => {
  const root = await folder({ 'a.md': '# A\n' });
  try {
    const s = standIn(root);
    await materialize(root, 'a.md');
    const index = createRunIndex({ bridge: s.bridge, root, draftsRoot: s.draftsRoot });
    await writeFile(path.join(root, 'a.md'), '# A edited\n');
    s.emit(['a.md']);
    // The pass has started and waits on the look for a.md's run; the close lands in that wait.
    const pass = index.follow();
    index.close();
    await pass;
    assert.match(index.signature(), /\.0$/, 'no run was written after the close');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('an index change that leaves an opened run as it was does not move the revision', async () => {
  const root = await folder({ 'a.md': '# A\n' });
  try {
    const s = standIn(root);
    await materialize(root, 'a.md');
    const index = createRunIndex({ bridge: s.bridge, root, draftsRoot: s.draftsRoot });
    s.emit(['a.md']);
    await index.follow();
    assert.match(index.signature(), /\.0$/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('opening a file the cached list still has but that was just deleted is not found, not an error', async () => {
  const root = await folder({ 'a.md': '# A\n', 'gone.md': '# Gone\n' });
  try {
    const s = standIn(root);
    const index = createRunIndex({ bridge: s.bridge, root, draftsRoot: s.draftsRoot });
    const slug = [...(await index.listing(null)).slugs].find(([, rel]) => rel === 'gone.md')[0];
    await rm(path.join(root, 'gone.md'));
    assert.equal(await index.ensure(slug, null), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a bridge whose store is already closed gives no index', async () => {
  const root = await folder({ 'a.md': '# A\n' });
  try {
    const s = standIn(root);
    assert.throws(() => createRunIndex({ bridge: { ...s.bridge, syncEngine: () => null }, root, draftsRoot: s.draftsRoot }), /closed/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
