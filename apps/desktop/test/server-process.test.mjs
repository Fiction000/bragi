import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const { startServer, FIXED_PORT } = createRequire(import.meta.url)('../server-process.cjs');

function isolatedEnv(home, extra = {}) {
  const base = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith('BRAGI_') && k !== 'PORT' && k !== 'ELECTRON_RUN_AS_NODE'),
  );
  return {
    ...base,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_STATE_HOME: path.join(home, '.local', 'state'),
    ...extra,
  };
}

const forkWithPipes = (entry, args, options) => fork(entry, args, { env: options.env, silent: true });
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function fakeServer(source) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'bragi-desktop-test-'));
  const entry = path.join(dir, 'fake-server.mjs');
  await writeFile(entry, source);
  return { dir, entry, done: () => rm(dir, { recursive: true, force: true }) };
}

const listening = port => `process.stdout.write('Local Editor listening at http://127.0.0.1:' + ${port} + '\\n'); setInterval(() => {}, 1000);`;

test('passes --desktop --port, BRAGI_CONFIG and BRAGI_DESKTOP_TOKEN, and starts on the fixed port first', async () => {
  const fake = await fakeServer(`import { writeFileSync } from 'node:fs';
const port = process.argv[process.argv.indexOf('--port') + 1];
writeFileSync(process.env.SEEN, JSON.stringify({ argv: process.argv.slice(2), config: process.env.BRAGI_CONFIG, token: process.env.BRAGI_DESKTOP_TOKEN }));
${listening('port')}`);
  const seen = path.join(fake.dir, 'seen.json');
  const { child, port } = await startServer({ fork: forkWithPipes, entry: fake.entry, configFile: '/tmp/user-data/bragi.config.json', token: 'tok', baseEnv: { ...process.env, SEEN: seen } });
  try {
    assert.equal(port, FIXED_PORT);
    assert.equal(FIXED_PORT, 43170);
    assert.deepEqual(JSON.parse(await readFile(seen, 'utf8')), { argv: ['--desktop', '--port', '43170'], config: '/tmp/user-data/bragi.config.json', token: 'tok' });
  } finally { child.kill(); await fake.done(); }
});

// A burst (the first list of thousands of files) grows V8's young generation, and an idle server never gives it back:
// a small one keeps the server's idle memory near what it holds.
test('starts the server with a small young generation', async () => {
  const fake = await fakeServer(`import { writeFileSync } from 'node:fs';
writeFileSync(process.env.SEEN, JSON.stringify({ execArgv: process.execArgv }));
${listening('process.argv[process.argv.indexOf(\'--port\') + 1]')}`);
  const seen = path.join(fake.dir, 'seen.json');
  const forkWithArgv = (entry, args, options) => fork(entry, args, { env: options.env, execArgv: options.execArgv, silent: true });
  const { child } = await startServer({ fork: forkWithArgv, entry: fake.entry, configFile: 'c', token: 't', baseEnv: { ...process.env, SEEN: seen } });
  try {
    const { execArgv } = JSON.parse(await readFile(seen, 'utf8'));
    assert.ok(execArgv.includes('--max-semi-space-size=4'), JSON.stringify(execArgv));
  } finally { child.kill(); await fake.done(); }
});

test('falls back to port 0 when the fixed port is busy, even if the server stays alive after reporting it, and reads the port it reports', async () => {
  const fake = await fakeServer(`const port = process.argv[process.argv.indexOf('--port') + 1];
if (port === '43170') { process.stderr.write('listen EADDRINUSE: address already in use 127.0.0.1:43170\\n'); setInterval(() => {}, 1000); }
else { ${listening(61234)} }`);
  const { child, port } = await startServer({ fork: forkWithPipes, entry: fake.entry, configFile: 'c', token: 't', graceMs: 200 });
  try { assert.equal(port, 61234); } finally { child.kill(); await fake.done(); }
});

test('a server that fails for another reason is reported with its message and is not retried, even if it stays alive', async () => {
  const fake = await fakeServer(`import { appendFileSync } from 'node:fs';
appendFileSync(process.env.TRIES, 'x');
process.stderr.write('BRAGI_CONFIG /x/bragi.config.json cannot be read\\n'); setInterval(() => {}, 1000);`);
  const tries = path.join(fake.dir, 'tries');
  try {
    await assert.rejects(startServer({ fork: forkWithPipes, entry: fake.entry, configFile: 'c', token: 't', graceMs: 200, baseEnv: { ...process.env, TRIES: tries } }), /cannot be read/);
    assert.equal(await readFile(tries, 'utf8'), 'x');
  } finally { await fake.done(); }
});

test('a Node warning on stderr does not fail a server that then reports its port', async () => {
  const fake = await fakeServer(`process.stderr.write('(node:1234) ExperimentalWarning: something\\n(Use \`node --trace-warnings ...\` to show where the warning was created)\\n');
setTimeout(() => { ${listening(61235)} }, 400);`);
  const { child, port } = await startServer({ fork: forkWithPipes, entry: fake.entry, configFile: 'c', token: 't', graceMs: 100 });
  try { assert.equal(port, 61235); } finally { child.kill(); await fake.done(); }
});

test('a server that exits on its own without a port is reported too', async () => {
  const fake = await fakeServer(`process.exit(3);`);
  try { await assert.rejects(startServer({ fork: forkWithPipes, entry: fake.entry, configFile: 'c', token: 't' }), /exited with code 3/); } finally { await fake.done(); }
});

test('a server that never reports a port is killed after the timeout', async () => {
  const fake = await fakeServer(`import { writeFileSync } from 'node:fs'; writeFileSync(process.env.PIDFILE, String(process.pid)); setInterval(() => {}, 1000);`);
  const pidfile = path.join(fake.dir, 'pid');
  try {
    await assert.rejects(startServer({ fork: forkWithPipes, entry: fake.entry, configFile: 'c', token: 't', timeoutMs: 1500, baseEnv: { ...process.env, PIDFILE: pidfile } }), /did not report a port/);
    const pid = Number(await readFile(pidfile, 'utf8'));
    for (let i = 0; i < 40 && alive(pid); i++) await new Promise(r => setTimeout(r, 50));
    assert.equal(alive(pid), false);
  } finally { await fake.done(); }
});

test('the real server starts from a config file and only answers a request that carries the token cookie', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'bragi-desktop-real-'));
  const configFile = path.join(dir, 'bragi.config.json');
  await mkdir(path.join(dir, 'vault', 'drafts'), { recursive: true });
  await writeFile(configFile, JSON.stringify({ vault: path.join(dir, 'vault'), drafts: 'drafts' }));
  const entry = path.resolve(import.meta.dirname, '../../editor/server.mjs');
  const { child, port } = await startServer({ fork: forkWithPipes, entry, configFile, token: 'real-token', ports: [0] });
  try {
    const origin = `http://127.0.0.1:${port}`;
    assert.equal((await fetch(origin + '/api/mode')).status, 403);
    const ok = await fetch(origin + '/api/mode', { headers: { cookie: 'bragi_desktop=real-token' } });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).dashboard, true);
  } finally { child.kill(); await rm(dir, { recursive: true, force: true }); }
});

test('the real server starts without a config file (first launch): it creates an empty one for the setup screen', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'bragi-desktop-real-'));
  const configFile = path.join(dir, 'new', 'bragi.config.json');
  const entry = path.resolve(import.meta.dirname, '../../editor/server.mjs');
  const { child, port } = await startServer({ fork: forkWithPipes, entry, configFile, token: 'real-token', ports: [0] });
  try {
    assert.equal((await fetch(`http://127.0.0.1:${port}/`)).status, 403);
    assert.deepEqual(JSON.parse(await readFile(configFile, 'utf8')), {});
    // The activation log starts next to the settings file, and where it is answers only to the app's cookie.
    const log = path.join(dir, 'new', 'activation.jsonl');
    assert.deepEqual((await readFile(log, 'utf8')).trim().split('\n').map(line => { const { event, first_run } = JSON.parse(line); return { event, first_run }; }), [{ event: 'app_start', first_run: true }]);
    const info = `http://127.0.0.1:${port}/api/activity/info`;
    assert.equal((await fetch(info)).status, 403);
    assert.deepEqual(await (await fetch(info, { headers: { cookie: 'bragi_desktop=real-token' } })).json(), { enabled: true, path: log, eventCount: 1 });
  } finally { child.kill(); await rm(dir, { recursive: true, force: true }); }
});

test('a port line that arrives in two chunks is read whole', async () => {
  const fake = await fakeServer(`process.stdout.write('Local Editor listening at http://127.0.0.1:43');
setTimeout(() => { process.stdout.write('170\\n'); setInterval(() => {}, 1000); }, 150);`);
  const { child, port } = await startServer({ fork: forkWithPipes, entry: fake.entry, configFile: 'c', token: 't', ports: [0] });
  try { assert.equal(port, 43170); } finally { child.kill(); await fake.done(); }
});

test('output on stderr after the server is up does not kill it', async () => {
  const fake = await fakeServer(`${listening(61236)}
setTimeout(() => process.stderr.write('something went wrong later\\n'), 100);`);
  const { child } = await startServer({ fork: forkWithPipes, entry: fake.entry, configFile: 'c', token: 't', ports: [0], graceMs: 100 });
  try {
    await new Promise(r => setTimeout(r, 600));
    assert.equal(alive(child.pid), true);
    assert.equal(child.exitCode, null);
  } finally { child.kill(); await fake.done(); }
});

test('a server that only printed Node notices before timing out is reported by the timeout, not the notice', async () => {
  const fake = await fakeServer(`process.stderr.write('(node:1234) ExperimentalWarning: something\\n'); setInterval(() => {}, 1000);`);
  try {
    await assert.rejects(startServer({ fork: forkWithPipes, entry: fake.entry, configFile: 'c', token: 't', timeoutMs: 400, graceMs: 100 }), /did not report a port/);
  } finally { await fake.done(); }
});

test('a crash reported the utilityProcess way (a type string, not an Error) still has a message', async () => {
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill() {} });
  const started = startServer({ fork: () => child, entry: 'x', configFile: 'c', token: 't' });
  child.emit('error', 'FatalError', 'main.mjs:1');
  await assert.rejects(started, /crashed \(FatalError at main\.mjs:1\)/);
});

test('an error message split inside a multi-byte character is reported whole', async () => {
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill() {} });
  const started = startServer({ fork: () => child, entry: 'x', configFile: 'c', token: 't', graceMs: 50 });
  const bytes = Buffer.from('設定を読めません\n');
  child.stderr.write(bytes.subarray(0, 4)); child.stderr.write(bytes.subarray(4));
  await assert.rejects(started, /^Error: 設定を読めません$/);
});

test('the server is told which executable is the app, for the MCP entry it writes', async () => {
  const fake = await fakeServer(`process.stderr.write('');
import { writeFileSync } from 'node:fs'; writeFileSync(process.env.SEEN, process.env.BRAGI_APP_EXECUTABLE ?? ''); ${listening(61237)}`);
  const seen = path.join(fake.dir, 'seen');
  const { child } = await startServer({ fork: forkWithPipes, entry: fake.entry, configFile: 'c', token: 't', ports: [0], appExecutable: '/Applications/Bragi.app/Contents/MacOS/Bragi', baseEnv: { ...process.env, SEEN: seen } });
  try { assert.equal(await readFile(seen, 'utf8'), '/Applications/Bragi.app/Contents/MacOS/Bragi'); } finally { child.kill(); await fake.done(); }
});

test('the app is signed ad hoc as a whole, so a downloaded copy is not reported as damaged', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.build.mac.identity, '-');
  // Ad hoc plus hardened runtime needs disable-library-validation or the app may not launch; it stays off until notarization.
  assert.equal(pkg.build.mac.hardenedRuntime, false);
  assert.doesNotMatch(pkg.scripts.dist, /identity/);
});

test('desktop server persists editor-origin.json alongside bragi.config.json while running and clears it on exit', async () => {
  const { editorOriginPath, writeEditorOrigin, clearEditorOrigin } = createRequire(import.meta.url)('../server-process.cjs');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'bragi-desktop-origin-'));
  const configFile = path.join(dir, 'bragi.config.json');
  await mkdir(path.join(dir, 'vault', 'drafts'), { recursive: true });
  await writeFile(configFile, JSON.stringify({ vault: path.join(dir, 'vault'), drafts: 'drafts' }));
  const originFile = editorOriginPath(configFile);
  const entry = path.resolve(import.meta.dirname, '../../editor/server.mjs');
  const { child, port } = await startServer({ fork: forkWithPipes, entry, configFile, token: 'tok', ports: [0] });
  try {
    const recorded = JSON.parse(await readFile(originFile, 'utf8'));
    assert.equal(recorded.origin, `http://127.0.0.1:${port}`);
    assert.equal(recorded.pid, child.pid);
  } finally {
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGTERM');
    await exited;
    // Also verify clearEditorOrigin only clears matching pid.
    await assert.rejects(() => readFile(originFile, 'utf8'), { code: 'ENOENT' });
    writeEditorOrigin(configFile, { origin: 'http://127.0.0.1:43170', pid: 424242 });
    clearEditorOrigin(configFile, { pid: 111111 });
    assert.equal(JSON.parse(await readFile(originFile, 'utf8')).pid, 424242);
    clearEditorOrigin(configFile, { pid: 424242 });
    await assert.rejects(() => readFile(originFile, 'utf8'), { code: 'ENOENT' });
    await rm(dir, { recursive: true, force: true });
  }
});

test('desktop main.cjs never clears editor-origin.json without an explicit pid', async () => {
  const mainSrc = await readFile(new URL('../main.cjs', import.meta.url), 'utf8');
  const calls = [...mainSrc.matchAll(/clearEditorOrigin\(([^;]+)\)/g)].map((m) => m[1]);
  assert.ok(calls.length >= 2, `expected at least 2 clearEditorOrigin calls, found ${calls.length}`);
  for (const args of calls) {
    assert.match(args, /,\s*\{\s*pid:\s*[^}\s]+\s*\}/, `clearEditorOrigin(${args}) must pass explicit { pid }`);
  }
  assert.match(mainSrc, /if\s*\(\s*!serverPid\s*\)\s*return/, 'clearDesktopOrigin must skip clearing when serverPid is null');
});

test('the real server falls back to port 0 when the preferred port is already occupied', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'bragi-desktop-port-fallback-'));
  const configFile = path.join(dir, 'bragi.config.json');
  await mkdir(path.join(dir, 'vault', 'drafts'), { recursive: true });
  await writeFile(configFile, JSON.stringify({ vault: path.join(dir, 'vault'), drafts: 'drafts' }));
  const blocker = net.createServer();
  await new Promise(resolve => blocker.listen(0, '127.0.0.1', resolve));
  const occupiedPort = blocker.address().port;
  const entry = path.resolve(import.meta.dirname, '../../editor/server.mjs');
  const triedPorts = [];
  const trackingFork = (e, args, options) => {
    const idx = args.indexOf('--port');
    if (idx >= 0) triedPorts.push(Number(args[idx + 1]));
    return forkWithPipes(e, args, options);
  };
  let started = null;
  try {
    started = await startServer({
      fork: trackingFork,
      entry,
      configFile,
      token: 't',
      ports: [occupiedPort, 0],
      baseEnv: isolatedEnv(dir),
    });
    assert.deepEqual(triedPorts, [occupiedPort, 0]);
    assert.notEqual(started.port, occupiedPort);
    assert.ok(started.port > 0);
    const ok = await fetch(`http://127.0.0.1:${started.port}/api/mode`, { headers: { cookie: 'bragi_desktop=t' } });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).dashboard, true);
  } finally {
    if (started?.child) {
      const exited = new Promise(resolve => {
        if (started.child.exitCode !== null || started.child.signalCode !== null) return resolve();
        started.child.once('exit', resolve);
        started.child.kill('SIGTERM');
      });
      await exited;
    }
    await new Promise(resolve => blocker.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});

test('structured bragi-error: EADDRINUSE triggers fallback regardless of wording and is stripped from surfaced errors', async () => {
  const fake = await fakeServer(`const port = process.argv[process.argv.indexOf('--port') + 1];
if (port === '43170') { process.stderr.write('bragi-error: EADDRINUSE\\nCannot bind socket 43170\\n'); process.exit(1); }
else { ${listening(61238)} }`);
  const allBusy = await fakeServer(`process.stderr.write('bragi-error: EADDRINUSE\\nCannot bind socket 43170\\n'); process.exit(1);`);
  let started = null;
  try {
    started = await startServer({ fork: forkWithPipes, entry: fake.entry, configFile: 'c', token: 't', graceMs: 200 });
    assert.equal(started.port, 61238);
    await assert.rejects(
      startServer({ fork: forkWithPipes, entry: allBusy.entry, configFile: 'c', token: 't', ports: [43170], graceMs: 200 }),
      error => {
        assert.equal(error.busy, true);
        assert.equal(error.message, 'Cannot bind socket 43170');
        return true;
      },
    );
  } finally {
    started?.child.kill();
    await fake.done();
    await allBusy.done();
  }
});

test('non-EADDRINUSE errors mentioning EADDRINUSE in a path or exiting from the real server do not trigger port fallback', async () => {
  const fake = await fakeServer(`import { appendFileSync } from 'node:fs';
appendFileSync(process.env.TRIES, 'x');
process.stderr.write('BRAGI_CONFIG /tmp/EADDRINUSE/bragi.config.json cannot be read\\n'); process.exit(1);`);
  const tries = path.join(fake.dir, 'tries');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'bragi-desktop-non-busy-'));
  const entry = path.resolve(import.meta.dirname, '../../editor/server.mjs');
  const realTriedPorts = [];
  const trackingFork = (e, args, options) => {
    const idx = args.indexOf('--port');
    if (idx >= 0) realTriedPorts.push(Number(args[idx + 1]));
    return forkWithPipes(e, args, options);
  };
  try {
    await assert.rejects(
      startServer({ fork: forkWithPipes, entry: fake.entry, configFile: 'c', token: 't', graceMs: 200, baseEnv: isolatedEnv(fake.dir, { TRIES: tries }) }),
      error => {
        assert.equal(error.busy, false);
        assert.match(error.message, /cannot be read/);
        return true;
      },
    );
    assert.equal(await readFile(tries, 'utf8'), 'x');

    // Also verify a real server.mjs startup error (--desktop without BRAGI_CONFIG) does not trigger port fallback.
    await assert.rejects(
      startServer({ fork: trackingFork, entry, configFile: '', token: 't', ports: [43170, 0], baseEnv: isolatedEnv(dir) }),
      error => {
        assert.equal(error.busy, false);
        assert.match(error.message, /needs BRAGI_CONFIG/);
        return true;
      },
    );
    assert.deepEqual(realTriedPorts, [43170]);
  } finally {
    await fake.done();
    await rm(dir, { recursive: true, force: true });
  }
});
