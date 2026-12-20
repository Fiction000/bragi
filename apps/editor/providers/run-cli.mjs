import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { enrichedPath, findCli } from '@wle/core';
import { ProviderError } from './errors.mjs';

/** cmd.exe joins arguments with spaces and drops empty ones: quote anything that is not a plain word. */
export const forWindowsShell = args => args.map(a => (/^[\w\-.:/\\=]+$/.test(a) ? a : `"${a.replace(/"/g, '""')}"`));

// cmd.exe answers 9009, and says so, when the command it was asked to start does not exist.
const NOT_FOUND_ON_WINDOWS = /is not recognized as an internal or external command/i;

/**
 * One run of the CLI to its end: `{ code, stdout, stderr }`, or a ProviderError (not installed, timed out, cancelled).
 * On Windows the CLI is usually a .cmd shim, which Node only starts through cmd.exe; ending it then ends the whole tree.
 */
export async function runCli(command, argv, { input = '', env, timeoutMs, signal, provider = 'claude-cli', cwd = os.tmpdir() }) {
  env.PATH = await enrichedPath({ env });
  delete env.Path;
  const resolved = await findCli(command, { env });
  if (!resolved) throw new ProviderError('not_installed', provider);
  command = resolved;
  if (process.platform === 'win32' && provider === 'codex-cli' && /\.(cmd|bat)$/i.test(command)) {
    // Launch the npm entry point directly. Never send prompts or model names through cmd.exe.
    const entry = path.join(path.dirname(command), 'node_modules/@openai/codex/bin/codex.js');
    const node = await findCli('node.exe', { env });
    if (!node || !existsSync(entry)) throw new ProviderError('not_installed', provider);
    command = node;
    argv = [entry, ...argv];
  }
  const shell = process.platform === 'win32' && !/\.exe$/i.test(command);
  if (shell && (provider !== 'claude-cli' || /["%&|<>^!\r\n]/.test(command))) throw new ProviderError('unsupported', provider);
  return new Promise((resolve, reject) => {
    let settled = false, child;
    const done = (fn, value) => { if (settled) return; settled = true; clearTimeout(timer); signal?.removeEventListener('abort', aborted); fn(value); };
    const failed = kind => done(reject, new ProviderError(kind, provider));
    // Through cmd.exe, child.kill() would stop only cmd.exe and leave the CLI running: end the whole tree.
    const stop = () => {
      if (!child?.pid) return;
      if (process.platform === 'win32') {
        spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => child.kill());
      } else {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
      }
    };
    const aborted = () => { stop(); failed('cancelled'); };
    const timer = setTimeout(() => { stop(); failed('timeout'); }, timeoutMs);
    if (signal?.aborted) return aborted();
    signal?.addEventListener('abort', aborted, { once: true });
    const options = { stdio: ['pipe', 'pipe', 'pipe'], cwd, env, detached: process.platform !== 'win32', windowsHide: true };
    child = shell ? spawn(forWindowsShell([command])[0], forWindowsShell(argv), { ...options, shell: true }) : spawn(command, argv, options);
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    const capture = (data, isError) => {
      if (settled) return;
      if (stdout.length + stderr.length + data.length > 8 * 1024 * 1024) { stop(); failed('truncated'); return; }
      if (isError) stderr += data;
      else stdout += data;
    };
    child.stdout.on('data', d => capture(d, false));
    child.stderr.on('data', d => capture(d, true));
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
