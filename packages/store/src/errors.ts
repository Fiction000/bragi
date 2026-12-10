// The one error shape every new agent-facing operation reports: { error: { code, message, retryable, ... } }. The MCP
// server puts it in structuredContent next to isError: true; the HTTP and CLI layers will reuse it.
import { StoreError } from './migrate.ts';
import { SourceError } from './source-adapter.ts';

export const BRAGI_TOOL_ERROR_CODES = [
  'STALE_BASE_HASH', 'NOT_FOUND', 'UNKNOWN_DOC', 'PATH_TRAVERSAL', 'SYMLINK_FORBIDDEN', 'OUTSIDE_SCOPE', 'DIALECT_VIOLATION',
  'ENCODING_CHANGED', 'TOO_LARGE', 'READ_ONLY_SOURCE', 'PROTECTED_NODE', 'QUOTE_NOT_FOUND', 'QUOTE_NOT_UNIQUE', 'RANGE_MISMATCH',
  'IDEMPOTENCY_CONFLICT', 'SCHEMA_INVALID', 'RATE_LIMITED', 'AUTH_REQUIRED', 'WORKSPACE_MISSING', 'INTERNAL',
] as const;
export type BragiToolErrorCode = typeof BRAGI_TOOL_ERROR_CODES[number];

/** Codes a caller can clear by waiting or by reading the document again and retrying. */
const RETRYABLE: ReadonlySet<BragiToolErrorCode> = new Set(['STALE_BASE_HASH', 'RATE_LIMITED', 'INTERNAL']);

export interface BragiToolErrorIssue { path: string; message: string }
export interface BragiToolErrorBody {
  error: {
    code: BragiToolErrorCode;
    message: string;
    retryable: boolean;
    current_hash?: string;
    known_ids?: string[];
    issues?: BragiToolErrorIssue[];
  };
}

export class BragiToolError extends Error {
  readonly code: BragiToolErrorCode;
  readonly retryable: boolean;
  readonly current_hash?: string;
  readonly known_ids?: string[];
  readonly issues?: BragiToolErrorIssue[];
  constructor(code: BragiToolErrorCode, message: string, extra: { current_hash?: string; known_ids?: string[]; issues?: BragiToolErrorIssue[]; cause?: unknown } = {}) {
    super(message, extra.cause === undefined ? undefined : { cause: extra.cause });
    this.name = 'BragiToolError';
    this.code = code;
    this.retryable = RETRYABLE.has(code);
    if (extra.current_hash !== undefined) this.current_hash = extra.current_hash;
    if (extra.known_ids !== undefined) this.known_ids = extra.known_ids.slice(0, 50);
    if (extra.issues !== undefined) this.issues = extra.issues;
  }
  toJSON(): BragiToolErrorBody {
    const { code, message, retryable, current_hash, known_ids, issues } = this;
    return { error: { code, message, retryable, ...(current_hash && { current_hash }), ...(known_ids && { known_ids }), ...(issues && { issues }) } };
  }
}

const SHARED_SOURCE_CODES = new Set<string>(BRAGI_TOOL_ERROR_CODES);

/** Any thrown value as a BragiToolError: source errors keep their code where the protocol has it, the rest is INTERNAL. */
export function toBragiToolError(error: unknown): BragiToolError {
  if (error instanceof BragiToolError) return error;
  if (error instanceof SourceError && SHARED_SOURCE_CODES.has(error.code)) return new BragiToolError(error.code as BragiToolErrorCode, error.message, { cause: error });
  if (error instanceof StoreError && error.code === 'STORE_BUSY') return new BragiToolError('INTERNAL', error.message, { cause: error });
  return new BragiToolError('INTERNAL', error instanceof Error ? error.message : String(error), { cause: error });
}
