// Server-side provenance path normalization and containment checks.
// Resolves relative `drafts/...` sources (including legacy symlink-induced `drafts/../../../../...` paths that return
// inside `draftsRoot`) without creating directories or exposing host filesystem paths.
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { splitDraftSource } from './src/provenance.mjs';

const TITLE_MARK = /\s*\(title:\s*([^)]*)\)\s*$/;
const HOST_ABS = /^(?:\/|\\|[A-Za-z]:[\\/])/;
const DOTDOT_SEG = /(?:^|[\\/])\.\.(?:[\\/]|$)/;

/** True when `source` begins with a POSIX, UNC, or Windows-drive absolute filesystem path. */
export function isHostAbsolutePath(source) {
  if (typeof source !== 'string') return false;
  return HOST_ABS.test(source.trim());
}

/**
 * Resolve `candidate` to its real path via the nearest existing ancestor without creating directories.
 * Fails closed (returns null) if `draftsRoot` cannot be resolved, if any traversed ancestor is a dangling symlink,
 * or if the canonical path lands outside `realRoot`.
 */
async function relativeInsideDraftsRoot(candidate, draftsRoot) {
  let realRoot;
  try {
    realRoot = await realpath(draftsRoot);
  } catch {
    return null;
  }

  const tail = [];
  let cur = candidate;
  for (;;) {
    try {
      await lstat(cur);
      break;
    } catch (err) {
      if (err?.code !== 'ENOENT') return null;
      const parent = path.dirname(cur);
      if (parent === cur) return null;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }

  let realCur;
  try {
    realCur = await realpath(cur);
  } catch {
    // Dangling symlink or unreadable target: never step above a link.
    return null;
  }

  const resolved = tail.length ? path.resolve(realCur, ...tail.reverse()) : realCur;
  const rel = path.relative(realRoot, resolved);
  if (!rel || rel === '.' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return null;
  }

  const segments = rel.split(path.sep);
  if (segments.length < 2 || segments.some(seg => !seg || seg === '.' || seg === '..')) {
    return null;
  }
  return segments.join('/');
}

/**
 * Resolve a `drafts/...` source string against `draftsRoot` and return its canonical `drafts/<slug>/...` form.
 * Returns null when the source is not a `drafts/` path, is malformed, escapes `draftsRoot`, or crosses an escaping symlink.
 */
export async function resolveDraftSource(source, draftsRoot) {
  if (typeof draftsRoot !== 'string' || !draftsRoot) return null;
  const parts = splitDraftSource(source);
  if (!parts) return null;
  const { rawRel, suffix } = parts;
  if (!rawRel || rawRel.startsWith('/') || path.isAbsolute(rawRel) || rawRel.includes('\\') || rawRel.includes('\0') || /^[A-Za-z]:/.test(rawRel)) {
    return null;
  }
  const candidate = path.resolve(draftsRoot, rawRel);
  const rel = await relativeInsideDraftsRoot(candidate, draftsRoot);
  if (!rel) return null;
  const draft = rel.split('/')[0];
  return { source: `drafts/${rel}${suffix}`, draft, relativePath: rel };
}

/**
 * Normalize a proposal or ledger decision `source` for HTTP API responses.
 * - Valid `drafts/...` sources (including symlink-relative ones that land inside `draftsRoot`) become `drafts/<slug>/...`.
 * - Escaping `drafts/...` sources, symlink escapes, host absolute paths, and parent traversals are redacted to `''`.
 * - Safe non-draft sources (`synthetic`, `text`, `Research/...`) are returned unchanged.
 */
export async function normalizeSourceForApi(source, draftsRoot) {
  if (typeof source !== 'string' || !source) return '';
  if (source.startsWith('drafts/')) {
    const resolved = await resolveDraftSource(source, draftsRoot);
    return resolved ? resolved.source : '';
  }
  const head = source.replace(TITLE_MARK, '').split(/[#\uff08]/)[0].trim();
  if (isHostAbsolutePath(head) || DOTDOT_SEG.test(head)) return '';
  return source;
}
