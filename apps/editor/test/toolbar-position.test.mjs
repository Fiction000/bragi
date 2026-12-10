import test from 'node:test';
import assert from 'node:assert/strict';
import { computeSelectionToolbarPosition } from '../src/toolbar-position.mjs';

function renderedBox(pos, width, height) {
  const left = pos.left - width / 2;
  const top = pos.placement === 'above' ? pos.top - height : pos.top;
  return { left, right: left + width, top, bottom: top + height };
}

test('clamps horizontal center to [halfWidth + 8, viewportWidth - halfWidth - 8] at 390px', () => {
  const leftEdge = computeSelectionToolbarPosition({
    anchorX: 24,
    anchorTop: 300,
    anchorBottom: 328,
    toolbarWidth: 300,
    toolbarHeight: 44,
    viewportWidth: 390,
    viewportHeight: 844,
    safeTop: 68,
  });
  const leftBox = renderedBox(leftEdge, 300, 44);
  assert.equal(leftEdge.left, 158);
  assert.equal(leftBox.left, 8);
  assert.equal(leftBox.right, 308);
  assert.equal(leftEdge.placement, 'above');

  const rightEdge = computeSelectionToolbarPosition({
    anchorX: 372,
    anchorTop: 300,
    anchorBottom: 328,
    toolbarWidth: 300,
    toolbarHeight: 44,
    viewportWidth: 390,
    viewportHeight: 844,
    safeTop: 68,
  });
  const rightBox = renderedBox(rightEdge, 300, 44);
  assert.equal(rightEdge.left, 232);
  assert.equal(rightBox.left, 82);
  assert.equal(rightBox.right, 382);
});

test('keeps toolbar centered inside [8, viewportWidth - 8] when toolbar width reaches viewportWidth - 16', () => {
  const pos = computeSelectionToolbarPosition({
    anchorX: 16,
    anchorTop: 300,
    anchorBottom: 328,
    toolbarWidth: 300,
    toolbarHeight: 80,
    viewportWidth: 280,
    viewportHeight: 844,
    safeTop: 68,
  });
  assert.equal(pos.left, 140);
  const clampedWidth = 280 - 16;
  const box = renderedBox(pos, clampedWidth, 80);
  assert.equal(box.left, 8);
  assert.equal(box.right, 272);
});

test('flips below selection when above placement would overlap the sticky top bar', () => {
  const pos = computeSelectionToolbarPosition({
    anchorX: 200,
    anchorTop: 84,
    anchorBottom: 112,
    toolbarWidth: 300,
    toolbarHeight: 44,
    viewportWidth: 390,
    viewportHeight: 844,
    safeTop: 68,
  });
  assert.equal(pos.placement, 'below');
  const box = renderedBox(pos, 300, 44);
  assert.ok(box.top >= 68);
  assert.equal(box.top, 118);
  assert.ok(box.bottom <= 844 - 8);
});

test('flips below selection when above placement would overlap a heading directly above', () => {
  const pos = computeSelectionToolbarPosition({
    anchorX: 40,
    anchorTop: 370,
    anchorBottom: 434,
    toolbarWidth: 300,
    toolbarHeight: 44,
    viewportWidth: 390,
    viewportHeight: 844,
    safeTop: 68,
    headingBottom: 340,
  });
  assert.equal(pos.placement, 'below');
  const box = renderedBox(pos, 300, 44);
  assert.equal(box.left, 8);
  assert.equal(box.top, 440);
  assert.ok(box.top > 340);
});

test('stays above when there is enough clearance below a preceding heading', () => {
  const pos = computeSelectionToolbarPosition({
    anchorX: 500,
    anchorTop: 430,
    anchorBottom: 458,
    toolbarWidth: 300,
    toolbarHeight: 44,
    viewportWidth: 1440,
    viewportHeight: 900,
    safeTop: 68,
    headingBottom: 340,
  });
  assert.equal(pos.placement, 'above');
  const box = renderedBox(pos, 300, 44);
  assert.equal(box.left, 350);
  assert.equal(box.bottom, 424);
  assert.equal(box.top, 380);
});

test('falls back to first selected line bottom when a tall selection spans past the viewport bottom', () => {
  const pos = computeSelectionToolbarPosition({
    anchorX: 40,
    anchorTop: 50,
    anchorStartBottom: 110,
    anchorBottom: 1200,
    toolbarWidth: 300,
    toolbarHeight: 44,
    viewportWidth: 390,
    viewportHeight: 844,
    safeTop: 68,
  });
  assert.equal(pos.visible, true);
  assert.equal(pos.placement, 'below');
  const box = renderedBox(pos, 300, 44);
  assert.equal(box.top, 116);
  assert.ok(box.bottom <= 844 - 8);
});

test('hides toolbar when selection scrolls completely above safeTop or below viewportHeight', () => {
  const scrolledAbove = computeSelectionToolbarPosition({
    anchorX: 120,
    anchorTop: -40,
    anchorBottom: 60,
    toolbarWidth: 260,
    toolbarHeight: 44,
    viewportWidth: 390,
    viewportHeight: 844,
    safeTop: 68,
  });
  assert.equal(scrolledAbove.visible, false);

  const scrolledBelow = computeSelectionToolbarPosition({
    anchorX: 120,
    anchorTop: 844,
    anchorBottom: 876,
    toolbarWidth: 260,
    toolbarHeight: 44,
    viewportWidth: 390,
    viewportHeight: 844,
    safeTop: 68,
  });
  assert.equal(scrolledBelow.visible, false);

  const partiallyVisibleTop = computeSelectionToolbarPosition({
    anchorX: 120,
    anchorTop: 50,
    anchorBottom: 82,
    toolbarWidth: 260,
    toolbarHeight: 44,
    viewportWidth: 390,
    viewportHeight: 844,
    safeTop: 68,
  });
  assert.equal(partiallyVisibleTop.visible, true);
});

test('safeLeft keeps a left-edge toolbar clear of an open margin rail', () => {
  // 1440px with the rail ending at 240: the toolbar starts no further left than 248.
  const pos = computeSelectionToolbarPosition({
    anchorX: 300,
    anchorTop: 300,
    anchorBottom: 328,
    toolbarWidth: 311,
    toolbarHeight: 44,
    viewportWidth: 1440,
    viewportHeight: 900,
    safeTop: 68,
    safeLeft: 248,
  });
  const box = renderedBox(pos, 311, 44);
  assert.equal(box.left, 248);
  assert.ok(box.right <= 1440 - 8);

  // A selection well right of the rail is left where it is.
  const free = computeSelectionToolbarPosition({
    anchorX: 700, anchorTop: 300, anchorBottom: 328, toolbarWidth: 311, toolbarHeight: 44, viewportWidth: 1440, viewportHeight: 900, safeTop: 68, safeLeft: 248,
  });
  assert.equal(free.left, 700);

  // Without a rail the margin still holds.
  const none = computeSelectionToolbarPosition({
    anchorX: 0, anchorTop: 300, anchorBottom: 328, toolbarWidth: 311, toolbarHeight: 44, viewportWidth: 1440, viewportHeight: 900, safeTop: 68,
  });
  assert.equal(renderedBox(none, 311, 44).left, 8);
});
