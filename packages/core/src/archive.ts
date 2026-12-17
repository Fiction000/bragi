// Putting an article away (片付け) and bringing it back. The scanner keeps reading an archived article; the list folds it.
// A folder article records it as `archived: true` in its status.override.json; a hand-registered one in its drafts.index.yaml entry.
// Nothing is moved or deleted, so undoing it is the same call with `false`.
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { isMap, isSeq, parseDocument } from 'yaml';
import { INDEX_FILE_NAME } from './scan.ts';
import { overrideSchema } from './schema.ts';

const OVERRIDE = 'status.override.json';
const SLUG = /^[A-Za-z0-9][\w.-]{0,80}$/;
const fail = (status: number, message: string) => Object.assign(new Error(message), { status });

async function readOptional(file: string): Promise<string | null> {
  try { return await fs.readFile(file, 'utf8'); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null; throw e; }
}

async function replaceFile(file: string, text: string) {
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(tmp, text, { flag: 'wx' });
    await fs.rename(tmp, file);
  } catch (e) {
    await fs.rm(tmp, { force: true });
    throw e;
  }
}

// One read-modify-write at a time per file, so two tabs (or a bulk put-away) never lose each other's flag.
const queues = new Map<string, Promise<unknown>>();
function serial<T>(file: string, task: () => Promise<T>): Promise<T> {
  const run = (queues.get(file) ?? Promise.resolve()).then(task, task);
  const tail = run.catch(() => {});
  queues.set(file, tail);
  void tail.then(() => { if (queues.get(file) === tail) queues.delete(file); });
  return run;
}

export type ArchivedValue = boolean | null;

async function archiveFolder(dir: string, archived: ArchivedValue): Promise<{ previous: ArchivedValue }> {
  const file = path.join(dir, OVERRIDE);
  const text = await readOptional(file);
  let current: Record<string, unknown> = {};
  if (text !== null) {
    try { current = overrideSchema.parse(JSON.parse(text)); } catch { throw fail(409, `${OVERRIDE} を読めないので触らない`); }
  }
  const previous: ArchivedValue = typeof current.archived === 'boolean' ? current.archived : null;
  const { archived: _was, ...rest } = current;
  const next = archived === null ? rest : { ...rest, archived };
  if (Object.keys(next).length === 0) {
    if (text !== null) await fs.rm(file);
    return { previous };
  }
  await replaceFile(file, JSON.stringify(next, null, 2) + '\n');
  return { previous };
}

async function archiveIndexEntry(indexFile: string, slug: string, archived: ArchivedValue): Promise<{ found: boolean; previous: ArchivedValue }> {
  const text = await readOptional(indexFile);
  if (text === null) return { found: false, previous: null };
  const doc = parseDocument(text);
  if (doc.errors.length) throw fail(409, `${path.basename(indexFile)} を読めないので触らない`);
  const list = doc.get('drafts');
  if (!isSeq(list)) return { found: false, previous: null };
  const entry = list.items.find((item) => isMap(item) && item.get('slug') === slug);
  if (!isMap(entry)) return { found: false, previous: null };
  const rawPrev = entry.get('archived');
  const previous: ArchivedValue = typeof rawPrev === 'boolean' ? rawPrev : null;
  if (archived === previous) return { found: true, previous };
  if (archived === null) entry.delete('archived');
  else entry.set('archived', archived);
  await replaceFile(indexFile, doc.toString());
  return { found: true, previous };
}

export async function setArchived(root: string, slug: string, archived: ArchivedValue, options: { indexFile?: string | null } = {}): Promise<{ previous: ArchivedValue }> {
  if (!SLUG.test(slug)) throw fail(400, 'bad slug');
  const dir = path.join(root, slug);
  const isFolder = await fs.stat(dir).then((s) => s.isDirectory(), () => false);
  if (isFolder) return serial(path.join(dir, OVERRIDE), () => archiveFolder(dir, archived));
  const indexFile = options.indexFile === undefined ? path.join(root, INDEX_FILE_NAME) : options.indexFile;
  if (indexFile) {
    const res = await serial(indexFile, () => archiveIndexEntry(indexFile, slug, archived));
    if (res.found) return { previous: res.previous };
  }
  throw fail(404, 'article not found');
}
