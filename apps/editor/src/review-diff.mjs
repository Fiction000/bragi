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

const LINE_MARKER_PREFIX = /^[ \t]*(?:(?:>[ \t]*)+|(?:>[ \t]*)*(?:[-+*]|\d+[.)])(?:[ \t]+\[[ xX]\])?[ \t]+)$/;

// The paragraph preview and the saved Markdown must agree about the space a deletion takes with it.
export function replaceReviewQuote(source, start, length, text) {
  const before = source.slice(0, start);
  const after = source.slice(start + length);
  if (text !== '') return before + text + after;

  const lineStart = before.lastIndexOf('\n') + 1;
  const linePrefix = before.slice(lineStart);
  const startsLine = !linePrefix.trim();
  const endsLine = /^[ \t]*(?:\r?\n|$)/.test(after);
  if ((startsLine || LINE_MARKER_PREFIX.test(linePrefix)) && endsLine) {
    const previous = before.slice(0, lineStart);
    const following = after.replace(/^(?:[ \t]*\r?\n)+/, '');
    if (following.trim()) return previous + following;
    if (!previous.trim()) return '';
    return previous.replace(/(?:\r?\n[ \t]*)+$/, '') + (after.match(/\r?\n$/)?.[0] ?? '');
  }
  if (startsLine || (/[ \t]$/.test(before) && /^[ \t]/.test(after))) return before + after.replace(/^[ \t]+/, '');
  if (endsLine) return before.replace(/[ \t]+$/, '') + after;
  return before + after;
}
