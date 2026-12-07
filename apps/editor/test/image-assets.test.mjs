import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, cp, readFile, writeFile, mkdir, symlink, rm, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createEditorServer, sniffImage } from '../server.mjs';

const fixture = path.resolve('test/fixtures/run');
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082', 'hex');
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 0xff, 0xd9]);

async function setup() {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-image-test-'));
  const run = path.join(tmp, 'run');
  await cp(fixture, run, { recursive: true });
  const server = await createEditorServer({ run, port: 0 });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const api = (url, init = {}) => fetch(origin + url, { ...init, headers: { ...(init.body ? { 'content-type': 'application/json', origin } : {}), ...init.headers } });
  return { tmp, run, api, close: async () => { await new Promise(resolve => server.close(resolve)); await rm(tmp, { recursive: true, force: true }); } };
}
const upload = (t, body) => t.api('/api/drafts/kawazoi/assets', { method: 'POST', body: JSON.stringify(body) });

test('sniffImage recognises raster types only', () => {
  assert.equal(sniffImage(PNG), 'png');
  assert.equal(sniffImage(JPEG), 'jpg');
  assert.equal(sniffImage(Buffer.from('GIF89a......')), 'gif');
  assert.equal(sniffImage(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 ')])), 'webp');
  assert.equal(sniffImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')), null);
});

test('an uploaded image is saved next to the source under images/ and served back', async () => {
  const t = await setup();
  try {
    const res = await upload(t, { name: 'Screen Shot 2026.PNG', data: PNG.toString('base64') });
    assert.equal(res.status, 200);
    const { src } = await res.json();
    assert.match(src, /^images\/screen-shot-2026-\d{8}-[0-9a-f]{6}\.png$/);
    assert.deepEqual(await readFile(path.join(t.run, '05_final', src)), PNG);
    const served = await t.api(`/api/drafts/kawazoi/assets?src=${encodeURIComponent(src)}`);
    assert.equal(served.status, 200);
    assert.equal(served.headers.get('content-type'), 'image/png');
    assert.equal(served.headers.get('x-content-type-options'), 'nosniff');
    assert.deepEqual(Buffer.from(await served.arrayBuffer()), PNG);
    const second = await (await upload(t, { name: 'Screen Shot 2026.PNG', data: PNG.toString('base64') })).json();
    assert.notEqual(second.src, src);
    assert.equal((await readdir(path.join(t.run, '05_final', 'images'))).length, 2);
  } finally { await t.close(); }
});

test('uploads reject non-raster or mislabelled data, oversize bodies, and finished drafts', async () => {
  const t = await setup();
  try {
    assert.equal((await upload(t, { name: 'x.svg', data: Buffer.from('<svg/>').toString('base64') })).status, 415);
    assert.equal((await upload(t, { name: 'x.png', data: Buffer.from('not an image').toString('base64') })).status, 415);
    assert.equal((await upload(t, { name: 'x.png' })).status, 400);
    assert.equal((await upload(t, { name: 'big.png', data: Buffer.concat([PNG, Buffer.alloc(4 * 1024 * 1024)]).toString('base64') })).status, 413);
    assert.equal((await t.api('/api/drafts/kawazoi/assets', { method: 'POST', body: '{}', headers: { origin: 'http://evil.example' } })).status, 403);
    const initial = await (await t.api('/api/drafts/kawazoi')).json();
    assert.equal((await t.api('/api/drafts/kawazoi/finish', { method: 'POST', body: JSON.stringify({ baseRevision: initial.revision }) })).status, 200);
    assert.equal((await upload(t, { name: 'late.png', data: PNG.toString('base64') })).status, 409);
  } finally { await t.close(); }
});

test('serving images stays inside the run and only returns real images', async () => {
  const t = await setup();
  try {
    await mkdir(path.join(t.run, '05_figures'), { recursive: true });
    await writeFile(path.join(t.run, '05_figures', 'fig.jpg'), JPEG);
    await writeFile(path.join(t.run, '05_final', 'fake.png'), '<script>alert(1)</script>');
    await writeFile(path.join(t.tmp, 'outside.png'), PNG);
    await symlink(path.join(t.tmp, 'outside.png'), path.join(t.run, '05_final', 'link.png'));
    const get = src => t.api(`/api/drafts/kawazoi/assets?src=${encodeURIComponent(src)}`);
    assert.equal((await get('../05_figures/fig.jpg')).status, 200);
    assert.equal((await get('../05_figures/fig.jpg')).headers.get('content-type'), 'image/jpeg');
    for (const bad of ['../../outside.png', 'link.png', 'fake.png', '../editor-targets.json', '/etc/hosts', '', 'images//a.png', 'missing.png']) assert.equal((await get(bad)).status, 404, bad);
    assert.equal((await t.api('/api/drafts/nope/assets?src=a.png')).status, 404);
  } finally { await t.close(); }
});

// A Zenn article folder: <slug>/editor-run-v1 (the run) next to <slug>/figures and <slug>/images.
async function setupArticle() {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-site-image-'));
  const slug = path.join(tmp, 'drafts', 'my-article');
  const run = path.join(slug, 'editor-run-v1');
  await mkdir(path.join(slug, 'figures'), { recursive: true });
  await cp(fixture, run, { recursive: true });
  const server = await createEditorServer({ run, port: 0 });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const get = src => fetch(`${origin}/api/drafts/kawazoi/assets?src=${encodeURIComponent(src)}`);
  return { tmp, slug, run, get, close: async () => { await new Promise(resolve => server.close(resolve)); await rm(tmp, { recursive: true, force: true }); } };
}

test('/images/<name> is found in figures/, then images/, then the run own 05_final/images/', async () => {
  const t = await setupArticle();
  try {
    const SVG = Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>');
    await writeFile(path.join(t.slug, 'figures', 'a.png'), PNG);
    await mkdir(path.join(t.slug, 'images'));
    await writeFile(path.join(t.slug, 'images', 'a.png'), JPEG);
    await writeFile(path.join(t.slug, 'images', 'b.png'), JPEG);
    await mkdir(path.join(t.run, '05_final', 'images'));
    await writeFile(path.join(t.run, '05_final', 'images', 'b.png'), PNG);
    await writeFile(path.join(t.run, '05_final', 'images', 'c.png'), PNG);
    await writeFile(path.join(t.slug, 'figures', 'logo.svg'), SVG);
    const bytesOf = async src => { const r = await t.get(src); assert.equal(r.status, 200, src); return Buffer.from(await r.arrayBuffer()); };
    assert.deepEqual(await bytesOf('/images/a.png'), PNG);
    assert.deepEqual(await bytesOf('/images/b.png'), JPEG);
    assert.deepEqual(await bytesOf('/images/c.png'), PNG);
    const svg = await t.get('/images/logo.svg');
    assert.equal(svg.headers.get('content-type'), 'image/svg+xml');
    assert.match(svg.headers.get('content-security-policy'), /sandbox/);
    assert.equal((await t.get('/images/a.png')).headers.get('content-type'), 'image/png');
  } finally { await t.close(); }
});

test('/images/ refuses traversal, odd names, wrong types, fake images and links leaving the article', async () => {
  const t = await setupArticle();
  try {
    await writeFile(path.join(t.tmp, 'secret.png'), PNG);
    await writeFile(path.join(t.slug, 'secret.png'), PNG);
    await writeFile(path.join(t.slug, 'figures', 'fake.png'), '<script>alert(1)</script>');
    await writeFile(path.join(t.slug, 'figures', 'fake.svg'), 'not an svg');
    await writeFile(path.join(t.slug, 'figures', 'note.txt'), 'x');
    await writeFile(path.join(t.slug, 'figures', '.hidden.png'), PNG);
    await writeFile(path.join(t.slug, 'figures', 'ok.png'), PNG);
    await writeFile(path.join(t.slug, 'figures', 'real-bytes'), PNG);
    await symlink(path.join(t.slug, 'figures', 'real-bytes'), path.join(t.slug, 'figures', 'alias.png'));
    await symlink(path.join(t.tmp, 'secret.png'), path.join(t.slug, 'figures', 'link.png'));
    await symlink(t.tmp, path.join(t.slug, 'figures', 'dir'));
    assert.equal((await t.get('/images/ok.png')).status, 200);
    // A link inside the article to an extensionless file is served under the requested name's type, not a crash.
    assert.equal((await t.get('/images/alias.png')).headers.get('content-type'), 'image/png');
    for (const bad of ['/images/link.png', '/images/dir/secret.png', '/images/../secret.png', '/images/..%2Fsecret.png', '/images/../../secret.png', '/images/fake.png', '/images/fake.svg', '/images/note.txt', '/images/.hidden.png', '/images/', '/images//ok.png', '/images/figures/ok.png', '/images/ok.png/..', '/images/missing.png', '/images/ok.PNG.exe', '/imagesx/ok.png', '/images\\ok.png', '//images/ok.png']) assert.equal((await t.get(bad)).status, 404, bad);
  } finally { await t.close(); }
});

test('/images/ does not reach the article folder when the run is not an editor-run-vN folder', async () => {
  const t = await setup();
  try {
    await writeFile(path.join(t.tmp, 'sibling.png'), PNG);
    assert.equal((await t.api(`/api/drafts/kawazoi/assets?src=${encodeURIComponent('/images/sibling.png')}`)).status, 404);
  } finally { await t.close(); }
});
