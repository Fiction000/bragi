export type ConflictBlock = { status: 'unchanged' | 'external_only' | 'author_only' | 'conflict'; base: string; external: string; author: string };
export type ConflictView = {
  conflicted: true;
  externalDeleted: boolean;
  originHash: string;
  currentHash: string | null;
  revision: string;
  baseText: string;
  externalText: string;
  authorText: string;
  diff: { blocks: ConflictBlock[]; hasConflicts: boolean };
};
export type ConflictResolution = 'adopt_external' | 'keep_author' | 'manual';

export function mergeDraft(blocks: ConflictBlock[]): string;
export function resolveConflictBody(conflict: ConflictView | null, resolution: ConflictResolution, baseRevision: string, mergedMarkdown?: string):
  { resolution: ConflictResolution; baseRevision: string; expectedExternalHash: string; mergedMarkdown?: string } | null;
