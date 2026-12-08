// Writing into a local git clone without any login: Bragi reads with `rev-parse`, `symbolic-ref`, `rev-list` and `remote get-url`
// (all of what is already on disk), and writes with `add` and `commit`. The one command that talks to a remote is the `push` in
// `pushCurrentBranch`, which runs only after the writer has confirmed it on the screen: the writer decides what leaves the machine.
// Never add fetch, pull or ls-remote, and never give that push any option that rewrites, deletes or sends more than one branch.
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

function run(cwd, args, env, timeout = TIMEOUT_MS) {
  return new Promise(resolve => {
    execFile('git', args, { cwd, env: cleanEnv(env), timeout, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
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

// `owner/repo` of a github.com remote, or null. Only those two names are kept, so a user name or token in the address goes nowhere.
export function githubRepo(url) {
  const found = /^(?:(?:https?|ssh|git):\/\/(?:[^/?#]*@)?github\.com(?::\d+)?\/|(?:[\w.-]+@)?github\.com:)([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?\/?$/i.exec(String(url).trim());
  return found && !/^\.{1,2}$/.test(found[2]) ? `${found[1]}/${found[2]}` : null;
}

const STATUS_TIMEOUT_MS = 5_000;

/**
 * The branch and how many commits the upstream (as last seen on this disk) does not have, for the list and Settings. Reads only
 * and never reaches the network. null when `root` is in no work tree or git is missing; `ahead` is null when it cannot be counted.
 */
export async function gitStatusSummary(root, { env = process.env } = {}) {
  // A partial clone would otherwise fetch a missing object on demand, and no transport is allowed even if one did try.
  const offline = { ...env, GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' };
  const read = (...args) => run(root, args, offline, STATUS_TIMEOUT_MS);
  const inside = await read('rev-parse', '--is-inside-work-tree');
  if (!inside.ok || inside.stdout !== 'true') return null;
  const head = await read('symbolic-ref', '--short', '-q', 'HEAD');
  const branch = head.ok && head.stdout ? head.stdout : null;
  const upstream = branch ? await read('rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}') : { ok: false };
  const count = upstream.ok ? await read('rev-list', '--count', '@{u}..HEAD') : { ok: false };
  const origin = await read('remote', 'get-url', 'origin');
  return {
    branch, detached: branch === null, hasUpstream: upstream.ok,
    ahead: count.ok && /^\d+$/.test(count.stdout) ? Number(count.stdout) : null,
    remoteUrl: origin.ok ? githubRepo(origin.stdout) : null,
  };
}

const REMOTE = 'origin';
const PUSH_TIMEOUT_MS = 60_000;
const MESSAGE_LIMIT = 500;

/** The writer's own commit message as one safe line, or `fallback` when nothing is left of it. */
export function commitMessage(raw, fallback) {
  if (typeof raw !== 'string') return fallback;
  const line = raw.replace(/[\t\r\n\u2028\u2029]+/g, ' ').replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim();
  return Array.from(line).slice(0, MESSAGE_LIMIT).join('').trim() || fallback;
}

// What git says when something fails can name folders on this computer, or an address with a login in it. Neither reaches the page.
// git quotes the paths it names, so a quoted one goes whole, spaces and all.
const withoutPrivate = text => text.replace(/\/\/[^/\s'"@]+@/g, '//').replace(/(['"])(?:[A-Za-z]:)?[\\/][^'"\n]*\1/g, '$1…$1').replace(/(^|[\s'"(=:])(?:[A-Za-z]:)?[\\/](?:[^\s'"\\/]+[\\/])+[^\s'")]*/g, '$1…');

// A branch is local when HEAD points into refs/heads. `--short` is avoided: a tag of the same name would turn `main` into `heads/main`.
async function currentBranch(read) {
  const head = await read('symbolic-ref', '-q', 'HEAD');
  return head.ok && head.stdout.startsWith('refs/heads/') ? head.stdout.slice('refs/heads/'.length) : null;
}

const reader = (root, env) => {
  const offline = { ...env, GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' };
  return (...args) => run(root, args, offline, STATUS_TIMEOUT_MS);
};

/** The remote's default branch as this disk last saw it (`origin/HEAD`), or null. Never asks the remote. */
export async function detectDefaultBranch(root, { env = process.env } = {}) {
  const prefix = `refs/remotes/${REMOTE}/`;
  const head = await reader(root, env)('symbolic-ref', '-q', `${prefix}HEAD`);
  return head.ok && head.stdout.startsWith(prefix) ? head.stdout.slice(prefix.length) : null;
}

// `main` and `master` always count: `origin/HEAD` is missing in many clones, and warning once too often costs nothing.
export const isDefaultBranch = (branch, remoteDefault) => branch === 'main' || branch === 'master' || (Boolean(remoteDefault) && branch === remoteDefault);

export const compareUrl = (ownerRepo, branch, isDefault) => (ownerRepo && branch && !isDefault ? `https://github.com/${ownerRepo}/compare/${encodeURIComponent(branch)}?expand=1` : null);

/**
 * What a push from `root` would send, read from this disk only: the branch, how many commits `origin` does not have yet (as last
 * seen), and whether it is the default branch. `canPush` is false on a detached HEAD, without `origin`, or with nothing to send.
 */
export async function pushState(root, { env = process.env } = {}) {
  const read = reader(root, env);
  const branch = await currentBranch(read);
  const address = await read('remote', 'get-url', '--push', REMOTE);
  const tracking = `refs/remotes/${REMOTE}/${branch}`;
  const seen = branch && address.ok ? await read('rev-parse', '--verify', '-q', tracking) : { ok: false };
  const count = branch && address.ok ? await read('rev-list', '--count', ...(seen.ok ? [`${tracking}..refs/heads/${branch}`] : [`refs/heads/${branch}`, '--not', `--remotes=${REMOTE}`]), '--') : { ok: false };
  const ahead = count.ok && /^\d+$/.test(count.stdout) ? Number(count.stdout) : null;
  const isDefault = Boolean(branch) && isDefaultBranch(branch, await detectDefaultBranch(root, { env }));
  return {
    branch, detached: branch === null, hasRemote: address.ok, ahead, isDefaultBranch: isDefault,
    canPush: Boolean(branch) && address.ok && ahead > 0,
    compareUrl: compareUrl(address.ok ? githubRepo(address.stdout) : null, branch, isDefault),
  };
}

// Read in this order: a refused key also says "Could not read from remote repository", which on its own means the line is down.
const pushFailure = text => (/^!\t.*\[rejected\].*\((?:fetch first|non-fast-forward|stale info)\)/m.test(text) ? 'rejected'
  : /\[remote rejected\]/.test(text) ? 'failed'
  : /Authentication failed|could not read (?:Username|Password)|terminal prompts disabled|Permission denied|Permission to \S+ denied|returned error: 40[13]|Repository not found|Host key verification failed|Invalid username or password/i.test(text) ? 'auth'
  : /Could not resolve host|unable to access|Failed to connect|Connection (?:timed out|refused|reset|closed)|Network is unreachable|Operation timed out|Could not read from remote repository|does not appear to be a git repository|unexpected disconnect/i.test(text) ? 'network'
  : 'failed');

const PUSH_MESSAGES = {
  auth: 'GitHub did not accept the sign-in, or this account may not write there.',
  rejected: 'The remote has commits this computer does not have.',
  network: 'The remote could not be reached.',
  noRemote: `There is no remote named ${REMOTE}.`,
  detached: 'No branch is checked out.',
  branchChanged: 'The checked-out branch changed.',
  failed: 'The push did not go through.',
};

// Commands to try by hand. A branch name goes into one only when a shell reads it as the plain word it is.
function pushHint(code, branch, hasUpstream) {
  if (code === 'detached') return 'git switch <branch>';
  if (code === 'noRemote') return `git remote add ${REMOTE} <url>`;
  if (code === 'rejected') return hasUpstream ? 'git pull --rebase' : Boolean(branch) && /^[\w][\w./-]*$/.test(branch) ? `git pull --rebase ${REMOTE} ${branch}` : `git fetch ${REMOTE}`;
  return `git push -u ${REMOTE} HEAD`;
}

export const pushRefusal = (code, branch = null, hasUpstream = false) => ({ pushed: false, code, error: PUSH_MESSAGES[code], hint: pushHint(code, branch, hasUpstream) });

/**
 * Sends the checked-out branch, and only it, to the branch of the same name on `origin`. `confirmed` is the name the writer saw
 * when they agreed; a different checkout is refused. The refspec names that branch, so a checkout switched after this read still
 * sends what was agreed to. Never throws, and never passes on what git printed.
 */
export async function pushCurrentBranch(root, { env = process.env, confirmed, timeout = PUSH_TIMEOUT_MS } = {}) {
  const read = reader(root, env);
  const branch = await currentBranch(read);
  if (!branch) return pushRefusal('detached');
  if (branch !== confirmed) return pushRefusal('branchChanged');
  const address = await read('remote', 'get-url', '--push', REMOTE);
  if (!address.ok) return pushRefusal('noRemote');
  const upstream = await read('rev-parse', '--abbrev-ref', '--symbolic-full-name', `${branch}@{u}`);
  const isDefault = isDefaultBranch(branch, await detectDefaultBranch(root, { env }));
  const ref = `refs/heads/${branch}`;
  // The two `--no-` options undo settings (push.followTags, push.recurseSubmodules) that would send more than this one branch.
  const args = ['push', '--porcelain', '--no-follow-tags', '--no-recurse-submodules', ...(upstream.ok ? [] : ['-u']), '--', REMOTE, `${ref}:${ref}`];
  // Untranslated output, so a failure can be told apart; and no window or prompt that nobody here could answer.
  const sent = await run(root, args, { ...env, LC_ALL: 'C', LANGUAGE: 'C', GCM_INTERACTIVE: 'never', SSH_ASKPASS_REQUIRE: 'never' }, timeout);
  if (!sent.ok) return pushRefusal(sent.error?.killed ? 'network' : pushFailure(`${sent.stdout}\n${sent.stderr}`), branch, upstream.ok);
  return { pushed: true, branch, remote: REMOTE, isDefaultBranch: isDefault, compareUrl: compareUrl(githubRepo(address.stdout), branch, isDefault) };
}

const reasonOf = text => (/Author identity unknown|unable to auto-detect email|empty ident name|Please tell me who you are/i.test(text) ? 'identity'
  : /nothing (added )?to commit|no changes added|nothing to commit/i.test(text) ? 'nothing'
  : /unmerged|conflict|cannot do a partial commit during a merge/i.test(text) ? 'conflict'
  : 'failed');

/**
 * Commits `relPath` (and only it) on the current branch. Never throws: a commit that cannot be made comes back as
 * { committed: false, reason, message }, so finishing an article is never undone by git.
 */
export async function commitFile(root, relPath, { env = process.env, message } = {}) {
  message = commitMessage(message, `Edit ${relPath} (Bragi)`);
  // The name is a file, never a pattern: `[draft] post.md` or a name with `*` in it would otherwise also match its neighbours.
  const added = await run(root, ['--literal-pathspecs', 'add', '--', relPath], env);
  if (added.missing) return { committed: false, reason: 'noGit', message: 'git was not found' };
  if (!added.ok) return { committed: false, reason: reasonOf(added.stderr), message: withoutPrivate(added.stderr) };
  // `--only` with a path commits that path's content and leaves anything else the writer has staged where it is.
  const commit = await run(root, ['--literal-pathspecs', 'commit', '--only', '-m', message, '--', relPath], env);
  if (!commit.ok) {
    const text = `${commit.stderr}\n${commit.stdout}`;
    return { committed: false, reason: reasonOf(text), message: withoutPrivate(text.trim().split('\n').slice(0, 3).join(' ')) };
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
