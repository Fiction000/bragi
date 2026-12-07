// A plain folder of Markdown files as a Bragi workspace. The writer's .md files stay where they are and are written
// only when a version is finished. Each file gets one run per version under .bragi/runs/<slug>/v<n>/, holding a
// snapshot of the file (source.md) so the rest of the editor works on its usual run layout unchanged.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { atomicWrite } from './atomic.mjs';
import { listScoped, TREE_CAP } from './scope.mjs';

export const STATE_DIR = '.bragi';
export const RUNS_DIR = path.join(STATE_DIR, 'runs');
export const TARGET_ID = 'text';
const MAX_BYTES = 2 * 1024 * 1024;

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const inside = (parent, child) => child === parent || child.startsWith(parent + path.sep);
const exists = file => fs.access(file).then(() => true, () => false);

/** The workspace's Markdown files as forward-slash paths relative to the root, sorted. Dot folders are never read. */
export const listMarkdown = async root => (await listScoped(root, null)).files;

/** A folder name that is stable for one path and never collides with another: readable ASCII plus a hash of the path. */
export function slugFor(relPath) {
  const stem = relPath.replace(/\.md$/i, '').normalize('NFKC').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  const hash = sha256(relPath).slice(0, 8);
  return stem ? `${stem}-${hash}` : `md-${hash}`;
}

export function titleFor(relPath, text) {
  const heading = /^#[ \t]+(.+?)[ \t#]*$/m.exec(text.replace(/^---\r?\n[\s\S]*?\r?\n---[ \t]*\r?\n/, ''));
  return heading ? heading[1].trim() : path.posix.basename(relPath).replace(/\.md$/i, '');
}

async function versions(articleDir) {
  let entries;
  try { entries = await fs.readdir(articleDir, { withFileTypes: true }); } catch { return []; }
  return entries.filter(e => e.isDirectory() && /^v\d+$/.test(e.name)).map(e => Number(e.name.slice(1))).sort((a, b) => a - b);
}

async function readRun(runDir) {
  try {
    const listing = JSON.parse(await fs.readFile(path.join(runDir, 'editor-targets.json'), 'utf8'));
    const target = listing.targets?.[0];
    return target?.origin ? target : null;
  } catch { return null; }
}

async function readFinished(runDir) {
  try { return JSON.parse(await fs.readFile(path.join(runDir, '05_final', 'editor', TARGET_ID, 'finished.json'), 'utf8')); }
  catch { return null; }
}

async function createVersion(articleDir, n, relPath, bytes) {
  const runDir = path.join(articleDir, `v${n}`);
  await fs.mkdir(runDir, { recursive: true });
  await atomicWrite(path.join(runDir, 'source.md'), bytes);
  const target = { id: TARGET_ID, title: titleFor(relPath, bytes.toString('utf8')), medium: 'article', version: `v${n}`, source: 'source.md', origin: relPath, originSha256: sha256(bytes) };
  await atomicWrite(path.join(runDir, 'editor-targets.json'), JSON.stringify({ targets: [target] }, null, 2) + '\n');
  return runDir;
}

// Brings one file's runs up to date. Idempotent: run twice on the same files, it changes nothing the second time.
// A new version starts when there is none, or when the file changed after the latest version was finished.
// An unfinished version nobody has edited yet follows the file; one with edits is left alone (finish then reports a conflict).
async function syncFile(root, relPath) {
  const file = path.join(root, relPath);
  const stat = await fs.stat(file);
  if (stat.size > MAX_BYTES) return;
  const bytes = await fs.readFile(file);
  const articleDir = path.join(root, RUNS_DIR, slugFor(relPath));
  const list = await versions(articleDir);
  if (list.length === 0) return void await createVersion(articleDir, 1, relPath, bytes);
  const latest = list.at(-1), runDir = path.join(articleDir, `v${latest}`);
  const target = await readRun(runDir);
  const sha = sha256(bytes);
  if (!target) return void await createVersion(articleDir, latest + 1, relPath, bytes);
  // Finished first: a file put back to the text the version started from is still a change from the finished text.
  const finished = await readFinished(runDir);
  if (finished) {
    if (sha !== finished.finalSha256) await createVersion(articleDir, latest + 1, relPath, bytes);
    return;
  }
  if (sha === target.originSha256) return;
  if (!(await exists(path.join(runDir, '05_final', 'editor', TARGET_ID, 'nat-final.md')))) await createVersion(articleDir, latest, relPath, bytes);
}

// Syncing, saving a plain draft and reopening all go through one queue, so a sync never refreshes a snapshot between a
// save's revision check and its write, and two syncs never create the same next version.
let queue = Promise.resolve();
export function serialized(fn) {
  const run = queue.then(fn, fn);
  queue = run.catch(() => {});
  return run;
}

// Only the files of the scope are copied (null: all of them). Returns that listing, so the caller can report a limit that cut it.
export const syncWorkspace = (rootInput, scope = null) => serialized(() => syncNow(rootInput, scope));

async function syncNow(rootInput, scope) {
  const root = await fs.realpath(rootInput);
  await fs.mkdir(path.join(root, RUNS_DIR), { recursive: true });
  const listing = await listScoped(root, scope);
  // A file deleted or unreadable since the listing is skipped, so one file never takes the whole list down.
  for (const relPath of listing.files) {
    try { await syncFile(root, relPath); } catch (error) { if (!['ENOENT', 'EACCES', 'EPERM', 'EISDIR'].includes(error.code)) throw error; }
  }
  return listing;
}

/** One value over the names, sizes and write times of the range's files. Reads no contents and writes nothing. */
export async function workspaceSignature(rootInput, scope = null) {
  const root = await fs.realpath(rootInput);
  // The front matter condition is left out: reading every file's head each second costs more than one extra list read.
  const { files } = await listScoped(root, scope && { ...scope, frontmatter: undefined }, { maxFiles: TREE_CAP });
  const facts = await Promise.all(files.map(rel => fs.stat(path.join(root, rel)).then(s => `${rel}\0${s.size}\0${s.mtimeMs}`, () => rel)));
  return sha256(facts.join('\n'));
}

const versionOf = run => Number(/\/v(\d+)$/.exec(run.relPath)?.[1] ?? 0);

// A plain folder has no pull requests or agent queue: an article is being written or it is finished, as its latest
// version says. Earlier versions are history, so the list neither opens them nor takes their titles.
export function plainDrafts(drafts) {
  return drafts.map(draft => {
    const latest = draft.editorRuns.toSorted((a, b) => versionOf(b) - versionOf(a))[0];
    const finished = Boolean(latest?.targets.length) && latest.targets.every(t => t.finished);
    const edited = Boolean(latest?.targets.some(t => !t.finished && t.editedAt));
    return { ...draft, title: latest?.targets[0]?.title ?? draft.title, editorRuns: latest ? [latest] : [], stage: finished ? 'finished' : 'writing', stageLabel: '', waitingOn: finished ? 'none' : 'author', reasons: [], edited };
  });
}

/**
 * Where each listed article sits and when it last changed: the writer's own file (Obsidian, Finder, sync) or the editor's
 * last save, whichever is newer. The snapshot inside .bragi is not asked, since every untouched file got one at the same sync.
 */
export async function placeDrafts(rootInput, drafts, files) {
  const root = await fs.realpath(rootInput);
  const relOf = new Map(files.map(rel => [slugFor(rel), rel]));
  return Promise.all(drafts.map(async draft => {
    const rel = relOf.get(draft.slug);
    if (rel === undefined) return draft;
    const fileMs = await fs.stat(path.join(root, rel)).then(s => s.mtimeMs, () => 0);
    const editedMs = Math.max(0, ...draft.editorRuns.flatMap(r => r.targets.map(t => (t.editedAt ? Date.parse(t.editedAt) : 0))));
    const updatedMs = Math.max(fileMs, editedMs);
    const dir = path.posix.dirname(rel);
    return { ...draft, folder: dir === '.' ? '' : dir, ...(updatedMs > 0 ? { updatedAt: new Date(updatedMs).toISOString() } : {}) };
  }));
}

export async function isLatestVersion(runDir) {
  return path.basename(runDir) === `v${(await versions(path.dirname(runDir))).at(-1)}`;
}

/** Opens a new version of a finished file on request (the writer wants to edit it again). Returns the new run folder. */
export const reopen = (rootInput, runDir) => serialized(() => reopenNow(rootInput, runDir));

async function reopenNow(rootInput, runDir) {
  const root = await fs.realpath(rootInput);
  const target = await readRun(runDir);
  if (!target || !(await readFinished(runDir))) throw Object.assign(new Error('Only a finished version can be reopened'), { status: 409 });
  if (!(await isLatestVersion(runDir))) throw Object.assign(new Error('A newer version already exists'), { status: 409 });
  const articleDir = path.dirname(runDir);
  const file = await originPath(root, target.origin);
  return createVersion(articleDir, (await versions(articleDir)).at(-1) + 1, target.origin, await fs.readFile(file));
}

/** The real path of a run's original file, which must be a regular file inside the workspace. */
/** Throws unless the origin is a plain relative path inside the workspace by its text alone. */
export function checkOrigin(relPath) {
  if (typeof relPath !== 'string' || !relPath || path.isAbsolute(relPath) || relPath.includes('\0') || relPath.split(/[\\/]/).some(p => p === '..' || p.startsWith('.'))) throw new Error('Unsafe origin');
}

export async function originPath(rootInput, relPath) {
  const root = await fs.realpath(rootInput);
  checkOrigin(relPath);
  const real = await fs.realpath(path.join(root, relPath));
  if (!inside(root, real) || path.relative(root, real).split(path.sep).some(p => p.startsWith('.')) || !(await fs.stat(real)).isFile()) throw new Error('Origin outside the workspace');
  return real;
}

// Finishing writes the text back to the writer's file, but only over the version the run started from: if the file was
// changed elsewhere meanwhile, it is left as it is and the finished text stays in the run. The old file is kept in .bragi/backups.
export async function writeBack(rootInput, runDir, contents) {
  const root = await fs.realpath(rootInput);
  const target = await readRun(runDir);
  if (!target) throw new Error('Not a plain workspace run');
  const file = await originPath(root, target.origin);
  const current = await fs.readFile(file);
  if (sha256(current) !== target.originSha256) return { written: false, reason: 'changed' };
  const backups = path.join(root, STATE_DIR, 'backups');
  await fs.mkdir(backups, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  await atomicWrite(path.join(backups, `${slugFor(target.origin)}-${target.version}-${stamp}.md`), current);
  const { mode } = await fs.stat(file);
  await atomicWrite(file, contents);
  await fs.chmod(file, mode & 0o777);
  return { written: true, path: target.origin };
}
