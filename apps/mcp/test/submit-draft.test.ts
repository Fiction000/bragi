import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createDecision } from '@wle/core';
import { openStore } from '@wle/store';
import { createMcpHttpServer } from '../src/http.ts';
import { createBragiMcpServer } from '../src/server.ts';
import { createStoreAccess } from '../src/store-access.ts';
import { ensureMcpToken, readMcpToken } from '../src/token.ts';

const WORKSPACE_KEY = 'c'.repeat(32);

type ToolResult = { isError?: boolean; content: Array<{ type: string; text: string }>; structuredContent?: Record<string, unknown> };

async function setup(t: TestContext) {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'wle-mcp-submit-')));
  const closers: Array<() => unknown> = [];
  t.after(async () => {
    for (const close of closers.reverse()) await close();
    await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  const drafts = path.join(dir, 'drafts');
  const ledger = path.join(dir, 'ledger');
  const stateDir = path.join(dir, 'state');
  await mkdir(drafts, { recursive: true });
  await mkdir(ledger, { recursive: true });
  await createDecision(ledger, {
    id: 'D-2026-12-12-submit-rule',
    scope: 'medium',
    medium: 'newsletter',
    draft: null,
    kind: 'phrasing',
    status: 'active',
    decided_by: '著者',
    decided_at: '2026-12-12',
    source: 'synthetic',
    check: { type: 'none' },
    body: 'ニュースレターでは余計な感嘆符を使わない。',
  });
  return { dir, drafts, ledger, stateDir, closers };
}

async function connectStdio(t: TestContext, closers: Array<() => unknown>, args: string[], extraEnv: Record<string, string>) {
  const baseEnv = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => typeof e[1] === 'string' && !e[0].startsWith('BRAGI_')));
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(new StdioClientTransport({
    command: 'node',
    args: [path.resolve('src/server.ts'), ...args],
    env: { ...baseEnv, ...extraEnv },
    stderr: 'pipe',
  }));
  closers.push(() => client.close());
  return client;
}

test('submit_draft over stdio works WITHOUT a store, is visible in list_drafts/get_context, and protects uncommitted edits', async t => {
  const w = await setup(t);
  const client = await connectStdio(t, w.closers, ['--drafts-root', w.drafts, '--ledger', w.ledger], { BRAGI_EDITOR_URL: 'https://editor.example.com' });

  const listedTools = (await client.listTools()).tools;
  assert.equal(listedTools.length, 7);
  assert.ok(listedTools.some((x) => x.name === 'submit_draft'));

  const submitted = (await client.callTool({
    name: 'submit_draft',
    arguments: {
      slug: 'mcp-no-store-post',
      content: '# サンプル記事\n\n静かな冒頭。\n',
      channel: 'newsletter',
      review_report: { markdown: 'status: ok\n\n問題なし。\n' },
      idempotency_key: 'mcp-submit-0001',
    },
  })) as ToolResult;
  assert.ok(!submitted.isError, submitted.content[0].text);
  const body = submitted.structuredContent!;
  assert.equal(body.created, true);
  assert.equal(body.slug, 'mcp-no-store-post');
  assert.equal(body.medium, 'newsletter');
  assert.equal(body.run_name, 'editor-run-v1');
  assert.match(String(body.editor_url), /^https:\/\/editor\.example\.com\/r\/[A-Za-z0-9_-]+\/$/);
  assert.deepEqual(JSON.parse(submitted.content[0].text), body);

  // Immediately visible to list_drafts and get_context.
  const draftsRes = (await client.callTool({ name: 'list_drafts', arguments: {} })) as ToolResult;
  const draftsJson = JSON.parse(draftsRes.content[0].text);
  assert.ok(draftsJson.drafts.some((d: { slug: string; stage: string }) => d.slug === 'mcp-no-store-post' && d.stage === 'awaiting-confirm'));

  const ctxRes = (await client.callTool({ name: 'get_context', arguments: { slug: 'mcp-no-store-post' } })) as ToolResult;
  assert.match(ctxRes.content[0].text, /ニュースレターでは余計な感嘆符を使わない/);

  // Idempotent replay returns created: false.
  const replay = (await client.callTool({
    name: 'submit_draft',
    arguments: {
      slug: 'mcp-no-store-post',
      content: '# サンプル記事\n\n静かな冒頭。\n',
      channel: 'newsletter',
      review_report: { markdown: 'status: ok\n\n問題なし。\n' },
      idempotency_key: 'mcp-submit-0001',
    },
  })) as ToolResult;
  assert.equal(replay.structuredContent?.created, false);
  assert.equal(replay.structuredContent?.run_key, body.run_key);

  // Uncommitted nat-final.md triggers UNCOMMITTED_EDITS_EXIST.
  const edDir = path.join(w.drafts, 'mcp-no-store-post', 'editor-run-v1', '05_final', 'editor', 'main');
  await mkdir(edDir, { recursive: true });
  await writeFile(path.join(edDir, 'nat-final.md'), '# サンプル記事\n\n著者の途中編集。\n');

  const refused = (await client.callTool({
    name: 'submit_draft',
    arguments: { slug: 'mcp-no-store-post', content: '# サンプル記事 v2\n\n更新。\n' },
  })) as ToolResult;
  assert.equal(refused.isError, true);
  assert.equal(refused.structuredContent, undefined);
  const err = JSON.parse(refused.content[0].text).error;
  assert.equal(err.code, 'UNCOMMITTED_EDITS_EXIST');
  assert.equal(err.active_run_key, body.run_key);
  assert.equal(await readFile(path.join(edDir, 'nat-final.md'), 'utf8'), '# サンプル記事\n\n著者の途中編集。\n');
});

test('submit_draft over stdio WITH store AND over Streamable HTTP', async t => {
  const w = await setup(t);
  const store = openStore({ stateDir: w.stateDir, workspaceKey: WORKSPACE_KEY });
  store.close();

  // Stdio with store exposes 18 tools including submit_draft.
  const stdioClient = await connectStdio(
    t,
    w.closers,
    ['--drafts-root', w.drafts, '--ledger', w.ledger],
    { BRAGI_STORE_DIR: w.stateDir, BRAGI_WORKSPACE_KEY: WORKSPACE_KEY, BRAGI_EDITOR_URL: 'http://127.0.0.1:4327' },
  );
  assert.equal((await stdioClient.listTools()).tools.length, 18);
  const stdioSubmit = (await stdioClient.callTool({
    name: 'submit_draft',
    arguments: { slug: 'with-store-stdio', content: '# Store Stdio\n\nBody.\n' },
  })) as ToolResult;
  assert.ok(!stdioSubmit.isError, stdioSubmit.content[0].text);
  assert.equal(stdioSubmit.structuredContent?.run_name, 'editor-run-v1');

  // Multibyte Japanese content/report whose UTF-16 length is below limit but UTF-8 byte length exceeds limit is rejected by Zod schema.
  const tooBigContent = (await stdioClient.callTool({
    name: 'submit_draft',
    arguments: { slug: 'multibyte-big-body', content: 'あ'.repeat(700_000) },
  })) as ToolResult;
  assert.equal(tooBigContent.isError, true);
  assert.match(tooBigContent.content[0].text, /UTF-8 bytes/i);

  const tooBigReport = (await stdioClient.callTool({
    name: 'submit_draft',
    arguments: { slug: 'multibyte-big-report', content: '# Ok\n', review_report: { markdown: 'あ'.repeat(700_000) } },
  })) as ToolResult;
  assert.equal(tooBigReport.isError, true);
  assert.match(tooBigReport.content[0].text, /UTF-8 bytes/i);

  // Streamable HTTP transport.
  const tokenPath = path.join(w.dir, 'mcp', 'token');
  const token = await ensureMcpToken(tokenPath);
  const access = createStoreAccess({ env: { BRAGI_STORE_DIR: w.stateDir, BRAGI_WORKSPACE_KEY: WORKSPACE_KEY }, draftsRoot: w.drafts });
  w.closers.push(() => access.close());
  const httpServer = await createMcpHttpServer({
    createServer: () => createBragiMcpServer({ options: { draftsRoot: w.drafts, ledgerDir: w.ledger }, store: access }),
    getToken: () => readMcpToken(tokenPath),
    port: 0,
  });
  w.closers.push(() => httpServer.close());

  const httpClient = new Client({ name: 'test-http', version: '0' });
  const transport = new StreamableHTTPClientTransport(new URL(httpServer.url), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  await httpClient.connect(transport);
  w.closers.push(async () => { await transport.terminateSession().catch(() => {}); await httpClient.close(); });

  const httpSubmit = (await httpClient.callTool({
    name: 'submit_draft',
    arguments: { slug: 'with-store-http', content: '# Store HTTP\n\nBody.\n', medium: 'blog' },
  })) as ToolResult;
  assert.ok(!httpSubmit.isError, httpSubmit.content[0].text);
  assert.equal(httpSubmit.structuredContent?.created, true);
  assert.equal(httpSubmit.structuredContent?.slug, 'with-store-http');
  assert.equal(httpSubmit.structuredContent?.medium, 'blog');
});
