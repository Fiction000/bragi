// One scan reads the settings file once, however many articles and editor runs it finds.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { scanDrafts } from '../src/index.ts';

async function drafts(tmp: string, n: number) {
  const root = path.join(tmp, `drafts-${n}`);
  for (let i = 0; i < n; i++) {
    const run = path.join(root, `a${i}`, 'editor-run');
    await mkdir(run, { recursive: true });
    await writeFile(path.join(root, `a${i}`, 'brief.md'), `# brief ${i}\nTASK-${i}\n`);
    await writeFile(path.join(run, 'source.md'), `# A${i}\n\n【要確認】\n`);
    await writeFile(path.join(run, 'editor-targets.json'), JSON.stringify({ targets: [{ id: 'text', title: `A${i}`, source: 'source.md' }, { id: 'two', title: `B${i}`, source: 'source.md' }] }));
  }
  return root;
}

async function settingsReads(root: string, config: string) {
  const original = process.env;
  let reads = 0;
  process.env = new Proxy({ ...original, BRAGI_CONFIG: config }, { get(target, key) { if (key === 'BRAGI_CONFIG') reads++; return Reflect.get(target, key); } });
  try {
    const scan = await scanDrafts(root, { indexFile: null });
    return { reads, scan };
  } finally { process.env = original; }
}

test('scanDrafts reads the settings once, not once per article or editor target', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-settings-'));
  try {
    const config = path.join(tmp, 'config.json');
    await writeFile(config, JSON.stringify({ author: 'Writer A' }));
    const one = await settingsReads(await drafts(tmp, 1), config);
    const many = await settingsReads(await drafts(tmp, 12), config);
    assert.equal(many.scan.drafts.length, 12);
    assert.equal(many.reads, one.reads, `reads grow with the articles: ${one.reads} for 1, ${many.reads} for 12`);
    assert.equal(many.scan.author, 'Writer A');
  } finally { await rm(tmp, { recursive: true, force: true }); }
});
