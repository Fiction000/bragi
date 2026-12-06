import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getSchema } from '@tiptap/core';
import { EditorState, TextSelection } from '@tiptap/pm/state';
import { createMarkdownManager, markdownExtensions, serializeMarkdown } from '../src/markdown.mjs';
import { buildMultiTransaction, inlineMultiRange, inlineTargetKey, inlineTargetPlugin, inlineTargetSpans, parseReplacementContent } from '../src/inline-request.mjs';

const extensions = markdownExtensions();
const manager = createMarkdownManager(extensions);
const schema = getSchema(extensions);
const serialize = content => serializeMarkdown(manager, { type: 'doc', content: [{ type: 'paragraph', content }] }).trim();
const docOf = md => schema.nodeFromJSON(manager.parse(md));
const save = doc => serializeMarkdown(manager, doc.toJSON());

// Position of the `offset`-th character of the first text occurrence of `needle` in the document.
function posOf(doc, needle, offset = 0) {
  let found = -1;
  doc.descendants((node, pos) => {
    if (found >= 0 || !node.isText) return;
    const at = node.text.indexOf(needle);
    if (at >= 0) found = pos + at + offset;
  });
  if (found < 0) throw new Error(`not found: ${needle}`);
  return found;
}
function stateFor(md, fromNeedle, toNeedle, toOffset = toNeedle.length) {
  const doc = docOf(md);
  const from = posOf(doc, fromNeedle), to = posOf(doc, toNeedle, toOffset);
  return EditorState.create({ schema, doc, selection: TextSelection.create(doc, from, to), plugins: [inlineTargetPlugin] });
}

const TWO = '# 題\n\n駅の時刻表を眺めている。終電は、ただの最後の一本ではない。\n\nつまり終電とは、何時まで走れるかではない。\n\n最後の段落。\n';

test('a selection across two paragraphs yields one span per paragraph, cut at the selection edges', () => {
  const range = inlineMultiRange(stateFor(TWO, '終電は、', 'つまり終電とは、何時まで'), serialize);
  assert.equal(range.error, undefined);
  assert.equal(range.paragraphs, 2);
  assert.deepEqual(range.spans.map(span => span.markdown), ['終電は、ただの最後の一本ではない。', 'つまり終電とは、何時まで']);
  assert.ok(range.spans[0].to < range.spans[1].from);
  assert.equal(range.from, range.spans[0].from);
  assert.equal(range.to, range.spans[1].to);
});

test('bold, italic, code and links inside the selection are carried as Markdown, not refused', () => {
  const md = '前置き **太字** と _斜体_ と `code` と [リンク](https://example.com/a) の後ろ。\n';
  const range = inlineMultiRange(stateFor(md, '前置き', '後ろ。', 3), serialize);
  assert.equal(range.error, undefined);
  assert.equal(range.paragraphs, 1);
  assert.equal(range.spans[0].markdown, '前置き **太字** と _斜体_ と `code` と [リンク](https://example.com/a) の後ろ。');
});

test('a cursor in a formatted paragraph selects that whole paragraph', () => {
  const md = '一行目 **強調** です。\n\n次。\n';
  const doc = docOf(md);
  const at = posOf(doc, '一行目', 1);
  const state = EditorState.create({ schema, doc, selection: TextSelection.create(doc, at), plugins: [inlineTargetPlugin] });
  const range = inlineMultiRange(state, serialize);
  assert.equal(range.spans.length, 1);
  assert.equal(range.spans[0].markdown, '一行目 **強調** です。');
});

test('a selection that overlaps a protected block is refused, naming the protected block', () => {
  const md = '前の段落です。\n\n<details>\n<summary>x</summary>\n\n中身\n\n</details>\n\n後の段落です。\n';
  const range = inlineMultiRange(stateFor(md, '前の段落', '後の段落', 4), serialize);
  assert.equal(range.spans, undefined);
  assert.match(range.error, /原文のまま/);
});

test('a footnote reference or image inside the selection is refused as protected', () => {
  const md = '本文です[^1]。\n\n続きです。\n\n[^1]: 注\n';
  const range = inlineMultiRange(stateFor(md, '本文です', '続きです', 4), serialize);
  assert.match(range.error ?? '', /原文のまま/);
});

test('headings, code blocks and more than twelve paragraphs are refused', () => {
  assert.match(inlineMultiRange(stateFor(TWO, '題', '終電は、'), serialize).error, /段落/);
  const many = Array.from({ length: 13 }, (_, i) => `段落${i + 1}です。`).join('\n\n');
  assert.match(inlineMultiRange(stateFor(many, '段落1です', '段落13です', 5), serialize).error, /12/);
});

test('applying replacements rewrites only the selected spans and the saved Markdown stays faithful', () => {
  const md = '先頭の段落。\n\n駅の時刻表を眺めている。終電は **重い** 一本だ。\n\nつまり終電とは何かという話。次の文。\n\n末尾の段落。\n';
  const state = stateFor(md, '終電は', 'つまり終電とは何かという話。');
  const range = inlineMultiRange(state, serialize);
  assert.equal(range.paragraphs, 2);
  const replacements = ['終電は [一本](https://example.com) だ。', 'つまり終電とは約束だ。'].map(text => parseReplacementContent(manager, schema, text));
  assert.ok(replacements.every(Array.isArray));
  const tr = buildMultiTransaction(state, range.spans, replacements, serialize);
  assert.equal(tr.error, undefined);
  const next = state.apply(tr);
  assert.equal(save(next.doc), '先頭の段落。\n\n駅の時刻表を眺めている。終電は [一本](https://example.com) だ。\n\nつまり終電とは約束だ。次の文。\n\n末尾の段落。');
});

test('a span edited after the request went out is stale and nothing is applied', () => {
  const state = stateFor(TWO, '終電は、', 'つまり終電とは、何時まで');
  const range = inlineMultiRange(state, serialize);
  const edited = state.apply(state.tr.insertText('X', range.spans[1].from + 2));
  const mapped = inlineTargetSpans(edited) ?? range.spans;
  const tr = buildMultiTransaction(edited, range.spans.map((span, i) => ({ ...span, ...(mapped[i] ?? {}) })), [[{ type: 'text', text: 'a' }], [{ type: 'text', text: 'b' }]], serialize);
  assert.equal(tr.error, 'stale');
});

test('the target plugin maps spans through edits elsewhere and drops them on clear', () => {
  const state = stateFor(TWO, '終電は、', 'つまり終電とは、何時まで');
  const range = inlineMultiRange(state, serialize);
  let next = state.apply(state.tr.setMeta(inlineTargetKey, { spans: range.spans.map(({ from, to }) => ({ from, to })) }));
  next = next.apply(next.tr.insertText('追加', 2));
  const mapped = inlineTargetSpans(next);
  assert.equal(mapped[0].from, range.spans[0].from + 2);
  assert.equal(mapped[1].to, range.spans[1].to + 2);
  next = next.apply(next.tr.insertText('!', mapped[0].to));
  assert.equal(inlineTargetSpans(next)[0].to, mapped[0].to, 'typing at the end edge is outside the span');
  next = next.apply(next.tr.setMeta(inlineTargetKey, { clear: true }));
  assert.equal(inlineTargetSpans(next), null);
});

test('replacement text that is not exactly one paragraph of inline Markdown is refused', () => {
  const ok = parseReplacementContent(manager, schema, '短く **言い切る**。');
  assert.ok(Array.isArray(ok));
  for (const bad of ['# 見出し', '- 箇条書き', '1. 番号', '> 引用', '二つ\n\nの段落', '<div>html</div>', '```\ncode\n```', '', '   ']) {
    assert.equal(parseReplacementContent(manager, schema, bad), null, JSON.stringify(bad));
  }
});

test('whitespace at the selection edges stays outside the span, so it is never rewritten', () => {
  const md = '前の文。 この文だけ 。後ろ。\n\n次の段落です。\n';
  const doc = docOf(md);
  const from = posOf(doc, '前の文。') + 4, to = posOf(doc, '次の段落です') + 3;
  const state = EditorState.create({ schema, doc, selection: TextSelection.create(doc, from, to), plugins: [inlineTargetPlugin] });
  const range = inlineMultiRange(state, serialize);
  assert.equal(range.spans[0].markdown, 'この文だけ 。後ろ。');
  assert.equal(doc.textBetween(range.spans[0].from, range.spans[0].from + 1), 'こ');
});

test('a reply with a different number of paragraphs than the spans is never applied', () => {
  const state = stateFor(TWO, '終電は、', 'つまり終電とは、何時まで');
  const range = inlineMultiRange(state, serialize);
  assert.equal(buildMultiTransaction(state, range.spans, [[{ type: 'text', text: 'a' }]], serialize).error, 'stale');
});

test('a span whose positions fell outside the document is stale, not an exception', () => {
  const state = stateFor(TWO, '終電は、', 'つまり終電とは、何時まで');
  const range = inlineMultiRange(state, serialize);
  for (const bad of [{ ...range.spans[0], from: -1 }, { ...range.spans[0], to: state.doc.content.size + 5 }]) {
    assert.equal(buildMultiTransaction(state, [bad], [[{ type: 'text', text: 'a' }]], serialize).error, 'stale');
  }
});
