// The one thing Bragi sends off the machine: the checked-out branch, after the writer confirmed it, and nothing else.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createEditorServer } from '../server.mjs';
import { slugFor } from '../plain.mjs';
import { commitMessage, compareUrl, detectDefaultBranch, pushCurrentBranch, pushRefusal, pushState } from '../git.mjs';
import { GIT_ISOLATION, git, githubClone } from './fixtures/github-remote.mjs';

const commit = (c, message) => git(c.root, c.env, 'commit', '-q', '--allow-empty', '-m', message);
const head = c => git(c.root, c.env, 'rev-parse', 'HEAD');
async function withClone(options, run) {
  const c = await githubClone(options);
  try { await run(c); } finally { await rm(c.tmp, { recursive: true, force: true }); }
}

test('a branch with an upstream is sent, and nothing is left unsent', () => withClone({}, async c => {
  commit(c, 'local');
  assert.deepEqual(await pushState(c.root, { env: c.env }), { branch: 'main', detached: false, hasRemote: true, ahead: 1, isDefaultBranch: true, canPush: true, compareUrl: null });
  assert.notEqual(c.sent(), head(c), 'reading the state sends nothing');
  assert.deepEqual(await pushCurrentBranch(c.root, { env: c.env, confirmed: 'main' }), { pushed: true, branch: 'main', remote: 'origin', isDefaultBranch: true, compareUrl: null });
  assert.equal(c.sent(), head(c));
  const after = await pushState(c.root, { env: c.env });
  assert.deepEqual([after.ahead, after.canPush], [0, false]);
}));

test('a branch without an upstream is sent with one, and comes with the address to open a pull request', () => withClone({}, async c => {
  git(c.root, c.env, 'switch', '-qc', 'feat/終電');
  commit(c, 'on the branch');
  const before = await pushState(c.root, { env: c.env });
  assert.deepEqual([before.ahead, before.canPush, before.isDefaultBranch], [1, true, false], 'unsent commits are counted although there is no upstream');
  const url = `https://github.com/someone/blog/compare/feat%2F${encodeURIComponent('終電')}?expand=1`;
  assert.deepEqual(await pushCurrentBranch(c.root, { env: c.env, confirmed: 'feat/終電' }), { pushed: true, branch: 'feat/終電', remote: 'origin', isDefaultBranch: false, compareUrl: url });
  assert.equal(c.sent('feat/終電'), head(c));
  assert.equal(git(c.root, c.env, 'rev-parse', '--abbrev-ref', '@{u}'), 'origin/feat/終電');
}));

test('only the checked-out branch goes: no other branch and no tag, whatever the settings ask for', () => withClone({}, async c => {
  git(c.root, c.env, 'switch', '-qc', 'other'); commit(c, 'not to be sent'); git(c.root, c.env, 'switch', '-q', 'main');
  commit(c, 'to be sent');
  git(c.root, c.env, 'tag', '-a', 'v1', '-m', 'v1');
  git(c.root, c.env, 'config', 'push.followTags', 'true');
  git(c.root, c.env, 'config', 'push.default', 'matching');
  git(c.root, c.env, 'config', 'remote.origin.push', 'refs/heads/*:refs/heads/*');
  assert.equal((await pushCurrentBranch(c.root, { env: c.env, confirmed: 'main' })).pushed, true);
  assert.deepEqual(c.refs(), ['refs/heads/main']);
}));

test('the push command names one branch and carries no force, delete, mirror, all or tags option', () => withClone({}, async c => {
  commit(c, 'local');
  const trace = path.join(c.tmp, 'trace.log');
  await pushCurrentBranch(c.root, { env: { ...c.env, GIT_TRACE: trace }, confirmed: 'main' });
  const pushes = (await readFile(trace, 'utf8')).split('\n').flatMap(line => /trace: built-in: git (push .*)$/.exec(line)?.[1] ?? []);
  assert.deepEqual(pushes, ['push --porcelain --no-follow-tags --no-recurse-submodules -- origin refs/heads/main:refs/heads/main']);
}));

test('a remote that is ahead refuses the push, and stays as it was', () => withClone({}, async c => {
  const other = path.join(c.tmp, 'other');
  execFileSync('git', ['clone', '-q', c.remote, other], { env: c.env });
  git(other, c.env, '-c', 'user.name=Else', '-c', 'user.email=else@example.com', 'commit', '-q', '--allow-empty', '-m', 'from elsewhere');
  git(other, c.env, 'push', '-q');
  const theirs = c.sent();
  commit(c, 'mine');
  const result = await pushCurrentBranch(c.root, { env: c.env, confirmed: 'main' });
  assert.deepEqual([result.pushed, result.code, result.hint], [false, 'rejected', 'git pull --rebase']);
  assert.equal(c.sent(), theirs);
}));

test('a hint never names a branch that is not there', () => {
  assert.equal(pushRefusal('rejected', null, false).hint, 'git fetch origin');
  assert.equal(pushRefusal('rejected', 'feat/x', false).hint, 'git pull --rebase origin feat/x');
});

test('a detached HEAD, a missing remote and another branch than the one confirmed are refused before anything is sent', () => withClone({}, async c => {
  commit(c, 'local');
  const remoteBefore = c.sent();
  git(c.root, c.env, 'switch', '-qc', 'elsewhere'); commit(c, 'elsewhere');
  assert.equal((await pushCurrentBranch(c.root, { env: c.env, confirmed: 'main' })).code, 'branchChanged');
  assert.equal((await pushCurrentBranch(c.root, { env: c.env })).code, 'branchChanged', 'no name confirmed is no confirmation');
  git(c.root, c.env, 'switch', '-q', '--detach');
  assert.equal((await pushCurrentBranch(c.root, { env: c.env, confirmed: 'elsewhere' })).code, 'detached');
  assert.equal((await pushCurrentBranch(c.root, { env: c.env, confirmed: 'HEAD' })).code, 'detached');
  const detached = await pushState(c.root, { env: c.env });
  assert.deepEqual([detached.detached, detached.canPush, detached.compareUrl], [true, false, null]);
  assert.deepEqual(c.refs(), ['refs/heads/main']);
  assert.equal(c.sent(), remoteBefore);
  git(c.root, c.env, 'switch', '-q', 'main');
  git(c.root, c.env, 'remote', 'remove', 'origin');
  assert.equal((await pushCurrentBranch(c.root, { env: c.env, confirmed: 'main' })).code, 'noRemote');
  assert.equal((await pushState(c.root, { env: c.env })).canPush, false);
}));

test('a failed push says what kind of failure it was, and nothing git printed', () => withClone({ address: 'ssh://writer:not-a-real-token@github.com/someone/blog.git' }, async c => {
  commit(c, 'local');
  const cases = [
    ['git@github.com: Permission denied (publickey).', 'auth'],
    ['ssh: Could not resolve hostname github.com: nodename nor servname provided', 'network'],
    ['ssh: connect to host github.com port 22: Connection refused', 'network'],
    ['something else entirely at /srv/someone/secret', 'network'],
  ];
  for (const [said, code] of cases) {
    await c.offline(said);
    const result = await pushCurrentBranch(c.root, { env: c.env, confirmed: 'main' });
    assert.deepEqual([result.pushed, result.code], [false, code], said);
    assert.doesNotMatch(JSON.stringify(result), /not-a-real-token|someone\/secret|publickey|port 22|github\.com:/, said);
  }
  await c.online();
  await writeFile(path.join(c.remote, 'hooks', 'pre-receive'), '#!/bin/sh\necho "GH006: Protected branch" >&2\nexit 1\n', { mode: 0o755 });
  assert.equal((await pushCurrentBranch(c.root, { env: c.env, confirmed: 'main' })).code, 'failed', 'the remote said no for its own reason');
}));

test('a push that never answers is given up on and reported as unreachable', async () => {
  const c = await githubClone();
  try {
    commit(c, 'local');
    await writeFile(path.join(c.tmp, 'ssh.sh'), 'sleep 3\n');
    const started = Date.now();
    const result = await pushCurrentBranch(c.root, { env: c.env, confirmed: 'main', timeout: 500 });
    assert.deepEqual([result.pushed, result.code], [false, 'network']);
    assert.ok(Date.now() - started < 3000, 'it did not wait for the other end');
  } finally {
    // The stand-in for ssh outlives git by a moment, and Windows will not remove a folder a process is still in.
    await new Promise(resolve => setTimeout(resolve, 3000));
    await rm(c.tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  }
});

test('the default branch is main, master, or whatever origin/HEAD names', () => withClone({}, async c => {
  assert.equal(await detectDefaultBranch(c.root, { env: c.env }), null);
  git(c.root, c.env, 'switch', '-qc', 'master');
  assert.equal((await pushState(c.root, { env: c.env })).isDefaultBranch, true);
  git(c.root, c.env, 'switch', '-qc', 'trunk'); commit(c, 'trunk');
  assert.equal((await pushState(c.root, { env: c.env })).isDefaultBranch, false);
  git(c.root, c.env, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk');
  assert.equal(await detectDefaultBranch(c.root, { env: c.env }), 'trunk');
  const state = await pushState(c.root, { env: c.env });
  assert.deepEqual([state.isDefaultBranch, state.compareUrl], [true, null]);
  const sent = await pushCurrentBranch(c.root, { env: c.env, confirmed: 'trunk' });
  assert.deepEqual([sent.isDefaultBranch, sent.compareUrl], [true, null]);
}));

test('the pull request address is built from owner/repo alone', () => withClone({ address: 'ssh://writer:not-a-real-token@github.com/someone/blog.git' }, async c => {
  git(c.root, c.env, 'switch', '-qc', 'fix&x=1'); commit(c, 'x');
  const result = await pushCurrentBranch(c.root, { env: c.env, confirmed: 'fix&x=1' });
  assert.equal(result.compareUrl, 'https://github.com/someone/blog/compare/fix%26x%3D1?expand=1');
  assert.equal(compareUrl(null, 'feat', false), null, 'not a github.com remote');
}));

test('a commit message is one clean line of at most 500 characters, or the usual one', () => {
  assert.equal(commitMessage('  見出しを直す  ', 'd'), '見出しを直す');
  assert.equal(commitMessage('a\u0000b\u001b[31mc\u007f\u0085d', 'd'), 'ab[31mcd');
  assert.equal(commitMessage('first\r\n\nsecond\tthird', 'd'), 'first second third');
  for (const empty of ['', '   ', '\u0000\n\t', undefined, null, 42, {}]) assert.equal(commitMessage(empty, 'd'), 'd', String(empty));
  assert.equal(Array.from(commitMessage('𠮷'.repeat(600), 'd')).length, 500);
});

const runKey = rel => Buffer.from(rel, 'utf8').toString('base64url');
const POST = 'content/posts/終電の設計.md';

async function serve({ kind = 'github', files, setupEnv } = {}) {
  const c = await githubClone({ files });
  const old = {};
  for (const [key, value] of Object.entries(GIT_ISOLATION(c.tmp))) { old[key] = process.env[key]; process.env[key] = value; }
  const server = await createEditorServer({ draftsRoot: path.join(c.root, '.bragi', 'runs'), ledgerDir: path.join(c.root, '.bragi', 'ledger'), plainRoot: c.root, scope: { kind, folders: ['content/posts'] }, git: kind === 'github' ? { commit: true } : null, port: 0, github: null, taskNotesDir: null, distill: null, ...(setupEnv && { setup: { configFile: path.join(c.tmp, 'config.json'), env: { ...c.env, ...setupEnv } } }) });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const api = (url, init = {}) => fetch(origin + url, { ...init, headers: { ...(init.body ? { 'content-type': 'application/json', origin } : {}), ...init.headers } });
  const push = body => api('/api/git/push', { method: 'POST', body: JSON.stringify(body) });
  const base = `/r/${runKey(`${slugFor(POST)}/v1`)}`;
  const open = async () => { await api('/api/dashboard'); const response = await api(`${base}/api/drafts/text`); return { workspace: response.headers.get('x-editor-workspace'), ...(await response.json()) }; };
  const finish = async (extra = {}) => {
    const draft = await open();
    const { revision } = await (await api(`${base}/api/drafts/text`, { method: 'PUT', body: JSON.stringify({ state: { markdown: '# 終電の設計\n\n直した。\n', notes: [] }, baseRevision: draft.revision }) })).json();
    return (await api(`${base}/api/drafts/text/finish`, { method: 'POST', body: JSON.stringify({ baseRevision: revision, ...extra }) })).json();
  };
  const close = async () => { await new Promise(r => server.close(r)); for (const [key, value] of Object.entries(old)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } await rm(c.tmp, { recursive: true, force: true }); };
  return { ...c, api, push, base, open, finish, close };
}

test('finishing commits with the writer’s message, says what could be sent, and sends nothing', async () => {
  const s = await serve();
  try {
    assert.equal((await s.open()).commitNote, true);
    const before = s.sent();
    const body = await s.finish({ commitMessage: '終電の\u0000話を直す\n' });
    assert.equal(git(s.root, s.env, 'log', '-1', '--format=%B'), '終電の話を直す');
    const { sha, ...rest } = body.writeBack.git;
    assert.deepEqual(rest, { committed: true, branch: 'main', detached: false, hasRemote: true, ahead: 1, isDefaultBranch: true, canPush: true, compareUrl: null });
    assert.equal(s.sent(), before, 'the remote did not move');
    const again = await s.open();
    assert.deepEqual([again.finished, again.git.canPush, again.git.ahead, again.commitNote], [true, true, 1, undefined], 'a finished text still says what is unsent');
    assert.doesNotMatch(JSON.stringify([body, again]), new RegExp(path.basename(s.tmp)));
  } finally { await s.close(); }
});

test('finishing runs git with the same environment a push does', async () => {
  const s = await serve({ setupEnv: { GIT_AUTHOR_NAME: 'From setup' } });
  try {
    await s.finish();
    assert.equal(git(s.root, s.env, 'log', '-1', '--format=%an'), 'From setup');
  } finally { await s.close(); }
});

test('finishing with a blank message uses the usual one', async () => {
  const s = await serve();
  try {
    await s.finish({ commitMessage: '   \n ' });
    assert.equal(git(s.root, s.env, 'log', '-1', '--format=%s'), `Edit ${POST} (Bragi)`);
  } finally { await s.close(); }
});

test('POST /api/git/push sends only for the branch that is checked out and was confirmed', async () => {
  const s = await serve();
  try {
    await s.finish();
    const before = s.sent(), { workspace } = await s.open();
    assert.equal((await s.push({})).status, 400);
    assert.equal((await s.push({ confirmBranch: 7 })).status, 400);
    assert.equal((await s.api('/api/git/push')).status, 405);
    assert.equal((await s.api(`${s.base}/api/git/push`, { method: 'POST', body: JSON.stringify({ confirmBranch: 'main' }) })).status, 404);
    assert.equal((await s.api('/api/git/push', { method: 'POST', body: JSON.stringify({ confirmBranch: 'main' }), headers: { origin: 'https://evil.example' } })).status, 403);
    git(s.root, s.env, 'switch', '-qc', 'switched-in-a-terminal');
    const changed = await s.push({ confirmBranch: 'main' });
    assert.equal(changed.status, 409);
    const answer = await changed.json();
    assert.deepEqual([answer.code, answer.state.branch], ['branchChanged', 'switched-in-a-terminal']);
    assert.deepEqual(s.refs(), ['refs/heads/main']);
    git(s.root, s.env, 'switch', '-q', 'main');
    const moved = await s.push({ confirmBranch: 'main', workspace: 'another-place' });
    assert.deepEqual([moved.status, (await moved.json()).code], [409, 'branchChanged']);
    assert.equal(s.sent(), before, 'nothing was sent by any of the refusals');
    const sent = await s.push({ confirmBranch: 'main', workspace });
    assert.equal(sent.status, 200);
    assert.deepEqual(await sent.json(), { pushed: true, branch: 'main', remote: 'origin', isDefaultBranch: true, compareUrl: null });
    assert.equal(s.sent(), git(s.root, s.env, 'rev-parse', 'HEAD'));
    await s.offline('git@github.com: Permission denied (publickey).');
    git(s.root, s.env, 'commit', '-q', '--allow-empty', '-m', 'more');
    const failed = await s.push({ confirmBranch: 'main' });
    const refusal = await failed.json();
    assert.deepEqual([failed.status, refusal.pushed, refusal.code], [200, false, 'auth']);
  } finally { await s.close(); }
});

test('a vault, a plain folder and the sample have no push and no commit message', async () => {
  for (const kind of ['obsidian', 'folder', 'sample']) {
    const s = await serve({ kind });
    try {
      git(s.root, s.env, 'commit', '-q', '--allow-empty', '-m', 'local');
      const before = s.sent();
      assert.equal((await s.push({ confirmBranch: 'main' })).status, 404, kind);
      assert.equal((await s.open()).commitNote, undefined, kind);
      const body = await s.finish({ commitMessage: 'x' });
      assert.equal(body.writeBack.git, undefined, kind);
      assert.equal((await s.open()).git, undefined, kind);
      assert.equal(s.sent(), before, kind);
    } finally { await s.close(); }
  }
});

test('the server mode, with no plain folder, has no push', async () => {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-push-cms-')));
  const run = path.join(tmp, 'run');
  await cp(new URL('./fixtures/run', import.meta.url), run, { recursive: true });
  const server = await createEditorServer({ run, port: 0, github: null, distill: null, git: { commit: true }, scope: { kind: 'github', folders: ['.'] } });
  try {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const response = await fetch(`${origin}/api/git/push`, { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ confirmBranch: 'main' }) });
    assert.equal(response.status, 404);
  } finally { await new Promise(r => server.close(r)); await rm(tmp, { recursive: true, force: true }); }
});
