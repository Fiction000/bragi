import test from 'node:test';
import assert from 'node:assert/strict';
import { getSchema } from '@tiptap/core';
import { Marked } from 'marked';
import { createMarkdownManager, fileStyle, isEditableMarkdown, markdownExtensions, serializeMarkdown, withFileStyle } from '../src/markdown.mjs';
import { editorDoc } from './editor-doc.mjs';
import { cases, ELEMENTS } from './roundtrip-matrix.mjs';

// The round-trip matrix: each generated file must hold these properties.
// P1 editable as a whole, P2 an unedited save is the file, P3 typing one character changes only that character,
// P4 a saved edit reads back to the same save, P5 the editor's document passes the schema, P6 the editability check
// reads the document the editor holds, P7 an edit elsewhere never touches a protected block, P8 marked (an
// independent reader) renders the edited save as the file plus the typed character, with the same blocks.

const extensions = markdownExtensions();
const manager = createMarkdownManager(extensions);
const schema = getSchema(extensions);
// A reader of its own: the editor's manager adds its tokenizers to marked's shared instance.
const reference = new Marked({ gfm: true });

const TYPED = 'Ж';
// A letter typed into a URL written as text becomes part of the link's address, which marked percent-encodes.
const TYPED_IN_URL = encodeURIComponent(TYPED);
const open = source => editorDoc(manager, schema, source);
const save = (doc, source) => withFileStyle(serializeMarkdown(manager, doc), fileStyle(source));
const html = markdown => reference.parse(markdown.replace(/\r\n/g, '\n'));
const blockKinds = markdown => reference.lexer(markdown.replace(/\r\n/g, '\n')).filter(token => token.type !== 'space').map(token => token.type).join(',');

function textPaths(node, path = [], inCode = false) {
  if (node.type === 'text') return [{ path, code: inCode || (node.marks ?? []).some(mark => mark.type === 'code'), angle: (node.marks ?? []).some(mark => mark.attrs?.autolink === 'angle') }];
  return (node.content ?? []).flatMap((child, index) => textPaths(child, [...path, index], inCode || node.type === 'codeBlock'));
}
const at = (doc, path) => path.reduce((node, index) => node.content[index], doc);
const protectedRaws = node => (node.type === 'protectedBlock' ? [node.attrs.raw] : (node.content ?? []).flatMap(protectedRaws));
const withoutOne = (text, char, expected) => [...text.matchAll(new RegExp(char, 'g'))].some(match => text.slice(0, match.index) + text.slice(match.index + 1) === expected);

function edit(doc, path, change) {
  const copy = structuredClone(doc);
  const parent = at(copy, path.slice(0, -1));
  const index = path.at(-1);
  parent.content.splice(index, 1, ...change(parent.content[index]));
  return schema.nodeFromJSON(copy).toJSON();
}

// The edits applied to each LF case: typing in the middle, at the start and at the end of every text, deleting a
// letter, making two characters bold, and replacing a whole text the way a ⌘K answer does.
function* edits(doc) {
  for (const { path, code, angle } of textPaths(doc)) {
    const node = at(doc, path);
    const chars = [...node.text];
    for (const [where, offset] of [['middle', Math.ceil(chars.length / 2)], ['start', 0], ['end', chars.length]]) {
      yield { kind: 'type', where, path, angle, doc: edit(doc, path, text => [{ ...text, text: [...chars.slice(0, offset), TYPED, ...chars.slice(offset)].join('') }]) };
    }
    const letter = chars.findIndex(char => /[\p{L}\p{N}]/u.test(char));
    if (letter >= 0 && chars.length > 1) yield { kind: 'delete', path, code, char: chars[letter], doc: edit(doc, path, text => [{ ...text, text: [...chars.slice(0, letter), ...chars.slice(letter + 1)].join('') }]) };
    if (!code && chars.length >= 4) {
      const from = Math.floor(chars.length / 2) - 1;
      const bold = { type: 'bold' };
      yield { kind: 'bold', path, doc: edit(doc, path, text => [
        { ...text, text: chars.slice(0, from).join('') },
        { ...text, text: chars.slice(from, from + 2).join(''), marks: [...(text.marks ?? []), bold] },
        { ...text, text: chars.slice(from + 2).join('') },
      ].filter(part => part.text)) };
    }
  }
  const first = textPaths(doc).find(({ code }) => !code);
  if (first) yield { kind: 'replace', path: first.path, doc: edit(doc, first.path, text => [{ ...text, text: '置き換えた文' }]) };
}

const failures = new Map();
const fail = (property, label, detail) => {
  if (!failures.has(property)) failures.set(property, []);
  failures.get(property).push(`${label}: ${detail}`);
};
const counts = { cases: 0, edits: 0, native: 0, protected: 0 };

for (const item of cases()) {
  const { element, container, adjacency, eol, source } = item;
  const label = `${element.id}/${container}/${adjacency}/${eol}`;
  counts.cases++;
  if (!isEditableMarkdown(manager, schema, source)) { fail('P1', label, JSON.stringify(source)); continue; }
  const parsed = schema.nodeFromJSON(manager.parse(source));
  const held = open(source);
  try { held.check(); } catch (error) { fail('P5', label, error.message); }
  if (JSON.stringify(parsed.toJSON()) !== JSON.stringify(held.toJSON())) fail('P6', label, JSON.stringify(source));
  const doc = held.toJSON();
  const saved = save(doc, source);
  if (saved !== source) fail('P2', label, `${JSON.stringify(source)} -> ${JSON.stringify(saved)}`);
  const raws = protectedRaws(doc);
  counts[raws.length ? 'protected' : 'native']++;
  if (container === 'top' && adjacency === 'blank') {
    if (element.native && raws.length) fail('native', label, `kept as written: ${JSON.stringify(raws)}`);
    if (element.protected && !raws.length) fail('protected', label, 'read as rich text');
  }
  if (eol !== 'lf') continue;
  const sourceHtml = html(source);
  for (const change of edits(doc)) {
    counts.edits++;
    const output = save(change.doc, source);
    const where = `${label} ${change.kind}${change.where ? `@${change.where}` : ''} [${change.path}]`;
    const reopened = open(output);
    try { reopened.check(); } catch (error) { fail('P5', where, error.message); }
    if (save(reopened.toJSON(), output) !== output) fail('P4', where, JSON.stringify(output));
    // Saving never joins or splits blocks.
    if (reopened.childCount !== schema.nodeFromJSON(change.doc).childCount) fail('P8', where, `blocks ${schema.nodeFromJSON(change.doc).childCount} -> ${reopened.childCount}: ${JSON.stringify(output)}`);
    for (const raw of raws) if (!output.includes(raw) || !protectedRaws(reopened.toJSON()).includes(raw)) fail('P7', where, JSON.stringify(raw));
    if (change.kind === 'type') {
      // `<address>` can only spell a link whose text is its address: other text keeps the address and is written as
      // `[text](address)`. Every other edit changes only the typed character.
      if (change.where === 'middle' && !change.angle && !withoutOne(output, TYPED, source)) fail('P3', where, JSON.stringify(output));
      if (change.angle && !output.includes(`](${at(doc, change.path).text})`)) fail('P3', where, `address not kept: ${JSON.stringify(output)}`);
      if (html(output).replaceAll(TYPED_IN_URL, '').replaceAll(TYPED, '') !== sourceHtml) fail('P8', where, `${JSON.stringify(output)} renders differently`);
      if (blockKinds(output) !== blockKinds(source)) fail('P8', where, `${JSON.stringify(output)} has other blocks`);
    }
    if (change.kind === 'delete' && !change.code && blockKinds(output) !== blockKinds(source)) fail('P8', where, `${JSON.stringify(output)} has other blocks`);
  }
}

test('the matrix covers every element, container, neighbour and line ending', t => {
  t.diagnostic(`${ELEMENTS.length} elements, ${counts.cases} files (${counts.native} rich text only, ${counts.protected} with a protected block), ${counts.edits} edits`);
  assert.ok(ELEMENTS.length >= 45);
  assert.ok(counts.cases >= 2000, `${counts.cases} cases`);
  assert.ok(counts.edits >= 10000, `${counts.edits} edits`);
});

const PROPERTIES = {
  P1: 'no file is read-only as a whole',
  P2: 'an unedited save is the file byte for byte',
  P3: 'typing one character changes only that character',
  P4: 'a saved edit reads back to the same save',
  P5: 'the editor document passes the schema',
  P6: 'the editability check reads the document the editor holds',
  P7: 'an edit elsewhere never touches a protected block',
  P8: 'marked reads the edited save as the file plus the edit, block for block',
  native: 'the elements the editor reads natively are not kept as written',
  protected: 'the elements kept as written stay protected',
};

for (const [property, name] of Object.entries(PROPERTIES)) {
  test(`${property}: ${name}`, () => {
    const found = failures.get(property) ?? [];
    assert.equal(found.length, 0, `${found.length} failures, first ${Math.min(found.length, 8)}:\n${found.slice(0, 8).join('\n')}`);
  });
}
