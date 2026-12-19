import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
// @ts-expect-error a plain .mjs module without types: the desktop app's own step that lists a folder's articles for the readers
import { syncWorkspace } from '../../editor/plain.mjs';

const server = path.resolve('src/server.ts');
const REPORTED = { layout: 'plain', vault: '/nonexistent/t5r/notes', drafts: '.bragi/runs', ledger: '.bragi/ledger', proposals: '.bragi/proposals', agent: 'claude', lang: 'ja' };

async function connect(t: { after: (fn: () => unknown) => void }, config: string, file?: string) {
  if (!file) {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'wle-mcp-missing-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    file = path.join(dir, 'bragi.config.json');
  }
  await writeFile(file, config);
  const env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => typeof e[1] === 'string' && !e[0].startsWith('BRAGI_')));
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(new StdioClientTransport({ command: 'node', args: [server], env: { ...env, BRAGI_CONFIG: file }, stderr: 'pipe' }));
  t.after(() => client.close());
  return client;
}
const call = async (client: Client, name: string, args: Record<string, unknown> = {}) => {
  const r = await client.callTool({ name, arguments: args }) as { isError?: boolean; content: { text: string }[] };
  return { isError: r.isError === true, text: r.content[0].text };
};

test('a settings file whose folder is gone answers every read with a readable error, and the server keeps running', async t => {
  const client = await connect(t, JSON.stringify(REPORTED));
  for (const [name, args] of [['list_drafts', {}], ['get_draft', { slug: 'a' }], ['get_context', { slug: 'a' }], ['list_drafts', {}]] as const) {
    const r = await call(client, name, args);
    assert.equal(r.isError, true, name);
    assert.match(r.text, /"notes"/, name);
    assert.match(r.text, /Bragi/, name);
    assert.doesNotMatch(r.text, /ENOENT|realpath|\n\s+at /, name);
  }
});

test('a settings file that is not JSON answers with a readable error', async t => {
  const client = await connect(t, '{"vault":');
  const r = await call(client, 'list_drafts');
  assert.equal(r.isError, true);
  assert.match(r.text, /not JSON/);
});

// Settings → open another place rewrites the settings file while an agent's MCP server is running. The server reads the
// file on every call, so the next answer is about the new place, with no restart, and nothing of the old one comes along.
test('after the settings file names another place, the same running server lists and explains the new place only', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'wle-mcp-switch-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const place = async (name: string, marker: string) => {
    const vault = path.join(dir, name);
    await mkdir(path.join(vault, '.bragi', 'ledger'), { recursive: true });
    await writeFile(path.join(vault, `${name}-article.md`), `# ${name} article\n\nText.\n`);
    await writeFile(path.join(vault, '.bragi', 'ledger', `D-2026-12-05-${name}.md`), `---\nid: D-2026-12-05-${name}\nscope: global\nkind: fact-policy\nstatus: active\ndecided_by: Sam\ndecided_at: 2026-12-05\nsource: written by hand\n---\n\n${marker}: state only the feelings the source gives.\n`);
    await syncWorkspace(vault);
    return { layout: 'plain', vault, drafts: '.bragi/runs', ledger: '.bragi/ledger', proposals: '.bragi/proposals', agent: 'claude', lang: 'ja' };
  };
  const a = await place('alpha', 'ALPHA-DECISION');
  const b = await place('beta', 'BETA-DECISION');
  const configFile = path.join(dir, 'bragi.config.json');
  const client = await connect(t, JSON.stringify(a), configFile);
  const slugs = async () => [...(await call(client, 'list_drafts')).text.matchAll(/"slug": "([^"]+)"/g)].map(m => m[1]);
  const before = await slugs();
  assert.equal(before.length, 1);
  const contextA = await call(client, 'get_context', { slug: before[0] });
  assert.equal(contextA.isError, false, contextA.text);
  assert.match(contextA.text, /ALPHA-DECISION/);
  await writeFile(configFile, JSON.stringify(b));
  const after = await slugs();
  assert.equal(after.length, 1);
  assert.notDeepEqual(after, before);
  const contextB = await call(client, 'get_context', { slug: after[0] });
  assert.equal(contextB.isError, false, contextB.text);
  assert.match(contextB.text, /BETA-DECISION/);
  assert.doesNotMatch(contextB.text, /ALPHA-DECISION/);
  assert.equal((await call(client, 'get_draft', { slug: before[0] })).isError, true, 'an article of the old place is not found');
  const oldSlugCtx = await call(client, 'get_context', { slug: before[0] });
  assert.equal(oldSlugCtx.isError, false, oldSlugCtx.text);
  assert.match(oldSlugCtx.text, /未登録原稿・事前コンテキスト/);
  assert.match(oldSlugCtx.text, /BETA-DECISION/);
  assert.doesNotMatch(oldSlugCtx.text, /ALPHA-DECISION/);
});
