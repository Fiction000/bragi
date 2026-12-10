// findEditorRun answers for one path what listEditorRuns answers for the whole tree, without walking the tree.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as core from '../src/index.ts';

const findEditorRun = (core as unknown as { findEditorRun?: (root: string, relPath: string) => Promise<{ relPath: string; dir: string } | null> }).findEditorRun;
const targets = JSON.stringify({ targets: [{ id: 'text', title: 'T', source: 'source.md' }] });

async function run(dir: string, listing = targets) {
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'editor-targets.json'), listing);
  await writeFile(path.join(dir, 'source.md'), '# T\n');
}

/** Every folder under root, as forward-slash paths, links included but not followed. */
async function folders(root: string, rel = ''): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(path.join(root, rel), { withFileTypes: true })) {
    const child = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(child, ...(await folders(root, child)));
    else if (e.isSymbolicLink()) out.push(child);
  }
  return out;
}

async function tree() {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-runkey-'));
  const root = path.join(tmp, 'runs');
  await run(path.join(root, 'top'));
  await run(path.join(root, 'a', 'v1'));
  await run(path.join(root, 'a', 'v2'));
  await run(path.join(root, 'b', 'c', 'run'));
  await run(path.join(root, 'b', 'c', 'd', 'too-deep'));
  await run(path.join(root, 'shadow'));
  await run(path.join(root, 'shadow', 'inner'));
  await run(path.join(root, '.hidden', 'v1'));
  await run(path.join(root, 'e', '.dot', 'v1'));
  await run(path.join(root, 'e', '05_final', 'v1'));
  await run(path.join(root, 'e', 'node_modules', 'v1'));
  await run(path.join(root, 'node_modules'));
  await run(path.join(root, 'bad-json'), '{ not json');
  await run(path.join(root, 'bad-json', 'under'));
  await run(path.join(root, 'bad-shape'), JSON.stringify({ nope: true }));
  await run(path.join(root, 'Case', 'v1'));
  await run(path.join(tmp, 'outside', 'v1'));
  await mkdir(path.join(root, 'linked'), { recursive: true });
  await symlink(path.join(root, 'a', 'v1'), path.join(root, 'linked', 'v1'));
  await symlink(path.join(root, 'a'), path.join(root, 'alias'));
  await symlink(path.join(tmp, 'outside'), path.join(root, 'out'));
  await mkdir(path.join(root, 'empty', 'v1'), { recursive: true });
  return { tmp, root };
}

test('findEditorRun: the same answer as the full scan for every folder and every trick path', async () => {
  assert.equal(typeof findEditorRun, 'function', 'findEditorRun is exported');
  const { tmp, root } = await tree();
  try {
    const scanned = new Map((await core.listEditorRuns(root)).map((r) => [r.relPath, r.dir]));
    assert.ok(scanned.has('a/v1') && scanned.has('b/c/run') && scanned.has('top'), 'the scan found the plain runs');
    const tricks = ['', '.', '..', '../outside/v1', 'a/../a/v1', 'a//v1', '/a/v1', 'a/v1/', './a/v1', 'a/./v1', 'A/v1', 'case/v1', 'CASE/v1', 'a/v1\0', 'a\\v1', 'out/v1', 'alias/v1', 'linked/v1', 'missing/v1', 'top/source.md', `${root}/a/v1`];
    const candidates = [...new Set([...(await folders(root)), ...tricks])];
    for (const rel of candidates) {
      const found = await findEditorRun!(root, rel);
      const expected = scanned.get(rel) ?? null;
      assert.deepEqual(found && { relPath: found.relPath, dir: found.dir }, expected && { relPath: rel, dir: expected }, `findEditorRun(${JSON.stringify(rel)})`);
    }
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('findEditorRun: a runs folder that does not exist yet holds no run', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-runkey-'));
  try { assert.equal(await findEditorRun!(path.join(tmp, 'missing'), 'a/v1'), null); } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('findEditorRun: a run folder removed while it is being checked holds no run, and is not an error', async () => {
  const { promises } = await import('node:fs');
  const { tmp, root } = await tree();
  const target = path.join(await promises.realpath(root), 'a', 'v1');
  const original = promises.realpath;
  promises.realpath = (async (file: string, ...rest: unknown[]) => {
    const real = await (original as any).call(promises, file, ...rest);
    if (real === target) await rm(target, { recursive: true, force: true });
    return real;
  }) as typeof promises.realpath;
  try { assert.equal(await findEditorRun!(root, 'a/v1'), null); } finally { promises.realpath = original; await rm(tmp, { recursive: true, force: true }); }
});
