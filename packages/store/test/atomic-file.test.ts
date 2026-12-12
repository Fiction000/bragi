import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { chmod, mkdir, readdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  SourceError,
  atomicReplaceFile,
  createLocalFsAdapter,
  sha256Hex,
  type SourceErrorCode,
} from '../src/index.ts';
import { tmpdir, treeHashes } from './helpers.ts';

const isCode = (code: SourceErrorCode) => (e: unknown) => e instanceof SourceError && e.code === code;
const u8 = (s: string) => new TextEncoder().encode(s);
const tempLeftovers = async (dir: string) => (await readdir(dir)).filter(f => f.endsWith('.tmp'));

async function workspace(files: Record<string, string | Uint8Array> = {}) {
  const root = await tmpdir('wle-atomic-');
  for (const [rel, body] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await writeFile(path.join(root, rel), body);
  }
  return root;
}

test('atomicReplaceFile: creates new non-md files when expectedHash is null and refuses EXISTS', async () => {
  const root = await workspace({ 'nested/keep.txt': 'ok\n' });
  const backupDir = await tmpdir('wle-atomic-bak-');

  const body = u8('{"sourceLanguage":"en","strings":{}}\n');
  const created = atomicReplaceFile({
    root,
    rel: 'nested/Localizable.xcstrings',
    content: body,
    expectedHash: null,
    backupDir,
  });

  assert.equal(created.content_hash, sha256Hex(body));
  assert.equal(created.byte_size, body.byteLength);
  assert.equal(typeof created.mtime_ns, 'bigint');
  assert.equal(created.backup_ref, null);
  assert.deepEqual(new Uint8Array(await readFile(path.join(root, 'nested/Localizable.xcstrings'))), body);
  assert.deepEqual(await tempLeftovers(path.join(root, 'nested')), []);
  assert.deepEqual(await readdir(backupDir), []);

  assert.throws(
    () => atomicReplaceFile({ root, rel: 'nested/Localizable.xcstrings', content: u8('dup'), expectedHash: null, backupDir }),
    (e: unknown) => isCode('EXISTS')(e) && (e as SourceError).detail.current_hash === sha256Hex(body),
  );
  assert.deepEqual(new Uint8Array(await readFile(path.join(root, 'nested/Localizable.xcstrings'))), body);
  assert.deepEqual(await tempLeftovers(path.join(root, 'nested')), []);

  assert.throws(
    () => atomicReplaceFile({ root, rel: 'missing-dir/copy.json', content: u8('{}'), expectedHash: null }),
    isCode('NOT_FOUND'),
  );
  assert.throws(
    () => atomicReplaceFile({ root, rel: 'nested/absent.json', content: u8('{}'), expectedHash: sha256Hex('x') }),
    isCode('NOT_FOUND'),
  );
});

test('atomicReplaceFile: updates on matching expectedHash, backs up prior bytes, and refuses stale hash', async () => {
  const v1 = u8('{"title":"v1"}\n');
  const v2 = u8('{"title":"v2"}\n');
  const root = await workspace({ 'i18n/copy.json': v1 });
  const backupDir = await tmpdir('wle-atomic-bak-');

  assert.throws(
    () => atomicReplaceFile({ root, rel: 'i18n/copy.json', content: v2, expectedHash: sha256Hex('wrong'), backupDir }),
    (e: unknown) => isCode('STALE_BASE_HASH')(e) && (e as SourceError).detail.current_hash === sha256Hex(v1),
  );
  assert.deepEqual(new Uint8Array(await readFile(path.join(root, 'i18n/copy.json'))), v1);
  assert.deepEqual(await readdir(backupDir), []);

  const res = atomicReplaceFile({
    root,
    rel: 'i18n/copy.json',
    content: v2,
    expectedHash: sha256Hex(v1),
    backupDir,
  });
  assert.equal(res.content_hash, sha256Hex(v2));
  assert.equal(res.byte_size, v2.byteLength);
  assert.ok(res.backup_ref);
  assert.ok(!path.relative(backupDir, res.backup_ref).startsWith('..'));
  assert.deepEqual(new Uint8Array(await readFile(res.backup_ref)), v1);
  assert.deepEqual(new Uint8Array(await readFile(path.join(root, 'i18n/copy.json'))), v2);
  assert.deepEqual(await tempLeftovers(path.join(root, 'i18n')), []);
});

test('atomicReplaceFile: creates temp file with mode 0o600 and restores original file mode', async (t: TestContext) => {
  if (process.platform === 'win32') return t.skip('POSIX file modes are not enforced on Windows');

  const root = await workspace({ 'app/copy.json': '{"a":1}\n' });
  const target = path.join(root, 'app/copy.json');
  await chmod(target, 0o640);

  const observed: { tempName?: string; tempMode?: number; createdTempMode?: number } = {};
  atomicReplaceFile({
    root,
    rel: 'app/copy.json',
    content: u8('{"a":2}\n'),
    expectedHash: sha256Hex('{"a":1}\n'),
    onBeforeRename: () => {
      const tmps = readdirSync(path.join(root, 'app')).filter(f => f.endsWith('.tmp'));
      assert.equal(tmps.length, 1);
      observed.tempName = tmps[0];
      observed.tempMode = statSync(path.join(root, 'app', tmps[0])).mode & 0o777;
    },
  });

  assert.ok(observed.tempName?.startsWith('.copy.json.'));
  assert.equal(observed.tempMode, 0o600);
  assert.equal((await stat(target)).mode & 0o777, 0o640);
  assert.deepEqual(await tempLeftovers(path.join(root, 'app')), []);

  atomicReplaceFile({
    root,
    rel: 'app/new.json',
    content: u8('{}\n'),
    expectedHash: null,
    onBeforeRename: () => {
      const tmps = readdirSync(path.join(root, 'app')).filter(f => f.endsWith('.tmp'));
      assert.equal(tmps.length, 1);
      observed.createdTempMode = statSync(path.join(root, 'app', tmps[0])).mode & 0o777;
    },
  });
  assert.equal(observed.createdTempMode, 0o600);
  assert.equal((await stat(path.join(root, 'app/new.json'))).mode & 0o777, 0o644);
  assert.deepEqual(await tempLeftovers(path.join(root, 'app')), []);
});

test('atomicReplaceFile: pre-rename CAS detects external rewrite, deletion, and creation and cleans temp + backup', async () => {
  const root = await workspace({ 'a.json': 'base\n', 'b.json': 'base\n' });
  const backupDir = await tmpdir('wle-atomic-cas-bak-');
  const external = u8('external-edit\n');

  assert.throws(
    () => atomicReplaceFile({
      root,
      rel: 'a.json',
      content: u8('mine\n'),
      expectedHash: sha256Hex('base\n'),
      backupDir,
      onBeforeRename: () => writeFileSync(path.join(root, 'a.json'), external),
    }),
    (e: unknown) => isCode('STALE_BASE_HASH')(e) && (e as SourceError).detail.current_hash === sha256Hex(external),
  );
  assert.deepEqual(new Uint8Array(await readFile(path.join(root, 'a.json'))), external);
  assert.deepEqual(await tempLeftovers(root), []);
  assert.deepEqual(await readdir(backupDir), []);

  assert.throws(
    () => atomicReplaceFile({
      root,
      rel: 'b.json',
      content: u8('mine\n'),
      expectedHash: sha256Hex('base\n'),
      backupDir,
      onBeforeRename: () => rmSync(path.join(root, 'b.json')),
    }),
    (e: unknown) => isCode('STALE_BASE_HASH')(e) && (e as SourceError).detail.current_hash === null,
  );
  assert.equal(existsSync(path.join(root, 'b.json')), false);
  assert.deepEqual(await tempLeftovers(root), []);
  assert.deepEqual(await readdir(backupDir), []);

  assert.throws(
    () => atomicReplaceFile({
      root,
      rel: 'racing.json',
      content: u8('mine\n'),
      expectedHash: null,
      backupDir,
      onBeforeRename: () => writeFileSync(path.join(root, 'racing.json'), 'theirs\n'),
    }),
    (e: unknown) => isCode('EXISTS')(e) && (e as SourceError).detail.current_hash === sha256Hex('theirs\n'),
  );
  assert.equal(await readFile(path.join(root, 'racing.json'), 'utf8'), 'theirs\n');
  assert.deepEqual(await tempLeftovers(root), []);
  assert.deepEqual(await readdir(backupDir), []);
});

test('atomicReplaceFile: refuses symlinks (upfront and mid-flight), path traversal, and out-of-scope paths', async (t: TestContext) => {
  const root = await workspace({ 'allowed/a.json': 'base\n', 'other/b.json': 'b\n' });
  const outside = await workspace({ 'secret.json': 'base\n' });
  const backupDir = await tmpdir('wle-atomic-sym-bak-');

  for (const bad of ['../escape.json', 'allowed/../../escape.json', '/abs/path.json', 'a\0b.json', '.git/config']) {
    assert.throws(
      () => atomicReplaceFile({ root, rel: bad, content: u8('x'), expectedHash: null }),
      isCode('PATH_TRAVERSAL'),
      bad,
    );
  }

  assert.throws(
    () => atomicReplaceFile({ root, rel: 'other/b.json', content: u8('x'), expectedHash: sha256Hex('b\n'), scopeFolders: ['allowed'] }),
    isCode('OUTSIDE_SCOPE'),
  );

  try {
    await symlink(path.join(outside, 'secret.json'), path.join(root, 'link.json'));
    await symlink(outside, path.join(root, 'linked-dir'), 'junction');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EPERM') return t.skip('symlinks need privileges');
    throw e;
  }

  const beforeOutside = await treeHashes(outside);
  assert.throws(
    () => atomicReplaceFile({ root, rel: 'link.json', content: u8('x'), expectedHash: sha256Hex('base\n') }),
    isCode('SYMLINK_FORBIDDEN'),
  );
  assert.throws(
    () => atomicReplaceFile({ root, rel: 'linked-dir/new.json', content: u8('x'), expectedHash: null }),
    isCode('SYMLINK_FORBIDDEN'),
  );

  assert.throws(
    () => atomicReplaceFile({
      root,
      rel: 'allowed/a.json',
      content: u8('replaced\n'),
      expectedHash: sha256Hex('base\n'),
      backupDir,
      onBeforeRename: () => {
        rmSync(path.join(root, 'allowed/a.json'));
        symlinkSync(path.join(outside, 'secret.json'), path.join(root, 'allowed/a.json'));
      },
    }),
    isCode('SYMLINK_FORBIDDEN'),
  );
  assert.deepEqual(await treeHashes(outside), beforeOutside);
  assert.deepEqual(await tempLeftovers(path.join(root, 'allowed')), []);
  assert.deepEqual(await readdir(backupDir), []);
});

test('LocalFsAdapter.write_atomic still refuses non-.md files such as .xcstrings and .json with DIALECT_VIOLATION', async () => {
  const root = await workspace({
    'foo.xcstrings': '{"sourceLanguage":"en","strings":{}}\n',
    'copy.json': '{"hero":"hello"}\n',
  });
  const before = await treeHashes(root);
  const adapter = createLocalFsAdapter({ rootPath: root, dialectProfile: 'plain' });

  await assert.rejects(
    adapter.write_atomic('foo.xcstrings', u8('{"sourceLanguage":"en","strings":{"a":{}}}\n'), sha256Hex('{"sourceLanguage":"en","strings":{}}\n')),
    isCode('DIALECT_VIOLATION'),
  );
  await assert.rejects(
    adapter.write_atomic('new.xcstrings', u8('{}\n'), null),
    isCode('DIALECT_VIOLATION'),
  );
  await assert.rejects(
    adapter.write_atomic('copy.json', u8('{"hero":"hi"}\n'), sha256Hex('{"hero":"hello"}\n')),
    isCode('DIALECT_VIOLATION'),
  );
  await assert.rejects(
    adapter.write_atomic('i18n/ja.json', u8('{}\n'), null),
    isCode('DIALECT_VIOLATION'),
  );

  assert.deepEqual(await treeHashes(root), before);
});
