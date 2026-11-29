import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Schema } from '@tiptap/pm/model';
import { EditorState, TextSelection } from '@tiptap/pm/state';
import { inlineRequestRange, locateInlineQuote } from '../src/inline-request.mjs';

const schema = new Schema({ nodes: { doc: { content: 'block+' }, paragraph: { content: 'inline*', group: 'block' }, text: { group: 'inline' }, hardBreak: { inline: true, group: 'inline', selectable: false } }, marks: { strong: {} } });
function editorWith(blocks, from, to = from) {
  const doc = schema.node('doc', null, blocks);
  const state = EditorState.create({ schema, doc, selection: TextSelection.create(doc, from, to) });
  return { state };
}
const plain = text => schema.node('paragraph', null, schema.text(text));

test('selection request captures only the paragraph text and bounded in-paragraph context', () => {
  const editor = editorWith([plain('outside target after'), plain('secret outside')], 9, 15);
  const range = inlineRequestRange(editor);
  assert.equal(range.quote, 'target');
  assert.equal(range.context_before, 'outside ');
  assert.equal(range.context_after, ' after');
  assert.equal(range.occurrence, 1);
  assert.deepEqual(locateInlineQuote(editor.state.doc, range.quote, range.occurrence), { from: 9, to: 15 });
});

test('cursor request targets the full plain paragraph, while marks, hard breaks, and cross-paragraph selections fail', () => {
  const cursor = editorWith([plain('plain paragraph')], 4);
  assert.equal(inlineRequestRange(cursor).quote, 'plain paragraph');
  const marked = schema.node('paragraph', null, [schema.text('bold', [schema.mark('strong')])]);
  assert.match(inlineRequestRange(editorWith([marked], 2)).error, /段落内の装飾なし/);
  const broken = schema.node('paragraph', null, [schema.text('first'), schema.node('hardBreak'), schema.text('second')]);
  assert.match(inlineRequestRange(editorWith([broken], 2)).error, /段落内の装飾なし/);
  const cross = editorWith([plain('first'), plain('second')], 2, 10);
  assert.match(inlineRequestRange(cross).error, /段落内の装飾なし/);
});

test('identical paragraph contexts are rejected as ambiguous, and whitespace-only quotes fail', () => {
  const duplicate = editorWith([plain('Before phrase after'), plain('Before phrase after')], 8, 14);
  assert.match(inlineRequestRange(duplicate).error, /一意に/);
  const whitespace = editorWith([plain('   only whitespace   ')], 1, 4);
  assert.match(inlineRequestRange(whitespace).error, /段落内の装飾なし/);
});

test('same quote occurrences are located in order without reading text from marked paragraphs', () => {
  const doc = schema.node('doc', null, [plain('target'), schema.node('paragraph', null, [schema.text('target', [schema.mark('strong')])]), plain('target')]);
  assert.deepEqual(locateInlineQuote(doc, 'target', 1), { from: 1, to: 7 });
  assert.deepEqual(locateInlineQuote(doc, 'target', 2), { from: 17, to: 23 });
  assert.equal(locateInlineQuote(doc, 'target', 3), null);
});
