import { charDiff } from './finish-summary.mjs';

/**
 * The change a proposal makes, as [{ type: 'same' | 'del' | 'ins', text }].
 * Character by character is clearest for a touched-up sentence. When most of it was rewritten the pieces interleave into noise,
 * so the old text is shown struck and the new text underlined, whole.
 */
export function readableDiff(before, after) {
  const segments = charDiff(before, after);
  const kept = segments.filter(segment => segment.type === 'same').reduce((sum, segment) => sum + Array.from(segment.text).length, 0);
  const longest = Math.max(Array.from(String(before ?? '')).length, Array.from(String(after ?? '')).length, 1);
  const runs = segments.filter(segment => segment.type !== 'same').length;
  if (kept / longest >= 0.5 && runs <= 8) return segments;
  return [{ type: 'del', text: String(before ?? '') }, { type: 'ins', text: String(after ?? '') }].filter(segment => segment.text);
}
