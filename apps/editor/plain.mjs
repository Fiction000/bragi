// A plain folder of Markdown files as a Bragi workspace. The writer's .md files stay where they are and are written
// only when a version is finished. Each file gets one run per version under .bragi/runs/<slug>/v<n>/, holding a
// snapshot of the file (source.md) so the rest of the editor works on its usual run layout unchanged.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { atomicWrite, atomicWriteOnce, claimName, syncDir } from './atomic.mjs';
import { extractFrontmatterTitle, splitFrontmatter } from './frontmatter.mjs';
import { frontMatches, listScoped } from './scope.mjs';
import { createLocalFsAdapter, DEFAULT_HYGIENE, detectDialectProfile, effectiveArchiveState, encodeRunKey, lifecycleOf, SourceError } from '@wle/core';
import { filenameFromTitle, normalizeFilenameKey, stemOfFilename, validateExplicitFilename } from './src/draft-filename.mjs';

export const STATE_DIR = '.bragi';
export const RUNS_DIR = path.join(STATE_DIR, 'runs');
export const TARGET_ID = 'text';
const MAX_BYTES = 2 * 1024 * 1024;
const SYNC_AT_ONCE = 16;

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
  const { title, body } = extractFrontmatterTitle(text);
  if (title) return title;
  const heading = /^#[ \t]+(.+?)[ \t#]*$/m.exec(body);
  return heading ? heading[1].trim() : path.posix.basename(relPath).replace(/\.md$/i, '');
}

async function versions(articleDir) {
  let entries;
  try { entries = await fs.readdir(articleDir, { withFileTypes: true }); } catch { return []; }
  return entries.filter(e => e.isDirectory() && /^v\d+$/.test(e.name)).map(e => Number(e.name.slice(1))).sort((a, b) => a - b);
}

async function readListing(runDir) {
  try {
    const listing = JSON.parse(await fs.readFile(path.join(runDir, 'editor-targets.json'), 'utf8'));
    const target = listing.targets?.[0];
    if (!target?.origin) return null;
    return { target, createdBy: typeof listing.createdBy === 'string' ? listing.createdBy : undefined };
  } catch { return null; }
}

async function readRun(runDir) {
  return (await readListing(runDir))?.target ?? null;
}

async function readFinished(runDir) {
  try { return JSON.parse(await fs.readFile(path.join(runDir, '05_final', 'editor', TARGET_ID, 'finished.json'), 'utf8')); }
  catch { return null; }
}

async function createVersion(articleDir, n, relPath, bytes, createdBy = 'open') {
  const runDir = path.join(articleDir, `v${n}`);
  await fs.mkdir(runDir, { recursive: true });
  await atomicWrite(path.join(runDir, 'source.md'), bytes);
  const target = { id: TARGET_ID, title: titleFor(relPath, bytes.toString('utf8')), medium: 'article', version: `v${n}`, source: 'source.md', origin: relPath, originSha256: sha256(bytes) };
  const payload = createdBy && createdBy !== 'open' ? { createdBy, targets: [target] } : { targets: [target] };
  await atomicWrite(path.join(runDir, 'editor-targets.json'), JSON.stringify(payload, null, 2) + '\n');
  return runDir;
}

// Brings one file's runs up to date. Idempotent: run twice on the same files, it changes nothing the second time.
// A new version starts when there is none, or when the file changed after the latest version was finished.
// An unfinished version nobody has edited yet follows the file; one with edits is left alone (finish then reports a conflict).
async function syncFile(root, relPath, { createdBy = 'open' } = {}) {
  const file = path.join(root, relPath);
  const stat = await fs.stat(file);
  if (stat.size > MAX_BYTES) return false;
  const bytes = await fs.readFile(file);
  const articleDir = path.join(root, RUNS_DIR, slugFor(relPath));
  const list = await versions(articleDir);
  if (list.length === 0) { await createVersion(articleDir, 1, relPath, bytes, createdBy); return true; }
  const latest = list.at(-1), runDir = path.join(articleDir, `v${latest}`);
  const existing = await readListing(runDir);
  const target = existing?.target ?? null;
  const effectiveCreatedBy = createdBy !== 'open'
    ? createdBy
    : (existing?.createdBy && existing.createdBy !== 'open' ? existing.createdBy : 'open');
  const sha = sha256(bytes);
  if (!target) { await createVersion(articleDir, latest + 1, relPath, bytes, effectiveCreatedBy); return true; }
  // Finished first: a file put back to the text the version started from is still a change from the finished text.
  const finished = await readFinished(runDir);
  if (finished) {
    if (sha === finished.finalSha256) return false;
    await createVersion(articleDir, latest + 1, relPath, bytes, effectiveCreatedBy);
    return true;
  }
  if (sha === target.originSha256) return false;
  if (await exists(path.join(runDir, '05_final', 'editor', TARGET_ID, 'nat-final.md'))) return false;
  await createVersion(articleDir, latest, relPath, bytes, effectiveCreatedBy);
  return true;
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
/** The same sync, with the signature taken in the queue just before it: a file written during the sync still moves the next one. */
export const signedSync = (rootInput, scope = null) => serialized(async () => ({ signature: await workspaceSignature(rootInput, scope), listing: await syncNow(rootInput, scope) }));

/**
 * Lazy runs (a workspace with an index): one file's run is made or brought up to date when the file is opened or acted on,
 * never the whole folder at once. Serialized with saves and every other sync.
 */
export const materialize = (rootInput, relPath) => serialized(async () => syncFile(await fs.realpath(rootInput), relPath));

// After a write that adds a file: the whole range copied (eager), or only that file's run made when the range holds it (lazy).
async function syncAdded(root, scope, relPath, lazy, { createdBy = 'open' } = {}) {
  if (!lazy) {
    const listing = await listScoped(root, scope);
    await fs.mkdir(path.join(root, RUNS_DIR), { recursive: true });
    if (listing.files.includes(relPath)) await syncFile(root, relPath, { createdBy });
    return syncNow(root, scope);
  }
  const listing = await listScoped(root, scope);
  if (listing.files.includes(relPath)) await syncFile(root, relPath, { createdBy });
  return listing;
}

async function syncNow(rootInput, scope) {
  const root = await fs.realpath(rootInput);
  await fs.mkdir(path.join(root, RUNS_DIR), { recursive: true });
  const listing = await listScoped(root, scope);
  // Files are copied SYNC_AT_ONCE at a time; each has its own run folder, so they never touch the same files.
  // A file deleted or unreadable since the listing is skipped, so one file never takes the whole list down. Any other
  // failure stops the sync once the files already started are done, and the earliest one in the listing is thrown.
  const files = listing.files;
  const failures = [];
  let next = 0;
  const work = async () => {
    while (next < files.length && failures.length === 0) {
      const i = next++;
      try { await syncFile(root, files[i]); } catch (error) { if (!['ENOENT', 'EACCES', 'EPERM', 'EISDIR'].includes(error.code)) failures.push([i, error]); }
    }
  };
  await Promise.all(Array.from({ length: Math.min(SYNC_AT_ONCE, files.length) }, work));
  if (failures.length) throw failures.sort((a, b) => a[0] - b[0])[0][1];
  return listing;
}

/** One value over the names, sizes and write times of the range's files. Reads no contents and writes nothing. */
export async function workspaceSignature(rootInput, scope = null) {
  const root = await fs.realpath(rootInput);
  // The front matter condition is left out: reading every file's head each second costs more than one extra list read.
  const { files } = await listScoped(root, scope && { ...scope, frontmatter: undefined });
  const facts = await Promise.all(files.map(rel => fs.stat(path.join(root, rel)).then(s => `${rel}\0${s.size}\0${s.mtimeMs}`, () => rel)));
  return sha256(facts.join('\n'));
}

const versionOf = run => Number(/\/v(\d+)$/.exec(run.relPath)?.[1] ?? 0);

// A plain folder has no pull requests or agent queue: an article is being written or it is finished, as its latest
// version (or an explicit status.override.json stage) says. Earlier versions are history, so the list neither opens
// them nor takes their titles. Untouched files (opened-only with no edits, creation, or submission provenance) stay
// out of the Drafts count.
export function plainDrafts(drafts) {
  return drafts.map(draft => {
    const rawLatest = draft.editorRuns.toSorted((a, b) => versionOf(b) - versionOf(a))[0];
    const latest = rawLatest
      ? (({ listedAt: _listedAt, createdBy, ...run }) => ({
          ...run,
          ...(createdBy && createdBy !== 'open' ? { createdBy } : {}),
          targets: run.targets.map(({ finishedAt: _finishedAt, ...t }) => t),
        }))(rawLatest)
      : undefined;
    const latestFinished = Boolean(latest?.targets.length) && latest.targets.every(t => t.finished);
    const edited = Boolean(latest?.targets.some(t => !t.finished && t.editedAt));
    const lifecycle = lifecycleOf({
      stage: latestFinished ? 'finished' : 'writing',
      overrideStage: draft.overrideStage ?? null,
      overrideUpdatedAt: draft.overrideUpdatedAt ?? null,
      overridden: draft.overridden,
      prs: draft.prs,
      editorRuns: rawLatest ? [rawLatest] : [],
    });
    const isDone = lifecycle === 'done';
    const hasBragiHistory = draft.editorRuns.some(
      r => r.createdBy === 'create'
        || r.createdBy === 'submit'
        || r.createdBy === 'duplicate'
        || r.targets.some(t => t.finished || Boolean(t.editedAt)),
    );
    const untouched = !isDone && !edited && draft.archivedExplicit !== true && !draft.overridden && !hasBragiHistory;
    const stage = draft.overrideStage ?? (isDone ? 'finished' : 'writing');
    const out = {
      ...draft,
      title: latest?.targets[0]?.title ?? draft.title,
      editorRuns: latest ? [latest] : [],
      stage,
      stageLabel: '',
      lifecycle,
      waitingOn: isDone ? 'none' : 'author',
      reasons: [],
      edited,
    };
    if (untouched) out.untouched = true;
    else delete out.untouched;
    return out;
  });
}

/**
 * Where each listed article sits and when it last changed: the writer's own file (Obsidian, Finder, sync) or the editor's
 * last save, whichever is newer. The snapshot inside .bragi is not asked, since every untouched file got one at the same sync.
 */
export async function placeDrafts(rootInput, drafts, files, { hygiene = DEFAULT_HYGIENE, now = new Date() } = {}) {
  const root = await fs.realpath(rootInput);
  const relOf = new Map(files.map(rel => [slugFor(rel), rel]));
  return Promise.all(drafts.map(async draft => {
    const rel = relOf.get(draft.slug);
    if (rel === undefined) return draft;
    const fileMs = await fs.stat(path.join(root, rel)).then(s => s.mtimeMs, () => 0);
    const editedMs = Math.max(0, ...draft.editorRuns.flatMap(r => r.targets.flatMap(t => [Date.parse(t.editedAt ?? '') || 0, Date.parse(t.finishedAt ?? '') || 0])));
    const updatedMs = Math.max(fileMs, editedMs);
    const lastActivityAt = updatedMs > 0 ? new Date(updatedMs).toISOString() : null;
    const dir = path.posix.dirname(rel);
    const arch = effectiveArchiveState({ ...draft, lastActivityAt }, hygiene, now);
    const placed = {
      ...draft,
      folder: dir === '.' ? '' : dir,
      file: path.posix.basename(rel),
      archived: arch.archived,
      lastActivityAt,
    };
    if (lastActivityAt) placed.updatedAt = lastActivityAt;
    else delete placed.updatedAt;
    if (arch.archivedBy) placed.archivedBy = arch.archivedBy;
    else delete placed.archivedBy;
    if (arch.autoArchivedAt) placed.autoArchivedAt = arch.autoArchivedAt;
    else delete placed.autoArchivedAt;
    return placed;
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

async function legacyWriteBack(rootInput, runDir, contents) {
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

// Finishing writes the text back to the writer's file, but only over the version the run started from: if the file was
// changed elsewhere meanwhile, it is left as it is and the finished text stays in the run. The old file is kept in .bragi/backups.
export async function writeBack(rootInput, runDir, contents, options = {}) {
  if (process.env.BRAGI_WRITE_PATH === 'legacy') {
    return legacyWriteBack(rootInput, runDir, contents);
  }
  const root = await fs.realpath(rootInput);
  const target = await readRun(runDir);
  if (!target) throw new Error('Not a plain workspace run');
  const dialectProfile = options.dialectProfile
    ?? (options.scope?.kind === 'obsidian' ? 'obsidian' : detectDialectProfile(root));
  const externalBackupDir = options.backupDir ? path.resolve(options.backupDir) : null;
  const stageBackupDir = externalBackupDir ?? path.join(root, STATE_DIR, '.backups-stage');
  const finalBytes = typeof contents === 'string'
    ? Buffer.from(contents, 'utf8')
    : contents instanceof Uint8Array
      ? contents
      : Buffer.from(contents);
  const adapter = createLocalFsAdapter({
    rootPath: root,
    dialectProfile,
    scope: options.scope?.folders != null ? { folders: options.scope.folders } : undefined,
    backupDir: stageBackupDir,
    ...(typeof options.onBeforeRename === 'function' ? { onBeforeRename: options.onBeforeRename } : {}),
  });
  let result;
  try {
    result = await adapter.write_atomic(target.origin, finalBytes, target.originSha256, { backup: true, actor: 'author' });
  } catch (error) {
    if (!externalBackupDir) await fs.rmdir(stageBackupDir).catch(() => {});
    if (error instanceof SourceError) {
      if (error.code === 'STALE_BASE_HASH') return { written: false, reason: 'changed' };
      if (error.code === 'NOT_FOUND') return { written: false, reason: 'missing' };
      if (error.code === 'DIALECT_VIOLATION') return { written: false, reason: 'dialect_violation', message: error.message, code: error.code };
      if (error.code === 'ENCODING_CHANGED') return { written: false, reason: 'encoding_changed', message: error.message, code: error.code };
      return { written: false, reason: error.message, code: error.code };
    }
    throw error;
  }
  let backupWarning = null;
  if (result.backup_ref) {
    try {
      const backups = path.join(root, STATE_DIR, 'backups');
      await fs.mkdir(backups, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      let backupFile = path.join(backups, `${slugFor(target.origin)}-${target.version}-${stamp}.md`);
      if (await exists(backupFile)) {
        backupFile = path.join(backups, `${slugFor(target.origin)}-${target.version}-${stamp}-${randomUUID().slice(0, 8)}.md`);
      }
      if (externalBackupDir) {
        await atomicWrite(backupFile, await fs.readFile(result.backup_ref));
      } else {
        const stageRoot = path.resolve(stageBackupDir);
        const rel = path.relative(stageRoot, result.backup_ref);
        const generationName = rel.split(path.sep)[0];
        const generationDir = path.resolve(stageRoot, generationName);
        if (
          rel.startsWith('..')
          || path.isAbsolute(rel)
          || !generationName
          || generationName === '.'
          || generationName === '..'
          || generationDir === stageRoot
          || !inside(stageRoot, generationDir)
        ) {
          throw new Error('Refusing to remove backup directory outside staging root');
        }
        await fs.rename(result.backup_ref, backupFile);
        await fs.rm(generationDir, { recursive: true, force: true }).catch(() => {});
      }
    } catch (backupError) {
      backupWarning = backupError?.message ?? String(backupError);
    } finally {
      if (!externalBackupDir) await fs.rmdir(stageBackupDir).catch(() => {});
    }
  } else if (!externalBackupDir) {
    await fs.rmdir(stageBackupDir).catch(() => {});
  }
  return backupWarning
    ? { written: true, path: target.origin, backupWarning }
    : { written: true, path: target.origin };
}

// --- Draft lifecycle operations (plain workspaces only; never deletes user files) ---

const fail = (message, code, status = 400) => Object.assign(new Error(message), { status, code });
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,120}$/;
const FRONT_BLOCK_RE = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;
const MAX_TITLE_LEN = 200;
const TEMPLATE_SAMPLE_CAP = 20;
const TEMPLATE_HEAD_BYTES = 8 * 1024;

function isSafeFolderText(folder) {
  if (typeof folder !== 'string' || folder.includes('\0') || folder.includes('\\') || path.isAbsolute(folder) || /^[A-Za-z]:/.test(folder)) return false;
  if (folder === '') return true;
  return folder.split('/').every(part => part !== '' && part !== '.' && part !== '..' && !part.startsWith('.'));
}

function assertValidSlug(slug) {
  if (typeof slug !== 'string' || !SLUG_RE.test(slug)) throw fail('Invalid draft slug', 'invalidSlug', 400);
}

async function assertNoSymlinkSegments(root, relSegments, expectLastDir) {
  let cur = root;
  for (let i = 0; i < relSegments.length; i++) {
    cur = path.join(cur, relSegments[i]);
    let lst;
    try { lst = await fs.lstat(cur); }
    catch (error) {
      if (error.code === 'ENOENT') throw fail(expectLastDir ? 'Folder does not exist' : 'File not found', expectLastDir ? 'invalidFolder' : 'notFound', expectLastDir ? 400 : 404);
      throw error;
    }
    if (lst.isSymbolicLink()) throw fail('Symlinks are not allowed', 'invalidFolder', 400);
    const isLast = i === relSegments.length - 1;
    if (!isLast || expectLastDir) {
      if (!lst.isDirectory()) throw fail('Path is not a folder', 'invalidFolder', 400);
    } else if (!lst.isFile()) {
      throw fail('Origin is not a regular file', 'invalidPath', 400);
    }
  }
  const real = await fs.realpath(cur);
  if (!inside(root, real) || path.relative(root, real).split(path.sep).some(p => p.startsWith('.'))) {
    throw fail('Path outside workspace', 'invalidFolder', 400);
  }
  return real;
}

async function resolveSafeFolder(root, folderInput, scope, { allowSubfolders = false } = {}) {
  const scopedFolders = scope == null || scope.folders == null ? null : scope.folders;
  const folder = folderInput === undefined || folderInput === null
    ? (Array.isArray(scopedFolders) && scopedFolders.length ? scopedFolders[0] : '')
    : folderInput;
  if (!isSafeFolderText(folder)) throw fail('Invalid folder path', 'invalidFolder', 400);
  if (scopedFolders !== null) {
    if (!Array.isArray(scopedFolders)) throw fail('Folder is outside the configured scope', 'invalidFolder', 400);
    const allowed = allowSubfolders
      ? scopedFolders.some(f => typeof f === 'string' && (f === '' || folder === f || folder.startsWith(`${f}/`)))
      : scopedFolders.includes(folder);
    if (!allowed) throw fail('Folder is outside the configured scope', 'invalidFolder', 400);
  }
  const segments = folder === '' ? [] : folder.split('/');
  const realDir = await assertNoSymlinkSegments(root, segments, true);
  return { folder, realDir };
}

async function resolveSafeOriginNoSymlink(root, relPath) {
  try { checkOrigin(relPath); } catch { throw fail('Unsafe origin path', 'invalidPath', 400); }
  if (relPath.includes('\\') || /^[A-Za-z]:/.test(relPath)) throw fail('Unsafe origin path', 'invalidPath', 400);
  const segments = relPath.split('/');
  if (segments.some(part => part === '' || part === '.' || part === '..' || part.startsWith('.'))) {
    throw fail('Unsafe origin path', 'invalidPath', 400);
  }
  return assertNoSymlinkSegments(root, segments, false);
}

async function resolveArticleBySlug(root, slug, scope) {
  assertValidSlug(slug);
  const runsRoot = path.join(root, RUNS_DIR);
  const articleDir = path.join(runsRoot, slug);
  let lst;
  try { lst = await fs.lstat(articleDir); }
  catch (error) {
    if (error.code === 'ENOENT') throw fail('Draft not found', 'notFound', 404);
    throw error;
  }
  if (lst.isSymbolicLink() || !lst.isDirectory()) throw fail('Invalid draft run', 'invalidSlug', 400);
  const realArticle = await fs.realpath(articleDir);
  if (!inside(await fs.realpath(runsRoot), realArticle)) throw fail('Invalid draft run', 'invalidSlug', 400);
  const verList = await versions(realArticle);
  if (verList.length === 0) throw fail('Draft not found', 'notFound', 404);
  const latest = verList.at(-1);
  const latestRunDir = path.join(realArticle, `v${latest}`);
  const target = await readRun(latestRunDir);
  if (!target) throw fail('Draft not found', 'notFound', 404);
  const originFile = await resolveSafeOriginNoSymlink(root, target.origin);
  const dirName = path.posix.dirname(target.origin);
  const folder = dirName === '.' ? '' : dirName;
  const { realDir } = await resolveSafeFolder(root, folder, scope, { allowSubfolders: true });
  return { articleDir: realArticle, verList, latest, latestRunDir, target, originFile, folder, realDir };
}

function yamlScalar(value) {
  return /^[A-Za-z0-9_.-]+$/.test(value) ? value : JSON.stringify(value);
}

async function commonFrontmatterKeys(realDir) {
  let entries;
  try { entries = (await fs.readdir(realDir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name)); }
  catch { return []; }
  const keySets = [];
  let firstOrder = null;
  let checked = 0;
  for (const entry of entries) {
    if (checked >= TEMPLATE_SAMPLE_CAP) break;
    if (!entry.isFile() || entry.isSymbolicLink() || entry.name.startsWith('.') || !/\.md$/i.test(entry.name)) continue;
    checked++;
    let handle;
    let head = '';
    try {
      handle = await fs.open(path.join(realDir, entry.name), 'r');
      const { bytesRead, buffer } = await handle.read(Buffer.alloc(TEMPLATE_HEAD_BYTES), 0, TEMPLATE_HEAD_BYTES, 0);
      head = buffer.subarray(0, bytesRead).toString('utf8');
    } catch { continue; }
    finally { await handle?.close(); }
    const m = FRONT_BLOCK_RE.exec(head);
    if (!m) continue;
    const keys = [];
    for (const line of m[1].split(/\r?\n/)) {
      const km = /^([A-Za-z0-9_-]+)[ \t]*:/.exec(line);
      if (km && !keys.includes(km[1])) keys.push(km[1]);
    }
    if (keys.length === 0) continue;
    if (!firstOrder) firstOrder = keys;
    keySets.push(new Set(keys));
  }
  if (!firstOrder || keySets.length === 0) return [];
  return firstOrder.filter(key => keySets.every(set => set.has(key)));
}

async function buildInitialMarkdown(cleanTitle, realDir, { useTemplate, scope }) {
  const templateKeys = useTemplate ? await commonFrontmatterKeys(realDir) : [];
  const scopeFm = scope?.frontmatter?.key ? scope.frontmatter : null;
  const fmLines = [];
  const seen = new Set();
  for (const key of templateKeys) {
    seen.add(key);
    if (scopeFm && key === scopeFm.key) fmLines.push(`${key}: ${yamlScalar(scopeFm.value)}`);
    else fmLines.push(`${key}:`);
  }
  if (scopeFm && !seen.has(scopeFm.key)) {
    fmLines.push(`${scopeFm.key}: ${yamlScalar(scopeFm.value)}`);
  }
  if (fmLines.length > 0) return `---\n${fmLines.join('\n')}\n---\n\n# ${cleanTitle}\n\n`;
  return `# ${cleanTitle}\n\n`;
}

/** Creates a new Markdown draft in a plain workspace (or scoped folder) and syncs its initial run. */
export const createDraft = (rootInput, input, scope = null, { lazy = false, sampleBody = '' } = {}) => serialized(() => createDraftNow(rootInput, input, scope, lazy, sampleBody));

async function createDraftNow(rootInput, input, scope, lazy, sampleBody) {
  const root = await fs.realpath(rootInput);
  if (!input || typeof input !== 'object') throw fail('Invalid request body', 'invalidBody', 400);
  const rawTitle = typeof input.title === 'string' ? input.title.replace(/[\r\n]+/g, ' ').trim() : '';
  if (!rawTitle) throw fail('Title is required', 'titleEmpty', 400);
  if (rawTitle.length > MAX_TITLE_LEN) throw fail('Title is too long', 'titleTooLong', 400);
  const { folder, realDir } = await resolveSafeFolder(root, input.folder, scope);
  const existing = new Set((await fs.readdir(realDir)).map(normalizeFilenameKey));
  const contents = await buildInitialMarkdown(rawTitle, realDir, { useTemplate: input.useTemplate === true, scope }) + sampleBody;
  let chosenName = '';
  const hasExplicit = input.filename !== undefined && input.filename !== null && String(input.filename).trim() !== '';
  if (hasExplicit) {
    const checked = validateExplicitFilename(input.filename);
    if (!checked.ok) throw fail(checked.message, checked.code, 400);
    if (existing.has(normalizeFilenameKey(checked.filename))) throw fail('A file with that name already exists', 'exists', 409);
    const wrote = await atomicWriteOnce(path.join(realDir, checked.filename), contents);
    if (!wrote) throw fail('A file with that name already exists', 'exists', 409);
    chosenName = checked.filename;
  } else {
    const stem = stemOfFilename(filenameFromTitle(rawTitle));
    for (let n = 1; n <= 999; n++) {
      const candidate = n === 1 ? `${stem}.md` : `${stem}-${n}.md`;
      if (existing.has(normalizeFilenameKey(candidate))) continue;
      if (await atomicWriteOnce(path.join(realDir, candidate), contents)) { chosenName = candidate; break; }
    }
    if (!chosenName) throw fail('Could not allocate a unique file name', 'exists', 409);
  }
  const relPath = folder === '' ? chosenName : `${folder}/${chosenName}`;
  await syncAdded(root, scope, relPath, lazy, { createdBy: 'create' });
  const slug = slugFor(relPath);
  const latest = (await versions(path.join(root, RUNS_DIR, slug))).at(-1);
  if (latest === undefined) {
    throw fail('Created draft could not be indexed within the current workspace scope or limits', 'notIndexed', 422);
  }
  const key = encodeRunKey(`${slug}/v${latest}`);
  return { slug, origin: relPath, filename: chosenName, folder, title: rawTitle, key, url: `/r/${key}/` };
}

/** Duplicates an existing plain draft in the same folder without touching the original file, run, or ledger. */
export const duplicateDraft = (rootInput, slug, scope = null, { lazy = false } = {}) => serialized(() => duplicateDraftNow(rootInput, slug, scope, lazy));

async function duplicateDraftNow(rootInput, slug, scope, lazy) {
  const root = await fs.realpath(rootInput);
  const info = await resolveArticleBySlug(root, slug, scope);
  const diskBytes = await fs.readFile(info.originFile);
  let copyBytes = diskBytes;
  const finished = await readFinished(info.latestRunDir);
  const natFinal = path.join(info.latestRunDir, '05_final', 'editor', TARGET_ID, 'nat-final.md');
  if (!finished && sha256(diskBytes) === info.target.originSha256 && await exists(natFinal)) {
    const diskText = diskBytes.toString('utf8');
    const savedText = await fs.readFile(natFinal, 'utf8');
    copyBytes = Buffer.from(splitFrontmatter(diskText).front + splitFrontmatter(savedText).body, 'utf8');
  }
  const stem = stemOfFilename(path.posix.basename(info.target.origin));
  const existing = new Set((await fs.readdir(info.realDir)).map(normalizeFilenameKey));
  let copyName = '';
  for (let n = 1; n <= 999; n++) {
    const candidate = n === 1 ? `${stem}-copy.md` : `${stem}-copy-${n}.md`;
    if (existing.has(normalizeFilenameKey(candidate))) continue;
    if (await atomicWriteOnce(path.join(info.realDir, candidate), copyBytes)) { copyName = candidate; break; }
  }
  if (!copyName) throw fail('Could not allocate a copy file name', 'exists', 409);
  const newRel = info.folder === '' ? copyName : `${info.folder}/${copyName}`;
  const listing = await syncAdded(root, scope, newRel, lazy, { createdBy: 'duplicate' });
  const newSlug = slugFor(newRel);
  const scopedFolders = scope == null || scope.folders == null ? null : scope.folders;
  const inNestedScopeFolder = Array.isArray(scopedFolders) && !scopedFolders.includes(info.folder);
  if (inNestedScopeFolder && !listing.limits.files) {
    const head = copyBytes.subarray(0, 16 * 1024).toString('utf8');
    if (!scope.frontmatter || frontMatches(head, scope.frontmatter)) {
      await syncFile(root, newRel, { createdBy: 'duplicate' });
    }
  }
  const latest = (await versions(path.join(root, RUNS_DIR, newSlug))).at(-1);
  if (latest === undefined) {
    throw fail('Duplicated draft could not be indexed within the current workspace scope or limits', 'notIndexed', 422);
  }
  const key = encodeRunKey(`${newSlug}/v${latest}`);
  const createdTarget = await readRun(path.join(root, RUNS_DIR, newSlug, `v${latest}`));
  return { slug: newSlug, sourceSlug: slug, origin: newRel, filename: copyName, folder: info.folder, title: createdTarget?.title ?? titleFor(newRel, copyBytes.toString('utf8')), key, url: `/r/${key}/` };
}

// Moves a file without overwriting a destination created concurrently by another process.
// Case-only renames use fs.rename so macOS/Windows case-insensitive filesystems stay compatible.
async function moveFileSafely(src, dst) {
  if (normalizeFilenameKey(path.basename(src)) === normalizeFilenameKey(path.basename(dst))) {
    await fs.rename(src, dst);
    return;
  }
  // The destination is claimed empty, then renamed over (not hard-linked: see claimName).
  if (!(await claimName(dst))) throw fail('A file with that name already exists', 'exists', 409);
  try {
    await fs.rename(src, dst);
  } catch (error) {
    await fs.unlink(dst).catch(() => {});
    throw error;
  }
}

/** Renames a plain draft inside the same folder and migrates its .bragi/runs/<slug> history and origin references. */
export const renameDraft = (rootInput, slug, newName, scope = null, options = null) => serialized(() => renameDraftNow(rootInput, slug, newName, scope, options));

async function renameDraftNow(rootInput, slug, newName, scope, options = null) {
  const root = await fs.realpath(rootInput);
  const checked = validateExplicitFilename(newName);
  if (!checked.ok) throw fail(checked.message, checked.code, 400);
  const info = await resolveArticleBySlug(root, slug, scope);
  const perform = async () => {
    const oldName = path.basename(info.originFile);
    if (checked.filename.normalize('NFC') === oldName.normalize('NFC')) {
      throw fail('A file with that name already exists', 'exists', 409);
    }
    const entries = await fs.readdir(info.realDir);
    const normTarget = normalizeFilenameKey(checked.filename);
    if (entries.some(entry => entry !== oldName && normalizeFilenameKey(entry) === normTarget)) {
      throw fail('A file with that name already exists', 'exists', 409);
    }
    const newRel = info.folder === '' ? checked.filename : `${info.folder}/${checked.filename}`;
    const newSlug = slugFor(newRel);
    const newFile = path.join(info.realDir, checked.filename);
    const runsRoot = await fs.realpath(path.join(root, RUNS_DIR));
    const newArticleDir = path.join(runsRoot, newSlug);

    if (newArticleDir !== info.articleDir && await exists(newArticleDir)) {
      const existingLatest = (await versions(newArticleDir)).at(-1);
      const existingTarget = existingLatest !== undefined ? await readRun(path.join(newArticleDir, `v${existingLatest}`)) : null;
      if (existingTarget?.origin) {
        const liveOrigin = await originPath(root, existingTarget.origin).catch(() => null);
        if (liveOrigin && liveOrigin !== info.originFile) {
          throw fail('A draft run for that name already exists', 'exists', 409);
        }
      }
    }

    let originMoved = false;
    let orphanBackupPath = null;
    let runDirMoved = false;
    const updatedTargets = [];

    try {
      await moveFileSafely(info.originFile, newFile);
      originMoved = true;
      await syncDir(info.realDir);

      if (newArticleDir !== info.articleDir && await exists(newArticleDir)) {
        const orphanDir = path.join(root, STATE_DIR, 'backups', 'orphaned-runs');
        await fs.mkdir(orphanDir, { recursive: true });
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const candidate = path.join(orphanDir, `${newSlug}-${stamp}-${randomUUID().slice(0, 8)}`);
        await fs.rename(newArticleDir, candidate);
        orphanBackupPath = candidate;
        await syncDir(runsRoot);
      }

      if (newArticleDir !== info.articleDir) {
        await fs.rename(info.articleDir, newArticleDir);
        runDirMoved = true;
        await syncDir(runsRoot);
      }

      let latestTitle = info.target.title;
      for (const n of info.verList) {
        const runDir = path.join(newArticleDir, `v${n}`);
        const targetsFile = path.join(runDir, 'editor-targets.json');
        let origBytes;
        try {
          origBytes = await fs.readFile(targetsFile);
        } catch (error) {
          if (error.code === 'ENOENT') continue;
          throw error;
        }
        const listing = JSON.parse(origBytes.toString('utf8'));
        if (!Array.isArray(listing.targets)) continue;
        const sourceText = await fs.readFile(path.join(runDir, 'source.md'), 'utf8').catch(() => '');
        for (const item of listing.targets) {
          if (item && typeof item.origin === 'string') {
            item.origin = newRel;
            item.title = titleFor(newRel, sourceText);
            if (n === info.latest) latestTitle = item.title;
          }
        }
        await atomicWrite(targetsFile, JSON.stringify(listing, null, 2) + '\n');
        updatedTargets.push({ file: targetsFile, origBytes });
      }

      const key = encodeRunKey(`${newSlug}/v${info.latest}`);
      return { slug: newSlug, oldSlug: slug, origin: newRel, oldOrigin: info.target.origin, filename: checked.filename, folder: info.folder, title: latestTitle, key, url: `/r/${key}/` };
    } catch (error) {
      for (let i = updatedTargets.length - 1; i >= 0; i--) {
        const { file, origBytes } = updatedTargets[i];
        await atomicWrite(file, origBytes).catch(() => {});
      }
      if (runDirMoved) {
        await fs.rename(newArticleDir, info.articleDir).catch(() => {});
        await syncDir(runsRoot).catch(() => {});
      }
      if (orphanBackupPath) {
        await fs.rename(orphanBackupPath, newArticleDir).catch(() => {});
        await syncDir(runsRoot).catch(() => {});
      }
      if (originMoved) {
        await fs.rename(newFile, info.originFile).catch(() => {});
        await syncDir(info.realDir).catch(() => {});
      }
      throw error;
    }
  };
  return options?.withArticleLock ? options.withArticleLock(info.articleDir, perform) : perform();
}
