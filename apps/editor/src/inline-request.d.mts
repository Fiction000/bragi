import type { Editor } from '@tiptap/core';
import type { Node, Schema } from '@tiptap/pm/model';
import type { EditorState, Plugin, PluginKey, Transaction } from '@tiptap/pm/state';
import type { JSONContent } from '@tiptap/core';
import type { MarkdownManager } from '@tiptap/markdown';

export function inlineRequestRange(editor: Editor): { from: number; to: number; quote: string; context_before: string; context_after: string; occurrence: number } | { error: string };
export function locateInlineQuote(doc: Node, quote: string, occurrence: number, contextBefore?: string, contextAfter?: string): { from: number; to: number } | null;

export type InlineSpan = { from: number; to: number; markdown: string; text: string };
export type InlineMultiRange = { multi: true; from: number; to: number; paragraphs: number; spans: InlineSpan[] };
export const MAX_INLINE_PARAGRAPHS: number;
export function inlineMultiRange(state: Pick<EditorState, 'doc' | 'selection'>, serialize: (content: JSONContent[]) => string): InlineMultiRange | { error: string };
export function parseReplacementContent(manager: MarkdownManager, schema: Schema, markdown: string): JSONContent[] | null;
export function buildMultiTransaction(state: EditorState, spans: { from: number; to: number; markdown: string }[], replacements: (JSONContent[] | null)[], serialize: (content: JSONContent[]) => string): Transaction | { error: 'stale' };
export type InlineAnswer = 'rewrite' | 'delete' | 'advice';
export function inlineAnswer(quotes: string[], replacements: string[]): InlineAnswer;
export function deleteInlineRange(tr: Transaction, from: number, to: number): Transaction;
export const inlineTargetKey: PluginKey;
export const inlineTargetPlugin: Plugin;
export function inlineTargetSpans(state: EditorState): { from: number; to: number }[] | null;

export type RequestImage = { src: string; alt: string; title: string | null };
/** What ⌘K (and anything else that asks about a selection) acts on. */
export type RequestTarget =
  | { kind: 'text'; from: number; to: number; quote: string; occurrence: number; context_before: string; context_after: string }
  | { kind: 'multi'; from: number; to: number; paragraphs: number; spans: InlineSpan[] }
  | { kind: 'image'; pos: number; image: RequestImage; occurrence: number; context_before: string; context_after: string }
  | { kind: 'error'; message: string };
export type ImageAnswer = { action: 'update'; alt: string; title: string | null } | { action: 'remove' };
export function imageAttrs(node: Node): RequestImage;
export function imageRequestTarget(state: Pick<EditorState, 'doc' | 'selection'>): Extract<RequestTarget, { kind: 'image' | 'error' }> | null;
export function requestTarget(state: Pick<EditorState, 'doc' | 'selection'>, serialize: (content: JSONContent[]) => string): RequestTarget;
export function liveImageAt(doc: Node, pos: number, image: RequestImage): Node | null;
export function buildImageTransaction(state: EditorState, pos: number, image: RequestImage, answer: ImageAnswer): Transaction | { error: 'stale' };
