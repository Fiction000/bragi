// Where a judgment came from, in words. A proposal's `source` is a path-like string (drafts/<article>/<file>#<anchor>) that
// people should never have to read. The article's title is written into it when the proposal is made, so the ledger can
// still name the article after the draft was moved, archived or deleted. Older sources have no title and keep working.
// The marker is ASCII ("(title: ...)") and sits after the anchor, where the editor's own source shortening already stops.
const MARK = /\s*\(title:\s*([^)]*)\)\s*$/;
const MAX_TITLE = 80;

const clean = title => String(title ?? '').replace(/[()\uff08\uff09\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE);

/** `source` with the article's title appended; unchanged when there is no title or it already carries one. */
export function withArticleTitle(source, title) {
  const text = clean(title);
  return !text || MARK.test(source) ? source : `${source} (title: ${text})`;
}

/** The title written into a source by withArticleTitle, or null. */
export const storedTitle = source => clean(MARK.exec(source)?.[1]) || null;

/** The article folder a drafts/<folder>/... source points at, or null for any other kind of source. */
export const sourceDraft = source => /^drafts\/([^/#(]+)\//.exec(source)?.[1] ?? null;

/**
 * The article's title for a source: the list's current title when it knows the folder, else the title stored with the
 * source, else null. `titles` maps a folder name to its title.
 */
export function articleTitleFor(source, titles) {
  const folder = sourceDraft(source);
  const live = folder && titles && Object.hasOwn(titles, folder) ? clean(titles[folder]) : '';
  return live || storedTitle(source);
}
