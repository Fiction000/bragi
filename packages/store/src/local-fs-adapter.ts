// The Local FS source adapter: one implementation for Obsidian vaults, Thymer Mirror folders and plain folders, with the
// differences kept in the dialect profile. The source tree is only ever written by write_atomic().
import { randomBytes } from 'node:crypto';
import {
  chmodSync, closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, renameSync, rmSync, watch,
  writeSync, type FSWatcher,
} from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { FileDelta, FileStat } from './contracts.ts';
import { THYMER_FOLDERS, validateFilenameForDialect, validateWriteForDialect } from './dialect.ts';
import { inspectEncoding, splitFrontmatterBytes, verifyEncodingPreserved } from './encoding.ts';
import { sha256Hex, sourceIdFor, ulid, type DialectProfile } from './model.ts';
import { assertInsideScope, assertNoSymlinkSegments, checkRelativePath } from './path-safety.ts';
import {
  DEFAULT_MAX_BATCH_SIZE, DEFAULT_MAX_FILE_BYTES, SourceError, type ListFilter, type ListOptions, type ListPage, type ReadResult, type SourceAdapter,
  type WriteResult,
} from './source-adapter.ts';

export interface LocalFsAdapterOptions {
  rootPath: string;
  dialectProfile: DialectProfile;
  scope?: { folders?: string[] };
  /** Where write_atomic({ backup: true }) keeps the replaced bytes. Should be outside the source. */
  backupDir?: string;
  /** Obsidian's attachment folder (`.obsidian/app.json` attachmentFolderPath), relative to the root; never listed. */
  attachmentFolderPath?: string;
  maxBatchSize?: number;
  maxFileBytes?: number;
  /** Default: true on macOS and Windows. */
  caseInsensitivePaths?: boolean;
  watchDebounceMs?: number;
  /** More changes than this in one batch are sent as one `overflow` delta. */
  overflowThreshold?: number;
  /** Poll mtime+size even where fs.watch is recursive. */
  forcePolling?: boolean;
  pollIntervalMs?: number;
  /** Test hook: runs after the temp file is written, before the source is checked again and replaced. */
  onBeforeRename?: () => void;
}

export const DEFAULT_WATCH_DEBOUNCE_MS = 150;
export const DEFAULT_OVERFLOW_THRESHOLD = 2000;
export const DEFAULT_POLL_INTERVAL_MS = 2000;

type Change = FileDelta['change'];

const errno = (e: unknown) => (e as NodeJS.ErrnoException).code;
const ioError = (rel: string, e: unknown) => new SourceError('IO_ERROR', `Cannot access ${rel}`, { relative_path: rel, errno: errno(e) });
const notFound = (rel: string, what = 'does not exist') => new SourceError('NOT_FOUND', `${rel} ${what}`, { relative_path: rel });
const tooLarge = (rel: string, size: number, max: number) => new SourceError('TOO_LARGE', `${rel} is larger than ${max} bytes`, { relative_path: rel, size });
const statOf = (s: { size: bigint; mtimeNs: bigint; dev: bigint; ino: bigint }): FileStat => ({ size: Number(s.size), mtime_ns: s.mtimeNs, dev: s.dev, ino: s.ino });
const segmentsOf = (rel: string) => rel.split('/');

/** Depth-first order with names sorted: the order list() pages in. */
function compareWalkOrder(a: string, b: string): number {
  const x = segmentsOf(a), y = segmentsOf(b);
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return x.length - y.length;
}

const encodeCursor = (after: string) => Buffer.from(JSON.stringify({ after }), 'utf8').toString('base64url');
function decodeCursor(cursor: string): string {
  try {
    const { after } = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { after: unknown };
    if (typeof after === 'string') return after;
  } catch { /* fall through */ }
  throw new SourceError('PATH_TRAVERSAL', 'Unknown list cursor', { cursor });
}

/** The same rule as the editor's frontMatches(): `key: value`, `key: [a, b]` or a `- item` list. */
function frontmatterMatches(bytes: Uint8Array, { key, value }: { key: string; value: string }): boolean {
  const { frontmatter } = splitFrontmatterBytes(bytes);
  if (!frontmatter) return false;
  const unquote = (s: string) => s.trim().replace(/^(["'])(.*)\1$/, '$2');
  const lines = new TextDecoder().decode(frontmatter).split(/\r?\n/);
  for (let i = 1; i < lines.length; i++) {
    const m = /^([A-Za-z0-9_-]+)[ \t]*:[ \t]*(.*)$/.exec(lines[i]);
    if (!m || m[1] !== key) continue;
    const rest = m[2].trim();
    if (rest.startsWith('[') && rest.endsWith(']')) return rest.slice(1, -1).split(',').some(item => unquote(item) === value);
    if (rest !== '') return unquote(rest) === value;
    for (let j = i + 1; j < lines.length; j++) {
      const item = /^[ \t]*-[ \t]+(.*)$/.exec(lines[j]);
      if (!item) break;
      if (unquote(item[1]) === value) return true;
    }
    return false;
  }
  return false;
}

export function createLocalFsAdapter(options: LocalFsAdapterOptions): SourceAdapter {
  const root = realpathSync(options.rootPath);
  const profile = options.dialectProfile;
  const maxBatch = options.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE;
  if (!Number.isInteger(maxBatch) || maxBatch < 1) throw new RangeError('maxBatchSize must be a positive integer');
  const maxBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const caseInsensitive = options.caseInsensitivePaths ?? (process.platform === 'darwin' || process.platform === 'win32');
  const scopeFolders = options.scope?.folders;
  const fold = (s: string) => (caseInsensitive ? s.normalize('NFC').toLowerCase().normalize('NFC') : s.normalize('NFC'));
  const attachments = options.attachmentFolderPath ? fold(options.attachmentFolderPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')) || null : null;
  const source_id = sourceIdFor(pathToFileURL(root).href);
  const extensions = profile === 'plain' ? ['.md', '.mdx'] : ['.md'];

  const inside = (rel: string, folders: readonly string[] | undefined) => {
    if (folders === undefined) return true;
    try { assertInsideScope(rel, folders, { caseInsensitive }); return true; } catch { return false; }
  };
  /** Whether a file path belongs in this source's listings and deltas. */
  const isListed = (rel: string, filterFolders?: string[]) => {
    const segments = segmentsOf(rel);
    if (segments.some(s => s === '' || s.startsWith('.') || s === 'node_modules')) return false;
    if (!extensions.includes(path.extname(rel).toLowerCase())) return false;
    if (profile === 'obsidian' && attachments && fold(rel).startsWith(`${attachments}/`)) return false;
    if (profile === 'thymer' && filterFolders === undefined && scopeFolders === undefined
      && !(segments.length > 1 && (THYMER_FOLDERS as readonly string[]).includes(segments[0]))) return false;
    return inside(rel, scopeFolders) && inside(rel, filterFolders);
  };

  /** Every listed file under the root in walk order. Symlinks are skipped, never followed. */
  async function walk(filterFolders?: string[]): Promise<Array<{ rel: string; full: string }>> {
    const out: Array<{ rel: string; full: string }> = [];
    const visit = async (dir: string, prefix: string) => {
      let entries;
      try { entries = await readdir(dir, { withFileTypes: true }); }
      catch (e) { if (errno(e) === 'ENOENT') return; throw ioError(prefix || '.', e); }
      // Sorted by the NFC name, the same key list() compares cursors with; readdir may return NFD (APFS keeps it).
      const named = entries.map(entry => ({ entry, name: entry.name.normalize('NFC') }))
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const { entry, name } of named) {
        if (name.startsWith('.') || name === 'node_modules' || entry.isSymbolicLink()) continue;
        const rel = prefix ? `${prefix}/${name}` : name;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) await visit(full, rel);
        else if (entry.isFile() && isListed(rel, filterFolders)) out.push({ rel, full });
      }
    };
    await visit(root, '');
    return out;
  }

  /** The file's current bytes and mode, or null when it does not exist. Never follows a symlink at the last segment. */
  function readCurrent(rel: string, target: string): { bytes: Uint8Array; mode: number; stat: FileStat } | null {
    let fd: number;
    try { fd = openSync(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)); }
    catch (e) {
      if (errno(e) === 'ENOENT' || errno(e) === 'ENOTDIR') return null;
      if (errno(e) === 'ELOOP') throw new SourceError('SYMLINK_FORBIDDEN', 'Symlinks are not allowed', { relative_path: rel });
      if (errno(e) === 'EISDIR') throw notFound(rel, 'is not a file');
      throw ioError(rel, e);
    }
    try {
      const st = fstatSync(fd, { bigint: true });
      if (!st.isFile()) throw notFound(rel, 'is not a file');
      if (st.size > BigInt(maxBytes)) throw tooLarge(rel, Number(st.size), maxBytes);
      const bytes = new Uint8Array(Number(st.size));
      let read = 0;
      for (let n = 1; read < bytes.length && n > 0; read += n) n = readSync(fd, bytes, read, bytes.length - read, read);
      return { bytes: bytes.subarray(0, read), mode: Number(st.mode), stat: statOf(st) };
    } finally { closeSync(fd); }
  }

  async function resolve(relativePath: string): Promise<{ rel: string; target: string }> {
    const rel = checkRelativePath(relativePath);
    const target = await assertNoSymlinkSegments(root, rel);
    assertInsideScope(rel, scopeFolders, { caseInsensitive });
    return { rel, target };
  }

  /** Writes `bytes` to a new dot-named file next to `target` (O_EXCL, 0600) and fsyncs it. */
  function writeTemp(target: string, bytes: Uint8Array): string {
    const temp = path.join(path.dirname(target), `.${path.basename(target)}.${randomBytes(6).toString('hex')}.tmp`);
    const fd = openSync(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
    try {
      for (let off = 0; off < bytes.length;) off += writeSync(fd, bytes, off, bytes.length - off);
      fsyncSync(fd);
    } catch (e) { closeSync(fd); rmSync(temp, { force: true }); throw e; }
    closeSync(fd);
    return temp;
  }

  function fsyncDir(dir: string) {
    if (process.platform === 'win32') return;
    const fd = openSync(dir, 'r');
    try { fsyncSync(fd); } finally { closeSync(fd); }
  }

  /** Keeps the replaced bytes under backupDir/<ulid>/<relative path>, written the same atomic way. Returns the file and its <ulid> folder. */
  function backup(backupDir: string, rel: string, bytes: Uint8Array): { ref: string; generation: string } {
    const generation = path.join(path.resolve(backupDir), ulid());
    const target = path.join(generation, ...segmentsOf(rel));
    // Any failure, from making the folders to the rename, leaves no empty generation folder behind.
    try {
      mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      renameSync(writeTemp(target, bytes), target);
    } catch (e) { rmSync(generation, { recursive: true, force: true }); throw e; }
    return { ref: target, generation };
  }

  return {
    source_id,
    kind: 'local_fs',
    capabilities: {
      bidirectional: true, import_only: false, supports_watch: true, supports_history: false, supports_pr: false,
      dialect: profile, max_batch_size: maxBatch, max_file_bytes: maxBytes, case_insensitive_paths: caseInsensitive,
    },

    async list(cursor?: string | null, filter?: ListFilter, opts?: ListOptions): Promise<ListPage> {
      const after = cursor ? decodeCursor(cursor) : null;
      const items: ListPage['items'] = [];
      let more = false;
      for (const { rel, full } of await walk(filter?.folders)) {
        if (after !== null && compareWalkOrder(rel, after) <= 0) continue;
        if (filter?.frontmatter) {
          // A file that cannot be read (too large, gone, unreadable) does not match.
          let current;
          try { current = readCurrent(rel, full); } catch (e) { if (e instanceof SourceError) continue; throw e; }
          if (!current || !frontmatterMatches(current.bytes, filter.frontmatter)) continue;
        }
        if (items.length === maxBatch) { more = true; break; }
        if (!opts?.stat) { items.push({ relative_path: rel }); continue; }
        const st = await lstat(full, { bigint: true }).catch((e: unknown) => { if (errno(e) === 'ENOENT') return null; throw ioError(rel, e); });
        if (st) items.push({ relative_path: rel, stat: statOf(st) });
      }
      return { items, cursor: more ? encodeCursor(items[items.length - 1].relative_path) : null, limits: { deeper: false } };
    },

    async read(relativePath: string): Promise<ReadResult> {
      const { rel, target } = await resolve(relativePath);
      const st = lstatSync(target, { throwIfNoEntry: false, bigint: true });
      if (!st) throw notFound(rel);
      if (!st.isFile()) throw notFound(rel, 'is not a file');
      if (st.size > BigInt(maxBytes)) throw tooLarge(rel, Number(st.size), maxBytes);
      const current = readCurrent(rel, target);
      if (!current) throw notFound(rel);
      return { bytes: current.bytes, content_hash: sha256Hex(current.bytes), stat: current.stat, encoding: inspectEncoding(current.bytes) };
    },

    async write_atomic(relativePath, content, expectedHash, opts): Promise<WriteResult> {
      const { rel, target } = await resolve(relativePath);
      if (path.extname(rel).toLowerCase() !== '.md') throw new SourceError('DIALECT_VIOLATION', 'Only .md files are written', { relative_path: rel });
      if (content.byteLength > maxBytes) throw tooLarge(rel, content.byteLength, maxBytes);
      const current = readCurrent(rel, target);
      if (expectedHash === null && current) throw new SourceError('EXISTS', `${rel} already exists`, { relative_path: rel, current_hash: sha256Hex(current.bytes) });
      if (expectedHash !== null && !current) throw notFound(rel);
      if (current) {
        const currentHash = sha256Hex(current.bytes);
        if (currentHash !== expectedHash) throw new SourceError('STALE_BASE_HASH', `${rel} changed since it was read`, { relative_path: rel, current_hash: currentHash });
        verifyEncodingPreserved(inspectEncoding(current.bytes), content);
      } else {
        // Names are checked when a file is created; an existing note keeps whatever name it already has.
        validateFilenameForDialect(path.basename(rel, path.extname(rel)), profile);
        inspectEncoding(content);
      }
      validateWriteForDialect({ beforeBytes: current?.bytes ?? null, afterBytes: content, profile, relativePath: rel });
      if (!lstatSync(path.dirname(target), { throwIfNoEntry: false })?.isDirectory()) throw notFound(rel, 'has no folder');

      let temp: string | null = writeTemp(target, content);
      let saved: { ref: string; generation: string } | null = null;
      try {
        // Taken from the bytes the check below must still find, so nothing slow runs between that check and the rename.
        if (opts?.backup && options.backupDir && current) saved = backup(options.backupDir, rel, current.bytes);
        options.onBeforeRename?.();
        await assertNoSymlinkSegments(root, rel);
        // Nothing awaits from here to the rename, so no other write in this process can come in between.
        const now = readCurrent(rel, target);
        if (expectedHash !== null && (!now || sha256Hex(now.bytes) !== expectedHash)) {
          throw new SourceError('STALE_BASE_HASH', `${rel} changed while it was being written`, { relative_path: rel, current_hash: now ? sha256Hex(now.bytes) : null });
        }
        if (expectedHash === null && now) throw new SourceError('EXISTS', `${rel} appeared while it was being written`, { relative_path: rel, current_hash: sha256Hex(now.bytes) });
        renameSync(temp, target);
        temp = null;
        if (process.platform !== 'win32') chmodSync(target, now ? now.mode & 0o7777 : 0o644);
        fsyncDir(path.dirname(target));
        return { content_hash: sha256Hex(content), byte_size: content.byteLength, mtime_ns: lstatSync(target, { bigint: true }).mtimeNs, backup_ref: saved?.ref ?? null };
      } finally {
        if (temp) {
          rmSync(temp, { force: true });
          // The write did not happen, so the copy of the untouched file backs up nothing.
          if (saved) rmSync(saved.generation, { recursive: true, force: true });
        }
      }
    },

    async watch_or_sync(onDelta: (deltas: FileDelta[]) => void): Promise<() => Promise<void>> {
      const debounceMs = options.watchDebounceMs ?? DEFAULT_WATCH_DEBOUNCE_MS;
      const threshold = options.overflowThreshold ?? DEFAULT_OVERFLOW_THRESHOLD;
      // Path → its latest change; null means "look at the disk when the batch is sent".
      const pending = new Map<string, Change | null>();
      let overflow = false;
      let timer: NodeJS.Timeout | null = null;
      let closed = false;

      const flush = () => {
        timer = null;
        if (closed) return;
        const entries = [...pending];
        pending.clear();
        if (overflow || entries.length > threshold) {
          overflow = false;
          onDelta([{ source_id, relative_path: '', change: 'overflow' }]);
          return;
        }
        const deltas: FileDelta[] = [];
        for (const [rel, change] of entries) {
          if (change) { deltas.push({ source_id, relative_path: rel, change }); continue; }
          const st = lstatSync(path.join(root, ...segmentsOf(rel)), { throwIfNoEntry: false, bigint: true });
          if (!st) deltas.push({ source_id, relative_path: rel, change: 'removed' });
          else if (st.isFile()) deltas.push({ source_id, relative_path: rel, change: 'modified', stat: statOf(st) });
        }
        if (deltas.length) onDelta(deltas);
      };
      const schedule = () => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(flush, debounceMs);
      };
      const note = (rel: string, change: Change | null) => {
        if (closed || !isListed(rel)) return;
        pending.set(rel, change);
        schedule();
      };
      const lost = () => {
        if (closed) return;
        overflow = true;
        schedule();
      };

      let watcher: FSWatcher | null = null;
      let poller: NodeJS.Timeout | null = null;
      if (!options.forcePolling) {
        try {
          watcher = watch(root, { recursive: true }, (_event, filename) => {
            if (filename === null) return lost();
            note(filename.toString().split(path.sep).join('/').normalize('NFC'), null);
          });
          watcher.on('error', lost);
        } catch { watcher = null; }
      }
      if (!watcher) {
        const snapshot = async () => {
          const seen = new Map<string, string>();
          for (const { rel, full } of await walk()) {
            const st = await lstat(full, { bigint: true }).catch(() => null);
            if (st?.isFile()) seen.set(rel, `${st.size}:${st.mtimeNs}`);
          }
          return seen;
        };
        let known = await snapshot();
        let polling = false;
        poller = setInterval(() => {
          if (polling) return;
          polling = true;
          snapshot().then(now => {
            for (const [rel, key] of now) if (known.get(rel) !== key) note(rel, known.has(rel) ? 'modified' : 'added');
            for (const rel of known.keys()) if (!now.has(rel)) note(rel, 'removed');
            known = now;
          }, lost).finally(() => { polling = false; });
        }, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
      }
      return async () => {
        closed = true;
        watcher?.close();
        if (poller) clearInterval(poller);
        if (timer) clearTimeout(timer);
        pending.clear();
      };
    },
  };
}
