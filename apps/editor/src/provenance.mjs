// Where a judgment came from, in words. A proposal's `source` is a path-like string (drafts/<article>/<file>#<anchor>) that
// people should never have to read. The article's title is written into it when the proposal is made, so the ledger can
// still name the article after the draft was moved, archived or deleted. Older sources have no title and keep working.
// The marker is ASCII ("(title: ...)") and sits after the anchor, where the editor's own source shortening already stops.
const MARK = /\s*\(title:\s*([^)]*)\)\s*$/;
const TRAILING_NOTE = /\s*\([^)]*\)\s*$/;
const MAX_TITLE = 80;

const clean = title => String(title ?? '').replace(/[()\uff08\uff09\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE);

/** `source` with the article's title appended; unchanged when there is no title or it already carries one. */
export function withArticleTitle(source, title) {
  const text = clean(title);
  return !text || MARK.test(source) ? source : `${source} (title: ${text})`;
}

/** The title written into a source by withArticleTitle, or null. */
export const storedTitle = source => clean(MARK.exec(source)?.[1]) || null;

/**
 * Split a `drafts/...` source into its raw path after `drafts/` and any trailing anchor, note, or `(title: ...)` marker.
 * Returns null for anything that does not start with `drafts/`.
 */
export function splitDraftSource(source) {
  if (typeof source !== 'string' || !source.startsWith('drafts/')) return null;
  const titleMatch = MARK.exec(source);
  const titleSuffix = titleMatch ? titleMatch[0] : '';
  const withoutTitle = titleMatch ? source.slice(0, titleMatch.index) : source;
  const rest = withoutTitle.slice('drafts/'.length);
  const splitIdx = rest.search(/[#\uff08]/);
  const tailSuffix = splitIdx >= 0 ? rest.slice(splitIdx) : '';
  const beforeTail = splitIdx >= 0 ? rest.slice(0, splitIdx) : rest;
  const noteMatch = TRAILING_NOTE.exec(beforeTail);
  const noteSuffix = noteMatch ? noteMatch[0] : '';
  const rawRel = noteMatch ? beforeTail.slice(0, noteMatch.index) : beforeTail;
  return { rawRel, suffix: `${noteSuffix}${tailSuffix}${titleSuffix}` };
}

/**
 * The article folder a `drafts/<folder>/...` source points at, or null for any other kind of source.
 * Resolves `.` and `..` segments only while they stay inside `drafts/`; anything escaping `drafts/` returns null.
 */
export function sourceDraft(source) {
  const parts = splitDraftSource(source);
  if (!parts) return null;
  const { rawRel } = parts;
  if (!rawRel || rawRel.startsWith('/') || rawRel.includes('\\') || rawRel.includes('\0') || /^[A-Za-z]:/.test(rawRel)) return null;
  const stack = [];
  for (const seg of rawRel.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (stack.length === 0) return null;
      stack.pop();
      continue;
    }
    stack.push(seg);
  }
  if (stack.length < 2) return null;
  const folder = stack[0];
  if (!folder || folder === '.' || folder === '..' || /[#(\uff08\\\0]/.test(folder)) return null;
  return folder;
}

/**
 * The article's title for a source: the list's current title when it knows the folder, else the title stored with the
 * source, else null. `titles` maps a folder name to its title.
 */
export function articleTitleFor(source, titles) {
  const folder = sourceDraft(source);
  const live = folder && titles && Object.hasOwn(titles, folder) ? clean(titles[folder]) : '';
  return live || storedTitle(source);
}
