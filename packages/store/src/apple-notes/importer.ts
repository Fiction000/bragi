// Importing Apple Notes into a Local FS source. A note is new: its Markdown is created (never over an existing file) and
// recorded. A note imported before and changed since: the change is queued as a text patch for the author, never written.
// The same note unchanged: nothing happens. Dry runs read Notes and the store and write nothing anywhere.
import { randomBytes } from 'node:crypto';
import { link, lstat, mkdir, open, readdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { parseDocumentAst } from '../ast.ts';
import { validateFilenameForDialect } from '../dialect.ts';
import { findDocument, type DocBytesReader } from '../doc-service.ts';
import { encodeUtf8, inspectEncoding } from '../encoding.ts';
import { BragiToolError } from '../errors.ts';
import { transaction } from '../migrate.ts';
import { generateDocId, generateUlid, normalizeSearchText, pathKeyFor, sha256Hex, type DialectProfile } from '../model.ts';
import type { Store } from '../open.ts';
import { assertNoSymlinkSegments, checkRelativePath } from '../path-safety.ts';
import { checkPatch, commitPatch, loadForPatch, type ProposePatchInput, type ProposePatchResult } from '../proposal-service.ts';
import { SourceError, type SourceAdapter } from '../source-adapter.ts';
import { htmlToMarkdown, type HtmlToMarkdownResult } from './html-to-md.ts';
import type { AppleNoteRaw, AppleNotesFetcher } from './jxa.ts';

export const APPLE_NOTES_AGENT = 'apple-notes-import';
const ORIGIN = 'apple_notes';
const PREVIEW_CHARS = 4000;

/**
 * sha256(origin_id \0 normalized_hash \0 modified_at), with \0 source_id appended when one is given: the same note in the
 * same state imported into the same source always has the same one, and importing it into another source is not a repeat.
 */
export const computeImportFingerprint = (originId: string, normalizedHash: string, modifiedAt: string, sourceId?: string): string =>
  sha256Hex(`${originId}\0${normalizedHash}\0${modifiedAt}${sourceId === undefined ? '' : `\0${sourceId}`}`);

const FORBIDDEN: Record<DialectProfile, RegExp> = {
  plain: /[/\\:]/g,
  obsidian: /[/\\:#^[\]|]/g,
  thymer: /[/\\:：／｜]/g,
};
const MAX_NAME_BYTES = 200;

/**
 * A `.md` file name for a note title that the profile accepts: forbidden characters become `-`, control characters and
 * runs of spaces one space, no leading dots. `taken` holds names already used in the folder (compared case-insensitively);
 * a taken name gets `-2`, `-3`, ...
 */
export function sanitizeImportFilename(title: string, dialectProfile: DialectProfile, taken: Iterable<string> = []): string {
  let stem = title.normalize('NFC').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200d\ufeff]/g, ' ').replace(FORBIDDEN[dialectProfile], '-')
    .replace(/\s+/g, ' ').trim().replace(/^[.\s]+|[.\s]+$/g, '');
  while (Buffer.byteLength(stem) > MAX_NAME_BYTES) stem = [...stem].slice(0, -1).join('').trimEnd();
  if (!stem) stem = 'Untitled';
  validateFilenameForDialect(stem, dialectProfile);
  const used = new Set([...taken].map(n => n.normalize('NFC').toLowerCase()));
  for (let n = 1; ; n++) {
    const name = `${n === 1 ? stem : `${stem}-${n}`}.md`;
    if (!used.has(name.toLowerCase())) return name;
  }
}

export interface ImportAppleNotesOptions {
  folder?: string;
  noteId?: string;
  /** Folder inside the target source, relative to its root; '' is the root. */
  intoFolder: string;
  dialectProfile: DialectProfile;
  /** The target source's row in `sources`; its root must be the adapter's root. */
  sourceId: string;
  dryRun?: boolean;
  /** Import again when the file of an earlier import is gone. Without it such a note is reported as `target_deleted`. */
  recreateIfDeleted?: boolean;
  now?: () => Date;
  /** How proposals read the document (default: the target adapter). */
  reader?: DocBytesReader;
}

export type ImportItemStatus = 'imported' | 'update_proposed' | 'skipped_duplicate' | 'target_deleted' | 'failed';
export interface ImportItem {
  origin_id: string;
  name: string;
  status: ImportItemStatus;
  import_fingerprint?: string;
  doc_id?: string;
  relative_path?: string;
  import_id?: string;
  proposal_id?: string | null;
  /** The file was changed after its import (an update proposal will likely go stale). */
  author_edited?: boolean;
  /** The change could not be queued as one text patch; import it by hand as a new note. */
  needs_manual_import?: boolean;
  images?: number;
  warnings?: string[];
  dropped_formatting_count?: number;
  /** Dry run: the Markdown that would be written, or the text a proposal would replace and its replacement. */
  preview?: string | { expected_before: string; replacement: string };
  error?: { code: string; message: string };
}
export interface ImportSummary {
  dry_run: boolean;
  imported: number;
  update_proposed: number;
  skipped_duplicate: number;
  target_deleted: number;
  failed: number;
  items: ImportItem[];
}

interface ImportRecord { import_id: string; doc_id: string; imported_hash: string }

const clip = (text: string) => (text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS)}…` : text);
const errorOf = (e: unknown) => ({ code: e instanceof BragiToolError || e instanceof SourceError ? e.code : 'INTERNAL', message: e instanceof Error ? e.message : String(e) });

/** A file created whole or not at all: written and synced under a temporary name, then linked into place (EEXIST if taken). */
async function createFileOnce(root: string, rel: string, bytes: Uint8Array): Promise<void> {
  const target = await assertNoSymlinkSegments(root, rel);
  const temp = `${target}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    const handle = await open(temp, 'wx', 0o644);
    try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
    await assertNoSymlinkSegments(root, rel);
    await link(temp, target);
  } finally { await rm(temp, { force: true }); }
}

/** Creates the folders of `rel` one by one under `root`, refusing a symlink anywhere on the way. */
async function makeFolders(root: string, rel: string): Promise<void> {
  let current = '';
  for (const segment of rel.split('/').filter(Boolean)) {
    current = current ? `${current}/${segment}` : segment;
    const full = await assertNoSymlinkSegments(root, current);
    try { await mkdir(full); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
    if (!(await lstat(full)).isDirectory()) throw new SourceError('PATH_TRAVERSAL', `${current} is not a folder`, { relative_path: current });
  }
}

/**
 * The smallest run of whole body lines that differ between `current` and `next`, widened by a line at a time until it
 * occurs once in `current` (a patch needs a unique quote). Null when the bodies are the same.
 */
export function bodyPatchOf(current: string, currentBody: number, next: string, nextBody: number): { expected_before: string; replacement: string } | null {
  const lines = (s: string) => s.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const a = lines(current.slice(currentBody)), b = lines(next.slice(nextBody));
  let lo = 0;
  while (lo < a.length && lo < b.length && a[lo] === b[lo]) lo++;
  if (lo === a.length && lo === b.length) return null;
  let s = 0;
  while (s < a.length - lo && s < b.length - lo && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
  let hiA = a.length - s, hiB = b.length - s;
  const occurrences = (quote: string) => { let n = 0; for (let i = current.indexOf(quote); i >= 0 && n < 2; i = current.indexOf(quote, i + 1)) n++; return n; };
  const quote = () => a.slice(lo, hiA).join('');
  while (lo === hiA || occurrences(quote()) !== 1) {
    if (lo > 0) lo--;
    else if (hiA < a.length) { hiA++; hiB++; }
    else break;
  }
  return { expected_before: quote(), replacement: b.slice(lo, hiB).join('') };
}


export async function importAppleNotes(store: Store, targetAdapter: SourceAdapter, fetcher: AppleNotesFetcher, options: ImportAppleNotesOptions): Promise<ImportSummary> {
  const { dialectProfile: profile, sourceId } = options;
  const now = () => (options.now?.() ?? new Date());
  const dryRun = options.dryRun ?? false;
  const into = options.intoFolder === '' || options.intoFolder === '.' ? '' : checkRelativePath(options.intoFolder.replace(/\/+$/, ''));
  const source = store.db.prepare('SELECT root_realpath FROM sources WHERE source_id = ?').get(sourceId) as { root_realpath: string | null } | undefined;
  if (!source?.root_realpath) throw new SourceError('NOT_FOUND', `No local source ${sourceId}`);
  const root = source.root_realpath;
  const reader: DocBytesReader = options.reader ?? { original: async doc => (await targetAdapter.read(doc.relative_path)).bytes };
  const relIn = (name: string) => (into ? `${into}/${name}` : name);

  const taken = new Set<string>();
  try { for (const e of await readdir(into ? await assertNoSymlinkSegments(root, into) : root)) taken.add(e.normalize('NFC').toLowerCase()); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }

  // Only this source's imports: a record's document belongs to the source whose `path:` alias the import wrote (state.sqlite,
  // so it survives an index rebuild). A note imported into another source is new here.
  const aliasPrefix = `path:${sourceId}:`;
  const IN_SOURCE = `EXISTS (SELECT 1 FROM state.doc_aliases a WHERE a.doc_id = r.doc_id AND substr(a.alias, 1, ${aliasPrefix.length}) = ?)`;
  const records = {
    duplicate: (originId: string, fingerprint: string) => store.db.prepare(`SELECT 1 FROM state.import_records r WHERE origin = ? AND origin_id = ? AND import_fingerprint = ? AND ${IN_SOURCE}`)
      .get(ORIGIN, originId, fingerprint, aliasPrefix) !== undefined,
    latest: (originId: string) => store.db.prepare(`SELECT import_id, doc_id, imported_hash FROM state.import_records r WHERE origin = ? AND origin_id = ? AND ${IN_SOURCE}
      ORDER BY created_at DESC, import_id DESC LIMIT 1`).get(ORIGIN, originId, aliasPrefix) as ImportRecord | undefined,
    firstImport: (originId: string, docId: string) => store.db.prepare(`SELECT import_id FROM state.import_records r WHERE origin = ? AND origin_id = ? AND doc_id = ? AND status = 'imported'
      ORDER BY created_at DESC, import_id DESC LIMIT 1`).get(ORIGIN, originId, docId) as { import_id: string } | undefined,
    insert: (r: { import_id: string; origin_id: string; fingerprint: string; normalized_hash: string; modified_at: string; doc_id: string; imported_hash: string; status: string }) =>
      store.db.prepare(`INSERT INTO state.import_records (import_id, origin, origin_id, import_fingerprint, normalized_hash, origin_modified_at, doc_id, imported_hash, status, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(r.import_id, ORIGIN, r.origin_id, r.fingerprint, r.normalized_hash, r.modified_at, r.doc_id, r.imported_hash, r.status, now().toISOString()),
  };

  /** Whether the document of an earlier import is in this source and still has its file. Another source's document is never read. */
  const alive = async (docId: string) => {
    const row = store.db.prepare('SELECT relative_path, source_id FROM documents WHERE doc_id = ? AND deleted_at IS NULL').get(docId) as { relative_path: string; source_id: string } | undefined;
    if (!row || row.source_id !== sourceId) return false;
    try { await targetAdapter.read(row.relative_path); return true; }
    catch (e) { if (e instanceof SourceError && e.code === 'NOT_FOUND') return false; throw e; }
  };

  /** Whether the files in `dir` are exactly the note's images now: the same names and the same SHA-256 of each. */
  const sameImages = async (dir: string, conv: HtmlToMarkdownResult) => {
    const onDisk = new Map<string, string>();
    try {
      for (const e of await readdir(await assertNoSymlinkSegments(root, dir), { withFileTypes: true })) {
        if (e.isFile()) onDisk.set(e.name, sha256Hex(await readFile(await assertNoSymlinkSegments(root, `${dir}/${e.name}`))));
      }
    } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
    return onDisk.size === conv.extractedImages.length && conv.extractedImages.every(i => onDisk.get(i.filename) === i.sha256);
  };

  const describe = (raw: AppleNoteRaw, conv: HtmlToMarkdownResult, fingerprint: string): ImportItem => ({
    origin_id: raw.id, name: raw.name, status: 'imported', import_fingerprint: fingerprint, images: conv.extractedImages.length, warnings: conv.warnings,
    dropped_formatting_count: conv.droppedFormattingCount,
  });

  async function createNew(raw: AppleNoteRaw, conv: HtmlToMarkdownResult, importId: string, fingerprint: string): Promise<ImportItem> {
    const item = describe(raw, conv, fingerprint);
    const bytes = encodeUtf8(conv.markdown, false);
    if (dryRun) {
      const name = sanitizeImportFilename(raw.name, profile, taken);
      taken.add(name.toLowerCase());
      return { ...item, relative_path: relIn(name), preview: clip(conv.markdown) };
    }
    await makeFolders(root, into);
    const imageDir = relIn(`attachments/${importId}`);
    let written: Awaited<ReturnType<SourceAdapter['write_atomic']>> | null = null;
    let rel = '';
    try {
      if (conv.extractedImages.length) {
        await makeFolders(root, imageDir);
        for (const image of conv.extractedImages) await createFileOnce(root, `${imageDir}/${image.filename}`, image.bytes);
      }
      // expected_hash null: create only. A name taken since the folder was read moves on to the next suffix.
      for (let attempt = 0; !written; attempt++) {
        const name = sanitizeImportFilename(raw.name, profile, taken);
        taken.add(name.toLowerCase());
        rel = relIn(name);
        try { written = await targetAdapter.write_atomic(rel, bytes, null, { actor: 'author' }); }
        catch (e) { if (!(e instanceof SourceError && e.code === 'EXISTS') || attempt >= 20) throw e; }
      }
    } catch (e) {
      if (conv.extractedImages.length) await rm(await assertNoSymlinkSegments(root, imageDir), { recursive: true, force: true });
      throw e;
    }
    const doc_id = generateDocId();
    const stamp = now().toISOString();
    const pathKey = pathKeyFor(rel, { caseInsensitive: targetAdapter.capabilities.case_insensitive_paths });
    const enc = inspectEncoding(bytes);
    const title = conv.title;
    transaction(store.db, () => {
      // The file did not exist (write_atomic created it), so a row still at this path is a cache entry for a file that is gone.
      const stale = store.db.prepare('SELECT doc_id, folder, queue, deleted_at FROM documents WHERE source_id = ? AND path_key = ?').all(sourceId, pathKey) as { doc_id: string; folder: string; queue: string; deleted_at: string | null }[];
      for (const old of stale) {
        const map = store.db.prepare('SELECT fts_rowid FROM documents_rowmap WHERE doc_id = ?').get(old.doc_id) as { fts_rowid: number } | undefined;
        if (map) store.db.prepare('DELETE FROM documents_fts WHERE rowid = ?').run(map.fts_rowid);
        store.db.prepare('DELETE FROM documents WHERE doc_id = ?').run(old.doc_id);
        if (old.deleted_at === null) store.db.prepare('UPDATE folder_counts SET n = max(n - 1, 0) WHERE source_id = ? AND folder = ? AND queue = ?').run(sourceId, old.folder, old.queue);
      }
      store.db.prepare(`INSERT INTO documents (doc_id, source_id, relative_path, path_key, external_id, dialect_profile, title, content_hash, byte_size, mtime_ns,
          enc_bom, enc_eol, enc_trailing_nl, frontmatter_json, folder, updated_ms, indexed_at, file_name, search_text)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        doc_id, sourceId, rel, pathKey, raw.id, profile, title, written.content_hash, written.byte_size, written.mtime_ns, enc.bom ? 1 : 0, enc.eol, enc.trailingNewlines,
        JSON.stringify({ present: true, status: 'ok', protectedKeys: [], title, values: { title } }), into, Number(written.mtime_ns / 1_000_000n), stamp, path.posix.basename(rel),
        normalizeSearchText(title));
      const { fts_rowid } = store.db.prepare('INSERT INTO documents_rowmap (doc_id) VALUES (?) RETURNING fts_rowid').get(doc_id) as { fts_rowid: number };
      store.db.prepare(`INSERT INTO documents_fts (rowid, title, headings, body) VALUES (?, ?, '', ?)`).run(fts_rowid, title, conv.markdown);
      store.db.prepare(`INSERT INTO folder_counts (source_id, folder, queue, n) VALUES (?, ?, 'author', 1) ON CONFLICT DO UPDATE SET n = n + 1`).run(sourceId, into);
      store.bumpIndexVersion();
      // So the SyncEngine gives the file this doc_id again after the index is rebuilt.
      store.db.prepare(`INSERT INTO state.doc_aliases (alias, doc_id, origin, created_at) VALUES (?, ?, 'auto', ?) ON CONFLICT (alias) DO UPDATE SET doc_id = excluded.doc_id`)
        .run(`path:${sourceId}:${pathKey}`, doc_id, stamp);
      // An unchanged note recreated after its file was deleted has the same fingerprint as the record of the gone file: this import replaces it.
      store.db.prepare('DELETE FROM state.import_records WHERE origin = ? AND origin_id = ? AND import_fingerprint = ?').run(ORIGIN, raw.id, fingerprint);
      records.insert({ import_id: importId, origin_id: raw.id, fingerprint, normalized_hash: conv.normalizedHash, modified_at: raw.modifiedAt, doc_id, imported_hash: written.content_hash, status: 'imported' });
    });
    return { ...item, doc_id, relative_path: rel, import_id: importId };
  }

  async function proposeUpdate(raw: AppleNoteRaw, previous: ImportRecord, importId: string, fingerprint: string): Promise<ImportItem> {
    const doc = findDocument(store, { doc_id: previous.doc_id });
    // Rendered with the folder the first import put its images in, so unchanged images keep their links.
    const first = records.firstImport(raw.id, doc.doc_id)?.import_id ?? previous.import_id;
    const conv = htmlToMarkdown(raw, { dialectProfile: profile, attachmentDir: `attachments/${first}` });
    const loaded = await loadForPatch(store, reader, doc.doc_id);
    const item: ImportItem = { ...describe(raw, conv, fingerprint), status: 'update_proposed', doc_id: doc.doc_id, relative_path: doc.relative_path, author_edited: loaded.version.base_hash !== previous.imported_hash };
    const manual = (code: string, message: string): ImportItem => ({ ...item, proposal_id: null, needs_manual_import: true, error: { code, message } });
    // Images keep their names (img-01, ...), so a swapped picture leaves the Markdown the same: compare the bytes on disk.
    const folder = path.posix.dirname(doc.relative_path);
    if (!(await sameImages(`${folder === '.' ? '' : `${folder}/`}attachments/${first}`, conv))) {
      return manual('IMAGES_CHANGED', 'The note has added, removed or changed images; import it again as a new note to keep them');
    }
    const next = encodeUtf8(conv.markdown, false);
    const patch = bodyPatchOf(loaded.ast.text, loaded.ast.body_offset.utf16, conv.markdown, parseDocumentAst(next, doc.dialect_profile).body_offset.utf16);
    const record = (status: string) => records.insert({ import_id: importId, origin_id: raw.id, fingerprint, normalized_hash: conv.normalizedHash, modified_at: raw.modifiedAt, doc_id: doc.doc_id, imported_hash: previous.imported_hash, status });
    if (!patch) {
      if (!dryRun) transaction(store.db, () => record('skipped_duplicate'));
      return { ...item, status: 'skipped_duplicate', proposal_id: null };
    }
    if (dryRun) return { ...item, proposal_id: null, preview: { expected_before: clip(patch.expected_before), replacement: clip(patch.replacement) } };
    const input: ProposePatchInput = {
      doc_id: doc.doc_id, base_hash: loaded.version.base_hash, expected_before: patch.expected_before, replacement: patch.replacement,
      rationale: `Apple Notes のメモ「${raw.name}」が ${raw.modifiedAt} に更新されました。取込後に${item.author_edited ? '編集されているため、この提案は古くなりやすいです' : '編集はありません'}。`,
      author_agent: APPLE_NOTES_AGENT, category: 'auto', idempotency_key: `an-${fingerprint.slice(0, 24)}`,
    };
    let result!: ProposePatchResult;
    try {
      const checked = await checkPatch(store, reader, input, loaded);
      transaction(store.db, () => {
        result = 'created' in checked ? checked : commitPatch(store, checked, { now });
        record('update_proposed');
      });
    } catch (e) {
      if (e instanceof BragiToolError) return manual(e.code, e.message);
      throw e;
    }
    return { ...item, proposal_id: result.proposal_id };
  }

  async function importOne(id: string): Promise<ImportItem> {
    const raw = await fetcher.readNote(id);
    const importId = generateUlid('im_');
    const conv = htmlToMarkdown(raw, { dialectProfile: profile, attachmentDir: `attachments/${importId}` });
    const fingerprint = computeImportFingerprint(raw.id, conv.normalizedHash, raw.modifiedAt, sourceId);
    // Whether the file is still there comes first: an unchanged note whose file was deleted is target_deleted, not a duplicate.
    const previous = records.latest(raw.id);
    if (previous && await alive(previous.doc_id)) {
      if (records.duplicate(raw.id, fingerprint)) return { ...describe(raw, conv, fingerprint), status: 'skipped_duplicate' };
      return proposeUpdate(raw, previous, importId, fingerprint);
    }
    if (previous && !options.recreateIfDeleted) return { ...describe(raw, conv, fingerprint), status: 'target_deleted', doc_id: previous.doc_id };
    return createNew(raw, conv, importId, fingerprint);
  }

  const summary: ImportSummary = { dry_run: dryRun, imported: 0, update_proposed: 0, skipped_duplicate: 0, target_deleted: 0, failed: 0, items: [] };
  for (const note of await fetcher.listNotes({ folder: options.folder, noteId: options.noteId })) {
    let item: ImportItem;
    try { item = await importOne(note.id); }
    catch (e) { item = { origin_id: note.id, name: note.name, status: 'failed', error: errorOf(e) }; }
    summary[item.status]++;
    summary.items.push(item);
  }
  return summary;
}
