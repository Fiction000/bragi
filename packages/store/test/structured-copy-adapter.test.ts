import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  createStructuredCopyAdapter,
  defaultExecGit,
  detectThreeWayConflicts,
  sha256Hex,
  SourceError,
  type CopyEdit,
  type ExecGh,
} from '../src/index.ts';

const execFileAsync = promisify(execFile);
const FIXTURES = path.resolve(import.meta.dirname, 'fixtures/copy');

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
  return stdout.trim();
}

async function setupGitRepoWithBareRemote(
  t: { after: (fn: () => Promise<void> | void) => void },
  fixtureName: string,
  relPath: string,
) {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-copy-adapter-')));
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const remoteDir = path.join(tmp, 'remote.git');
  const repoDir = path.join(tmp, 'repo');
  const worktreeBaseDir = path.join(tmp, 'worktrees');

  await mkdir(remoteDir, { recursive: true });
  await mkdir(repoDir, { recursive: true });
  await git(remoteDir, ['init', '--bare', '--initial-branch=main']);

  await git(repoDir, ['init', '--initial-branch=main']);
  await git(repoDir, ['config', 'user.name', 'Test Author']);
  await git(repoDir, ['config', 'user.email', 'test@example.com']);
  await git(repoDir, ['config', 'commit.gpgsign', 'false']);
  await git(repoDir, ['config', 'core.autocrlf', 'false']);

  const target = path.join(repoDir, ...relPath.split('/'));
  await mkdir(path.dirname(target), { recursive: true });
  await cp(path.join(FIXTURES, fixtureName), target);
  await writeFile(path.join(repoDir, 'README.md'), '# Sample App\n');

  await git(repoDir, ['add', '.']);
  await git(repoDir, ['commit', '-m', 'Initial commit']);
  await git(repoDir, ['remote', 'add', 'origin', remoteDir]);
  await git(repoDir, ['push', '-u', 'origin', 'main']);

  return { tmp, remoteDir, repoDir, worktreeBaseDir, target };
}

test('StructuredCopyAdapter: xcstrings read -> plan -> worktree commitAndOpenPr leaves user checkout untouched and diffs only changed lines', async (t) => {
  const { repoDir, remoteDir, worktreeBaseDir, target } = await setupGitRepoWithBareRemote(
    t,
    'sample-app.xcstrings',
    'App/Localizable.xcstrings',
  );

  // Add dirty uncommitted file in user's checkout to prove we never touch it
  const dirtyFile = path.join(repoDir, 'dirty.txt');
  await writeFile(dirtyFile, 'uncommitted local work\n');
  const originalBytes = await readFile(target);
  const originalHash = sha256Hex(originalBytes);

  const adapter = createStructuredCopyAdapter({
    sourceId: 'sample-app',
    label: 'サンプル アプリ',
    kind: 'xcstrings',
    repoRoot: repoDir,
    fileRel: 'App/Localizable.xcstrings',
    locales: ['ja', 'en'],
    github: { owner: 'Fiction000', repo: 'sample-app', base: 'main' },
  });

  assert.equal(adapter.kind, 'xcstrings');
  assert.equal(adapter.capabilities.supports_pr, true);
  assert.equal(adapter.capabilities.max_file_bytes, 8 * 1024 * 1024);

  const readRes = await adapter.read();
  assert.equal(readRes.content_hash, originalHash);
  assert.equal(readRes.catalog.catalog_id, adapter.catalog_id);
  assert.equal(readRes.catalog.adapter, 'xcstrings');
  assert.ok(readRes.catalog.entries.length > 0);

  const startEntry = readRes.catalog.entries.find(e => e.label === 'Start Session');
  assert.ok(startEntry, 'Start Session entry should exist');
  const beforeVal = startEntry.locales.ja?.unit?.value ?? null;
  assert.equal(beforeVal, 'セッションを始める');

  const edits: CopyEdit[] = [
    {
      entry_id: startEntry.id,
      locale: 'ja',
      before: beforeVal,
      after: 'セッションを開始',
    },
  ];

  // Plan does not touch disk
  const plan = await adapter.plan(edits, { content_hash: readRes.content_hash });
  assert.equal(plan.before_hash, originalHash);
  assert.notEqual(plan.after_hash, originalHash);
  assert.equal(plan.untouched_ranges_verified, true);
  assert.equal(plan.patches.length, 1);
  assert.equal(sha256Hex(await readFile(target)), originalHash, 'plan() must not write to disk');

  // Stale base hash rejected by plan()
  await assert.rejects(
    () => adapter.plan(edits, { content_hash: '0'.repeat(64) }),
    (err: unknown) => err instanceof SourceError && err.code === 'STALE_BASE_HASH',
  );

  // Stub gh CLI
  const ghCalls: Array<{ args: readonly string[]; input?: string }> = [];
  const execGh: ExecGh = async (args, opts) => {
    ghCalls.push({ args, input: opts.input });
    return { code: 0, stdout: 'https://github.com/Fiction000/sample-app/pull/42\n', stderr: '' };
  };

  const prRes = await adapter.commitAndOpenPr(plan, {
    branch: 'bragi/copy-sample-20261212',
    title: 'copy: update Start Session label',
    body: 'Updated 1 copy entry via Bragi.',
    confirmed: true,
    worktreeBaseDir,
    execGh,
  });

  assert.equal(prRes.action, 'created');
  assert.equal(prRes.number, 42);
  assert.equal(prRes.url, 'https://github.com/Fiction000/sample-app/pull/42');
  assert.equal(prRes.branch, 'bragi/copy-sample-20261212');
  assert.equal(prRes.base, 'main');
  assert.equal(prRes.content_hash, plan.after_hash);
  assert.match(prRes.commit_sha, /^[0-9a-f]{40}$/);

  // User checkout is completely untouched
  assert.equal(sha256Hex(await readFile(target)), originalHash, 'user checkout file must be unchanged');
  assert.equal(await readFile(dirtyFile, 'utf8'), 'uncommitted local work\n');
  assert.equal(await git(repoDir, ['symbolic-ref', '--short', 'HEAD']), 'main');
  // Parent repo has neither a leftover local branch nor .git/config tracking entry
  const localBranches = (await git(repoDir, ['for-each-ref', '--format=%(refname)', 'refs/heads'])).split('\n').filter(Boolean);
  assert.deepEqual(localBranches, ['refs/heads/main'], 'parent repo must not retain temporary PR branch');
  const gitConfig = await readFile(path.join(repoDir, '.git', 'config'), 'utf8');
  assert.ok(!gitConfig.includes('bragi/copy-sample-20261212'), 'parent .git/config must not have tracking config for PR branch');

  // Temporary worktree was cleaned up
  const wtList = await git(repoDir, ['worktree', 'list', '--porcelain']);
  assert.equal(wtList.split('\n').filter(l => l.startsWith('worktree ')).length, 1, 'temp worktree must be removed');

  // Remote bare repo received the branch with a 1-line diff
  const numstat = await git(remoteDir, ['diff', '--numstat', 'main..bragi/copy-sample-20261212']);
  assert.equal(numstat, '1\t1\tApp/Localizable.xcstrings');

  const remoteFile = await git(remoteDir, ['show', 'bragi/copy-sample-20261212:App/Localizable.xcstrings']);
  assert.ok(remoteFile.includes('"value": "セッションを開始"'));
  assert.equal(ghCalls.length, 1);
  assert.ok(ghCalls[0].args.includes('--head=bragi/copy-sample-20261212'));
  assert.ok(ghCalls[0].args.includes('--base=main'));
});

test('StructuredCopyAdapter: json read -> plan -> worktree commitAndOpenPr E2E', async (t) => {
  const { repoDir, remoteDir, worktreeBaseDir, target } = await setupGitRepoWithBareRemote(
    t,
    'sample-nested.json',
    'site/copy.json',
  );

  const adapter = createStructuredCopyAdapter({
    sourceId: 'web-site',
    label: 'Web Site',
    kind: 'json',
    repoRoot: repoDir,
    fileRel: 'site/copy.json',
    locales: ['ja'],
    github: { owner: 'Fiction000', repo: 'web-site', base: 'main' },
  });

  const { catalog, content_hash } = await adapter.read();
  assert.equal(catalog.adapter, 'json');
  const firstEntry = catalog.entries[0];
  assert.ok(firstEntry);
  const oldVal = firstEntry.locales.ja?.unit?.value ?? '';

  const plan = await adapter.plan(
    [{ entry_id: firstEntry.id, locale: 'ja', before: oldVal, after: '新しい見出し' }],
    { content_hash },
  );

  const execGh: ExecGh = async () => ({
    code: 0,
    stdout: 'https://github.com/Fiction000/web-site/pull/7\n',
    stderr: '',
  });

  const pr = await adapter.commitAndOpenPr(plan, {
    branch: 'bragi/copy-web-1',
    title: 'copy: update heading',
    body: 'Update heading',
    confirmed: true,
    worktreeBaseDir,
    execGh,
  });

  assert.equal(pr.number, 7);
  assert.equal(sha256Hex(await readFile(target)), content_hash);
  const numstat = await git(remoteDir, ['diff', '--numstat', 'main..bragi/copy-web-1']);
  assert.equal(numstat, '1\t1\tsite/copy.json');
});

test('StructuredCopyAdapter: refuses confirmed !== true and main/master branches, and cleans worktree on gh failure', async (t) => {
  const { repoDir, worktreeBaseDir } = await setupGitRepoWithBareRemote(
    t,
    'sample-nested.json',
    'site/copy.json',
  );

  const adapter = createStructuredCopyAdapter({
    sourceId: 'web-site',
    label: 'Web Site',
    kind: 'json',
    repoRoot: repoDir,
    fileRel: 'site/copy.json',
    github: { owner: 'Fiction000', repo: 'web-site', base: 'main' },
  });

  const { catalog, content_hash } = await adapter.read();
  const entry = catalog.entries[0]!;
  const plan = await adapter.plan(
    [{ entry_id: entry.id, locale: 'ja', before: entry.locales.ja!.unit!.value, after: '更新' }],
    { content_hash },
  );

  let ghCalled = false;
  const execGh: ExecGh = async () => {
    ghCalled = true;
    return { code: 0, stdout: 'https://github.com/Fiction000/web-site/pull/99\n', stderr: '' };
  };

  await assert.rejects(
    () => adapter.commitAndOpenPr(plan, {
      branch: 'bragi/copy-test',
      title: 'Test',
      body: 'Body',
      confirmed: false,
      worktreeBaseDir,
      execGh,
    }),
    (err: unknown) => err instanceof SourceError && err.code === 'READ_ONLY_SOURCE',
  );
  assert.equal(ghCalled, false);

  for (const badBranch of ['main', 'master', '-bad', 'has space']) {
    await assert.rejects(
      () => adapter.commitAndOpenPr(plan, {
        branch: badBranch,
        title: 'Test',
        body: 'Body',
        confirmed: true,
        worktreeBaseDir,
        execGh,
      }),
      (err: unknown) => err instanceof SourceError && (err.code === 'DIALECT_VIOLATION' || err.code === 'READ_ONLY_SOURCE'),
      `branch "${badBranch}" must be rejected`,
    );
  }
  assert.equal(ghCalled, false);

  // Even when gh fails, temporary worktree is cleaned up
  const failingGh: ExecGh = async () => ({ code: 1, stdout: '', stderr: 'HTTP 401: requires authentication' });
  await assert.rejects(
    () => adapter.commitAndOpenPr(plan, {
      branch: 'bragi/copy-fail-cleanup',
      title: 'Test',
      body: 'Body',
      confirmed: true,
      worktreeBaseDir,
      execGh: failingGh,
    }),
    (err: unknown) => err instanceof SourceError && err.code === 'AUTH_REQUIRED',
  );
  const wtList = await git(repoDir, ['worktree', 'list', '--porcelain']);
  assert.equal(wtList.split('\n').filter(l => l.startsWith('worktree ')).length, 1, 'worktree cleaned up after error');
});

test('StructuredCopyAdapter: refuses symlink paths and traversal outside root', async (t) => {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-copy-sym-')));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const repo = path.join(tmp, 'repo');
  const outside = path.join(tmp, 'outside.json');
  await mkdir(repo, { recursive: true });
  await writeFile(outside, '{"a":"b"}\n');
  await symlink(outside, path.join(repo, 'link.json'));

  assert.throws(
    () => createStructuredCopyAdapter({
      sourceId: 'sym',
      label: 'Sym',
      kind: 'json',
      repoRoot: repo,
      fileRel: '../outside.json',
    }),
    (err: unknown) => err instanceof SourceError && err.code === 'PATH_TRAVERSAL',
  );

  const symAdapter = createStructuredCopyAdapter({
    sourceId: 'sym',
    label: 'Sym',
    kind: 'json',
    repoRoot: repo,
    fileRel: 'link.json',
  });
  await assert.rejects(
    () => symAdapter.read(),
    (err: unknown) => err instanceof SourceError && err.code === 'SYMLINK_FORBIDDEN',
  );

  // Unsafe catalogId containing traversal or path separators must be rejected
  for (const badCatalogId of ['../escape', 'cat_a/b', 'cat_a\\b', 'not-a-cat-id'] as unknown as Array<`cat_${string}`>) {
    assert.throws(
      () => createStructuredCopyAdapter({
        sourceId: 'sym',
        label: 'Sym',
        kind: 'json',
        repoRoot: repo,
        fileRel: 'link.json',
        catalogId: badCatalogId,
      }),
      (err: unknown) => err instanceof SourceError && (err.code === 'PATH_TRAVERSAL' || err.code === 'DIALECT_VIOLATION'),
      `bad catalogId "${badCatalogId}" must be rejected`,
    );
  }
});

test('StructuredCopyAdapter: retry with same branch after gh failure succeeds and leaves parent repo clean', async (t) => {
  const { repoDir, remoteDir, worktreeBaseDir } = await setupGitRepoWithBareRemote(
    t,
    'sample-nested.json',
    'site/copy.json',
  );

  const adapter = createStructuredCopyAdapter({
    sourceId: 'web-site',
    label: 'Web Site',
    kind: 'json',
    repoRoot: repoDir,
    fileRel: 'site/copy.json',
    github: { owner: 'Fiction000', repo: 'web-site', base: 'main' },
  });

  const { catalog, content_hash } = await adapter.read();
  const entry = catalog.entries[0]!;
  const plan = await adapter.plan(
    [{ entry_id: entry.id, locale: 'ja', before: entry.locales.ja!.unit!.value, after: '再試行テスト' }],
    { content_hash },
  );

  const branch = 'bragi/copy-retry-branch';
  // First attempt: push succeeds to remote, then gh fails
  await assert.rejects(
    () => adapter.commitAndOpenPr(plan, {
      branch,
      title: 'copy: retry test',
      body: 'Attempt 1',
      confirmed: true,
      worktreeBaseDir,
      execGh: async () => ({ code: 1, stdout: '', stderr: 'HTTP 401: requires authentication' }),
    }),
    (err: unknown) => err instanceof SourceError && err.code === 'AUTH_REQUIRED',
  );

  // Parent repo must not have local branch or tracking entry
  const branchesAfterFail = (await git(repoDir, ['for-each-ref', '--format=%(refname)', 'refs/heads'])).split('\n').filter(Boolean);
  assert.deepEqual(branchesAfterFail, ['refs/heads/main']);
  const cfgAfterFail = await readFile(path.join(repoDir, '.git', 'config'), 'utf8');
  assert.ok(!cfgAfterFail.includes(branch));

  // Second attempt with the SAME branch name without allowOverwriteExistingBranch/existingPrNumber is refused (PUSH_REJECTED)
  await assert.rejects(
    () => adapter.commitAndOpenPr(plan, {
      branch,
      title: 'copy: retry test',
      body: 'Attempt 2 without overwrite opt-in',
      confirmed: true,
      worktreeBaseDir,
      execGh: async () => ({ code: 0, stdout: 'https://github.com/Fiction000/web-site/pull/55\n', stderr: '' }),
    }),
    (err: unknown) => err instanceof SourceError && err.code === 'PUSH_REJECTED',
  );

  // Explicit retry with allowOverwriteExistingBranch: true on a bragi/ branch succeeds via --force-with-lease
  const pr = await adapter.commitAndOpenPr(plan, {
    branch,
    title: 'copy: retry test',
    body: 'Attempt 2',
    confirmed: true,
    allowOverwriteExistingBranch: true,
    worktreeBaseDir,
    execGh: async () => ({ code: 0, stdout: 'https://github.com/Fiction000/web-site/pull/55\n', stderr: '' }),
  });
  assert.equal(pr.action, 'created');
  assert.equal(pr.number, 55);
  assert.equal(pr.branch, branch);

  // Remote branch points to the new commit; parent repo still clean
  const remoteHead = await git(remoteDir, ['rev-parse', `refs/heads/${branch}`]);
  assert.equal(remoteHead, pr.commit_sha);
  const branchesAfterOk = (await git(repoDir, ['for-each-ref', '--format=%(refname)', 'refs/heads'])).split('\n').filter(Boolean);
  assert.deepEqual(branchesAfterOk, ['refs/heads/main']);
  const cfgAfterOk = await readFile(path.join(repoDir, '.git', 'config'), 'utf8');
  assert.ok(!cfgAfterOk.includes(branch));
});

test('StructuredCopyAdapter: existingPrNumber updates an existing remote PR branch without polluting parent repo', async (t) => {
  const { repoDir, remoteDir, worktreeBaseDir } = await setupGitRepoWithBareRemote(
    t,
    'sample-nested.json',
    'site/copy.json',
  );

  const adapter = createStructuredCopyAdapter({
    sourceId: 'web-site',
    label: 'Web Site',
    kind: 'json',
    repoRoot: repoDir,
    fileRel: 'site/copy.json',
    github: { owner: 'Fiction000', repo: 'web-site', base: 'main' },
  });

  const { catalog, content_hash } = await adapter.read();
  const entry = catalog.entries[0]!;
  const branch = 'bragi/copy-existing-pr';

  // First push creates PR #42 on the remote branch
  const plan1 = await adapter.plan(
    [{ entry_id: entry.id, locale: 'ja', before: entry.locales.ja!.unit!.value, after: '初版テキスト' }],
    { content_hash },
  );
  const pr1 = await adapter.commitAndOpenPr(plan1, {
    branch,
    title: 'copy: initial PR',
    body: 'v1',
    confirmed: true,
    worktreeBaseDir,
    execGh: async () => ({ code: 0, stdout: 'https://github.com/Fiction000/web-site/pull/42\n', stderr: '' }),
  });
  assert.equal(pr1.action, 'created');
  assert.equal(pr1.number, 42);

  // Second push updates existing PR #42 with revised copy from base (non-fast-forward relative to pr1)
  const plan2 = await adapter.plan(
    [{ entry_id: entry.id, locale: 'ja', before: entry.locales.ja!.unit!.value, after: '改訂版テキスト' }],
    { content_hash },
  );
  const ghCalls: Array<readonly string[]> = [];
  const pr2 = await adapter.commitAndOpenPr(plan2, {
    branch,
    title: 'copy: updated PR',
    body: 'v2',
    confirmed: true,
    existingPrNumber: 42,
    worktreeBaseDir,
    execGh: async (args) => {
      ghCalls.push(args);
      return { code: 0, stdout: 'https://github.com/Fiction000/web-site/pull/42\n', stderr: '' };
    },
  });
  assert.equal(pr2.action, 'updated');
  assert.equal(pr2.number, 42);
  assert.notEqual(pr2.commit_sha, pr1.commit_sha);
  assert.ok(ghCalls[0]?.includes('edit'));

  const remoteFile = await git(remoteDir, ['show', `${branch}:site/copy.json`]);
  assert.ok(remoteFile.includes('改訂版テキスト'));
  const localBranches = (await git(repoDir, ['for-each-ref', '--format=%(refname)', 'refs/heads'])).split('\n').filter(Boolean);
  assert.deepEqual(localBranches, ['refs/heads/main']);
  const gitConfig = await readFile(path.join(repoDir, '.git', 'config'), 'utf8');
  assert.ok(!gitConfig.includes(branch));
});

test('StructuredCopyAdapter: rejects branch === baseBranch, non-bragi/ branches, and existing remote branches without overwrite opt-in', async (t) => {
  const { repoDir, remoteDir, worktreeBaseDir } = await setupGitRepoWithBareRemote(
    t,
    'sample-nested.json',
    'site/copy.json',
  );

  // Create custom base branch `develop`, an existing human branch `feature/existing`, and an existing `bragi/copy-dup` on remote
  await git(repoDir, ['push', 'origin', 'HEAD:refs/heads/develop']);
  await git(repoDir, ['push', 'origin', 'HEAD:refs/heads/feature/existing']);
  await git(repoDir, ['push', 'origin', 'HEAD:refs/heads/bragi/copy-dup']);
  const featureShaBefore = await git(remoteDir, ['rev-parse', 'refs/heads/feature/existing']);
  const dupShaBefore = await git(remoteDir, ['rev-parse', 'refs/heads/bragi/copy-dup']);

  const adapter = createStructuredCopyAdapter({
    sourceId: 'web-site',
    label: 'Web Site',
    kind: 'json',
    repoRoot: repoDir,
    fileRel: 'site/copy.json',
    github: { owner: 'Fiction000', repo: 'web-site', base: 'develop' },
  });

  const { catalog, content_hash } = await adapter.read();
  const entry = catalog.entries[0]!;
  const plan = await adapter.plan(
    [{ entry_id: entry.id, locale: 'ja', before: entry.locales.ja!.unit!.value, after: '変更テスト' }],
    { content_hash },
  );

  let ghCalled = false;
  const execGh: ExecGh = async () => {
    ghCalled = true;
    return { code: 0, stdout: 'https://github.com/Fiction000/web-site/pull/99\n', stderr: '' };
  };

  // 1. branch === baseBranch (`develop`) must be rejected
  await assert.rejects(
    () => adapter.commitAndOpenPr(plan, {
      branch: 'develop',
      base: 'develop',
      title: 'Push to develop',
      body: 'Should fail',
      confirmed: true,
      worktreeBaseDir,
      execGh,
    }),
    (err: unknown) => err instanceof SourceError && (err.code === 'READ_ONLY_SOURCE' || err.code === 'DIALECT_VIOLATION'),
  );

  // 2. Non-bragi/ existing remote branch (`feature/existing`) must be rejected even with existingPrNumber
  await assert.rejects(
    () => adapter.commitAndOpenPr(plan, {
      branch: 'feature/existing',
      base: 'develop',
      title: 'Overwrite human branch',
      body: 'Should fail',
      confirmed: true,
      existingPrNumber: 10,
      worktreeBaseDir,
      execGh,
    }),
    (err: unknown) => err instanceof SourceError && err.code === 'DIALECT_VIOLATION',
  );
  assert.equal(await git(remoteDir, ['rev-parse', 'refs/heads/feature/existing']), featureShaBefore, 'human branch must remain untouched');

  // 2b. Invalid refname patterns under bragi/ (dot-leading segment, @{, trailing dot) must be rejected
  for (const badRef of ['bragi/.hidden', 'bragi/foo@{1}', 'bragi/foo.', 'bragi/', '@']) {
    await assert.rejects(
      () => adapter.commitAndOpenPr(plan, {
        branch: badRef,
        base: 'develop',
        title: 'Bad ref',
        body: 'Should fail',
        confirmed: true,
        worktreeBaseDir,
        execGh,
      }),
      (err: unknown) => err instanceof SourceError && err.code === 'DIALECT_VIOLATION',
      `bad ref "${badRef}" must be rejected`,
    );
  }

  // 3. Existing remote `bragi/copy-dup` without existingPrNumber must be rejected with PUSH_REJECTED
  await assert.rejects(
    () => adapter.commitAndOpenPr(plan, {
      branch: 'bragi/copy-dup',
      base: 'develop',
      title: 'Duplicate new PR branch',
      body: 'Should fail',
      confirmed: true,
      worktreeBaseDir,
      execGh,
    }),
    (err: unknown) => err instanceof SourceError && err.code === 'PUSH_REJECTED',
  );
  assert.equal(await git(remoteDir, ['rev-parse', 'refs/heads/bragi/copy-dup']), dupShaBefore, 'existing bragi/ branch must remain untouched');
  assert.equal(ghCalled, false);

  // 4. Existing remote `bragi/copy-dup` WITH existingPrNumber succeeds
  const updated = await adapter.commitAndOpenPr(plan, {
    branch: 'bragi/copy-dup',
    base: 'develop',
    title: 'Update existing PR',
    body: 'Should succeed',
    confirmed: true,
    existingPrNumber: 77,
    worktreeBaseDir,
    execGh,
  });
  assert.equal(updated.action, 'updated');
  assert.equal(updated.number, 77);
  assert.notEqual(await git(remoteDir, ['rev-parse', 'refs/heads/bragi/copy-dup']), dupShaBefore);
});

test('detectThreeWayConflicts: handles clean apply, same-edit skip, true conflict, and upstream deletion', async () => {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-copy-3way-')));
  try {
    const file = path.join(tmp, 'copy.json');
    await writeFile(file, JSON.stringify({
      clean: 'Base Clean',
      same: 'Base Same',
      conflict: 'Base Conflict',
      deleted: 'Base Deleted',
    }, null, 2) + '\n');

    const adapter = createStructuredCopyAdapter({
      sourceId: 'app',
      label: 'App',
      kind: 'json',
      repoRoot: tmp,
      fileRel: 'copy.json',
    });

    const { catalog: baseCatalog } = await adapter.read();
    const byLabel = (cat: typeof baseCatalog, label: string) => cat.entries.find(e => e.label === label)!;

    // Simulate upstream changes
    await writeFile(file, JSON.stringify({
      clean: 'Base Clean',
      same: 'Author Same',
      conflict: 'Upstream Conflict',
      // `deleted` removed upstream
    }, null, 2) + '\n');

    const { catalog: currentCatalog } = await adapter.read();

    const edits: CopyEdit[] = [
      { entry_id: byLabel(baseCatalog, 'clean').id, locale: 'ja', before: 'Base Clean', after: 'Author Clean' },
      { entry_id: byLabel(baseCatalog, 'same').id, locale: 'ja', before: 'Base Same', after: 'Author Same' },
      { entry_id: byLabel(baseCatalog, 'conflict').id, locale: 'ja', before: 'Base Conflict', after: 'Author Conflict' },
      { entry_id: byLabel(baseCatalog, 'deleted').id, locale: 'ja', before: 'Base Deleted', after: 'Author Deleted' },
    ];

    const res = detectThreeWayConflicts(edits, { baseCatalog, currentCatalog });
    assert.equal(res.has_conflicts, true);
    assert.equal(res.applicable.length, 1);
    assert.equal(res.applicable[0]!.entry_id, byLabel(baseCatalog, 'clean').id);
    assert.equal(res.skipped.length, 1);
    assert.equal(res.skipped[0]!.entry_id, byLabel(baseCatalog, 'same').id);
    assert.equal(res.conflicts.length, 2);

    const mod = res.conflicts.find(c => c.entry_id === byLabel(baseCatalog, 'conflict').id)!;
    assert.equal(mod.reason, 'modified_upstream');
    assert.equal(mod.base, 'Base Conflict');
    assert.equal(mod.theirs, 'Upstream Conflict');
    assert.equal(mod.ours, 'Author Conflict');

    const del = res.conflicts.find(c => c.entry_id === byLabel(baseCatalog, 'deleted').id)!;
    assert.equal(del.reason, 'deleted_upstream');
    assert.equal(del.base, 'Base Deleted');
    assert.equal(del.theirs, null);
    assert.equal(del.ours, 'Author Deleted');

    // Clean-only subset reports has_conflicts: false
    const cleanOnly = detectThreeWayConflicts(edits.slice(0, 2), { baseCatalog, currentCatalog });
    assert.equal(cleanOnly.has_conflicts, false);
    assert.equal(cleanOnly.applicable.length, 1);
    assert.equal(cleanOnly.skipped.length, 1);
    assert.equal(cleanOnly.conflicts.length, 0);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('defaultExecGit: sets non-interactive GIT_TERMINAL_PROMPT/GIT_SSH_COMMAND and enforces timeout', async (t) => {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-git-env-')));
  t.after(() => rm(tmp, { recursive: true, force: true }));

  // Verify GIT_TERMINAL_PROMPT=0 and default GIT_SSH_COMMAND=ssh -o BatchMode=yes via git alias/config expansion
  const envCopy = { ...process.env };
  delete envCopy.GIT_SSH_COMMAND;
  const res = await defaultExecGit(
    ['-c', 'alias.printenv=!printf "%s|%s" "$GIT_TERMINAL_PROMPT" "$GIT_SSH_COMMAND"', 'printenv'],
    { cwd: tmp, env: envCopy },
  );
  assert.equal(res.code, 0, res.stderr);
  assert.equal(res.stdout, '0|ssh -o BatchMode=yes');

  // Verify timeout terminates a hanging git command promptly and emits a timeout message
  const t0 = Date.now();
  const hung = await defaultExecGit(
    ['-c', 'alias.hang=!sleep 3', 'hang'],
    { cwd: tmp, timeoutMs: 200 },
  );
  const elapsed = Date.now() - t0;
  assert.notEqual(hung.code, 0, 'timed-out git command must return non-zero code');
  assert.match(hung.stderr, /timed out/i);
  assert.ok(elapsed < 2000, `expected timeout to fire well before 3s, took ${elapsed}ms`);
});
