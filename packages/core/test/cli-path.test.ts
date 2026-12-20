import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { enrichedPath, findCli } from '../src/cli-path.ts';

test('Windows honors an explicit extensionless binary path before trying suffixes', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'bragi-explicit-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const file = path.join(home, 'custom-agent');
  await writeFile(file + '.exe', '');
  assert.equal(await findCli(file, { platform: 'win32' }), file + '.exe');
  await writeFile(file, '');
  assert.equal(await findCli(file, { platform: 'win32' }), file);
});

test('Windows Path includes user npm and local installs without duplicates', async () => {
  const home = 'C:\\Users\\Writer';
  const env = { USERPROFILE: home, Path: 'C:\\Tools;c:\\tools', APPDATA: 'D:\\Roaming' };
  const dirs = (await enrichedPath({ platform: 'win32', env })).split(';');
  assert.deepEqual(dirs.slice(0, 2), ['C:\\Tools', home + '\\.local\\bin']);
  assert.ok(dirs.includes('D:\\Roaming\\npm'));
  assert.ok(dirs.includes(home + '\\AppData\\Local\\Programs\\nodejs'));
});

test('a Finder launch finds version-manager bins, ignores relative paths and prefers inherited commands', { skip: process.platform === 'win32' }, async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'bragi-path-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = { HOME: home, PATH: '.::/usr/bin:/bin' };
  for (const dir of ['.nvm/versions/node/v22.18.0/bin', '.local/share/fnm/node-versions/v24.1.0/installation/bin', '.nodenv/versions/22.5.1/bin']) {
    await mkdir(path.join(home, dir), { recursive: true });
    const name = 'tool' + dir.length;
    const file = path.join(home, dir, name);
    await symlink(process.execPath, file);
    assert.equal(await findCli(name, { env, systemDirs: [] }), file);
  }
  const dirs = (await enrichedPath({ env, systemDirs: [] })).split(':');
  assert.deepEqual(dirs.slice(0, 2), ['/usr/bin', '/bin']);
  assert.ok(!dirs.includes('') && !dirs.includes('.'));
});

test('the login PATH is framed, cached and bounded even when a profile hangs', { skip: process.platform !== 'darwin' }, async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'bragi-login-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = { HOME: home, SHELL: '/bin/zsh', PATH: '/usr/bin:/bin' };
  const source = new URL('../src/cli-path.ts', import.meta.url).href;
  const run = () => promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
    import { enrichedPath } from '${source}';
    const a = await enrichedPath(), b = await enrichedPath();
    console.log(a === b, a.split(':').includes('/login/bin'), a.includes('banner'));
  `], { env, cwd: home, timeout: 5000 });
  await writeFile(path.join(home, '.zprofile'), 'echo banner\nexport PATH=/login/bin:$PATH\necho once >> calls\n');
  assert.equal((await run()).stdout.trim(), 'true true false');
  assert.equal(await readFile(path.join(home, 'calls'), 'utf8'), 'once\n');
  await writeFile(path.join(home, '.zprofile'), 'exec /bin/sleep 15\n');
  assert.equal((await run()).stdout.trim(), 'true false false');
});

test('a failed login probe is retried and a successful result is cached', { skip: process.platform !== 'darwin' }, async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'bragi-retry-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await writeFile(path.join(home, '.zprofile'), 'if [[ ! -f tried ]]; then touch tried; exit 1; fi\nexport PATH=/retry/bin:$PATH\n');
  const code = "import { enrichedPath } from " + JSON.stringify(new URL('../src/cli-path.ts', import.meta.url).href)
    + "; for (let i=0;i<2;i++) console.log((await enrichedPath()).includes('/retry/bin'));";
  const result = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', code], {
    env: { HOME: home, SHELL: '/bin/zsh', PATH: '/usr/bin:/bin' }, cwd: home, timeout: 10000,
  });
  assert.equal(result.stdout.trim(), 'false\ntrue');
});

test('desktop child environment has one canonical Windows PATH', async () => {
  const cli = await import('../src/cli-path.ts');
  const env = await cli.desktopServerEnv({ platform: 'win32', env: { USERPROFILE: 'C:\\User', Path: 'C:\\Tools', PaTh: 'old', OTHER: 'keep' } });
  assert.deepEqual(Object.keys(env).filter(k => k.toUpperCase() === 'PATH'), ['PATH']);
  assert.equal(env.PATH.split(';')[0], 'C:\\Tools');
  assert.equal(env.OTHER, 'keep');
  assert.equal(env.BRAGI_DESKTOP_PATH_READY, '1');
});

for (const failure of ['exit 1', 'exec /bin/sleep 15']) {
  test('desktop lets the embedded server retry a failed login probe: ' + failure, { skip: process.platform !== 'darwin' }, async t => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'bragi-desktop-login-'));
    t.after(() => rm(home, { recursive: true, force: true }));
    const profile = path.join(home, '.zprofile');
    const source = JSON.stringify(new URL('../src/cli-path.ts', import.meta.url).href);
    const launch = async (env: NodeJS.ProcessEnv) => {
      const code = 'import { desktopServerEnv } from ' + source + '; console.log(JSON.stringify(await desktopServerEnv()));';
      const result = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', code], { env, cwd: home, timeout: 10000 });
      return JSON.parse(result.stdout) as NodeJS.ProcessEnv;
    };
    await writeFile(profile, failure + '\n');
    const parent = await launch({ HOME: home, SHELL: '/bin/zsh', PATH: '/usr/bin:/bin' });
    assert.equal(parent.BRAGI_DESKTOP_PATH_READY, undefined);
    assert.ok(parent.PATH?.includes(path.join(home, '.local/bin')));
    await writeFile(profile, 'export PATH=/retry/bin:$PATH\n');
    const child = await launch(parent);
    assert.equal(child.BRAGI_DESKTOP_PATH_READY, '1');
    assert.ok(child.PATH?.split(':').includes('/retry/bin'));
    await writeFile(profile, 'touch unexpected\n');
    await launch(child);
    await assert.rejects(readFile(path.join(home, 'unexpected')), { code: 'ENOENT' });
  });
}
