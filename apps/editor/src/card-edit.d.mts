import type { JSONContent } from '@tiptap/core';
import type { Schema } from '@tiptap/pm/model';
import type { MarkdownManager } from '@tiptap/markdown';

export function cardEditKey(event: { key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; isComposing: boolean; keyCode: number }): 'accept' | 'close' | null;
export function editedReplacements(manager: MarkdownManager, schema: Schema, texts: string[]): { content: (JSONContent[] | null)[] } | { invalid: number[] };
