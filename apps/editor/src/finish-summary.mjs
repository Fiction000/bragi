// What the completion screen says about the edit: the passages that changed (as character-level diffs) and the draft
// the writer should try the new judgments on next. Pure functions, so the screen only renders what they return.
import { activeEditorRuns, defaultSelectionOf, isRunFinished } from './run-selection.mjs';

const BLOCK_BREAK = /\n\s*\n/;
const LCS_LIMIT = 250_000;

const toBlocks = text => String(text ?? '').split(BLOCK_BREAK).map(block => block.trim()).filter(Boolean);

// Matched pairs of equal blocks, in order, from a longest-common-subsequence table.
function matchBlocks(before, after) {
  const table = Array.from({ length: before.length + 1 }, () => new Uint16Array(after.length + 1));
  for (let i = before.length - 1; i >= 0; i--) for (let j = after.length - 1; j >= 0; j--) table[i][j] = before[i] === after[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
  const pairs = [];
  let i = 0, j = 0;
  while (i < before.length && j < after.length) {
    if (before[i] === after[j]) { pairs.push([i, j]); i++; j++; }
    else if (table[i + 1][j] >= table[i][j + 1]) i++;
    else j++;
  }
  return pairs;
}

const push = (segments, type, text) => {
  if (!text) return;
  const last = segments.at(-1);
  if (last?.type === type) last.text += text; else segments.push({ type, text });
};

/** Character-level diff of two strings: [{ type: 'same' | 'del' | 'ins', text }]. Characters are code points, not UTF-16 units. */
export function charDiff(before, after) {
  const a = Array.from(String(before ?? '')), b = Array.from(String(after ?? ''));
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length, endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const midA = a.slice(start, endA), midB = b.slice(start, endB);
  const segments = [];
  push(segments, 'same', a.slice(0, start).join(''));
  if (midA.length * midB.length > LCS_LIMIT) { push(segments, 'del', midA.join('')); push(segments, 'ins', midB.join('')); }
  else {
    const table = Array.from({ length: midA.length + 1 }, () => new Uint16Array(midB.length + 1));
    for (let i = midA.length - 1; i >= 0; i--) for (let j = midB.length - 1; j >= 0; j--) table[i][j] = midA[i] === midB[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    let i = 0, j = 0;
    while (i < midA.length || j < midB.length) {
      if (i < midA.length && j < midB.length && midA[i] === midB[j]) { push(segments, 'same', midA[i]); i++; j++; }
      else if (j >= midB.length || (i < midA.length && table[i + 1][j] >= table[i][j + 1])) { push(segments, 'del', midA[i]); i++; }
      else { push(segments, 'ins', midB[j]); j++; }
    }
  }
  push(segments, 'same', a.slice(endA).join(''));
  const merged = [];
  for (const s of segments) push(merged, s.type, s.text);
  return merged;
}

/** Long unchanged stretches are cut to `context` characters on the sides that touch a change, so a passage stays a line or two. */
export function compactSegments(segments, context = 28) {
  return segments.map((s, index) => {
    if (s.type !== 'same') return s;
    const chars = Array.from(s.text);
    const first = index === 0, last = index === segments.length - 1;
    if (first && last) return s;
    const keep = first || last ? context : context * 2;
    if (chars.length <= keep + 1) return s;
    if (first) return { type: 'same', text: `…${chars.slice(-context).join('')}` };
    if (last) return { type: 'same', text: `${chars.slice(0, context).join('')}…` };
    return { type: 'same', text: `${chars.slice(0, context).join('')}…${chars.slice(-context).join('')}` };
  });
}

/** The passages that differ between the text the writer started from and the finished text, in document order. */
export function summarizeEdits(before, after) {
  const a = toBlocks(before), b = toBlocks(after);
  const matched = a.length * b.length > 4_000_000 ? [] : matchBlocks(a, b);
  const passages = [];
  const add = (removed, added) => passages.push({ id: passages.length, before: removed, after: added, segments: charDiff(removed, added) });
  let i = 0, j = 0;
  for (const [mi, mj] of [...matched, [a.length, b.length]]) {
    const removed = a.slice(i, mi), added = b.slice(j, mj);
    if (removed.length && removed.length === added.length) removed.forEach((text, k) => add(text, added[k]));
    else if (removed.length || added.length) add(removed.join('\n\n'), added.join('\n\n'));
    i = mi + 1; j = mj + 1;
  }
  return { total: passages.length, passages };
}

/** The next draft to try the adopted judgments on: the first one still on the writer's turn, other than this one, by title. */
export function pickNextDraft(drafts, hereKey) {
  const here = String(hereKey ?? '').replace(/\/$/, '');
  const sameRun = key => `/r/${encodeURIComponent(key)}` === here || `/r/${key}` === here;
  const pick = [...(drafts ?? [])]
    .filter(d => {
      if (d.archived || d.untouched) return false;
      if (d.lifecycle) return d.lifecycle === 'draft';
      return d.waitingOn === 'author' && d.stage !== 'published';
    })
    .sort((x, y) => x.title.localeCompare(y.title, 'ja'))
    .map(d => {
      const mode = defaultSelectionOf(d);
      return { title: d.title, run: activeEditorRuns(d.editorRuns, mode).find(r => !isRunFinished(r, mode)) };
    })
    .find(d => d.run && !sameRun(d.run.key));
  return pick ? { title: pick.title, href: `/r/${encodeURIComponent(pick.run.key)}/` } : null;
}
