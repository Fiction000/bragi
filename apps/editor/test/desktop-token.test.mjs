import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, cp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createEditorServer } from '../server.mjs';

const fixture = path.resolve('test/fixtures/run');

async function withServer(options, body) {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-token-'));
  const run = path.join(tmp, 'run');
  await cp(fixture, run, { recursive: true });
  const server = await createEditorServer({ run, port: 0, ...options });
  const origin = `http://127.0.0.1:${server.address().port}`;
  try { await body(origin); } finally { await new Promise(resolve => server.close(resolve)); await rm(tmp, { recursive: true, force: true }); }
}

test('with a desktop token, a request without the cookie is refused', async () => {
  await withServer({ desktopToken: 'desktop-a' }, async origin => {
    for (const url of ['/api/mode', '/', '/api/drafts/kawazoi']) assert.equal((await fetch(origin + url)).status, 403, url);
    const post = await fetch(origin + '/api/drafts/kawazoi', { method: 'PUT', headers: { 'content-type': 'application/json', origin }, body: '{}' });
    assert.equal(post.status, 403);
  });
});

test('with a desktop token, a wrong or partial cookie is refused and the right one is served', async () => {
  await withServer({ desktopToken: 'desktop-a' }, async origin => {
    const get = cookie => fetch(origin + '/api/mode', { headers: { cookie } });
    assert.equal((await get('bragi_desktop=desktop-b')).status, 403);
    assert.equal((await get('bragi_desktop=secret')).status, 403);
    assert.equal((await get('other=desktop-a')).status, 403);
    assert.equal((await get('bragi_desktop=desktop-a')).status, 200);
    assert.equal((await get('theme=dark; bragi_desktop=desktop-a; x=1')).status, 200);
    assert.equal((await fetch(origin + '/api/drafts/kawazoi', { headers: { cookie: 'bragi_desktop=desktop-a' } })).status, 200);
  });
});

test('without a desktop token the server behaves as before', async () => {
  await withServer({ desktopToken: null }, async origin => {
    assert.equal((await fetch(origin + '/api/mode')).status, 200);
    assert.equal((await fetch(origin + '/api/mode', { headers: { cookie: 'bragi_desktop=anything' } })).status, 200);
  });
});

test('BRAGI_DESKTOP_TOKEN in the environment turns the check on, and an unset or empty one leaves it off', async () => {
  const before = process.env.BRAGI_DESKTOP_TOKEN;
  try {
    process.env.BRAGI_DESKTOP_TOKEN = 'from-env';
    await withServer({}, async origin => {
      assert.equal((await fetch(origin + '/api/mode')).status, 403);
      assert.equal((await fetch(origin + '/api/mode', { headers: { cookie: 'bragi_desktop=from-env' } })).status, 200);
    });
    for (const value of [undefined, '']) {
      if (value === undefined) delete process.env.BRAGI_DESKTOP_TOKEN; else process.env.BRAGI_DESKTOP_TOKEN = value;
      await withServer({}, async origin => assert.equal((await fetch(origin + '/api/mode')).status, 200));
    }
  } finally { if (before === undefined) delete process.env.BRAGI_DESKTOP_TOKEN; else process.env.BRAGI_DESKTOP_TOKEN = before; }
});
