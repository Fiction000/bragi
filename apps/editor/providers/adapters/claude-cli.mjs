// The Claude Code CLI (`claude -p`): one isolated call per turn (no settings, MCP, skills or tools), the prompt on stdin.
// Failures are ProviderErrors of a fixed message: the CLI's stdout and stderr are read only to tell their kind (not logged
// in, rate limited, …). Its environment is the allow-list in child-env.mjs, never Bragi's keys (I2), and no shell (I3).
import { spawn } from 'node:child_process';
import { cliEnv } from '../child-env.mjs';
import { ProviderError, kindFromText } from '../errors.mjs';
import { descriptorFor } from '../descriptors.mjs';

const CLAUDE = 'claude-cli';
const SYSTEM = 'Return only the JSON the user asks for.';
const PROBE_TIMEOUT = 15_000;

export const claudeArgs = model => ['-p', ...(model ? ['--model', model] : []), '--output-format', 'json', '--max-turns', '1', '--tools', '', '--setting-sources', '', '--strict-mcp-config', '--disable-slash-commands', '--system-prompt', SYSTEM];

/** cmd.exe joins arguments with spaces and drops empty ones: quote anything that is not a plain word. */
export const forWindowsShell = args => args.map(a => (/^[\w\-.:/\\=]+$/.test(a) ? a : `"${a.replace(/"/g, '""')}"`));

// With pictures the prompt goes in as one stream-json user message, which carries image blocks; the tools stay off.
const streamArgs = argv => [...argv.flatMap((arg, i) => (argv[i - 1] === '--output-format' ? ['stream-json'] : [arg])), '--verbose', '--input-format', 'stream-json'];
function lastResult(stdout) {
  const result = stdout.trim().split('\n').map(line => { try { return JSON.parse(line); } catch { return null; } }).filter(event => event?.type === 'result').at(-1);
  if (!result) throw new Error('no result event');
  return result;
}

// cmd.exe answers 9009, and says so, when the command it was asked to start does not exist.
const NOT_FOUND_ON_WINDOWS = /is not recognized as an internal or external command/i;

/**
 * One run of the CLI to its end: `{ code, stdout, stderr }`, or a ProviderError (not installed, timed out, cancelled).
 * On Windows the CLI is usually a .cmd shim, which Node only starts through cmd.exe; ending it then ends the whole tree.
 */
function runCli(command, argv, { input = '', env, timeoutMs, signal }) {
  const shell = process.platform === 'win32' && !/\.exe$/i.test(command);
  return new Promise((resolve, reject) => {
    let settled = false, child;
    const done = (fn, value) => { if (settled) return; settled = true; clearTimeout(timer); signal?.removeEventListener('abort', aborted); fn(value); };
    const failed = kind => done(reject, new ProviderError(kind, CLAUDE));
    // Through cmd.exe, child.kill() would stop only cmd.exe and leave the CLI running: end the whole tree.
    const stop = () => { if (!child) return; if (shell && child.pid) spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' }).on('error', () => child.kill()); else child.kill(); };
    const aborted = () => { stop(); failed('cancelled'); };
    const timer = setTimeout(() => { stop(); failed('timeout'); }, timeoutMs);
    if (signal?.aborted) return aborted();
    signal?.addEventListener('abort', aborted, { once: true });
    const options = { stdio: ['pipe', 'pipe', 'pipe'], cwd: process.env.TMPDIR || undefined, env };
    child = shell ? spawn(forWindowsShell([command])[0], forWindowsShell(argv), { ...options, shell: true }) : spawn(command, argv, options);
    let stdout = '', stderr = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    // A CLI that exits before reading the prompt breaks the pipe; the exit code says why.
    child.stdin.on('error', () => {});
    child.on('error', e => failed(e.code === 'ENOENT' ? 'not_installed' : 'unknown'));
    child.on('close', code => {
      if (shell && code !== 0 && (code === 9009 || NOT_FOUND_ON_WINDOWS.test(stderr))) return failed('not_installed');
      done(resolve, { code, stdout, stderr });
    });
    child.stdin.end(input);
  });
}

export function refuseOnWindowsShell(command, argv, platform = process.platform) {
  // cmd.exe would still read these inside quotes (and treats CR/LF as command separators); refuse rather than escape.
  const shell = platform === 'win32' && !/\.exe$/i.test(command);
  if (shell && [command, ...argv].some(a => /["%&|<>^!\r\n]/.test(a))) throw new Error('BRAGI_CLAUDE_BIN and BRAGI_DISTILL_MODEL may not contain " % & | < > ^ ! or newlines on Windows');
}

/** The CLI's answer, sorted: what it was cut off or refused for counts before the generic error flag. */
function readAnswer(data) {
  if (data?.stop_reason === 'refusal') throw new ProviderError('refused', CLAUDE);
  if (data?.stop_reason === 'max_tokens') throw new ProviderError('truncated', CLAUDE);
  if (data?.is_error) throw new ProviderError(kindFromText(String(data.result ?? '')), CLAUDE);
  if (typeof data?.subtype === 'string' && data.subtype.startsWith('error')) throw new ProviderError(data.subtype === 'error_max_turns' ? 'truncated' : 'unknown', CLAUDE);
  return String(data?.result ?? '');
}

/**
 * `complete(prompt, { images, signal }) -> Promise<string>`. `env` is read at each call, not once: the environment it comes
 * from may change while the editor runs.
 */
export function claudeCliAgent({ command = 'claude', model = '', args, timeoutMs = 300_000, env = process.env } = {}) {
  const plainArgv = args ?? claudeArgs(model);
  refuseOnWindowsShell(command, plainArgv);
  const complete = async (prompt, { images = [], signal } = {}) => {
    const argv = images.length ? streamArgs(plainArgv) : plainArgv;
    const input = images.length
      ? `${JSON.stringify({ type: 'user', message: { role: 'user', content: [...images.map(image => ({ type: 'image', source: { type: 'base64', media_type: image.mediaType, data: image.data } })), { type: 'text', text: prompt }] } })}\n`
      : prompt;
    const { code, stdout, stderr } = await runCli(command, argv, { input, env: cliEnv(env, ['CLAUDE_CONFIG_DIR']), timeoutMs, signal });
    // Read for its kind only: a logged-out CLI says so on stdout and exits 1.
    if (code !== 0) throw new ProviderError(kindFromText(`${stdout}\n${stderr}`), CLAUDE);
    let data;
    try { data = images.length ? lastResult(stdout) : JSON.parse(stdout); } catch { throw new ProviderError('parse', CLAUDE); }
    return readAnswer(data);
  };
  complete.provider = CLAUDE;
  return complete;
}

/** `--version`, then `auth status`: installed and signed in, without a prompt or a token spent. */
export async function probeClaudeCli({ command = 'claude', env = process.env, timeoutMs = PROBE_TIMEOUT } = {}) {
  refuseOnWindowsShell(command, []);
  const childEnv = cliEnv(env, ['CLAUDE_CONFIG_DIR']);
  const version = await runCli(command, ['--version'], { env: childEnv, timeoutMs });
  if (version.code !== 0) throw new ProviderError('unknown', CLAUDE);
  const auth = await runCli(command, ['auth', 'status', '--json'], { env: childEnv, timeoutMs });
  let status = null;
  try { status = JSON.parse(auth.stdout); } catch { /* the exit code decides */ }
  if (auth.code !== 0 || status?.loggedIn === false) throw new ProviderError('not_logged_in', CLAUDE);
  // Only the version number goes on: whatever else the CLI printed stays here.
  const number = version.stdout.match(/\d+\.\d+\.\d+/)?.[0];
  return { ok: true, provider: CLAUDE, ...(number ? { version: number } : {}) };
}

/** @returns {import('../types.d.ts').AgentProvider} */
export function claudeCliProvider({ command = 'claude', model = '', env = process.env } = {}) {
  const complete = claudeCliAgent({ command, model, env });
  return {
    descriptor: descriptorFor(CLAUDE),
    complete: async ({ prompt, images, signal }) => ({ text: await complete(prompt, { images, signal }) }),
    probe: () => probeClaudeCli({ command, env }),
  };
}
