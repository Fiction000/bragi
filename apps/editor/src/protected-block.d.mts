import type { Node } from '@tiptap/core';

export type ProtectedKind = 'footnote' | 'callout' | 'comment' | 'details' | 'html' | 'markdown';
export function protectedKind(raw: string): ProtectedKind;
export function normalizeRaw(raw: unknown): string;
export function rawParts(raw: string): { text: string; lines: number }[] | null;
export const ProtectedBlock: Node;
export const FootnoteRef: Node<{ label: (id: string) => string }>;
