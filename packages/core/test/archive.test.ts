import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { scanDrafts, setArchived } from '../src/index.ts';

const fixture = path.resolve('test/fixtures/drafts');

async function copyDrafts() {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-archive-'));
  const root = path.join(tmp, 'drafts');
  await cp(fixture, root, { recursive: true });
  return { tmp, root };
}
const archivedSlugs = async (root: string) => (await scanDrafts(root, { github: null })).drafts.filter((d) => d.archived).map((d) => d.slug).sort();

test('archive: a folder article is put away in status.override.json, keeps its other keys, and comes back', async () => {
  const { tmp, root } = await copyDrafts();
  try {
    const file = path.join(root, 'override-sample', 'status.override.json');
    const before = JSON.parse(await readFile(file, 'utf8'));
    assert.deepEqual(await archivedSlugs(root), []);
    const r1 = await setArchived(root, 'override-sample', true);
    assert.deepEqual(r1, { previous: null });
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { ...before, archived: true });
    assert.deepEqual(await archivedSlugs(root), ['override-sample']);
    const r2 = await setArchived(root, 'override-sample', true);   // a repeat changes nothing
    assert.deepEqual(r2, { previous: true });
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { ...before, archived: true });
    const r3 = await setArchived(root, 'override-sample', false);  // explicit opt-out of auto-archive
    assert.deepEqual(r3, { previous: true });
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { ...before, archived: false });
    assert.deepEqual(await archivedSlugs(root), []);
    const r4 = await setArchived(root, 'override-sample', null);   // remove key to follow settings
    assert.deepEqual(r4, { previous: false });
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), before);
    assert.deepEqual(await archivedSlugs(root), []);
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('archive: without an override file one is created, and removed again when nothing else is in it', async () => {
  const { tmp, root } = await copyDrafts();
  try {
    const file = path.join(root, 'writing-sample', 'status.override.json');
    await setArchived(root, 'writing-sample', true);
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { archived: true });
    const d = (await scanDrafts(root, { github: null })).drafts.find((x) => x.slug === 'writing-sample');
    assert.equal(d?.archived, true);
    assert.equal(d?.overridden, false, 'archiving is not a hand-set stage');
    await setArchived(root, 'writing-sample', false);
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { archived: false });
    await setArchived(root, 'writing-sample', null);
    await assert.rejects(readFile(file, 'utf8'), { code: 'ENOENT' });
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('archive: a hand-registered article is put away in drafts.index.yaml, comments kept', async () => {
  const { tmp, root } = await copyDrafts();
  try {
    const index = path.join(root, 'drafts.index.yaml');
    await writeFile(index, '# hand list\ndrafts:\n  - slug: manual-1   # keep me\n    title: 手で登録\n    files: []\n');
    await setArchived(root, 'manual-1', true);
    const text = await readFile(index, 'utf8');
    assert.match(text, /# hand list/);
    assert.match(text, /# keep me/);
    assert.match(text, /archived: true/);
    assert.deepEqual(await archivedSlugs(root), ['manual-1']);
    await setArchived(root, 'manual-1', false);
    assert.match(await readFile(index, 'utf8'), /archived: false/);
    assert.deepEqual(await archivedSlugs(root), []);
    await setArchived(root, 'manual-1', null);
    assert.doesNotMatch(await readFile(index, 'utf8'), /archived/);
    assert.deepEqual(await archivedSlugs(root), []);
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('archive: a broken drafts.index.yaml is refused and left alone', async () => {
  const { tmp, root } = await copyDrafts();
  try {
    const index = path.join(root, 'drafts.index.yaml');
    const broken = 'drafts:\n  - slug: manual-1\n    title: [unclosed\n    files: []\n';
    await writeFile(index, broken);
    await assert.rejects(setArchived(root, 'manual-1', true), { status: 409 });
    assert.equal(await readFile(index, 'utf8'), broken);
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('archive: parallel put-aways in one index file all land, and leave no temp files', async () => {
  const { tmp, root } = await copyDrafts();
  try {
    const index = path.join(root, 'drafts.index.yaml');
    const slugs = Array.from({ length: 8 }, (_, i) => `manual-${i}`);
    await writeFile(index, 'drafts:\n' + slugs.map((s) => `  - slug: ${s}\n    title: ${s}\n    files: []\n`).join(''));
    await Promise.all(slugs.map((s) => setArchived(root, s, true)));
    assert.deepEqual(await archivedSlugs(root), slugs);
    await Promise.all([setArchived(root, 'override-sample', true), setArchived(root, 'override-sample', true)]);
    const { readdir } = await import('node:fs/promises');
    const leftovers = [...await readdir(root), ...await readdir(path.join(root, 'override-sample'))].filter((f) => f.endsWith('.tmp'));
    assert.deepEqual(leftovers, []);
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('archive: refuses a bad slug, an unknown slug, and an override file it cannot read (and leaves it alone)', async () => {
  const { tmp, root } = await copyDrafts();
  try {
    for (const slug of ['../x', '', '.hidden', 'a/b']) await assert.rejects(setArchived(root, slug, true), { status: 400 }, slug);
    await assert.rejects(setArchived(root, 'no-such-article', true), { status: 404 });
    const bad = path.join(root, 'bad-override-sample', 'status.override.json');
    const text = await readFile(bad, 'utf8');
    await assert.rejects(setArchived(root, 'bad-override-sample', true), { status: 409 });
    assert.equal(await readFile(bad, 'utf8'), text);
  } finally { await rm(tmp, { recursive: true, force: true }); }
});
