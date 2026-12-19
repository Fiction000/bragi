// What the completion screen says about the edit: the passages that changed (as word/token-level diffs) and the draft
// the writer should try the new judgments on next. Pure functions, so the screen only renders what they return.
import { activeEditorRuns, defaultSelectionOf, isRunFinished } from './run-selection.mjs';

const BLOCK_BREAK = /\n\s*\n/;
const LCS_LIMIT = 250_000;
const CJK_RE = /[\u3000-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uff00-\uffef]/;
const FALLBACK_TOKEN_RE = /\s+|[A-Za-z0-9_'-]+|[^\sA-Za-z0-9_'-]/gu;
const ASCII_WORD_CHAR = /[A-Za-z0-9_'-]/;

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

/** Infer manuscript language from the text itself (never UI locale) so English/Japanese tokenize naturally. */
function inferLang(before, after) {
  return CJK_RE.test(before) || CJK_RE.test(after) ? 'ja' : 'en';
}

/** Tokenize text into word/punctuation/whitespace tokens using Intl.Segmenter with regex fallback (never raw EN chars). */
function tokenize(text, lang) {
  if (!text) return [];
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    const seg = new Intl.Segmenter(lang, { granularity: 'word' });
    const out = [];
    for (const part of seg.segment(text)) out.push(part.segment);
    return out;
  }
  return text.match(FALLBACK_TOKEN_RE) ?? Array.from(text);
}

/** Word/token-level diff of two strings: [{ type: 'same' | 'del' | 'ins', text }].
 *  Merges changes separated only by whitespace into one del -> ins run while preserving exact reconstruction of both sides. */
export function tokenDiff(before, after, lang) {
  const sBefore = String(before ?? ''), sAfter = String(after ?? '');
  if (sBefore === sAfter) return sBefore ? [{ type: 'same', text: sBefore }] : [];
  const effectiveLang = lang || inferLang(sBefore, sAfter);
  const a = tokenize(sBefore, effectiveLang), b = tokenize(sAfter, effectiveLang);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length, endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const midA = a.slice(start, endA), midB = b.slice(start, endB);
  const ops = [];
  if (start > 0) ops.push(['same', a.slice(0, start).join('')]);
  if (midA.length * midB.length > LCS_LIMIT) {
    if (midA.length) ops.push(['del', midA.join('')]);
    if (midB.length) ops.push(['ins', midB.join('')]);
  } else {
    const table = Array.from({ length: midA.length + 1 }, () => new Uint16Array(midB.length + 1));
    for (let i = midA.length - 1; i >= 0; i--) for (let j = midB.length - 1; j >= 0; j--) table[i][j] = midA[i] === midB[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    let i = 0, j = 0;
    while (i < midA.length || j < midB.length) {
      if (i < midA.length && j < midB.length && midA[i] === midB[j]) { ops.push(['same', midA[i]]); i++; j++; }
      else if (j >= midB.length || (i < midA.length && table[i + 1][j] >= table[i][j + 1])) { ops.push(['del', midA[i++]]); }
      else { ops.push(['ins', midB[j++]]); }
    }
  }
  if (endA < a.length) ops.push(['same', a.slice(endA).join('')]);

  // Merge adjacent edits separated only by whitespace so a phrase replacement reads as one del -> ins pair.
  const out = [];
  let k = 0;
  while (k < ops.length) {
    if (ops[k][0] === 'same') {
      push(out, 'same', ops[k][1]);
      k++;
      continue;
    }
    let del = '', ins = '';
    while (k < ops.length) {
      const [type, text] = ops[k];
      if (type === 'del') del += text;
      else if (type === 'ins') ins += text;
      else if (/^\s+$/.test(text) && k + 1 < ops.length && ops[k + 1][0] !== 'same') { del += text; ins += text; }
      else break;
      k++;
    }
    // Hoist any shared leading/trailing whitespace back into `same` so spaces stay outside diff highlights
    // without distorting reconstruction of either side.
    if (del && ins) {
      let lead = 0;
      while (lead < del.length && lead < ins.length && /\s/.test(del[lead]) && del[lead] === ins[lead]) lead++;
      if (lead > 0) {
        push(out, 'same', del.slice(0, lead));
        del = del.slice(lead);
        ins = ins.slice(lead);
      }
      let trail = 0;
      while (trail < del.length && trail < ins.length && /\s/.test(del[del.length - 1 - trail]) && del[del.length - 1 - trail] === ins[ins.length - 1 - trail]) trail++;
      const trailText = trail > 0 ? del.slice(del.length - trail) : '';
      if (trail > 0) {
        del = del.slice(0, del.length - trail);
        ins = ins.slice(0, ins.length - trail);
      }
      push(out, 'del', del);
      push(out, 'ins', ins);
      push(out, 'same', trailText);
    } else {
      push(out, 'del', del);
      push(out, 'ins', ins);
    }
  }
  return out;
}

/** Kept under the historical name so every existing caller and test receives word/token-level diffs. */
export const charDiff = tokenDiff;

function trimLeadingContext(chars, context) {
  let start = chars.length - context;
  // If the cut lands in the middle of an ASCII word, advance to the start of the next whole word.
  if (start > 0 && ASCII_WORD_CHAR.test(chars[start - 1]) && ASCII_WORD_CHAR.test(chars[start])) {
    let next = start;
    while (next < chars.length && ASCII_WORD_CHAR.test(chars[next])) next++;
    while (next < chars.length && /\s/.test(chars[next])) next++;
    if (next < chars.length) start = next;
  }
  // Never start immediately after ellipsis with whitespace if words follow.
  while (start < chars.length && /\s/.test(chars[start])) start++;
  return chars.slice(start).join('');
}

function trimTrailingContext(chars, context) {
  let end = context;
  // If the cut lands in the middle of an ASCII word, step back to the end of the previous word.
  if (end < chars.length && ASCII_WORD_CHAR.test(chars[end - 1]) && ASCII_WORD_CHAR.test(chars[end])) {
    let prev = end;
    while (prev > 0 && ASCII_WORD_CHAR.test(chars[prev - 1])) prev--;
    while (prev > 0 && /\s/.test(chars[prev - 1])) prev--;
    if (prev > 0) end = prev;
  }
  while (end > 0 && /\s/.test(chars[end - 1])) end--;
  return chars.slice(0, end).join('');
}

/** Long unchanged stretches are cut to `context` characters on the sides that touch a change, aligned to word boundaries. */
export function compactSegments(segments, context = 28) {
  return segments.map((s, index) => {
    if (s.type !== 'same') return s;
    const chars = Array.from(s.text);
    const first = index === 0, last = index === segments.length - 1;
    if (first && last) return s;
    const keep = first || last ? context : context * 2;
    if (chars.length <= keep + 1) return s;
    if (first) return { type: 'same', text: `…${trimLeadingContext(chars, context)}` };
    if (last) return { type: 'same', text: `${trimTrailingContext(chars, context)}…` };
    return { type: 'same', text: `${trimTrailingContext(chars, context)}…${trimLeadingContext(chars, context)}` };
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
