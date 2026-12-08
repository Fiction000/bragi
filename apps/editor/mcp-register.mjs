// "Connect your agent" (desktop app only): registers Bragi's own MCP server with supported clients.
// Registration uses two modes:
// - jsonFile: edits the client's JSON settings file directly (Claude Code, Claude Desktop, Cursor).
//   Which files are written is decided here, from the client's name and this machine; a request never names a path.
//   The only thing Bragi owns in those files is mcpServers.bragi. Everything else is carried over, and a file that
//   cannot be read as a JSON object is left exactly as it is.
// - ownCli: delegates add/remove to the client's own CLI (Codex, and Antigravity when detected).
//   Subprocesses always run via execFile (shell: false), an allowlisted environment (no BRAGI_* or API keys), and a
//   hard timeout. Bragi never rewrites TOML/YAML or opaque stores directly; status reads are strictly read-only.
import { execFile } from 'node:child_process';
import { constants, existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml';
import { atomicWrite } from './atomic.mjs';

const NAME = 'bragi';
const ATTEMPTS = 3;
const CLI_TIMEOUT_MS = 15_000;
const CLI_MAX_BUFFER = 1024 * 1024;
const SAFE_ERROR = Symbol('mcpSafeError');
const SAFE_FALLBACKS = {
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
const fail = (code, message, status = 409) => Object.assign(new Error(message), { code, status, [SAFE_ERROR]: true });
const isObject = value => typeof value === 'object' && value !== null && !Array.isArray(value);

// Normalize any adapter or subprocess failure into a safe { code, status } error without leaking raw stderr/stdout.
function normalizeError(error, defaultCode = 'cli') {
  if (error && error[SAFE_ERROR]) return error;
  const rawCode = typeof error?.code === 'string' ? error.code : null;
  if (rawCode && Object.hasOwn(SAFE_FALLBACKS, rawCode)) {
    const [message, fallbackStatus] = SAFE_FALLBACKS[rawCode];
    const status = Number.isInteger(error.status) ? error.status : fallbackStatus;
    return fail(rawCode, message, status);
  }
  if (error?.killed || rawCode === 'ETIMEDOUT') {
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

export function cliEnv({ env = process.env, home, extraKeys = [], platform = process.platform, bin, execPath } = {}) {
  const allowed = new Set([...COMMON_ENV, ...(platform === 'win32' ? WIN_ENV : []), ...extraKeys]);
  const out = {};
  for (const [key, value] of Object.entries(env ?? {})) {
    if (typeof value !== 'string') continue;
    if (key.startsWith('BRAGI_')) continue;
    if (allowed.has(key) || /^LC_[A-Z0-9_]+$/.test(key)) out[key] = value;
  }
  // Prepend the resolved CLI directory and the Node runtime directory to PATH so `#!/usr/bin/env node` shims (e.g. codex)
  // still run when macOS Finder launches the GUI app with a minimal system PATH.
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const delim = platform === 'win32' ? ';' : ':';
  const effectiveExecPath = execPath !== undefined ? execPath : (platform === process.platform ? process.execPath : undefined);
  const prependDirs = [];
  for (const candidate of [bin, effectiveExecPath]) {
    if (typeof candidate !== 'string' || !candidate) continue;
    const dir = pathMod.dirname(candidate);
    if (dir && dir !== '.') prependDirs.push(dir);
  }
  const existingPath = [out.PATH, out.Path].filter(Boolean).join(delim);
  const mergedDirs = [];
  const seen = new Set();
  const norm = dir => (platform === 'win32' ? dir.toLowerCase() : dir);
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
  // Pin the child CLI to the same home directory Bragi reads from (essential for isolated homes and tests).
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

const defaultSystemDirs = platform => (platform === 'win32' ? [] : ['/opt/homebrew/bin', '/usr/local/bin']);

async function findCli(binary, { home, env = process.env, platform = process.platform, systemDirs } = {}) {
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const delim = platform === 'win32' ? ';' : ':';
  const rawPath = env?.PATH ?? env?.Path ?? '';
  const dirs = [
    ...rawPath.split(delim).filter(Boolean),
    ...(home ? [pathMod.join(home, '.local', 'bin')] : []),
    ...(platform === 'win32' && env?.APPDATA ? [pathMod.join(env.APPDATA, 'npm')] : []),
    ...(systemDirs ?? defaultSystemDirs(platform)),
  ];
  const candidates = platform === 'win32' ? [`${binary}.exe`, `${binary}.cmd`, `${binary}.bat`] : [binary];
  const seen = new Set();
  for (const dir of dirs) {
    if (seen.has(dir)) continue;
    seen.add(dir);
    for (const fileName of candidates) {
      const full = pathMod.join(dir, fileName);
      try {
        await fs.access(full, platform === 'win32' ? constants.F_OK : constants.X_OK);
        if ((await fs.stat(full)).isFile()) return full;
      } catch { /* next */ }
    }
  }
  return null;
}

// Quote arguments for cmd.exe /d /s /c when running Windows .cmd/.bat shims (Node 22 rejects .cmd with direct execFile).
// Note '=' is NOT in the unquoted allowlist because batch files split unquoted KEY=VALUE tokens on '='.
export const quoteWindowsCmdArg = arg => (/^[\w\-.:/\\]+$/.test(arg) ? arg : `"${arg.replace(/(\\+)$/, '$1$1')}"`);

function runCli(bin, argv, { home, env = process.env, platform = process.platform, cliTimeoutMs = CLI_TIMEOUT_MS, extraEnv = [], clientName = 'Client', execPath } = {}) {
  const safeEnv = cliEnv({ env, home, extraKeys: extraEnv, platform, bin, execPath });
  const isWinCmd = platform === 'win32' && /\.(cmd|bat)$/i.test(bin);
  if (isWinCmd && [bin, ...argv].some(arg => WIN_CMD_UNSAFE.test(arg))) {
    return Promise.reject(fail('cli', `${clientName} command rejected unsafe characters`, 400));
  }
  const execBin = isWinCmd ? (safeEnv.ComSpec || safeEnv.COMSPEC || 'cmd.exe') : bin;
  const execArgs = isWinCmd ? ['/d', '/s', '/c', `"${[bin, ...argv].map(quoteWindowsCmdArg).join(' ')}"`] : argv;
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(guard);
      fn(value);
    };
    const child = execFile(execBin, execArgs, {
      env: safeEnv,
      cwd: os.tmpdir(),
      maxBuffer: CLI_MAX_BUFFER,
      shell: false,
      windowsHide: true,
      ...(isWinCmd ? { windowsVerbatimArguments: true } : {}),
    }, (error, stdout) => {
      if (!error) return finish(resolve, { stdout: String(stdout ?? '') });
      if (error.killed || error.signal || error.code === 'ETIMEDOUT') {
        return finish(reject, fail('timeout', `${clientName} command timed out`, 504));
      }
      if (error.code === 'ENOENT') {
        return finish(reject, fail('unavailable', `${clientName} is not available`, 409));
      }
      return finish(reject, fail('cli', `${clientName} command failed`, 500));
    });
    const guard = setTimeout(() => {
      if (isWinCmd && child.pid) {
        execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { shell: false, windowsHide: true }, () => { try { child.kill(); } catch { /* ignore */ } });
      } else {
        try { child.kill(); } catch { /* ignore */ }
      }
      finish(reject, fail('timeout', `${clientName} command timed out`, 504));
    }, cliTimeoutMs);
    guard.unref?.();
    child.stdin?.end();
  });
}

const sortedEnvFlags = env => Object.entries(env).sort(([a], [b]) => a.localeCompare(b)).flatMap(([key, value]) => ['--env', `${key}=${value}`]);
const plainEnv = value => (isObject(value) ? { ...value } : value);

function codexConfigPath({ home, env = process.env, platform = process.platform }) {
  const { join } = platform === 'win32' ? path.win32 : path.posix;
  const base = typeof env?.CODEX_HOME === 'string' && env.CODEX_HOME.trim() ? env.CODEX_HOME : join(home, '.codex');
  return join(base, 'config.toml');
}

function agyConfigPath({ home, platform = process.platform }) {
  const { join } = platform === 'win32' ? path.win32 : path.posix;
  return join(home, '.gemini', 'config', 'mcp_config.json');
}

async function readTextIfPresent(file) {
  try {
    const link = await fs.lstat(file).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (!link) return null;
    const target = await fs.realpath(file);
    return await fs.readFile(target, 'utf8');
  } catch {
    throw fail('read', 'Cannot read settings file');
  }
}

async function codexStatus(options) {
  const file = codexConfigPath(options);
  const raw = await readTextIfPresent(file);
  if (raw === null) return { available: true, state: 'absent' };
  let data;
  try { data = parseToml(raw.replace(/^\ufeff/, '')); } catch { throw fail('parseToml', 'This settings file is not valid TOML'); }
  if (!isObject(data) || (data.mcp_servers !== undefined && !isObject(data.mcp_servers))) {
    throw fail('shape', 'This settings file does not hold the settings object expected');
  }
  const saved = data.mcp_servers?.[NAME];
  if (saved === undefined) return { available: true, state: 'absent' };
  const wanted = serverOf(options.launch);
  const savedArgs = saved?.args === undefined ? [] : saved.args;
  const savedEnv = saved?.env === undefined ? {} : plainEnv(saved.env);
  const same = isObject(saved) && saved.enabled !== false && saved.command === wanted.command
    && isDeepStrictEqual(savedArgs, wanted.args) && isDeepStrictEqual(savedEnv, wanted.env);
  return { available: true, state: same ? 'current' : 'outdated' };
}

function parseAgyListState(stdout, wanted) {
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

async function agyStatus(options) {
  const wanted = serverOf(options.launch);
  const file = agyConfigPath(options);
  const raw = await readTextIfPresent(file);
  if (raw !== null) {
    let data;
    try { data = JSON.parse(raw.replace(/^\ufeff/, '')); } catch { throw fail('parse', 'This settings file is not valid JSON'); }
    if (!isObject(data) || (data.mcpServers !== undefined && !isObject(data.mcpServers))) {
      throw fail('shape', 'This settings file does not hold the settings object expected');
    }
    const saved = data.mcpServers?.[NAME];
    if (saved === undefined) return { available: true, state: 'absent' };
    const savedArgs = saved?.args === undefined ? [] : saved.args;
    const savedEnv = saved?.env === undefined ? {} : plainEnv(saved.env);
    const same = isObject(saved) && saved.disabled !== true && saved.command === wanted.command
      && isDeepStrictEqual(savedArgs, wanted.args) && isDeepStrictEqual(savedEnv, wanted.env);
    return { available: true, state: same ? 'current' : 'outdated' };
  }
  // Fall back to `agy mcp list` when the observed config file does not exist (e.g. fresh install or relocated store).
  const bin = await findCli('agy', options);
  if (!bin) throw fail('unavailable', 'Antigravity is not available', 409);
  const { stdout } = await runCli(bin, ['mcp', 'list'], { ...options, clientName: 'Antigravity' });
  return { available: true, state: parseAgyListState(stdout, wanted) };
}

// One row per client: registration mode, display name, and mode-specific descriptor.
// Interactive-only CLIs (e.g. `hermes mcp add`, which prompts on stdin and cancels on EOF) are intentionally excluded
// from 1-click ownCli registration and left for manual snippet setup.
const CLIENTS = {
  // `claude mcp add -s user` writes here; CLAUDE_CONFIG_DIR moves the file.
  'claude-code': {
    id: 'claude-code',
    name: 'Claude Code',
    mode: 'jsonFile',
    alwaysShow: true,
    file: ({ join, home, env }) => join(env.CLAUDE_CONFIG_DIR || home, '.claude.json'),
    entry: server => ({ type: 'stdio', ...server }),
  },
  'claude-desktop': {
    id: 'claude-desktop',
    name: 'Claude Desktop',
    mode: 'jsonFile',
    alwaysShow: true,
    file: ({ join, home, env, platform, isAbsolute }) => {
      if (platform === 'darwin') return join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
      const base = platform === 'win32'
        ? env.APPDATA || join(home, 'AppData', 'Roaming')
        // The XDG specification ignores a relative value.
        : env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : join(home, '.config');
      return join(base, 'Claude', 'claude_desktop_config.json');
    },
    entry: server => server,
  },
  // Cursor reads global MCP servers from ~/.cursor/mcp.json on macOS, Linux, and Windows.
  cursor: {
    id: 'cursor',
    name: 'Cursor',
    mode: 'jsonFile',
    alwaysShow: true,
    file: ({ join, home }) => join(home, '.cursor', 'mcp.json'),
    entry: server => server,
  },
  // Codex is always shown (permanent row); when the `codex` CLI is missing, status reports unavailable.
  codex: {
    id: 'codex',
    name: 'Codex',
    mode: 'ownCli',
    alwaysShow: true,
    available: async options => Boolean(await findCli('codex', options)),
    status: codexStatus,
    register: async (server, options) => {
      const bin = await findCli('codex', options);
      if (!bin) throw fail('unavailable', 'Codex is not available', 409);
      if ((await codexStatus(options)).state === 'current') return;
      const argv = ['mcp', 'add', NAME, ...sortedEnvFlags(server.env), '--', server.command, ...server.args];
      await runCli(bin, argv, { ...options, extraEnv: ['CODEX_HOME'], clientName: 'Codex' });
    },
    unregister: async options => {
      const bin = await findCli('codex', options);
      if (!bin) throw fail('unavailable', 'Codex is not available', 409);
      if ((await codexStatus(options)).state === 'absent') return;
      await runCli(bin, ['mcp', 'remove', NAME], { ...options, extraEnv: ['CODEX_HOME'], clientName: 'Codex' });
    },
  },
  // Antigravity (`agy`) is shown only when the CLI is detected on this machine.
  antigravity: {
    id: 'antigravity',
    name: 'Antigravity',
    mode: 'ownCli',
    alwaysShow: false,
    available: async options => Boolean(await findCli('agy', options)),
    status: agyStatus,
    register: async (server, options) => {
      const bin = await findCli('agy', options);
      if (!bin) throw fail('unavailable', 'Antigravity is not available', 409);
      if ((await agyStatus(options)).state === 'current') return;
      // Note: `agy mcp add` requires all flags (--env) BEFORE <name>.
      const argv = ['mcp', 'add', ...sortedEnvFlags(server.env), NAME, server.command, ...server.args];
      await runCli(bin, argv, { ...options, clientName: 'Antigravity' });
    },
    unregister: async options => {
      const bin = await findCli('agy', options);
      if (!bin) throw fail('unavailable', 'Antigravity is not available', 409);
      if ((await agyStatus(options)).state === 'absent') return;
      await runCli(bin, ['mcp', 'remove', NAME], { ...options, clientName: 'Antigravity' });
    },
  },
};

function jsonFilePath(client, { home, env = process.env, platform = process.platform }) {
  if (typeof client.file !== 'function') throw fail('mode', `${client.id} has no JSON settings file`, 400);
  const { join, isAbsolute } = platform === 'win32' ? path.win32 : path.posix;
  return client.file({ join, isAbsolute, home, env, platform });
}

// macOS runs a quarantined app from a random read-only copy, and the disk image (mounted as Bragi, with or without the
// version) goes away when ejected.
const temporary = (command, platform) => platform === 'darwin' && (command.includes('/AppTranslocation/') || /^\/Volumes\/Bragi(?: \d[^/]*)?(?:\/|$)/.test(command));

/**
 * How an MCP client starts Bragi's server. The desktop app is its own Node (ELECTRON_RUN_AS_NODE) and ships the bundled
 * server next to this one; from a checkout it is this Node and the source file. The environment carries the settings
 * path only: no key or other variable of this process is written to another program's file.
 */
export function mcpLaunch({ configFile, here, env = process.env, execPath = process.execPath, electron = Boolean(process.versions.electron), platform = process.platform }) {
  const command = env.BRAGI_APP_EXECUTABLE || execPath;
  const found = [path.join(here, 'mcp.mjs'), path.resolve(here, '../mcp/src/server.ts')].find(file => existsSync(file));
  return {
    command,
    args: found ? [found] : [],
    env: { BRAGI_CONFIG: path.resolve(configFile), ...(electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) },
    blocked: !found ? 'noServer' : temporary(command, platform) ? 'temporary' : null,
  };
}

const LAUNCH_ENV_KEYS = ['BRAGI_CONFIG', 'ELECTRON_RUN_AS_NODE'];
function safeLaunchEnv(env) {
  const out = {};
  for (const key of LAUNCH_ENV_KEYS) {
    if (typeof env?.[key] === 'string' && env[key] !== '') out[key] = env[key];
  }
  return out;
}
const serverOf = ({ command, args, env }) => ({
  command,
  args: Array.isArray(args) ? [...args] : [],
  env: safeLaunchEnv(env),
});

/**
 * Config snippets (JSON and TOML) for MCP clients outside 1-click registration (Windsurf, Zed, Gemini CLI, etc.).
 * Carries only the server launch command, args, and allowlisted launch env (BRAGI_CONFIG, and ELECTRON_RUN_AS_NODE in
 * Electron) — never API keys or secrets. Returns null when the launch is blocked so broken temporary paths are never copied.
 */
export function mcpSnippets(launch) {
  if (!launch || launch.blocked) return null;
  const server = serverOf(launch);
  return {
    json: JSON.stringify({ mcpServers: { [NAME]: server } }, null, 2),
    toml: stringifyToml({ mcp_servers: { [NAME]: server } }).trimEnd(),
  };
}

// The file as it is now. `target` is where a write goes: a symlinked settings file (dotfiles) keeps its link.
async function readConfig(file) {
  let target = file, raw = null, mode = null;
  try {
    const link = await fs.lstat(file).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (link) {
      target = await fs.realpath(file);
      raw = await fs.readFile(target, 'utf8');
      mode = (await fs.stat(target)).mode & 0o777;
    }
  } catch (error) { throw fail('read', `Cannot read ${file}: ${error.message}`); }
  if (raw === null) return { target, raw, mode, data: {} };
  let data;
  try { data = JSON.parse(raw.replace(/^\ufeff/, '')); } catch (error) { throw fail('parse', `${file} is not valid JSON: ${error.message}`); }
  if (!isObject(data) || (data.mcpServers !== undefined && !isObject(data.mcpServers))) throw fail('shape', `${file} does not hold the settings object expected`);
  return { target, raw, mode, data };
}

function stateIn(data, wanted) {
  const saved = data.mcpServers?.[NAME];
  if (saved === undefined) return 'absent';
  const same = isObject(saved) && (saved.type ?? wanted.type) === wanted.type
    && saved.command === wanted.command && isDeepStrictEqual(saved.args, wanted.args) && isDeepStrictEqual(saved.env, wanted.env);
  return same ? 'current' : 'outdated';
}

async function jsonFileStatus(client, options) {
  const file = jsonFilePath(client, options);
  const wanted = client.entry(serverOf(options.launch));
  try { return { id: client.id, name: client.name, mode: 'jsonFile', path: file, state: stateIn((await readConfig(file)).data, wanted) }; }
  catch (error) {
    const norm = normalizeError(error, 'read');
    return { id: client.id, name: client.name, mode: 'jsonFile', path: file, state: 'error', code: norm.code };
  }
}

// Reads the file, lets `plan` say what it should become (null: nothing to change), and writes that. The settings can be
// in use (Claude Code rewrites its own while it runs), so a file that changed between the read and the rename is read
// again. `beforeCommit` is a test's way into that moment.
async function change(client, { beforeCommit, ...options }, plan) {
  const file = jsonFilePath(client, options);
  for (let attempt = 1; ; attempt++) {
    const { target, raw, mode, data } = await readConfig(file);
    const next = plan(data);
    if (next === null) break;
    const unchanged = async () => {
      await beforeCommit?.();
      const now = await fs.readFile(target, 'utf8').catch(error => { if (error.code === 'ENOENT') return null; throw error; });
      if (now !== raw) throw fail('changed', `${file} kept changing while Bragi was writing it. Quit the app that uses it and try again.`);
    };
    try {
      await fs.mkdir(path.dirname(target), { recursive: true });
      await atomicWrite(target, JSON.stringify(next, null, 2) + '\n', { beforeRename: unchanged, mode });
      break;
    } catch (error) {
      if (error.code === 'changed' && attempt < ATTEMPTS) continue;
      if (error[SAFE_ERROR]) throw error;
      throw fail('write', `Cannot write ${file}: ${error.message}`, 500);
    }
  }
  return jsonFileStatus(client, options);
}

async function jsonFileRegister(client, options) {
  const wanted = client.entry(serverOf(options.launch));
  return change(client, options, data => (stateIn(data, wanted) === 'current' ? null : { ...data, mcpServers: { ...data.mcpServers, [NAME]: wanted } }));
}

async function jsonFileUnregister(client, options) {
  return change(client, options, data => {
    if (data.mcpServers?.[NAME] === undefined) return null;
    const { [NAME]: _gone, ...rest } = data.mcpServers;
    return { ...data, mcpServers: rest };
  });
}

async function ownCliStatus(client, options) {
  try {
    const seen = await client.status(options);
    return { ...seen, id: client.id, name: client.name, mode: 'ownCli' };
  } catch (error) {
    const norm = normalizeError(error);
    return { id: client.id, name: client.name, mode: 'ownCli', state: 'error', code: norm.code };
  }
}

const MODES = {
  jsonFile: {
    available: () => true,
    status: jsonFileStatus,
    register: jsonFileRegister,
    unregister: jsonFileUnregister,
  },
  ownCli: {
    available: async (client, options) => (typeof client.available === 'function' ? Boolean(await client.available(options)) : true),
    status: ownCliStatus,
    register: async (client, options) => {
      try { await client.register(serverOf(options.launch), options); }
      catch (error) { throw normalizeError(error); }
      return ownCliStatus(client, options);
    },
    unregister: async (client, options) => {
      try { await client.unregister(options); }
      catch (error) { throw normalizeError(error); }
      return ownCliStatus(client, options);
    },
  },
};

export function createMcpRegistrar(registry = CLIENTS) {
  const clientOf = id => {
    if (typeof id !== 'string' || !Object.hasOwn(registry, id)) throw fail('client', 'Unknown client', 400);
    return registry[id];
  };
  const modeOf = client => {
    if (!Object.hasOwn(MODES, client.mode)) throw new Error(`Unsupported MCP registration mode: ${client.mode}`);
    return MODES[client.mode];
  };
  const probeClient = async (client, options) => {
    let mode;
    try { mode = modeOf(client); }
    catch { return { id: client.id, name: client.name, mode: client.mode, state: 'error', code: 'mode' }; }
    const alwaysShow = client.alwaysShow ?? (client.mode === 'jsonFile');
    let available;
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
      return { id: client.id, name: client.name, mode: client.mode, ...(client.mode === 'ownCli' ? { available: true } : {}), state: 'error', code: norm.code };
    }
  };
  return {
    clients: () => Object.values(registry).map(({ id, name, mode }) => ({ id, name, mode })),
    configPath: (id, options) => jsonFilePath(clientOf(id), options),
    /** Where each visible client stands. Reads only: no file or folder is created. One client's probe error never breaks the rest. */
    status: async options => {
      const rows = (await Promise.all(Object.values(registry).map(client => probeClient(client, options)))).filter(Boolean);
      return {
        clients: rows,
        entry: serverOf(options.launch),
        blocked: options.launch.blocked,
        snippets: mcpSnippets(options.launch),
      };
    },
    /** Adds or updates Bragi's MCP server for one client. Pressing again converges: an up-to-date file is not rewritten. */
    register: async (id, options) => {
      const client = clientOf(id);
      const { launch } = options;
      if (launch.blocked) throw fail(launch.blocked, launch.blocked === 'temporary' ? 'Move Bragi to the Applications folder first' : 'The MCP server is missing from this build');
      const mode = modeOf(client);
      let available;
      try { available = await mode.available(client, options); } catch (error) { throw normalizeError(error); }
      if (!available) throw fail('unavailable', `${client.name} is not available`);
      return mode.register(client, options);
    },
    /**
     * Takes Bragi's MCP server out of one client's settings and leaves every other entry as it was. A client that never
     * had Bragi, or has no file yet, is left alone: nothing is created. It works from a build whose server is missing too.
     */
    unregister: async (id, options) => {
      const client = clientOf(id);
      const mode = modeOf(client);
      let available;
      try { available = await mode.available(client, options); } catch (error) { throw normalizeError(error); }
      if (!available) throw fail('unavailable', `${client.name} is not available`);
      return mode.unregister(client, options);
    },
  };
}

const defaultRegistrar = createMcpRegistrar(CLIENTS);
export const mcpClients = () => defaultRegistrar.clients();
export const mcpConfigPath = (id, options) => defaultRegistrar.configPath(id, options);
export const mcpStatus = options => defaultRegistrar.status(options);
export const mcpRegister = (id, options) => defaultRegistrar.register(id, options);
export const mcpUnregister = (id, options) => defaultRegistrar.unregister(id, options);
