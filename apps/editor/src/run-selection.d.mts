export type RunTargetLike = { finished?: boolean; optional?: boolean };
export type EditorRunLike<T extends RunTargetLike = RunTargetLike> = { key: string; relPath?: string; selection?: 'any' | 'all'; targets: T[] };

export function parseRunVersion(relPath: string | undefined): { group: string; version: number } | null;
export function activeEditorRuns<R extends { relPath?: string }>(runs: readonly R[] | undefined): R[];
export function isRunFinished(run: { selection?: 'any' | 'all'; targets?: readonly RunTargetLike[] } | undefined): boolean;
export function openRunOf<R extends EditorRunLike>(draft: { editorRuns?: readonly R[] } | undefined): R | undefined;
export function targetProgressOf(draft: { editorRuns?: readonly { relPath?: string; targets?: readonly RunTargetLike[] }[] } | undefined): { done: number; total: number } | null;
export function pickInitialTarget<T extends { finished?: boolean }>(targets: readonly T[] | undefined): T | null;
export function slugFromApiBase(apiBase: string | undefined): string | null;
