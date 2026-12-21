'use strict';

const fs = require('node:fs');
const path = require('node:path');

const FIXED_PORT = 43170;
const EDITOR_ORIGIN_FILE = 'editor-origin.json';
const READY = /Local Editor listening at http:\/\/127\.0\.0\.1:(\d+)\r?\n/;
const NODE_NOTICE = /^\(node:\d+\) |^\(Use `/;
const ERROR_CODE = /^bragi-error:\s*([A-Z0-9_]+)\r?$/m;
const PORT_IN_USE = /^(?:(?:Error:\s*)?listen EADDRINUSE\b|Port \d+ is already in use\b)/m;
// The first list of thousands of files grows V8's young generation, and an idle server never gives it back: a small
// one keeps the server's idle memory near what it holds (about 60 MB less at 5,000 files).
const SERVER_EXEC_ARGV = ['--max-semi-space-size=4'];

function editorOriginPath(configFile) {
  return path.join(path.dirname(path.resolve(configFile)), EDITOR_ORIGIN_FILE);
}

function writeEditorOrigin(configFile, { origin, pid = process.pid }) {
  if (!configFile || !origin) return null;
  const file = editorOriginPath(configFile);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  const payload = JSON.stringify({ origin, pid, startedAt: new Date().toISOString() }, null, 2) + '\n';
  try {
    fs.writeFileSync(temp, payload, { mode: 0o600 });
    fs.renameSync(temp, file);
  } catch (error) {
    try { fs.rmSync(temp, { force: true }); } catch { /* ignore */ }
    throw error;
  }
  return file;
}

function clearEditorOrigin(configFile, { pid } = {}) {
  if (!configFile) return;
  const file = editorOriginPath(configFile);
  if (pid !== undefined) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed && parsed.pid !== pid) return;
    } catch {
      return;
    }
  }
  try {
    fs.rmSync(file, { force: true });
  } catch {
    // ignore cleanup errors on quit
  }
}

// fork has the shape of utilityProcess.fork (child_process.fork in tests): it returns an object with stdout, stderr, on('exit') and kill().
// The server prints its error to stderr and then sets process.exitCode, but a utility process does not exit by itself.
// So a failure is recognised by what the server writes to stderr (after a short grace period for a late ready line), not only by its exit.
function attempt({ fork, entry, configFile, token, appExecutable, baseEnv, timeoutMs, graceMs }, port) {
  return new Promise((resolve, reject) => {
    const child = fork(entry, ['--desktop', '--port', String(port)], {
      env: { ...baseEnv, BRAGI_CONFIG: configFile, BRAGI_DESKTOP_TOKEN: token, ...(appExecutable ? { BRAGI_APP_EXECUTABLE: appExecutable } : {}) },
      execArgv: SERVER_EXEC_ARGV,
      stdio: 'pipe',
      serviceName: 'Bragi server',
    });
    // Decode as UTF-8 per stream, so a character split across two chunks stays whole.
    child.stdout.setEncoding?.('utf8');
    child.stderr.setEncoding?.('utf8');
    let out = '';
    let err = '';
    let settled = false;
    let failTimer = null;
    const timers = [];
    // Node's own notices and structured error-code lines are not the reason a start failed; the timeout or exit message is, unless the server said more.
    const said = () => err.split('\n').filter(line => line.trim() && !NODE_NOTICE.test(line) && !ERROR_CODE.test(line)).join('\n').trim();
    const fail = message => {
      const code = ERROR_CODE.exec(err)?.[1] ?? null;
      return Object.assign(new Error(said() || message), {
        busy: code ? code === 'EADDRINUSE' : PORT_IN_USE.test(err),
      });
    };
    const settle = (finish, value) => { if (settled) return; settled = true; timers.forEach(clearTimeout); finish(value); };
    const giveUp = message => { child.kill(); settle(reject, fail(message)); };
    timers.push(setTimeout(() => giveUp(`the server did not report a port within ${timeoutMs} ms`), timeoutMs));
    child.stdout.on('data', chunk => {
      if (settled) return;
      out += chunk;
      const match = READY.exec(out);
      if (match) settle(resolve, { child, port: Number(match[1]) });
    });
    child.stderr.on('data', chunk => {
      if (settled) return;
      err += chunk;
      if (failTimer || String(chunk).split('\n').every(line => !line.trim() || NODE_NOTICE.test(line))) return;
      failTimer = setTimeout(() => giveUp('the server failed'), graceMs);
      timers.push(failTimer);
    });
    // utilityProcess reports ('FatalError', location, report) rather than an Error.
    child.on('error', (error, location) => settle(reject, fail(error instanceof Error ? error.message : `the server crashed (${String(error)}${location ? ` at ${location}` : ''})`)));
    child.on('exit', code => settle(reject, fail(`the server exited with code ${code}`)));
  });
}

// Tries the fixed port first, so the page origin (and its localStorage) survives restarts; only a busy port moves on to the next one (0: the OS picks).
async function startServer({ fork, entry, configFile, token, appExecutable, ports = [FIXED_PORT, 0], baseEnv = process.env, timeoutMs = 15000, graceMs = 1000 }) {
  let last;
  for (const port of ports) {
    try {
      const started = await attempt({ fork, entry, configFile, token, appExecutable, baseEnv, timeoutMs, graceMs }, port);
      if (configFile && typeof started.child?.once === 'function') {
        const pid = started.child.pid;
        started.child.once('exit', () => {
          clearEditorOrigin(configFile, pid ? { pid } : {});
        });
      }
      return started;
    } catch (error) { last = error; if (!error.busy) break; }
  }
  throw last;
}

module.exports = { startServer, FIXED_PORT, EDITOR_ORIGIN_FILE, editorOriginPath, writeEditorOrigin, clearEditorOrigin };
