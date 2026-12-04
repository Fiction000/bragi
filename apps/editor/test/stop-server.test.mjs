// The e2e suite removes its temp folder after stopping the server; that is only safe once the server has really exited.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { stopServer } from './fixtures/stop-server.mjs';

const slowToStop = dir => `
  const { writeFileSync } = require('node:fs');
  process.on('SIGTERM', () => setTimeout(() => { writeFileSync(${JSON.stringify(path.join(dir, 'late'))}, 'x'); process.exit(0); }, 300));
  console.log('ready'); setInterval(() => {}, 1000);`;

const start = async dir => {
  const child = spawn(process.execPath, ['-e', slowToStop(dir)], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise(resolve => child.stdout.once('data', resolve));
  return child;
};

test('stopping a server resolves only after it has exited, and again at once when it already has', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'bragi-stop-'));
  try {
    const child = await start(dir);
    await stopServer(child);
    assert.ok(child.exitCode !== null || child.signalCode !== null, 'the child has exited');
    await stopServer(child);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

// Windows ends a process on kill() without running a SIGTERM handler, so a late write only exists on POSIX.
test('a server that is slow to leave has made its last write by the time stopping resolves', { skip: process.platform === 'win32' }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'bragi-stop-'));
  try {
    const child = await start(dir);
    await stopServer(child);
    assert.deepEqual(await readdir(dir), ['late'], 'its last write came before the folder would be removed');
  } finally { await rm(dir, { recursive: true, force: true }); }
});
