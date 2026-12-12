// Atomic file replacement primitive shared by local source adapters.
// Enforces path containment, no-symlink checks, O_EXCL 0600 temp files, fsync, optional atomic backup,
// pre-rename re-read CAS, mode restoration, and parent directory fsync. Extension and dialect rules belong to callers.
import { randomBytes } from 'node:crypto';
import {
  chmodSync, closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, renameSync, rmSync, writeSync,
} from 'node:fs';
import path from 'node:path';
import type { FileStat } from './contracts.ts';
import { sha256Hex, ulid, type Sha256Hex } from './model.ts';
import { assertInsideScope, assertNoSymlinkSegmentsSync, checkRelativePath } from './path-safety.ts';
import { SourceError } from './source-adapter.ts';

export interface AtomicReplaceInput {
  /** Realpath'd root directory containing the target file. */
  root: string;
  /** Root-relative POSIX path to the target file. */
  rel: string;
  content: Uint8Array;
  /** Expected SHA-256 of the existing file, or `null` to create a new file. */
  expectedHash: Sha256Hex | null;
  /** When set and replacing an existing file, saves prior bytes to `<backupDir>/<ulid>/<rel>`. */
  backupDir?: string | null;
  /** Optional byte limit enforced on both `content` and current disk bytes. */
  maxFileBytes?: number;
  /** Optional folder allowlist checked via `assertInsideScope`. */
  scopeFolders?: readonly string[] | null;
  /** Case-insensitive scope matching (for APFS/NTFS). */
  caseInsensitive?: boolean;
  /** Test hook: runs after the temp file (and optional backup) is written, before the final check and rename. */
  onBeforeRename?: () => void;
}

export interface AtomicReplaceResult {
  content_hash: Sha256Hex;
  byte_size: number;
  mtime_ns: bigint;
  backup_ref: string | null;
}

const errno = (e: unknown) => (e as NodeJS.ErrnoException).code;
const ioError = (rel: string, e: unknown) => new SourceError('IO_ERROR', `Cannot access ${rel}`, { relative_path: rel, errno: errno(e) });
const notFound = (rel: string, what = 'does not exist') => new SourceError('NOT_FOUND', `${rel} ${what}`, { relative_path: rel });
const tooLarge = (rel: string, size: number, max: number) => new SourceError('TOO_LARGE', `${rel} is larger than ${max} bytes`, { relative_path: rel, size });
const statOf = (s: { size: bigint; mtimeNs: bigint; dev: bigint; ino: bigint }): FileStat => ({ size: Number(s.size), mtime_ns: s.mtimeNs, dev: s.dev, ino: s.ino });
const segmentsOf = (rel: string) => rel.split('/');

/** The file's current bytes, mode and stat, or null when it does not exist. Never follows a symlink at the last segment. */
export function readCurrentFile(
  rel: string,
  target: string,
  maxFileBytes?: number,
): { bytes: Uint8Array; mode: number; stat: FileStat } | null {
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
    if (maxFileBytes !== undefined && st.size > BigInt(maxFileBytes)) throw tooLarge(rel, Number(st.size), maxFileBytes);
    const bytes = new Uint8Array(Number(st.size));
    let read = 0;
    for (let n = 1; read < bytes.length && n > 0; read += n) n = readSync(fd, bytes, read, bytes.length - read, read);
    return { bytes: bytes.subarray(0, read), mode: Number(st.mode), stat: statOf(st) };
  } finally { closeSync(fd); }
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

/**
 * O_CREAT|O_EXCL|O_WRONLY 0600 temp file -> fsync -> optional backup -> symlink re-check -> pre-rename re-read CAS
 * -> renameSync -> chmod (restore mode) -> fsyncDir. Always cleans up the temp file and unused backup on failure.
 */
export function atomicReplaceFile(input: AtomicReplaceInput): AtomicReplaceResult {
  const { root, content, expectedHash, backupDir, maxFileBytes, scopeFolders, caseInsensitive, onBeforeRename } = input;
  const rel = checkRelativePath(input.rel);
  const target = assertNoSymlinkSegmentsSync(root, rel);
  if (scopeFolders !== undefined) assertInsideScope(rel, scopeFolders, { caseInsensitive });
  if (maxFileBytes !== undefined && content.byteLength > maxFileBytes) throw tooLarge(rel, content.byteLength, maxFileBytes);

  const current = readCurrentFile(rel, target, maxFileBytes);
  if (expectedHash === null && current) {
    throw new SourceError('EXISTS', `${rel} already exists`, { relative_path: rel, current_hash: sha256Hex(current.bytes) });
  }
  if (expectedHash !== null && !current) throw notFound(rel);
  if (current) {
    const currentHash = sha256Hex(current.bytes);
    if (currentHash !== expectedHash) {
      throw new SourceError('STALE_BASE_HASH', `${rel} changed since it was read`, { relative_path: rel, current_hash: currentHash });
    }
  }
  if (!lstatSync(path.dirname(target), { throwIfNoEntry: false })?.isDirectory()) throw notFound(rel, 'has no folder');

  let temp: string | null = writeTemp(target, content);
  let saved: { ref: string; generation: string } | null = null;
  try {
    // Taken from the bytes the check below must still find, so nothing slow runs between that check and the rename.
    if (backupDir && current) saved = backup(backupDir, rel, current.bytes);
    onBeforeRename?.();
    assertNoSymlinkSegmentsSync(root, rel);
    const now = readCurrentFile(rel, target, maxFileBytes);
    if (expectedHash !== null && (!now || sha256Hex(now.bytes) !== expectedHash)) {
      throw new SourceError('STALE_BASE_HASH', `${rel} changed while it was being written`, {
        relative_path: rel,
        current_hash: now ? sha256Hex(now.bytes) : null,
      });
    }
    if (expectedHash === null && now) {
      throw new SourceError('EXISTS', `${rel} appeared while it was being written`, {
        relative_path: rel,
        current_hash: sha256Hex(now.bytes),
      });
    }
    renameSync(temp, target);
    temp = null;
    if (process.platform !== 'win32') chmodSync(target, now ? now.mode & 0o7777 : 0o644);
    fsyncDir(path.dirname(target));
    return {
      content_hash: sha256Hex(content),
      byte_size: content.byteLength,
      mtime_ns: lstatSync(target, { bigint: true }).mtimeNs,
      backup_ref: saved?.ref ?? null,
    };
  } finally {
    if (temp) {
      rmSync(temp, { force: true });
      // The write did not happen, so the copy of the untouched file backs up nothing.
      if (saved) rmSync(saved.generation, { recursive: true, force: true });
    }
  }
}
