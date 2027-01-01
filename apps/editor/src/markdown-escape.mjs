import { boldBoundaries } from './bold-boundary.mjs';

// Text is written with as few backslashes as the file needs. Whether a character really would be read as
// syntax depends on its neighbours, so each paragraph is written plainly first and read back; where it does not
// read back the same, its text nodes are marked `strict` and every markdown character gets its backslash.

export const STRICT = 'strict';
export const IN_CELL = 'inCell';

const PUNCTUATION = /[\p{P}\p{S}]/u;
const SPACE = /^\s?$/u;

// CommonMark flanking: can this run of delimiter characters open or close emphasis between `before` and `after`?
function delimits(char, before, after) {
  const beforeSpace = SPACE.test(before);
  const afterSpace = SPACE.test(after);
  const beforePunct = !beforeSpace && PUNCTUATION.test(before);
  const afterPunct = !afterSpace && PUNCTUATION.test(after);
  const left = !afterSpace && (!afterPunct || beforeSpace || beforePunct);
  const right = !beforeSpace && (!beforePunct || afterSpace || afterPunct);
  if (char === '_') return (left && (!right || beforePunct)) || (right && (!left || afterPunct));
  return left || right;
}

const ENTITY = /^&(#\d+|#x[\da-f]+|[a-z][a-z\d]*);/i;
const ASCII_PUNCTUATION = /[!-/:-@[-`{-~]/;

// `before` and `after` are the characters around the text in its paragraph: '' where the paragraph starts or ends,
// and null where a neighbour of other formatting touches it (what gets written between is not known here).
export function lenientText(text, before = '', after = '', keepPairs = true) {
  const literal = keepPairs && text.includes('**') ? new Set(boldBoundaries(text).flatMap(({ from, to }) => [from, to - 2])) : null;
  const chars = [...text];
  let out = '';
  let runEscaped = false;
  const plainBrackets = wikilinkBrackets(chars, after);
  for (let i = 0, offset = 0; i < chars.length; offset += chars[i].length, i++) {
    const char = chars[i];
    const next = i === chars.length - 1 ? after : chars[i + 1];
    if (char === '*' || char === '_' || char === '~') {
      if (chars[i - 1] === char) { out += runEscaped ? `\\${char}` : char; continue; }
      let end = i;
      while (chars[end + 1] === char) end++;
      const outside = [i === 0 ? before : chars[i - 1], end === chars.length - 1 ? after : chars[end + 1]];
      runEscaped = !literal?.has(offset) && (outside.includes(null) || delimits(char, outside[0], outside[1]));
      out += runEscaped ? `\\${char}` : char;
    } else if (char === '`') out += '\\`';
    else if (char === '\\') out += next === null || next === '' || ASCII_PUNCTUATION.test(next) ? '\\\\' : '\\';
    else if (char === '[' || char === ']') out += plainBrackets.has(i) ? char : `\\${char}`;
    else if (char === '&') out += ENTITY.test(chars.slice(i).join('')) ? '&amp;' : '&';
    else if (char === '<') out += next === null || /^[A-Za-z/!?]$/.test(next) ? '&lt;' : '<';
    else if (char === '>') out += i === 0 && before === '' ? '&gt;' : '>';
    else out += char;
  }
  return out;
}

// The four brackets of each [[title]]: CommonMark reads that as plain text, and notes apps read it as a link.
function wikilinkBrackets(chars, after) {
  const plain = new Set();
  for (let start = 0; start < chars.length - 1; start++) {
    if (chars[start] !== '[' || chars[start + 1] !== '[') continue;
    const end = chars.indexOf(']', start + 2);
    if (end < 0 || chars[end + 1] !== ']') continue;
    const inner = chars.slice(start + 2, end);
    if (!inner.length || inner.includes('[') || inner.includes('\n')) continue;
    const next = end + 2 < chars.length ? chars[end + 2] : after;
    if (next === null || next === '(' || next === '[' || next === ':') continue;
    [start, start + 1, end, end + 1].forEach(index => plain.add(index));
    start = end + 1;
  }
  return plain;
}

export function strictText(text) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/([\\`*_[\]~])/g, '\\$1');
}

// Whether anything on the same line after `content[index]` produces non-whitespace Markdown
// (e.g. a formatted text node like `**bold**`, an inline image, or a footnote reference).
export function lineTailHasNonSpace(content, index) {
  if (!Array.isArray(content)) return false;
  for (let j = index + 1; j < content.length; j++) {
    const sibling = content[j];
    if (sibling.type === 'hardBreak') return false;
    if (sibling.type === 'text') {
      if (sibling.marks?.length && sibling.text.length > 0) return true;
      const nl = sibling.text.indexOf('\n');
      const segment = nl < 0 ? sibling.text : sibling.text.slice(0, nl);
      if (/\S/.test(segment)) return true;
      if (nl >= 0) return false;
      continue;
    }
    return true;
  }
  return false;
}

// Escapes CommonMark block-start markers at the beginning of paragraph lines so plain prose never silently loses
// leading bare `#` / `-` / `+` / `1.` / `---` / `===` / `>` markers (while preserving intentional `# title` headings,
// leaving non-interrupting continuation lines like `2. ...` or bare `+` unescaped, and accounting for trailing
// formatted/inline siblings on the same line via `tailNonSpace`).
export function escapeParagraphLineStarts(text, atLineStart = true, hasLineBefore = false, tailNonSpace = false) {
  if (!text) return text;
  const lines = text.split('\n');
  let changed = false;
  for (let i = 0; i < lines.length; i++) {
    if (i === 0 && !atLineStart) continue;
    const line = lines[i];
    const continuation = i > 0 || hasLineBefore;
    const hasTail = i === lines.length - 1 && tailNonSpace;
    let next = line.replace(/^([ \t]{0,3})>/, '$1\\>');
    if (!hasTail && next === line) {
      next = line
        .replace(/^([ \t]{0,3})(#{1,6}[ \t]*$)/, '$1\\$2')
        .replace(/^([ \t]{0,3})(-(?:[ \t]*-){2,}[ \t]*$)/, '$1\\$2');
    }
    if (continuation) {
      if (next === line) {
        next = hasTail
          ? line
              .replace(/^([ \t]{0,3})([-+][ \t]+)/, '$1\\$2')
              .replace(/^([ \t]{0,3})(1)([.)][ \t]+)/, '$1$2\\$3')
          : line
              .replace(/^([ \t]{0,3})([-+][ \t]+(?:\S|[ \t]))/, '$1\\$2')
              .replace(/^([ \t]{0,3})(1)([.)][ \t]+(?:\S|[ \t]))/, '$1$2\\$3')
              .replace(/^([ \t]{0,3})((?:-+|=+)[ \t]*$)/, '$1\\$2');
      }
    } else if (next === line) {
      next = hasTail
        ? line
            .replace(/^([ \t]{0,3})([-+][ \t]+)/, '$1\\$2')
            .replace(/^([ \t]{0,3})(\d{1,9})([.)][ \t]+)/, '$1$2\\$3')
        : line
            .replace(/^([ \t]{0,3})([-+](?:$|[ \t]+(?:\S|[ \t])))/, '$1\\$2')
            .replace(/^([ \t]{0,3})(\d{1,9})([.)](?:$|[ \t]+(?:\S|[ \t])))/, '$1$2\\$3');
    }
    if (next !== line) {
      lines[i] = next;
      changed = true;
    }
  }
  return changed ? lines.join('\n') : text;
}

// Every character with the formatting it carries: what writing a block and reading it back must preserve.
export function signatureOf(node) {
  if (node.type === 'text') {
    const marks = (node.marks ?? []).flatMap(mark => [`${mark.type}${mark.type === 'link' ? mark.attrs?.href : ''}`, ...(mark.attrs?.wrap ? [/[*_]{2}/.test(mark.attrs.wrap) ? 'bold' : '', /(^|[^*_])[*_]($|[^*_])/.test(mark.attrs.wrap) || /[*_]{3}/.test(mark.attrs.wrap) ? 'italic' : ''].filter(Boolean) : [])]).sort().join(',');
    return [...node.text.replace(/\s/g, '')].map(char => `${char}:${marks} `).join('');
  }
  if (!node.content) return `<${node.type}>`;
  return node.content.map(signatureOf).join('');
}

// Marks the text nodes of a paragraph strict when writing it plainly does not read back as the same text.
export function settleEscapes(content, reread) {
  const differs = content.some((node, i) => node.type === 'text' && !node.strict && lenientDiffers(node, content, i));
  if (!differs) return content;
  const wanted = signatureOf({ content });
  if (signatureOf(reread(content)) === wanted) return content;
  return content.map(node => (node.type === 'text' ? { ...node, [STRICT]: true } : node));
}

// The characters either side of a text node inside its paragraph, null where other formatting or a node touches it.
export function neighbours(content, index) {
  const node = content[index];
  const around = (other, edge) => {
    if (!other) return '';
    if (other.type === 'hardBreak') return '';
    if (other.type !== 'text' || JSON.stringify(other.marks ?? []) !== JSON.stringify(node.marks ?? [])) return null;
    return other.text.at(edge) ?? '';
  };
  return [around(content[index - 1], -1), around(content[index + 1], 0)];
}

function lenientDiffers(node, content, index) {
  const [before, after] = neighbours(content, index);
  return lenientText(node.text, before, after) !== strictText(node.text);
}
