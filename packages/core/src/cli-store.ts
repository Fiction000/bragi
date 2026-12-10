// What the new bragi subcommands need around the Core Services: which sidecar store to open, how to read a document's
// bytes (read-only, after the adapters' path checks), and the local MCP server's token file. The CLI never creates a
// workspace store: the app does that when the author picks a folder. Kept apart from apps/mcp so the CLI has no
// dependency on the MCP app; the folder and file rules are the same.
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, realpathSync } from 'node:fs';
import { chmod, link, open, readFile, rename, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  assertNoSymlinkSegments, BragiToolError, DEFAULT_MAX_FILE_BYTES, openStore, sha256Hex, SourceError, splitFrontmatterBytes, workspaceKeyFor,
  type DocBytesReader, type DocRecord, type Store,
} from '@wle/store';
import { loadSettings } from './config.ts';
import { decodeRunKey } from './scan.ts';

type Env = Record<string, string | undefined>;
// `||`, not `??`: an empty APPDATA or XDG_STATE_HOME is unset, so the folder never resolves under the current one.
const appDir = (env: Env, ...rest: string[]) => {
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'Bragi', ...rest);
  if (process.platform === 'win32') return path.join(env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Bragi', ...rest);
  return path.join(env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), 'bragi', ...rest);
};

export interface StoreFlags { storeDir?: string; workspaceKey?: string; workspaceRoot?: string; draftsRoot?: string }

const missing = (why: string) => new BragiToolError('WORKSPACE_MISSING', `${why} Open the Bragi app and choose a writing folder, or pass --store-dir and --workspace-root.`);

const vaultOf = (env: Env): string | null => { try { return loadSettings(env).vault; } catch { return null; } };

/**
 * --store-dir / BRAGI_STORE_DIR (default: the app's state folder), and the workspace as --workspace-key /
 * BRAGI_WORKSPACE_KEY or --workspace-root / BRAGI_WORKSPACE_ROOT (default: the settings' vault).
 */
// `||`, not `??`: a flag or variable set to "" counts as unset, so it never resolves to the current folder.
export function openWorkspaceStore(flags: StoreFlags, env: Env): Store {
  const stateDir = path.resolve(flags.storeDir || env.BRAGI_STORE_DIR || appDir(env, 'state'));
  let key = flags.workspaceKey || env.BRAGI_WORKSPACE_KEY;
  if (!key) {
    const root = flags.workspaceRoot || env.BRAGI_WORKSPACE_ROOT || vaultOf(env);
    if (!root) throw missing('No writing folder is set for Bragi.');
    try { key = workspaceKeyFor(realpathSync(root)); } catch { throw missing('The writing folder does not exist.'); }
  }
  if (!/^[0-9a-f]{32}$/.test(key)) throw missing('The workspace key is not 32 lowercase hex characters.');
  if (!existsSync(path.join(stateDir, `${key}.state.sqlite`))) throw missing('Bragi has not set up this writing folder yet.');
  return openStore({ stateDir, workspaceKey: key });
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

/** The same view of a document as the MCP server's: the source file, and the editor's unfinished version when there is one. */
export function createCliReader(draftsRoot: string | null): DocBytesReader {
  return {
    async original(doc: DocRecord) {
      if (!doc.root_realpath) throw notFound(doc.relative_path);
      return readCapped(await assertNoSymlinkSegments(doc.root_realpath, doc.relative_path), doc.relative_path);
    },
    async authorDraft(doc: DocRecord, original: Uint8Array) {
      if (!doc.run_key || !draftsRoot) return null;
      const run = decodeRunKey(doc.run_key);
      if (run === '' || path.isAbsolute(run) || run.split(/[\\/]/).some(s => s === '..' || s === '')) return null;
      let saved: Uint8Array;
      try { saved = await readCapped(await assertNoSymlinkSegments(path.resolve(draftsRoot), [run, ...NAT_FINAL].join('/')), doc.relative_path); }
      catch (error) { if (error instanceof SourceError && error.code === 'NOT_FOUND') return null; throw error; }
      const body = splitFrontmatterBytes(saved);
      const bytes = body.frontmatter ? saved : Buffer.concat([original.subarray(0, splitFrontmatterBytes(original).end), body.body]);
      return { bytes: new Uint8Array(bytes), revision: sha256Hex(saved).slice(0, 16) };
    },
  };
}

export const draftsRootOf = (flag: string | undefined, env: Env): string | null => {
  if (flag) return flag;
  try { return loadSettings(env).draftsRoot; } catch { return null; }
};

// ---- the local MCP server's bearer token ---------------------------------------------------------------------------------

const TOKEN = /^[A-Za-z0-9_-]{43}$/;

/** --token-path, BRAGI_MCP_TOKEN_PATH, or Application Support/Bragi/mcp/token: the file the MCP HTTP server reads. */
export const mcpTokenPath = (flag: string | undefined, env: Env) => path.resolve(flag || env.BRAGI_MCP_TOKEN_PATH || appDir(env, 'mcp', 'token'));

function privateDir(dir: string) {
  if (mkdirSync(dir, { recursive: true, mode: 0o700 }) !== undefined && process.platform !== 'win32') chmodSync(dir, 0o700);
}

/** A whole token file (0600, synced) at a fresh temporary name next to the target; publish() puts it in place. */
async function writeToken(tokenPath: string, publish: (temp: string) => Promise<void>): Promise<string> {
  privateDir(path.dirname(tokenPath));
  const token = randomBytes(32).toString('base64url');
  const temp = `${tokenPath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    const handle = await open(temp, 'wx', 0o600);
    try { await handle.writeFile(`${token}\n`); await handle.sync(); } finally { await handle.close(); }
    await publish(temp);
    return token;
  } finally { await rm(temp, { force: true }); }
}

/** The token in the file; a new one published with link() (never replacing) when there is none yet. */
export async function showMcpToken(tokenPath: string): Promise<{ token: string; created: boolean }> {
  try { return { token: await writeToken(tokenPath, temp => link(temp, tokenPath)), created: true }; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  if (process.platform !== 'win32' && ((await stat(tokenPath)).mode & 0o077) !== 0) await chmod(tokenPath, 0o600);
  const token = (await readFile(tokenPath, 'utf8')).trim();
  if (!TOKEN.test(token)) throw new BragiToolError('SCHEMA_INVALID', 'The MCP token file is not a Bragi token; run `bragi mcp token rotate` to make a new one');
  return { token, created: false };
}

/** A new token renamed over the old file: every session bound to the old one ends. */
export const rotateMcpToken = (tokenPath: string) => writeToken(tokenPath, temp => rename(temp, tokenPath));
