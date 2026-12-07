import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getSchema } from '@tiptap/core';
import { Fragment, Slice } from '@tiptap/pm/model';
import { AllSelection, EditorState, TextSelection } from '@tiptap/pm/state';
import { closeHistory, history, redo, undo } from '@tiptap/pm/history';
import { createMarkdownManager, markdownExtensions, serializeMarkdown } from '../src/markdown.mjs';
import {
  acceptSuggestion, addSuggestion, adoptedAtSelection, createSuggestionPlugin, isViewOnly, locateQuote, openSuggestion, PROPOSAL_ADOPTED, PROPOSAL_QUOTE,
  ProposalAdopted, ProposalQuote, proposalFreeDoc, rejectSuggestion, resetSuggestion, restoreSuggestions, serializeSuggestions, stripProposalMarks, stripSlice, suggestionKey, suggestionsFor,
} from '../src/suggestions.mjs';

const extensions = [...markdownExtensions(), ProposalQuote, ProposalAdopted];
const schema = getSchema(extensions);
const manager = createMarkdownManager(extensions);

// A headless editor: the real schema, the proposals plugin and history, dispatching as ProseMirror's view does.
function editorFrom(markdown) {
  let state = EditorState.create({ schema, doc: schema.nodeFromJSON(manager.parse(markdown)), plugins: [createSuggestionPlugin(), history()] });
  const appended = [];
  return {
    get state() { return state; },
    appended,
    view: { dispatch: tr => { const result = state.applyTransaction(tr); appended.push(...result.transactions.slice(1)); state = result.state; } },
  };
}
const markdownOf = editor => serializeMarkdown(manager, proposalFreeDoc(editor.state).toJSON());
const select = (editor, from, to = from) => editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, from, to)));
// Typing goes as ProseMirror's input handling sends it: the plugins' handleTextInput first, else insertText over the selection.
const type = (editor, text) => {
  const { selection } = editor.state;
  const { from, to } = selection;
  // A text selection's input comes from the DOM with its range; any other selection's (⌘A) from a keypress over it.
  const deflt = () => selection instanceof TextSelection ? editor.state.tr.insertText(text, from, to) : editor.state.tr.insertText(text);
  const view = { get state() { return editor.state; }, dispatch: editor.view.dispatch, composing: false };
  if (!suggestionKey.get(editor.state).props.handleTextInput?.(view, from, to, text, deflt)) editor.view.dispatch(deflt());
};
const shape = item => ({ status: item.status, current: item.current, touched: item.touched });
const press = (editor, command) => command(editor.state, tr => editor.view.dispatch(tr));
const only = editor => { const items = suggestionsFor(editor); assert.equal(items.length, 1, JSON.stringify(items)); return items[0]; };
const markIds = (doc, name) => { const ids = []; doc.descendants(node => { if (node.isText) for (const mark of node.marks) if (mark.type.name === name) ids.push(mark.attrs.id); }); return ids; };
let ids = 0;
function propose(editor, quote = 'target', replacement = 'replacement', extra = {}) {
  const id = `suggestion-${++ids}`;
  addSuggestion(editor, { id, origin: 'inline', request: 'shorten', base_revision: 'rev', ...locateQuote(editor.state.doc, quote), quote, replacement, rationale: 'clearer', author: 'synthetic-agent', status: 'pending', created_at: '2026-11-29T00:00:00.000Z', ...extra });
  return id;
}

test('U1 a pending proposal follows edits around it, turns invalid when its original is edited, and an undo makes it pending again', () => {
  const editor = editorFrom('Prefix target suffix');
  propose(editor);
  editor.view.dispatch(editor.state.tr.insertText('New ', 1));
  assert.equal(only(editor).status, 'pending');
  assert.equal(editor.state.doc.textBetween(only(editor).from, only(editor).to), 'target');

  select(editor, only(editor).from + 3);
  type(editor, 'x');
  assert.equal(only(editor).status, 'invalid');
  assert.equal(editor.state.doc.textContent, 'New Prefix tarxget suffix');
  press(editor, undo);
  assert.equal(only(editor).status, 'pending');
  assert.equal(editor.state.doc.textContent, 'New Prefix target suffix');

  // Deleting all of the original leaves nothing to propose about, so it shows as no longer usable; an undo brings it back.
  editor.view.dispatch(editor.state.tr.delete(only(editor).from, only(editor).to));
  assert.deepEqual({ status: only(editor).status, detached: only(editor).detached }, { status: 'invalid', detached: true });
  press(editor, undo);
  assert.equal(only(editor).status, 'pending');
});

test('U2 accepting a pending proposal is one undo step that brings it back pending, and redo accepts again', () => {
  const editor = editorFrom('Before target after');
  propose(editor);
  assert.equal(acceptSuggestion(editor, only(editor).id), true);
  assert.equal(editor.state.doc.textContent, 'Before replacement after');
  assert.deepEqual(suggestionsFor(editor), []);
  assert.deepEqual(serializeSuggestions(editor.state), []);
  press(editor, undo);
  assert.equal(editor.state.doc.textContent, 'Before target after');
  assert.equal(only(editor).status, 'pending');
  assert.equal(only(editor).replacement, 'replacement');
  press(editor, redo);
  assert.equal(editor.state.doc.textContent, 'Before replacement after');
  assert.deepEqual(suggestionsFor(editor), []);
  press(editor, undo);
  assert.equal(only(editor).status, 'pending');
  assert.equal(acceptSuggestion(editor, only(editor).id), true);
  assert.equal(editor.state.doc.textContent, 'Before replacement after');
});

test('U2 typing right next to an accept, before and after it, stays its own undo step', () => {
  const editor = editorFrom('Before target after');
  const id = propose(editor);
  // Typed right before, with no pause: history would merge it with the accept unless the accept closes the group.
  select(editor, only(editor).from - 1);
  type(editor, '!');
  acceptSuggestion(editor, id);
  select(editor, editor.state.doc.textContent.indexOf(' after') + 1);
  type(editor, '?');
  assert.equal(editor.state.doc.textContent, 'Before! replacement? after');
  press(editor, undo);
  assert.equal(editor.state.doc.textContent, 'Before! replacement after');
  assert.deepEqual(suggestionsFor(editor), []);
  press(editor, undo);
  assert.equal(editor.state.doc.textContent, 'Before! target after');
  assert.equal(only(editor).status, 'pending');
  press(editor, undo);
  assert.equal(editor.state.doc.textContent, 'Before target after');
  assert.equal(only(editor).status, 'pending');
  press(editor, redo); press(editor, redo); press(editor, redo);
  assert.equal(editor.state.doc.textContent, 'Before! replacement? after');
  assert.deepEqual(suggestionsFor(editor), []);
});

test('U2 an accept and its undo stay with their own words when the same words appear elsewhere', () => {
  const editor = editorFrom('First target here.\n\nSecond target there.');
  const quote = 'Second target there.';
  const id = propose(editor, quote, 'Second wording.');
  // The other "target" is edited; the proposal must not move to it.
  select(editor, 7);
  type(editor, 'X');
  acceptSuggestion(editor, id);
  press(editor, undo);
  assert.equal(only(editor).status, 'pending');
  assert.equal(editor.state.doc.textBetween(only(editor).from, only(editor).to), quote);
  assert.equal(editor.state.doc.child(0).textContent, 'First Xtarget here.');
  press(editor, redo);
  assert.equal(editor.state.doc.child(1).textContent, 'Second wording.');
  assert.deepEqual(suggestionsFor(editor), []);
});

test('U3 an opened proposal is real text: typing edits it, reject brings the original back, undo the edited words', () => {
  const editor = editorFrom('Before target after');
  const id = propose(editor);
  assert.equal(openSuggestion(editor, id, 3), true);
  assert.equal(editor.state.doc.textContent, 'Before replacement after');
  assert.deepEqual(editor.state.selection.toJSON(), { type: 'text', anchor: 11, head: 11 }); // `target` starts at 8; the caret is 3 characters in
  assert.equal(only(editor).status, 'adopted');
  assert.equal(only(editor).touched, false);
  // Opening is not an edit: the file still reads the original. It is a step of its own, so the history is never moved
  // around it, and an undo right away closes it again.
  assert.equal(markdownOf(editor), 'Before target after');
  assert.equal(undo(editor.state), true);
  type(editor, 'X');
  assert.equal(editor.state.doc.textContent, 'Before repXlacement after');
  assert.deepEqual({ status: only(editor).status, current: only(editor).current, touched: only(editor).touched }, { status: 'adopted', current: 'repXlacement', touched: true });
  assert.equal(markdownOf(editor), 'Before repXlacement after');
  assert.equal(rejectSuggestion(editor, id), true);
  assert.equal(editor.state.doc.textContent, 'Before target after');
  assert.deepEqual(suggestionsFor(editor), []);
  press(editor, undo);
  assert.equal(editor.state.doc.textContent, 'Before repXlacement after');
  assert.deepEqual({ status: only(editor).status, current: only(editor).current }, { status: 'adopted', current: 'repXlacement' });
  press(editor, redo);
  assert.equal(editor.state.doc.textContent, 'Before target after');
});

test('U3 accepting an opened proposal keeps the writer\'s words, and one undo reopens it', () => {
  const editor = editorFrom('Before target after');
  const id = propose(editor);
  openSuggestion(editor, id);
  type(editor, ' kept');
  assert.equal(acceptSuggestion(editor, id), true);
  assert.equal(editor.state.doc.textContent, 'Before replacement kept after');
  assert.deepEqual(markIds(editor.state.doc, PROPOSAL_ADOPTED), []);
  assert.deepEqual(suggestionsFor(editor), []);
  press(editor, undo);
  assert.deepEqual({ status: only(editor).status, current: only(editor).current }, { status: 'adopted', current: 'replacement kept' });
  press(editor, redo);
  assert.equal(markdownOf(editor), 'Before replacement kept after');
  assert.deepEqual(suggestionsFor(editor), []);
});

test('U3 back to the proposal drops the writer\'s edits in one undoable step and keeps it open', () => {
  const editor = editorFrom('Before target after');
  const id = propose(editor);
  openSuggestion(editor, id);
  type(editor, ' edited');
  assert.equal(resetSuggestion(editor, id), true);
  assert.deepEqual({ status: only(editor).status, current: only(editor).current, touched: only(editor).touched }, { status: 'adopted', current: 'replacement', touched: false });
  assert.equal(editor.state.selection.from, only(editor).to);
  assert.equal(resetSuggestion(editor, id), false);
  press(editor, undo);
  assert.deepEqual({ status: only(editor).status, current: only(editor).current }, { status: 'adopted', current: 'replacement edited' });
});

test('U3 an opened proposal left without typing closes again, outside history; one typed in stays open', () => {
  const editor = editorFrom('Before target after\n\nNext paragraph.');
  const id = propose(editor);
  openSuggestion(editor, id, 0);
  select(editor, only(editor).to); // the edge still counts as inside
  assert.equal(only(editor).status, 'adopted');
  select(editor, editor.state.doc.content.size - 2);
  assert.equal(only(editor).status, 'pending');
  assert.equal(editor.state.doc.child(0).textContent, 'Before target after');
  assert.ok(editor.appended.length > 0 && editor.appended.every(isViewOnly));
  assert.equal(undo(editor.state), false);

  openSuggestion(editor, id);
  type(editor, '!');
  select(editor, editor.state.doc.content.size - 2);
  assert.deepEqual({ status: only(editor).status, current: only(editor).current }, { status: 'adopted', current: 'replacement!' });
});

test('U4 mark edges: the end and a full retype stay inside an opened proposal, the start right after opening too; deleting it all leaves it unusable', () => {
  const end = editorFrom('Before target after');
  openSuggestion(end, propose(end));
  type(end, ' more');
  assert.equal(only(end).current, 'replacement more');

  const start = editorFrom('Before target after');
  openSuggestion(start, propose(start), 0);
  type(start, 'A ');
  assert.equal(only(start).current, 'A replacement');
  // Later, the caret at the start takes the marks of the text before it, so a prefix stays outside (ProseMirror's rule).
  const later = editorFrom('Before target after');
  const laterId = propose(later);
  openSuggestion(later, laterId);
  type(later, '!');
  select(later, only(later).from);
  type(later, 'Z');
  assert.equal(later.state.doc.textContent, 'Before Zreplacement! after');
  assert.equal(only(later).current, 'replacement!');

  const whole = editorFrom('Before target after');
  const wholeId = propose(whole);
  openSuggestion(whole, wholeId);
  select(whole, only(whole).from, only(whole).to);
  type(whole, 'rewritten');
  assert.deepEqual({ status: only(whole).status, current: only(whole).current }, { status: 'adopted', current: 'rewritten' });
  select(whole, only(whole).from, only(whole).to);
  whole.view.dispatch(whole.state.tr.deleteSelection());
  assert.equal(only(whole).status, 'invalid');
  // The retype and the delete came in one burst, so history holds them as one step: undo goes back to the proposal as opened.
  press(whole, undo);
  assert.deepEqual({ status: only(whole).status, current: only(whole).current }, { status: 'adopted', current: 'replacement' });

  // The original's mark does not grow: typing just after it is not part of the proposal.
  const quote = editorFrom('Before target after');
  propose(quote);
  select(quote, only(quote).to);
  type(quote, 's');
  assert.equal(only(quote).status, 'pending');
  assert.equal(quote.state.doc.textContent, 'Before targets after');
});

test('G1 typing over a selection that covers an opened proposal, or starts at it, keeps the typed words in the proposal', () => {
  const covering = editorFrom('Lead words. target after');
  openSuggestion(covering, propose(covering));
  select(covering, 1, only(covering).to);
  type(covering, 'New words');
  assert.equal(covering.state.doc.textContent, 'New words after');
  assert.deepEqual(shape(only(covering)), { status: 'adopted', current: 'New words', touched: true });
  press(covering, undo);
  assert.equal(covering.state.doc.textContent, 'Lead words. replacement after');
  assert.deepEqual(shape(only(covering)), { status: 'adopted', current: 'replacement', touched: false });

  const starting = editorFrom('Lead words. target after');
  openSuggestion(starting, propose(starting));
  select(starting, only(starting).from, only(starting).to + ' af'.length);
  type(starting, 'Mine');
  assert.equal(starting.state.doc.textContent, 'Lead words. Mineter');
  assert.deepEqual(shape(only(starting)), { status: 'adopted', current: 'Mine', touched: true });

  // A selection that only reaches into the proposal from inside it is ordinary typing.
  const inside = editorFrom('Lead words. target after');
  openSuggestion(inside, propose(inside));
  select(inside, only(inside).from + 2, only(inside).from + 4);
  type(inside, 'X');
  assert.deepEqual(shape(only(inside)), { status: 'adopted', current: 'reXacement', touched: true });
});

test('G1 deleting all of a proposal\'s words shows it as no longer usable, and undo brings it back as it was; a decision never does', () => {
  const opened = editorFrom('Lead words. target after');
  const id = propose(opened);
  openSuggestion(opened, id);
  type(opened, ' mine');
  opened.view.dispatch(closeHistory(opened.state.tr)); // a pause before the delete, as between two bursts of typing
  select(opened, only(opened).from, only(opened).to);
  opened.view.dispatch(opened.state.tr.deleteSelection());
  assert.equal(opened.state.doc.textContent, 'Lead words.  after');
  assert.deepEqual({ status: only(opened).status, detached: only(opened).detached }, { status: 'invalid', detached: true });
  assert.deepEqual(serializeSuggestions(opened.state).map(item => [item.id, item.status, item.current]), [[id, 'invalid', undefined]]);
  assert.equal(acceptSuggestion(opened, id), false);
  press(opened, undo);
  assert.deepEqual(shape(only(opened)), { status: 'adopted', current: 'replacement mine', touched: true });
  press(opened, redo);
  assert.equal(only(opened).status, 'invalid');
  assert.equal(rejectSuggestion(opened, id), true);
  assert.deepEqual(suggestionsFor(opened), []);

  // Taking or leaving a proposal removes its mark too, but that is a decision: nothing is left in the list, after redo too.
  for (const decision of [acceptSuggestion, rejectSuggestion]) {
    for (const open of [false, true]) {
      const editor = editorFrom('Lead words. target after');
      const decided = propose(editor, 'target', open ? 'replacement' : '');
      if (open) { openSuggestion(editor, decided); type(editor, '!'); }
      assert.equal(decision(editor, decided), true);
      assert.deepEqual(suggestionsFor(editor), [], `${decision.name} ${open ? 'opened' : 'pending'}`);
      press(editor, undo);
      assert.equal(only(editor).status, open ? 'adopted' : 'pending');
      press(editor, redo);
      assert.deepEqual(suggestionsFor(editor), [], `${decision.name} ${open ? 'opened' : 'pending'} redone`);
    }
  }
});

test('G8 an undo back to the untouched opened words, a move away and a redo bring the edit back cleanly', () => {
  const editor = editorFrom('Before target after');
  const id = propose(editor);
  openSuggestion(editor, id);
  type(editor, ' mine');
  press(editor, undo);
  assert.deepEqual(shape(only(editor)), { status: 'adopted', current: 'replacement', touched: false });
  select(editor, 1);
  // Nothing of the opened words reaches the file while they wait for the redo.
  assert.equal(markdownOf(editor), 'Before target after');
  press(editor, redo);
  assert.equal(editor.state.doc.textContent, 'Before replacement mine after');
  assert.deepEqual(markIds(editor.state.doc, PROPOSAL_QUOTE), []);
  assert.deepEqual(shape(only(editor)), { status: 'adopted', current: 'replacement mine', touched: true });
  assert.equal(acceptSuggestion(editor, id), true);
  assert.equal(markdownOf(editor), 'Before replacement mine after');
  assert.deepEqual([...markIds(editor.state.doc, PROPOSAL_QUOTE), ...markIds(editor.state.doc, PROPOSAL_ADOPTED)], []);
  assert.deepEqual(suggestionsFor(editor), []);

  // Words an edit was undone in stay open even after the redo is gone: the undo history still holds them.
  const later = editorFrom('Before target after');
  openSuggestion(later, propose(later));
  type(later, '!');
  press(later, undo);
  select(later, 1);
  type(later, 'X');
  select(later, 2);
  assert.deepEqual(shape(only(later)), { status: 'adopted', current: 'replacement', touched: false });
  assert.equal(markdownOf(later), 'XBefore target after');
});

test('G8 opening a proposal while a redo waits is a new step: the redo is gone and nothing writes into the opened words', () => {
  const editor = editorFrom('Before target after');
  const id = propose(editor);
  acceptSuggestion(editor, id);
  press(editor, undo);
  assert.equal(only(editor).status, 'pending');
  openSuggestion(editor, id);
  assert.equal(redo(editor.state), false);
  assert.deepEqual(shape(only(editor)), { status: 'adopted', current: 'replacement', touched: false });
  assert.deepEqual(markIds(editor.state.doc, PROPOSAL_QUOTE), []);
  press(editor, undo);
  assert.equal(editor.state.doc.textContent, 'Before target after');
  assert.equal(only(editor).status, 'pending');
});

test('G10 a decision undone and then its words deleted shows as no longer usable; undo brings it back, and a redo of the decision leaves nothing', () => {
  for (const [decision, open] of [[acceptSuggestion, false], [rejectSuggestion, false], [rejectSuggestion, true], [acceptSuggestion, true]]) {
    const label = `${decision.name} ${open ? 'opened' : 'pending'}`;
    const editor = editorFrom('Lead words. target after');
    const id = propose(editor);
    if (open) { openSuggestion(editor, id); type(editor, '!'); }
    decision(editor, id);
    assert.deepEqual(suggestionsFor(editor), [], label);
    press(editor, undo);
    const back = only(editor).status;
    assert.equal(back, open ? 'adopted' : 'pending', label);
    editor.view.dispatch(editor.state.tr.delete(only(editor).from, only(editor).to));
    assert.deepEqual({ status: only(editor).status, detached: only(editor).detached }, { status: 'invalid', detached: true }, label);
    press(editor, undo);
    assert.equal(only(editor).status, back, label);
    // The redo stack now holds the delete, not the decision: redoing it shows the proposal as unusable again.
    press(editor, redo);
    assert.equal(only(editor).status, 'invalid', label);
  }
  // Undo then redo of a decision, with nothing in between, still leaves nothing in the list.
  const redone = editorFrom('Lead words. target after');
  const id = propose(redone);
  acceptSuggestion(redone, id);
  press(redone, undo);
  press(redone, redo);
  assert.deepEqual(suggestionsFor(redone), []);
});

test('G11 words typed back to the proposal\'s own, a move away and an undo give the writer\'s step back with one mark', () => {
  // Typed, a pause, then deleted again: untouched by text, but the undo history holds steps inside the opened words.
  const typed = editorFrom('Before target after');
  const typedId = propose(typed);
  openSuggestion(typed, typedId);
  type(typed, 'x');
  typed.view.dispatch(closeHistory(typed.state.tr));
  const end = typed.state.selection.from;
  typed.view.dispatch(typed.state.tr.delete(end - 1, end));
  assert.deepEqual(shape(only(typed)), { status: 'adopted', current: 'replacement', touched: false });
  select(typed, 1);
  assert.equal(markdownOf(typed), 'Before target after');
  press(typed, undo);
  assert.equal(typed.state.doc.textContent, 'Before replacementx after');
  assert.deepEqual(markIds(typed.state.doc, PROPOSAL_QUOTE), []);
  assert.deepEqual(shape(only(typed)), { status: 'adopted', current: 'replacementx', touched: true });
  press(typed, undo);
  assert.deepEqual(shape(only(typed)), { status: 'adopted', current: 'replacement', touched: false });
  press(typed, redo);
  assert.equal(acceptSuggestion(typed, typedId), true);
  assert.equal(markdownOf(typed), 'Before replacementx after');
  assert.deepEqual([...markIds(typed.state.doc, PROPOSAL_QUOTE), ...markIds(typed.state.doc, PROPOSAL_ADOPTED)], []);

  // Back to the proposal (案に戻す), a move away and an undo.
  const editor = editorFrom('Before target after');
  const id = propose(editor);
  openSuggestion(editor, id);
  type(editor, ' mine');
  assert.equal(resetSuggestion(editor, id), true);
  assert.deepEqual(shape(only(editor)), { status: 'adopted', current: 'replacement', touched: false });
  select(editor, 1);
  // The file gets the original while the words are untouched.
  assert.equal(markdownOf(editor), 'Before target after');
  const left = only(editor).status;
  press(editor, undo);
  assert.equal(editor.state.doc.textContent, 'Before replacement mine after');
  assert.deepEqual(markIds(editor.state.doc, PROPOSAL_QUOTE), []);
  assert.deepEqual(shape(only(editor)), { status: 'adopted', current: 'replacement mine', touched: true });
  // It stayed open on leaving, since the undo history holds its words.
  assert.equal(left, 'adopted');
  assert.equal(acceptSuggestion(editor, id), true);
  assert.equal(markdownOf(editor), 'Before replacement mine after');
  assert.deepEqual([...markIds(editor.state.doc, PROPOSAL_QUOTE), ...markIds(editor.state.doc, PROPOSAL_ADOPTED)], []);

  // Only a fresh open, never edited, closes again on leaving; one an edit was undone in stays open.
  const fresh = editorFrom('Before target after');
  openSuggestion(fresh, propose(fresh));
  select(fresh, 1);
  assert.equal(only(fresh).status, 'pending');
});

test('G9 typing over the whole document (⌘A) replaces it, not just the opened proposal; within its paragraph the words stay in it', () => {
  const all = editorFrom('Lead words. target after\n\nOther paragraph.');
  openSuggestion(all, propose(all));
  all.view.dispatch(all.state.tr.setSelection(new AllSelection(all.state.doc)));
  type(all, 'Hello');
  assert.equal(all.state.doc.textContent, 'Hello');
  assert.deepEqual(markIds(all.state.doc, PROPOSAL_ADOPTED), []);
  assert.deepEqual({ status: only(all).status, detached: only(all).detached }, { status: 'invalid', detached: true });
  press(all, undo);
  assert.deepEqual(shape(only(all)), { status: 'adopted', current: 'replacement', touched: false });

  // Across paragraphs, from the one before into the proposal: also not an edit inside the proposal.
  const across = editorFrom('First paragraph.\n\nLead words. target after');
  openSuggestion(across, propose(across));
  select(across, 3, only(across).to);
  type(across, 'Joined');
  assert.deepEqual(markIds(across.state.doc, PROPOSAL_ADOPTED), []);
  assert.equal(only(across).status, 'invalid');

  // In its own paragraph, a selection over all of it (and words before it) keeps the typed words in the proposal,
  // marked exactly where they went.
  const paragraph = editorFrom('Lead words. target after');
  openSuggestion(paragraph, propose(paragraph));
  select(paragraph, 1, paragraph.state.doc.content.size - 1);
  type(paragraph, 'New words');
  assert.equal(paragraph.state.doc.textContent, 'New words');
  assert.deepEqual(shape(only(paragraph)), { status: 'adopted', current: 'New words', touched: true });
  assert.deepEqual({ from: only(paragraph).from, to: only(paragraph).to }, { from: 1, to: 10 });
});

test('G2 an opened proposal with formatting in it goes through the sidecar and comes back opened', () => {
  const editor = editorFrom('One target here.');
  const id = propose(editor);
  openSuggestion(editor, id);
  editor.view.dispatch(editor.state.tr.addMark(only(editor).from, only(editor).from + 3, schema.marks.bold.create()));
  const saved = serializeSuggestions(editor.state);
  assert.deepEqual(saved.map(item => [item.status, item.current]), [['adopted', 'replacement']]);
  assert.equal(markdownOf(editor), 'One **rep**lacement here.');
  const reloaded = editorFrom(markdownOf(editor));
  const restored = restoreSuggestions(reloaded, saved);
  assert.deepEqual(restored.map(item => [item.id, item.status, item.current, item.touched]), [[id, 'adopted', 'replacement', true]]);
  assert.deepEqual(serializeSuggestions(reloaded.state), saved);
  // An image is not words, even inside an opened proposal: it stays detached.
  const image = editorFrom('One rep![alt](a.png)lacement here.');
  assert.deepEqual(restoreSuggestions(image, saved).map(item => [item.status, item.detached]), [['invalid', true]]);
});

test('G3 the sidecar puts a proposal back on the occurrence it was saved at when its words appear more than once', () => {
  const editor = editorFrom('alpha beta. beta gamma. beta delta.');
  const pending = `suggestion-${++ids}`;
  const range = locateQuote(editor.state.doc, 'beta', 2);
  addSuggestion(editor, { id: pending, origin: 'inline', request: 'r', base_revision: 'rev', ...range, quote: 'beta', replacement: 'BETA', rationale: '', author: 'synthetic-agent', status: 'pending', created_at: '2026-11-29T00:00:00.000Z' });
  // An unedited opened proposal before it shows its words in the editor but the file keeps the original, so the
  // occurrence counts the file's text.
  openSuggestion(editor, propose(editor, 'alpha', 'beta'));
  const saved = serializeSuggestions(editor.state);
  assert.deepEqual(saved.map(item => [item.quote, item.status, item.occurrence]), [['beta', 'pending', 2], ['alpha', 'pending', 1]]);
  const reloaded = editorFrom(markdownOf(editor));
  const restored = restoreSuggestions(reloaded, saved);
  assert.deepEqual(restored.map(item => [item.status, item.from]), [['pending', range.from], ['pending', 1]]);

  const done = editorFrom('One done. Two target.');
  const id = propose(done, 'target', 'don');
  openSuggestion(done, id);
  type(done, 'e.');
  assert.equal(done.state.doc.textContent, 'One done. Two done..');
  const doneSaved = serializeSuggestions(done.state);
  assert.deepEqual(doneSaved.map(item => [item.status, item.current, item.occurrence]), [['adopted', 'done.', 2]]);
  const doneBack = editorFrom(markdownOf(done));
  assert.deepEqual(restoreSuggestions(doneBack, doneSaved).map(item => [item.status, item.current, item.from]), [['adopted', 'done.', only(done).from]]);

  // A sidecar without an occurrence (older files) still needs the words to be unique.
  const legacy = editorFrom('alpha beta. beta gamma.');
  assert.equal(restoreSuggestions(legacy, [{ id: 'old', quote: 'beta', replacement: 'x', status: 'pending' }])[0].status, 'invalid');
  // The saved occurrence is gone: the match left is other words, so the proposal is not put on it.
  const shrunk = editorFrom('alpha beta.');
  assert.deepEqual(restoreSuggestions(shrunk, [{ id: 'gone-second', quote: 'beta', replacement: 'x', status: 'pending', occurrence: 2 }]).map(item => [item.status, item.detached]), [['invalid', true]]);
  assert.deepEqual(markIds(shrunk.state.doc, PROPOSAL_QUOTE), []);
  // A file from before occurrences were saved still finds unique words.
  assert.equal(restoreSuggestions(editorFrom('alpha beta.'), [{ id: 'legacy', quote: 'beta', replacement: 'x', status: 'pending' }])[0].status, 'pending');
});

test('G4 a decision right after typing in an opened proposal, with no pause, is its own undo step', () => {
  for (const decision of [rejectSuggestion, resetSuggestion, acceptSuggestion]) {
    const editor = editorFrom('Before target after');
    const id = propose(editor);
    openSuggestion(editor, id);
    type(editor, '!');
    assert.equal(decision(editor, id), true, decision.name);
    type(editor, '?');
    press(editor, undo);
    press(editor, undo);
    assert.deepEqual(shape(only(editor)), { status: 'adopted', current: 'replacement!', touched: true }, decision.name);
    press(editor, undo);
    assert.deepEqual(shape(only(editor)), { status: 'adopted', current: 'replacement', touched: false }, decision.name);
  }
});

test('G12 opening one proposal at its left edge while another closes: what is typed there is in the newly opened words', () => {
  for (const order of ['first then second', 'second then first']) {
    const editor = editorFrom('Lead one and two end');
    const one = propose(editor, 'one', 'uno');
    const two = propose(editor, 'two', 'dos');
    const [from, to] = order === 'first then second' ? [one, two] : [two, one];
    openSuggestion(editor, from);
    assert.equal(openSuggestion(editor, to, 0), true);
    const left = suggestionsFor(editor).find(item => item.id === from);
    assert.equal(left.status, 'pending', `${order}: the untouched one closed`);
    type(editor, 'x');
    const opened = suggestionsFor(editor).find(item => item.id === to);
    assert.deepEqual(shape(opened), { status: 'adopted', current: `x${to === one ? 'uno' : 'dos'}`, touched: true }, order);
  }
});

test('G13 a look closes by undoing itself: accept, undo, open, leave and redo never put the proposal beside the original', () => {
  const editor = editorFrom('Before target after');
  const id = propose(editor);
  assert.equal(acceptSuggestion(editor, id), true);
  press(editor, undo);
  assert.equal(openSuggestion(editor, id), true);
  select(editor, 1);
  assert.equal(editor.state.selection.from, 1, 'the caret stays where the writer put it');
  assert.equal(editor.state.doc.textContent, 'Before target after');
  assert.equal(only(editor).status, 'pending');
  press(editor, redo);
  assert.doesNotMatch(editor.state.doc.textContent, /targetreplacement|replacementtarget/);
  assert.equal(markIds(editor.state.doc, PROPOSAL_QUOTE).length + markIds(editor.state.doc, PROPOSAL_ADOPTED).length > 0, true);
  assert.deepEqual([...new Set([...markIds(editor.state.doc, PROPOSAL_QUOTE), ...markIds(editor.state.doc, PROPOSAL_ADOPTED)])], [id]);
  assert.ok(!(markIds(editor.state.doc, PROPOSAL_QUOTE).length && markIds(editor.state.doc, PROPOSAL_ADOPTED).length), 'one kind of mark at a time');
  if (only(editor).status === 'adopted') assert.deepEqual(shape(only(editor)), { status: 'adopted', current: 'replacement', touched: false });
  else assert.equal(editor.state.doc.textContent, 'Before target after');
  press(editor, undo);
  assert.equal(editor.state.doc.textContent, 'Before target after');
  assert.equal(only(editor).status, 'pending');
});

test('G13 typing elsewhere, a proposal, a look and a move away: the next undo takes back the typing', () => {
  const editor = editorFrom('Before target after');
  select(editor, 1);
  type(editor, 'foo ');
  editor.view.dispatch(closeHistory(editor.state.tr));
  const id = propose(editor);
  openSuggestion(editor, id);
  select(editor, 1);
  assert.equal(only(editor).status, 'pending');
  press(editor, undo);
  assert.equal(editor.state.doc.textContent, 'Before target after');
  assert.equal(only(editor).status, 'pending');
});

test('G13 open, type, undo, move away and redo: the typing comes back, and undo after it closes the proposal cleanly', () => {
  const editor = editorFrom('Before target after');
  const id = propose(editor);
  openSuggestion(editor, id);
  type(editor, 'x');
  press(editor, undo);
  assert.deepEqual(shape(only(editor)), { status: 'adopted', current: 'replacement', touched: false });
  select(editor, 1);
  assert.equal(only(editor).status, 'adopted', 'the history holds typing inside it, so it stays open');
  press(editor, redo);
  assert.deepEqual(shape(only(editor)), { status: 'adopted', current: 'replacementx', touched: true });
  press(editor, undo);
  press(editor, undo);
  assert.equal(editor.state.doc.textContent, 'Before target after');
  assert.equal(only(editor).status, 'pending');
  assert.deepEqual(markIds(editor.state.doc, PROPOSAL_ADOPTED), []);
});

test('G15 type, undo, open, redo, type, open again and undo everything: the file comes back exactly', () => {
  const editor = editorFrom('Before target after');
  const id = propose(editor);
  select(editor, 1);
  type(editor, 'x');
  press(editor, undo);
  openSuggestion(editor, id, 0);
  redo(editor.state, tr => editor.view.dispatch(tr));
  type(editor, 'x');
  openSuggestion(editor, id);
  while (undo(editor.state, tr => editor.view.dispatch(tr)));
  assert.equal(markdownOf(editor), 'Before target after');
  assert.equal(only(editor).status, 'pending');
});

test('G15 property: any run of opening, leaving, typing, deciding, undo and redo undoes back to the file it started from (10,000 seeded runs)', () => {
  const next = random(20261208);
  const pick = list => list[Math.floor(next() * list.length)];
  for (let run = 0; run < 10000; run++) {
    const editor = editorFrom('Before target after');
    const ids = [propose(editor, 'target', 'replacement'), propose(editor, 'after', 'later')];
    const log = [];
    for (let step = 0; step < 20; step++) {
      const op = pick(['accept', 'reject', 'reset', 'open', 'open0', 'leave', 'inside', 'type', 'undo', 'redo', 'close', 'backspace']);
      const id = pick(ids);
      log.push(`${op}:${id.slice(-1)}`);
      const item = suggestionsFor(editor).find(entry => entry.id === id);
      if (op === 'accept') acceptSuggestion(editor, id);
      else if (op === 'reject') rejectSuggestion(editor, id);
      else if (op === 'reset') resetSuggestion(editor, id);
      else if (op === 'open') openSuggestion(editor, id);
      else if (op === 'open0') openSuggestion(editor, id, 0);
      else if (op === 'leave') select(editor, 1);
      else if (op === 'inside' && item && item.to > item.from) select(editor, item.from + 1);
      else if (op === 'type') type(editor, pick(['x', 'yz']));
      else if (op === 'backspace') { const { from } = editor.state.selection; if (from > 1) editor.view.dispatch(editor.state.tr.delete(from - 1, from)); }
      else if (op === 'undo') undo(editor.state, tr => editor.view.dispatch(tr));
      else if (op === 'redo') redo(editor.state, tr => editor.view.dispatch(tr));
      else if (op === 'close') editor.view.dispatch(closeHistory(editor.state.tr));
    }
    const kinds = id => [PROPOSAL_QUOTE, PROPOSAL_ADOPTED].filter(name => markIds(editor.state.doc, name).includes(id));
    for (const id of ids) assert.ok(kinds(id).length <= 1, `${log.join(' ')}: one kind of mark per proposal`);
    let guard = 0;
    while (undo(editor.state, tr => editor.view.dispatch(tr)) && guard++ < 100);
    assert.equal(markdownOf(editor), 'Before target after', log.join(' '));
    while (redo(editor.state, tr => editor.view.dispatch(tr)) && guard++ < 200);
    assert.doesNotMatch(editor.state.doc.textContent, /targetreplacement|replacementtarget|afterlater|laterafter/, log.join(' '));
  }
});

// A paragraph dropped or pasted into the middle of a proposal's words splits its mark across paragraphs.
function splitWithParagraph(editor, at, text = 'Middle paragraph.') {
  const paragraph = content => schema.nodes.paragraph.create(null, content ? schema.text(content) : null);
  editor.view.dispatch(editor.state.tr.replace(at, at, new Slice(Fragment.fromArray([paragraph(), paragraph(text), paragraph()]), 1, 1)));
}

test('G14 a proposal split across paragraphs is no longer usable: leaving it keeps the paragraph between, and ⌘K works there', async () => {
  const { requestTarget } = await import('../src/inline-request.mjs');
  for (const opened of [true, false]) {
    const editor = editorFrom('Before target after\n\nTail paragraph.');
    const id = propose(editor);
    if (opened) openSuggestion(editor, id);
    splitWithParagraph(editor, only(editor).from + 3);
    assert.match(editor.state.doc.textContent, /Middle paragraph\./);
    assert.deepEqual({ status: only(editor).status, detached: only(editor).detached }, { status: 'invalid', detached: true }, `opened: ${opened}`);
    const middle = locateQuote(editor.state.doc, 'Middle');
    select(editor, middle.from);
    assert.equal(requestTarget(editor.state, () => '').kind, 'text', `opened: ${opened}: ⌘K in the paragraph between`);
    const inside = locateQuote(editor.state.doc, opened ? 'rep' : 'tar');
    select(editor, inside.from + 1);
    assert.equal(requestTarget(editor.state, () => '').kind, 'error', `opened: ${opened}: ⌘K on the proposal's own words`);
    const before = editor.state.doc.textContent;
    assert.equal(rejectSuggestion(editor, id), true);
    assert.equal(editor.state.doc.textContent, before, `opened: ${opened}: leaving it removes no words`);
    assert.deepEqual(suggestionsFor(editor), []);
    assert.deepEqual([...markIds(editor.state.doc, PROPOSAL_QUOTE), ...markIds(editor.state.doc, PROPOSAL_ADOPTED)], []);
    press(editor, undo);
    assert.equal(only(editor).status, 'invalid');
    assert.equal(acceptSuggestion(editor, id), false);
    assert.equal(resetSuggestion(editor, id), false);
  }
});

test('G6 an image put inside an opened proposal splits it: it is no longer usable, and nothing writes over the image', () => {
  const editor = editorFrom('Before target after');
  const id = propose(editor);
  openSuggestion(editor, id);
  editor.view.dispatch(editor.state.tr.insert(only(editor).from + 3, schema.nodes.image.create({ src: 'a.png', alt: 'alt' })));
  assert.deepEqual({ status: only(editor).status, detached: only(editor).detached }, { status: 'invalid', detached: true });
  select(editor, 1);
  assert.match(markdownOf(editor), /rep!\[alt\]\(a\.png\)lacement/);
  assert.equal(rejectSuggestion(editor, id), true);
  assert.match(markdownOf(editor), /^Before rep!\[alt\]\(a\.png\)lacement after$/);
  assert.deepEqual(suggestionsFor(editor), []);
});

// A small seeded generator, so the property test is the same on every run and every machine.
function random(seed) {
  let value = seed >>> 0;
  return () => { value = (value + 0x6d2b79f5) >>> 0; let t = value; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const WORDS = ['季節語', 'の', '辞書', 'は', '歳時記', 'から', '転載', 'を', '避ける', 'ため', '72行', 'CSV', 'を自作', 'しました', '。', 'alpha', 'beta', 'gamma', 'delta', '*star*', '_under_', '`tick`', '#', '1.', '「', '」', '、', 'and', 'or'];

test('U5 Markdown: a pending or untouched opened proposal writes the same bytes as no proposal; an edited one writes its words; no mark ever leaks (500 seeded cases)', () => {
  const next = random(20261207);
  const pick = list => list[Math.floor(next() * list.length)];
  let checked = 0;
  for (let round = 0; checked < 500 && round < 5000; round++) {
    const paragraphs = Array.from({ length: 1 + Math.floor(next() * 4) }, () => Array.from({ length: 3 + Math.floor(next() * 10) }, () => pick(WORDS)).join(next() < 0.5 ? ' ' : ''));
    const base = editorFrom(paragraphs.join('\n\n'));
    const plain = markdownOf(base);
    // ⌘K proposes only for unformatted words, so the quote comes from one plain run of text.
    const runs = [];
    base.state.doc.descendants(node => { if (node.isText && !node.marks.length && node.text.length >= 2) runs.push(node.text); });
    if (!runs.length) continue;
    const text = pick(runs);
    const start = Math.floor(next() * (text.length - 1)), length = 1 + Math.floor(next() * Math.min(12, text.length - start));
    const quote = text.slice(start, start + length);
    if (!quote.trim() || !locateQuote(base.state.doc, quote)) continue;
    const replacement = Array.from({ length: 1 + Math.floor(next() * 4) }, () => pick(WORDS)).join('');
    const editor = editorFrom(paragraphs.join('\n\n'));
    const id = propose(editor, quote, replacement);
    assert.equal(markdownOf(editor), plain, 'pending');
    openSuggestion(editor, id, Math.floor(next() * (replacement.length + 1)));
    assert.equal(markdownOf(editor), plain, 'opened, untouched');
    assert.equal(serializeSuggestions(editor.state)[0].status, 'pending');
    assert.equal(serializeSuggestions(editor.state)[0].current, undefined);
    const typed = pick(['X', 'ね', '', ' y']);
    if (typed) type(editor, typed); else { const { from, to } = only(editor); if (to - from > 1) editor.view.dispatch(editor.state.tr.delete(from, from + 1)); }
    const item = only(editor);
    // Expected: the same document with the opened words written as plain text over the original.
    const expected = editorFrom(paragraphs.join('\n\n'));
    const range = locateQuote(expected.state.doc, quote);
    expected.view.dispatch(item.current ? expected.state.tr.insertText(item.current, range.from, range.to) : expected.state.tr.delete(range.from, range.to));
    assert.equal(markdownOf(editor), item.touched ? markdownOf(expected) : plain, `edited ${JSON.stringify({ quote, replacement, typed })}`);
    const json = JSON.stringify(proposalFreeDoc(editor.state).toJSON());
    assert.doesNotMatch(json, /proposal/);
    assert.doesNotMatch(markdownOf(editor), /data-proposal|proposal(Quote|Adopted)/);
    checked++;
  }
  assert.equal(checked, 500);
});

test('U4 formatting counts: a proposal over formatted words is taken or left as before but never opens; formatting an opened one is an edit', () => {
  const mixed = editorFrom('Before **bold** target after');
  const formattedId = propose(mixed, 'bold target');
  assert.deepEqual({ status: only(mixed).status, formatted: only(mixed).formatted }, { status: 'pending', formatted: true });
  assert.equal(openSuggestion(mixed, formattedId), false);
  assert.equal(only(mixed).status, 'pending');
  assert.equal(rejectSuggestion(mixed, formattedId), true);
  assert.equal(markdownOf(mixed), 'Before **bold** target after', 'leaving it keeps the formatting');
  press(mixed, undo);
  assert.equal(acceptSuggestion(mixed, formattedId), true);
  assert.equal(markdownOf(mixed), 'Before **replacement** after', 'taking it gives the words the formatting the original starts with');
  press(mixed, undo);
  assert.equal(markdownOf(mixed), 'Before **bold** target after');

  const editor = editorFrom('Before **bold** target after');
  const id = propose(editor);
  const { from } = only(editor);
  editor.view.dispatch(editor.state.tr.addMark(from, from + 2, schema.marks.bold.create()));
  assert.deepEqual({ status: only(editor).status, formatted: only(editor).formatted }, { status: 'pending', formatted: true });
  assert.equal(openSuggestion(editor, id), false);
  press(editor, undo);
  assert.deepEqual({ status: only(editor).status, formatted: only(editor).formatted }, { status: 'pending', formatted: undefined });
  assert.equal(openSuggestion(editor, id), true);
  editor.view.dispatch(editor.state.tr.addMark(only(editor).from, only(editor).from + 3, schema.marks.bold.create()));
  assert.deepEqual({ status: only(editor).status, current: only(editor).current, touched: only(editor).touched }, { status: 'adopted', current: 'replacement', touched: true });
  select(editor, 1);
  assert.equal(only(editor).status, 'adopted', 'a formatted proposal is not closed as untouched');
  assert.equal(markdownOf(editor), 'Before **bold** **rep**lacement after');
  assert.equal(rejectSuggestion(editor, id), true);
  assert.equal(markdownOf(editor), 'Before **bold** target after');
  assert.throws(() => propose(editorFrom('Before ![alt](a.png) target'), 'Before alt target'), /Invalid suggestion/, 'an image is not words');
});

test('U6 the sidecar keeps pending and edited proposals and puts them back; an unedited opened one is saved as pending', () => {
  const editor = editorFrom('One target here.\n\nTwo other words.\n\nThree last line.');
  const pending = propose(editor, 'target', 'aim', { judgments: 2 });
  const adopted = propose(editor, 'other words', 'different words');
  const untouched = propose(editor, 'last line', 'final line');
  openSuggestion(editor, adopted);
  type(editor, ' now');
  openSuggestion(editor, untouched);
  const saved = serializeSuggestions(editor.state);
  assert.deepEqual(saved.map(item => [item.id, item.status, item.current]), [[pending, 'pending', undefined], [adopted, 'adopted', 'different words now'], [untouched, 'pending', undefined]]);
  assert.equal(saved[0].judgments, 2);
  assert.deepEqual(Object.keys(saved[1]), ['id', 'origin', 'request', 'base_revision', 'quote', 'occurrence', 'replacement', 'current', 'rationale', 'author', 'status', 'created_at']);

  const reloaded = editorFrom(markdownOf(editor));
  const restored = restoreSuggestions(reloaded, saved);
  assert.deepEqual(restored.map(item => [item.id, item.status]), [[pending, 'pending'], [adopted, 'adopted'], [untouched, 'pending']]);
  assert.equal(restored[1].current, 'different words now');
  assert.equal(undo(reloaded.state), false, 'restoring is outside history');
  assert.deepEqual(serializeSuggestions(reloaded.state), saved);
});

test('U6 a legacy sidecar still loads; a quote that is gone or appears twice shows as invalid until rejected', () => {
  const editor = editorFrom('First target. Second target. Unique phrase.');
  const legacy = [
    { id: 'legacy-pending', quote: 'Unique phrase.', replacement: 'Only phrase.', status: 'pending' },
    { id: 'legacy-invalid', quote: 'gone', replacement: 'x', status: 'invalid' },
    { id: 'ambiguous', quote: 'target', replacement: 'aim', status: 'pending' },
    { id: 'missing', quote: 'not here', replacement: 'x', status: 'pending' },
    { id: 'bad', quote: '', replacement: 'x', status: 'pending' },
    { id: 'bad-adopted', quote: 'First', replacement: 'x', status: 'adopted' },
  ];
  const restored = restoreSuggestions(editor, legacy);
  assert.deepEqual(restored.map(item => [item.id, item.status]), [['legacy-pending', 'pending'], ['legacy-invalid', 'invalid'], ['ambiguous', 'invalid'], ['missing', 'invalid']]);
  assert.deepEqual(markIds(editor.state.doc, PROPOSAL_QUOTE), ['legacy-pending']);
  assert.equal(acceptSuggestion(editor, 'missing'), false);
  assert.equal(rejectSuggestion(editor, 'missing'), true);
  assert.deepEqual(suggestionsFor(editor).map(item => item.id), ['legacy-pending', 'legacy-invalid', 'ambiguous']);
  assert.equal(serializeSuggestions(editor.state)[1].status, 'invalid');
  assert.equal(acceptSuggestion(editor, 'legacy-pending'), true);
  assert.equal(editor.state.doc.textContent, 'First target. Second target. Only phrase.');
});

test('U6 putting proposals back after the whole text is replaced keeps earlier records, so an undo past it still finds them', () => {
  const editor = editorFrom('Before target after\n\nOther line.');
  const accepted = propose(editor, 'Other line.', 'Another line.');
  acceptSuggestion(editor, accepted);
  const kept = propose(editor);
  const saved = serializeSuggestions(editor.state);
  editor.view.dispatch(editor.state.tr.replaceWith(0, editor.state.doc.content.size, schema.nodeFromJSON(manager.parse('Before target after\n\nAnother line.')).content));
  // Until they are put back, the replaced text has lost the proposals' marks without a decision.
  assert.deepEqual(suggestionsFor(editor).map(item => [item.id, item.status]), [[kept, 'invalid']]);
  restoreSuggestions(editor, saved, { keep: true });
  assert.deepEqual(suggestionsFor(editor).map(item => [item.id, item.status]), [[kept, 'pending']]);
  press(editor, undo); // the whole-text replacement
  press(editor, undo); // the accept
  assert.equal(editor.state.doc.child(1).textContent, 'Other line.');
  assert.deepEqual(suggestionsFor(editor).map(item => [item.id, item.status]), [[accepted, 'pending'], [kept, 'pending']]);
});

test('U7 a proposal that overlaps another is refused, and so is one whose quote does not match its range', () => {
  const editor = editorFrom('prefix target suffix');
  propose(editor, 'target');
  assert.throws(() => propose(editor, 'fix target'), /Overlapping suggestion/);
  assert.throws(() => propose(editor, 'target suf'), /Overlapping suggestion/);
  assert.doesNotThrow(() => propose(editor, 'suffix'));
  assert.throws(() => addSuggestion(editor, { id: 'wrong', quote: 'prefix', replacement: 'x', from: 1, to: 4, status: 'pending' }), /Invalid suggestion/);
  assert.throws(() => addSuggestion(editor, { ...suggestionsFor(editor)[0], from: 1, to: 7, quote: 'prefix' }), /Invalid suggestion/, 'duplicate id');
  openSuggestion(editor, suggestionsFor(editor)[0].id);
  assert.throws(() => propose(editor, 'replacement'), /Overlapping suggestion/);
});

test('U8 pasted and copied slices drop proposal marks but keep the words and other formatting', () => {
  const editor = editorFrom('Before **bold** target after');
  const id = propose(editor, 'target', 'aim');
  const { from, to } = only(editor);
  const slice = editor.state.doc.slice(from - 5, to);
  assert.ok(JSON.stringify(slice.toJSON()).includes(PROPOSAL_QUOTE));
  const stripped = stripSlice(slice);
  assert.ok(stripped instanceof Slice);
  assert.doesNotMatch(JSON.stringify(stripped.toJSON()), /proposal/);
  assert.match(JSON.stringify(stripped.toJSON()), /"bold"/);
  assert.equal(stripped.content.textBetween(0, stripped.content.size), 'bold target');
  // Pasting the stripped slice elsewhere adds no proposal: the same id never shows up twice.
  editor.view.dispatch(editor.state.tr.replace(editor.state.doc.content.size - 1, editor.state.doc.content.size - 1, stripped));
  assert.deepEqual(markIds(editor.state.doc, PROPOSAL_QUOTE), [id]);
  assert.equal(editor.state.doc.textContent, 'Before bold target afterbold target');
  assert.equal(only(editor).status, 'pending');
  assert.deepEqual(stripProposalMarks([{ type: 'text', text: 'a', marks: [{ type: PROPOSAL_ADOPTED, attrs: { id } }, { type: 'bold' }] }, { type: 'text', text: 'b', marks: [{ type: PROPOSAL_QUOTE, attrs: { id } }] }]), [{ type: 'text', text: 'a', marks: [{ type: 'bold' }] }, { type: 'text', text: 'b' }]);
});

test('U8 the marks read their own DOM back, so an IME commit or spellcheck keeps them', () => {
  const element = (attributes) => ({ getAttribute: name => attributes[name] ?? null, hasAttribute: name => name in attributes });
  for (const [name, flag] of [[PROPOSAL_QUOTE, 'data-proposal-quote'], [PROPOSAL_ADOPTED, 'data-proposal-adopted']]) {
    const rule = schema.marks[name].spec.parseDOM?.[0];
    assert.equal(rule?.tag, `span[${flag}][data-proposal-id]`);
    assert.deepEqual(rule.getAttrs(element({ [flag]: '', 'data-proposal-id': 'abc' })), { id: 'abc' });
    const rendered = schema.marks[name].spec.toDOM(schema.marks[name].create({ id: 'abc' }), true);
    assert.equal(rendered[1]['data-proposal-id'], 'abc');
    assert.ok(flag in rendered[1]);
  }
  assert.equal(schema.marks[PROPOSAL_ADOPTED].spec.inclusive, true);
  assert.equal(schema.marks[PROPOSAL_QUOTE].spec.inclusive, false);
});

test('the struck original beside an opened proposal stays when its paragraph is marked as changed', () => {
  const editor = editorFrom('target suffix\n\nSecond paragraph');
  const id = propose(editor);
  openSuggestion(editor, id, 0);
  const widgets = () => suggestionKey.getState(editor.state).decorations.find().filter(decoration => decoration.spec.key?.startsWith(`adopted-${id}`)).map(decoration => decoration.from);
  assert.deepEqual(widgets(), [1]);
  // The changed-paragraph marker rewrites the paragraph's node markup, a step that wraps the widget's position.
  editor.view.dispatch(editor.state.tr.setNodeMarkup(0, undefined, { ...editor.state.doc.firstChild.attrs }));
  assert.equal(only(editor).status, 'adopted');
  assert.deepEqual(widgets(), [1]);
});

test('the caret inside an opened proposal is found for ⌘Enter; outside it is not', () => {
  const editor = editorFrom('Before target after');
  const id = propose(editor);
  assert.equal(adoptedAtSelection(editor.state), null);
  openSuggestion(editor, id, 2);
  assert.equal(adoptedAtSelection(editor.state)?.id, id);
});

test('locateQuote finds one exact match across marks and blocks, and nothing for missing or repeated words', () => {
  const editor = editorFrom('First target. Second target.');
  assert.ok(locateQuote(editor.state.doc, 'First target.'));
  assert.equal(locateQuote(editor.state.doc, 'target'), null);
  assert.deepEqual(locateQuote(editor.state.doc, 'target', 2), { from: 22, to: 28 });
  assert.equal(locateQuote(editorFrom('aaa').state.doc, 'aa'), null);
  assert.equal(locateQuote(editorFrom('text').state.doc, ''), null);
  assert.deepEqual(locateQuote(editorFrom('prefix\n\ntarget').state.doc, 'target'), { from: 9, to: 15 });
  assert.deepEqual(locateQuote(editorFrom('**tar**get').state.doc, 'target'), { from: 1, to: 7 });
});
