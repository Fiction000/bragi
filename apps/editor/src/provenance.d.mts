export function withArticleTitle(source: string, title: string | null | undefined): string;
export function storedTitle(source: string): string | null;
export function splitDraftSource(source: string): { rawRel: string; suffix: string } | null;
export function sourceDraft(source: string): string | null;
export function articleTitleFor(source: string, titles?: Record<string, string>): string | null;
