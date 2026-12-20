import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { codexShimTarget } from '@wle/core';
import * as cli from '../providers/run-cli.mjs';
import { refuseOnWindowsShell } from '../providers/adapters/claude-cli.mjs';

async function temp(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'bragi-child-'));
  t.after(() => rm(home, { force: true, recursive: true }));
  return home;
}

test('Windows Codex shims resolve npm and pnpm targets without executing batch text', async t => {
  const home = await temp(t);
  const bin = path.join(home, 'R&D');
  await mkdir(bin);
  for (const [shim, prefix, root] of [['codex.bat', '%~dp0', '../global/5'], ['codex.cmd', '%dp0%', '.']]) {
    const file = path.join(bin, shim);
    const dir = path.join(bin, root, 'node_modules/@openai/codex/bin');
    await mkdir(dir, { recursive: true });
    const target = path.join(dir, 'codex.js');
    await writeFile(target, '');
    await writeFile(file, '@node "' + prefix + '\\' + root.replaceAll('/', '\\') + '\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n');
    assert.equal(await codexShimTarget(file), target);
    await rm(target);
    await writeFile(file, '@echo off\r\nmalicious.exe "%USERPROFILE%\\codex.js"');
    assert.equal(await codexShimTarget(file), null);
  }
});

test('Windows permits quoted R&D paths without relaxing argument or expansion checks', () => {
  const file = 'C:\\R&D\\claude.cmd';
  assert.doesNotThrow(() => refuseOnWindowsShell(file, [], 'win32'));
  assert.deepEqual(cli.forWindowsShell([file]), ['"' + file + '"']);
  assert.throws(() => refuseOnWindowsShell(file, ['a&b'], 'win32'));
  assert.throws(() => refuseOnWindowsShell('C:\\%temp%\\claude.cmd', [], 'win32'));
});

const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'exit']) {
  test('detached agent and its temp directory end with parent ' + signal, { skip: process.platform === 'win32' }, async t => {
    const home = await temp(t);
    const command = path.join(home, 'codex');
    const ready = path.join(home, 'ready');
    await writeFile(command, '#!/bin/sh\necho "$$" > "$HOME/pid"\npwd >> "$HOME/pid"\nmv "$HOME/pid" "$HOME/ready"\nexec sleep 60\n', { mode: 0o755 });
    const url = new URL('../providers/adapters/codex-cli.mjs', import.meta.url);
    const parent = spawn(process.execPath, ['--input-type=module', '-e', [
      'import {codexCliAgent} from ' + JSON.stringify(url.href) + ';',
      'process.stdin.once("data", () => process.exit(0));',
      'await codexCliAgent({command:' + JSON.stringify(command) + '})("x");',
    ].join('\n')], { env: { HOME: home, TMPDIR: home, PATH: '/usr/bin:/bin' }, stdio: ['pipe', 'ignore', 'ignore'] });
    let pid;
    t.after(() => { parent.kill('SIGKILL'); if (pid && alive(pid)) process.kill(pid, 'SIGKILL'); });
    const ended = once(parent, 'exit');
    for (let i = 0; i < 500 && !existsSync(ready) && parent.exitCode === null; i++) await delay(20);
    const lines = (await readFile(ready, 'utf8')).trim().split('\n');
    pid = Number(lines[0]);
    assert.ok(alive(pid));
    if (signal === 'exit') parent.stdin.end('exit');
    else parent.kill(signal);
    await ended;
    for (let i = 0; i < 50 && alive(pid); i++) await delay(20);
    assert.equal(alive(pid), false);
    assert.equal(existsSync(lines[1]), false);
  });
}

test('normal CLI completion removes all temporary parent listeners', { skip: process.platform === 'win32' }, async () => {
  const listeners = () => ['SIGINT', 'SIGTERM', 'SIGHUP', 'exit'].map(name => process.listenerCount(name));
  const before = listeners();
  await cli.runCli(process.execPath, ['--version'], { timeoutMs: 10000, env: { PATH: '/bin' } });
  assert.deepEqual(listeners(), before);
});
