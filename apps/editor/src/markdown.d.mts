import type { AnyExtension, JSONContent } from '@tiptap/core';
import type { MarkdownManager } from '@tiptap/markdown';
import type { Schema } from '@tiptap/pm/model';
// The editor's commands are typed by the kit that markdownExtensions() configures.
import type {} from '@tiptap/starter-kit';
import type {} from '@tiptap/extension-table';

export type FileStyle = { crlf: boolean; trailing: string };
export function markdownExtensions(options?: { codeBlock?: AnyExtension; image?: AnyExtension; footnote?: AnyExtension; protectedBlock?: AnyExtension }): AnyExtension[];
export function shieldManager(manager: MarkdownManager): MarkdownManager;
export function createMarkdownManager(extensions: AnyExtension[]): MarkdownManager;
export const ShieldedMarkdown: AnyExtension;
export function serializeMarkdown(manager: MarkdownManager, doc: JSONContent): string;
export function serializeBlocks(manager: MarkdownManager, doc: JSONContent): { blocks: string[]; markdown: string };
export function blockMarkdown(manager: MarkdownManager, node: JSONContent): string;
export function sourceBlocks(manager: MarkdownManager, schema: Schema, source: string): string[] | null;
export const TOP_LEVEL_BLOCKS: string[];
export function isEditableMarkdown(manager: MarkdownManager, schema: Schema, source: string): boolean;
export function readSource(manager: MarkdownManager, schema: Schema, source: string): { doc: JSONContent | null; blocks: string[] | null; editable: boolean };
export function fileStyle(markdown: string): FileStyle;
export function withFileStyle(markdown: string, style: FileStyle): string;
