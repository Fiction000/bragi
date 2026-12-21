import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { connect } from 'node:net';
import { mkdir, mkdtemp, open, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { generateDocId, normalizeSearchText, openStore, pathKeyFor, sha256Hex, sourceIdFor } from '@wle/store';
import { createMcpHttpServer, MAX_BODY_BYTES, type McpHttpOptions } from '../src/http.ts';
import { createBragiMcpServer } from '../src/server.ts';
import { createStoreAccess } from '../src/store-access.ts';
import { defaultTokenPath, ensureMcpToken, readMcpToken, rotateMcpToken, verifyBearerToken } from '../src/token.ts';

const mcpPkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
const KEY = 'a'.repeat(32);
const NOW = '2026-12-11T00:00:00.000Z';
const ARTICLE = '# 見出し\n\n本文の段落です。\n';
const INIT = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } } };
const ACCEPT = 'application/json, text/event-stream';

/** A store with one document, a token file, and a running server; everything closes before the folder is removed (Windows). */
async function start(t: TestContext, over: Partial<McpHttpOptions> = {}) {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'wle-mcp-http-')));
  const closers: Array<() => unknown> = [];
  t.after(async () => {
    for (const close of closers.reverse()) await close();
    await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  const vault = path.join(dir, 'vault'), stateDir = path.join(dir, 'state'), drafts = path.join(dir, 'drafts');
  await mkdir(vault);
  await mkdir(drafts);
  await writeFile(path.join(vault, 'article.md'), ARTICLE);
  const store = openStore({ stateDir, workspaceKey: KEY });
  const source_id = sourceIdFor(`file://${vault}`), doc_id = generateDocId(), bytes = new TextEncoder().encode(ARTICLE);
  store.db.prepare(`INSERT INTO sources (source_id, kind, source_uri, root_realpath, dialect_profile, capabilities_json, created_at, updated_at)
    VALUES (?, 'local_fs', ?, ?, 'plain', '{}', ?, ?)`).run(source_id, `file://${vault}`, vault, NOW, NOW);
  store.db.prepare(`INSERT INTO documents (doc_id, source_id, relative_path, path_key, dialect_profile, title, content_hash, byte_size, mtime_ns, enc_bom, enc_eol,
      frontmatter_json, folder, updated_ms, indexed_at, slug, search_text, summary)
    VALUES (?, ?, 'article.md', ?, 'plain', '記事', ?, ?, 1, 0, 'lf', '{"status":"ok","protectedKeys":[]}', '', 1000, ?, 'article', ?, '本文')`).run(
    doc_id, source_id, pathKeyFor('article.md'), sha256Hex(bytes), bytes.length, NOW, normalizeSearchText('記事 article'));
  store.close();

  const tokenPath = path.join(dir, 'mcp', 'token');
  const token = await ensureMcpToken(tokenPath);
  const access = createStoreAccess({ env: { BRAGI_STORE_DIR: stateDir, BRAGI_WORKSPACE_KEY: KEY }, draftsRoot: drafts });
  closers.push(() => access.close());
  const options = { draftsRoot: drafts, ledgerDir: path.join(dir, 'ledger') };
  const server = await createMcpHttpServer({ createServer: () => createBragiMcpServer({ options, store: access }), getToken: () => readMcpToken(tokenPath), port: 0, ...over });
  closers.push(() => server.close());
  return { dir, vault, doc_id, tokenPath, token, server, closers };
}

interface Raw { method?: string; path?: string; headers?: Record<string, string | number>; body?: string | Buffer; chunks?: Buffer[] }
/** One request with exactly these headers (fetch would add or forbid some), resolved with the status even if the socket is cut. */
function raw(port: number, { method = 'POST', path: p = '/mcp', headers = {}, body, chunks }: Raw) {
  return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; text: string }>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path: p, headers: { host: `127.0.0.1:${port}`, ...headers }, setHost: false }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', c => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, text }));
      res.on('error', () => resolve({ status: res.statusCode!, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.setTimeout(5000, () => { resolve({ status: 0, headers: {}, text: 'no answer within 5 s' }); req.destroy(); });
    if (chunks) { for (const c of chunks) req.write(c); req.end(); } else req.end(body);
  });
}
const auth = (token: string) => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: ACCEPT });

test('the server binds 127.0.0.1 only: 0.0.0.0, ::, localhost and other addresses are refused before listening', async () => {
  const createServer = () => { throw new Error('not reached'); };
  for (const host of ['0.0.0.0', '::', 'localhost', '192.168.1.2', '::1']) {
    const started = await createMcpHttpServer({ createServer, getToken: () => 'x', host, port: 0 }).catch((e: Error) => e);
    if (!(started instanceof Error)) { await started.close(); assert.fail(`listened on ${host}`); }
    assert.match(started.message, /127\.0\.0\.1 only/, host);
  }
});

test('every request is checked: Host, Origin, path, bearer token and body size', async t => {
  const { server, token } = await start(t);
  const init = JSON.stringify(INIT);
  const status = async (r: Raw) => (await raw(server.port, r)).status;

  assert.equal(await status({ headers: { ...auth(token), host: `evil.example:${server.port}` }, body: init }), 403, 'a foreign Host (DNS rebinding)');
  assert.equal(await status({ headers: { ...auth(token), host: `127.0.0.1:${server.port + 1}` }, body: init }), 403, 'another port');
  assert.equal(await status({ headers: { ...auth(token), origin: `http://127.0.0.1:${server.port}` }, body: init }), 403, 'any Origin, even this server\'s');
  assert.equal(await status({ headers: { ...auth(token), origin: 'null' }, body: init }), 403);
  assert.equal(await status({ path: '/other', headers: auth(token), body: init }), 404);
  assert.equal(await status({ path: '//', headers: auth(token), body: init }), 400, 'a request target that is not a path');

  const noToken = await raw(server.port, { headers: { 'content-type': 'application/json', accept: ACCEPT }, body: init });
  assert.deepEqual([noToken.status, noToken.headers['www-authenticate']], [401, 'Bearer']);
  for (const header of [`Bearer ${token}x`, `bearer ${token}`, `Bearer  ${token}`, token, `Basic ${token}`, 'Bearer ']) {
    assert.equal(await status({ headers: { ...auth(token), authorization: header }, body: init }), 401, header);
  }

  const declared = await raw(server.port, { headers: { ...auth(token), 'content-length': MAX_BODY_BYTES + 1 } });
  assert.equal(declared.status, 413, 'a declared length over 1 MiB is refused before a byte of it is read');
  const streamed = await raw(server.port, { headers: { ...auth(token), 'transfer-encoding': 'chunked' }, chunks: [Buffer.alloc(MAX_BODY_BYTES, 0x20), Buffer.alloc(1024, 0x20)] }).catch(e => ({ status: (e as NodeJS.ErrnoException).code }));
  assert.ok(streamed.status === 413 || streamed.status === 'ECONNRESET' || streamed.status === 'EPIPE', `a stream that grows past 1 MiB is cut: ${streamed.status}`);
  assert.equal(await status({ headers: auth(token), body: Buffer.alloc(MAX_BODY_BYTES, 0x20) }), 400, 'exactly 1 MiB is read (and is not JSON)');
  assert.equal(server.sessionCount(), 0, 'no refused request opened a session');
});

test('the rate limit counts requests per token per second and answers 429 with Retry-After: 1', async t => {
  const { server, token } = await start(t, { rateLimitPerSecond: 3 });
  const results = [];
  for (let i = 0; i < 4; i++) results.push(await raw(server.port, { method: 'GET', headers: auth(token) }));
  assert.deepEqual(results.map(r => r.status), [400, 400, 400, 429]);
  assert.equal(results[3].headers['retry-after'], '1');
  assert.equal((await raw(server.port, { method: 'GET', headers: { accept: ACCEPT } })).status, 401, 'a request without a token is refused before it is counted');
});

test('a session belongs to the token that opened it: after a rotation neither the old token nor the old session id gets in', async t => {
  const { server, token, tokenPath } = await start(t);
  const opened = await raw(server.port, { headers: auth(token), body: JSON.stringify(INIT) });
  assert.equal(opened.status, 200, opened.text);
  const sessionId = opened.headers['mcp-session-id'] as string;
  assert.match(sessionId, /^[0-9a-f-]{36}$/);
  assert.equal(server.sessionCount(), 1);
  const list = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  const withSession = (tok: string) => ({ ...auth(tok), 'mcp-session-id': sessionId, 'mcp-protocol-version': '2025-06-18' });
  assert.equal((await raw(server.port, { headers: withSession(token), body: list })).status, 200, 'the session works with its own token');

  const rotated = await rotateMcpToken(tokenPath);
  assert.notEqual(rotated, token);
  assert.equal((await raw(server.port, { headers: withSession(token), body: list })).status, 401, 'the old token is gone');
  assert.equal((await raw(server.port, { headers: withSession(rotated), body: list })).status, 403, 'the new token cannot use the old session');
  assert.equal((await raw(server.port, { headers: { ...withSession(rotated), 'mcp-session-id': '00000000-0000-4000-8000-000000000000' }, body: list })).status, 404, 'an id that never existed is unknown');
  assert.equal(server.sessionCount(), 0, 'the old session was closed');
  assert.equal((await raw(server.port, { headers: auth(rotated), body: JSON.stringify(INIT) })).status, 200, 'the new token opens a new session');
});

test('mcp over Streamable HTTP: the same seventeen tools as stdio, list_docs and propose_patch work, and close leaves nothing open', async t => {
  const { server, token, doc_id, vault, closers } = await start(t);
  const before = await readFile(path.join(vault, 'article.md'));
  const client = new Client({ name: 'test', version: '0' });
  const transport = new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } });
  await client.connect(transport);
  closers.push(async () => { await transport.terminateSession().catch(() => {}); await client.close(); });

  assert.equal(server.url, `http://127.0.0.1:${server.port}/mcp`);
  assert.deepEqual(client.getServerVersion(), { name: 'writing-local-editor', version: mcpPkg.version });
  const names = (await client.listTools()).tools.map(x => x.name).sort();
  assert.deepEqual(names, [
    'get_candidates', 'get_context', 'get_copy_changes', 'get_draft', 'get_recurrence', 'get_user_edits_since',
    'list_copy_catalogs', 'list_docs', 'list_drafts', 'propose_decision', 'propose_decision_v2', 'propose_patch',
    'read_copy_catalog', 'read_doc_ast', 'record_review_result', 'report_copy_writeback', 'submit_copy_snapshot', 'submit_draft',
  ]);

  const docs = (await client.callTool({ name: 'list_docs', arguments: {} })) as unknown as { structuredContent: { items: Array<{ doc_id: string }> } };
  assert.deepEqual(docs.structuredContent.items.map(i => i.doc_id), [doc_id]);
  const patch = (await client.callTool({ name: 'propose_patch', arguments: {
    doc_id, base_hash: sha256Hex(ARTICLE), expected_before: '本文の段落', replacement: '本文の一段落', rationale: '試験', author_agent: 'http-test', category: 'style', idempotency_key: 'http-patch-01',
  } })) as unknown as { isError?: boolean; structuredContent: { created: boolean; status: string } };
  assert.ok(!patch.isError, JSON.stringify(patch));
  assert.deepEqual([patch.structuredContent.created, patch.structuredContent.status], [true, 'pending']);
  assert.deepEqual(await readFile(path.join(vault, 'article.md')), before, 'the manuscript is untouched');

  await transport.terminateSession();
  await client.close();
  assert.equal(server.sessionCount(), 0, 'DELETE ends the session');
  await server.close();
  await assert.rejects(raw(server.port, { headers: auth(token), body: '{}' }), { code: 'ECONNREFUSED' });
});

test('token file: 0600 in a 0700 folder, kept across starts, replaced on rotation, never silently repaired; bearer checks are strict', async t => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'wle-mcp-token-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const tokenPath = path.join(dir, 'Bragi', 'mcp', 'token');
  const first = await ensureMcpToken(tokenPath);
  assert.match(first, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(Buffer.from(first, 'base64url').length, 32);
  if (process.platform !== 'win32') {
    assert.equal((await stat(tokenPath)).mode & 0o777, 0o600);
    assert.equal((await stat(path.dirname(tokenPath))).mode & 0o777, 0o700);
  }
  assert.equal(await ensureMcpToken(tokenPath), first, 'a second start keeps the token');
  assert.equal(await readMcpToken(tokenPath), first);
  const second = await rotateMcpToken(tokenPath);
  assert.notEqual(second, first);
  assert.equal(await ensureMcpToken(tokenPath), second);
  if (process.platform !== 'win32') assert.equal((await stat(tokenPath)).mode & 0o777, 0o600, 'rotation keeps 0600');

  await writeFile(tokenPath, 'not a token');
  await assert.rejects(ensureMcpToken(tokenPath), /not a Bragi token/);
  assert.equal(await readFile(tokenPath, 'utf8'), 'not a token', 'a damaged file is reported, not replaced');

  assert.equal(defaultTokenPath({ BRAGI_MCP_TOKEN_PATH: tokenPath }), tokenPath);
  assert.match(defaultTokenPath({}), /[\\/]mcp[\\/]token$/);
  assert.equal(verifyBearerToken(`Bearer ${second}`, second), true);
  for (const header of [undefined, '', second, `Bearer ${first}`, `Bearer ${second.slice(1)}`, `Bearer ${second} `, `Token ${second}`]) {
    assert.equal(verifyBearerToken(header, second), false, String(header));
  }
});

test('token file: eight starts at once agree on one complete token, and a write that fails midway leaves no file behind', async t => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'wle-mcp-token-race-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const tokenPath = path.join(dir, 'mcp', 'token');
  const tokens = await Promise.all(Array.from({ length: 8 }, () => ensureMcpToken(tokenPath)));
  assert.equal(new Set(tokens).size, 1, 'every start reads the one token that was published');
  assert.equal(await readMcpToken(tokenPath), tokens[0]);
  assert.deepEqual(await readdir(path.dirname(tokenPath)), ['token'], 'no temporary file is left');

  const broken = path.join(dir, 'broken', 'token');
  const probe = await open(path.join(dir, 'probe'), 'w');
  const proto = Object.getPrototypeOf(probe) as { writeFile: (...args: unknown[]) => Promise<void> };
  await probe.close();
  const writeFileOriginal = proto.writeFile;
  proto.writeFile = async () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); };
  try { await assert.rejects(ensureMcpToken(broken), /disk full/); } finally { proto.writeFile = writeFileOriginal; }
  await assert.rejects(stat(broken), { code: 'ENOENT' }, 'no empty token file is published');
  assert.deepEqual(await readdir(path.dirname(broken)), [], 'no temporary file is left');
  assert.match(await ensureMcpToken(broken), /^[A-Za-z0-9_-]{43}$/, 'the next start makes a token');
});

test('a client that disconnects mid-body while the token is still being read leaves no request hanging, and close() ends', async t => {
  let tokenReads = 0;
  const { server, token } = await start(t, {});
  const slow = await createMcpHttpServer({
    createServer: () => { throw new Error('not reached'); },
    getToken: async () => { tokenReads++; await new Promise(r => setTimeout(r, 100)); return token; },
    port: 0,
  });
  const socket = connect(slow.port, '127.0.0.1');
  await new Promise<void>(resolve => socket.once('connect', () => resolve()));
  socket.write(`POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${slow.port}\r\nAuthorization: Bearer ${token}\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{"jsonrpc":`);
  for (let i = 0; i < 50 && tokenReads === 0; i++) await new Promise(r => setTimeout(r, 5));
  assert.equal(tokenReads, 1, 'the request reached the token read');
  socket.destroy();
  await new Promise(r => setTimeout(r, 200));
  const closed = await Promise.race([slow.close().then(() => 'closed'), new Promise(r => setTimeout(() => r('hung'), 2000))]);
  assert.equal(closed, 'closed', 'the cut-off request settled, so close() could finish');
  assert.equal(server.sessionCount(), 0);
});
