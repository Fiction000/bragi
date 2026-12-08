// "Show in Finder" opens the writing folder the settings file names when it is pressed. Settings → open another place rewrites
// that file while the app runs, so the button must follow it: never the folder the app started with.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const { savedPlace } = createRequire(import.meta.url)('../saved-place.cjs');
const root = new URL('../', import.meta.url);

test('the folder is read from the settings file each time, so a place opened from Settings is the one shown', async t => {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-saved-place-')));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const configFile = path.join(tmp, 'bragi.config.json');
  const [a, b] = [path.join(tmp, 'a'), path.join(tmp, 'b')];
  await mkdir(a); await mkdir(b);
  const settings = { layout: 'plain', drafts: '.bragi/runs', ledger: '.bragi/ledger', proposals: '.bragi/proposals', agent: 'anthropic', lang: 'en' };
  await writeFile(configFile, JSON.stringify({ ...settings, vault: a }));
  assert.equal(savedPlace(configFile), a);
  await writeFile(configFile, JSON.stringify({ ...settings, vault: b }));
  assert.equal(savedPlace(configFile), b);
  await rm(b, { recursive: true });
  assert.equal(savedPlace(configFile), null, 'a folder that is gone is not opened');
  for (const broken of ['{"vault":', JSON.stringify({ vault: 'relative/b' }), JSON.stringify({ vault: 3 }), '[]']) {
    await writeFile(configFile, broken);
    assert.equal(savedPlace(configFile), null, broken);
  }
  assert.equal(savedPlace(path.join(tmp, 'missing.json')), null);
});

test('main opens the saved place through savedPlace, and the package ships the module', async () => {
  const main = await readFile(new URL('main.cjs', root), 'utf8');
  assert.match(main, /require\('\.\/saved-place\.cjs'\)/);
  assert.match(main, /ipcMain\.handle\('bragi:reveal-workspace',[\s\S]*?const vault = savedPlace\(/);
  const pkg = JSON.parse(await readFile(new URL('package.json', root), 'utf8'));
  assert.ok(pkg.build.files.includes('saved-place.cjs'));
});
