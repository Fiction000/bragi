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
  assert.match(inlineRequestRange(editorWith([marked], 2)).error, /装飾のない文/);
  const broken = schema.node('paragraph', null, [schema.text('first'), schema.node('hardBreak'), schema.text('second')]);
  assert.match(inlineRequestRange(editorWith([broken], 2)).error, /装飾のない文/);
  const cross = editorWith([plain('first'), plain('second')], 2, 10);
  assert.match(inlineRequestRange(cross).error, /装飾のない文/);
});

test('identical paragraph contexts are rejected as ambiguous, and whitespace-only quotes fail', () => {
  const duplicate = editorWith([plain('Before phrase after'), plain('Before phrase after')], 8, 14);
  assert.match(inlineRequestRange(duplicate).error, /特定できない/);
  const whitespace = editorWith([plain('   only whitespace   ')], 1, 4);
  assert.match(inlineRequestRange(whitespace).error, /装飾のない文/);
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

test('a proposal\'s marks are not formatting, and ⌘K over a pending or opened proposal is refused', async () => {
  const { getSchema } = await import('@tiptap/core');
  const { history } = await import('@tiptap/pm/history');
  const { createMarkdownManager, markdownExtensions } = await import('../src/markdown.mjs');
  const { addSuggestion, createSuggestionPlugin, locateQuote, openSuggestion, ProposalAdopted, ProposalQuote } = await import('../src/suggestions.mjs');
  const { requestTarget } = await import('../src/inline-request.mjs');
  const extensions = [...markdownExtensions(), ProposalQuote, ProposalAdopted];
  const proposalSchema = getSchema(extensions);
  const manager = createMarkdownManager(extensions);
  let state = EditorState.create({ schema: proposalSchema, doc: proposalSchema.nodeFromJSON(manager.parse('Keep this start. Change this end.\n\nOther paragraph here.')), plugins: [createSuggestionPlugin(), history()] });
  const editor = { get state() { return state; }, view: { dispatch: tr => { state = state.applyTransaction(tr).state; } } };
  addSuggestion(editor, { id: 'p', quote: 'Change this end.', replacement: 'New end.', ...locateQuote(state.doc, 'Change this end.') });
  const at = (from, to = from) => { state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, from, to))); return requestTarget(state, () => ''); };
  // Other words in the same paragraph still take the plain one-paragraph path.
  const keep = locateQuote(state.doc, 'Keep this');
  assert.deepEqual({ kind: at(keep.from, keep.to).kind, quote: at(keep.from, keep.to).quote }, { kind: 'text', quote: 'Keep this' });
  assert.equal(locateInlineQuote(state.doc, 'Keep this', 1, '', ' start. Change this end.')?.from, keep.from);
  const quote = locateQuote(state.doc, 'this end');
  assert.deepEqual(at(quote.from, quote.to), { kind: 'error', message: 'この部分に未対応の提案があります。採用するか、使わないかを選んでから依頼してください。' });
  assert.equal(at(keep.from).kind, 'error', 'a caret takes the whole paragraph, which holds the proposal');
  const other = locateQuote(state.doc, 'Other');
  assert.equal(at(other.from).kind, 'text');
  openSuggestion(editor, 'p');
  const opened = locateQuote(state.doc, 'New');
  assert.equal(at(opened.from, opened.to).kind, 'error');
});

test('⌘K over a proposal whose original was edited (invalid, still marked) is refused, as a new proposal there would be', async () => {
  const { getSchema } = await import('@tiptap/core');
  const { createMarkdownManager, markdownExtensions } = await import('../src/markdown.mjs');
  const { addSuggestion, createSuggestionPlugin, locateQuote, ProposalAdopted, ProposalQuote, suggestionsIn } = await import('../src/suggestions.mjs');
  const { requestTarget } = await import('../src/inline-request.mjs');
  const extensions = [...markdownExtensions(), ProposalQuote, ProposalAdopted];
  const proposalSchema = getSchema(extensions);
  const manager = createMarkdownManager(extensions);
  let state = EditorState.create({ schema: proposalSchema, doc: proposalSchema.nodeFromJSON(manager.parse('Keep this start. Change this end.')), plugins: [createSuggestionPlugin()] });
  const editor = { get state() { return state; }, view: { dispatch: tr => { state = state.applyTransaction(tr).state; } } };
  addSuggestion(editor, { id: 'p', quote: 'Change this end.', replacement: 'New end.', ...locateQuote(state.doc, 'Change this end.') });
  editor.view.dispatch(state.tr.insertText('x', locateQuote(state.doc, 'this end').from));
  assert.deepEqual(suggestionsIn(state).map(item => [item.status, Boolean(item.detached)]), [['invalid', false]]);
  const edited = locateQuote(state.doc, 'xthis');
  state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, edited.from, edited.to)));
  assert.deepEqual(requestTarget(state, () => ''), { kind: 'error', message: 'この部分に未対応の提案があります。採用するか、使わないかを選んでから依頼してください。' });
  // What the refusal prevents: an answer for these words could not be added over the invalid proposal.
  assert.throws(() => addSuggestion(editor, { id: 'q', quote: 'xthis', replacement: 'that', ...edited }), /Overlapping suggestion/);
});

test('⌘K at a gap cursor between blocks is unsupported, not refused for every proposal in the document', async () => {
  const { getSchema } = await import('@tiptap/core');
  const { GapCursor } = await import('@tiptap/pm/gapcursor');
  const { createMarkdownManager, markdownExtensions } = await import('../src/markdown.mjs');
  const { addSuggestion, createSuggestionPlugin, locateQuote, ProposalAdopted, ProposalQuote } = await import('../src/suggestions.mjs');
  const { requestTarget } = await import('../src/inline-request.mjs');
  const extensions = [...markdownExtensions(), ProposalQuote, ProposalAdopted];
  const proposalSchema = getSchema(extensions);
  const manager = createMarkdownManager(extensions);
  let state = EditorState.create({ schema: proposalSchema, doc: proposalSchema.nodeFromJSON(manager.parse('```\ncode\n```\n\nChange this end.')), plugins: [createSuggestionPlugin()] });
  const editor = { get state() { return state; }, view: { dispatch: tr => { state = state.applyTransaction(tr).state; } } };
  addSuggestion(editor, { id: 'p', quote: 'Change this end.', replacement: 'New end.', ...locateQuote(state.doc, 'Change this end.') });
  state = state.apply(state.tr.setSelection(new GapCursor(state.doc.resolve(0))));
  assert.equal(state.selection.$from.depth, 0);
  assert.deepEqual(requestTarget(state, () => ''), { kind: 'error', message: 'この部分は書き直しを依頼できません。段落内の、装飾のない文を選んでください。' });
});
