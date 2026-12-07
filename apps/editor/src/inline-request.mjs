import { Fragment } from '@tiptap/pm/model';
import { NodeSelection, Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { t } from './i18n.ts';
import { PROPOSAL_ADOPTED, PROPOSAL_QUOTE, proposalRanges, suggestionsIn } from './suggestions.mjs';

// A proposal's mark is how the editor shows it, not formatting: a paragraph holding one is still plain text.
const formatted = node => node.marks.some(mark => mark.type.name !== PROPOSAL_QUOTE && mark.type.name !== PROPOSAL_ADOPTED);

export function inlineRequestRange(editor) {
  const { doc, selection } = editor.state;
  const { $from, $to, from, to } = selection;
  if ($from.parent !== $to.parent || $from.parent.type.name !== 'paragraph') return { error: t('inline.unsupported') };
  const paragraph = $from.parent;
  let plain = paragraph.childCount > 0;
  paragraph.forEach(node => { if (!node.isText || formatted(node)) plain = false; });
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
    node.forEach(child => { if (!child.isText || formatted(child)) isPlain = false; });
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
    node.forEach(child => { if (!child.isText || formatted(child)) plain = false; });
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
const CONTAINERS = new Set(['blockquote', 'bulletList', 'orderedList', 'listItem', 'taskList', 'taskItem', 'table', 'tableRow', 'tableCell', 'tableHeader']);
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
    let opaque = null;
    slice.forEach(child => { if (OPAQUE_INLINE.has(child.type.name)) opaque ??= child.type.name; });
    if (opaque) return { error: t(opaque === 'image' ? 'inline.imageMixed' : 'inline.protected') };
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

// ---- Images ----------------------------------------------------------------------------------------------------------
// An image is asked about as a whole: its alt text and title can change, it can go, or the answer is advice or a brief
// for redrawing it. Its `src` is never part of an answer.

const CONTEXT = 300;
const IMAGE = 'image';
export const imageAttrs = node => ({ src: String(node.attrs.src ?? ''), alt: String(node.attrs.alt ?? ''), title: node.attrs.title ? String(node.attrs.title) : null });
const sameImage = (a, b) => a.src === b.src && a.alt === b.alt && (a.title ?? null) === (b.title ?? null);

function imageTarget(doc, pos) {
  const image = imageAttrs(doc.nodeAt(pos));
  let occurrence = 0;
  doc.nodesBetween(0, pos + 1, (node, at) => { if (node.type.name === IMAGE && at <= pos && sameImage(imageAttrs(node), image)) occurrence++; });
  const context_before = doc.textBetween(0, pos, '\n', '').replace(/\n+$/, '').slice(-CONTEXT);
  const context_after = doc.textBetween(pos + 1, doc.content.size, '\n', '').replace(/^\n+/, '').slice(0, CONTEXT);
  return { kind: 'image', pos, image, occurrence, context_before, context_after };
}

/**
 * The image a selection asks about: a selected image, a range holding one image and no text, or a caret in a paragraph
 * that holds only one image. An image together with text, or two images, is an error; a selection with no image is null.
 */
export function imageRequestTarget(state) {
  const { doc, selection } = state;
  if (selection instanceof NodeSelection) return selection.node.type.name === IMAGE ? imageTarget(doc, selection.from) : null;
  const images = [];
  let text = false;
  if (selection.empty) {
    const { parent } = selection.$from;
    if (parent.type.name !== 'paragraph') return null;
    parent.forEach((child, offset) => { if (child.type.name === IMAGE) images.push(selection.$from.start() + offset); else if (!child.isText || child.text.trim()) text = true; });
    return images.length === 1 && !text ? imageTarget(doc, images[0]) : null;
  }
  doc.nodesBetween(selection.from, selection.to, (node, pos) => { if (node.type.name === IMAGE) images.push(pos); });
  if (!images.length) return null;
  text = doc.textBetween(selection.from, selection.to, ' ', ' ').trim() !== '';
  return images.length === 1 && !text ? imageTarget(doc, images[0]) : { kind: 'error', message: t('inline.imageMixed') };
}

/**
 * What ⌘K acts on: an image, a plain quote in one paragraph, a multi-paragraph or formatted range, or why none can be.
 * `serialize` writes inline content as Markdown, for multi-paragraph spans.
 */
export function requestTarget(state, serialize) {
  const image = imageRequestTarget(state);
  if (image) return image;
  // A caret between blocks (a gap cursor) is in no paragraph: nothing there to ask about, and no proposal's words.
  if (state.selection.empty && state.selection.$from.depth === 0) return { kind: 'error', message: t('inline.unsupported') };
  if (overlapsProposal(state)) return { kind: 'error', message: t('inline.overlapsProposal') };
  const single = inlineRequestRange({ state });
  if (!('error' in single)) return { kind: 'text', ...single };
  // Only a range the one-paragraph, unformatted path can't take goes on to the multi-paragraph path.
  if (single.error !== t('inline.unsupported')) return { kind: 'error', message: single.error };
  const multi = inlineMultiRange(state, serialize);
  if ('error' in multi) return { kind: 'error', message: multi.error };
  const { multi: _, ...rest } = multi;
  return { kind: 'multi', ...rest };
}

// A request over words a proposal still marks (pending, opened, or invalid after an edit) would rewrite them out from
// under it, and its answer could not be added there: the same overlap `addSuggestion` refuses.
function overlapsProposal(state) {
  const { selection } = state;
  const range = selection.empty ? { from: selection.$from.start(), to: selection.$from.end() } : selection;
  // A proposal in pieces counts only where its pieces are, never across what lies between them.
  return suggestionsIn(state).some(item => proposalRanges(item).some(span => span.from < range.to && span.to > range.from));
}

/** The image still at `pos` exactly as it was asked about, or null when it changed, moved or went. */
export function liveImageAt(doc, pos, image) {
  if (!Number.isInteger(pos) || pos < 0 || pos >= doc.content.size) return null;
  const node = doc.nodeAt(pos);
  return node?.type.name === IMAGE && sameImage(imageAttrs(node), image) ? node : null;
}

/**
 * One transaction that applies an image answer at `pos` (`update` sets alt and title, `remove` takes the image out), or
 * `{ error: 'stale' }` when the image there is no longer the one that was asked about. `src` always stays as it is.
 */
export function buildImageTransaction(state, pos, image, answer) {
  const node = liveImageAt(state.doc, pos, image);
  if (!node) return { error: 'stale' };
  const tr = state.tr;
  if (answer.action === 'remove') return deleteInlineRange(tr, pos, pos + node.nodeSize);
  if (answer.action !== 'update') return { error: 'stale' };
  const alt = typeof answer.alt === 'string' ? answer.alt : node.attrs.alt;
  const title = answer.title === undefined ? node.attrs.title : answer.title || null;
  return tr.setNodeMarkup(pos, undefined, { ...node.attrs, alt, title, src: node.attrs.src });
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
