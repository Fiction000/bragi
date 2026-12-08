// Pure filename rules shared between the server (plain.mjs) and the browser dialogs.
const FORBIDDEN_RE = /[\x00-\x1f\x7f/\\:*?"<>|]/;
const FORBIDDEN_GLOBAL_RE = /[\x00-\x1f\x7f/\\:*?"<>|]+/g;
const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const MAX_AUTO_STEM = 100;
const MAX_EXPLICIT_STEM = 180;

/** Case- and Unicode-normalized key for cross-OS collision detection (macOS/Windows case-insensitive FS). */
export function normalizeFilenameKey(name) {
  return String(name ?? '').normalize('NFC').toLowerCase();
}

/** Strips a trailing .md extension (case-insensitive). */
export function stemOfFilename(filename) {
  return String(filename ?? '').replace(/\.md$/i, '');
}

/**
 * Generates a safe cross-OS Markdown filename from a draft title.
 * Keeps Unicode/Japanese characters, strips OS-forbidden characters, and falls back to `untitled.md`.
 */
export function filenameFromTitle(title) {
  let stem = String(title ?? '')
    .replace(FORBIDDEN_GLOBAL_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\.md$/i, '')
    .replace(/\.{2,}/g, '.')
    .replace(/^\.+/, '')
    .replace(/[\s.]+$/, '')
    .slice(0, MAX_AUTO_STEM)
    .replace(/[\s.]+$/, '');
  if (!stem) stem = 'untitled';
  if (WINDOWS_RESERVED_RE.test(stem)) stem = `${stem}-draft`;
  return `${stem}.md`;
}

/**
 * Validates a caller-supplied filename (for explicit create or rename) and appends `.md` when omitted.
 * Rejects path separators, `..`, leading dots, OS-forbidden characters, and Windows reserved names.
 */
export function validateExplicitFilename(rawName) {
  if (typeof rawName !== 'string' || rawName.includes('\0')) {
    return { ok: false, code: 'invalidFilename', message: 'Invalid file name' };
  }
  const trimmed = rawName.trim();
  if (!trimmed) {
    return { ok: false, code: 'invalidFilename', message: 'File name is required' };
  }
  if (trimmed.includes('/') || trimmed.includes('\\')) {
    return { ok: false, code: 'invalidFilename', message: 'File name cannot contain path separators' };
  }
  if (trimmed === '.' || trimmed.includes('..')) {
    return { ok: false, code: 'invalidFilename', message: 'File name cannot contain ..' };
  }
  if (trimmed.startsWith('.')) {
    return { ok: false, code: 'invalidFilename', message: 'File name cannot start with a dot' };
  }
  if (FORBIDDEN_RE.test(trimmed)) {
    return { ok: false, code: 'invalidFilename', message: 'File name contains forbidden characters' };
  }
  const stem = trimmed.replace(/\.md$/i, '');
  if (!stem || stem !== stem.trim() || stem.startsWith('.') || stem.endsWith('.') || stem.length > MAX_EXPLICIT_STEM) {
    return { ok: false, code: 'invalidFilename', message: 'Invalid file name' };
  }
  if (WINDOWS_RESERVED_RE.test(stem)) {
    return { ok: false, code: 'invalidFilename', message: 'Reserved file name' };
  }
  return { ok: true, stem, filename: `${stem}.md` };
}
