import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';

const { windowChrome, initialWindowBounds } = createRequire(import.meta.url)('../window-chrome.cjs');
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

const centred = (b, area) => {
  assert.ok(Math.abs((b.x - area.x) - (area.x + area.width - (b.x + b.width))) <= 1, 'horizontal gaps match');
  assert.ok(Math.abs((b.y - area.y) - (area.y + area.height - (b.y + b.height))) <= 1, 'vertical gaps match');
  assert.ok(b.x >= area.x && b.y >= area.y && b.x + b.width <= area.x + area.width && b.y + b.height <= area.y + area.height, 'inside the work area');
};

test('a 1440×900 MacBook (menu bar work area) opens 1180 wide, 86% tall, centred', () => {
  const area = { x: 0, y: 25, width: 1440, height: 875 };
  const b = initialWindowBounds(area);
  assert.deepEqual(b, { width: 1180, height: 752, x: 130, y: 87, minWidth: 780, minHeight: 580 });
  centred(b, area);
});

test('1920×1080 and 2560×1440 displays cap at 1180×780, centred', () => {
  for (const area of [{ x: 0, y: 0, width: 1920, height: 1080 }, { x: 0, y: 25, width: 2560, height: 1415 }]) {
    const b = initialWindowBounds(area);
    assert.equal(b.width, 1180);
    assert.equal(b.height, 780);
    centred(b, area);
  }
  assert.deepEqual(initialWindowBounds({ x: 0, y: 0, width: 1920, height: 1080 }), { width: 1180, height: 780, x: 370, y: 150, minWidth: 780, minHeight: 580 });
});

test('a secondary monitor at a negative or offset origin centres inside its own work area', () => {
  const left = { x: -1920, y: 0, width: 1920, height: 1080 };
  assert.deepEqual(initialWindowBounds(left), { width: 1180, height: 780, x: -1550, y: 150, minWidth: 780, minHeight: 580 });
  const above = { x: 1440, y: -1440, width: 2560, height: 1415 };
  const b = initialWindowBounds(above);
  assert.equal(b.x, 1440 + 690);
  centred(b, above);
});

test('a small 1024×700 screen shrinks to 86% but keeps the minimum size', () => {
  const area = { x: 0, y: 0, width: 1024, height: 700 };
  const b = initialWindowBounds(area);
  assert.deepEqual(b, { width: 880, height: 602, x: 72, y: 49, minWidth: 780, minHeight: 580 });
  centred(b, area);
});

test('a display smaller than the minimum fills it rather than overflowing', () => {
  const area = { x: 0, y: 0, width: 640, height: 480 };
  assert.deepEqual(initialWindowBounds(area), { width: 640, height: 480, x: 0, y: 0, minWidth: 640, minHeight: 480 });
});

test('the main window opens at the centred bounds of the display under the pointer', async () => {
  const main = await readFile(new URL('main.cjs', root), 'utf8');
  assert.match(main, /\.\.\.initialWindowBounds\(activeWorkArea\(\)\)/);
  assert.match(main, /screen\.getDisplayNearestPoint\(screen\.getCursorScreenPoint\(\)\)\.workArea/);
  assert.doesNotMatch(main, /width: 1100/);
});
