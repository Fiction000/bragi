// Reading Apple Notes through its scripting interface (osascript, JavaScript for Automation): the only way in. The
// listing asks for names and dates only; a body is read for the notes being imported. Nothing is ever written to Notes.
import { execFile as execFileCb } from 'node:child_process';
import { promisify } from 'node:util';
import { encodeUtf8, inspectEncoding } from '../encoding.ts';
import { sha256Hex, sourceIdFor } from '../model.ts';
import { DEFAULT_MAX_BATCH_SIZE, DEFAULT_MAX_FILE_BYTES, SourceError, type ListPage, type SourceAdapter } from '../source-adapter.ts';
import type { AppleNoteAttachment } from './html-to-md.ts';

export interface AppleNoteSummary { id: string; name: string; folder: string; modifiedAt: string }
export interface AppleNoteRaw extends AppleNoteSummary { htmlBody: string; attachments: AppleNoteAttachment[] }

export interface AppleNotesFetcher {
  /** Every note in `folder` (all folders when absent), or only `noteId`. Names and dates only. */
  listNotes(filter?: { folder?: string; noteId?: string }): Promise<AppleNoteSummary[]>;
  readNote(id: string): Promise<AppleNoteRaw>;
}

export type ExecFile = (file: string, args: readonly string[], options: { timeout: number; maxBuffer: number; shell: false; encoding: 'utf8' }) => Promise<{ stdout: string; stderr: string }>;
export interface JxaFetcherOptions { execFile?: ExecFile; platform?: NodeJS.Platform; timeoutMs?: number }

export const DEFAULT_JXA_TIMEOUT_MS = 60_000;

// Each script takes one JSON argument, so nothing from the caller is ever spliced into code.
const LIST_SCRIPT = `function run(argv) {
  const p = JSON.parse(argv[0]);
  const Notes = Application('Notes');
  const out = [];
  if (p.noteId) {
    const n = Notes.notes.byId(p.noteId);
    out.push({ id: n.id(), name: n.name(), folder: n.container().name(), modifiedAt: n.modificationDate().toISOString() });
    return JSON.stringify(out);
  }
  const folders = p.folder ? Notes.folders.whose({ name: p.folder })() : Notes.folders();
  for (const f of folders) {
    const notes = f.notes, ids = notes.id(), names = notes.name(), dates = notes.modificationDate(), folder = f.name();
    for (let i = 0; i < ids.length; i++) out.push({ id: ids[i], name: names[i], folder: folder, modifiedAt: dates[i].toISOString() });
  }
  return JSON.stringify(out);
}`;
const READ_SCRIPT = `function run(argv) {
  const p = JSON.parse(argv[0]);
  const n = Application('Notes').notes.byId(p.id);
  const attachments = n.attachments().map(a => ({ name: a.name() }));
  return JSON.stringify({ id: n.id(), name: n.name(), folder: n.container().name(), modifiedAt: n.modificationDate().toISOString(), htmlBody: n.body(), attachments: attachments });
}`;

const CONTENT_TYPES: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', heic: 'image/heic', tif: 'image/tiff', tiff: 'image/tiff',
  pdf: 'application/pdf', mov: 'video/quicktime', mp4: 'video/mp4', m4a: 'audio/mp4',
};
/** Notes gives attachment names only; the type is read from the extension. */
export const contentTypeOf = (name: string): string | undefined => CONTENT_TYPES[/\.([a-z0-9]+)$/i.exec(name)?.[1].toLowerCase() ?? ''];

const ioError = (message: string, detail: Record<string, unknown> = {}) => new SourceError('IO_ERROR', message, detail);
const isString = (v: unknown): v is string => typeof v === 'string';

function summaryOf(v: unknown): AppleNoteSummary {
  const o = v as Record<string, unknown> | null;
  if (!o || !isString(o.id) || o.id === '' || !isString(o.name) || !isString(o.folder) || !isString(o.modifiedAt) || Number.isNaN(Date.parse(o.modifiedAt))) {
    throw ioError('Apple Notes returned a note in an unexpected shape');
  }
  return { id: o.id, name: o.name, folder: o.folder, modifiedAt: new Date(o.modifiedAt).toISOString() };
}
function rawOf(v: unknown): AppleNoteRaw {
  const o = v as Record<string, unknown>;
  if (!isString(o?.htmlBody) || !Array.isArray(o.attachments)) throw ioError('Apple Notes returned a note in an unexpected shape');
  const attachments = o.attachments.map(a => {
    const name = (a as Record<string, unknown> | null)?.name;
    return isString(name) ? { name, contentType: contentTypeOf(name) } : { name: 'attachment' };
  });
  return { ...summaryOf(o), htmlBody: o.htmlBody, attachments };
}

/** osascript's refusals as SourceErrors: automation not allowed is AUTH_REQUIRED with what the person can do about it. */
function osascriptError(error: unknown): SourceError {
  const e = error as { stderr?: string; killed?: boolean; signal?: string; code?: unknown; message?: string };
  const text = `${e.stderr ?? ''} ${e.message ?? ''}`;
  if (/-1743|not authori[sz]ed|Not allowed to send Apple events/i.test(text)) {
    return new SourceError('AUTH_REQUIRED', 'Bragi is not allowed to read Apple Notes. Allow it in System Settings > Privacy & Security > Automation (システム設定 > プライバシーとセキュリティ > オートメーション) and try again.');
  }
  if (e.killed || e.signal === 'SIGTERM') return ioError('Apple Notes did not answer in time', { reason: 'timeout' });
  if (/-1728|Can.t get/i.test(text)) return new SourceError('NOT_FOUND', 'No such note or folder in Apple Notes');
  return ioError('osascript failed while reading Apple Notes', { exit: typeof e.code === 'number' ? e.code : null });
}

export function createJxaNotesFetcher(options: JxaFetcherOptions = {}): AppleNotesFetcher {
  const platform = options.platform ?? process.platform;
  const exec: ExecFile = options.execFile ?? (promisify(execFileCb) as unknown as ExecFile);
  const timeout = options.timeoutMs ?? DEFAULT_JXA_TIMEOUT_MS;
  const run = async (script: string, param: unknown): Promise<unknown> => {
    if (platform !== 'darwin') throw new SourceError('READ_ONLY_SOURCE', 'Apple Notes import is only available on macOS');
    let stdout: string;
    try { ({ stdout } = await exec('osascript', ['-l', 'JavaScript', '-e', script, JSON.stringify(param)], { timeout, maxBuffer: 64 * 1024 * 1024, shell: false, encoding: 'utf8' })); }
    catch (error) { throw osascriptError(error); }
    try { return JSON.parse(stdout); } catch { throw ioError('Apple Notes returned something that is not JSON'); }
  };
  return {
    async listNotes(filter = {}) {
      const out = await run(LIST_SCRIPT, { folder: filter.folder ?? null, noteId: filter.noteId ?? null });
      if (!Array.isArray(out)) throw ioError('Apple Notes returned a list in an unexpected shape');
      return out.map(summaryOf);
    },
    async readNote(id) { return rawOf(await run(READ_SCRIPT, { id })); },
  };
}

/**
 * Apple Notes as a SourceAdapter for importing only: list and read go through the fetcher (a note's id is its path, its
 * HTML its bytes), write_atomic always refuses, and there is nothing to watch.
 */
export function createAppleNotesAdapter(fetcher: AppleNotesFetcher, { sourceUri = 'applenotes://local' }: { sourceUri?: string } = {}): SourceAdapter {
  return {
    source_id: sourceIdFor(sourceUri),
    kind: 'apple_notes',
    capabilities: {
      bidirectional: false, import_only: true, supports_watch: false, supports_history: false, supports_pr: false, dialect: 'plain',
      max_batch_size: DEFAULT_MAX_BATCH_SIZE, max_file_bytes: DEFAULT_MAX_FILE_BYTES, case_insensitive_paths: false,
    },
    async list(cursor, filter) {
      const notes = (await fetcher.listNotes()).filter(n => !filter?.folders || filter.folders.includes(n.folder));
      const start = cursor ? Number(cursor) : 0;
      if (!Number.isInteger(start) || start < 0) throw new SourceError('PATH_TRAVERSAL', 'Not a cursor of this source');
      const end = start + DEFAULT_MAX_BATCH_SIZE;
      const page: ListPage = { items: notes.slice(start, end).map(n => ({ relative_path: n.id })), cursor: end < notes.length ? String(end) : null, limits: { deeper: false } };
      return page;
    },
    async read(id) {
      const note = await fetcher.readNote(id);
      const bytes = encodeUtf8(note.htmlBody, false);
      const mtime = BigInt(Date.parse(note.modifiedAt)) * 1_000_000n;
      return { bytes, content_hash: sha256Hex(bytes), stat: { size: bytes.byteLength, mtime_ns: mtime, dev: 0n, ino: 0n }, encoding: inspectEncoding(bytes) };
    },
    async write_atomic(relative_path) {
      throw new SourceError('READ_ONLY_SOURCE', 'Apple Notes is import-only: Bragi never writes to it', { relative_path });
    },
    async watch_or_sync() { return async () => {}; },
  };
}
