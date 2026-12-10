import type { FileDelta, FileStat } from './contracts.ts';
import type { DialectProfile, Encoding, Sha256Hex, SourceId, SourceKind } from './model.ts';

/** One list page. Lists always return every file through the cursor; this is a page size, not a cap on the workspace. */
export const DEFAULT_MAX_BATCH_SIZE = 1000;
/** The same limit as plain.mjs MAX_BYTES. */
export const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024;

export interface SourceCapabilities {
  /** Has write_atomic. */
  bidirectional: boolean;
  /** list/read are for importing; write_atomic always refuses. */
  import_only: boolean;
  supports_watch: boolean;
  supports_history: boolean;
  /** Opening and updating pull requests (GitHub only). */
  supports_pr: boolean;
  dialect: DialectProfile;
  max_batch_size: number;
  max_file_bytes: number;
  /** APFS default: true. */
  case_insensitive_paths: boolean;
}

export interface ListFilter {
  /** Same meaning as the existing Scope.folders. */
  folders?: string[];
  /** Same as the existing frontMatches(). */
  frontmatter?: { key: string; value: string };
  include_deleted?: boolean;
}
export interface ListOptions {
  /** Return size, mtime and inode with each entry, so the reconcile needs no second stat. */
  stat?: boolean;
}
export interface ListPage {
  items: Array<{ relative_path: string; stat?: FileStat }>;
  /** Opaque; null at the end. */
  cursor: string | null;
  /** Whether a depth limit left folders unread (the existing `limits`). */
  limits: { deeper: boolean };
}
export interface ReadResult {
  /** Raw bytes; the caller decodes them according to `encoding`. */
  bytes: Uint8Array;
  content_hash: Sha256Hex;
  stat: FileStat;
  encoding: Encoding;
}
export interface WriteResult { content_hash: Sha256Hex; byte_size: number; mtime_ns: bigint; backup_ref: string | null }

export interface SourceAdapter {
  readonly source_id: SourceId;
  readonly kind: SourceKind;
  readonly capabilities: SourceCapabilities;
  list(cursor?: string | null, filter?: ListFilter, opts?: ListOptions): Promise<ListPage>;
  read(relative_path: string): Promise<ReadResult>;
  /**
   * Temp file in the same folder (O_EXCL, 0600), write, fsync, re-read the source just before rename and require
   * sha256 === expected_hash, rename, fsync the folder, restore the mode. `expected_hash = null` creates (EXISTS if
   * present). Content is the final bytes; the adapter only checks that BOM and line endings did not change.
   */
  write_atomic(relative_path: string, content: Uint8Array, expected_hash: Sha256Hex | null, opts?: { backup?: boolean; actor: 'author' }): Promise<WriteResult>;
  /** Where OS deltas come in. Only the SyncEngine calls it; the result unsubscribes. */
  watch_or_sync(onDelta: (deltas: FileDelta[]) => void): Promise<() => Promise<void>>;
}

/** Each code with the HTTP status it maps to. */
export const SOURCE_ERROR_STATUS = {
  STALE_BASE_HASH: 409,
  EXISTS: 409,
  NOT_FOUND: 404,
  /** Absolute paths, `..`, NUL, dot segments, Windows drive or UNC spellings. */
  PATH_TRAVERSAL: 400,
  SYMLINK_FORBIDDEN: 400,
  OUTSIDE_SCOPE: 400,
  DIALECT_VIOLATION: 422,
  ENCODING_CHANGED: 422,
  TOO_LARGE: 413,
  READ_ONLY_SOURCE: 403,
  AUTH_REQUIRED: 401,
  /** The local save still happened. */
  SIGNING_FAILED: 500,
  PUSH_REJECTED: 409,
  NETWORK_OFFLINE: 503,
  IO_ERROR: 500,
} as const;
export type SourceErrorCode = keyof typeof SOURCE_ERROR_STATUS;
export const SOURCE_ERROR_CODES = Object.keys(SOURCE_ERROR_STATUS) as SourceErrorCode[];

export class SourceError extends Error {
  readonly code: SourceErrorCode;
  readonly detail: Record<string, unknown>;
  constructor(code: SourceErrorCode, message: string, detail: Record<string, unknown> = {}) {
    super(message);
    this.name = 'SourceError';
    this.code = code;
    this.detail = detail;
  }
}
