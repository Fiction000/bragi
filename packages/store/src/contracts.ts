// The interfaces item 121 (source adapters, agent protocol) and item 120 (SyncEngine, indexed lists) share. Changing them
// needs both sides to agree and a schema version bump.
import type { CanonicalDocument, DocId, Sha256Hex, SourceId } from './model.ts';

export interface FileStat { size: number; mtime_ns: bigint; dev: bigint; ino: bigint }

export interface FileDelta {
  source_id: SourceId;
  relative_path: string;
  /** `overflow`: the OS dropped events (FSEvents MustScanSubDirs); the receiver falls back to a full reconcile. */
  change: 'added' | 'modified' | 'removed' | 'renamed' | 'overflow';
  /** Set when the rename pair is known. */
  previous_path?: string;
  stat?: FileStat;
}

export interface DocumentChange {
  doc_id: DocId;
  before_hash: Sha256Hex | null;
  after_hash: Sha256Hex | null;
  /** `bragi`: our own write, already applied through refresh(); a later OS event with the same hash is ignored. */
  actor: 'external' | 'bragi';
}

export interface ReconcileResult { scanned: number; hashed: number; elapsedMs: number }

/**
 * The only writer of index.sqlite and the only file watcher. Implemented in item 120 (PR T2-B); this package defines the
 * shape only. SHA-256 of source files is computed here and stored in documents.content_hash.
 */
export interface SyncEngine {
  start(): Promise<void>;
  stop(): Promise<void>;
  /** Called right after an adapter write, so the index updates without waiting for the OS event. */
  refresh(doc: { source_id: SourceId; relative_path: string; expected_hash: Sha256Hex }): Promise<CanonicalDocument>;
  /** Compare the index with the sources. `full` rehashes everything instead of trusting mtime and size. */
  reconcile(opts?: { full?: boolean }): Promise<ReconcileResult>;
  /** index_meta.version: bumped on every index write, so a list can be re-fetched by comparing one integer. */
  version(): number;
  onDocumentChanged(listener: (e: DocumentChange) => void): () => void;
  onIndexChanged(listener: (e: { version: number; changed: DocId[] }) => void): () => void;
  /** The index is open and can answer lists (possibly before the sources were compared). */
  readonly ready: Promise<{ documents: number; elapsedMs: number }>;
  /** The first reconcile against the sources has finished. */
  readonly reconciled: Promise<ReconcileResult>;
}
