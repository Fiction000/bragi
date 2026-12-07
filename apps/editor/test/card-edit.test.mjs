import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getSchema } from '@tiptap/core';
import { EditorState, TextSelection } from '@tiptap/pm/state';
import { createMarkdownManager, markdownExtensions, serializeMarkdown } from '../src/markdown.mjs';
import { buildMultiTransaction, inlineMultiRange } from '../src/inline-request.mjs';
import { cardEditKey, editedReplacements } from '../src/card-edit.mjs';

const extensions = markdownExtensions();
const manager = createMarkdownManager(extensions);
const schema = getSchema(extensions);
const serialize = content => serializeMarkdown(manager, { type: 'doc', content: [{ type: 'paragraph', content }] }).trim();
const key = (key, extra = {}) => ({ key, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, isComposing: false, keyCode: 0, ...extra });

test('a card edit box: Enter is a newline, ⌘Enter or Ctrl+Enter takes it, Escape closes it, and nothing acts while an IME converts', () => {
  assert.equal(cardEditKey(key('Enter')), null);
  assert.equal(cardEditKey(key('Enter', { shiftKey: true })), null);
  assert.equal(cardEditKey(key('Enter', { metaKey: true })), 'accept');
  assert.equal(cardEditKey(key('Enter', { ctrlKey: true })), 'accept');
  assert.equal(cardEditKey(key('Escape')), 'close');
  assert.equal(cardEditKey(key('z', { metaKey: true })), null, 'undo is the box\'s own');
  for (const composing of [{ isComposing: true }, { keyCode: 229 }]) {
    assert.equal(cardEditKey(key('Enter', { metaKey: true, ...composing })), null);
    assert.equal(cardEditKey(key('Escape', composing)), null);
  }
});

test('edited ⌘K rows: inline Markdown becomes the replacement, an empty row removes its span, and block syntax is refused by row', () => {
  const ok = editedReplacements(manager, schema, ['短く **言い切る**。', '', 'リンクは [ここ](https://example.com)。']);
  assert.ok('content' in ok);
  assert.equal(ok.content[1], null);
  assert.equal(serialize(ok.content[0]), '短く **言い切る**。');
  assert.equal(serialize(ok.content[2]), 'リンクは [ここ](https://example.com)。');
  assert.deepEqual(editedReplacements(manager, schema, ['# 見出し', 'ふつうの文。', '二つ\n\nの段落', '- 箇条']), { invalid: [0, 2, 3] });
});

test('edited ⌘K rows go into the text as one transaction through the same path as the agent\'s answer', () => {
  const md = '# T\n\n一つ目の段落の文。\n\n二つ目の段落の文。\n\n三つ目。\n';
  let doc = schema.nodeFromJSON(manager.parse(md));
  const find = needle => { let at = -1; doc.descendants((node, pos) => { if (at < 0 && node.isText && node.text.includes(needle)) at = pos + node.text.indexOf(needle); }); return at; };
  const state = EditorState.create({ schema, doc, selection: TextSelection.create(doc, find('一つ目'), find('二つ目の段落の文。') + '二つ目の段落の文。'.length) });
  const range = inlineMultiRange(state, serialize);
  assert.equal(range.spans.length, 2);
  const edited = editedReplacements(manager, schema, ['一つ目を *書き手が* 直した。', '二つ目も直した。']);
  const tr = buildMultiTransaction(state, range.spans, edited.content, serialize);
  assert.equal(tr.steps.length, 2);
  doc = state.apply(tr).doc;
  assert.equal(serializeMarkdown(manager, doc.toJSON()), '# T\n\n一つ目を *書き手が* 直した。\n\n二つ目も直した。\n\n三つ目。');
});
