import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const src = path.resolve('src');

async function sources(): Promise<Array<{ file: string; text: string }>> {
  const files = (await readdir(src, { recursive: true, withFileTypes: true })).filter(e => e.isFile() && /\.(?:[cm]?[jt]s)$/.test(e.name));
  return Promise.all(files.map(async e => ({ file: path.relative(src, path.join(e.parentPath, e.name)), text: await readFile(path.join(e.parentPath, e.name), 'utf8') })));
}

test('the MCP server cannot reach a manuscript write: nothing under src names the adapter write or the adapter that has it', async () => {
  const all = await sources();
  assert.ok(all.some(s => s.file === 'tools.ts') && all.some(s => s.file === 'server.ts'), 'the scan sees the server sources');
  for (const { file, text } of all) {
    assert.doesNotMatch(text, /write_atomic|createLocalFsAdapter|local-fs-adapter|atomicReplaceFile|atomic-file|StructuredCopyAdapter|structured-copy/, file);
    for (const [, spec] of text.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g)) {
      assert.ok(!/^@wle\/store\/|packages\/store\/src/.test(spec), `${file} imports the store package only through its index: ${spec}`);
    }
  }
});

test('no tool of the real server adopts, rejects, retires, decides or writes the ledger, with or without a store', async t => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'wle-mcp-names-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => typeof e[1] === 'string' && !e[0].startsWith('BRAGI_')));
  for (const extra of [{ BRAGI_STORE_DIR: stateDir }, {}] as Array<Record<string, string>>) {
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(new StdioClientTransport({ command: 'node', args: [path.resolve('src/server.ts'), '--drafts-root', stateDir], env: { ...env, ...extra }, stderr: 'pipe' }));
    try {
      const names = (await client.listTools()).tools.map(x => x.name);
      assert.equal(names.length, 'BRAGI_STORE_DIR' in extra ? 18 : 7);
      for (const name of names) assert.doesNotMatch(name, /adopt|reject|retire|ledger|decide/, name);
    } finally { await client.close(); }
  }
});
