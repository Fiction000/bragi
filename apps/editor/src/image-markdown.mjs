// Markdown for an image, with no editor code: the server and the desktop bundle read this file without TipTap.

const escapeAlt = text => String(text ?? '').replace(/\\/g, '\\\\').replace(/([[\]])/g, '\\$1');
const escapeTitle = text => String(text).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
const balanced = src => { let depth = 0; for (const char of src) { if (char === '(') depth++; else if (char === ')' && --depth < 0) return false; } return depth === 0; };
const destination = src => (src && (/\s/.test(src) || !balanced(src)) ? `<${src}>` : src);

/** `![alt](src =300x "title")`, written the way the editor saves it; the width is Zenn's and only there when the file had one. */
export function renderImageMarkdown(attrs) {
  const alt = escapeAlt(attrs.alt);
  const size = attrs.size ? ` =${attrs.size}` : '';
  const title = attrs.title ? ` "${escapeTitle(attrs.title)}"` : '';
  return `![${alt}](${destination(String(attrs.src ?? ''))}${size}${title})`;
}

/** How many times `needle` appears in `text`, counting overlapping places. */
export function countOccurrences(text, needle) {
  if (!needle) return 0;
  let count = 0;
  for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + 1)) count++;
  return count;
}
