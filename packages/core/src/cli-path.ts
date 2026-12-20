import { execFile } from 'node:child_process';
import { constants, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

interface PathOptions {
  env?: NodeJS.ProcessEnv;
  home?: string;
  platform?: NodeJS.Platform;
  systemDirs?: string[];
}

let loginPath: Promise<string> | undefined;
function probeLoginPath(home: string, env: NodeJS.ProcessEnv): Promise<string> {
  let shell = env.SHELL;
  if (!shell) {
    try { shell = os.userInfo().shell || '/bin/sh'; } catch { shell = '/bin/sh'; }
  }
  if (!/^\/(?:bin|usr\/bin|opt\/homebrew\/bin|usr\/local\/bin)\/(?:sh|bash|zsh|fish|dash)$/.test(shell)) return Promise.resolve('');
  // A login script can print a banner, block, or fail. Accept only the framed PATH.
  return loginPath ??= new Promise<string>(resolve => {
    const child = execFile(shell!, ['-lc', 'printf "\\0%s\\0" "$PATH"'], {
      cwd: home, env: { HOME: home, USER: env.USER, SHELL: shell, PATH: env.PATH },
      timeout: 1200, killSignal: 'SIGKILL', maxBuffer: 65536, encoding: 'utf8',
    }, (error, output) => {
      clearTimeout(timer);
      resolve(error ? '' : output.match(/\0([^\0\r\n]+)\0/)?.[1] ?? '');
    });
    child.stdin?.end();
    // Startup scripts may leave descendants holding the output pipe open.
    const timer = setTimeout(() => resolve(''), 1400);
  }).then(value => {
    if (!value) loginPath = undefined;
    return value;
  });
}

async function versionBins(root: string, suffix: string) {
  const versions = await fs.readdir(root).catch(() => [] as string[]);
  return versions.filter(v => /^v?\d+(?:\.\d+)*$/.test(v))
    .sort((a, b) => b.localeCompare(a, 'en', { numeric: true })).map(v => path.join(root, v, suffix));
}

async function resolvePath({ env = process.env, platform = process.platform, systemDirs,
  home = (platform === 'win32' ? env.USERPROFILE : env.HOME) || os.homedir() }: PathOptions = {}) {
  let ready = true;
  const win = platform === 'win32';
  const { join, delimiter, isAbsolute } = win ? path.win32 : path.posix;
  const inherited = (env.PATH ?? env.Path ?? '').split(delimiter);
  const local = join(home, '.local/bin');
  const dirs = [local, join(home, '.npm-global/bin'), join(home, '.bun/bin'), join(home, '.volta/bin'),
    join(home, '.asdf/shims'), join(home, '.local/share/mise/shims'), join(home, '.nodenv/shims'), join(home, '.claude/local')];
  if (win) {
    const app = env.LOCALAPPDATA || join(home, 'AppData/Local');
    dirs.push(join(env.APPDATA || join(home, 'AppData/Roaming'), 'npm'), join(app, 'Programs/nodejs'), join(app, 'Microsoft/WindowsApps'),
      join(app, 'Volta/bin'), join(home, 'scoop/shims'));
  } else {
    const nvm = env.NVM_DIR || join(home, '.nvm');
    const fnm = env.FNM_DIR || join(home, '.local/share/fnm');
    const nodenv = env.NODENV_ROOT || join(home, '.nodenv');
    const [login, ...versions] = await Promise.all([
      systemDirs === undefined && home === os.homedir() && process.env.BRAGI_DESKTOP_PATH_READY !== '1' ? probeLoginPath(home, env) : null,
      versionBins(join(nvm, 'versions/node'), 'bin'), versionBins(join(fnm, 'node-versions'), 'installation/bin'),
      versionBins(join(home, 'Library/Application Support/fnm/node-versions'), 'installation/bin'),
      versionBins(join(nodenv, 'versions'), 'bin'),
    ] as const);
    // null means no probe was needed. An empty result lets the embedded server retry.
    ready = login !== '';
    if (login) inherited.push(...login.split(delimiter));
    dirs.push(env.NVM_BIN || join(nvm, 'current/bin'), join(fnm, 'aliases/default/bin'), join(nodenv, 'shims'), ...versions.flat());
  }
  const unique = new Map<string, string>();
  for (const dir of [...inherited, ...dirs, ...(systemDirs ?? (win ? [] : ['/opt/homebrew/bin', '/opt/homebrew/sbin', '/usr/local/bin']))]) {
    if (!isAbsolute(dir) || dir.includes(delimiter) || /[\r\n\0]/.test(dir)) continue;
    const key = win ? dir.toLowerCase() : dir;
    if (!unique.has(key)) unique.set(key, dir);
  }
  return { path: [...unique.values()].join(delimiter), ready };
}

export async function enrichedPath(options: PathOptions = {}): Promise<string> {
  return (await resolvePath(options)).path;
}

export async function findCli(binary: string, options: PathOptions = {}): Promise<string | null> {
  const win = (options.platform ?? process.platform) === 'win32';
  const { join, delimiter } = win ? path.win32 : path.posix;
  const explicit = /[\\/]/.test(binary);
  const names = win && !/\.(exe|cmd|bat)$/i.test(binary)
    ? [...(explicit ? [binary] : []), binary + '.exe', binary + '.cmd', binary + '.bat']
    : [binary];
  const dirs = explicit ? [''] : (await enrichedPath(options)).split(delimiter).filter(Boolean);
  for (const dir of dirs) for (const name of names) {
    const file = explicit ? name : join(dir, name);
    try {
      await fs.access(file, win ? constants.F_OK : constants.X_OK);
      if ((await fs.stat(file)).isFile()) return file;
    } catch { /* try the next candidate */ }
  }
  return null;
}

export async function desktopServerEnv(options: PathOptions = {}): Promise<NodeJS.ProcessEnv & { PATH: string }> {
  const env = { ...(options.env ?? process.env) };
  if ((options.platform ?? process.platform) === 'win32') {
    for (const key of Object.keys(env)) if (key.toUpperCase() === 'PATH') delete env[key];
  }
  const { path, ready } = await resolvePath(options);
  if (ready) env.BRAGI_DESKTOP_PATH_READY = '1';
  else delete env.BRAGI_DESKTOP_PATH_READY;
  return { ...env, PATH: path };
}

// npm and pnpm shims contain a literal package entry relative to the shim directory.
// Never evaluate a batch file or expand arbitrary variables to find it.
export async function codexShimTarget(file: string): Promise<string | null> {
  const dir = path.dirname(file);
  const entry = 'node_modules/@openai/codex/bin/codex.js';
  const sibling = path.join(dir, entry);
  if ((await fs.stat(sibling).catch(() => null))?.isFile()) return sibling;
  const stat = await fs.stat(file).catch(() => null);
  if (!stat?.isFile() || stat.size > 65536) return null;
  const text = (await fs.readFile(file, 'utf8').catch(() => '')).replaceAll('\\', '/');
  for (const match of text.matchAll(/"(?:%~dp0|%dp0%)\/?([^"%\r\n]*?node_modules\/@openai\/codex\/bin\/codex\.js)"/gi)) {
    const relative = match[1];
    if (/[:!]/.test(relative) || path.isAbsolute(relative)) continue;
    const target = path.resolve(dir, relative);
    if ((await fs.stat(target).catch(() => null))?.isFile()) return target;
  }
  return null;
}

// Settings, doctor and execution all need a runnable command, not just a matching shim.
export async function resolveAgentCli(binary: string, name: string, options: PathOptions = {}, fallback = true) {
  const win = (options.platform ?? process.platform) === 'win32';
  for (const candidate of new Set(fallback ? [binary, name] : [binary])) {
    const file = await findCli(candidate, options);
    if (!file) continue;
    if (win && name === 'codex' && /\.(cmd|bat)$/i.test(file)) {
      const entry = await codexShimTarget(file);
      const node = entry && await findCli('node.exe', options);
      if (node && entry) return { file, command: node, prefix: [entry] };
      continue;
    }
    return { file, command: file, prefix: [] as string[] };
  }
  return null;
}
