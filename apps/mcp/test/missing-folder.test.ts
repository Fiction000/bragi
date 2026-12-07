import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const server = path.resolve('src/server.ts');
const REPORTED = { layout: 'plain', vault: '/nonexistent/t5r/notes', drafts: '.bragi/runs', ledger: '.bragi/ledger', proposals: '.bragi/proposals', agent: 'claude', lang: 'ja' };

async function connect(t: { after: (fn: () => unknown) => void }, config: string) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'wle-mcp-missing-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'bragi.config.json');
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
