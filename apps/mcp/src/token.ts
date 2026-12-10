// The bearer token of the local HTTP MCP server: 32 random bytes as base64url in a 0600 file inside a 0700 folder. Made
// once and kept across starts; rotating it replaces the file atomically, which ends every session bound to the old one.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { chmod, link, open, readFile, rename, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const TOKEN = /^[A-Za-z0-9_-]{43}$/;

/** Application Support/Bragi/mcp/token on macOS, the platform's equivalent elsewhere; BRAGI_MCP_TOKEN_PATH wins. */
export function defaultTokenPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.BRAGI_MCP_TOKEN_PATH) return path.resolve(env.BRAGI_MCP_TOKEN_PATH);
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'Bragi', 'mcp', 'token');
  if (process.platform === 'win32') return path.join(env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming'), 'Bragi', 'mcp', 'token');
  return path.join(env.XDG_STATE_HOME ?? path.join(os.homedir(), '.local', 'state'), 'bragi', 'mcp', 'token');
}

const newToken = () => randomBytes(32).toString('base64url');

function privateDir(dir: string) {
  const created = mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (created !== undefined && process.platform !== 'win32') chmodSync(dir, 0o700);
}

/** The token in the file, or an error: a damaged file is never silently replaced. */
export async function readMcpToken(tokenPath: string): Promise<string> {
  const token = (await readFile(tokenPath, 'utf8')).trim();
  if (!TOKEN.test(token)) throw new Error(`The MCP token file is not a Bragi token; rotate it to make a new one: ${tokenPath}`);
  return token;
}

const tempNear = (tokenPath: string) => `${tokenPath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;

/** A complete token file at a fresh temporary path next to `tokenPath`, synced and closed. */
async function writeTemp(temp: string, token: string) {
  const handle = await open(temp, 'wx', 0o600);
  try { await handle.writeFile(`${token}\n`); await handle.sync(); } finally { await handle.close(); }
}

/**
 * The existing token, or a new one. The new one is written whole to a temporary file and published with link(), which
 * fails with EEXIST instead of replacing: a second starting server never sees an empty or half-written file, and a
 * failed write publishes nothing.
 */
export async function ensureMcpToken(tokenPath: string): Promise<string> {
  privateDir(path.dirname(tokenPath));
  const token = newToken();
  const temp = tempNear(tokenPath);
  try {
    await writeTemp(temp, token);
    await link(temp, tokenPath);
    return token;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  } finally {
    await rm(temp, { force: true });
  }
  if (process.platform !== 'win32' && ((await stat(tokenPath)).mode & 0o077) !== 0) await chmod(tokenPath, 0o600);
  return readMcpToken(tokenPath);
}

/** A new token, written to a temporary file and renamed over the old one. */
export async function rotateMcpToken(tokenPath: string): Promise<string> {
  privateDir(path.dirname(tokenPath));
  const token = newToken();
  const temp = tempNear(tokenPath);
  try {
    await writeTemp(temp, token);
    await rename(temp, tokenPath);
  } catch (error) { await rm(temp, { force: true }); throw error; }
  return token;
}

const digest = (value: string) => createHash('sha256').update(value).digest();

/** `Bearer <token>` and nothing else, compared as SHA-256 digests so neither the length nor a prefix leaks. */
export function verifyBearerToken(authHeader: string | undefined, expectedToken: string): boolean {
  const m = /^Bearer ([A-Za-z0-9_-]{1,512})$/.exec(authHeader ?? '');
  return m !== null && TOKEN.test(expectedToken) && timingSafeEqual(digest(m[1]), digest(expectedToken));
}

/** The key a session and a rate limit are bound to: the token's digest, never the token itself. */
export const tokenFingerprint = (token: string) => digest(token).toString('hex');
