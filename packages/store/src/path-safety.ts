// Path checks for anything a source adapter reads or writes. The rules match apps/editor/plain.mjs (checkOrigin,
// assertNoSymlinkSegments, resolveSafeOriginNoSymlink) and are a little stricter: drive spellings are refused in every
// segment, not only at the start. These checks do not protect against a folder that is changed while they run.
import { lstatSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { SourceError } from './source-adapter.ts';

const DRIVE = /^[A-Za-z]:/;

const traversal = (relPath: unknown, why: string) => new SourceError('PATH_TRAVERSAL', `Unsafe relative path: ${why}`, { relative_path: relPath });

/**
 * Validates a path relative to a source root by its text alone and returns it NFC-normalized with `/` separators.
 * Refuses: empty, NUL, absolute, drive or UNC spellings, and any empty, `.`, `..` or dot-leading segment
 * (`.obsidian`, `.git`, `.bragi`, ...).
 */
export function checkRelativePath(relPath: string): string {
  if (typeof relPath !== 'string' || relPath === '') throw traversal(relPath, 'empty');
  if (relPath.includes('\0')) throw traversal(relPath, 'NUL byte');
  if (path.posix.isAbsolute(relPath) || path.win32.isAbsolute(relPath)) throw traversal(relPath, 'absolute');
  const segments = relPath.normalize('NFC').split(/[\\/]/);
  for (const segment of segments) {
    if (segment === '') throw traversal(relPath, 'empty segment');
    if (segment.startsWith('.')) throw traversal(relPath, `dot segment "${segment}"`);
    if (DRIVE.test(segment)) throw traversal(relPath, 'drive letter');
  }
  return segments.join('/');
}

const isInside = (root: string, target: string) => {
  const rel = path.relative(root, target);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
};

/**
 * Walks from the root to the last existing segment of `relPath` with lstat and refuses any symlink on the way
 * (a linked folder in the middle, a linked or dangling file at the end). Segments that do not exist yet are fine.
 * Returns the absolute path under `rootRealpath`, which must already be a real path.
 */
export async function assertNoSymlinkSegments(rootRealpath: string, relPath: string): Promise<string> {
  const rel = checkRelativePath(relPath);
  const root = path.resolve(rootRealpath);
  const target = path.resolve(root, ...rel.split('/'));
  if (!isInside(root, target)) throw traversal(relPath, 'resolves outside the root');
  let current = root;
  for (const segment of rel.split('/')) {
    current = path.join(current, segment);
    let stat;
    try { stat = await lstat(current); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') break;
      throw new SourceError('IO_ERROR', `Cannot inspect ${rel}`, { relative_path: rel, errno: code });
    }
    if (stat.isSymbolicLink()) {
      throw new SourceError('SYMLINK_FORBIDDEN', 'Symlinks are not allowed', { relative_path: rel, at: path.relative(root, current).split(path.sep).join('/') });
    }
  }
  return target;
}

/**
 * Synchronous sibling of `assertNoSymlinkSegments` for atomic write paths where no `await` may interleave
 * between the final symlink check, the CAS re-read, and `renameSync`.
 */
export function assertNoSymlinkSegmentsSync(rootRealpath: string, relPath: string): string {
  const rel = checkRelativePath(relPath);
  const root = path.resolve(rootRealpath);
  const target = path.resolve(root, ...rel.split('/'));
  if (!isInside(root, target)) throw traversal(relPath, 'resolves outside the root');
  let current = root;
  for (const segment of rel.split('/')) {
    current = path.join(current, segment);
    let stat;
    try { stat = lstatSync(current); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') break;
      throw new SourceError('IO_ERROR', `Cannot inspect ${rel}`, { relative_path: rel, errno: code });
    }
    if (stat.isSymbolicLink()) {
      throw new SourceError('SYMLINK_FORBIDDEN', 'Symlinks are not allowed', { relative_path: rel, at: path.relative(root, current).split(path.sep).join('/') });
    }
  }
  return target;
}

/**
 * Refuses a path outside `folders` (the existing Scope.folders: null or absent means everywhere, '' means the root).
 * Folder entries may use either separator and end with one. `caseInsensitive` matches a case-insensitive source.
 */
export function assertInsideScope(relPath: string, folders: readonly string[] | null | undefined, { caseInsensitive = false }: { caseInsensitive?: boolean } = {}): void {
  // The same folding as pathKeyFor().
  const fold = (s: string) => (caseInsensitive ? s.toLowerCase().normalize('NFC') : s);
  const rel = checkRelativePath(relPath);
  if (folders == null) return;
  const inside = folders.some(f => {
    if (f === '') return true;
    const folder = fold(f.normalize('NFC').replace(/\\/g, '/').replace(/\/+$/, ''));
    // A bare separator is not the root; only '' is.
    return folder !== '' && fold(rel).startsWith(`${folder}/`);
  });
  if (!inside) throw new SourceError('OUTSIDE_SCOPE', 'Path is outside the configured folders', { relative_path: rel });
}
