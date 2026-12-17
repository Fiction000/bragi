// The list of a large plain folder, small on the wire. A file nobody has opened yet is the same row every time but for
// its name, folder, title and date, so a compact read sends only those and the page fills in the rest. A row that says
// anything more (opened, edited, finished, put away) goes as it is.

/** Sent with GET /api/dashboard to get unopened files as compact rows (or ?compact=1). */
export const COMPACT_HEADERS = { 'x-bragi-rows': 'compact' };

const b64url = (text) => {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
};

/** The full row a compact one stands for (the run directory's path is not sent: the page never reads it). */
export function expandRow(c) {
  if (c.c !== 1) return c;
  const placeholders = c.placeholders ?? [];
  const row = {
    slug: c.slug, title: c.title, medium: 'article', stage: 'writing', stageLabel: '', lifecycle: 'draft', waitingOn: 'author',
    openDecisions: placeholders.length, placeholders, due: null, dueFrom: null, source: 'folder', prs: [],
    editorRuns: [{ key: b64url(`${c.slug}/v1`), relPath: `${c.slug}/v1`, targets: [{ id: 'text', title: c.title, medium: 'article', finished: false, placeholders }] }],
    overridden: false, archived: false, untouched: true, reasons: [], warnings: [], edited: false, folder: c.folder, file: c.file,
    lastActivityAt: c.updatedAt ?? null,
  };
  if (c.updatedAt !== undefined) row.updatedAt = c.updatedAt;
  return row;
}

const same = (a, b) => {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null || Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a).filter(k => a[k] !== undefined), kb = Object.keys(b).filter(k => b[k] !== undefined);
  return ka.length === kb.length && ka.every(k => same(a[k], b[k]));
};

/** The compact form of a row when the page would rebuild exactly it from that; otherwise the row itself. */
export function compactRow(d) {
  const c = { c: 1, slug: d.slug, title: d.title, folder: d.folder, file: d.file };
  if (d.updatedAt !== undefined) c.updatedAt = d.updatedAt;
  if (d.placeholders?.length) c.placeholders = d.placeholders;
  return same(expandRow(c), { ...d, path: undefined }) ? c : d;
}
