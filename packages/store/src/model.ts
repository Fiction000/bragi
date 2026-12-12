import { createHash, randomBytes } from 'node:crypto';

/** "doc_" + ULID(26). Assigned once and never changed; never written into the source file. */
export type DocId = `doc_${string}`;
/** "src_" + the first 16 hex characters of sha256(source_uri). */
export type SourceId = `src_${string}`;
/** 64 lowercase hex characters: the SHA-256 of the raw bytes (BOM included). */
export type Sha256Hex = string;

export type DialectProfile = 'obsidian' | 'thymer' | 'plain';
export type SourceKind = 'local_fs' | 'github' | 'apple_notes' | 'sample';
/** The list queue a document sits in; the same rule as the editor's queueOf(). */
export type DocumentQueue = 'author' | 'agents' | 'rest' | 'published' | 'archived';

export interface Encoding {
  /** Anything other than UTF-8 is read-only (DIALECT_VIOLATION on write). */
  charset: 'utf-8';
  /** Whether the file starts with EF BB BF. Always preserved on write. */
  bom: boolean;
  /** `mixed` is left exactly as it is. */
  eol: 'lf' | 'crlf' | 'mixed';
  trailingNewlines: number;
}

export interface FrontmatterMeta {
  present: boolean;
  /** Always the start of the file (after the BOM). */
  byteStart: 0;
  /** UTF-8 byte offset just past the closing `---` and the blank line after it. */
  byteEnd: number;
  status: 'ok' | 'readonly' | 'invalid';
  /** Keys the dialect profile protects (thymer: Collection, guid, ...). */
  protectedKeys: string[];
  title: string | null;
  /** For display only; never used to write back. */
  values: Record<string, unknown>;
  /** frontRevision(): the first 16 hex characters of a SHA-256. */
  revision: string;
}

export interface CanonicalDocument {
  doc_id: DocId;
  source_id: SourceId;
  /** e.g. "file:///path/to/Vault", "github://owner/repo@branch", "applenotes://<account>". */
  source_uri: string;
  /** POSIX path from the source root, stored NFC. */
  relative_path: string;
  dialect_profile: DialectProfile;
  content_hash: Sha256Hex;
  byte_size: number;
  mtime_ns: bigint;
  /** Helps detect moves; only meaningful within one volume. */
  inode: { dev: bigint; ino: bigint } | null;
  encoding: Encoding;
  frontmatter_meta: FrontmatterMeta;
  title: string;
  /** Existing API names: plain slugFor(relPath), drafts folder names. */
  slug_aliases: string[];
  indexed_at: string;
  /** Set when the source file disappears, so proposals and edit records are not orphaned. */
  deleted_at: string | null;
}

/** Offsets are absolute from the start of the file, not from the end of the frontmatter. */
export interface TextPosition {
  /** Byte offset in the raw bytes (BOM included). */
  utf8: number;
  /** Offset in the JS string (BOM included as U+FEFF). */
  utf16: number;
  /** 1-based. */
  line: number;
  /** UTF-16 offset within the line, 0-based. */
  column16: number;
}
export interface TextRange { start: TextPosition; end: TextPosition }

export type AstNodeType = 'heading' | 'paragraph' | 'list' | 'listItem' | 'blockquote' | 'code' | 'table'
  | 'thematicBreak' | 'html' | 'protected' | 'frontmatter';

export interface AstNode {
  /** "n_" + sha256(section_id \0 type \0 ordinal among its type \0 normalized text).slice(0, 16). */
  node_id: string;
  type: AstNodeType;
  /** The same value as review.mjs section_id. */
  section_id: string;
  range: TextRange;
  text_hash: Sha256Hex;
  /** Round-trips exactly (isEditableMarkdown()); protected and frontmatter nodes are false. */
  editable: boolean;
  protected_reason?: 'callout' | 'wikilink' | 'embed' | 'footnote' | 'html' | 'comment' | 'details' | 'dialect';
  children?: AstNode[];
}

export const sha256Hex = (bytes: Uint8Array | string): Sha256Hex => createHash('sha256').update(bytes).digest('hex');

// ULID: 48-bit millisecond time + 80-bit randomness, Crockford Base32. Within one millisecond (or if the clock steps back)
// the previous randomness is incremented, so ids from this process sort in creation order.
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const RANDOM_MAX = (1n << 80n) - 1n;
let lastTime = -1;
let lastRandom = 0n;

function encode(value: bigint, length: number): string {
  let out = '';
  for (let i = 0; i < length; i++) { out = CROCKFORD[Number(value & 31n)] + out; value >>= 5n; }
  return out;
}

/** A bare monotonic ULID (26 characters). */
export function ulid(): string {
  const now = Date.now();
  if (now > lastTime) {
    lastTime = now;
    lastRandom = BigInt(`0x${randomBytes(10).toString('hex')}`);
  } else if (lastRandom === RANDOM_MAX) {
    lastTime += 1;
    lastRandom = 0n;
  } else {
    lastRandom += 1n;
  }
  return encode(BigInt(lastTime), 10) + encode(lastRandom, 16);
}

/** Prefixes for ids of Bragi's own records: text patches, review results, edit events, webhook endpoints, imports, review requests, copy snapshots, copy change sets. */
export const ULID_PREFIXES = ['pt_', 'rr_', 'ue_', 'we_', 'im_', 'rq_', 'cs_', 'cx_'] as const;
export type UlidPrefix = typeof ULID_PREFIXES[number];

export const generateDocId = (): DocId => `doc_${ulid()}`;

export function generateUlid<P extends UlidPrefix>(prefix: P): `${P}${string}` {
  if (!ULID_PREFIXES.includes(prefix)) throw new Error(`Unknown ULID prefix: ${prefix}`);
  return `${prefix}${ulid()}`;
}

export const sourceIdFor = (sourceUri: string): SourceId => `src_${sha256Hex(sourceUri).slice(0, 16)}`;

/** The sidecar database name for a workspace: sha256(realpath(root) \0 volumeUUID), first 32 hex characters. */
export const workspaceKeyFor = (rootRealpath: string, volumeId = ''): string => sha256Hex(`${rootRealpath}\0${volumeId}`).slice(0, 32);

/**
 * Comparison key for a relative path: NFC, and case-folded unless the source is case-sensitive
 * (`SourceCapabilities.case_insensitive_paths: false`). The default matches APFS.
 */
export function pathKeyFor(relativePath: string, { caseInsensitive = true }: { caseInsensitive?: boolean } = {}): string {
  const nfc = relativePath.normalize('NFC');
  return caseInsensitive ? nfc.toLowerCase().normalize('NFC') : nfc;
}

/** What documents.search_text stores and LIKE queries compare against: NFKC, lowercased. */
export const normalizeSearchText = (text: string): string => text.normalize('NFKC').toLowerCase();
