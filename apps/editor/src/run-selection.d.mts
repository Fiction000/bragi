export type RunTargetLike = { finished?: boolean; optional?: boolean; editedAt?: string; finishedAt?: string };
export type EditorRunLike<T extends RunTargetLike = RunTargetLike> = { key: string; relPath?: string; selection?: 'any' | 'all'; listedAt?: string; targets: T[] };

export function parseRunVersion(relPath: string | undefined): { group: string; version: number } | null;
export function activeEditorRuns<R extends { relPath?: string; listedAt?: string; selection?: 'any' | 'all'; targets?: readonly RunTargetLike[] }>(runs: readonly R[] | undefined, defaultSelection?: 'any' | 'all'): R[];
export function isRunFinished(run: { selection?: 'any' | 'all'; targets?: readonly RunTargetLike[] } | undefined, defaultSelection?: 'any' | 'all'): boolean;
export function defaultSelectionOf(draft: { hasRepo?: boolean; prs?: readonly unknown[] } | undefined): 'any' | 'all';
export function openRunOf<R extends EditorRunLike>(draft: { hasRepo?: boolean; prs?: readonly unknown[]; editorRuns?: readonly R[] } | undefined): R | undefined;
export function targetProgressOf(draft: { hasRepo?: boolean; prs?: readonly unknown[]; editorRuns?: readonly { relPath?: string; listedAt?: string; selection?: 'any' | 'all'; targets?: readonly RunTargetLike[] }[] } | undefined): { done: number; total: number } | null;
export function pickInitialTarget<T extends { finished?: boolean }>(targets: readonly T[] | undefined): T | null;
export function slugFromApiBase(apiBase: string | undefined): string | null;
