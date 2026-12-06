// Which of the decisions in force a section's proposals cite. A review proposal names the decision it follows in
// `source_refs` (an id such as D-2026-11-16-pages-q01, sometimes with a few words after it). The card is numbered by its
// place among the section's proposals, so the margin can say "applied to (1)" about the same circle the card shows.

/** The 1-based places of the proposals (set-aside ones excluded) that cite this decision id. */
export function citedPositions(proposals, decisionId) {
  if (!decisionId) return [];
  return proposals.filter(item => item.refs.some(ref => typeof ref === 'string' && ref.includes(decisionId))).map(item => item.number);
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
