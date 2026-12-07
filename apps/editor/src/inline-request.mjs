import { Fragment } from '@tiptap/pm/model';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { t } from './i18n.ts';

export function inlineRequestRange(editor) {
  const { doc, selection } = editor.state;
  const { $from, $to, from, to } = selection;
  if ($from.parent !== $to.parent || $from.parent.type.name !== 'paragraph') return { error: t('inline.unsupported') };
  const paragraph = $from.parent;
  let plain = paragraph.childCount > 0;
  paragraph.forEach(node => { if (!node.isText || node.marks.length) plain = false; });
  if (!plain) return { error: t('inline.unsupported') };
  const quote = from === to ? paragraph.textContent : doc.textBetween(from, to, '');
  if (!quote || !quote.trim()) return { error: t('inline.unsupported') };
  const offsetFrom = from === to ? 0 : $from.parentOffset;
  const offsetTo = from === to ? paragraph.content.size : $to.parentOffset;
  const start = $from.start();
  const rangeFrom = start + offsetFrom;
  const rangeTo = start + offsetTo;
  const context_before = paragraph.textContent.slice(0, offsetFrom).slice(-300);
  const context_after = paragraph.textContent.slice(offsetTo, offsetTo + 300);
  let occurrence = 0;
  let matches = 0;
  doc.descendants((node, position) => {
    if (node.type.name !== 'paragraph') return;
    let isPlain = node.childCount > 0;
    node.forEach(child => { if (!child.isText || child.marks.length) isPlain = false; });
    if (!isPlain) return;
    let offset = -1;
    while ((offset = node.textContent.indexOf(quote, offset + 1)) !== -1) {
      if (contextMatches(node.textContent, offset, quote.length, context_before, context_after)) {
        matches++;
        if (position + 1 + offset <= rangeFrom) occurrence++;
      }
    }
  });
  if (matches !== 1) return { error: t('inline.ambiguous') };
  return { from: rangeFrom, to: rangeTo, quote, context_before, context_after, occurrence };
}

function contextMatches(text, offset, quoteLength, contextBefore, contextAfter) {
  const actualBefore = text.slice(0, offset);
  const actualAfter = text.slice(offset + quoteLength);
  const beforeMatches = contextBefore.length === 300 ? actualBefore.endsWith(contextBefore) : actualBefore === contextBefore;
  const afterMatches = contextAfter.length === 300 ? actualAfter.startsWith(contextAfter) : actualAfter === contextAfter;
  return beforeMatches && afterMatches;
}

export function locateInlineQuote(doc, quote, occurrence, contextBefore = '', contextAfter = '') {
  let seen = 0;
  let matches = 0;
  let found = null;
  doc.descendants((node, position) => {
    if (node.type.name !== 'paragraph') return;
    let plain = node.childCount > 0;
    node.forEach(child => { if (!child.isText || child.marks.length) plain = false; });
    if (!plain) return;
    const text = node.textContent;
    let offset = -1;
    while ((offset = text.indexOf(quote, offset + 1)) !== -1) {
      if (!contextMatches(text, offset, quote.length, contextBefore, contextAfter)) continue;
      matches++;
      if (++seen === occurrence) found = { from: position + 1 + offset, to: position + 1 + offset + quote.length };
    }
  });
  return matches === 1 ? found : null;
}

// ---- Multi-paragraph and formatted selections -------------------------------------------------------------------
// The selection is cut into one span per paragraph (a span is inline content only, so a paragraph's block type and
// its neighbours can never change). Each span travels as Markdown, so bold, italic, code and links survive the round trip.

export const MAX_INLINE_PARAGRAPHS = 12;
const CONTAINERS = new Set(['blockquote', 'bulletList', 'orderedList', 'listItem', 'taskList', 'taskItem']);
const OPAQUE_INLINE = new Set(['footnoteRef', 'image']);
const SPACE = /^[\s\u3000]+/;
const TRAILING_SPACE = /[\s\u3000]+$/;

/** Spans for a selection that crosses paragraphs or carries formatting: `{ from, to, paragraphs, spans: [{ from, to, markdown, text }] }` or `{ error }`. */
export function inlineMultiRange(state, serialize) {
  const { doc, selection } = state;
  const { from, to, empty } = selection;
  const paragraphs = [];
  let protectedHit = false, unsupported = false;
  const scan = (node, pos) => {
    if (node.type.name === 'protectedBlock') { protectedHit = true; return false; }
    if (node.isTextblock) { if (node.type.name === 'paragraph') paragraphs.push({ node, pos }); else unsupported = true; return false; }
    if (node.isBlock && !CONTAINERS.has(node.type.name)) { unsupported = true; return false; }
    return true;
  };
  if (empty) {
    const $pos = selection.$from;
    if ($pos.parent.type.name !== 'paragraph') return { error: t('inline.multiUnsupported') };
    paragraphs.push({ node: $pos.parent, pos: $pos.before() });
  } else doc.nodesBetween(from, to, scan);
  if (protectedHit) return { error: t('inline.protected') };
  if (unsupported) return { error: t('inline.multiUnsupported') };
  const spans = [];
  for (const { node, pos } of paragraphs) {
    const start = pos + 1;
    let spanFrom = empty ? start : Math.max(from, start), spanTo = empty ? start + node.content.size : Math.min(to, start + node.content.size);
    if (spanTo <= spanFrom) continue;
    let slice = node.content.cut(spanFrom - start, spanTo - start);
    let opaque = false;
    slice.forEach(child => { if (OPAQUE_INLINE.has(child.type.name)) opaque = true; });
    if (opaque) return { error: t('inline.protected') };
    // Whitespace at the edges would not survive being written as Markdown, so it stays outside the span.
    const lead = slice.firstChild?.isText ? (slice.firstChild.text.match(SPACE)?.[0].length ?? 0) : 0;
    const trail = slice.lastChild?.isText ? (slice.lastChild.text.match(TRAILING_SPACE)?.[0].length ?? 0) : 0;
    if (lead || trail) {
      if (lead + trail >= slice.size) continue;
      spanFrom += lead; spanTo -= trail;
      slice = node.content.cut(spanFrom - start, spanTo - start);
    }
    const text = slice.textBetween(0, slice.size, '', '\n');
    if (!text.trim()) continue;
    const markdown = serialize(slice.toJSON() ?? []);
    if (!markdown.trim()) continue;
    spans.push({ from: spanFrom, to: spanTo, markdown, text });
  }
  if (!spans.length) return { error: t('inline.multiUnsupported') };
  if (spans.length > MAX_INLINE_PARAGRAPHS) return { error: t('inline.tooMany', { n: MAX_INLINE_PARAGRAPHS }) };
  return { multi: true, from: spans[0].from, to: spans.at(-1).to, paragraphs: spans.length, spans };
}

/** The inline content (JSON) of a replacement, or null unless it reads back as exactly one plain paragraph. */
export function parseReplacementContent(manager, schema, markdown) {
  const source = String(markdown ?? '').trim();
  if (!source || /\n\s*\n/.test(source)) return null;
  try {
    const parsed = manager.parse(source);
    if (parsed?.content?.length !== 1 || parsed.content[0].type !== 'paragraph') return null;
    const content = parsed.content[0].content;
    if (!Array.isArray(content) || !content.length) return null;
    if (content.some(node => OPAQUE_INLINE.has(node.type))) return null;
    schema.nodeFromJSON(parsed.content[0]);
    return content;
  } catch { return null; }
}

function currentSpanMarkdown(state, span, serialize) {
  if (span.from < 0 || !(span.to > span.from) || span.to > state.doc.content.size) return null;
  const $from = state.doc.resolve(span.from), $to = state.doc.resolve(span.to);
  if ($from.parent !== $to.parent || $from.parent.type.name !== 'paragraph') return null;
  return serialize($from.parent.content.cut($from.parentOffset, $to.parentOffset).toJSON() ?? []);
}

/** What an answer proposes: every span unchanged is advice to keep the text, every span empty is a removal. */
export function inlineAnswer(quotes, replacements) {
  if (replacements.every((replacement, index) => replacement === quotes[index])) return 'advice';
  return replacements.every(replacement => replacement === '') ? 'delete' : 'rewrite';
}

/**
 * Removes `from..to` from its paragraph. A paragraph left with nothing goes too, unless it is the only block its parent
 * holds; one space that separated the removed text from its neighbour goes with it, so no double space is left behind.
 */
export function deleteInlineRange(tr, from, to) {
  const $from = tr.doc.resolve(from), $to = tr.doc.resolve(to);
  if (from === $from.start() && to === $to.end() && $from.parent === $to.parent && $from.node(-1).childCount > 1) return tr.delete($from.before(), $from.after());
  const before = from > $from.start() ? tr.doc.textBetween(from - 1, from) : '';
  const after = to < $to.end() ? tr.doc.textBetween(to, to + 1) : '';
  if (before === ' ' && (after === ' ' || after === '')) return tr.delete(from - 1, to);
  if (before === '' && after === ' ') return tr.delete(from, to + 1);
  return tr.delete(from, to);
}

/** One transaction that replaces every span (a null replacement removes it), or `{ error: 'stale' }` when any span no longer reads as the Markdown that was sent. */
export function buildMultiTransaction(state, spans, replacements, serialize) {
  if (spans.length !== replacements.length) return { error: 'stale' };
  for (const span of spans) if (currentSpanMarkdown(state, span, serialize) !== span.markdown) return { error: 'stale' };
  const tr = state.tr;
  for (let index = spans.length - 1; index >= 0; index--) {
    if (replacements[index] === null) deleteInlineRange(tr, spans[index].from, spans[index].to);
    else tr.replaceWith(spans[index].from, spans[index].to, Fragment.fromJSON(state.schema, replacements[index]));
  }
  return tr;
}

export const inlineTargetKey = new PluginKey('inlineTarget');

/** Keeps the spans being rewritten highlighted (the editor loses its own selection while ⌘K has focus) and mapped through edits. */
export const inlineTargetPlugin = new Plugin({
  key: inlineTargetKey,
  state: {
    init: () => null,
    apply(transaction, current) {
      const meta = transaction.getMeta(inlineTargetKey);
      if (meta?.clear) return null;
      const spans = meta?.spans ?? current;
      if (!spans) return null;
      if (meta?.spans || !transaction.docChanged) return spans;
      return spans.map(span => {
        const from = transaction.mapping.map(span.from, 1), to = transaction.mapping.map(span.to, -1);
        return { from, to: Math.max(from, to) };
      });
    },
  },
  props: {
    decorations(state) {
      const spans = inlineTargetKey.getState(state);
      if (!spans) return null;
      const live = spans.filter(span => span.to > span.from && span.to <= state.doc.content.size);
      return live.length ? DecorationSet.create(state.doc, live.map(span => Decoration.inline(span.from, span.to, { class: 'inline-target' }))) : null;
    },
  },
});

export const inlineTargetSpans = state => inlineTargetKey.getState(state) ?? null;
