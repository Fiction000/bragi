// Whole-article raw Markdown (Source) round-trip and front matter safety checks.
// Pure module shared by the editor client and unit tests: preserves untouched front matter or body bytes verbatim
// (including CRLF and pre-existing YAML quirks) and rejects broken YAML or unclosed fences before anything is saved.
import { isMap, parseDocument } from 'yaml';

const FRONT = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n)+/;
const FRONT_EOF = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---[ \t]*$/;
// A block with nothing in it, matched on normalized (LF) text.
const EMPTY_BLOCK = /^\uFEFF?---\n---[ \t]*(?:\n|$)/;
const CLOSED_BLOCK = /^\uFEFF?---\n[\s\S]*?\n---[ \t]*\n/;
const leadingNewlines = text => /^\n*/.exec(text)[0].length;

export const normalizeForTextarea = text => String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');

export const hasCrlf = text => /\r\n/.test(text) && !/(^|[^\r])\n/.test(text);

export const applyEol = (text, crlf) => (crlf ? text.replace(/\r?\n/g, '\r\n') : text);

const hasProps = node => Boolean(node?.anchor || node?.tag);

function lineAt(text, offset) {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) if (text[i] === '\n') line++;
  return line;
}

/**
 * Validates a complete YAML front matter block (opening `---`, inner YAML, closing `---` and trailing newline).
 * Empty string is valid (no front matter). Mirrors apps/editor/frontmatter.mjs rules.
 */
export function validateRawFrontmatter(front) {
  if (front === '') return { ok: true };
  if (typeof front !== 'string') return { ok: false, code: 'invalid_yaml', line: 1 };
  const m = FRONT.exec(front);
  if (!m || m[0] !== front) return { ok: false, code: 'unclosed_frontmatter', line: 1 };
  const eol = /^\uFEFF?---\r\n/.test(front) ? '\r\n' : '\n';
  const inner = m[1];
  const doc = parseDocument(inner + eol, { uniqueKeys: true, prettyErrors: false });
  if (doc.errors.length > 0) {
    const err = doc.errors[0];
    const offset = err?.pos?.[0] ?? 0;
    return { ok: false, code: 'invalid_yaml', line: lineAt(inner + eol, offset) + 1, detail: err?.message ?? '' };
  }
  if (doc.warnings.length > 0) {
    const warn = doc.warnings[0];
    const offset = warn?.pos?.[0] ?? 0;
    return { ok: false, code: 'invalid_yaml', line: lineAt(inner + eol, offset) + 1, detail: warn?.message ?? '' };
  }
  if (doc.contents !== null && (!isMap(doc.contents) || doc.contents.flow || hasProps(doc.contents))) {
    return { ok: false, code: 'not_mapping', line: 2 };
  }
  return { ok: true };
}

/**
 * Snapshot taken when entering Source mode so unedited round-trips leave zero dirty state and zero byte drift.
 */
export function createSourceSession(front, body, heldFront = null) {
  const committedFront = typeof front === 'string' ? front : '';
  const entryFront = heldFront ?? committedFront;
  const entryBody = typeof body === 'string' ? body : '';
  const entryFull = entryFront + entryBody;
  const entryDisplay = normalizeForTextarea(entryFull);
  return {
    entryFront,
    entryBody,
    entryDisplay,
    hadCrlf: hasCrlf(entryFull),
    committedFront,
    heldFront,
    committedBody: entryBody,
    committedDisplay: entryDisplay,
    text: entryDisplay,
    error: null,
  };
}

/**
 * Splits and validates an edited Source textarea value against the original front matter and body.
 * - `originalFront` is what the server holds; `heldFront` is front matter not saved yet, and stays a change against it.
 * - Untouched front matter is preserved byte-for-byte (even if it had comments, CRLF, or pre-existing invalid YAML).
 * - Untouched body is preserved byte-for-byte.
 * - Edited or newly added front matter must parse as a valid YAML mapping with unique keys.
 */
export function parseSourceEdit(text, { originalFront = '', originalBody = '', hadCrlf = false, heldFront = null } = {}) {
  const display = normalizeForTextarea(text);
  const origFrontDisplay = normalizeForTextarea(originalFront);
  const origBodyDisplay = normalizeForTextarea(originalBody);

  // Fast path: nothing edited at all -> exact byte identity.
  if (display === origFrontDisplay + origBodyDisplay) {
    return { ok: true, front: originalFront, body: originalBody, frontChanged: false, bodyChanged: false, changed: false };
  }

  // A known front matter block is an untouched prefix -> preserve its bytes verbatim (the longest one, if both match).
  const kept = [originalFront, heldFront]
    .filter(front => front && display.startsWith(normalizeForTextarea(front)))
    .sort((a, b) => normalizeForTextarea(b).length - normalizeForTextarea(a).length)[0];
  if (kept !== undefined) {
    const nextBodyDisplay = display.slice(normalizeForTextarea(kept).length);
    const nextBody = nextBodyDisplay === origBodyDisplay ? originalBody : applyEol(nextBodyDisplay, hadCrlf);
    const frontChanged = kept !== originalFront;
    const bodyChanged = nextBody !== originalBody;
    return { ok: true, front: kept, body: nextBody, frontChanged, bodyChanged, changed: frontChanged || bodyChanged };
  }

  // The server counts the blank lines after a block as front matter, but may also hold some as the start of the text.
  // The block keeps as many as it had; one that is new takes only those that are not already the text's.
  const known = normalizeForTextarea(heldFront || originalFront);
  const endOfFront = block => {
    const gap = leadingNewlines(display.slice(block.length));
    return block.length + (known ? Math.min(gap, /\n*$/.exec(known)[0].length - 1) : Math.max(0, gap - leadingNewlines(origBodyDisplay)));
  };

  // A block emptied of its keys is front matter taken out (the server reads no front matter in `---\n---`).
  // With none to take out, the two lines are rules in the text. A leading UTF-8 BOM stays at the start of the file.
  const emptied = EMPTY_BLOCK.exec(display);
  if (emptied) {
    const bom = emptied[0].startsWith('\uFEFF') ? '\uFEFF' : '';
    const nextBodyDisplay = known ? bom + display.slice(endOfFront(emptied[0])) : display;
    const nextBody = nextBodyDisplay === origBodyDisplay ? originalBody : applyEol(nextBodyDisplay, hadCrlf);
    const frontChanged = originalFront !== '';
    const bodyChanged = nextBody !== originalBody;
    return { ok: true, front: '', body: nextBody, frontChanged, bodyChanged, changed: frontChanged || bodyChanged };
  }

  // Complete front matter block followed by newline(s) and optional body.
  const closed = CLOSED_BLOCK.exec(display);
  if (closed) {
    const nextFrontDisplay = display.slice(0, endOfFront(closed[0]));
    const nextBodyDisplay = display.slice(nextFrontDisplay.length);
    if (nextFrontDisplay === origFrontDisplay) {
      const nextBody = nextBodyDisplay === origBodyDisplay ? originalBody : applyEol(nextBodyDisplay, hadCrlf);
      return { ok: true, front: originalFront, body: nextBody, frontChanged: false, bodyChanged: nextBody !== originalBody, changed: nextBody !== originalBody };
    }
    const checked = validateRawFrontmatter(nextFrontDisplay);
    if (!checked.ok) return { ok: false, error: checked };
    const nextFront = applyEol(nextFrontDisplay, hadCrlf);
    const nextBody = nextBodyDisplay === origBodyDisplay ? originalBody : applyEol(nextBodyDisplay, hadCrlf);
    const frontChanged = nextFront !== originalFront;
    const bodyChanged = nextBody !== originalBody;
    return { ok: true, front: nextFront, body: nextBody, frontChanged, bodyChanged, changed: frontChanged || bodyChanged };
  }

  // Front matter closed at EOF without a trailing newline (empty body).
  const eofMatch = FRONT_EOF.exec(display);
  if (eofMatch) {
    const candidateFront = display + '\n';
    const checked = validateRawFrontmatter(candidateFront);
    if (!checked.ok) return { ok: false, error: checked };
    const nextFront = applyEol(candidateFront, hadCrlf);
    const nextBody = '';
    const frontChanged = nextFront !== originalFront;
    const bodyChanged = nextBody !== originalBody;
    return { ok: true, front: nextFront, body: nextBody, frontChanged, bodyChanged, changed: frontChanged || bodyChanged };
  }

  // Unclosed front matter: starts with `---` followed immediately by non-blank content (not a horizontal rule `---\n\n`).
  if (/^\uFEFF?---[ \t]*\n(?![ \t]*(?:\n|$))/.test(display)) {
    if (originalFront !== '' || /^\uFEFF?---[ \t]*\n[ \t]*[A-Za-z0-9_-]+[ \t]*:/.test(display)) {
      return { ok: false, error: { ok: false, code: 'unclosed_frontmatter', line: 1 } };
    }
  }

  // No front matter (removed or never present).
  const nextFront = '';
  const nextBody = display === origBodyDisplay ? originalBody : applyEol(display, hadCrlf);
  const frontChanged = nextFront !== originalFront;
  const bodyChanged = nextBody !== originalBody;
  return { ok: true, front: nextFront, body: nextBody, frontChanged, bodyChanged, changed: frontChanged || bodyChanged };
}
