export type DiffSegment = { type: 'same' | 'del' | 'ins'; text: string };
export type EditPassage = { id: number; before: string; after: string; segments: DiffSegment[] };
export function tokenDiff(before: string, after: string, lang?: string): DiffSegment[];
export function charDiff(before: string, after: string, lang?: string): DiffSegment[];
export function compactSegments(segments: DiffSegment[], context?: number): DiffSegment[];
export function summarizeEdits(before: string, after: string): { total: number; passages: EditPassage[] };
export function pickNextDraft(drafts: { title: string; waitingOn: string; stage: string; archived?: boolean; hasRepo?: boolean; prs?: readonly unknown[]; editorRuns?: { key: string; relPath?: string; listedAt?: string; selection?: 'any' | 'all'; targets: { finished: boolean; optional?: boolean; editedAt?: string; finishedAt?: string }[] }[] }[], hereKey: string): { title: string; href: string } | null;
