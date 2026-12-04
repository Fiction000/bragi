'use strict';

const FIXED_PORT = 43170;
const READY = /Local Editor listening at http:\/\/127\.0\.0\.1:(\d+)\r?\n/;
const NODE_NOTICE = /^\(node:\d+\) |^\(Use `/;

// fork has the shape of utilityProcess.fork (child_process.fork in tests): it returns an object with stdout, stderr, on('exit') and kill().
// The server prints its error to stderr and then sets process.exitCode, but a utility process does not exit by itself.
// So a failure is recognised by what the server writes to stderr (after a short grace period for a late ready line), not only by its exit.
function attempt({ fork, entry, configFile, token, baseEnv, timeoutMs, graceMs }, port) {
  return new Promise((resolve, reject) => {
    const child = fork(entry, ['--desktop', '--port', String(port)], {
      env: { ...baseEnv, BRAGI_CONFIG: configFile, BRAGI_DESKTOP_TOKEN: token },
      stdio: 'pipe',
      serviceName: 'Bragi server',
    });
    let out = '';
    let err = '';
    let settled = false;
    let failTimer = null;
    const timers = [];
    const fail = message => Object.assign(new Error(err.trim() || message), { busy: /EADDRINUSE/.test(err) });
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
    child.on('error', error => settle(reject, fail(error.message)));
    child.on('exit', code => settle(reject, fail(`the server exited with code ${code}`)));
  });
}

// Tries the fixed port first, so the page origin (and its localStorage) survives restarts; only a busy port moves on to the next one (0: the OS picks).
async function startServer({ fork, entry, configFile, token, ports = [FIXED_PORT, 0], baseEnv = process.env, timeoutMs = 15000, graceMs = 1000 }) {
  let last;
  for (const port of ports) {
    try { return await attempt({ fork, entry, configFile, token, baseEnv, timeoutMs, graceMs }, port); }
    catch (error) { last = error; if (!error.busy) break; }
  }
  throw last;
}

module.exports = { startServer, FIXED_PORT };
