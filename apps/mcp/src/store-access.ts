// Where the agent tools find Bragi's sidecar store, and the read-only way they get a document's bytes. Nothing here
// writes a source file: the reader opens files for reading only, after the same path checks the adapters use.
import { existsSync, realpathSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { decodeRunKey, defaultDraftsRoot, findPlaceholders, loadSettings, type UnopenedDoc } from '@wle/core';
import {
  assertNoSymlinkSegments, BragiToolError, DEFAULT_MAX_FILE_BYTES, openStore, sha256Hex, SourceError, splitFrontmatterBytes, workspaceKeyFor,
  type DocBytesReader, type DocRecord, type Store,
} from '@wle/store';

export interface StoreSession { store: Store; reader: DocBytesReader }

/** Application Support/Bragi/state on macOS, the platform's equivalent elsewhere. */
export function defaultStateDir(env: NodeJS.ProcessEnv = process.env): string {
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'Bragi', 'state');
  if (process.platform === 'win32') return path.join(env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming'), 'Bragi', 'state');
  return path.join(env.XDG_STATE_HOME ?? path.join(os.homedir(), '.local', 'state'), 'bragi', 'state');
}

/** --store-dir, --workspace-root, and --drafts-root (an explicit legacy setup: the settings file is then not consulted). */
export interface StoreConfigInput { env: NodeJS.ProcessEnv; storeDir?: string; workspaceRoot?: string; draftsRoot?: string }

export interface StoreAccess {
  /** Whether the agent tools are offered: a store was configured, or one already exists for this workspace. */
  readonly enabled: boolean;
  /** The workspace's store, opened on first use. WORKSPACE_MISSING when there is none to open. */
  open(): Promise<StoreSession>;
  close(): void;
}

const missing = (why: string) => new BragiToolError('WORKSPACE_MISSING', `${why} Open the Bragi app and choose a writing folder first.`);

export function createStoreAccess(input: StoreConfigInput): StoreAccess {
  const explicitDir = input.storeDir ?? input.env.BRAGI_STORE_DIR;
  const stateDir = path.resolve(explicitDir ?? defaultStateDir(input.env));

  /** Read on every call, like the legacy tools read the settings file, so a folder switch needs no restart. */
  const workspaceKey = (): string | null => {
    if (input.env.BRAGI_WORKSPACE_KEY) return input.env.BRAGI_WORKSPACE_KEY;
    let root = input.workspaceRoot ?? input.env.BRAGI_WORKSPACE_ROOT;
    if (!root && !input.draftsRoot) { try { root = loadSettings(input.env).vault ?? undefined; } catch { root = undefined; } }
    if (!root) return null;
    try { return workspaceKeyFor(realpathSync(root)); } catch { return null; }
  };
  const stateFile = (key: string) => path.join(stateDir, `${key}.state.sqlite`);
  const initialKey = workspaceKey();
  const enabled = explicitDir !== undefined || (initialKey !== null && existsSync(stateFile(initialKey)));

  let current: { key: string; session: StoreSession } | null = null;
  const close = () => { current?.session.store.close(); current = null; };

  return {
    enabled,
    async open() {
      const key = workspaceKey();
      if (!key) throw missing('No writing folder is set for Bragi.');
      if (current?.key === key) return current.session;
      close();
      // Opening never creates a workspace: that is the app's job, when the author picks the folder.
      if (!existsSync(stateFile(key))) throw missing('Bragi has not set up this writing folder yet.');
      const store = openStore({ stateDir, workspaceKey: key });
      current = { key, session: { store, reader: createReadOnlyReader(input.draftsRoot) } };
      return current.session;
    },
    close,
  };
}

const notFound = (rel: string) => new SourceError('NOT_FOUND', `The file of this document is gone: ${rel}`, { relative_path: rel });

async function readCapped(file: string, rel: string): Promise<Uint8Array> {
  try {
    if ((await stat(file)).size > DEFAULT_MAX_FILE_BYTES) throw new SourceError('TOO_LARGE', `${rel} is larger than ${DEFAULT_MAX_FILE_BYTES} bytes`);
    return new Uint8Array(await readFile(file));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw notFound(rel);
    throw error;
  }
}

/** The editor's unsaved text of a plain article: <drafts>/<run>/05_final/editor/text/nat-final.md. */
const NAT_FINAL = ['05_final', 'editor', 'text', 'nat-final.md'];

export function createReadOnlyReader(draftsRootOption?: string): DocBytesReader {
  return {
    async original(doc: DocRecord) {
      if (!doc.root_realpath) throw notFound(doc.relative_path);
      const file = await assertNoSymlinkSegments(doc.root_realpath, doc.relative_path);
      return readCapped(file, doc.relative_path);
    },
    async authorDraft(doc: DocRecord, original: Uint8Array) {
      if (!doc.run_key) return null;
      let draftsRoot: string;
      try { draftsRoot = path.resolve(draftsRootOption ?? defaultDraftsRoot()); } catch { return null; }
      const run = decodeRunKey(doc.run_key);
      if (run === '' || path.isAbsolute(run) || run.split(/[\\/]/).some(s => s === '..' || s === '')) return null;
      let saved: Uint8Array;
      // The same symlink and traversal checks as the source file: the editor's run folder may not point elsewhere.
      try { saved = await readCapped(await assertNoSymlinkSegments(draftsRoot, [run, ...NAT_FINAL].join('/')), doc.relative_path); }
      catch (error) { if (error instanceof SourceError && error.code === 'NOT_FOUND') return null; throw error; }
      // The editor keeps the body; the frontmatter (and BOM) stay the source file's own.
      const body = splitFrontmatterBytes(saved);
      const bytes = body.frontmatter ? saved : Buffer.concat([original.subarray(0, splitFrontmatterBytes(original).end), body.body]);
      return { bytes: new Uint8Array(bytes), revision: sha256Hex(saved).slice(0, 16) };
    },
  };
}

/** Folders deep the list reaches when no range is set: the editor lists every .md up to this many levels. */
const LIST_DEPTH = 3;

/**
 * A plain folder's files as the editor lists them, from the workspace index: list_drafts, get_draft and get_context then
 * know a file nobody has opened yet. Only SELECTs on the store; no run or other file is made. A range that picks files
 * by their front matter is not in the index, so such a folder lists its opened files only.
 */
export function unopenedFromIndex(access: StoreAccess, env: NodeJS.ProcessEnv): () => Promise<UnopenedDoc[]> {
  return async () => {
    let settings;
    try { settings = loadSettings(env); } catch { return []; }
    if (settings.layout !== 'plain' || !settings.vault || !access.enabled || settings.scope?.frontmatter) return [];
    // The folder is resolved before the store opens: a folder that is gone leaves no session open behind it.
    let session: StoreSession, root: string;
    try { root = realpathSync(settings.vault); } catch { return []; }
    try { session = await access.open(); } catch { return []; }
    const folders = settings.scope ? new Set(settings.scope.folders) : null;
    const rows = session.store.db.prepare(`SELECT d.relative_path, d.title, d.slug, d.placeholders_json, d.updated_ms FROM documents d
      JOIN sources s ON s.source_id = d.source_id WHERE d.deleted_at IS NULL AND s.root_realpath = ?`).all(root) as { relative_path: string; title: string; slug: string; placeholders_json: string; updated_ms: number }[];
    const out: UnopenedDoc[] = [];
    for (const r of rows) {
      const parts = r.relative_path.split('/');
      if (!/\.md$/i.test(r.relative_path) || parts.some(p => p.startsWith('.') || p === 'node_modules')) continue;
      const folder = parts.slice(0, -1).join('/');
      if (folders ? !folders.has(folder) : parts.length > LIST_DEPTH) continue;
      let marks: string[] = [];
      try { const parsed: unknown = JSON.parse(r.placeholders_json ?? '[]'); if (Array.isArray(parsed)) marks = parsed.filter((m): m is string => typeof m === 'string'); } catch { /* an unreadable list counts as none */ }
      out.push({ slug: r.slug, title: r.title, folder, placeholders: marks.length ? findPlaceholders(marks.join('\n'), settings.author) : [], updatedMs: Number(r.updated_ms) });
    }
    return out;
  };
}
