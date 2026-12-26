import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';

const { windowChrome, initialWindowBounds, onboardingWindowBounds, onboardingWindowOptions } = createRequire(import.meta.url)('../window-chrome.cjs');
const root = new URL('../', import.meta.url);

test('macOS hides the frame and centres the traffic lights in the 38px titlebar', async () => {
  assert.deepEqual(windowChrome('darwin'), { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 13, y: 12 } });
  const tokens = await readFile(new URL('../editor/src/tokens.css', root), 'utf8');
  const px = name => Number(new RegExp(`\\n  ${name}:\\s*(\\d+)px;`).exec(tokens)[1]);
  const { x, y } = windowChrome('darwin').trafficLightPosition;
  // Measured on macOS 27: three 14px lights, 23px apart, starting at the given point.
  assert.equal(y + 14 / 2, px('--titlebar-h') / 2);
  assert.ok(px('--titlebar-lights') - (x + 23 * 2 + 14) >= 8, 'the bar starts clear of the lights');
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
  assert.ok(pkg.build.files.includes('window-bounds.cjs'));
});

const centred = (b, area) => {
  assert.ok(Math.abs((b.x - area.x) - (area.x + area.width - (b.x + b.width))) <= 1, 'horizontal gaps match');
  assert.ok(Math.abs((b.y - area.y) - (area.y + area.height - (b.y + b.height))) <= 1, 'vertical gaps match');
  assert.ok(b.x >= area.x && b.y >= area.y && b.x + b.width <= area.x + area.width && b.y + b.height <= area.y + area.height, 'inside the work area');
};

test('a small 1280×800 display (with menu bar and Dock) opens 86% wide and clamps height to 640, centred', () => {
  const area = { x: 0, y: 25, width: 1280, height: 730 };
  const b = initialWindowBounds(area);
  assert.deepEqual(b, { width: 1101, height: 640, x: 90, y: 70, minWidth: 780, minHeight: 580 });
  centred(b, area);
});

test('a 14" MacBook Pro (1512×982 logical, menu bar subtracted) opens at 86%×82% centred', () => {
  const area = { x: 0, y: 38, width: 1512, height: 944 };
  const b = initialWindowBounds(area);
  assert.deepEqual(b, { width: 1300, height: 774, x: 106, y: 123, minWidth: 780, minHeight: 580 });
  centred(b, area);
});

test('a 1440×900 MacBook (menu bar work area) opens at 86%×82% centred', () => {
  const area = { x: 0, y: 25, width: 1440, height: 875 };
  const b = initialWindowBounds(area);
  assert.deepEqual(b, { width: 1238, height: 718, x: 101, y: 104, minWidth: 780, minHeight: 580 });
  centred(b, area);
});

test('4K and QHD displays (2560×1440, 3840×2160) cap at 1540×1020, centred', () => {
  for (const area of [
    { x: 0, y: 25, width: 2560, height: 1415 },
    { x: 0, y: 25, width: 3840, height: 2135 },
  ]) {
    const b = initialWindowBounds(area);
    assert.equal(b.width, 1540);
    assert.equal(b.height, 1020);
    centred(b, area);
  }
  assert.deepEqual(initialWindowBounds({ x: 0, y: 25, width: 2560, height: 1415 }), { width: 1540, height: 1020, x: 510, y: 223, minWidth: 780, minHeight: 580 });
  assert.deepEqual(initialWindowBounds({ x: 0, y: 25, width: 3840, height: 2135 }), { width: 1540, height: 1020, x: 1150, y: 583, minWidth: 780, minHeight: 580 });
});

test('a secondary monitor at a negative or offset origin centres inside its own work area', () => {
  const left = { x: -1920, y: 0, width: 1920, height: 1080 };
  assert.deepEqual(initialWindowBounds(left), { width: 1540, height: 886, x: -1730, y: 97, minWidth: 780, minHeight: 580 });
  const above = { x: 1440, y: -1440, width: 2560, height: 1415 };
  const b = initialWindowBounds(above);
  assert.equal(b.width, 1540);
  assert.equal(b.height, 1020);
  assert.equal(b.x, 1440 + 510);
  centred(b, above);
});

test('a 1024×700 screen clamps default dimensions to 960×640 while fitting inside the work area', () => {
  const area = { x: 0, y: 0, width: 1024, height: 700 };
  const b = initialWindowBounds(area);
  assert.deepEqual(b, { width: 960, height: 640, x: 32, y: 30, minWidth: 780, minHeight: 580 });
  centred(b, area);
});

test('a display smaller than the default floor never overflows its work area', () => {
  const small = { x: 0, y: 0, width: 800, height: 600 };
  assert.deepEqual(initialWindowBounds(small), { width: 800, height: 600, x: 0, y: 0, minWidth: 780, minHeight: 580 });
  const tiny = { x: 0, y: 0, width: 640, height: 480 };
  assert.deepEqual(initialWindowBounds(tiny), { width: 640, height: 480, x: 0, y: 0, minWidth: 640, minHeight: 480 });
});

test('the main window restores or computes adaptive bounds and persists resize/move changes', async () => {
  const main = await readFile(new URL('main.cjs', root), 'utf8');
  assert.match(main, /resolveWindowBounds\(/);
  assert.match(main, /readWindowBounds\(/);
  assert.match(main, /trackWindowBounds\(/);
  assert.match(main, /screen\.getDisplayNearestPoint\(screen\.getCursorScreenPoint\(\)\)\.workArea/);
  assert.match(main, /screen\.getAllDisplays\(\)/);
  assert.doesNotMatch(main, /width: 1100/);
});

test('Direction A onboarding window is a 640×480 frameless fixed window centred on the active display', () => {
  const mbp14 = { x: 0, y: 38, width: 1512, height: 944 };
  const b = onboardingWindowBounds(mbp14);
  assert.deepEqual(b, { width: 640, height: 480, x: 436, y: 270 });
  centred(b, mbp14);

  const leftMonitor = { x: -1920, y: 0, width: 1920, height: 1080 };
  const lb = onboardingWindowBounds(leftMonitor);
  assert.deepEqual(lb, { width: 640, height: 480, x: -1280, y: 300 });
  centred(lb, leftMonitor);

  const tiny = { x: 0, y: 0, width: 500, height: 400 };
  assert.deepEqual(onboardingWindowBounds(tiny), { width: 500, height: 400, x: 0, y: 0 });

  const opts = onboardingWindowOptions(mbp14);
  assert.equal(opts.width, 640);
  assert.equal(opts.height, 480);
  assert.equal(opts.frame, false);
  assert.equal(opts.resizable, false);
  assert.equal(opts.maximizable, false);
  assert.equal(opts.fullscreenable, false);
  assert.equal(opts.backgroundColor, '#110E0B');
});

test('main.cjs launches onboarding window without tracking main bounds and swaps cleanly on finish', async () => {
  const main = await readFile(new URL('main.cjs', root), 'utf8');
  const preload = await readFile(new URL('preload.cjs', root), 'utf8');
  assert.match(main, /function createOnboardingWindow\(\)/);
  assert.match(main, /onboardingWindowOptions\(activeWorkArea\(\)\)/);
  assert.match(main, /ipcMain\.handle\('bragi:finish-onboarding'/);
  assert.match(main, /ipcMain\.handle\('bragi:close-window'/);
  assert.match(preload, /finishOnboarding:/);
  assert.match(preload, /closeWindow:/);
  // Ensure createOnboardingWindow does NOT call trackWindowBounds so saved main window bounds are preserved.
  const onboardingFn = main.slice(main.indexOf('function createOnboardingWindow()'), main.indexOf('function createWindow()'));
  assert.doesNotMatch(onboardingFn, /trackWindowBounds/);
});
