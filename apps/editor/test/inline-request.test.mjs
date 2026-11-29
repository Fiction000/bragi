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
  assert.deepEqual(locateInlineQuote(editor.state.doc, range.quote, range.occurrence, range.context_before, range.context_after), { from: 9, to: 15 });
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

test('context boundaries reject quote extensions and ambiguous duplicates', () => {
  const endQuote = editorWith([plain('phrase')], 1).state.doc;
  assert.deepEqual(locateInlineQuote(endQuote, 'phrase', 1, '', ''), { from: 1, to: 7 });
  assert.equal(locateInlineQuote(editorWith([plain('phrases')], 1).state.doc, 'phrase', 1, '', ''), null);
  assert.equal(locateInlineQuote(editorWith([plain('unphrase')], 3).state.doc, 'phrase', 1, '', ''), null);
  const duplicate = schema.node('doc', null, [plain('phrase'), plain('phrase')]);
  assert.equal(locateInlineQuote(duplicate, 'phrase', 1, '', ''), null);
});

test('context locates the unique quote in an unmarked paragraph only', () => {
  const first = plain('Before target after');
  const marked = schema.node('paragraph', null, [schema.text('Before target after', [schema.mark('strong')])]);
  const second = plain('Other target end');
  const doc = schema.node('doc', null, [first, marked, second]);
  assert.deepEqual(locateInlineQuote(doc, 'target', 1, 'Before ', ' after'), { from: 8, to: 14 });
  assert.equal(locateInlineQuote(doc, 'target', 1, '', ' end'), null);
});

test('a whole short paragraph is not ambiguous just because another paragraph contains it', () => {
  const editor = editorWith([plain('short'), plain('a short story')], 2);
  const range = inlineRequestRange(editor);
  assert.equal(range.error, undefined);
  assert.equal(range.quote, 'short');
  assert.equal(range.occurrence, 1);
  assert.deepEqual(locateInlineQuote(editor.state.doc, range.quote, range.occurrence, range.context_before, range.context_after), { from: range.from, to: range.to });
});
