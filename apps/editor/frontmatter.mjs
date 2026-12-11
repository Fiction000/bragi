// Front matter without a schema file: the YAML block at the top of an article is read, its fields typed by what they
// already hold, and written back by replacing only the bytes of the fields that changed. Anything this cannot rewrite
// safely (bad YAML, duplicate keys, anchors, nested values) is shown read-only and left exactly as it was.
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { isAlias, isMap, isPair, isScalar, isSeq, parseDocument } from 'yaml';

const FRONT = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n)+/;
const FRONT_HEAD = /^\uFEFF?---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/;
// A key starts with a letter, digit or underscore, so it can never begin a list item or a `---` line.
const SAFE_KEY = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/;
export const safeKey = key => typeof key === 'string' && SAFE_KEY.test(key) && key !== '__proto__';
const DATE = /^\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:[Zz]|[+-]\d{2}:?\d{2})?)?$/;
const MAX_TEXT = 10000;
const MAX_ITEMS = 200;

export class FrontmatterError extends Error {
  constructor(message, status = 422) { super(message); this.status = status; }
}

/** The YAML block at the top (delimiters and the blank lines after it included) and the rest, byte for byte. */
export function splitFrontmatter(text) {
  const m = FRONT.exec(text);
  return m ? { front: m[0], body: text.slice(m[0].length) } : { front: '', body: text };
}

/**
 * Extracts a normalized non-empty string `title` from leading YAML front matter together with the remaining body,
 * so callers parse and strip the front matter block once.
 */
export function extractFrontmatterTitle(text) {
  const raw = typeof text === 'string' ? text : '';
  const clean = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  if (!clean.startsWith('---')) return { title: null, body: clean };
  const m = FRONT_HEAD.exec(clean);
  if (!m) return { title: null, body: clean };
  const inner = m[1] ?? '';
  const body = clean.slice(m[0].length);
  if (!inner.trim()) return { title: null, body };
  let doc;
  try { doc = parseDocument(inner + '\n', { uniqueKeys: true, prettyErrors: false }); }
  catch { return { title: null, body }; }
  if (doc.errors.length || !isMap(doc.contents)) return { title: null, body };
  const pair = doc.contents.items.find(item => isPair(item) && isScalar(item.key) && item.key.value === 'title');
  if (!pair) return { title: null, body };
  const node = isAlias(pair.value) ? pair.value.resolve(doc) : pair.value;
  if (!isScalar(node) || typeof node.value !== 'string') return { title: null, body };
  const title = node.value.replace(/\s*[\r\n]+\s*/g, ' ').trim();
  return { title: title || null, body };
}

export const frontRevision = front => createHash('sha256').update(front).digest('hex').slice(0, 16);

// The parts of a front block: `---<eol>` + inner + `<eol>---...`. The inner text is parsed with one eol appended, so
// every line, the last included, ends the same way.
function anatomy(front) {
  const m = FRONT.exec(front);
  if (!m || m[0] !== front) return null;
  const bom = front.startsWith('\uFEFF') ? '\uFEFF' : '';
  const rest = bom ? front.slice(1) : front;
  const eol = rest.startsWith('---\r\n') ? '\r\n' : '\n';
  const open = bom + rest.slice(0, rest.indexOf('\n') + 1);
  const inner = m[1];
  return { eol, open, inner, close: front.slice(open.length + inner.length), text: inner + eol };
}

const hasProps = node => Boolean(node?.anchor || node?.tag);
const hasComments = node => Boolean(node?.comment || node?.commentBefore);

function lineOf(text, offset) {
  let n = 1;
  for (let i = 0; i < offset && i < text.length; i++) if (text[i] === '\n') n++;
  return n;
}

function containsAlias(node) {
  if (!node) return false;
  if (isAlias(node)) return true;
  if (isMap(node) || isSeq(node)) return node.items.some(item => (isPair(item) ? containsAlias(item.key) || containsAlias(item.value) : containsAlias(item)));
  return false;
}

// What a value node is, and whether it can be rewritten in place.
function classify(node, hint) {
  if (node == null) return { kind: hint ?? 'string', value: hint === 'list' ? [] : hint === 'boolean' ? false : '', editable: true, empty: true };
  if (containsAlias(node) || hasProps(node)) return { kind: 'complex', editable: false, reason: 'anchor' };
  if (isScalar(node)) {
    // `key: # note` has nowhere to put a value without moving the comment.
    if (node.value === null && hasComments(node)) return { kind: 'complex', editable: false, reason: 'comment' };
    if (node.value === null) return { kind: hint ?? 'string', value: hint === 'list' ? [] : hint === 'boolean' ? false : '', editable: true, empty: true };
    if (node.type === 'BLOCK_LITERAL' || node.type === 'BLOCK_FOLDED') return { kind: 'multiline', value: String(node.value), editable: true };
    if (typeof node.value === 'boolean') return { kind: 'boolean', value: node.value, editable: true };
    if (typeof node.value === 'string' && DATE.test(node.value)) return { kind: 'date', value: node.value, editable: true };
    if (typeof node.value === 'string' || typeof node.value === 'number') return { kind: 'string', value: String(node.value), editable: true };
    return { kind: 'complex', editable: false, reason: 'type' };
  }
  if (isSeq(node)) {
    const plain = node.items.every(item => isScalar(item) && !hasProps(item) && !hasComments(item) && (typeof item.value === 'string' || typeof item.value === 'number') && !String(item.value).includes('\n'));
    if (!plain || hasComments(node)) return { kind: 'complex', editable: false, reason: 'nested' };
    return { kind: 'list', value: node.items.map(item => String(item.value)), editable: true, style: node.flow ? 'flow' : 'block' };
  }
  return { kind: 'complex', editable: false, reason: 'nested' };
}

function parseInner(text) {
  const doc = parseDocument(text, { keepSourceTokens: true, uniqueKeys: true, prettyErrors: false });
  if (doc.errors.length || doc.warnings.length) return { doc, ok: false };
  if (doc.contents !== null && (!isMap(doc.contents) || doc.contents.flow || hasProps(doc.contents))) return { doc, ok: false };
  return { doc, ok: true };
}

/**
 * The fields of a front block. `status` is `none` (no block), `ok`, or `invalid` (unreadable YAML, duplicate keys, or not
 * a mapping: the whole block is read-only). Each field: `{ key, kind, value, editable, lines: [first, last] }`; a complex
 * one carries a `preview` of its source instead of a value.
 */
export function parseFrontmatter(front, { hints = {} } = {}) {
  if (!front) return { status: 'none', fields: [], revision: frontRevision('') };
  const a = anatomy(front);
  if (!a) return { status: 'invalid', fields: [], revision: frontRevision(front) };
  const { doc, ok } = parseInner(a.text);
  if (!ok) return { status: 'invalid', fields: [], revision: frontRevision(front), preview: a.inner.slice(0, 2000) };
  const fields = [];
  for (const pair of doc.contents?.items ?? []) {
    const keyNode = pair.key;
    const key = isScalar(keyNode) ? String(keyNode.value) : '';
    const firstLine = lineOf(a.text, keyNode?.range?.[0] ?? 0) + 1;
    const valueEnd = pair.value?.range?.[1] ?? keyNode?.range?.[1] ?? 0;
    const lastLine = lineOf(a.text, Math.max(valueEnd - 1, keyNode?.range?.[0] ?? 0)) + 1;
    const keyOk = isScalar(keyNode) && keyNode.type === 'PLAIN' && !hasProps(keyNode) && safeKey(key) && atLineStart(a.text, keyNode.range[0]);
    const kind = keyOk ? classify(pair.value, typeof hints[key] === 'string' ? hints[key] : undefined) : { kind: 'complex', editable: false, reason: 'key' };
    const field = { key: key || a.text.slice(keyNode?.range?.[0] ?? 0, keyNode?.range?.[1] ?? 0), ...kind, lines: [firstLine, lastLine] };
    // A block scalar's header comment would not survive a rewrite.
    if (field.kind === 'multiline' && a.text.slice(pair.value.range[0], a.text.indexOf('\n', pair.value.range[0])).includes('#')) Object.assign(field, { editable: false, reason: 'comment' });
    if (!field.editable) field.preview = a.text.slice(pair.value?.range?.[0] ?? valueEnd, valueEnd).trimEnd().slice(0, 400);
    fields.push(field);
  }
  return { status: 'ok', fields, revision: frontRevision(front) };
}

const atLineStart = (text, offset) => offset === 0 || text[offset - 1] === '\n';

// A scalar as YAML text: kept plain when it reads back as the same value, otherwise in the original quotes when they
// can hold it, otherwise double-quoted (JSON's escapes are valid YAML).
function scalarText(value, { style = 'PLAIN', numeric = false, flow = false } = {}) {
  const text = String(value);
  const reads = candidate => {
    const doc = parseDocument(flow ? `[${candidate}]` : `k: ${candidate}`, { prettyErrors: false });
    if (doc.errors.length || doc.warnings.length) return false;
    const node = flow ? doc.contents?.items?.[0] : doc.contents?.items?.[0]?.value;
    if (flow && doc.contents?.items?.length !== 1) return false;
    if (!isScalar(node) || hasComments(node) || (!flow && hasComments(doc.contents.items[0].value))) return false;
    return numeric ? typeof node.value === 'number' && String(node.value) === text : node.value === text;
  };
  if (style === 'PLAIN' && text !== '' && !/[\r\n]/.test(text) && reads(text)) return text;
  if (style === 'QUOTE_SINGLE' && !/[\r\n\t\\\u0000-\u001f\u007f]/.test(text)) return `'${text.replace(/'/g, "''")}'`;
  return JSON.stringify(text);
}

function dominantStyle(items) {
  const styles = items.filter(isScalar).map(item => item.type);
  if (styles.length && styles.every(s => s === 'QUOTE_DOUBLE')) return 'QUOTE_DOUBLE';
  if (styles.length && styles.every(s => s === 'QUOTE_SINGLE')) return 'QUOTE_SINGLE';
  return 'PLAIN';
}

function listItems(node, values, text) {
  const old = isSeq(node) ? node.items : [];
  const style = dominantStyle(old);
  // An item that is still the same value at the same place keeps its own source text.
  return values.map((value, i) => {
    const prev = old[i];
    if (isScalar(prev) && String(prev.value) === value) return text.slice(prev.range[0], prev.range[1]);
    return scalarText(value, { style, flow: true });
  });
}

function blockText(value, kind, indent, eol) {
  const trailing = /\n*$/.exec(value)[0].length;
  const chomp = trailing === 0 ? '-' : trailing === 1 ? '' : '+';
  let lines = value.replace(/\n+$/, '').split('\n');
  // Folded: one line break is written as one empty line, so each break after a line of text gets an extra one.
  if (kind === '>') lines = lines.flatMap((line, i) => (line !== '' && i < lines.length - 1 ? [line, ''] : [line]));
  const indicator = /^[ \t]/.test(lines[0] ?? '') ? String(indent.length) : '';
  const body = lines.map(line => (line ? indent + line : '')).join(eol);
  const keep = chomp === '+' ? eol.repeat(trailing - 1) : '';
  return `${kind}${indicator}${chomp}${eol}${body}${eol}${keep}`;
}

// A block scalar in the original indicator when it reads back as the same text, otherwise literal.
function blockFor(value, kind, indent, eol) {
  for (const k of kind === '>' ? ['>', '|'] : ['|']) {
    const candidate = blockText(value, k, indent, eol);
    const doc = parseDocument(`k: ${candidate}`, { prettyErrors: false });
    if (!doc.errors.length && doc.contents?.items?.[0]?.value?.value === value) return candidate;
  }
  return null;
}

function isSameValue(kind, a, b) {
  if (kind === 'list') return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => x === b[i]);
  return a === b;
}

function checkValue(kind, value) {
  if (kind === 'boolean') return typeof value === 'boolean';
  if (kind === 'list') return Array.isArray(value) && value.length <= MAX_ITEMS && value.every(item => typeof item === 'string' && item.length <= 500 && !/[\r\n]/.test(item));
  if (typeof value !== 'string' || value.length > MAX_TEXT) return false;
  if (kind === 'date') return value === '' || DATE.test(value);
  if (kind === 'string') return !/[\r\n]/.test(value);
  return kind === 'multiline';
}

const kindOfValue = value => (typeof value === 'boolean' ? 'boolean' : Array.isArray(value) ? 'list' : typeof value === 'string' && value.includes('\n') ? 'multiline' : 'string');

// The new source text for one value, and the span it replaces in the parsed inner text.
function replacement(text, pair, field, value, eol) {
  const node = pair.value;
  const colon = text.indexOf(':', pair.key.range[1]);
  if (field.empty) {
    const end = Math.max(node?.range?.[1] ?? colon + 1, colon + 1);
    return { start: colon + 1, end, text: ' ' + newValueText(value, eol) + (text.slice(colon + 1, end).endsWith('\n') ? eol : '') };
  }
  const [start, end] = node.range;
  const endsLine = text.slice(start, end).endsWith('\n');
  const tail = endsLine ? eol : '';
  if (field.kind === 'boolean') return { start, end, text: String(value) + tail };
  if (field.kind === 'string' || field.kind === 'date') return { start, end, text: scalarText(value, { style: node.type, numeric: typeof node.value === 'number' && !Number.isNaN(Number(value)) }) + tail };
  if (field.kind === 'multiline') {
    const header = text.slice(start, text.indexOf('\n', start)).replace(/\r$/, '');
    const firstContent = /\n([ \t]+)\S/.exec(text.slice(start, end));
    const indent = firstContent ? firstContent[1] : ' '.repeat(keyIndent(text, pair) + 2);
    const block = blockFor(value, header[0], indent, eol);
    return { start, end, text: block ?? JSON.stringify(value) + tail };
  }
  // A list: a flow list stays flow; a block list stays block unless it becomes empty.
  const items = listItems(node, value, text);
  if (node.flow || items.length === 0) {
    const flow = `[${items.join(', ')}]`;
    return node.flow ? { start, end, text: flow + tail } : { start: colon + 1, end, text: ' ' + flow + tail };
  }
  const indent = text.slice(text.lastIndexOf('\n', start - 1) + 1, start);
  return { start, end, text: items.map(item => `- ${item}`).join(eol + indent) + tail };
}

const keyIndent = (text, pair) => pair.key.range[0] - (text.lastIndexOf('\n', pair.key.range[0] - 1) + 1);

// A multiline value is always a block scalar, an empty one too, so it reads back as multiline.
function newValueText(value, eol, kind) {
  if (typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return `[${value.map(v => scalarText(v, { flow: true })).join(', ')}]`;
  if (kind === 'multiline' && value === '') return '|-';
  if (kind === 'multiline' || value.includes('\n')) return (blockFor(value, '|', '  ', eol) ?? JSON.stringify(value) + eol).slice(0, -eol.length);
  return value === '' ? '""' : scalarText(value);
}

// The span a whole pair takes: from the start of its key line to the end of its last value line.
function pairSpan(text, pair) {
  const start = text.lastIndexOf('\n', pair.key.range[0] - 1) + 1;
  const end = Math.max(pair.value?.range?.[1] ?? 0, pair.key.range[1]);
  const lineEnd = text.slice(0, end).endsWith('\n') ? end : text.indexOf('\n', end) + 1;
  return { start, end: lineEnd || text.length };
}

const toJS = value => JSON.stringify(value === undefined ? null : value);

/**
 * Applies `{ set, add, remove }` to a front block (or to none, which `add` creates). Returns the new block, or the
 * original string itself when nothing changes. Throws FrontmatterError when a change cannot be made safely; the result
 * is always parsed again and every untouched field compared before it is returned.
 */
export function patchFrontmatter(originalFront, changes = {}, { eolHint = '\n' } = {}) {
  const set = changes.set ?? {}, add = changes.add ?? [], remove = changes.remove ?? [];
  if (typeof set !== 'object' || Array.isArray(set) || !Array.isArray(add) || !Array.isArray(remove)) throw new FrontmatterError('Invalid changes', 400);
  for (const key of [...Object.keys(set), ...add.map(item => item?.key), ...remove]) if (!safeKey(key)) throw new FrontmatterError('Invalid key', 400);
  if (!Object.keys(set).length && !add.length && !remove.length) return originalFront;

  let a = originalFront ? anatomy(originalFront) : null;
  if (originalFront && !a) throw new FrontmatterError('Front matter is read-only', 409);
  const parsed = originalFront ? parseFrontmatter(originalFront) : { status: 'none', fields: [] };
  if (parsed.status === 'invalid') throw new FrontmatterError('Front matter is read-only', 409);
  const fields = new Map(parsed.fields.map(field => [field.key, field]));

  const edits = [];
  for (const [key, value] of Object.entries(set)) {
    const field = fields.get(key);
    if (!field) throw new FrontmatterError(`Unknown key ${key}`, 409);
    if (!field.editable) throw new FrontmatterError(`${key} is read-only`, 409);
    const kind = field.empty ? kindOfValue(value) : field.kind;
    if (!checkValue(kind, value)) throw new FrontmatterError(`Invalid value for ${key}`, 400);
    if (field.empty ? value === '' || (Array.isArray(value) && value.length === 0) : isSameValue(field.kind, field.value, value)) continue;
    edits.push({ key, field: { ...field, kind }, value });
  }
  const removals = [];
  for (const key of new Set(remove)) {
    const field = fields.get(key);
    if (!field) continue;
    if (!field.editable) throw new FrontmatterError(`${key} is read-only`, 409);
    if (Object.hasOwn(set, key)) throw new FrontmatterError(`${key} is both set and removed`, 400);
    removals.push(key);
  }
  const additions = [];
  for (const item of add) {
    if (fields.has(item.key) || additions.some(x => x.key === item.key)) throw new FrontmatterError(`${item.key} already exists`, 409);
    if (!['boolean', 'date', 'list', 'string', 'multiline'].includes(item.kind) || !checkValue(item.kind, item.value)) throw new FrontmatterError(`Invalid value for ${item.key}`, 400);
    additions.push(item);
  }
  if (!edits.length && !removals.length && !additions.length) return originalFront;

  if (!a) a = { eol: eolHint, open: `---${eolHint}`, inner: '', close: `${eolHint}---${eolHint}${eolHint}`, text: '' };
  let text = a.text;
  const doc = text ? parseInner(text).doc : null;
  // Only a scalar key can be named by a change; a collection key would stringify to a name it does not have.
  const pairs = new Map((doc?.contents?.items ?? []).filter(pair => isScalar(pair.key)).map(pair => [String(pair.key.value), pair]));
  const spans = [
    ...edits.map(({ key, field, value }) => replacement(text, pairs.get(key), field, value, a.eol)),
    ...removals.map(key => ({ ...pairSpan(text, pairs.get(key)), text: '' })),
  ].sort((x, y) => y.start - x.start);
  for (let i = 1; i < spans.length; i++) if (spans[i].end > spans[i - 1].start) throw new FrontmatterError('Overlapping changes', 409);
  for (const span of spans) text = text.slice(0, span.start) + span.text + text.slice(span.end);
  for (const item of additions) {
    text += `${item.key}: ${newValueText(item.value, a.eol, item.kind)}${a.eol}`;
  }
  const inner = text.endsWith(a.eol) ? text.slice(0, -a.eol.length) : text;
  const next = a.open + inner + a.close;
  verify(originalFront, next, { edits, removals, additions });
  return next;
}

// The patched block must split the same way, parse, and hold exactly the intended values.
function verify(originalFront, next, { edits, removals, additions }) {
  if (splitFrontmatter(next + 'x').front !== next) throw new FrontmatterError('The change would break the front matter delimiters');
  const b = anatomy(next);
  const after = b && parseInner(b.text);
  if (!after?.ok) throw new FrontmatterError('The change would not be valid YAML');
  const own = value => new Map(Object.entries(value ?? {}));
  const before = originalFront ? own(parseInner(anatomy(originalFront).text).doc.toJS()) : new Map();
  const now = own(after.doc.toJS());
  const expected = new Map(before);
  for (const { key, value } of edits) expected.set(key, value);
  for (const key of removals) expected.delete(key);
  for (const { key, value } of additions) expected.set(key, value);
  for (const key of new Set([...expected.keys(), ...now.keys()])) {
    const want = expected.get(key), got = now.get(key);
    const changed = edits.some(e => e.key === key) || additions.some(x => x.key === key);
    // An edited number field keeps reading as a number; the writer sees and sends its text.
    const same = changed && typeof got === 'number' ? String(got) === want : changed && Array.isArray(want) && Array.isArray(got) ? got.length === want.length && got.every((x, i) => String(x) === want[i]) : toJS(got) === toJS(want);
    if (!same || expected.has(key) !== now.has(key)) throw new FrontmatterError(`The change would alter ${key}`);
  }
}

/**
 * Reads the heads of up to `limit` Markdown files (relative to `root`) and counts which front matter keys they use, what
 * kind each holds, and the values their lists use most (for suggestions). Read-only.
 */
export async function inferWorkspaceSchema(root, files, { limit = 40, headBytes = 16384 } = {}) {
  const keys = new Map(), values = new Map();
  let sampled = 0;
  const markdown = files.filter(file => /\.(md|markdown|mdx)$/i.test(file));
  // Spread over the whole list, so one folder does not decide what the workspace uses.
  const step = Math.max(1, markdown.length / limit);
  const sample = Array.from({ length: Math.min(limit, markdown.length) }, (_, i) => markdown[Math.floor(i * step)]);
  for (const rel of sample) {
    let head = '';
    let handle;
    try {
      handle = await fs.open(path.join(root, rel), 'r');
      const { bytesRead, buffer } = await handle.read(Buffer.alloc(headBytes), 0, headBytes, 0);
      head = buffer.subarray(0, bytesRead).toString('utf8');
    } catch { continue; } finally { await handle?.close(); }
    sampled++;
    const parsed = parseFrontmatter(splitFrontmatter(head).front);
    for (const field of parsed.fields) {
      if (!safeKey(field.key) || !field.editable && field.reason === 'key') continue;
      const entry = keys.get(field.key) ?? { key: field.key, count: 0, kinds: {} };
      entry.count++;
      if (!field.empty) entry.kinds[field.kind] = (entry.kinds[field.kind] ?? 0) + 1;
      keys.set(field.key, entry);
      if (field.kind === 'list' && Array.isArray(field.value)) {
        const counts = values.get(field.key) ?? new Map();
        for (const item of field.value) if (item.trim()) counts.set(item, (counts.get(item) ?? 0) + 1);
        values.set(field.key, counts);
      }
    }
  }
  const kindOf = kinds => Object.entries(kinds).sort((x, y) => y[1] - x[1])[0]?.[0] ?? 'string';
  return {
    sampled,
    keys: [...keys.values()].map(({ key, count, kinds }) => ({ key, count, kind: kindOf(kinds) })).filter(entry => entry.kind !== 'complex').sort((x, y) => y.count - x.count || x.key.localeCompare(y.key)).slice(0, 24),
    values: Object.fromEntries([...values].map(([key, counts]) => [key, [...counts].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0])).slice(0, 40).map(([value]) => value)])),
  };
}
