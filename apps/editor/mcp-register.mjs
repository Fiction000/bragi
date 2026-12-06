// "Connect your agent" (desktop app only): writes Bragi's own MCP server into the settings of Claude Code and Claude Desktop.
// Which files are written is decided here, from the client's name and this machine; a request never names a path.
// The only thing Bragi owns in those files is mcpServers.bragi. Everything else is carried over, and a file that cannot be
// read as a JSON object is left exactly as it is.
import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { atomicWrite } from './atomic.mjs';

const NAME = 'bragi';
const ATTEMPTS = 3;
const fail = (code, message, status = 409) => Object.assign(new Error(message), { code, status });
const isObject = value => typeof value === 'object' && value !== null && !Array.isArray(value);

// One row per client: where its user settings are, and the shape of an entry there.
const CLIENTS = {
  // `claude mcp add -s user` writes here; CLAUDE_CONFIG_DIR moves the file.
  'claude-code': {
    file: ({ join, home, env }) => join(env.CLAUDE_CONFIG_DIR || home, '.claude.json'),
    entry: server => ({ type: 'stdio', ...server }),
  },
  'claude-desktop': {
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
};

function clientOf(id) {
  if (typeof id !== 'string' || !Object.hasOwn(CLIENTS, id)) throw fail('client', 'Unknown client', 400);
  return CLIENTS[id];
}

export function mcpConfigPath(id, { home, env = process.env, platform = process.platform }) {
  const { join, isAbsolute } = platform === 'win32' ? path.win32 : path.posix;
  return clientOf(id).file({ join, isAbsolute, home, env, platform });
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

const serverOf = ({ command, args, env }) => ({ command, args, env });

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

async function clientStatus(id, options) {
  const file = mcpConfigPath(id, options);
  const wanted = clientOf(id).entry(serverOf(options.launch));
  try { return { id, path: file, state: stateIn((await readConfig(file)).data, wanted) }; }
  catch (error) { if (!error.code) throw error; return { id, path: file, state: 'error', code: error.code }; }
}

/** Where each client stands. Reads only: no file or folder is created. */
export async function mcpStatus(options) {
  return { clients: await Promise.all(Object.keys(CLIENTS).map(id => clientStatus(id, options))), entry: serverOf(options.launch), blocked: options.launch.blocked };
}

// Reads the file, lets `plan` say what it should become (null: nothing to change), and writes that. The settings can be
// in use (Claude Code rewrites its own while it runs), so a file that changed between the read and the rename is read
// again. `beforeCommit` is a test's way into that moment.
async function change(id, { beforeCommit, ...options }, plan) {
  const file = mcpConfigPath(id, options);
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
      if (error.status) throw error;
      throw fail('write', `Cannot write ${file}: ${error.message}`, 500);
    }
  }
  return clientStatus(id, options);
}

/** Adds or updates mcpServers.bragi for one client. Pressing again converges: an up-to-date file is not rewritten. */
export async function mcpRegister(id, options) {
  const client = clientOf(id);
  const { launch } = options;
  if (launch.blocked) throw fail(launch.blocked, launch.blocked === 'temporary' ? 'Move Bragi to the Applications folder first' : 'The MCP server is missing from this build');
  const wanted = client.entry(serverOf(launch));
  return change(id, options, data => (stateIn(data, wanted) === 'current' ? null : { ...data, mcpServers: { ...data.mcpServers, [NAME]: wanted } }));
}

/**
 * Takes mcpServers.bragi out of one client's settings and leaves every other entry as it was. A client that never had
 * Bragi, or has no file yet, is left alone: nothing is created. It works from a build whose server is missing too.
 */
export async function mcpUnregister(id, options) {
  clientOf(id);
  return change(id, options, data => {
    if (data.mcpServers?.[NAME] === undefined) return null;
    const { [NAME]: _gone, ...rest } = data.mcpServers;
    return { ...data, mcpServers: rest };
  });
}
