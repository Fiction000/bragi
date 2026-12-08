export type SourceErrorCode = 'invalid_yaml' | 'unclosed_frontmatter' | 'not_mapping';

export type SourceValidationError = {
  ok: false;
  code: SourceErrorCode;
  line?: number;
  detail?: string;
};

export type SourceSession = {
  entryFront: string;
  entryBody: string;
  entryDisplay: string;
  hadCrlf: boolean;
  committedFront: string;
  heldFront: string | null;
  committedBody: string;
  committedDisplay: string;
  text: string;
  error: SourceValidationError | null;
};

export type SourceParseResult =
  | { ok: true; front: string; body: string; frontChanged: boolean; bodyChanged: boolean; changed: boolean }
  | { ok: false; error: SourceValidationError };

export function normalizeForTextarea(text: string): string;
export function hasCrlf(text: string): boolean;
export function applyEol(text: string, crlf: boolean): string;
export function validateRawFrontmatter(front: string): { ok: true } | SourceValidationError;
export function createSourceSession(front: string, body: string, heldFront?: string | null): SourceSession;
export function parseSourceEdit(
  text: string,
  options?: { originalFront?: string; originalBody?: string; hadCrlf?: boolean; heldFront?: string | null },
): SourceParseResult;
