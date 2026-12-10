// Unfilled slots an author or an agent left in the text: lenticular-bracket slots (U+3010 ... U+3011) of two or more
// characters, and tortoise-shell notes (U+3014 ... U+3015) that say they still need writing, with the same words the
// drafts list counts as open in @wle/core's findPlaceholders.
const BRACKET = /\u3010[^\u3011\n]{2,}\u3011/g;
const NOTE = /\u3014([^\u3015\n]{1,200})\u3015/g;
const OPEN = /(要確認|要入力|未記入|TBD|TODO)/i;

export function findPlaceholders(markdown) {
  const found = [...markdown.matchAll(BRACKET)].map(m => m[0]);
  for (const m of markdown.matchAll(NOTE)) if (OPEN.test(m[1])) found.push(m[0]);
  return found;
}
