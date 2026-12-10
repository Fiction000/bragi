// The built page: hashed assets are compressed and kept by the browser for good; index.html is asked for each time
// and still carries the configured language. Needs `npm run build` (dist), as the other page tests do.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { createEditorServer } from '../server.mjs';

const dist = path.resolve('dist');

/** A raw GET: fetch would undo the compression this test is about. */
function get(origin, pathname, headers = {}) {
  return new Promise((resolve, reject) => {
    http.get(origin + pathname, { headers }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    }).on('error', reject);
  });
}
const decode = r => (r.headers['content-encoding'] === 'br' ? brotliDecompressSync(r.body) : r.headers['content-encoding'] === 'gzip' ? gunzipSync(r.body) : r.body);

async function serve() {
  const server = await createEditorServer({ run: path.resolve('test/fixtures/run'), port: 0 });
  return { origin: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(resolve => server.close(resolve)) };
}

async function entryAssets() {
  const html = await readFile(path.join(dist, 'index.html'), 'utf8');
  const js = /src="\/(assets\/[^"]+\.js)"/.exec(html)?.[1];
  const css = /href="\/(assets\/[^"]+\.css)"/.exec(html)?.[1];
  assert.ok(js && css, 'index.html names its entry script and stylesheet');
  return { js: `/${js}`, css: `/${css}` };
}

test('hashed assets: brotli or gzip as the browser accepts, the same bytes once decoded, cached for a year', async () => {
  const t = await serve();
  try {
    const { js, css } = await entryAssets();
    for (const asset of [js, css]) {
      const raw = await readFile(path.join(dist, asset));
      for (const [accept, encoding] of [['gzip, deflate, br, zstd', 'br'], ['gzip', 'gzip'], ['br;q=0, gzip', 'gzip'], ['BR;Q=0, GZIP', 'gzip'], ['br;q=0.000, gzip;q=0.5', 'gzip'], ['gzip, *;q=0', 'gzip'], ['*', 'br'], ['*;q=0', undefined], ['br;q=0, *', 'gzip'], ['', undefined], ['identity', undefined]]) {
        const r = await get(t.origin, asset, accept ? { 'accept-encoding': accept } : {});
        assert.equal(r.status, 200);
        assert.equal(r.headers['content-encoding'], encoding, `${asset} with Accept-Encoding: ${accept}`);
        assert.ok(decode(r).equals(raw), `${asset} decodes to the built file (${accept})`);
        assert.equal(Number(r.headers['content-length']), r.body.length);
        assert.equal(r.headers['cache-control'], 'public, max-age=31536000, immutable');
        assert.match(r.headers.vary ?? '', /accept-encoding/i);
        if (encoding) assert.ok(r.body.length < raw.length / 2, `${asset} is at least halved by ${encoding}`);
      }
    }
  } finally { await t.close(); }
});

test('index.html: compressed too, never cached, and the configured language still reaches the first paint', async () => {
  const old = process.env.BRAGI_LANG;
  const t = await serve();
  try {
    process.env.BRAGI_LANG = 'en';
    for (const accept of ['br', 'gzip', '']) {
      const r = await get(t.origin, '/', accept ? { 'accept-encoding': accept } : {});
      assert.equal(r.status, 200);
      assert.equal(r.headers['content-encoding'], accept || undefined);
      assert.match(decode(r).toString('utf8'), /<html lang="en" data-bragi-lang="en">/);
      assert.equal(r.headers['cache-control'], 'no-cache');
      assert.match(r.headers['content-type'], /^text\/html/);
    }
  } finally {
    await t.close();
    if (old === undefined) delete process.env.BRAGI_LANG; else process.env.BRAGI_LANG = old;
  }
});

test('the compressed copies are not a way around the page folder', async () => {
  const t = await serve();
  try {
    for (const bad of ['/assets/../../server.mjs', '/..%2Fserver.mjs', '/assets/%2e%2e/%2e%2e/package.json', '/assets/nope.js']) {
      const r = await get(t.origin, bad, { 'accept-encoding': 'br, gzip' });
      assert.equal(r.status, 404, bad);
    }
  } finally { await t.close(); }
});
