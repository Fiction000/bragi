import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';

const { windowChrome } = createRequire(import.meta.url)('../window-chrome.cjs');
const root = new URL('../', import.meta.url);

test('macOS hides the frame and centres the traffic lights in the 60px masthead', () => {
  assert.deepEqual(windowChrome('darwin'), { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 16, y: 22 } });
});

test('other platforms keep their native frame', () => {
  assert.deepEqual(windowChrome('win32'), {});
  assert.deepEqual(windowChrome('linux'), {});
});

test('the main window applies the chrome for the running platform', async () => {
  const main = await readFile(new URL('main.cjs', root), 'utf8');
  assert.match(main, /\.\.\.windowChrome\(process\.platform\)/);
});

test('the preload flags the platform on <html> and ships in the package files', async () => {
  const preload = await readFile(new URL('preload.cjs', root), 'utf8');
  assert.match(preload, /dataset\.desktopPlatform\s*=\s*process\.platform/);
  const pkg = JSON.parse(await readFile(new URL('package.json', root), 'utf8'));
  assert.ok(pkg.build.files.includes('window-chrome.cjs'));
});
