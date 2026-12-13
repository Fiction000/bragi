import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadSettings } from '@wle/core';
import { createEditorServer } from '../server.mjs';
import { lessons, lessonAgent } from '../onboarding.mjs';
import { testSecrets } from './fixtures/secret-store.mjs';

async function fixture(t, desktop = true) {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-integration-')));
  const configFile = path.join(home, 'config.json'), root = path.join(home, 'notes');
  const env = { BRAGI_CONFIG: configFile, HOME: home, PATH: '' };
  const legacy = { layout: 'plain', vault: root, drafts: '.bragi/runs', ledger: '.bragi/ledger', proposals: '.bragi/proposals',
    author: 'Sam', custom: { keep: true }, copySources: [{ id: 'old', label: 'Old', repo: 'app', adapter: 'json', files: ['en.json'] }] };
  await mkdir(root);
  await writeFile(configFile, JSON.stringify(legacy));
  const server = await createEditorServer({ port: 0, github: null, desktopToken: null, webhookUrl: null, distill: null,
    ...(desktop && { setup: { configFile, home, env, secrets: testSecrets() }, plainRoot: root }),
    draftsRoot: path.join(root, legacy.drafts), ledgerDir: path.join(root, legacy.ledger), proposalsDir: path.join(root, legacy.proposals) });
  t.after(async () => { await new Promise(resolve => server.close(resolve)); await rm(home, { recursive: true, force: true }); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const url = origin + '/api/setup/integrations';
  let workspace;
  async function call(action, body = {}, status = 200) {
    const r = await fetch(url, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ action, workspace, ...body }) });
    const data = await r.json();
    assert.equal(r.status, status, JSON.stringify(data));
    if (data.workspace) workspace = data.workspace;
    return data;
  }
  return { call, env, root, home, url, raw: () => readFile(configFile, 'utf8') };
}

test('desktop only, same origin, stale workspace and unsupported client refused', async t => {
  const cms = await fixture(t, false);
  await cms.call('list', {}, 404);
  const { call, url, raw } = await fixture(t);
  const before = await raw();
  assert.equal((await fetch(url)).status, 405);
  assert.equal((await fetch(url, { method: 'POST', body: '{}' })).status, 403);
  await call('list');
  await call('connect', { client: 'unknown' }, 400);
  await call('add', { workspace: 'stale' }, 409);
  await call('start', {}, 409);
  assert.equal(await raw(), before);
});

test('registered channels survive recent list limits, share ledger, preserve legacy settings and remove only references', async t => {
  const { call, root, raw, env } = await fixture(t);
  const before = await raw();
  const first = await call('list');
  assert.equal(await raw(), before);
  assert.equal(JSON.stringify(first).includes(root), false);
  for (let i = 0; i < 6; i++) await call('add', { label: 'Posts' + i, kind: 'notes' });
  const list = await call('list');
  assert.equal(list.channels.length, 7);
  const id = list.channels.find(c => c.label === 'Posts0').id;
  const post = path.join(root, 'Posts0', 'mine.md');
  await writeFile(post, '# Mine');
  await call('open', { id });
  const settings = loadSettings(env);
  assert.equal(settings.vault, path.dirname(post));
  assert.equal(settings.ledgerDir, path.join(root, '.bragi/ledger'));
  assert.equal(settings.copySources[0].repo, path.join(root, 'app'));
  assert.equal(settings.author, 'Sam');
  assert.deepEqual(JSON.parse(await raw()).custom, { keep: true });
  assert.equal(settings.warnings.length, 1);
  await call('remove', { id }, 409);
  await call('list');
  await call('remove', { id }, 400);
  await call('open', { id: first.channels[0].id });
  await call('list');
  await call('remove', { id });
  assert.equal((await call('list')).channels.length, 6);
  assert.equal(await readFile(post, 'utf8'), '# Mine');
});

test('duplicates, unsafe names, escaped copy files and non-Git targets never overwrite settings', async t => {
  const { call, root, raw, home } = await fixture(t);
  await call('list');
  await call('add', { kind: 'notes', label: 'News' });
  const before = await raw();
  await writeFile(path.join(home, 'outside.json'), '{}');
  await symlink(path.join(home, 'outside.json'), path.join(root, 'alias.json'), 'file');
  for (const label of ['News', '..', '../outside', '.', '']) await call('add', { kind: 'notes', label }, 400);
  for (const file of ['../outside.json', 'alias.json', 'gone.json']) await call('add', { kind: 'json', label: 'Copy', folder: root, file }, 400);
  await call('test', { commit: false });
  await call('return', { commit: true }, 400);
  await call('testWebhook', { id: 'missing' }, 400);
  assert.equal(await raw(), before);
});

test('copy registration is live, targets the selected catalog and leaves the source intact', async t => {
  const { call, root, env, url } = await fixture(t);
  await call('list');
  await writeFile(path.join(root, 'ja.json'), '{"save":"保存"}');
  await call('add', { kind: 'json', label: 'App', folder: root, file: 'ja.json' });
  const list = await call('list');
  const copy = list.copies.find(c => c.label === 'App');
  const { catalogs } = await (await fetch(new URL('/api/copy/catalogs', url))).json();
  assert.ok(catalogs.some(c => c.catalog_id === copy.catalog));
  await call('removeCopy', { id: copy.id });
  assert.deepEqual(loadSettings(env).copySources.map(s => s.id), ['old']);
  assert.equal(await readFile(path.join(root, 'ja.json'), 'utf8'), '{"save":"保存"}');
});

test('only the guided edit produces a local proposal, never an unrelated manuscript', async () => {
  assert.equal(lessonAgent('# Other', '# Changed'), null);
  for (const lesson of Object.values(lessons)) {
    const source = '# ' + lesson.title + '\n\n' + lesson.body;
    const result = async final => JSON.parse(await lessonAgent(source, final)()).candidates;
    assert.deepEqual(await result(source), []);
    assert.deepEqual(await result(source + 'Another line'), []);
    assert.equal((await result(source.replace(lesson.before, lesson.after)))[0].rule, lesson.rule);
  }
});

test('pre-start agents preview is read-only, then zero-config start opens sample and connects detected agent', async t => {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-prestart-')));
  const configFile = path.join(home, 'app', 'bragi.config.json');
  await mkdir(path.join(home, '.cursor'));
  const env = { BRAGI_CONFIG: configFile, HOME: home, PATH: '', APPDATA: home };
  const server = await createEditorServer({
    port: 0, github: null, desktopToken: null, webhookUrl: null, distill: null,
    setup: { configFile, home, env, secrets: testSecrets(), lookup: { home, systemDirs: [] } },
  });
  t.after(async () => { await new Promise(resolve => server.close(resolve)); await rm(home, { recursive: true, force: true }); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const url = origin + '/api/setup/integrations';
  const post = async (body, status = 200) => {
    const r = await fetch(url, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const data = await r.json();
    assert.equal(r.status, status, JSON.stringify(data));
    return data;
  };
  // Before start: agents inspection works without an existing config file and writes nothing.
  const preview = await post({ action: 'agents' }, 200);
  const cursorRow = preview.rows.find(r => r.id === 'cursor');
  assert.equal(cursorRow?.detected, true);
  await assert.rejects(() => readFile(configFile, 'utf8'));
  // Mutations are still refused before start.
  await post({ action: 'connect', client: 'cursor' }, 409);
  // Zero-config start creates ~/Documents/Bragi and returns workspace tag for sample + connect.
  const started = await post({ action: 'start', folder: '', lang: 'ja' }, 200);
  assert.ok(started.workspace);
  const sample = await post({ action: 'sample', workspace: started.workspace, lang: 'ja' }, 201);
  assert.match(sample.url, /^\/r\/[^/]+\//);
  const connected = await post({ action: 'connect', workspace: started.workspace, client: 'cursor' }, 200);
  const after = connected.rows.find(r => r.id === 'cursor');
  assert.equal(after?.mcp, 'current');
  assert.equal(after?.skill, 'current');
});
