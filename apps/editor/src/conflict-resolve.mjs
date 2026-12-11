// The 3-way conflict panel's two pure parts: the hand-merge draft it starts from, and the request that resolves it.

/**
 * A first hand-merge from the block diff: each block as the side that changed it; where both sides changed it, the
 * writer's version and then the outside version, so nothing is lost before the writer edits it down.
 */
export function mergeDraft(blocks) {
  const parts = [];
  for (const block of Array.isArray(blocks) ? blocks : []) {
    if (block.status === 'external_only') parts.push(block.external);
    else if (block.status === 'conflict') parts.push(block.author, block.external);
    else parts.push(block.author);
  }
  const text = parts.filter(part => typeof part === 'string' && part !== '').join('\n\n');
  return text ? `${text}\n` : '';
}

/**
 * The POST body for /resolve-conflict. It always names the outside version the writer looked at
 * (`expectedExternalHash`), so a file that changed again meanwhile is refused instead of overwritten. Null when there is
 * no outside version to name (the file was deleted).
 */
export function resolveConflictBody(conflict, resolution, baseRevision, mergedMarkdown) {
  if (!conflict || typeof conflict.currentHash !== 'string' || !/^[0-9a-f]{64}$/.test(conflict.currentHash)) return null;
  return {
    resolution,
    baseRevision,
    expectedExternalHash: conflict.currentHash,
    ...(resolution === 'manual' ? { mergedMarkdown } : {}),
  };
}
