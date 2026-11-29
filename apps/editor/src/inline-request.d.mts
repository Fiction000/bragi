import type { Editor } from '@tiptap/core';
import type { Node } from '@tiptap/pm/model';

export function inlineRequestRange(editor: Editor): { from: number; to: number; quote: string; context_before: string; context_after: string; occurrence: number } | { error: string };
export function locateInlineQuote(doc: Node, quote: string, occurrence: number, contextBefore?: string, contextAfter?: string): { from: number; to: number } | null;
