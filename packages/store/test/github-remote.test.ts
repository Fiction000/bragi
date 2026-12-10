import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  BragiToolError, classifyGitError, createOrUpdatePr, fetchPrReviewComments, generateDocId, getSyncState, openStore, pathKeyFor, sourceIdFor, SourceError,
  upsertSyncState, type ExecGh, type Store,
} from '../src/index.ts';
import { tmpdir } from './helpers.ts';

interface Call { args: readonly string[]; cwd?: string; input?: string }
/** A gh that records every call and answers with `reply`. */
function fakeGh(reply: { code?: number; stdout?: string; stderr?: string } = {}): { exec: ExecGh; calls: Call[] } {
  const calls: Call[] = [];
  return { calls, exec: async (args, opts) => { calls.push({ args, ...opts }); return { code: reply.code ?? 0, stdout: reply.stdout ?? '', stderr: reply.stderr ?? '' }; } };
}
const isSource = (code: string) => (e: unknown) => e instanceof SourceError && e.code === code;
const PR = { cwd: '/repo', branch: 'bragi/essay-1', title: 'Essay 1', body: 'Body with $(rm -rf ~) and `ticks`', confirmed: true };

test('createOrUpdatePr: without confirmed: true, gh is never run and the call is READ_ONLY_SOURCE', async () => {
  for (const confirmed of [false, undefined, 'yes', 1] as unknown[]) {
    const gh = fakeGh({ stdout: 'https://github.com/o/r/pull/7\n' });
    await assert.rejects(createOrUpdatePr({ ...PR, confirmed: confirmed as boolean, execGh: gh.exec }),
      (e: unknown) => isSource('READ_ONLY_SOURCE')(e) && (e as Error).message === 'PR creation/update requires explicit confirmation');
    assert.equal(gh.calls.length, 0);
  }
});

test('createOrUpdatePr: main, master, an empty or blank branch, one starting with "-", and an empty title are refused before gh runs', async () => {
  const gh = fakeGh({ stdout: 'https://github.com/o/r/pull/7\n' });
  for (const branch of ['main', 'master', '', '  ', '-bad', '--force', ' feature']) {
    await assert.rejects(createOrUpdatePr({ ...PR, branch, execGh: gh.exec }), isSource('DIALECT_VIOLATION'), branch);
  }
  for (const base of ['-x', '', ' main', 'main ', 'ma in', 'main\n', 'ma\tin', 'ma\u0000in']) {
    await assert.rejects(createOrUpdatePr({ ...PR, base, execGh: gh.exec }), isSource('DIALECT_VIOLATION'), JSON.stringify(base));
  }
  await assert.rejects(createOrUpdatePr({ ...PR, title: '  ', execGh: gh.exec }), isSource('DIALECT_VIOLATION'));
  assert.equal(gh.calls.length, 0);
});

test('createOrUpdatePr: creating passes the body on stdin with --body-file -, every value as its own --flag=value argument', async () => {
  const gh = fakeGh({ stdout: 'Creating pull request…\nhttps://github.com/o/r/pull/42\n' });
  const r = await createOrUpdatePr({ ...PR, base: 'main', title: '-t: "quoted" $HOME', execGh: gh.exec });
  assert.deepEqual(r, { action: 'created', number: 42, url: 'https://github.com/o/r/pull/42' });
  assert.deepEqual(gh.calls, [{
    args: ['pr', 'create', '--head=bragi/essay-1', '--base=main', '--title=-t: "quoted" $HOME', '--body-file', '-'], cwd: '/repo', input: PR.body,
  }]);
  assert.ok(!gh.calls[0].args.some(a => a.includes('rm -rf')), 'the body never reaches argv');
});

test('createOrUpdatePr: an existing PR is edited (title and body only), the body again on stdin', async () => {
  const gh = fakeGh({ stdout: 'https://github.com/o/r/pull/9\n' });
  assert.deepEqual(await createOrUpdatePr({ ...PR, existingPrNumber: 9, execGh: gh.exec }), { action: 'updated', number: 9, url: 'https://github.com/o/r/pull/9' });
  assert.deepEqual(gh.calls[0].args, ['pr', 'edit', '9', '--title=Essay 1', '--body-file', '-']);
  assert.equal(gh.calls[0].input, PR.body);
  await assert.rejects(createOrUpdatePr({ ...PR, existingPrNumber: 0, execGh: gh.exec }), isSource('DIALECT_VIOLATION'));
});

test('createOrUpdatePr: a failing gh is classified, and its stderr (with a token in it) is not in the error', async () => {
  const token = 'ghp_' + 'A'.repeat(36);
  const gh = fakeGh({ code: 1, stderr: `HTTP 401: Bad credentials (https://api.github.com/graphql) token ${token}` });
  await assert.rejects(createOrUpdatePr({ ...PR, execGh: gh.exec }), (e: unknown) =>
    isSource('AUTH_REQUIRED')(e) && !JSON.stringify({ m: (e as Error).message, d: (e as SourceError).detail }).includes(token) && !(e as Error).message.includes('api.github.com'));
  const ok = fakeGh({ stdout: 'no url here' });
  await assert.rejects(createOrUpdatePr({ ...PR, execGh: ok.exec }), isSource('IO_ERROR'));
});

test('classifyGitError: signing, rejected push, auth, offline and the rest, each as a fixed summary without the log', () => {
  const cases: Array<[string, string]> = [
    ['error: gpg failed to sign the data\nfatal: failed to write commit object', 'SIGNING_FAILED'],
    ['error: cannot run gpg: No such file or directory', 'SIGNING_FAILED'],
    ['error: ssh-keygen -Y sign failed /secret/path/key', 'SIGNING_FAILED'],
    ['error: 1Password: agent returned an error\nfatal: failed to write commit object', 'SIGNING_FAILED'],
    [' ! [rejected]        main -> main (non-fast-forward)', 'PUSH_REJECTED'],
    ['hint: Updates were rejected because the remote contains work (fetch first)', 'PUSH_REJECTED'],
    ['To get started with GitHub CLI, please run:  gh auth login', 'AUTH_REQUIRED'],
    ['You are not logged into any GitHub hosts.', 'AUTH_REQUIRED'],
    ['git@github.com: Permission denied (publickey).', 'AUTH_REQUIRED'],
    ['remote: HTTP 401 authentication failed', 'AUTH_REQUIRED'],
    ['fatal: unable to access: Could not resolve host: github.com', 'NETWORK_OFFLINE'],
    ['error connecting to api.github.com: dial tcp: ENOTFOUND', 'NETWORK_OFFLINE'],
    ['connect ECONNREFUSED 127.0.0.1:443', 'NETWORK_OFFLINE'],
    ['ssh: connect to host github.com port 22: Operation timed out', 'NETWORK_OFFLINE'],
    ['Network is unreachable', 'NETWORK_OFFLINE'],
    ['GraphQL: Head sha can\'t be blank', 'IO_ERROR'],
  ];
  for (const [stderr, code] of cases) {
    const e = classifyGitError(stderr);
    assert.equal(e.code, code, stderr);
    assert.ok(!e.message.includes(stderr.trim().slice(0, 20)), `the raw log stays out: ${stderr}`);
    assert.deepEqual(e.detail, {});
  }
  assert.ok(!classifyGitError('error: ssh-keygen -Y sign failed /secret/path/key').message.includes('/secret/path'));
});

test('fetchPrReviewComments: one GraphQL call, unresolved threads only, normalized for comment.added', async () => {
  const thread = (id: string, isResolved: boolean, comments: Array<{ id: string; login: string | null; body: string }>) => ({
    id, isResolved, path: 'essays/one.md', line: 12, comments: { nodes: comments.map(c => ({ id: c.id, author: c.login ? { login: c.login } : null, body: c.body, createdAt: '2026-12-10T00:00:00Z' })) },
  });
  const gh = fakeGh({ stdout: JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: [
    thread('T1', false, [{ id: 'C1', login: 'rev', body: 'too long' }, { id: 'C2', login: null, body: 'agree' }]),
    thread('T2', true, [{ id: 'C3', login: 'rev', body: 'done' }]),
  ] } } } } }) });
  const out = await fetchPrReviewComments({ owner: 'o', repo: 'r', prNumber: 5, execGh: gh.exec });
  assert.deepEqual(out.map(c => [c.comment_id, c.author, c.body, c.resolved, c.origin, c.pr_number, c.path, c.line]), [
    ['C1', 'rev', 'too long', false, 'github_review', 5, 'essays/one.md', 12],
    ['C2', 'ghost', 'agree', false, 'github_review', 5, 'essays/one.md', 12],
  ]);
  assert.equal(gh.calls.length, 1);
  assert.deepEqual(gh.calls[0].args.slice(0, 2), ['api', 'graphql']);
  assert.ok(gh.calls[0].args.includes('-F') && gh.calls[0].args.includes('number=5') && gh.calls[0].args.includes('owner=o'));
  assert.ok(gh.calls[0].args.some(a => a.startsWith('query=') && a.includes('reviewThreads') && a.includes('comments(first: 20)')));

  await assert.rejects(fetchPrReviewComments({ owner: 'o', repo: 'r', prNumber: 5, execGh: fakeGh({ stdout: JSON.stringify({ errors: [{ message: 'Bad credentials' }] }) }).exec }), isSource('AUTH_REQUIRED'));
  await assert.rejects(fetchPrReviewComments({ owner: 'o', repo: 'r', prNumber: 5, execGh: fakeGh({ stdout: '<html>' }).exec }), isSource('IO_ERROR'));
  await assert.rejects(fetchPrReviewComments({ owner: 'o;x', repo: 'r', prNumber: 5, execGh: gh.exec }), isSource('DIALECT_VIOLATION'));
});

async function storeWithDoc(t: { after: (fn: () => void) => void }): Promise<{ store: Store; docId: string }> {
  const root = await tmpdir('wle-sync-');
  const store = openStore({ stateDir: path.join(root, 'state'), workspaceKey: 'd'.repeat(32) });
  t.after(() => store.close());
  const NOW = '2026-12-11T00:00:00.000Z', source_id = sourceIdFor('file:///repo'), docId = generateDocId();
  store.db.prepare(`INSERT INTO sources (source_id, kind, source_uri, root_realpath, dialect_profile, capabilities_json, created_at, updated_at)
    VALUES (?, 'github', 'file:///repo', '/repo', 'plain', '{}', ?, ?)`).run(source_id, NOW, NOW);
  store.db.prepare(`INSERT INTO documents (doc_id, source_id, relative_path, path_key, dialect_profile, title, content_hash, byte_size, mtime_ns, enc_bom, enc_eol,
      frontmatter_json, folder, updated_ms, indexed_at, slug, search_text, summary)
    VALUES (?, ?, 'a.md', ?, 'plain', 'a', ?, 1, 1, 0, 'lf', '{}', '', 1, ?, 'a', 'a', '')`).run(docId, source_id, pathKeyFor('a.md'), 'e'.repeat(64), NOW);
  return { store, docId };
}

test('sync_state: upsert records what is given, keeps what is left out, clears with null; get reads it back', async t => {
  const { store, docId } = await storeWithDoc(t);
  assert.equal(getSyncState(store, docId), null);
  const first = upsertSyncState(store, { doc_id: docId, git_head_sha: 'abc', remote_pr_number: 12, remote_pr_state: 'open', ci_state: 'pending', last_synced_at: '2026-12-11T01:00:00.000Z' });
  assert.deepEqual(first, {
    doc_id: docId, git_head_sha: 'abc', git_blob_sha: null, remote_pr_number: 12, remote_pr_state: 'open', ci_state: 'pending', gate_verdict: null,
    last_synced_at: '2026-12-11T01:00:00.000Z', last_error: null,
  });
  const second = upsertSyncState(store, { doc_id: docId, ci_state: 'success', gate_verdict: 'pass', last_error: null, git_head_sha: null });
  assert.deepEqual([second.remote_pr_number, second.remote_pr_state, second.ci_state, second.gate_verdict, second.git_head_sha], [12, 'open', 'success', 'pass', null]);
  assert.notEqual(second.last_synced_at, first.last_synced_at);
  assert.deepEqual(getSyncState(store, docId), second);
  assert.throws(() => upsertSyncState(store, { doc_id: docId, ci_state: 'green' as 'success' }), (e: unknown) => e instanceof BragiToolError && e.code === 'SCHEMA_INVALID');
  assert.throws(() => upsertSyncState(store, { doc_id: 'doc_missing' }), (e: unknown) => e instanceof BragiToolError && e.code === 'UNKNOWN_DOC');
});

test('sync_state: the read, merge and write run in one IMMEDIATE transaction, so another connection\'s field survives', async t => {
  const { store, docId } = await storeWithDoc(t);
  const other = openStore({ stateDir: store.paths.stateDir, workspaceKey: store.workspaceKey });
  t.after(() => other.close());
  // Every statement upsertSyncState runs on sync_state must run inside a transaction.
  const seen: boolean[] = [];
  const db = store.db;
  const spy = new Proxy(store, { get: (target, key) => key !== 'db' ? Reflect.get(target, key) : new Proxy(db, {
    get: (d, k) => k !== 'prepare' ? (v => (typeof v === 'function' ? v.bind(d) : v))(Reflect.get(d, k, d)) : (sql: string) => {
      const stmt = d.prepare(sql);
      if (!/sync_state/.test(sql)) return stmt;
      return new Proxy(stmt, { get: (st, m) => {
        const v = Reflect.get(st, m, st);
        return typeof v === 'function' ? (...args: unknown[]) => { seen.push(d.isTransaction); return (v as (...a: unknown[]) => unknown).apply(st, args); } : v;
      } });
    },
  }) });
  upsertSyncState(other, { doc_id: docId, ci_state: 'failure' });
  upsertSyncState(spy as Store, { doc_id: docId, remote_pr_state: 'merged' });
  assert.ok(seen.length >= 2 && seen.every(Boolean), `inside a transaction: ${JSON.stringify(seen)}`);
  assert.equal(store.db.isTransaction, false, 'committed');
  const s = getSyncState(other, docId)!;
  assert.deepEqual([s.ci_state, s.remote_pr_state], ['failure', 'merged']);
});
