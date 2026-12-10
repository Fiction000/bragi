// Unfilled slots an author or an agent left in the text: lenticular-bracket slots (U+3010 ... U+3011) of two or more
// characters, and tortoise-shell notes (U+3014 ... U+3015) that say they still need writing, with the same words the
// drafts list counts as open in @wle/core's findPlaceholders. Code (fenced blocks, inline spans) and front matter are not
// prose: a bracketed slot in a prompt example is not a slot to fill.
import { codeRanges } from './search-replace.mjs';

const BRACKET = /\u3010[^\u3011\n]{2,}\u3011/g;
const NOTE = /\u3014([^\u3015\n]{1,200})\u3015/g;
const OPEN = /(要確認|要入力|未記入|TBD|TODO)/i;

export function findPlaceholders(markdown) {
  const code = codeRanges(markdown);
  const prose = m => !code.some(([a, b]) => m.index < b && m.index + m[0].length > a);
  const found = [...markdown.matchAll(BRACKET)].filter(prose).map(m => m[0]);
  for (const m of markdown.matchAll(NOTE)) if (prose(m) && OPEN.test(m[1])) found.push(m[0]);
  return found;
}

// The first few slots by name, then how many more, so the count and the list always agree.
export function placeholderItems(found, more, shown = 3) {
  const items = found.slice(0, shown);
  if (found.length > shown) items.push(more(found.length - shown));
  return items.join(' / ');
}
