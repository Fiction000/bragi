import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getSchema } from '@tiptap/core';
import { EditorState, TextSelection } from '@tiptap/pm/state';
import { history, undo } from '@tiptap/pm/history';
import { parseEditResult, parseMultiEditResult } from '../edits.mjs';
import { createMarkdownManager, markdownExtensions, serializeMarkdown } from '../src/markdown.mjs';
import { buildMultiTransaction, deleteInlineRange, inlineAnswer, inlineMultiRange, inlineTargetPlugin, parseReplacementContent } from '../src/inline-request.mjs';
import { agentErrorText } from '../src/agent-error.ts';

const json = value => JSON.stringify(value);
const QUOTE = 'ネイティブの発音では、「キャット」というよりは「キャッ」と聞こえる場合が多いはず。これが英語の聞き取りの難しいポイントの一つでもあります。';

test('a single-span deletion answer (empty replacement) is a valid proposal', () => {
  const parsed = parseEditResult(json({ quote: QUOTE, replacement: '', rationale: '文脈から外れるため削除をおすすめします' }), QUOTE);
  assert.deepEqual(parsed, { valid: true, quote: QUOTE, replacement: '', rationale: '文脈から外れるため削除をおすすめします' });
});

test('a keep-as-is answer returns the quote unchanged and needs advice in the rationale', () => {
  assert.equal(parseEditResult(json({ quote: QUOTE, replacement: QUOTE, rationale: '前後の流れを補っているので残してよいです' }), QUOTE).valid, true);
  assert.equal(parseEditResult(json({ quote: QUOTE, replacement: QUOTE, rationale: '  ' }), QUOTE).valid, false);
});

test('fenced or lightly wrapped JSON is read, while non-JSON and contract breaks still fail', () => {
  const body = json({ quote: 'phrase', replacement: 'word', rationale: 'r' });
  for (const output of ['```json\n' + body + '\n```', '\n  ' + body + '\n', 'Here is the edit:\n' + body, '```\n' + body + '\n```\n']) assert.equal(parseEditResult(output, 'phrase').valid, true, output);
  assert.equal(parseEditResult('not json', 'phrase').reason, '回答をJSONとして読めません');
  assert.equal(parseEditResult('{"quote":', 'phrase').valid, false);
  for (const bad of [{ quote: 'other', replacement: 'word', rationale: 'r' }, { quote: 'phrase', replacement: '**word**', rationale: 'r' }, { quote: 'phrase', replacement: 'a\nb', rationale: 'r' }, { quote: 'phrase', replacement: '   ', rationale: 'r' }, { quote: 'phrase', replacement: 'word' }, { quote: 'phrase', replacement: 'word', rationale: 'r', extra: 1 }, { quote: 'phrase', replacement: 'word', rationale: 'x'.repeat(2001) }]) assert.equal(parseEditResult(json(bad), 'phrase').valid, false, json(bad));
});

test('an echoed quote that differs only in surrounding whitespace or Unicode form still matches', () => {
  const parsed = parseEditResult(json({ quote: ' ガラス ', replacement: '鴉', rationale: 'r' }), 'ガラス');
  assert.deepEqual(parsed, { valid: true, quote: 'ガラス', replacement: '鴉', rationale: 'r' });
});

test('multi-span answers may delete some or all spans, and unchanged spans with advice are valid', () => {
  const spans = ['一つ目', '二つ目'];
  assert.deepEqual(parseMultiEditResult(json({ spans: ['一つ目', ''], rationale: '二つ目は重複' }), spans).spans, [{ quote: '一つ目', replacement: '一つ目' }, { quote: '二つ目', replacement: '' }]);
  assert.equal(parseMultiEditResult(json({ spans: ['', ''], rationale: '不要' }), spans).valid, true);
  assert.equal(parseMultiEditResult(json({ spans, rationale: 'このままで通じます' }), spans).valid, true);
  assert.equal(parseMultiEditResult(json({ spans, rationale: '' }), spans).valid, false);
  assert.equal(parseMultiEditResult('```json\n' + json({ spans: ['a', 'b'], rationale: 'r' }) + '\n```', spans).valid, true);
  for (const bad of [{ spans: ['x', '  '], rationale: 'r' }, { spans: ['x', '# 見出し'], rationale: 'r' }, { spans: [''], rationale: 'r' }]) assert.equal(parseMultiEditResult(json(bad), spans).valid, false, json(bad));
});

test('inlineAnswer classifies rewrites, removals and advice', () => {
  assert.equal(inlineAnswer(['a'], ['b']), 'rewrite');
  assert.equal(inlineAnswer(['a', 'b'], ['', 'b']), 'rewrite');
  assert.equal(inlineAnswer(['a', 'b'], ['', '']), 'delete');
  assert.equal(inlineAnswer(['a', 'b'], ['a', 'b']), 'advice');
});

const extensions = markdownExtensions();
const manager = createMarkdownManager(extensions);
const schema = getSchema(extensions);
const serialize = content => serializeMarkdown(manager, { type: 'doc', content: [{ type: 'paragraph', content }] }).trim();
const docOf = md => schema.nodeFromJSON(manager.parse(md));
const save = doc => serializeMarkdown(manager, doc.toJSON());
function posOf(doc, needle, offset = 0) {
  let found = -1;
  doc.descendants((node, pos) => { if (found < 0 && node.isText && node.text.includes(needle)) found = pos + node.text.indexOf(needle) + offset; });
  if (found < 0) throw new Error(`not found: ${needle}`);
  return found;
}
const stateOf = (md, from = 1, to = from) => { const doc = docOf(md); return EditorState.create({ schema, doc, selection: TextSelection.create(doc, from, to), plugins: [history(), inlineTargetPlugin] }); };
const undone = state => { let next = state; undo(state, tr => { next = state.apply(tr); }); return next; };

test('deleting a whole paragraph removes the paragraph node, and one undo restores it exactly', () => {
  const md = `前の段落。\n\n${QUOTE}\n\n後の段落。\n`;
  const state = stateOf(md);
  const from = posOf(state.doc, 'ネイティブ'), to = from + QUOTE.length;
  const next = state.apply(deleteInlineRange(state.tr, from, to));
  assert.equal(save(next.doc), '前の段落。\n\n後の段落。');
  assert.equal(save(undone(next).doc), save(state.doc));
});

test('deleting part of a paragraph keeps the paragraph and absorbs one separating space', () => {
  const state = stateOf('Keep this. Drop this one. Keep that.\n');
  const from = posOf(state.doc, 'Drop'), to = posOf(state.doc, 'one.', 4);
  assert.equal(save(state.apply(deleteInlineRange(state.tr, from, to)).doc), 'Keep this. Keep that.');
  const tail = posOf(state.doc, 'Keep that.');
  assert.equal(save(state.apply(deleteInlineRange(state.tr, tail, tail + 'Keep that.'.length)).doc), 'Keep this. Drop this one.');
});

test('deleting the only paragraph leaves a valid empty document', () => {
  const state = stateOf('唯一の段落。\n');
  const next = state.apply(deleteInlineRange(state.tr, 1, 1 + '唯一の段落。'.length));
  assert.equal(next.doc.childCount, 1);
  assert.equal(next.doc.textContent, '');
  next.doc.check();
});

test('a multi-span answer with deleted spans applies as one undoable transaction', () => {
  const md = '先頭の段落。\n\n一つ目の **段落** だ。\n\n二つ目の段落だ。\n\n三つ目の段落。次の文。\n\n末尾。\n';
  const doc = docOf(md);
  const state = EditorState.create({ schema, doc, selection: TextSelection.create(doc, posOf(doc, '一つ目'), posOf(doc, '三つ目の段落。', '三つ目の段落。'.length)), plugins: [history(), inlineTargetPlugin] });
  const range = inlineMultiRange(state, serialize);
  assert.equal(range.paragraphs, 3);
  const replacements = [parseReplacementContent(manager, schema, '一つ目の **段落**。'), null, null];
  const tr = buildMultiTransaction(state, range.spans, replacements, serialize);
  assert.equal(tr.error, undefined);
  const next = state.apply(tr);
  assert.equal(save(next.doc), '先頭の段落。\n\n一つ目の **段落**。\n\n次の文。\n\n末尾。');
  assert.equal(save(undone(next).doc), save(state.doc));
});

test('an agent failure reads by its kind, never by the text that came with it', () => {
  assert.equal(agentErrorText({ error: 'fetch failed', errorCode: 'network', provider: 'anthropic' }, 'fallback'), 'Anthropic API に届きませんでした。接続を確かめてください。');
  assert.match(agentErrorText({ error: 'fetch failed', errorCode: 'network', provider: 'hermes-runs' }, 'fallback'), /エージェントに接続できませんでした/);
  assert.match(agentErrorText({ errorCode: 'network' }, 'fallback'), /エージェントに接続できませんでした/);
  // An answer from before errorCode still reads calmly.
  assert.match(agentErrorText({ error: '依頼に失敗しました', code: 'agent_unreachable' }, 'fallback'), /エージェントに接続できませんでした/);
  assert.equal(agentErrorText({ error: '依頼に失敗しました' }, 'fallback'), '依頼に失敗しました');
  assert.equal(agentErrorText({ error: '' }, 'fallback'), 'fallback');
  assert.equal(agentErrorText(undefined, 'fallback'), 'fallback');
});
