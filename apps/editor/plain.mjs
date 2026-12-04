// A plain folder of Markdown files as a Bragi workspace. The writer's .md files stay where they are and are written
// only when a version is finished. Each file gets one run per version under .bragi/runs/<slug>/v<n>/, holding a
// snapshot of the file (source.md) so the rest of the editor works on its usual run layout unchanged.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { atomicWrite } from './atomic.mjs';

export const STATE_DIR = '.bragi';
export const RUNS_DIR = path.join(STATE_DIR, 'runs');
export const TARGET_ID = 'text';
const MAX_DEPTH = 3;
const MAX_FILES = 500;
const MAX_BYTES = 2 * 1024 * 1024;
const SKIP = new Set(['node_modules']);

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const inside = (parent, child) => child === parent || child.startsWith(parent + path.sep);
const exists = file => fs.access(file).then(() => true, () => false);

/** The workspace's Markdown files as forward-slash paths relative to the root, sorted. Dot folders are never read. */
export async function listMarkdown(root) {
  const out = [];
  const walk = async (dir, depth) => {
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (out.length >= MAX_FILES || entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory() && !SKIP.has(entry.name) && depth < MAX_DEPTH) await walk(full, depth + 1);
      else if (entry.isFile() && /\.md$/i.test(entry.name)) out.push(path.relative(root, full).split(path.sep).join('/'));
    }
  };
  await walk(root, 1);
  return out;
}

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

export const syncWorkspace = rootInput => serialized(() => syncNow(rootInput));

async function syncNow(rootInput) {
  const root = await fs.realpath(rootInput);
  await fs.mkdir(path.join(root, RUNS_DIR), { recursive: true });
  // A file deleted or unreadable since the listing is skipped, so one file never takes the whole list down.
  for (const relPath of await listMarkdown(root)) {
    try { await syncFile(root, relPath); } catch (error) { if (!['ENOENT', 'EACCES', 'EPERM', 'EISDIR'].includes(error.code)) throw error; }
  }
}

/** Opens a new version of a finished file on request (the writer wants to edit it again). Returns the new run folder. */
export const reopen = (rootInput, runDir) => serialized(() => reopenNow(rootInput, runDir));

async function reopenNow(rootInput, runDir) {
  const root = await fs.realpath(rootInput);
  const target = await readRun(runDir);
  if (!target || !(await readFinished(runDir))) throw Object.assign(new Error('Only a finished version can be reopened'), { status: 409 });
  const articleDir = path.dirname(runDir);
  const latest = (await versions(articleDir)).at(-1);
  if (path.basename(runDir) !== `v${latest}`) throw Object.assign(new Error('A newer version already exists'), { status: 409 });
  const file = await originPath(root, target.origin);
  return createVersion(articleDir, latest + 1, target.origin, await fs.readFile(file));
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
