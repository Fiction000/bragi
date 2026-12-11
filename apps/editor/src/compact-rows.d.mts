export type CompactRow = { c: 1; slug: string; title: string; folder?: string; file?: string; updatedAt?: string; placeholders?: string[] };
export const COMPACT_HEADERS: Record<string, string>;
export function expandRow<T>(row: T | CompactRow): T;
export function compactRow<T extends { slug: string }>(row: T): T | CompactRow;
