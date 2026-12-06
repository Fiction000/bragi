// Runs a program without a shell and always resolves, so callers decide what a non-zero exit means.
import { execFile } from 'node:child_process';

export const run = (command, args, options = {}) => new Promise(resolve => {
  execFile(command, args, { maxBuffer: 32 * 1024 * 1024, ...options }, (error, stdout, stderr) => {
    // error.message repeats the whole command line, which may hold notary arguments: only its code is passed on.
    resolve({ code: error ? error.code ?? error.signal ?? 1 : 0, stdout: String(stdout), stderr: String(stderr) });
  });
});

// The output of a command that must succeed. Not for commands whose arguments hold credentials.
export async function must(runner, command, args) {
  const result = await runner(command, args);
  if (result.code !== 0) throw new Error(`${[command, ...args].join(' ')} failed (${result.code})\n${result.stderr || result.stdout}`.trim());
  return result;
}
