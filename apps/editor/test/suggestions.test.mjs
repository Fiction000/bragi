import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Schema } from '@tiptap/pm/model';
import { EditorState } from '@tiptap/pm/state';
import { history, redo, undo } from '@tiptap/pm/history';
import * as suggestions from '../src/suggestions.mjs';

const { addSuggestion, acceptSuggestion, inlineSuggestionPlugin, locateQuote, rejectSuggestion, restoreSuggestions, serializeSuggestions, suggestionsFor } = suggestions;

const schema = new Schema({ nodes: { doc: { content: 'block+' }, paragraph: { content: 'text*', group: 'block' }, heading: { content: 'text*', group: 'block' }, text: { group: 'inline' } }, marks: { strong: {} } });
function editorWith(text) {
  let state = EditorState.create({ schema, doc: schema.node('doc', null, [schema.node('paragraph', null, schema.text(text))]), plugins: [inlineSuggestionPlugin, history()] });
  return { get state() { return state; }, view: { dispatch: transaction => { state = state.apply(transaction); } } };
}
const proposal = (editor, quote = 'target') => ({ id: 'suggestion-1', origin: 'inline', request: 'shorten', base_revision: 'rev', ...locateQuote(editor.state.doc, quote), quote, replacement: 'replacement', rationale: 'clearer', author: 'synthetic-agent', status: 'pending', created_at: '2026-11-29T00:00:00.000Z' });

test('edits outside the quoted range map the pending suggestion and edits inside invalidate it', () => {
  const outside = editorWith('Prefix target suffix');
  const first = proposal(outside);
  addSuggestion(outside, first);
  outside.view.dispatch(outside.state.tr.insertText('New ', 1));
  assert.equal(outside.state.doc.textBetween(suggestionsFor(outside)[0].from, suggestionsFor(outside)[0].to), 'target');
  assert.equal(suggestionsFor(outside)[0].status, 'pending');

  const inside = editorWith('Prefix target suffix');
  addSuggestion(inside, proposal(inside));
  inside.view.dispatch(inside.state.tr.insertText('x', 9));
  assert.equal(suggestionsFor(inside)[0].status, 'invalid');
  inside.view.dispatch(inside.state.tr.delete(1, inside.state.doc.content.size - 1));
  assert.equal(suggestionsFor(inside)[0].status, 'invalid');
  assert.doesNotThrow(() => serializeSuggestions(inside.state.doc, suggestionsFor(inside)));
});

test('suggestion ids must be non-empty after trimming and duplicate ids are refused', () => {
  const editor = editorWith('prefix target suffix');
  const first = proposal(editor);
  assert.throws(() => addSuggestion(editor, { ...first, id: '  ' }), /Invalid suggestion/);
  addSuggestion(editor, first);
  assert.throws(() => addSuggestion(editor, { ...first, ...locateQuote(editor.state.doc, 'prefix') }), /Invalid suggestion/);
});

test('accept replaces the range in one undoable transaction; reject leaves document text unchanged', () => {
  const editor = editorWith('Before target after');
  addSuggestion(editor, proposal(editor));
  assert.equal(acceptSuggestion(editor, 'suggestion-1'), true);
  assert.equal(editor.state.doc.textContent, 'Before replacement after');
  assert.equal(suggestionsFor(editor)[0].status, 'accepted');
  let undoCount = 0;
  undo(editor.state, transaction => { undoCount++; editor.view.dispatch(transaction); });
  assert.equal(undoCount, 1);
  assert.equal(editor.state.doc.textContent, 'Before target after');
  assert.equal(suggestionsFor(editor)[0].status, 'pending');

  const multiple = editorWith('Before target then second.');
  addSuggestion(multiple, { ...proposal(multiple, 'target'), replacement: 'much longer replacement' });
  addSuggestion(multiple, { ...proposal(multiple, 'second'), id: 'suggestion-2', replacement: 'last' });
  assert.equal(acceptSuggestion(multiple, 'suggestion-1'), true);
  const second = suggestionsFor(multiple).find(item => item.id === 'suggestion-2');
  assert.equal(second?.status, 'pending');
  assert.equal(multiple.state.doc.textBetween(second.from, second.to), 'second');
  assert.equal(acceptSuggestion(multiple, 'suggestion-2'), true);
  assert.equal(multiple.state.doc.textContent, 'Before much longer replacement then last.');
  assert.deepEqual(suggestionsFor(multiple).map(item => item.status), ['accepted', 'accepted']);

  const rejected = editorWith('Before target after');
  addSuggestion(rejected, proposal(rejected));
  rejectSuggestion(rejected, 'suggestion-1');
  assert.equal(rejected.state.doc.textContent, 'Before target after');
  assert.equal(suggestionsFor(rejected)[0].status, 'rejected');
});

test('accepting several suggestions is one transaction and one undo', () => {
  const editor = editorWith('Before target, then second.');
  addSuggestion(editor, proposal(editor, 'target'));
  addSuggestion(editor, { ...proposal(editor, 'second'), id: 'suggestion-2', replacement: 'last' });
  let transactions = 0;
  const dispatch = editor.view.dispatch;
  editor.view.dispatch = transaction => { transactions++; dispatch(transaction); };
  assert.equal(typeof suggestions.acceptSuggestions, 'function');
  assert.equal(suggestions.acceptSuggestions(editor, ['suggestion-1', 'suggestion-2']), 2);
  assert.equal(transactions, 1);
  assert.equal(editor.state.doc.textContent, 'Before replacement, then last.');
  let undoCount = 0;
  undo(editor.state, transaction => { undoCount++; editor.view.dispatch(transaction); });
  assert.equal(undoCount, 1);
  assert.equal(editor.state.doc.textContent, 'Before target, then second.');
  assert.deepEqual(suggestionsFor(editor).map(item => item.status), ['pending', 'pending']);
});

test('accepting overlapping suggestions accepts one without applying stale coordinates', () => {
  const editor = editorWith('Before target after');
  addSuggestion(editor, { ...proposal(editor), replacement: 'first replacement' });
  addSuggestion(editor, { ...proposal(editor), id: 'suggestion-2', replacement: 'second replacement' });
  assert.equal(suggestions.acceptSuggestions(editor, ['suggestion-1', 'suggestion-2']), 1);
  assert.equal(editor.state.doc.textContent, 'Before first replacement after');
});

test('quote lookup can be constrained to one reviewed section', () => {
  const doc = schema.node('doc', null, [schema.node('paragraph', null, schema.text('target')), schema.node('paragraph', null, schema.text('target'))]);
  assert.deepEqual(locateQuote(doc, 'target', { from: 8, to: 15 }), { from: 9, to: 15 });
});

test('review suggestion sidecar retains section scope and idempotency metadata', () => {
  const doc = schema.node('doc', null, [
    schema.node('heading', null, schema.text('First section')),
    schema.node('paragraph', null, schema.text('First section target.')),
    schema.node('heading', null, schema.text('Second section')),
    schema.node('paragraph', null, schema.text('Second section target.')),
  ]);
  const headings = [];
  doc.forEach((node, position) => { if (node.type.name === 'heading') headings.push(position); });
  const range = locateQuote(doc, 'target', { from: headings[1], to: doc.content.size });
  assert.ok(range);
  const saved = serializeSuggestions(doc, [{
    id: 'review-0123456789abcdef0123456789abcdef-f1', origin: 'review', session_id: '0123456789abcdef0123456789abcdef', finding_id: 'f1',
    section_index: 1, ...range, quote: 'target', replacement: 'changed', rationale: 'clarify', author: 'review', status: 'pending',
  }]);
  assert.equal(saved[0].section_index, 1);
  assert.equal(saved[0].session_id, '0123456789abcdef0123456789abcdef');
  const restored = restoreSuggestions(doc, saved);
  assert.equal(restored[0].status, 'pending');
  assert.equal(doc.textBetween(restored[0].from, restored[0].to), 'target');
  assert.equal(restored[0].from, range.from);
});

test('accept undo redo restores and reaccepts the review suggestion', () => {
  const editor = editorWith('Before target after');
  addSuggestion(editor, { ...proposal(editor), id: 'review-0123456789abcdef0123456789abcdef-f1', origin: 'review', session_id: '0123456789abcdef0123456789abcdef', finding_id: 'f1' });
  assert.equal(acceptSuggestion(editor, 'review-0123456789abcdef0123456789abcdef-f1'), true);
  assert.equal(suggestionsFor(editor).find(item => item.origin === 'review')?.status, 'accepted');
  let undoCount = 0;
  undo(editor.state, transaction => { undoCount++; editor.view.dispatch(transaction); });
  assert.equal(undoCount, 1);
  assert.equal(editor.state.doc.textContent, 'Before target after');
  assert.equal(suggestionsFor(editor).find(item => item.origin === 'review')?.status, 'pending');
  assert.equal(redo(editor.state, transaction => editor.view.dispatch(transaction)), true);
  assert.equal(editor.state.doc.textContent, 'Before replacement after');
  assert.equal(suggestionsFor(editor).find(item => item.origin === 'review')?.status, 'accepted');
});

test('sidecar round trip restores a unique quote and marks a missing or ambiguous quote invalid', () => {
  const editor = editorWith('First target. Second target.');
  const at = locateQuote(editor.state.doc, 'First target.');
  assert.ok(at);
  const only = { ...proposal(editor, 'First target.'), ...at, quote: 'First target.' };
  const saved = serializeSuggestions(editor.state.doc, [only]);
  const restored = restoreSuggestions(editor.state.doc, saved);
  assert.equal(restored.length, 1);
  assert.equal(restored[0].status, 'pending');
  assert.equal(editor.state.doc.textBetween(restored[0].from, restored[0].to), 'First target.');

  const absent = restoreSuggestions(schema.node('doc', null, schema.node('paragraph', null, schema.text('Other text'))), saved);
  assert.equal(absent[0].status, 'invalid');
  const duplicate = restoreSuggestions(editorWith('First target. Second target.').state.doc, [{ ...saved[0], quote: 'target' }]);
  assert.equal(duplicate[0].status, 'invalid');
  assert.equal(locateQuote(editorWith('aaa').state.doc, 'aa'), null);
  assert.equal(locateQuote(editorWith('text').state.doc, ''), null);
  const blocks = schema.node('doc', null, [schema.node('paragraph', null, schema.text('prefix')), schema.node('paragraph', null, schema.text('target'))]);
  assert.deepEqual(locateQuote(blocks, 'target'), { from: 9, to: 15 });
  const marked = schema.node('doc', null, schema.node('paragraph', null, [schema.text('tar', [schema.mark('strong')]), schema.text('get')]));
  assert.deepEqual(locateQuote(marked, 'target'), { from: 1, to: 7 });
});

test('a review suggestion whose saved section no longer exists restores invalid instead of matching another section', () => {
  const doc = schema.node('doc', null, [
    schema.node('heading', null, schema.text('Only section')),
    schema.node('paragraph', null, schema.text('Unrelated target here.')),
  ]);
  const restored = restoreSuggestions(doc, [{ id: 'review-0123456789abcdef0123456789abcdef-f2', origin: 'review', session_id: '0123456789abcdef0123456789abcdef', finding_id: 'f2', section_index: 3, quote: 'target', replacement: 'changed', rationale: 'clarify', author: 'review', status: 'pending' }]);
  assert.equal(restored.length, 1);
  assert.equal(restored[0].status, 'invalid');
});

test('adjacent accepted suggestions keep their own ranges so each undo restores its own quote', () => {
  const together = editorWith('xAAAABBBBy');
  addSuggestion(together, { ...proposal(together, 'AAAA'), id: 'suggestion-a', replacement: 'aa' });
  addSuggestion(together, { ...proposal(together, 'BBBB'), id: 'suggestion-b', replacement: 'bbbbbb' });
  assert.equal(suggestions.acceptSuggestions(together, ['suggestion-a', 'suggestion-b']), 2);
  assert.equal(together.state.doc.textContent, 'xaabbbbbby');
  for (const id of ['suggestion-a', 'suggestion-b']) {
    const item = suggestionsFor(together).find(entry => entry.id === id);
    assert.equal(together.state.doc.textBetween(item.from, item.to), item.replacement, id);
  }
  undo(together.state, transaction => together.view.dispatch(transaction));
  assert.equal(together.state.doc.textContent, 'xAAAABBBBy');
  assert.deepEqual(suggestionsFor(together).map(item => item.status), ['pending', 'pending']);
  for (const item of suggestionsFor(together)) assert.equal(together.state.doc.textBetween(item.from, item.to), item.quote, item.id);

  const sequential = editorWith('xAAAABBBBy');
  addSuggestion(sequential, { ...proposal(sequential, 'AAAA'), id: 'suggestion-a', replacement: 'aa' });
  addSuggestion(sequential, { ...proposal(sequential, 'BBBB'), id: 'suggestion-b', replacement: 'bbbbbb' });
  assert.equal(acceptSuggestion(sequential, 'suggestion-b'), true);
  sequential.view.dispatch(sequential.state.tr.setMeta('addToHistory', false));
  assert.equal(acceptSuggestion(sequential, 'suggestion-a'), true);
  const b = suggestionsFor(sequential).find(entry => entry.id === 'suggestion-b');
  assert.equal(sequential.state.doc.textBetween(b.from, b.to), 'bbbbbb');
  undo(sequential.state, transaction => sequential.view.dispatch(transaction));
  undo(sequential.state, transaction => sequential.view.dispatch(transaction));
  assert.equal(sequential.state.doc.textContent, 'xAAAABBBBy');
  assert.deepEqual(suggestionsFor(sequential).map(item => item.status), ['pending', 'pending']);
});

test('redo after undo of adjacent accepts re-accepts both with exact ranges', () => {
  const editor = editorWith('xAAAABBBBy');
  addSuggestion(editor, { ...proposal(editor, 'AAAA'), id: 'suggestion-a', replacement: 'aa' });
  addSuggestion(editor, { ...proposal(editor, 'BBBB'), id: 'suggestion-b', replacement: 'bbbbbb' });
  assert.equal(suggestions.acceptSuggestions(editor, ['suggestion-a', 'suggestion-b']), 2);
  undo(editor.state, transaction => editor.view.dispatch(transaction));
  assert.equal(redo(editor.state, transaction => editor.view.dispatch(transaction)), true);
  assert.equal(editor.state.doc.textContent, 'xaabbbbbby');
  for (const item of suggestionsFor(editor)) {
    assert.equal(item.status, 'accepted', item.id);
    assert.equal(editor.state.doc.textBetween(item.from, item.to), item.replacement, item.id);
  }
});

test('undoing an unrelated deletion of the same quote does not reopen an accepted suggestion', () => {
  const editor = editorWith('Alpha target. Beta.');
  addSuggestion(editor, proposal(editor, 'target'));
  assert.equal(acceptSuggestion(editor, 'suggestion-1'), true);
  const end = editor.state.doc.content.size - 1;
  editor.view.dispatch(editor.state.tr.insertText(' target', end).setMeta('addToHistory', false));
  const start = 1 + editor.state.doc.textContent.lastIndexOf('target');
  editor.view.dispatch(editor.state.tr.delete(start, start + 'target'.length).setMeta('closeHistory', true));
  undo(editor.state, transaction => editor.view.dispatch(transaction));
  assert.equal(editor.state.doc.textContent, 'Alpha replacement. Beta. target');
  const item = suggestionsFor(editor)[0];
  assert.equal(item.status, 'accepted');
  assert.equal(editor.state.doc.textBetween(item.from, item.to), 'replacement');
});
