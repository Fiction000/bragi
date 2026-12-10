import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const {
  WINDOW_BOUNDS_FILE,
  parseWindowBounds,
  fitsWithinWorkArea,
  resolveWindowBounds,
  readWindowBounds,
  writeWindowBounds,
  trackWindowBounds,
} = createRequire(import.meta.url)('../window-bounds.cjs');

const centred = (b, area) => {
  assert.ok(Math.abs((b.x - area.x) - (area.x + area.width - (b.x + b.width))) <= 1, 'horizontal gaps match');
  assert.ok(Math.abs((b.y - area.y) - (area.y + area.height - (b.y + b.height))) <= 1, 'vertical gaps match');
  assert.ok(fitsWithinWorkArea(b, area), 'inside the work area');
};

test('first launch with no saved bounds computes adaptive defaults across small, 14" MacBook Pro, and 4K displays', () => {
  const small = { x: 0, y: 25, width: 1280, height: 730 };
  const smallBounds = resolveWindowBounds({ savedBounds: null, activeWorkArea: small, workAreas: [small] });
  assert.deepEqual(smallBounds, { width: 1101, height: 640, x: 90, y: 70, minWidth: 780, minHeight: 580 });
  centred(smallBounds, small);

  const mbp14 = { x: 0, y: 38, width: 1512, height: 944 };
  const mbpBounds = resolveWindowBounds({ savedBounds: null, activeWorkArea: mbp14, workAreas: [mbp14] });
  assert.deepEqual(mbpBounds, { width: 1300, height: 774, x: 106, y: 123, minWidth: 780, minHeight: 580 });
  centred(mbpBounds, mbp14);

  const uhd = { x: 0, y: 25, width: 3840, height: 2135 };
  const uhdBounds = resolveWindowBounds({ savedBounds: null, activeWorkArea: uhd, workAreas: [uhd] });
  assert.deepEqual(uhdBounds, { width: 1540, height: 1020, x: 1150, y: 583, minWidth: 780, minHeight: 580 });
  centred(uhdBounds, uhd);
});

test('valid saved bounds inside a connected display workArea are restored verbatim, including multi-monitor origins', () => {
  const primary = { x: 0, y: 38, width: 1512, height: 944 };
  const left = { x: -1920, y: 25, width: 1920, height: 1055 };
  const right = { x: 1512, y: 25, width: 2560, height: 1415 };

  const onPrimary = { x: 40, y: 60, width: 820, height: 610 };
  assert.deepEqual(
    resolveWindowBounds({ savedBounds: onPrimary, activeWorkArea: primary, workAreas: [primary] }),
    { x: 40, y: 60, width: 820, height: 610, minWidth: 780, minHeight: 580 },
  );

  const onLeft = { x: -1720, y: 95, width: 1420, height: 860 };
  assert.deepEqual(
    resolveWindowBounds({ savedBounds: onLeft, activeWorkArea: primary, workAreas: [primary, left, right] }),
    { x: -1720, y: 95, width: 1420, height: 860, minWidth: 780, minHeight: 580 },
  );

  const onRight = { x: 1700, y: 120, width: 1800, height: 1100 };
  assert.deepEqual(
    resolveWindowBounds({ savedBounds: onRight, activeWorkArea: primary, workAreas: [primary, left, right] }),
    { x: 1700, y: 120, width: 1800, height: 1100, minWidth: 780, minHeight: 580 },
  );
});

test('off-screen saved bounds from a detached external monitor are clamped and recentered into the active workArea', () => {
  const mbp14 = { x: 0, y: 38, width: 1512, height: 944 };

  // Detached monitor at x=2600, saved size still fits the laptop screen.
  const detached = { x: 2600, y: 120, width: 1200, height: 800 };
  const recentered = resolveWindowBounds({ savedBounds: detached, activeWorkArea: mbp14, workAreas: [mbp14] });
  assert.deepEqual(recentered, { width: 1200, height: 800, x: 156, y: 110, minWidth: 780, minHeight: 580 });
  centred(recentered, mbp14);

  // Detached 4K monitor with oversized saved frame.
  const detachedOversized = { x: 2600, y: 100, width: 2200, height: 1300 };
  const clamped = resolveWindowBounds({ savedBounds: detachedOversized, activeWorkArea: mbp14, workAreas: [mbp14] });
  assert.deepEqual(clamped, { width: 1512, height: 944, x: 0, y: 38, minWidth: 780, minHeight: 580 });
  centred(clamped, mbp14);
});

test('partially clipped or oversized saved bounds on a remaining display clamp and recenter onto the overlapping display', () => {
  const primary = { x: 0, y: 38, width: 1512, height: 944 };
  const secondary = { x: 1512, y: 25, width: 1280, height: 730 };

  // Clipped past the right edge of primary.
  const rightClipped = resolveWindowBounds({
    savedBounds: { x: 700, y: 100, width: 1200, height: 700 },
    activeWorkArea: primary,
    workAreas: [primary],
  });
  assert.deepEqual(rightClipped, { width: 1200, height: 700, x: 156, y: 160, minWidth: 780, minHeight: 580 });
  centred(rightClipped, primary);

  // Clipped under the menu bar (y < workArea.y).
  const topClipped = resolveWindowBounds({
    savedBounds: { x: 100, y: 0, width: 1200, height: 700 },
    activeWorkArea: primary,
    workAreas: [primary],
  });
  assert.deepEqual(topClipped, { width: 1200, height: 700, x: 156, y: 160, minWidth: 780, minHeight: 580 });
  centred(topClipped, primary);

  // Clipped past left or bottom edges of primary.
  const leftClipped = resolveWindowBounds({
    savedBounds: { x: -40, y: 100, width: 1200, height: 700 },
    activeWorkArea: primary,
    workAreas: [primary],
  });
  assert.deepEqual(leftClipped, { width: 1200, height: 700, x: 156, y: 160, minWidth: 780, minHeight: 580 });
  centred(leftClipped, primary);

  const bottomClipped = resolveWindowBounds({
    savedBounds: { x: 100, y: 340, width: 1200, height: 700 },
    activeWorkArea: primary,
    workAreas: [primary],
  });
  assert.deepEqual(bottomClipped, { width: 1200, height: 700, x: 156, y: 160, minWidth: 780, minHeight: 580 });
  centred(bottomClipped, primary);

  // Resolution shrank on secondary while pointer is on primary: clamp and recenter onto secondary.
  const shrankOnSecondary = resolveWindowBounds({
    savedBounds: { x: 1600, y: 60, width: 1600, height: 900 },
    activeWorkArea: primary,
    workAreas: [primary, secondary],
  });
  assert.deepEqual(shrankOnSecondary, { width: 1280, height: 730, x: 1512, y: 25, minWidth: 780, minHeight: 580 });
  centred(shrankOnSecondary, secondary);
});

test('saved bounds smaller than the minimum size clamp up and recenter safely inside the display', () => {
  const mbp14 = { x: 0, y: 38, width: 1512, height: 944 };
  const resolved = resolveWindowBounds({
    savedBounds: { x: 1300, y: 800, width: 200, height: 150 },
    activeWorkArea: mbp14,
    workAreas: [mbp14],
  });
  assert.deepEqual(resolved, { width: 780, height: 580, x: 366, y: 220, minWidth: 780, minHeight: 580 });
  centred(resolved, mbp14);
});

test('corrupted or missing saved bounds gracefully fall back to the adaptive default', () => {
  const mbp14 = { x: 0, y: 38, width: 1512, height: 944 };
  const expected = { width: 1300, height: 774, x: 106, y: 123, minWidth: 780, minHeight: 580 };

  const invalidSamples = [
    undefined,
    null,
    'bounds',
    42,
    [],
    {},
    { x: 100, y: 100, width: 1200 },
    { x: '100', y: 100, width: 1200, height: 800 },
    { x: NaN, y: 100, width: 1200, height: 800 },
    { x: 100, y: Infinity, width: 1200, height: 800 },
    { x: 100, y: 100, width: 0, height: 800 },
    { x: 100, y: 100, width: 1200, height: -50 },
  ];

  for (const sample of invalidSamples) {
    assert.equal(parseWindowBounds(sample), null, `parse rejects ${JSON.stringify(sample)}`);
    assert.deepEqual(
      resolveWindowBounds({ savedBounds: sample, activeWorkArea: mbp14, workAreas: [mbp14] }),
      expected,
      `resolve falls back for ${JSON.stringify(sample)}`,
    );
  }

  // Invalid activeWorkArea falls back to FALLBACK_WORK_AREA (1440×900).
  assert.deepEqual(
    resolveWindowBounds({ savedBounds: null, activeWorkArea: { x: 0, y: 0, width: 0, height: 0 }, workAreas: [] }),
    { width: 1238, height: 738, x: 101, y: 81, minWidth: 780, minHeight: 580 },
  );
});

test('readWindowBounds is side-effect free on missing or corrupted files and round-trips atomic writes', async t => {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-window-bounds-')));
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const missingDir = path.join(tmp, 'does-not-exist');
  const missingFile = path.join(missingDir, WINDOW_BOUNDS_FILE);
  assert.equal(readWindowBounds(missingFile), null);
  await assert.rejects(stat(missingDir), { code: 'ENOENT' }, 'read must not create directories');

  const file = path.join(tmp, 'nested', WINDOW_BOUNDS_FILE);
  assert.equal(writeWindowBounds(file, { x: 120.4, y: 80.6, width: 1180.2, height: 760.8 }), true);
  assert.deepEqual(readWindowBounds(file), { x: 120, y: 81, width: 1180, height: 761 });
  assert.deepEqual(await readdir(path.dirname(file)), [WINDOW_BOUNDS_FILE], 'no leftover temp files');

  assert.equal(writeWindowBounds(file, { x: 0, y: 0, width: -10, height: 700 }), false);
  assert.deepEqual(readWindowBounds(file), { x: 120, y: 81, width: 1180, height: 761 }, 'invalid write keeps previous bounds');

  for (const broken of ['{"x":', '[]', 'null', '{"x":0,"y":0,"width":0,"height":700}']) {
    await writeFile(file, broken);
    assert.equal(readWindowBounds(file), null, `corrupted content rejected: ${broken}`);
  }
});

function createFakeWindow(initial) {
  const emitter = new EventEmitter();
  let bounds = { ...initial };
  let minimized = false;
  let fullScreen = false;
  let destroyed = false;
  return Object.assign(emitter, {
    setBounds(next) { bounds = { ...next }; },
    setMinimized(flag) { minimized = flag; },
    setFullScreen(flag) { fullScreen = flag; },
    setDestroyed(flag) { destroyed = flag; },
    getNormalBounds: () => ({ ...bounds }),
    isMinimized: () => minimized,
    isFullScreen: () => fullScreen,
    isDestroyed: () => destroyed,
  });
}

test('trackWindowBounds debounces rapid resize/move events, flushes on close, and ignores unmodified/minimized/fullscreen states', async t => {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-track-bounds-')));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const file = path.join(tmp, WINDOW_BOUNDS_FILE);
  const initial = { x: 106, y: 123, width: 1300, height: 774 };

  // Closing without moving or resizing writes nothing so first-launch adaptive sizing remains active.
  const untouched = createFakeWindow(initial);
  trackWindowBounds(untouched, { file, initialBounds: initial, debounceMs: 25 });
  untouched.emit('resize');
  untouched.emit('close');
  assert.equal(readWindowBounds(file), null);

  // Rapid resize/move coalesces into one debounced write.
  const win = createFakeWindow(initial);
  const writes = [];
  trackWindowBounds(win, {
    file,
    initialBounds: initial,
    debounceMs: 30,
    write: (target, next) => {
      writes.push(next);
      return writeWindowBounds(target, next);
    },
  });

  win.setBounds({ x: 110, y: 123, width: 1250, height: 760 });
  win.emit('resize');
  win.setBounds({ x: 140, y: 110, width: 1220, height: 740 });
  win.emit('move');
  assert.equal(writes.length, 0, 'debounced before timer fires');

  await new Promise(resolve => setTimeout(resolve, 70));
  assert.equal(writes.length, 1);
  assert.deepEqual(readWindowBounds(file), { x: 140, y: 110, width: 1220, height: 740 });

  // Minimized and fullscreen changes must not overwrite saved normal bounds.
  win.setMinimized(true);
  win.setBounds({ x: -32000, y: -32000, width: 160, height: 28 });
  win.emit('move');
  win.setMinimized(false);
  win.setFullScreen(true);
  win.setBounds({ x: 0, y: 0, width: 1512, height: 982 });
  win.emit('resize');
  await new Promise(resolve => setTimeout(resolve, 70));
  assert.equal(writes.length, 1);
  assert.deepEqual(readWindowBounds(file), { x: 140, y: 110, width: 1220, height: 740 });

  // A resize followed immediately by close flushes before the debounce timer fires.
  win.setFullScreen(false);
  win.setBounds({ x: 200, y: 90, width: 1160, height: 710 });
  win.emit('resize');
  win.emit('close');
  assert.equal(writes.length, 2);
  assert.deepEqual(readWindowBounds(file), { x: 200, y: 90, width: 1160, height: 710 });

  // No late duplicate write after close cancelled the timer.
  await new Promise(resolve => setTimeout(resolve, 70));
  assert.equal(writes.length, 2);
});
