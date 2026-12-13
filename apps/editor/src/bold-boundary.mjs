// Only plain pairs. A word against punctuation prevents that end of ** from
// flanking the contents. Offsets are UTF-16, like ProseMirror positions.
export function boldBoundaries(text) {
  const spans = [];
  if (!text.includes('**')) return spans;
  for (const match of text.matchAll(/(?<![\\*])\*\*(?!\s)([^*`\n\\]+?)(?<!\s)\*\*(?!\*)/gu)) {
    const from = match.index, to = from + match[0].length;
    const inner = match[1];
    const left = /^[\p{P}\p{S}]/u.test(inner) && /[^\s\p{P}\p{S}]$/u.test(text.slice(0, from));
    const right = /[\p{P}\p{S}]$/u.test(inner) && /^[^\s\p{P}\p{S}]/u.test(text.slice(to));
    if (left || right) spans.push({ from, to, inner, left, right });
  }
  return spans;
}

function visibleText(tokens) {
  return tokens.map(({ type, raw, tokens }) => {
    if (type === 'text') return raw;
    if (type === 'strong') return raw.slice(0, 2) + visibleText(tokens) + raw.slice(-2);
    return '`'.repeat(raw.length);
  }).join('');
}

// With two bad pairs, marked can pair the middle stars and bold the words
// between them. Retokenize with only the ambiguous delimiters escaped.
export function literalBoldPairs(token, helpers) {
  if (!token.text?.includes('**')) return token;
  const text = token.text;
  const visible = visibleText(token.tokens);
  if (visible.length !== text.length) return token;
  const spans = boldBoundaries(visible);
  if (!spans.length) return token;
  let source = '', cursor = 0;
  for (const { from, to, inner } of spans) {
    source += text.slice(cursor, from) + '\\*\\*' + inner + '\\*\\*';
    cursor = to;
  }
  return { ...token, tokens: helpers.tokenizeInline(source + text.slice(cursor)) };
}
