// Shared MCP client registration engine used by both the desktop UI (via apps/editor/mcp-register.mjs)
// and the `bragi connect` / `bragi doctor` CLI commands.
// Registration modes:
// - jsonFile: edits the client's JSON settings file directly (Claude Code, Claude Desktop, Cursor) via atomic
//   read-verify-rename with retry, preserving all unrelated keys, BOM, permissions, and symlinks.
// - ownCli: delegates add/remove to the client's own CLI (Codex, Antigravity) using execFile (shell: false),
//   an allowlisted environment (no BRAGI_* or API keys), and a hard timeout. Config-only installs use verified file edits.
// - composite (CLI only): Orca shares agent MCP configs with its underlying CLIs (claude-code/codex/antigravity)
//   and installs the cross-agent `bragi-workflow` skill into ~/.agents/skills/.
import { enrichedPath, findCli } from './cli-path.ts';
export { enrichedPath, findCli } from './cli-path.ts';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, promises as fs, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml';
import { ConfigError, loadSettings, resolveEditorBaseUrl } from './config.ts';
import { inspectSkillFile, installSkillFile, removeSkillFile, skillPathForClient, type SkillInstallResult } from './skill-template.ts';

const NAME = 'bragi';
const ATTEMPTS = 3;
const CLI_TIMEOUT_MS = 15_000;
const CLI_MAX_BUFFER = 1024 * 1024;
const SAFE_ERROR = Symbol('mcpSafeError');

type SafeError = Error & { code: string; status: number; [SAFE_ERROR]: true };

const SAFE_FALLBACKS: Record<string, [string, number]> = {
  client: ['Unknown client', 400],
  mode: ['Unsupported registration mode', 400],
  temporary: ['Move Bragi to the Applications folder first', 409],
  noServer: ['The MCP server is missing from this build', 409],
  unavailable: ['This client is not available', 409],
  parse: ['This settings file is not valid JSON', 409],
  parseToml: ['This settings file is not valid TOML', 409],
  shape: ['This settings file does not hold the settings object expected', 409],
  read: ['Cannot read settings file', 409],
  changed: ['Settings file kept changing while Bragi was writing it', 409],
  write: ['Cannot write settings file', 500],
  timeout: ['The client command timed out', 504],
  cli: ['The client command failed', 500],
};

const fail = (code: string, message: string, status = 409): SafeError =>
  Object.assign(new Error(message), { code, status, [SAFE_ERROR]: true as const });
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function normalizeError(error: unknown, defaultCode = 'cli'): SafeError {
  if (error && typeof error === 'object' && SAFE_ERROR in error) return error as SafeError;
  const err = error as Record<string, unknown> | null;
  const rawCode = typeof err?.code === 'string' ? err.code : null;
  if (rawCode && Object.hasOwn(SAFE_FALLBACKS, rawCode)) {
    const [message, fallbackStatus] = SAFE_FALLBACKS[rawCode];
    const status = typeof err?.status === 'number' && Number.isInteger(err.status) ? err.status : fallbackStatus;
    return fail(rawCode, message, status);
  }
  if (err?.killed || rawCode === 'ETIMEDOUT') {
    const [message, status] = SAFE_FALLBACKS.timeout;
    return fail('timeout', message, status);
  }
  if (rawCode === 'ENOENT') {
    const [message, status] = SAFE_FALLBACKS.unavailable;
    return fail('unavailable', message, status);
  }
  const code = Object.hasOwn(SAFE_FALLBACKS, defaultCode) ? defaultCode : 'cli';
  const [message, status] = SAFE_FALLBACKS[code];
  return fail(code, message, status);
}

async function syncDir(dir: string): Promise<void> {
  if (process.platform === 'win32') return;
  const handle = await fs.open(dir, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function atomicWrite(
  file: string,
  contents: string | Uint8Array,
  { mode = null, beforeRename }: { mode?: number | null; beforeRename?: () => Promise<void> | void } = {},
): Promise<void> {
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  const handle = await fs.open(temp, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(contents);
      if (mode !== null && process.platform !== 'win32') await handle.chmod(mode);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await beforeRename?.();
    await fs.rename(temp, file);
  } catch (error) {
    await fs.rm(temp, { force: true });
    throw error;
  }
  await syncDir(path.dirname(file));
}

const COMMON_ENV = new Set([
  'PATH', 'Path', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG',
  'TMPDIR', 'TEMP', 'TMP',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME',
]);
const WIN_ENV = new Set([
  'SystemRoot', 'SYSTEMROOT', 'ComSpec', 'COMSPEC', 'PATHEXT',
  'APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH',
  'WINDIR', 'OS', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE',
  'ProgramFiles', 'ProgramFiles(x86)', 'CommonProgramFiles', 'SystemDrive',
]);
const WIN_CMD_UNSAFE = /["%&|<>^!\r\n]/;

export interface CliEnvOptions {
  env?: Record<string, string | undefined>;
  home?: string;
  extraKeys?: string[];
  platform?: NodeJS.Platform;
  bin?: string;
  execPath?: string;
}

export function cliEnv({ env = process.env, home, extraKeys = [], platform = process.platform, bin, execPath }: CliEnvOptions = {}): Record<string, string> {
  const allowed = new Set([...COMMON_ENV, ...(platform === 'win32' ? WIN_ENV : []), ...extraKeys]);
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env ?? {})) {
    if (typeof value !== 'string') continue;
    if (key.startsWith('BRAGI_')) continue;
    if (allowed.has(key) || /^LC_[A-Z0-9_]+$/.test(key)) out[key] = value;
  }
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const delim = platform === 'win32' ? ';' : ':';
  const effectiveExecPath = execPath !== undefined ? execPath : (platform === process.platform ? process.execPath : undefined);
  const prependDirs: string[] = [];
  for (const candidate of [bin, effectiveExecPath]) {
    if (typeof candidate !== 'string' || !candidate) continue;
    const dir = pathMod.dirname(candidate);
    if (dir && dir !== '.') prependDirs.push(dir);
  }
  const existingPath = [out.PATH, out.Path].filter(Boolean).join(delim);
  const mergedDirs: string[] = [];
  const seen = new Set<string>();
  const norm = (dir: string) => (platform === 'win32' ? dir.toLowerCase() : dir);
  for (const dir of [...prependDirs, ...existingPath.split(delim)]) {
    if (!dir) continue;
    const key = norm(dir);
    if (seen.has(key)) continue;
    seen.add(key);
    mergedDirs.push(dir);
  }
  if (mergedDirs.length > 0) {
    const pathKey = platform === 'win32' && !Object.hasOwn(out, 'PATH') && Object.hasOwn(out, 'Path') ? 'Path' : 'PATH';
    delete out.PATH;
    delete out.Path;
    out[pathKey] = mergedDirs.join(delim);
  }
  if (typeof home === 'string' && home) {
    out.HOME = home;
    if (platform === 'win32') out.USERPROFILE = home;
  }
  if (platform === 'win32') {
    if (!out.SystemRoot && !out.SYSTEMROOT && process.env.SystemRoot) out.SystemRoot = process.env.SystemRoot;
    if (!out.ComSpec && !out.COMSPEC && process.env.ComSpec) out.ComSpec = process.env.ComSpec;
  }
  return out;
}

export const quoteWindowsCmdArg = (arg: string) => (/^[\w\-.:/\\]+$/.test(arg) ? arg : `"${arg.replace(/(\\+)$/, '$1$1')}"`);

async function runClientCli(
  bin: string,
  argv: string[],
  {
    home,
    env = process.env,
    platform = process.platform,
    cliTimeoutMs = CLI_TIMEOUT_MS,
    extraEnv = [],
    clientName = 'Client',
    execPath,
  }: {
    home?: string;
    env?: Record<string, string | undefined>;
    platform?: NodeJS.Platform;
    cliTimeoutMs?: number;
    extraEnv?: string[];
    clientName?: string;
    execPath?: string;
  } = {},
): Promise<{ stdout: string }> {
  const safeEnv = cliEnv({ env: { ...env, PATH: await enrichedPath({ env, home, platform }) }, home, extraKeys: extraEnv, platform, bin, execPath });
  const isWinCmd = platform === 'win32' && /\.(cmd|bat)$/i.test(bin);
  if (isWinCmd && [bin, ...argv].some((arg) => WIN_CMD_UNSAFE.test(arg))) {
    return Promise.reject(fail('cli', `${clientName} command rejected unsafe characters`, 400));
  }
  const execBin = isWinCmd ? (safeEnv.ComSpec || safeEnv.COMSPEC || 'cmd.exe') : bin;
  const execArgs = isWinCmd ? ['/d', '/s', '/c', `"${[bin, ...argv].map(quoteWindowsCmdArg).join(' ')}"`] : argv;
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = <T>(fn: (v: T) => void, value: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(guard);
      fn(value);
    };
    const child = execFile(
      execBin,
      execArgs,
      {
        env: safeEnv,
        cwd: os.tmpdir(),
        maxBuffer: CLI_MAX_BUFFER,
        shell: false,
        windowsHide: true,
        ...(isWinCmd ? { windowsVerbatimArguments: true } : {}),
      },
      (error, stdout) => {
        if (!error) return finish(resolve, { stdout: String(stdout ?? '') });
        const err = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string };
        if (err.killed || err.signal || err.code === 'ETIMEDOUT') {
          return finish(reject, fail('timeout', `${clientName} command timed out`, 504));
        }
        if (err.code === 'ENOENT') {
          return finish(reject, fail('unavailable', `${clientName} is not available`, 409));
        }
        return finish(reject, fail('cli', `${clientName} command failed`, 500));
      },
    );
    const guard = setTimeout(() => {
      if (isWinCmd && child.pid) {
        execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { shell: false, windowsHide: true }, () => {
          try {
            child.kill();
          } catch {
            // ignore
          }
        });
      } else {
        try {
          child.kill();
        } catch {
          // ignore
        }
      }
      finish(reject, fail('timeout', `${clientName} command timed out`, 504));
    }, cliTimeoutMs);
    guard.unref?.();
    child.stdin?.end();
  });
}

const sortedEnvFlags = (env: Record<string, string>) =>
  Object.entries(env)
    .sort(([a], [b]) => a.localeCompare(b))
    .flatMap(([key, value]) => ['--env', `${key}=${value}`]);
const plainEnv = (value: unknown) => (isObject(value) ? { ...value } : value);

export function codexConfigPath({ home = os.homedir(), env = process.env, platform = process.platform }: { home?: string; env?: Record<string, string | undefined>; platform?: NodeJS.Platform }) {
  const { join } = platform === 'win32' ? path.win32 : path.posix;
  const base = typeof env?.CODEX_HOME === 'string' && env.CODEX_HOME.trim() ? env.CODEX_HOME : join(home, '.codex');
  return join(base, 'config.toml');
}

export function agyConfigPath({ home = os.homedir(), platform = process.platform }: { home?: string; platform?: NodeJS.Platform }) {
  const { join } = platform === 'win32' ? path.win32 : path.posix;
  return join(home, '.gemini', 'antigravity', 'mcp_config.json');
}

async function readTextIfPresent(file: string): Promise<string | null> {
  try {
    const link = await fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!link) return null;
    const target = await fs.realpath(file);
    return await fs.readFile(target, 'utf8');
  } catch {
    throw fail('read', 'Cannot read settings file');
  }
}

export interface LaunchSpec {
  command: string;
  args: string[];
  env: Record<string, string>;
  blocked: 'noServer' | 'temporary' | null;
}

export interface McpRegistrarOptions {
  checkSystemApps?: boolean;
  home?: string;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  launch: LaunchSpec;
  systemDirs?: string[];
  beforeCommit?: () => Promise<void> | void;
  cliTimeoutMs?: number;
  execPath?: string;
}

export interface ServerEntry {
  command: string;
  args: string[];
  env: Record<string, string>;
  type?: string;
}

export interface ClientStatusRow {
  id: string;
  name: string;
  mode: 'jsonFile' | 'ownCli';
  available?: boolean;
  path?: string;
  state: 'absent' | 'current' | 'outdated' | 'error' | 'unavailable';
  code?: string;
}

/** Allowlisted launch env keys that may be written to external client configs (strictly non-secret). */
const LAUNCH_ENV_KEYS = [
  'BRAGI_CONFIG',
  'BRAGI_VAULT',
  'BRAGI_DRAFTS',
  'BRAGI_LEDGER',
  'BRAGI_PROPOSALS',
  'BRAGI_EDITOR_URL',
  'ELECTRON_RUN_AS_NODE',
] as const;

function safeLaunchEnv(env: Record<string, string | undefined> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of LAUNCH_ENV_KEYS) {
    if (typeof env?.[key] === 'string' && env[key] !== '') out[key] = env[key]!;
  }
  return out;
}

const serverOf = ({ command, args, env }: Pick<LaunchSpec, 'command' | 'args' | 'env'>): ServerEntry => ({
  command,
  args: Array.isArray(args) ? [...args] : [],
  env: safeLaunchEnv(env),
});

async function codexStatus(options: McpRegistrarOptions) {
  const file = codexConfigPath(options);
  const raw = await readTextIfPresent(file);
  if (raw === null) return { available: true, state: 'absent' as const };
  let data: unknown;
  try {
    data = parseToml(raw.replace(/^\ufeff/, ''));
  } catch {
    throw fail('parseToml', 'This settings file is not valid TOML');
  }
  if (!isObject(data) || (data.mcp_servers !== undefined && !isObject(data.mcp_servers))) {
    throw fail('shape', 'This settings file does not hold the settings object expected');
  }
  const servers = data.mcp_servers as Record<string, unknown> | undefined;
  const saved = servers?.[NAME];
  if (saved === undefined) return { available: true, state: 'absent' as const };
  const wanted = serverOf(options.launch);
  const savedObj = isObject(saved) ? saved : null;
  const savedArgs = savedObj?.args === undefined ? [] : savedObj.args;
  const savedEnv = savedObj?.env === undefined ? {} : plainEnv(savedObj.env);
  const same =
    savedObj !== null &&
    savedObj.enabled !== false &&
    savedObj.command === wanted.command &&
    isDeepStrictEqual(savedArgs, wanted.args) &&
    isDeepStrictEqual(savedEnv, wanted.env);
  return { available: true, state: same ? ('current' as const) : ('outdated' as const) };
}

// Without the CLI, edit only standalone Bragi tables. Verify the entire semantic diff before replacing a byte.
async function changeCodex(options: McpRegistrarOptions, server: ServerEntry | null) {
  const file = codexConfigPath(options);
  // readTextIfPresent uses lstat and realpath to reject dangling links, including before rename.
  const raw = await readTextIfPresent(file);
  const target = raw === null ? file : await fs.realpath(file);
  const source = (raw ?? '').replace(/^\ufeff/, '');
  let next: string;
  try {
    const expected = parseToml(source);
    const servers = isObject(expected.mcp_servers) ? expected.mcp_servers : Object.create(null);
    const addition = server ? stringifyToml({ mcp_servers: { bragi: server } }) : '';
    if (server) servers.bragi = (parseToml(addition).mcp_servers as Record<string, unknown>).bragi;
    else delete servers.bragi;
    if (Object.keys(servers).length) expected.mcp_servers = servers;
    else delete expected.mcp_servers;
    let skip = false;
    next = source.split(/(?<=\n)/).filter(line => {
      if (/^\s*\[/.test(line)) skip = /^\s*\[mcp_servers\.bragi(?:\.[\w.-]+)?\]\s*(?:#.*)?$/.test(line.trim());
      return !skip || /^\s*(?:#|$)/.test(line);
    }).join('');
    if (server) {
      const newline = source.includes('\r\n') ? '\r\n' : '\n';
      next += (next && !next.endsWith('\n') ? newline : '') + addition.replace(/\r?\n/g, newline);
    }
    const actual = parseToml(next);
    if (isObject(actual.mcp_servers) && !Object.keys(actual.mcp_servers).length) delete actual.mcp_servers;
    if (!isDeepStrictEqual(actual, expected)) throw new Error();
  } catch { throw fail('shape', 'Cannot safely update this Codex configuration'); }
  const mode = raw === null ? 0o600 : (await fs.stat(target)).mode & 0o777;
  await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  await atomicWrite(target, (raw?.startsWith('\ufeff') ? '\ufeff' : '') + next, {
    mode, beforeRename: async () => {
      await options.beforeCommit?.();
      if (await readTextIfPresent(file) !== raw) throw fail('changed', 'Codex settings changed during registration');
    },
  });
}

// Old agy installations keep a separate server list. Only invoke agy for an
// exclusively legacy install. The app can manage its JSON even without a CLI.
function oldAgyFile(options: DetectClientOptions) {
  const join = (options.platform ?? process.platform) === 'win32' ? path.win32.join : path.posix.join;
  return join(options.home ?? os.homedir(), '.gemini', 'config', 'mcp_config.json');
}

async function hasAgyApp(options: DetectClientOptions) {
  return (options.platform ?? process.platform) === 'darwin' &&
    (options.checkSystemApps ?? options.systemDirs === undefined) && await pathExists('/Applications/Antigravity.app');
}

async function legacyAgyCli(options: McpRegistrarOptions) {
  if (existsSync(path.dirname(agyConfigPath(options))) || !existsSync(path.dirname(oldAgyFile(options))) || await hasAgyApp(options)) return null;
  return findCli('agy', options);
}

function oldAgyClient(): ClientDescriptor {
  return { ...CLIENTS.antigravity, file: oldAgyFile };
}

function parseAgyListState(stdout: string, wanted: ServerEntry): 'current' | 'outdated' | 'absent' {
  const expected = [wanted.command, ...wanted.args].join(' ');
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^NAME\s+TYPE\s+STATUS\b/.test(line)) continue;
    const match = /^(\S+)\s+(\S+)\s+(\S+)\s+(.+)$/.exec(line);
    if (!match || match[1] !== NAME) continue;
    const [, , type, status, commandUrl] = match;
    return type === 'stdio' && status === 'enabled' && commandUrl.trim() === expected ? 'current' : 'outdated';
  }
  return 'absent';
}

async function agyStatus(options: McpRegistrarOptions) {
  const wanted = serverOf(options.launch);
  const legacy = await readConfig(oldAgyFile(options));
  const bin = await legacyAgyCli(options);
  if (bin) {
    if (legacy.raw !== null) return { available: true, state: stateIn(legacy.data, wanted) };
    const { stdout } = await runClientCli(bin, ['mcp', 'list'], { ...options, clientName: 'Antigravity' });
    return { available: true, state: parseAgyListState(stdout, wanted) };
  }
  const current = await readConfig(agyConfigPath(options));
  // Surface an old registration even if the new file is absent or already current.
  const state = stateIn(legacy.data, wanted) === 'absent' ? stateIn(current.data, wanted) : 'outdated' as const;
  return { available: true, state };
}

export interface ClientDescriptor {
  id: string;
  name: string;
  mode: 'jsonFile' | 'ownCli';
  alwaysShow?: boolean;
  file?: (ctx: {
    join: (...p: string[]) => string;
    isAbsolute: (p: string) => boolean;
    home: string;
    env: Record<string, string | undefined>;
    platform: NodeJS.Platform;
  }) => string;
  entry?: (server: ServerEntry) => ServerEntry;
  available?: (options: McpRegistrarOptions) => Promise<boolean> | boolean;
  status?: (options: McpRegistrarOptions) => Promise<{ available?: boolean; state: 'absent' | 'current' | 'outdated' }> | { available?: boolean; state: 'absent' | 'current' | 'outdated' };
  register?: (server: ServerEntry, options: McpRegistrarOptions) => Promise<void> | void;
  unregister?: (options: McpRegistrarOptions) => Promise<void> | void;
}

const CLIENTS: Record<string, ClientDescriptor> = {
  'claude-code': {
    id: 'claude-code',
    name: 'Claude Code',
    mode: 'jsonFile',
    alwaysShow: true,
    file: ({ join, home, env }) => join(env.CLAUDE_CONFIG_DIR || home, '.claude.json'),
    entry: (server) => ({ type: 'stdio', ...server }),
  },
  'claude-desktop': {
    id: 'claude-desktop',
    name: 'Claude Desktop',
    mode: 'jsonFile',
    alwaysShow: true,
    file: ({ join, home, env, platform, isAbsolute }) => {
      if (platform === 'darwin') return join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
      const base =
        platform === 'win32'
          ? env.APPDATA || join(home, 'AppData', 'Roaming')
          : env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME)
            ? env.XDG_CONFIG_HOME
            : join(home, '.config');
      return join(base, 'Claude', 'claude_desktop_config.json');
    },
    entry: (server) => server,
  },
  cursor: {
    id: 'cursor',
    name: 'Cursor',
    mode: 'jsonFile',
    alwaysShow: true,
    file: ({ join, home }) => join(home, '.cursor', 'mcp.json'),
    entry: (server) => server,
  },
  codex: {
    id: 'codex',
    name: 'Codex',
    mode: 'ownCli',
    alwaysShow: true,
    available: options => detectConnectClient('codex', options),
    status: codexStatus,
    register: async (server, options) => {
      const bin = await findCli('codex', options);
      if ((await codexStatus(options)).state === 'current') return;
      if (!bin) return changeCodex(options, server);
      // Codex creates its default directory, but requires an explicit CODEX_HOME to exist.
      const customHome = (options.env ?? process.env).CODEX_HOME;
      if (customHome && path.isAbsolute(customHome)) await fs.mkdir(customHome, { recursive: true, mode: 0o700 });
      const argv = ['mcp', 'add', NAME, ...sortedEnvFlags(server.env), '--', server.command, ...server.args];
      await runClientCli(bin, argv, { ...options, extraEnv: ['CODEX_HOME'], clientName: 'Codex' });
    },
    unregister: async (options) => {
      const bin = await findCli('codex', options);
      if ((await codexStatus(options)).state === 'absent') return;
      if (!bin) return changeCodex(options, null);
      await runClientCli(bin, ['mcp', 'remove', NAME], { ...options, extraEnv: ['CODEX_HOME'], clientName: 'Codex' });
    },
  },
  antigravity: {
    id: 'antigravity',
    name: 'Antigravity',
    mode: 'ownCli',
    alwaysShow: false,
    available: options => detectConnectClient('antigravity', options),
    file: ({ home, platform }) => agyConfigPath({ home, platform }),
    entry: server => server,
    status: agyStatus,
    register: async (server, options) => {
      const bin = await legacyAgyCli(options);
      if (!bin) {
        // Check both files first. Write the new registration before removing the old one.
        await agyStatus(options);
        await jsonFileRegister(CLIENTS.antigravity, options);
        await jsonFileUnregister(oldAgyClient(), options);
        return;
      }
      if ((await agyStatus(options)).state === 'current') return;
      const argv = ['mcp', 'add', ...sortedEnvFlags(server.env), NAME, server.command, ...server.args];
      await runClientCli(bin, argv, { ...options, clientName: 'Antigravity' });
    },
    unregister: async (options) => {
      const bin = await legacyAgyCli(options);
      if (!bin) {
        // Refuse malformed settings before changing either file.
        await agyStatus(options);
        await jsonFileUnregister(CLIENTS.antigravity, options);
        await jsonFileUnregister(oldAgyClient(), options);
        return;
      }
      if ((await agyStatus(options)).state === 'absent') return;
      await runClientCli(bin, ['mcp', 'remove', NAME], { ...options, clientName: 'Antigravity' });
    },
  },
};

function jsonFilePath(client: ClientDescriptor, { home = os.homedir(), env = process.env, platform = process.platform }: { home?: string; env?: Record<string, string | undefined>; platform?: NodeJS.Platform }) {
  if (typeof client.file !== 'function') throw fail('mode', `${client.id} has no JSON settings file`, 400);
  const { join, isAbsolute } = platform === 'win32' ? path.win32 : path.posix;
  return client.file({ join, isAbsolute, home, env, platform });
}

const temporary = (command: string, platform: NodeJS.Platform) =>
  platform === 'darwin' && (command.includes('/AppTranslocation/') || /^\/Volumes\/Bragi(?: \d[^/]*)?(?:\/|$)/.test(command));

export function mcpLaunch({
  configFile,
  here,
  env = process.env,
  execPath = process.execPath,
  electron = Boolean(process.versions.electron),
  platform = process.platform,
}: {
  configFile: string;
  here: string;
  env?: Record<string, string | undefined>;
  execPath?: string;
  electron?: boolean;
  platform?: NodeJS.Platform;
}): LaunchSpec {
  const command = env.BRAGI_APP_EXECUTABLE || execPath;
  const found = [path.join(here, 'mcp.mjs'), path.resolve(here, '../mcp/src/server.ts')].find((file) => existsSync(file));
  return {
    command,
    args: found ? [found] : [],
    env: { BRAGI_CONFIG: path.resolve(configFile), ...(electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) },
    blocked: !found ? 'noServer' : temporary(command, platform) ? 'temporary' : null,
  };
}

const HOMEBREW_CELLAR_NODE_RE = /^(\/opt\/homebrew|\/usr\/local)\/Cellar\/(node(?:@[^/]+)?)\/[^/]+\/bin\/node$/;

/**
 * Normalizes a Homebrew Cellar Node binary path (e.g. /opt/homebrew/Cellar/node/25.8.0/bin/node or
 * keg-only /opt/homebrew/Cellar/node@22/22.18.0/bin/node) to the stable Homebrew symlink
 * (/opt/homebrew/bin/node or /opt/homebrew/opt/node@22/bin/node) when that symlink resolves to the
 * same binary, so `brew upgrade node` never breaks registered MCP client entries.
 */
export function normalizeNodeExecPath(
  execPath: string,
  {
    platform = process.platform,
    realpath = realpathSync,
  }: { platform?: NodeJS.Platform; realpath?: (p: string) => string } = {},
): string {
  if (platform !== 'darwin' && platform !== 'linux') return execPath;
  const match = HOMEBREW_CELLAR_NODE_RE.exec(execPath);
  if (!match) return execPath;
  const [, prefix, formula] = match;
  let realExec: string;
  try {
    realExec = realpath(execPath);
  } catch {
    return execPath;
  }
  const candidates = [`${prefix}/bin/node`, ...(formula !== 'node' ? [`${prefix}/opt/${formula}/bin/node`] : [])];
  for (const stableBin of candidates) {
    try {
      if (realpath(stableBin) === realExec) return stableBin;
    } catch {
      // Candidate symlink is absent or unreadable; try next candidate.
    }
  }
  return execPath;
}

/** Resolves the MCP launch spec for CLI commands (`bragi connect` / `bragi doctor`). Never includes secrets. */
export function cliMcpLaunch({
  configPath,
  editorUrl,
  env = process.env,
  execPath = process.execPath,
  platform = process.platform,
  mcpEntry,
  realpath = realpathSync,
}: {
  configPath?: string;
  editorUrl?: string;
  env?: Record<string, string | undefined>;
  execPath?: string;
  platform?: NodeJS.Platform;
  mcpEntry?: string;
  realpath?: (p: string) => string;
} = {}): LaunchSpec {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    ...(mcpEntry ? [path.resolve(mcpEntry)] : []),
    path.resolve(here, 'mcp.mjs'),
    path.resolve(here, '../../../apps/mcp/src/server.ts'),
    path.resolve(here, '../../../apps/desktop/bundle/mcp.mjs'),
  ];
  const found = candidates.find((file) => existsSync(file));
  const command = env.BRAGI_APP_EXECUTABLE || normalizeNodeExecPath(execPath, { platform, realpath });
  const effectiveConfig = configPath || env.BRAGI_CONFIG;
  const launchEnv: Record<string, string> = {};
  if (effectiveConfig) {
    launchEnv.BRAGI_CONFIG = path.resolve(effectiveConfig);
  } else {
    for (const key of ['BRAGI_VAULT', 'BRAGI_DRAFTS', 'BRAGI_LEDGER', 'BRAGI_PROPOSALS'] as const) {
      if (typeof env[key] === 'string' && env[key]!.trim()) launchEnv[key] = env[key]!.trim();
    }
  }
  const effectiveEditorUrl = editorUrl || env.BRAGI_EDITOR_URL;
  if (effectiveEditorUrl && effectiveEditorUrl.trim()) {
    launchEnv.BRAGI_EDITOR_URL = resolveEditorBaseUrl(effectiveEditorUrl, {});
  }
  return {
    command,
    args: found ? [found] : [],
    env: safeLaunchEnv(launchEnv),
    blocked: !found ? 'noServer' : temporary(command, platform) ? 'temporary' : null,
  };
}

export function mcpSnippets(launch: LaunchSpec | null | undefined): { json: string; toml: string } | null {
  if (!launch || launch.blocked) return null;
  const server = serverOf(launch);
  return {
    json: JSON.stringify({ mcpServers: { [NAME]: server } }, null, 2),
    toml: stringifyToml({ mcp_servers: { [NAME]: server } }).trimEnd(),
  };
}

async function readConfig(file: string): Promise<{ target: string; raw: string | null; mode: number | null; data: Record<string, unknown> }> {
  let target = file;
  let raw: string | null = null;
  let mode: number | null = null;
  try {
    const link = await fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (link) {
      target = await fs.realpath(file);
      raw = await fs.readFile(target, 'utf8');
      mode = (await fs.stat(target)).mode & 0o777;
    }
  } catch (error) {
    throw fail('read', `Cannot read ${file}: ${(error as Error).message}`);
  }
  if (raw === null) return { target, raw, mode, data: {} };
  let data: unknown;
  try {
    data = JSON.parse(raw.replace(/^\ufeff/, ''));
  } catch (error) {
    throw fail('parse', `${file} is not valid JSON: ${(error as Error).message}`);
  }
  if (!isObject(data) || (data.mcpServers !== undefined && !isObject(data.mcpServers))) {
    throw fail('shape', `${file} does not hold the settings object expected`);
  }
  return { target, raw, mode, data };
}

function stateIn(data: Record<string, unknown>, wanted: ServerEntry): 'absent' | 'current' | 'outdated' {
  const servers = isObject(data.mcpServers) ? data.mcpServers : undefined;
  const saved = servers?.[NAME];
  if (saved === undefined) return 'absent';
  const savedObj = isObject(saved) ? saved : null;
  const same =
    savedObj !== null &&
    savedObj.disabled !== true &&
    (savedObj.type ?? wanted.type) === wanted.type &&
    savedObj.command === wanted.command &&
    isDeepStrictEqual(savedObj.args, wanted.args) &&
    isDeepStrictEqual(savedObj.env, wanted.env);
  return same ? 'current' : 'outdated';
}

async function jsonFileStatus(client: ClientDescriptor, options: McpRegistrarOptions): Promise<ClientStatusRow> {
  const file = jsonFilePath(client, options);
  const wanted = client.entry!(serverOf(options.launch));
  try {
    return { id: client.id, name: client.name, mode: 'jsonFile', path: file, state: stateIn((await readConfig(file)).data, wanted) };
  } catch (error) {
    const norm = normalizeError(error, 'read');
    return { id: client.id, name: client.name, mode: 'jsonFile', path: file, state: 'error', code: norm.code };
  }
}

async function change(
  client: ClientDescriptor,
  { beforeCommit, ...options }: McpRegistrarOptions,
  plan: (data: Record<string, unknown>) => Record<string, unknown> | null,
): Promise<ClientStatusRow> {
  const file = jsonFilePath(client, options);
  for (let attempt = 1; ; attempt++) {
    const { target, raw, mode, data } = await readConfig(file);
    const next = plan(data);
    if (next === null) break;
    const unchanged = async () => {
      await beforeCommit?.();
      const now = await fs.readFile(target, 'utf8').catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (now !== raw) throw fail('changed', `${file} kept changing while Bragi was writing it. Quit the app that uses it and try again.`);
    };
    try {
      await fs.mkdir(path.dirname(target), { recursive: true });
      await atomicWrite(target, JSON.stringify(next, null, 2) + '\n', { beforeRename: unchanged, mode });
      break;
    } catch (error) {
      const err = error as Partial<SafeError>;
      if (err.code === 'changed' && attempt < ATTEMPTS) continue;
      if ((err as Record<symbol, unknown>)[SAFE_ERROR]) throw error;
      throw fail('write', `Cannot write ${file}: ${(error as Error).message}`, 500);
    }
  }
  return jsonFileStatus(client, options);
}

async function jsonFileRegister(client: ClientDescriptor, options: McpRegistrarOptions): Promise<ClientStatusRow> {
  const wanted = client.entry!(serverOf(options.launch));
  return change(client, options, (data) =>
    stateIn(data, wanted) === 'current'
      ? null
      : { ...data, mcpServers: { ...(isObject(data.mcpServers) ? data.mcpServers : {}), [NAME]: wanted } },
  );
}

async function jsonFileUnregister(client: ClientDescriptor, options: McpRegistrarOptions): Promise<ClientStatusRow> {
  return change(client, options, (data) => {
    const servers = isObject(data.mcpServers) ? data.mcpServers : null;
    if (!servers || servers[NAME] === undefined) return null;
    const { [NAME]: _gone, ...rest } = servers;
    return { ...data, mcpServers: rest };
  });
}

async function ownCliStatus(client: ClientDescriptor, options: McpRegistrarOptions): Promise<ClientStatusRow> {
  try {
    const seen = await client.status!(options);
    return { ...seen, id: client.id, name: client.name, mode: 'ownCli' };
  } catch (error) {
    const norm = normalizeError(error);
    return { id: client.id, name: client.name, mode: 'ownCli', state: 'error', code: norm.code };
  }
}

const MODES = {
  jsonFile: {
    available: async () => true,
    status: jsonFileStatus,
    register: jsonFileRegister,
    unregister: jsonFileUnregister,
  },
  ownCli: {
    available: async (client: ClientDescriptor, options: McpRegistrarOptions) =>
      typeof client.available === 'function' ? Boolean(await client.available(options)) : true,
    status: ownCliStatus,
    register: async (client: ClientDescriptor, options: McpRegistrarOptions) => {
      try {
        await client.register!(serverOf(options.launch), options);
      } catch (error) {
        throw normalizeError(error);
      }
      return ownCliStatus(client, options);
    },
    unregister: async (client: ClientDescriptor, options: McpRegistrarOptions) => {
      try {
        await client.unregister!(options);
      } catch (error) {
        throw normalizeError(error);
      }
      return ownCliStatus(client, options);
    },
  },
};

export function createMcpRegistrar(registry: Record<string, ClientDescriptor> = CLIENTS) {
  const clientOf = (id: string) => {
    if (typeof id !== 'string' || !Object.hasOwn(registry, id)) throw fail('client', 'Unknown client', 400);
    return registry[id];
  };
  const modeOf = (client: ClientDescriptor) => {
    if (!Object.hasOwn(MODES, client.mode)) throw new Error(`Unsupported MCP registration mode: ${client.mode}`);
    return MODES[client.mode];
  };
  const probeClient = async (client: ClientDescriptor, options: McpRegistrarOptions): Promise<ClientStatusRow | null> => {
    let mode;
    try {
      mode = modeOf(client);
    } catch {
      return { id: client.id, name: client.name, mode: client.mode, state: 'error', code: 'mode' };
    }
    const alwaysShow = client.alwaysShow ?? client.mode === 'jsonFile';
    let available: boolean;
    try {
      available = await mode.available(client, options);
    } catch (error) {
      const norm = normalizeError(error);
      return alwaysShow ? { id: client.id, name: client.name, mode: client.mode, available: false, state: 'error', code: norm.code } : null;
    }
    if (!available) {
      return alwaysShow ? { id: client.id, name: client.name, mode: client.mode, available: false, state: 'unavailable' } : null;
    }
    try {
      return await mode.status(client, options);
    } catch (error) {
      const norm = normalizeError(error);
      return {
        id: client.id,
        name: client.name,
        mode: client.mode,
        ...(client.mode === 'ownCli' ? { available: true } : {}),
        state: 'error',
        code: norm.code,
      };
    }
  };
  return {
    clients: () => Object.values(registry).map(({ id, name, mode }) => ({ id, name, mode })),
    configPath: (id: string, options: { home?: string; env?: Record<string, string | undefined>; platform?: NodeJS.Platform }) =>
      jsonFilePath(clientOf(id), options),
    status: async (options: McpRegistrarOptions) => {
      const rows = (await Promise.all(Object.values(registry).map((client) => probeClient(client, options)))).filter(
        (r): r is ClientStatusRow => r !== null,
      );
      return {
        clients: rows,
        entry: serverOf(options.launch),
        blocked: options.launch.blocked,
        snippets: mcpSnippets(options.launch),
      };
    },
    register: async (id: string, options: McpRegistrarOptions) => {
      const client = clientOf(id);
      const { launch } = options;
      if (launch.blocked) {
        throw fail(
          launch.blocked,
          launch.blocked === 'temporary' ? 'Move Bragi to the Applications folder first' : 'The MCP server is missing from this build',
        );
      }
      const mode = modeOf(client);
      let available: boolean;
      try {
        available = await mode.available(client, options);
      } catch (error) {
        throw normalizeError(error);
      }
      if (!available) throw fail('unavailable', `${client.name} is not available`);
      return mode.register(client, options);
    },
    unregister: async (id: string, options: McpRegistrarOptions) => {
      const client = clientOf(id);
      const mode = modeOf(client);
      let available: boolean;
      try {
        available = await mode.available(client, options);
      } catch (error) {
        throw normalizeError(error);
      }
      if (!available) throw fail('unavailable', `${client.name} is not available`);
      return mode.unregister(client, options);
    },
  };
}

const defaultRegistrar = createMcpRegistrar(CLIENTS);
export const mcpClients = () => defaultRegistrar.clients();
export const mcpConfigPath = (id: string, options: { home?: string; env?: Record<string, string | undefined>; platform?: NodeJS.Platform }) =>
  defaultRegistrar.configPath(id, options);
export const mcpStatus = (options: McpRegistrarOptions) => defaultRegistrar.status(options);
export const mcpRegister = (id: string, options: McpRegistrarOptions) => defaultRegistrar.register(id, options);
export const mcpUnregister = (id: string, options: McpRegistrarOptions) => defaultRegistrar.unregister(id, options);

// ---- Phase 2 CLI connect engine (`bragi connect` + `bragi doctor` detection) ---------------------------------------------

export const CONNECT_CLIENT_IDS = ['claude-code', 'antigravity', 'codex', 'cursor', 'claude-desktop', 'orca'] as const;
export type ConnectClientId = (typeof CONNECT_CLIENT_IDS)[number];

const ORCA_DELEGATES: readonly ConnectClientId[] = ['claude-code', 'codex', 'antigravity'];

const pathExists = (p: string) => fs.access(p).then(() => true, () => false);

export interface DetectClientOptions {
  home?: string;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  systemDirs?: string[];
  /** When false (e.g. isolated test homes), skips /Applications/*.app probes. */
  checkSystemApps?: boolean;
}

/** Read-only presence check for each supported client on this machine. Never creates files or folders. */
export async function detectConnectClient(id: ConnectClientId, opts: DetectClientOptions = {}): Promise<boolean> {
  const home = opts.home ?? os.homedir();
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const join = platform === 'win32' ? path.win32.join : path.posix.join;
  const checkApps = opts.checkSystemApps ?? opts.systemDirs === undefined;
  const cliOpts = { home, env, platform, systemDirs: opts.systemDirs };

  switch (id) {
    case 'claude-code':
      return (
        Boolean(await findCli('claude', cliOpts)) ||
        (await pathExists(mcpConfigPath('claude-code', { home, env, platform }))) ||
        (await pathExists(join(home, '.claude')))
      );
    case 'antigravity':
      return Boolean(await findCli('agy', cliOpts)) || await pathExists(join(home, '.gemini', 'antigravity')) ||
        await pathExists(oldAgyFile(opts)) || await hasAgyApp(opts);
    case 'codex':
      return Boolean(await findCli('codex', cliOpts)) || await pathExists(env.CODEX_HOME || join(home, '.codex')) ||
        (checkApps && platform === 'darwin' && await pathExists('/Applications/Codex.app'));
    case 'cursor':
      return (
        (await pathExists(join(home, '.cursor'))) ||
        Boolean(await findCli('cursor', cliOpts)) ||
        (checkApps && platform === 'darwin' && (await pathExists('/Applications/Cursor.app')))
      );
    case 'claude-desktop':
      return await pathExists(path.dirname(mcpConfigPath('claude-desktop', { home, env, platform })));
    case 'orca':
      return (
        Boolean(await findCli('orca', cliOpts)) ||
        (await pathExists(join(home, '.orca'))) ||
        (checkApps && platform === 'darwin' && (await pathExists('/Applications/Orca.app')))
      );
  }
}

export interface ConnectMcpOutcome {
  action: 'create' | 'created' | 'update' | 'updated' | 'remove' | 'removed' | 'noop' | 'skip_unavailable' | 'delegated' | 'skipped' | 'error';
  state: 'absent' | 'current' | 'outdated' | 'error' | 'unavailable' | 'delegated' | 'skipped';
  target?: string;
  code?: string;
  error?: string;
  delegated_clients?: Array<{ id: string; state: string }>;
  env_keys?: string[];
}

export interface ConnectClientReport {
  id: ConnectClientId;
  name: string;
  detected: boolean;
  mcp: ConnectMcpOutcome;
  skill: SkillInstallResult | { action: 'skipped'; state: 'skipped'; path: null };
}

export interface ConnectSummary {
  ok: boolean;
  dry_run: boolean;
  unregister: boolean;
  blocked: 'noServer' | 'temporary' | null;
  launch: { command: string; args: string[]; env_keys: string[] };
  clients: ConnectClientReport[];
}

export interface ConnectOptions {
  clients?: ConnectClientId[];
  all?: boolean;
  skipSkills?: boolean;
  skillsOnly?: boolean;
  forceSkills?: boolean;
  unregister?: boolean;
  dryRun?: boolean;
  configPath?: string;
  editorUrl?: string;
  home?: string;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  systemDirs?: string[];
  checkSystemApps?: boolean;
  launch?: LaunchSpec;
  cliTimeoutMs?: number;
}

const CLIENT_NAMES: Record<ConnectClientId, string> = {
  'claude-code': 'Claude Code',
  antigravity: 'Antigravity',
  codex: 'Codex',
  cursor: 'Cursor',
  'claude-desktop': 'Claude Desktop',
  orca: 'Orca',
};

/** Inspects detected status + MCP registration + skill status for all or selected clients (strictly read-only). */
export async function inspectConnectClients(
  opts: Pick<ConnectOptions, 'clients' | 'configPath' | 'editorUrl' | 'home' | 'env' | 'platform' | 'systemDirs' | 'checkSystemApps' | 'launch' | 'cliTimeoutMs'> = {},
): Promise<{
  launch: LaunchSpec;
  detected: Record<ConnectClientId, boolean>;
  mcpByClient: Map<string, ClientStatusRow>;
  skillsByClient: Map<ConnectClientId, ReturnType<typeof inspectSkillFile> extends Promise<infer T> ? T | null : never>;
}> {
  const home = opts.home ?? os.homedir();
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const launch = opts.launch ?? cliMcpLaunch({ configPath: opts.configPath, editorUrl: opts.editorUrl, env, platform });
  const regOpts: McpRegistrarOptions = { home, env, platform, launch, checkSystemApps: opts.checkSystemApps, systemDirs: opts.systemDirs, cliTimeoutMs: opts.cliTimeoutMs };

  const detectedEntries = await Promise.all(
    CONNECT_CLIENT_IDS.map(async (id) => [id, await detectConnectClient(id, { home, env, platform, systemDirs: opts.systemDirs, checkSystemApps: opts.checkSystemApps })] as const),
  );
  const detected = Object.fromEntries(detectedEntries) as Record<ConnectClientId, boolean>;
  const status = await mcpStatus(regOpts);
  const mcpByClient = new Map<string, ClientStatusRow>(status.clients.map((c) => [c.id, c]));

  // Probe antigravity explicitly when requested/detected even if CLI was absent in status (since alwaysShow is false).
  if (!mcpByClient.has('antigravity')) {
    mcpByClient.set('antigravity', { id: 'antigravity', name: 'Antigravity', mode: 'ownCli', available: false, state: 'unavailable' });
  }

  const targetIds = opts.clients ?? [...CONNECT_CLIENT_IDS];
  const skillsByClient = new Map<ConnectClientId, Awaited<ReturnType<typeof inspectSkillFile>> | null>();
  for (const id of targetIds) {
    const sp = skillPathForClient(id, { home, platform });
    skillsByClient.set(id, sp ? await inspectSkillFile(sp) : null);
  }

  return { launch, detected, mcpByClient, skillsByClient };
}

/**
 * Registers (or unregisters / plans via --dry-run) Bragi's MCP server and `bragi-workflow` skill
 * across supported agent clients. Never leaks secrets and never overwrites invalid config files.
 */
export async function connectClients(opts: ConnectOptions = {}): Promise<ConnectSummary> {
  const home = opts.home ?? os.homedir();
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const dryRun = Boolean(opts.dryRun);
  const unregister = Boolean(opts.unregister);
  const skipSkills = Boolean(opts.skipSkills);
  const skillsOnly = Boolean(opts.skillsOnly);
  const forceSkills = Boolean(opts.forceSkills);

  const effectiveEnv = opts.configPath ? { ...env, BRAGI_CONFIG: opts.configPath } : env;
  // Validate config early if present so broken settings surface cleanly before touching client configs.
  if (effectiveEnv.BRAGI_CONFIG) loadSettings(effectiveEnv);

  const launch = opts.launch ?? cliMcpLaunch({ configPath: opts.configPath, editorUrl: opts.editorUrl, env: effectiveEnv, platform });
  const resolvedLaunchEnv = serverOf(launch).env;
  if (!unregister && !skillsOnly) {
    const hasWorkspaceEnv = Boolean(
      resolvedLaunchEnv.BRAGI_CONFIG ||
      resolvedLaunchEnv.BRAGI_VAULT ||
      (resolvedLaunchEnv.BRAGI_DRAFTS && resolvedLaunchEnv.BRAGI_LEDGER),
    );
    if (!hasWorkspaceEnv) {
      throw new ConfigError(
        'No Bragi workspace is configured. Set BRAGI_VAULT=/path/to/vault or BRAGI_CONFIG=/path/to/bragi.config.json (or pass --config <path>) before running `bragi connect`.',
      );
    }
  }
  const envKeys = Object.keys(resolvedLaunchEnv).sort();
  const regOpts: McpRegistrarOptions = { home, env: effectiveEnv, platform, launch, checkSystemApps: opts.checkSystemApps, systemDirs: opts.systemDirs, cliTimeoutMs: opts.cliTimeoutMs };

  const inspected = await inspectConnectClients({ ...opts, env: effectiveEnv, home, platform, launch });

  let targets: ConnectClientId[];
  if (opts.clients && opts.clients.length > 0) {
    targets = [...new Set(opts.clients)];
  } else if (opts.all) {
    targets = [...CONNECT_CLIENT_IDS];
  } else {
    targets = CONNECT_CLIENT_IDS.filter((id) => inspected.detected[id]);
  }

  const skillDoneByPath = new Map<string, SkillInstallResult>();
  const reports: ConnectClientReport[] = [];
  let hasError = false;

  const runMcpForConcrete = async (id: Exclude<ConnectClientId, 'orca'>): Promise<ConnectMcpOutcome> => {
    const cur = inspected.mcpByClient.get(id);
    const targetPath =
      CLIENTS[id].mode === 'jsonFile'
        ? mcpConfigPath(id, { home, env: effectiveEnv, platform })
        : id === 'codex'
          ? codexConfigPath({ home, env: effectiveEnv, platform })
          : await legacyAgyCli(regOpts) ? oldAgyFile(regOpts) : agyConfigPath(regOpts);

    if (!cur || cur.state === 'unavailable') {
      return { action: 'skip_unavailable', state: 'unavailable', target: targetPath, env_keys: envKeys };
    }
    if (cur.state === 'error') {
      hasError = true;
      return { action: 'error', state: 'error', target: targetPath, code: cur.code, error: SAFE_FALLBACKS[cur.code ?? 'cli']?.[0] ?? 'Client settings error', env_keys: envKeys };
    }

    if (dryRun) {
      if (unregister) {
        return {
          action: cur.state === 'absent' ? 'noop' : 'remove',
          state: cur.state,
          target: targetPath,
          env_keys: envKeys,
        };
      }
      if (launch.blocked) {
        hasError = true;
        return { action: 'error', state: 'error', target: targetPath, code: launch.blocked, error: SAFE_FALLBACKS[launch.blocked][0], env_keys: envKeys };
      }
      const action = cur.state === 'current' ? 'noop' : cur.state === 'absent' ? 'create' : 'update';
      return { action, state: cur.state, target: targetPath, env_keys: envKeys };
    }

    if (unregister) {
      if (cur.state === 'absent') return { action: 'noop', state: 'absent', target: targetPath, env_keys: envKeys };
      try {
        const after = await mcpUnregister(id, regOpts);
        inspected.mcpByClient.set(id, after);
        return { action: 'removed', state: after.state, target: targetPath, env_keys: envKeys };
      } catch (e) {
        const norm = normalizeError(e);
        hasError = true;
        return { action: 'error', state: 'error', target: targetPath, code: norm.code, error: norm.message, env_keys: envKeys };
      }
    }

    if (cur.state === 'current') {
      return { action: 'noop', state: 'current', target: targetPath, env_keys: envKeys };
    }
    try {
      const after = await mcpRegister(id, regOpts);
      inspected.mcpByClient.set(id, after);
      return {
        action: cur.state === 'absent' ? 'created' : 'updated',
        state: after.state,
        target: targetPath,
        env_keys: envKeys,
      };
    } catch (e) {
      const norm = normalizeError(e);
      hasError = true;
      return { action: 'error', state: 'error', target: targetPath, code: norm.code, error: norm.message, env_keys: envKeys };
    }
  };

  // Process concrete clients first so Orca sees their updated states when run together.
  const orderedTargets = [...targets.filter((id) => id !== 'orca'), ...(targets.includes('orca') ? (['orca'] as const) : [])];
  const concreteResults = new Map<ConnectClientId, ConnectMcpOutcome>();

  for (const id of orderedTargets) {
    let mcpOutcome: ConnectMcpOutcome;
    if (skillsOnly) {
      mcpOutcome = { action: 'skipped', state: 'skipped' };
    } else if (id === 'orca') {
      const delegates = ORCA_DELEGATES.filter((d) => inspected.detected[d] || concreteResults.has(d));
      const delegatedStates: Array<{ id: string; state: string }> = [];
      for (const d of delegates) {
        if (!concreteResults.has(d) && d !== 'orca') {
          const res = await runMcpForConcrete(d as Exclude<ConnectClientId, 'orca'>);
          concreteResults.set(d, res);
        }
        const st = concreteResults.get(d)?.state ?? inspected.mcpByClient.get(d)?.state ?? 'unavailable';
        delegatedStates.push({ id: d, state: st });
      }
      mcpOutcome = {
        action: 'delegated',
        state: 'delegated',
        delegated_clients: delegatedStates,
        env_keys: envKeys,
      };
    } else {
      mcpOutcome = concreteResults.get(id) ?? (await runMcpForConcrete(id));
      concreteResults.set(id, mcpOutcome);
    }

    let skillOutcome: SkillInstallResult | { action: 'skipped'; state: 'skipped'; path: null };
    const sp = skillPathForClient(id, { home, platform });
    if (skipSkills || sp === null) {
      skillOutcome = { action: 'skipped', state: 'skipped', path: null };
    } else if (skillDoneByPath.has(sp)) {
      skillOutcome = { ...skillDoneByPath.get(sp)!, action: 'noop' };
    } else {
      const res = unregister
        ? await removeSkillFile(sp, { force: forceSkills, dryRun })
        : await installSkillFile(sp, { force: forceSkills, dryRun });
      if (res.action === 'error') hasError = true;
      skillDoneByPath.set(sp, res);
      skillOutcome = res;
    }

    reports.push({
      id,
      name: CLIENT_NAMES[id],
      detected: inspected.detected[id],
      mcp: mcpOutcome,
      skill: skillOutcome,
    });
  }

  // Restore original requested order.
  const byId = new Map(reports.map((r) => [r.id, r]));
  const finalClients = targets.map((id) => byId.get(id)!);

  return {
    ok: !hasError && (!launch.blocked || skillsOnly || unregister),
    dry_run: dryRun,
    unregister,
    blocked: launch.blocked,
    launch: { command: launch.command, args: launch.args, env_keys: envKeys },
    clients: finalClients,
  };
}
