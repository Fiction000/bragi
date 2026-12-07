import type { Node } from '@tiptap/core';

export function isAllowedImageSrc(src: unknown): boolean;
export function imageUrlFor(src: string, options?: { apiBase?: string; targetId?: string }): string;
export function renderImageMarkdown(attrs: { src: string; alt?: string; title?: string | null; size?: string | null }): string;
export const ImageNode: Node<{ resolveSrc: (src: string) => string }>;
