// GithubRemote: the only part of the GitHub source that talks to GitHub, through the `gh` CLI. It opens or updates a pull
// request once a person has confirmed it, reads unresolved review comments, and records what it learned in sync_state.
// It never runs `git fetch`, `git pull` or `git ls-remote`, and never shows raw gh or git output: errors are classified
// into a SourceError whose message is a fixed sentence.
import { spawn } from 'node:child_process';
import { BragiToolError } from './errors.ts';
import { transaction } from './migrate.ts';
import type { Store } from './open.ts';
import { SourceError } from './source-adapter.ts';

/** Runs `gh` with these arguments (no shell) and `input` on stdin. Resolves with the exit code; only a missing gh rejects. */
export type ExecGh = (args: readonly string[], opts: { cwd?: string; input?: string }) => Promise<{ code: number; stdout: string; stderr: string }>;

export const defaultExecGh: ExecGh = (args, { cwd, input }) => new Promise((resolve, reject) => {
  const child = spawn('gh', [...args], { cwd, shell: false, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' } });
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', (c: string) => { stdout += c; });
  child.stderr.setEncoding('utf8').on('data', (c: string) => { stderr += c; });
  child.on('error', error => reject((error as NodeJS.ErrnoException).code === 'ENOENT' ? new SourceError('AUTH_REQUIRED', 'The GitHub CLI (gh) is not installed') : error));
  child.on('close', code => resolve({ code: code ?? 1, stdout, stderr }));
  child.stdin.on('error', () => {});
  child.stdin.end(input ?? '');
});

/** First match wins: a signing failure often also says "error", and a rejected push may mention the network. */
const RULES: ReadonlyArray<readonly [SourceError['code'], RegExp, string]> = [
  ['SIGNING_FAILED', /gpg failed|cannot run gpg|ssh-keygen|failed to sign the data|1password|signing failed|gpg: signing/i,
    'Signing the commit failed. The text is saved; check the signing setup (gpg, ssh-keygen or the password manager) and try again.'],
  ['PUSH_REJECTED', /non-fast-forward|\[rejected\]|\brejected\b|fetch first/i,
    'The remote branch has moved ahead. Bragi does not pull; resolve it in a terminal.'],
  ['AUTH_REQUIRED', /authentication failed|not logged into|gh auth login|HTTP 401|permission denied|bad credentials|requires authentication/i,
    'GitHub needs a login. Run `gh auth login` and try again.'],
  ['NETWORK_OFFLINE', /could not resolve host|ENOTFOUND|ECONNREFUSED|ECONNRESET|timed out|network is unreachable|connection refused/i,
    'GitHub could not be reached. The local copy is unchanged; try again when online.'],
];

/** gh or git stderr as a SourceError. The message is a fixed summary: no token, URL or path from the log reaches it. */
export function classifyGitError(stderr: string): SourceError {
  for (const [code, pattern, message] of RULES) if (pattern.test(stderr)) return new SourceError(code, message);
  return new SourceError('IO_ERROR', 'The GitHub command failed. Nothing was changed on GitHub.');
}

export interface CreateOrUpdatePrInput {
  cwd: string;
  branch: string;
  base?: string;
  title: string;
  body: string;
  /** Only true after a person pressed the button (or answered yes). Anything else refuses before gh runs. */
  confirmed: boolean;
  existingPrNumber?: number;
  execGh?: ExecGh;
}
export interface PrResult { action: 'created' | 'updated'; number: number; url: string }

const PROTECTED_BRANCHES = new Set(['main', 'master']);
/** A git branch name as gh will take it: no spaces or control characters, no leading "-", none of git's special characters. */
function checkBranch(name: string, field: string, { allowProtected = false } = {}) {
  if (name === '' || name.startsWith('-') || (!allowProtected && PROTECTED_BRANCHES.has(name)) || /[\s\0-\x1f\x7f~^:?*[\\]/.test(name)) {
    throw new SourceError('DIALECT_VIOLATION', `${field} must be a branch name${allowProtected ? '' : ' other than main or master'} (no spaces, control characters or leading "-")`);
  }
}

const PR_URL = /https:\/\/[^\s/]+\/[^\s/]+\/[^\s/]+\/pull\/(\d+)/;

async function runGh(execGh: ExecGh, args: string[], opts: { cwd?: string; input?: string }) {
  const r = await execGh(args, opts);
  if (r.code !== 0) throw classifyGitError(r.stderr);
  return r.stdout;
}

/**
 * Opens a pull request for `branch`, or rewrites the title and body of `existingPrNumber`. The body goes through stdin
 * (`--body-file -`) and every value is its own argv entry in `--flag=value` form, so nothing is interpolated by a shell
 * or read as another flag.
 */
export async function createOrUpdatePr(input: CreateOrUpdatePrInput): Promise<PrResult> {
  if (input.confirmed !== true) throw new SourceError('READ_ONLY_SOURCE', 'PR creation/update requires explicit confirmation');
  checkBranch(input.branch, 'branch');
  if (input.base !== undefined) checkBranch(input.base, 'base', { allowProtected: true });
  if (input.title.trim() === '') throw new SourceError('DIALECT_VIOLATION', 'A pull request needs a title');
  const execGh = input.execGh ?? defaultExecGh;
  const opts = { cwd: input.cwd, input: input.body };

  if (input.existingPrNumber !== undefined) {
    const n = input.existingPrNumber;
    if (!Number.isSafeInteger(n) || n < 1) throw new SourceError('DIALECT_VIOLATION', 'existingPrNumber must be a positive integer');
    const out = await runGh(execGh, ['pr', 'edit', String(n), `--title=${input.title}`, '--body-file', '-'], opts);
    return { action: 'updated', number: n, url: PR_URL.exec(out)?.[0] ?? '' };
  }
  const args = ['pr', 'create', `--head=${input.branch}`, ...(input.base !== undefined ? [`--base=${input.base}`] : []), `--title=${input.title}`, '--body-file', '-'];
  const out = await runGh(execGh, args, opts);
  const m = PR_URL.exec(out);
  if (!m) throw new SourceError('IO_ERROR', 'gh did not report the new pull request');
  return { action: 'created', number: Number(m[1]), url: m[0] };
}

export interface PrReviewComment {
  origin: 'github_review';
  comment_id: string;
  thread_id: string;
  path: string | null;
  line: number | null;
  author: string;
  body: string;
  created_at: string;
  pr_number: number;
  resolved: boolean;
}

const REVIEW_THREADS_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) { reviewThreads(first: 100) { nodes {
    id isResolved path line comments(first: 20) { nodes { id author { login } body createdAt } }
  } } } }
}`;

interface ThreadNode { id: string; isResolved: boolean; path: string | null; line: number | null; comments: { nodes: Array<{ id: string; author: { login: string } | null; body: string; createdAt: string }> } }

const REPO_PART = /^[A-Za-z0-9_.-]{1,100}$/;

/** The comments of every unresolved review thread on the pull request, oldest thread first, ready to become comment.added. */
export async function fetchPrReviewComments({ owner, repo, prNumber, execGh = defaultExecGh }: { owner: string; repo: string; prNumber: number; execGh?: ExecGh }): Promise<PrReviewComment[]> {
  if (!REPO_PART.test(owner) || !REPO_PART.test(repo)) throw new SourceError('DIALECT_VIOLATION', 'owner and repo must be GitHub names');
  if (!Number.isSafeInteger(prNumber) || prNumber < 1) throw new SourceError('DIALECT_VIOLATION', 'prNumber must be a positive integer');
  const out = await runGh(execGh, ['api', 'graphql', '-f', `query=${REVIEW_THREADS_QUERY}`, '-f', `owner=${owner}`, '-f', `name=${repo}`, '-F', `number=${prNumber}`], {});
  let parsed: { data?: { repository?: { pullRequest?: { reviewThreads?: { nodes?: ThreadNode[] } } | null } | null }; errors?: Array<{ message?: string }> };
  try { parsed = JSON.parse(out); } catch { throw new SourceError('IO_ERROR', 'GitHub answered with something that is not JSON'); }
  if (parsed.errors?.length) throw classifyGitError(parsed.errors.map(e => e.message ?? '').join('\n'));
  const threads = parsed.data?.repository?.pullRequest?.reviewThreads?.nodes;
  if (!Array.isArray(threads)) throw new SourceError('IO_ERROR', 'GitHub did not return the review threads');
  return threads.filter(t => !t.isResolved).flatMap(t => t.comments.nodes.map(c => ({
    origin: 'github_review' as const, comment_id: c.id, thread_id: t.id, path: t.path ?? null, line: t.line ?? null,
    author: c.author?.login ?? 'ghost', body: c.body, created_at: c.createdAt, pr_number: prNumber, resolved: false,
  })));
}

// ---- sync_state ---------------------------------------------------------------------------------------------------------

export const REMOTE_PR_STATES = ['open', 'merged', 'closed', 'unknown'] as const;
export const CI_STATES = ['success', 'failure', 'pending', 'none', 'unknown'] as const;

export interface SyncState {
  doc_id: string;
  git_head_sha: string | null;
  git_blob_sha: string | null;
  remote_pr_number: number | null;
  remote_pr_state: typeof REMOTE_PR_STATES[number] | null;
  ci_state: typeof CI_STATES[number] | null;
  gate_verdict: string | null;
  last_synced_at: string;
  last_error: string | null;
}
/** Fields left out keep their stored value; null clears one. */
export type SyncStateInput = Partial<Omit<SyncState, 'doc_id'>> & { doc_id: string };

const SYNC_FIELDS = ['git_head_sha', 'git_blob_sha', 'remote_pr_number', 'remote_pr_state', 'ci_state', 'gate_verdict', 'last_error'] as const;
const invalid = (path: string, message: string) => new BragiToolError('SCHEMA_INVALID', `${path}: ${message}`, { issues: [{ path, message }] });

export function getSyncState(store: Store, docId: string): SyncState | null {
  const row = store.db.prepare('SELECT * FROM sync_state WHERE doc_id = ?').get(docId) as SyncState | undefined;
  return row ? { ...row } : null;
}

/** Records what Bragi last learned about the document's commit, pull request and CI. The document must be in the index. */
export function upsertSyncState(store: Store, input: SyncStateInput): SyncState {
  if (input.remote_pr_state != null && !REMOTE_PR_STATES.includes(input.remote_pr_state)) throw invalid('remote_pr_state', REMOTE_PR_STATES.join(', '));
  if (input.ci_state != null && !CI_STATES.includes(input.ci_state)) throw invalid('ci_state', CI_STATES.join(', '));
  if (input.remote_pr_number != null && (!Number.isSafeInteger(input.remote_pr_number) || input.remote_pr_number < 1)) throw invalid('remote_pr_number', 'a positive integer');
  if (!store.db.prepare('SELECT 1 FROM documents WHERE doc_id = ?').get(input.doc_id)) throw new BragiToolError('UNKNOWN_DOC', `No document ${input.doc_id}`);
  const at = input.last_synced_at ?? new Date().toISOString();
  let saved!: SyncState;
  // One IMMEDIATE transaction: two writers updating different fields of the same row cannot lose each other's change.
  transaction(store.db, () => {
    const merged = { ...getSyncState(store, input.doc_id) };
    for (const key of SYNC_FIELDS) if (input[key] !== undefined) (merged as Record<string, unknown>)[key] = input[key];
    const values = SYNC_FIELDS.map(k => (merged as Record<string, unknown>)[k] ?? null) as Array<string | number | null>;
    store.db.prepare(`INSERT INTO sync_state (doc_id, ${SYNC_FIELDS.join(', ')}, last_synced_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (doc_id) DO UPDATE SET ${SYNC_FIELDS.map(k => `${k} = excluded.${k}`).join(', ')}, last_synced_at = excluded.last_synced_at`)
      .run(input.doc_id, ...values, at);
    saved = getSyncState(store, input.doc_id)!;
  });
  return saved;
}
