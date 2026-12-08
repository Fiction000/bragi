// GitHub plan A: no login. The writer picks a local clone; finishing an article commits that one file and pushes nothing.
// Sending the branch, which the writer asks for separately, is covered in git-push.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { access, chmod, mkdtemp, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createEditorServer } from '../server.mjs';
import { slugFor } from '../plain.mjs';
import { detectGit, commitFile, githubRepo, gitStatusSummary } from '../git.mjs';

const runKey = rel => Buffer.from(rel, 'utf8').toString('base64url');
const isolated = tmp => ({ ...process.env, HOME: tmp, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' });
const git = (cwd, env, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();

async function repo({ identity = true } = {}) {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-git-')));
  const env = isolated(tmp);
  const remote = path.join(tmp, 'remote.git'), root = path.join(tmp, 'blog');
  execFileSync('git', ['init', '--bare', '-b', 'main', remote], { env });
  await mkdir(path.join(root, 'content', 'posts'), { recursive: true });
  await writeFile(path.join(root, 'content', 'posts', '終電の設計.md'), '# 終電の設計\n\n初稿。\n');
  await writeFile(path.join(root, 'content', 'posts', '時刻表を読む楽しみ.md'), '# 時刻表を読む楽しみ\n\n初稿。\n');
  git(root, env, 'init', '-b', 'main');
  git(root, env, 'config', 'user.name', 'Writer');
  git(root, env, 'config', 'user.email', 'writer@example.com');
  git(root, env, 'add', '.');
  git(root, env, 'commit', '-m', 'first');
  git(root, env, 'remote', 'add', 'origin', remote);
  git(root, env, 'push', '-u', 'origin', 'main');
  if (!identity) { git(root, env, 'config', '--unset', 'user.name'); git(root, env, 'config', '--unset', 'user.email'); git(root, env, 'config', 'user.useConfigOnly', 'true'); }
  return { tmp, env, root, remote };
}

test('detectGit names the repository and the branch, and says why a folder is not one', async () => {
  const { tmp, env, root } = await repo();
  try {
    const found = await detectGit(root, { env });
    assert.deepEqual(found, { available: true, repo: true, name: 'blog', branch: 'main' });
    assert.deepEqual((await detectGit(path.join(root, 'content', 'posts'), { env })).name, 'blog', 'a folder inside a clone belongs to it');
    await mkdir(path.join(tmp, 'plain'));
    assert.deepEqual(await detectGit(path.join(tmp, 'plain'), { env }), { available: true, repo: false, name: null, branch: null });
    git(root, env, 'checkout', '--detach');
    assert.equal((await detectGit(root, { env })).branch, null, 'a detached HEAD has no branch name');
    assert.deepEqual(await detectGit(root, { env: { ...env, PATH: path.join(tmp, 'nowhere') } }), { available: false, repo: false, name: null, branch: null }, 'no git program at all');
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('git commands run outside any GIT_DIR the host process carries', async () => {
  const { tmp, env, root } = await repo();
  try {
    const other = path.join(tmp, 'other');
    await mkdir(other);
    execFileSync('git', ['init', '-b', 'trunk', other], { env });
    assert.deepEqual(await detectGit(root, { env: { ...env, GIT_DIR: path.join(other, '.git') } }), { available: true, repo: true, name: 'blog', branch: 'main' });
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('commitFile commits that one file only, and never pushes', async () => {
  const { tmp, env, root, remote } = await repo();
  try {
    const before = git(root, env, 'rev-list', '--count', 'HEAD');
    const remoteBefore = git(remote, env, 'rev-parse', 'refs/heads/main');
    await writeFile(path.join(root, 'content', 'posts', '終電の設計.md'), '# 終電の設計\n\n直した。\n');
    await writeFile(path.join(root, 'content', 'posts', '時刻表を読む楽しみ.md'), '# 時刻表を読む楽しみ\n\nまだ直していない。\n');
    await writeFile(path.join(root, 'new.txt'), 'staged by the writer');
    git(root, env, 'add', 'new.txt');
    const result = await commitFile(root, 'content/posts/終電の設計.md', { env });
    assert.equal(result.committed, true);
    assert.match(result.sha, /^[0-9a-f]{7,40}$/);
    assert.equal(git(root, env, 'rev-list', '--count', 'HEAD'), String(Number(before) + 1));
    assert.deepEqual(git(root, env, '-c', 'core.quotepath=off', 'show', '--name-only', '--format=', 'HEAD').split('\n'), ['content/posts/終電の設計.md']);
    assert.match(git(root, env, 'log', '-1', '--format=%s'), /終電の設計\.md/);
    assert.match(git(root, env, 'status', '--porcelain'), /A  new\.txt/, 'what the writer had staged is still staged');
    assert.equal(git(remote, env, 'rev-parse', 'refs/heads/main'), remoteBefore, 'the remote did not move');
    assert.match(git(root, env, 'status', '-sb').split('\n')[0], /ahead 1/);
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('commitFile takes a name literally: brackets and spaces are not a pattern, and no other file rides along', async () => {
  const { tmp, env, root } = await repo();
  try {
    const dir = path.join(root, 'content', 'posts');
    // `[draft] 下書き.md` read as a pattern also matches `d 下書き.md`, which the writer has edited but not confirmed.
    for (const name of ['[draft] 下書き.md', 'd 下書き.md']) await writeFile(path.join(dir, name), '# メモ\n\n初稿。\n');
    git(root, env, 'add', '.'); git(root, env, 'commit', '-m', 'add both');
    for (const name of ['[draft] 下書き.md', 'd 下書き.md']) await writeFile(path.join(dir, name), '# メモ\n\n直した。\n');
    const result = await commitFile(root, 'content/posts/[draft] 下書き.md', { env });
    assert.equal(result.committed, true);
    assert.deepEqual(git(root, env, '-c', 'core.quotepath=off', 'show', '--name-only', '--format=', 'HEAD').split('\n'), ['content/posts/[draft] 下書き.md']);
    assert.equal(git(root, env, '-c', 'core.quotepath=off', 'diff', '--name-only'), 'content/posts/d 下書き.md', 'the neighbour is still only edited');
    assert.equal(git(root, env, 'diff', '--cached', '--name-only'), '', 'and was not staged');
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('commitFile uses the writer’s message when there is one, and the usual one otherwise', async () => {
  const { tmp, env, root } = await repo();
  try {
    const file = 'content/posts/終電の設計.md';
    const committed = async (text, message) => {
      await writeFile(path.join(root, file), `# 終電の設計\n\n${text}\n`);
      assert.equal((await commitFile(root, file, { env, message })).committed, true);
      return git(root, env, 'log', '-1', '--format=%B');
    };
    assert.equal(await committed('一', '--amend は文字のまま'), '--amend は文字のまま');
    assert.equal(await committed('二', ' \u0000 '), `Edit ${file} (Bragi)`);
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('commitFile reports a failure without naming a folder on this computer', async () => {
  const { tmp, env, root: made } = await repo();
  const root = path.join(tmp, 'My Writing', 'blog');
  try {
    await mkdir(path.dirname(root));
    await rename(made, root);
    await writeFile(path.join(root, '.git', 'index.lock'), '');
    await writeFile(path.join(root, 'content', 'posts', '終電の設計.md'), '# 終電の設計\n\n直した。\n');
    const result = await commitFile(root, 'content/posts/終電の設計.md', { env });
    assert.equal(result.committed, false);
    assert.match(result.message, /index\.lock|File exists/);
    assert.doesNotMatch(result.message, new RegExp(`${path.basename(tmp)}|My Writing|Writing/`), result.message);
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('commitFile reports a failure with its reason instead of throwing', async () => {
  const { tmp, env, root } = await repo({ identity: false });
  try {
    await writeFile(path.join(root, 'content', 'posts', '終電の設計.md'), '# 終電の設計\n\n直した。\n');
    const noName = await commitFile(root, 'content/posts/終電の設計.md', { env });
    assert.deepEqual([noName.committed, noName.reason], [false, 'identity']);
    git(root, env, 'config', 'user.name', 'Writer'); git(root, env, 'config', 'user.email', 'writer@example.com');
    const same = await commitFile(root, 'content/posts/時刻表を読む楽しみ.md', { env });
    assert.deepEqual([same.committed, same.reason], [false, 'nothing'], 'a file identical to HEAD has nothing to commit');
    const gone = await commitFile(root, 'content/posts/nothing.md', { env });
    assert.equal(gone.committed, false);
    const noGit = await commitFile(root, 'content/posts/終電の設計.md', { env: { ...env, PATH: path.join(tmp, 'nowhere') } });
    assert.deepEqual([noGit.committed, noGit.reason], [false, 'noGit']);
    await writeFile(path.join(root, '.git', 'MERGE_HEAD'), git(root, env, 'rev-parse', 'HEAD') + '\n');
    await writeFile(path.join(root, 'content', 'posts', '終電の設計.md'), '# 終電の設計\n\nもう一度。\n');
    const merging = await commitFile(root, 'content/posts/終電の設計.md', { env });
    assert.equal(merging.committed, false, 'a half-finished merge refuses a partial commit, and says so');
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('gitStatusSummary says the branch and how many commits the upstream does not have', async () => {
  const { tmp, env, root } = await repo();
  try {
    assert.deepEqual(await gitStatusSummary(root, { env }), { branch: 'main', detached: false, hasUpstream: true, ahead: 0, remoteUrl: null });
    for (const n of [1, 2]) git(root, env, 'commit', '--allow-empty', '-m', `local ${n}`);
    assert.equal((await gitStatusSummary(root, { env })).ahead, 2);
    assert.equal((await gitStatusSummary(path.join(root, 'content', 'posts'), { env })).branch, 'main', 'a folder inside a clone belongs to it');
    git(root, env, 'checkout', '-q', '-b', 'feat/new');
    assert.deepEqual(await gitStatusSummary(root, { env }), { branch: 'feat/new', detached: false, hasUpstream: false, ahead: null, remoteUrl: null });
    git(root, env, 'checkout', '-q', '--detach');
    assert.deepEqual(await gitStatusSummary(root, { env }), { branch: null, detached: true, hasUpstream: false, ahead: null, remoteUrl: null });
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('gitStatusSummary is quiet about an empty repository, a folder outside git and a missing git', async () => {
  const { tmp, env, root } = await repo();
  try {
    const empty = path.join(tmp, 'empty'), plain = path.join(tmp, 'plain');
    execFileSync('git', ['init', '-q', '-b', 'main', empty], { env });
    await mkdir(plain);
    assert.deepEqual(await gitStatusSummary(empty, { env }), { branch: 'main', detached: false, hasUpstream: false, ahead: null, remoteUrl: null });
    assert.equal(await gitStatusSummary(plain, { env }), null);
    assert.equal(await gitStatusSummary(path.join(tmp, 'nowhere'), { env }), null);
    assert.equal(await gitStatusSummary(root, { env: { ...env, PATH: path.join(tmp, 'nowhere') } }), null);
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('gitStatusSummary only reads what is on this disk: no command that could reach a remote', async () => {
  const { tmp, env, root } = await repo();
  try {
    git(root, env, 'remote', 'set-url', 'origin', 'https://writer:not-a-real-token@github.com/someone/blog.git');
    git(root, env, 'commit', '--allow-empty', '-m', 'local');
    const trace = path.join(tmp, 'trace.log');
    const summary = await gitStatusSummary(root, { env: { ...env, GIT_TRACE: trace } });
    assert.deepEqual(summary, { branch: 'main', detached: false, hasUpstream: true, ahead: 1, remoteUrl: 'someone/blog' });
    assert.doesNotMatch(JSON.stringify(summary), /writer|not-a-real-token/);
    const ran = (await readFile(trace, 'utf8')).split('\n').flatMap(line => /trace: (?:built-in|run_command|exec): (.*)$/.exec(line)?.[1] ?? []);
    assert.ok(ran.length >= 4, `the trace lists the commands: ${ran.join(' | ')}`);
    for (const command of ran) assert.match(command, /^git (rev-parse|symbolic-ref|rev-list|remote get-url) /, command);
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('only owner/repo of a github.com address comes out, whatever else the address carries', () => {
  for (const url of [
    'https://github.com/owner/repo', 'https://github.com/owner/repo.git', 'https://github.com/owner/repo/', 'https://user@github.com/owner/repo.git',
    'https://x-access:placeholder@github.com/owner/repo.git', 'ssh://git@github.com:22/owner/repo.git', 'git@github.com:owner/repo.git', 'github.com:owner/repo',
  ]) assert.equal(githubRepo(url), 'owner/repo', url);
  assert.equal(githubRepo('git@github.com:owner/repo.name.git'), 'owner/repo.name');
  for (const url of [
    'https://gitlab.com/owner/repo.git', 'https://github.com.evil.example/owner/repo', 'https://evil.example/github.com/owner/repo', 'https://evil.example?@github.com/owner/repo',
    'https://github.com/owner', 'https://github.com/owner/repo/extra', 'https://github.com/owner/repo?token=x', 'https://github.com/owner/..', '/srv/git/remote.git', 'file:///tmp/remote.git', '',
  ]) assert.equal(githubRepo(url), null, url);
});

async function serveRepo({ identity = true } = {}) {
  const made = await repo({ identity });
  const old = {};
  for (const [key, value] of Object.entries({ HOME: made.tmp, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' })) { old[key] = process.env[key]; process.env[key] = value; }
  const server = await createEditorServer({ draftsRoot: path.join(made.root, '.bragi', 'runs'), ledgerDir: path.join(made.root, '.bragi', 'ledger'), plainRoot: made.root, scope: { kind: 'github', folders: ['content/posts'] }, git: { commit: true }, port: 0, github: null, taskNotesDir: null, distill: null });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const api = (url, init = {}) => fetch(origin + url, { ...init, headers: { ...(init.body ? { 'content-type': 'application/json', origin } : {}), ...init.headers } });
  // The article is made ready (listed and saved); the returned function is the confirming request itself.
  const prepare = async rel => {
    await api('/api/dashboard');
    const base = `/r/${runKey(`${slugFor(rel)}/v1`)}`;
    const draft = await (await api(`${base}/api/drafts/text`)).json();
    const put = await api(`${base}/api/drafts/text`, { method: 'PUT', body: JSON.stringify({ state: { markdown: '# 終電の設計\n\n直した。\n', notes: [] }, baseRevision: draft.revision }) });
    const { revision } = await put.json();
    return () => api(`${base}/api/drafts/text/finish`, { method: 'POST', body: JSON.stringify({ baseRevision: revision }) });
  };
  const finish = async rel => (await prepare(rel))();
  const close = async () => { await new Promise(r => server.close(r)); for (const [key, value] of Object.entries(old)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } await rm(made.tmp, { recursive: true, force: true }); };
  return { ...made, finish, prepare, close };
}

test('finishing an article in a GitHub clone adds one commit and pushes nothing', async () => {
  const s = await serveRepo();
  try {
    const before = git(s.root, s.env, 'rev-list', '--count', 'HEAD'), remoteBefore = git(s.remote, s.env, 'rev-parse', 'refs/heads/main');
    const res = await s.finish('content/posts/終電の設計.md');
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.writeBack.written, true);
    assert.equal(body.writeBack.git.committed, true);
    assert.equal(git(s.root, s.env, 'rev-list', '--count', 'HEAD'), String(Number(before) + 1));
    assert.equal(git(s.remote, s.env, 'rev-parse', 'refs/heads/main'), remoteBefore);
    assert.equal(git(s.root, s.env, 'status', '--porcelain', '--', 'content'), '');
  } finally { await s.close(); }
});

test('two articles confirmed at once are committed one after the other, the second waiting while the first is being committed', async () => {
  const s = await serveRepo();
  const started = path.join(s.root, '.hook-started'), release = path.join(s.root, '.hook-release');
  try {
    const first = 'content/posts/終電の設計.md', second = 'content/posts/時刻表を読む楽しみ.md';
    const confirmFirst = await s.prepare(first), confirmSecond = await s.prepare(second);
    // A commit that stays open until released: while it is open the index is locked, so a second commit started then would fail.
    const hook = path.join(s.root, '.git', 'hooks', 'pre-commit');
    await mkdir(path.dirname(hook), { recursive: true });
    await writeFile(hook, '#!/bin/sh\n: > .hook-started\nwhile [ ! -f .hook-release ]; do sleep 0.05; done\n');
    await chmod(hook, 0o755);
    const before = Number(git(s.root, s.env, 'rev-list', '--count', 'HEAD'));
    const one = confirmFirst();
    for (let i = 0; i < 400 && !await access(started).then(() => true, () => false); i += 1) await new Promise(r => setTimeout(r, 50));
    assert.ok(await access(started).then(() => true, () => false), 'the first commit is open');
    let answered = false;
    const two = confirmSecond().then(r => { answered = true; return r; });
    await Promise.race([two, new Promise(r => setTimeout(r, 1500))]);
    assert.equal(answered, false, 'the second article is not confirmed while the first commit is open');
    await writeFile(release, '');
    const bodies = await Promise.all([one, two].map(async r => (await r).json()));
    assert.deepEqual(bodies.map(b => b.writeBack.git.committed), [true, true], bodies.map(b => b.writeBack.git.message ?? '').join(' '));
    assert.equal(git(s.root, s.env, 'rev-list', '--count', 'HEAD'), String(before + 2));
    assert.deepEqual(git(s.root, s.env, '-c', 'core.quotepath=off', 'log', '-2', '--name-only', '--format=').split('\n').filter(Boolean).sort(), [first, second].sort());
  } finally { await writeFile(release, '').catch(() => {}); await s.close(); }
});

test('a commit that fails leaves the finish and the written file as they are, and the answer says why', async () => {
  const s = await serveRepo({ identity: false });
  try {
    const res = await s.finish('content/posts/終電の設計.md');
    assert.equal(res.status, 200, 'the finish is not undone');
    const body = await res.json();
    assert.equal(body.writeBack.written, true);
    assert.equal(body.writeBack.git.committed, false);
    assert.equal(body.writeBack.git.reason, 'identity');
    assert.equal(await readFile(path.join(s.root, 'content', 'posts', '終電の設計.md'), 'utf8'), '# 終電の設計\n\n直した。\n');
    assert.equal((await s.finish('content/posts/終電の設計.md')).status, 409, 'it stays finished');
  } finally { await s.close(); }
});
