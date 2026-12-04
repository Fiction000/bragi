// Writing into a local git clone without any login: Bragi only ever runs `rev-parse`, `symbolic-ref`, `add` and `commit`.
// There is no push, fetch or remote call anywhere in this file, and none may be added: the writer decides what leaves the machine.
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';

const TIMEOUT_MS = 30_000;

// A host process started from a git hook carries GIT_DIR and friends; they would point every command at the wrong repository.
function cleanEnv(env) {
  const out = { ...env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };
  for (const key of Object.keys(out)) if (/^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|NAMESPACE|PREFIX)$/.test(key)) delete out[key];
  return out;
}

function run(cwd, args, env) {
  return new Promise(resolve => {
    execFile('git', args, { cwd, env: cleanEnv(env), timeout: TIMEOUT_MS, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({ ok: !error, missing: error?.code === 'ENOENT', stdout: String(stdout).trim(), stderr: String(stderr).trim() || (error && !error.code ? String(error.message) : ''), error });
    });
  });
}

/** Whether `root` is inside a git work tree: the repository's name and the branch, without changing anything. */
export async function detectGit(root, { env = process.env } = {}) {
  const top = await run(root, ['rev-parse', '--show-toplevel'], env);
  if (top.missing) return { available: false, repo: false, name: null, branch: null };
  if (!top.ok || !top.stdout) return { available: true, repo: false, name: null, branch: null };
  const branch = await run(root, ['symbolic-ref', '--short', '-q', 'HEAD'], env);
  return { available: true, repo: true, name: path.basename(top.stdout), branch: branch.ok && branch.stdout ? branch.stdout : null };
}

const reasonOf = text => (/Author identity unknown|unable to auto-detect email|empty ident name|Please tell me who you are/i.test(text) ? 'identity'
  : /nothing (added )?to commit|no changes added|nothing to commit/i.test(text) ? 'nothing'
  : /unmerged|conflict|cannot do a partial commit during a merge/i.test(text) ? 'conflict'
  : 'failed');

/**
 * Commits `relPath` (and only it) on the current branch. Never throws: a commit that cannot be made comes back as
 * { committed: false, reason, message }, so finishing an article is never undone by git.
 */
export async function commitFile(root, relPath, { env = process.env, message = `Edit ${relPath} (Bragi)` } = {}) {
  // The name is a file, never a pattern: `[draft] post.md` or a name with `*` in it would otherwise also match its neighbours.
  const added = await run(root, ['--literal-pathspecs', 'add', '--', relPath], env);
  if (added.missing) return { committed: false, reason: 'noGit', message: 'git was not found' };
  if (!added.ok) return { committed: false, reason: reasonOf(added.stderr), message: added.stderr };
  // `--only` with a path commits that path's content and leaves anything else the writer has staged where it is.
  const commit = await run(root, ['--literal-pathspecs', 'commit', '--only', '-m', message, '--', relPath], env);
  if (!commit.ok) {
    const text = `${commit.stderr}\n${commit.stdout}`;
    return { committed: false, reason: reasonOf(text), message: text.trim().split('\n').slice(0, 3).join(' ') };
  }
  const head = await run(root, ['rev-parse', '--short', 'HEAD'], env);
  return { committed: true, sha: head.ok ? head.stdout : null };
}

/** Keeps Bragi's own folder out of the clone's `git status` without touching any tracked file (.git/info/exclude is local to this clone). */
export async function excludeBragi(root, { env = process.env } = {}) {
  const where = await run(root, ['rev-parse', '--git-path', 'info/exclude'], env);
  if (!where.ok || !where.stdout) return false;
  const file = path.resolve(root, where.stdout);
  try {
    const current = await fs.readFile(file, 'utf8').catch(error => (error.code === 'ENOENT' ? '' : Promise.reject(error)));
    if (current.split(/\r?\n/).includes('.bragi/')) return true;
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.appendFile(file, `${current === '' || current.endsWith('\n') ? '' : '\n'}.bragi/\n`);
    return true;
  } catch { return false; }
}
