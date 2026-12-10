// Which of the decisions in force a section's proposals cite. A review proposal names the decision it follows in
// `source_refs` (an id such as D-2026-11-16-pages-q01, sometimes with a few words after it). The card is numbered by its
// place among the section's proposals, so the margin can say "applied to (1)" about the same circle the card shows.

const ID_CHAR = /[A-Za-z0-9_-]/;
/** Does this source ref name the decision? The id must stand on its own: `…-tone` is not found inside `…-tone-soft`. */
export function refNames(ref, decisionId) {
  if (typeof ref !== 'string' || !decisionId) return false;
  for (let at = ref.indexOf(decisionId); at !== -1; at = ref.indexOf(decisionId, at + 1)) {
    if (!ID_CHAR.test(ref[at - 1] ?? '') && !ID_CHAR.test(ref[at + decisionId.length] ?? '')) return true;
  }
  return false;
}

/** The statement of the decision a source ref names (the longest matching id wins), or '' when the ref names none of them. */
export function statementFor(ref, judgments) {
  let best = null;
  for (const item of judgments ?? []) if (refNames(ref, item.id) && (!best || item.id.length > best.id.length)) best = item;
  return best?.statement ?? '';
}

/** The 1-based places of the proposals (set-aside ones excluded) that cite this decision id. */
export function citedPositions(proposals, decisionId) {
  if (!decisionId) return [];
  return proposals.filter(item => item.refs.some(ref => typeof ref === 'string' && refNames(ref, decisionId))).map(item => item.number);
}

/**
 * What one row of the margin says: waiting on a review (every decision was handed to it), cited by proposals of the
 * section in front, or not triggered yet.
 */
export function railStatus(decisionId, { waiting, proposals }) {
  if (waiting) return { kind: 'passed', numbers: [] };
  const numbers = citedPositions(proposals, decisionId);
  return numbers.length ? { kind: 'applied', numbers } : { kind: 'idle', numbers: [] };
}

/** A short excerpt of an example as plain prose: Markdown's block marks (headings, list bullets and numbers, quotes) and
    inline emphasis and code marks are dropped, lines are joined, and past `max` characters it ends with an ellipsis. */
export function plainExcerpt(text, max = 36) {
  const one = String(text ?? '').split('\n')
    .map(line => line.replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+|>\s?)+/, ''))
    .join(' ')
    .replace(/\*\*|__|`/g, '')
    .replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max)}…` : one;
}
