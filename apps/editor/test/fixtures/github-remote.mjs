// A clone whose `origin` reads as a github.com address but whose pushes land in a bare repository on this disk: git is told to
// use a stand-in for ssh that hands the connection to `git receive-pack` there. No test here reaches the network.
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const GIT_ISOLATION = tmp => ({ HOME: tmp, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' });
export const git = (cwd, env, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
const slashes = file => file.split(path.sep).join('/');

export async function githubClone({ address = 'git@github.com:someone/blog.git', files = { 'content/posts/終電の設計.md': '# 終電の設計\n\n初稿。\n' } } = {}) {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-push-')));
  const env = { ...process.env, ...GIT_ISOLATION(tmp) };
  const remote = path.join(tmp, 'remote.git'), root = path.join(tmp, 'blog'), ssh = path.join(tmp, 'ssh.sh');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote], { env });
  for (const [name, body] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await writeFile(path.join(root, name), body);
  }
  git(root, env, 'init', '-q', '-b', 'main');
  git(root, env, 'config', 'user.name', 'Writer');
  git(root, env, 'config', 'user.email', 'writer@example.com');
  git(root, env, 'add', '.');
  git(root, env, 'commit', '-qm', 'first');
  const online = () => writeFile(ssh, `exec git receive-pack '${slashes(remote)}'\n`);
  await online();
  git(root, env, 'config', 'core.sshCommand', `sh '${slashes(ssh)}'`);
  git(root, env, 'config', 'ssh.variant', 'simple');
  git(root, env, 'remote', 'add', 'origin', address);
  git(root, env, 'push', '-q', '-u', 'origin', 'main');
  // The next pushes fail the way ssh would, saying `message`.
  const offline = message => writeFile(ssh, `echo '${message}' >&2\nexit 255\n`);
  const sent = (branch = 'main') => git(remote, env, 'rev-parse', `refs/heads/${branch}`);
  const unsent = (branch = 'main') => Number(git(root, env, 'rev-list', '--count', `refs/heads/${branch}`, `^${sent('main')}`));
  const refs = () => git(remote, env, 'for-each-ref', '--format=%(refname)').split('\n');
  return { tmp, env, root, remote, online, offline, sent, unsent, refs };
}
