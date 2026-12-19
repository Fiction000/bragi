// CLI subprocess regressions for `bragi-editor` (server.mjs direct invocation, non-desktop):
// (a) {"layout":"plain","vault":"..."} with .md files -> /api/dashboard 200 AND /r/<key>/ 200
// (b) Empty {"layout":"plain","vault":"..."} -> /api/dashboard 200 (drafts: [])
// (c) Bare empty BRAGI_VAULT without drafts/ -> /api/dashboard 200 (never 500) and never creates drafts/ on GET.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { access, cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readLiveEditorOrigin } from '@wle/core';

const entry = path.resolve(import.meta.dirname, '../server.mjs');
const runFixture = path.resolve(import.meta.dirname, 'fixtures/run');

function cleanEnv(home, extra = {}) {
  const base = Object.fromEntries(
    Object.entries(process.env).filter(
      ([k]) => !k.startsWith('BRAGI_') && k !== 'PORT' && k !== 'ELECTRON_RUN_AS_NODE',
    ),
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

async function spawnCliEditor(t, env, args = ['--port', '0']) {
  const child = spawn(process.execPath, [entry, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const stop = () =>
    new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve();
      child.once('exit', resolve);
      child.kill('SIGTERM');
    });
  t.after(stop);

  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += String(chunk);
  });

  const origin = await new Promise((resolve, reject) => {
    let stdout = '';
    const timer = setTimeout(() => reject(new Error(`bragi-editor timed out\nstdout: ${stdout}\nstderr: ${stderr}`)), 15_000);
    timer.unref?.();
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
      const m = /listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(stdout);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`bragi-editor exited ${code}: ${stderr}`));
    });
  });

  return { origin, child, stop, stderr: () => stderr };
}

test('CLI bragi-editor honors {"layout":"plain","vault":...} with .md files: /api/dashboard 200 and /r/<key>/ 200', async (t) => {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-cli-plain-')));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const home = path.join(tmp, 'home');
  const vault = path.join(tmp, 'notes');
  await mkdir(home, { recursive: true });
  await mkdir(vault, { recursive: true });
  await writeFile(path.join(vault, 'hello-world.md'), '# Hello World\n\nFirst paragraph.\n');
  const configFile = path.join(home, 'bragi.config.json');
  await writeFile(configFile, JSON.stringify({ layout: 'plain', vault }));

  const { origin } = await spawnCliEditor(t, cleanEnv(home, { BRAGI_CONFIG: configFile }));

  const modeRes = await fetch(`${origin}/api/mode`);
  assert.equal(modeRes.status, 200);
  const mode = await modeRes.json();
  assert.equal(mode.dashboard, true);
  assert.equal(mode.plain, true);

  const dashRes = await fetch(`${origin}/api/dashboard`);
  assert.equal(dashRes.status, 200, await dashRes.clone().text());
  const dash = await dashRes.json();
  assert.equal(dash.plain, true);
  assert.equal(dash.drafts.length, 1);
  assert.equal(dash.drafts[0].title, 'Hello World');
  const runKey = dash.drafts[0].editorRuns?.[0]?.key;
  assert.ok(runKey, `expected editor run key in ${JSON.stringify(dash.drafts[0])}`);

  const targetId = dash.drafts[0].editorRuns?.[0]?.targets?.[0]?.id;
  assert.ok(targetId, `expected target id in ${JSON.stringify(dash.drafts[0])}`);

  const routeRes = await fetch(`${origin}/r/${runKey}/`);
  assert.equal(routeRes.status, 200);
  assert.match(await routeRes.text(), /<!doctype html>/i);

  const draftRes = await fetch(`${origin}/r/${runKey}/api/drafts/${targetId}`);
  assert.equal(draftRes.status, 200, await draftRes.clone().text());
  const draft = await draftRes.json();
  assert.match(draft.state.markdown, /First paragraph\./);
});

test('CLI bragi-editor honors empty {"layout":"plain","vault":...}: /api/dashboard returns 200 with empty drafts', async (t) => {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-cli-plain-empty-')));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const home = path.join(tmp, 'home');
  const vault = path.join(tmp, 'empty-notes');
  await mkdir(home, { recursive: true });
  await mkdir(vault, { recursive: true });
  const configFile = path.join(home, 'bragi.config.json');
  await writeFile(configFile, JSON.stringify({ layout: 'plain', vault }));

  const { origin } = await spawnCliEditor(t, cleanEnv(home, { BRAGI_CONFIG: configFile }));
  const dashRes = await fetch(`${origin}/api/dashboard`);
  assert.equal(dashRes.status, 200, await dashRes.clone().text());
  const dash = await dashRes.json();
  assert.equal(dash.plain, true);
  assert.deepEqual(dash.drafts, []);
});

test('CLI bragi-editor with bare empty BRAGI_VAULT (no drafts/ folder yet) returns /api/dashboard 200 without creating drafts/', async (t) => {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-cli-cms-empty-')));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const home = path.join(tmp, 'home');
  const vault = path.join(tmp, 'bare-vault');
  await mkdir(home, { recursive: true });
  await mkdir(vault, { recursive: true });

  const { origin } = await spawnCliEditor(t, cleanEnv(home, { BRAGI_VAULT: vault }));
  const dashRes = await fetch(`${origin}/api/dashboard`);
  assert.equal(dashRes.status, 200, await dashRes.clone().text());
  const dash = await dashRes.json();
  assert.deepEqual(dash.drafts, []);

  // Read handler must stay side-effect free: never mkdir <vault>/drafts on GET.
  await assert.rejects(() => access(path.join(vault, 'drafts')), { code: 'ENOENT' });
});

test('CLI bragi-editor with nonexistent BRAGI_VAULT returns HTTP 500 on /api/dashboard (never masks missing vault as empty 200)', async (t) => {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-cli-missing-vault-')));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const home = path.join(tmp, 'home');
  await mkdir(home, { recursive: true });
  const nonexistentVault = path.join(tmp, 'does-not-exist-vault');

  const { origin } = await spawnCliEditor(t, cleanEnv(home, { BRAGI_VAULT: nonexistentVault }));
  const dashRes = await fetch(`${origin}/api/dashboard`);
  assert.equal(dashRes.status, 500, await dashRes.clone().text());
  const body = await dashRes.json();
  assert.match(body.error ?? '', /Cannot read/);
});

test('CLI bragi-editor with valid vault and nested missing drafts folder (content/drafts) returns /api/dashboard 200 without creating content/', async (t) => {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-cli-nested-drafts-')));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const home = path.join(tmp, 'home');
  const vault = path.join(tmp, 'nested-vault');
  await mkdir(home, { recursive: true });
  await mkdir(vault, { recursive: true });
  const configFile = path.join(home, 'bragi.config.json');
  await writeFile(configFile, JSON.stringify({ vault, drafts: 'content/drafts' }));

  const { origin } = await spawnCliEditor(t, cleanEnv(home, { BRAGI_CONFIG: configFile }));
  const dashRes = await fetch(`${origin}/api/dashboard`);
  assert.equal(dashRes.status, 200, await dashRes.clone().text());
  const dash = await dashRes.json();
  assert.deepEqual(dash.drafts, []);
  await assert.rejects(() => access(path.join(vault, 'content')), { code: 'ENOENT' });
});

test('CLI bragi-editor --run mode and a second server do not overwrite or delete a live server editor-origin.json', async (t) => {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-cli-origin-guard-')));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const home = path.join(tmp, 'home');
  const vault = path.join(tmp, 'notes');
  const runCopy = path.join(tmp, 'single-run');
  await mkdir(home, { recursive: true });
  await mkdir(vault, { recursive: true });
  await cp(runFixture, runCopy, { recursive: true });
  const configFile = path.join(home, 'bragi.config.json');
  await writeFile(configFile, JSON.stringify({ layout: 'plain', vault }));
  const originFile = path.join(home, 'editor-origin.json');
  const env = cleanEnv(home, { BRAGI_CONFIG: configFile });

  // 1. Primary workspace server writes editor-origin.json with its origin and PID.
  const first = await spawnCliEditor(t, env);
  const initialRecord = JSON.parse(await readFile(originFile, 'utf8'));
  assert.equal(initialRecord.origin, first.origin);
  assert.equal(initialRecord.pid, first.child.pid);

  // 2. --run single-run mode with the same BRAGI_CONFIG must NOT overwrite or delete editor-origin.json.
  const singleRun = await spawnCliEditor(t, env, ['--run', runCopy, '--port', '0']);
  assert.deepEqual(JSON.parse(await readFile(originFile, 'utf8')), initialRecord);
  await singleRun.stop();
  assert.deepEqual(JSON.parse(await readFile(originFile, 'utf8')), initialRecord);

  // 3. A second workspace server must NOT clobber the first live server's editor-origin.json while running or on exit.
  const second = await spawnCliEditor(t, env);
  assert.notEqual(second.origin, first.origin);
  assert.deepEqual(JSON.parse(await readFile(originFile, 'utf8')), initialRecord);
  await second.stop();
  assert.deepEqual(JSON.parse(await readFile(originFile, 'utf8')), initialRecord);

  // 4. Stopping the first server cleans up its own editor-origin.json cleanly on POSIX.
  // On Windows, child.kill('SIGTERM') maps to TerminateProcess (no JS signal handler runs),
  // so verify the stale PID record is ignored by readLiveEditorOrigin instead.
  await first.stop();
  if (process.platform === 'win32') {
    assert.equal(readLiveEditorOrigin({ BRAGI_CONFIG: configFile }), null);
  } else {
    await assert.rejects(() => readFile(originFile, 'utf8'), { code: 'ENOENT' });
  }
});
