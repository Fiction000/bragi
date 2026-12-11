// What the editor remembers between saves about store proposals (agent propose_patch) and outside conflicts.

/**
 * The decisions to send with this save: every recorded one whose proposal is not on the page now. A proposal an undo
 * brought back is skipped but its decision is kept, so a redo that takes it away again sends it after all.
 */
export function pendingStoreDecisions(decisions, listedIds) {
  const listed = new Set(listedIds);
  const out = [];
  for (const [id, decision] of decisions) {
    if (!listed.has(id)) out.push({ id, quote: decision.quote, replacement: decision.replacement, source: 'store_proposal', status: decision.status });
  }
  return out;
}

/**
 * After a save landed: forgets the decisions the server settled (resolved, or refused for good with 404 / 409) and
 * returns the ids that failed for now (503 and the like), which stay to be sent again. A decision changed meanwhile is
 * left as it is.
 */
export function settleStoreDecisions(decisions, sent, results) {
  const failed = [];
  for (const item of sent) {
    if (decisions.get(item.id)?.status !== item.status) continue;
    const result = Array.isArray(results) ? results.find(entry => entry?.id === item.id) : undefined;
    if (!result || result.resolved === true || result.status === 404 || result.status === 409) decisions.delete(item.id);
    else failed.push(item.id);
  }
  return { failed };
}

/**
 * Reads GET /conflict. `ok: false` means the question went unanswered (offline, 5xx): whatever is on screen stays.
 * 404 is a workspace without files to compare, which has no conflict.
 */
export function readConflictResponse(status, data) {
  if (status === 404) return { ok: true, conflict: null };
  if (status !== 200 || !data || typeof data !== 'object') return { ok: false, conflict: null };
  if (data.conflicted === true && Array.isArray(data.diff?.blocks)) return { ok: true, conflict: data };
  if (data.conflicted === false) return { ok: true, conflict: null };
  return { ok: false, conflict: null };
}
