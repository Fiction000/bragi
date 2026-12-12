import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeLivePatchGeometry,
  computePreviewOffsetY,
  computeSlipPlacement,
  extractShotAnchor,
  groupShotsByScreen,
  isValidShotAnchor,
  normalizedRectToPixels,
  parseShotFilename,
  parseShotRectMap,
  pixelsToNormalizedRect,
  resolveShotForScreen,
  resolveVariantShot,
  serializeShotRectMap,
} from '../src/copy-anchor.ts';

const SHOT_JA_LIGHT = 'shot_0123456789abcdef';
const SHOT_JA_DARK = 'shot_1111111111111111';
const SHOT_EN_LIGHT = 'shot_2222222222222222';
const SHOT_EN_DARK = 'shot_3333333333333333';

test('parseShotRectMap validates shot_rect_json entries and rejects invalid or prototype keys', () => {
  const raw = JSON.stringify({
    [SHOT_JA_LIGHT]: { rect: [0.05, 0.12, 0.4, 0.04], fill: [0.5, 0], em: 40.5, weight: 500 },
    [SHOT_JA_DARK]: { rect: [0.1, 0.5, 0.3, 0.05] },
    'bad_key': { rect: [0.1, 0.1, 0.2, 0.1] },
    [SHOT_EN_LIGHT]: { rect: [0.9, 0.1, 0.2, 0.1] }, // x + w > 1 -> rejected
    [SHOT_EN_DARK]: { rect: [0.1, 0.1, 0.2, 0.1], em: 500 }, // em > 200 -> rejected
  });

  const parsed = parseShotRectMap(raw);
  assert.deepEqual(Object.keys(parsed).sort(), [SHOT_JA_LIGHT, SHOT_JA_DARK]);
  assert.deepEqual(parsed[SHOT_JA_LIGHT], {
    rect: [0.05, 0.12, 0.4, 0.04],
    fill: [0.5, 0],
    em: 40.5,
    weight: 500,
  });
  assert.deepEqual(parsed[SHOT_JA_DARK], { rect: [0.1, 0.5, 0.3, 0.05] });
  assert.deepEqual(parseShotRectMap('not json'), {});
  assert.deepEqual(parseShotRectMap(null), {});
  assert.equal(isValidShotAnchor({ rect: [0.1, 0.1, 0.2, 0.1], extra: 1 }), false);
  assert.equal(isValidShotAnchor({ rect: [0.1, 0.1, 0.2, 0.1], weight: 450.5 }), false);
  assert.equal(isValidShotAnchor({ rect: [0.1, 0.1, 0.2, 0.1], fill: [1.5, 0] }), false);
});

test('extractShotAnchor strictly matches shotId and never borrows another shot anchor', () => {
  const raw = JSON.stringify({
    [SHOT_JA_LIGHT]: { rect: [0.05, 0.2, 0.3, 0.05], fill: [0.4, 0], em: 36, weight: 500 },
  });
  assert.deepEqual(extractShotAnchor(raw, SHOT_JA_LIGHT), {
    rect: [0.05, 0.2, 0.3, 0.05],
    fill: [0.4, 0],
    em: 36,
    weight: 500,
  });
  assert.equal(extractShotAnchor(raw, SHOT_JA_DARK), null);
  assert.equal(extractShotAnchor(raw, null), null);
  assert.equal(extractShotAnchor(raw, 'toString'), null);

  // Fallback screenshot ref only applies when shot_id matches
  const fallback = { shot_id: SHOT_JA_DARK, rect: { x: 0.2, y: 0.3, w: 0.25, h: 0.06 } };
  assert.deepEqual(extractShotAnchor(null, SHOT_JA_DARK, fallback), { rect: [0.2, 0.3, 0.25, 0.06] });
  assert.equal(extractShotAnchor(null, SHOT_EN_LIGHT, fallback), null);
});

test('serializeShotRectMap emits deterministic canonical JSON and rejects invalid maps', () => {
  const json = serializeShotRectMap({
    [SHOT_JA_DARK]: { rect: [0.1, 0.5, 0.3, 0.04] },
    [SHOT_JA_LIGHT]: { rect: [0.05, 0.2, 0.3, 0.05], fill: [0.5, 0], em: 40, weight: 400 },
  });
  assert.deepEqual(parseShotRectMap(json), {
    [SHOT_JA_LIGHT]: { rect: [0.05, 0.2, 0.3, 0.05], fill: [0.5, 0], em: 40, weight: 400 },
    [SHOT_JA_DARK]: { rect: [0.1, 0.5, 0.3, 0.04] },
  });
  assert.ok(json.indexOf(SHOT_JA_LIGHT) < json.indexOf(SHOT_JA_DARK), 'keys sorted');
  assert.throws(() => serializeShotRectMap({}));
  assert.throws(() => serializeShotRectMap({ bad: { rect: [0.1, 0.1, 0.2, 0.1] } }));
});

test('normalizedRectToPixels and pixelsToNormalizedRect round-trip and clamp within display bounds', () => {
  const px = normalizedRectToPixels([0.1, 0.25, 0.5, 0.05], 440, 956);
  assert.deepEqual(px, { left: 44, top: 239, width: 220, height: 47.8 });

  const norm = pixelsToNormalizedRect(px, 440, 956);
  assert.deepEqual(norm, [0.1, 0.25, 0.5, 0.05]);

  // Clamping out-of-bounds inputs
  const clampedPx = normalizedRectToPixels({ x: 0.9, y: 0.95, w: 0.5, h: 0.2 }, 400, 800);
  assert.ok(clampedPx.left + clampedPx.width <= 400);
  assert.ok(clampedPx.top + clampedPx.height <= 800);

  const clampedNorm = pixelsToNormalizedRect({ left: -20, top: 750, width: 500, height: 200 }, 400, 800);
  assert.equal(clampedNorm[0], 0);
  assert.ok(clampedNorm[0] + clampedNorm[2] <= 1);
  assert.ok(clampedNorm[1] + clampedNorm[3] <= 1);
});

test('computeLivePatchGeometry clamps background fill cutout inside image bounds even for extreme offsets', () => {
  // Exact mock B1 coordinates: 1206x2622 displayed at 440x956.62
  const displayW = 440;
  const displayH = (2622 * 440) / 1206;
  const anchor = {
    rect: [55 / 1206, 1497 / 2622, (520 - 55) / 1206, (1572 - 1497) / 2622],
    fill: [600 / 1206, 0],
    em: 40.5,
    weight: 400,
  };
  const g = computeLivePatchGeometry(anchor, { displayWidth: displayW, displayHeight: displayH, naturalWidth: 1206, naturalHeight: 2622 });
  assert.ok(Math.abs(g.fontSize - 14.78) < 0.05, `expected ~14.78px font, got ${g.fontSize}`);
  assert.equal(g.fontWeight, 400);
  assert.ok(g.sample.left >= 0 && g.sample.left + g.sample.width <= displayW + 0.01);
  assert.ok(g.sample.top >= 0 && g.sample.top + g.sample.height <= displayH + 0.01);

  // Extreme positive fill offset pushing past right and bottom edges
  const extremePos = computeLivePatchGeometry(
    { rect: [0.6, 0.9, 0.35, 0.08], fill: [0.95, 0.95] },
    { displayWidth: 440, displayHeight: 880 },
  );
  assert.ok(extremePos.sample.left >= 0);
  assert.ok(extremePos.sample.left + extremePos.sample.width <= 440 + 0.01);
  assert.ok(extremePos.sample.top >= 0);
  assert.ok(extremePos.sample.top + extremePos.sample.height <= 880 + 0.01);

  // Extreme negative fill offset pushing past left and top edges
  const extremeNeg = computeLivePatchGeometry(
    { rect: [0.05, 0.02, 0.3, 0.06], fill: [-0.9, -0.9] },
    { displayWidth: 440, displayHeight: 880 },
  );
  assert.equal(extremeNeg.sample.left, 0);
  assert.equal(extremeNeg.sample.top, 0);
  assert.ok(extremeNeg.sample.left + extremeNeg.sample.width <= 440);
  assert.ok(extremeNeg.sample.top + extremeNeg.sample.height <= 880);

  // Default fill when omitted still stays strictly inside bounds
  const noFill = computeLivePatchGeometry(
    { rect: [0.05, 0.05, 0.85, 0.06] },
    { displayWidth: 440, displayHeight: 880 },
  );
  assert.ok(noFill.sample.left >= 0 && noFill.sample.left + noFill.sample.width <= 440 + 0.01);
  assert.ok(noFill.sample.top >= 0 && noFill.sample.top + noFill.sample.height <= 880 + 0.01);
});

test('parseShotFilename parses <screen>@<locale>-<theme>.png including BCP-47 locales and nested paths', () => {
  assert.deepEqual(parseShotFilename('settings@ja-light.png'), {
    screen: 'settings', locale: 'ja', theme: 'light', ext: 'png', filename: 'settings@ja-light.png',
  });
  assert.deepEqual(parseShotFilename('iphone/reader-settings@zh-Hans-dark.webp'), {
    screen: 'reader-settings', locale: 'zh-Hans', theme: 'dark', ext: 'webp', filename: 'reader-settings@zh-Hans-dark.webp',
  });
  assert.deepEqual(parseShotFilename('home@en.jpg'), {
    screen: 'home', locale: 'en', theme: null, ext: 'jpg', filename: 'home@en.jpg',
  });
  assert.equal(parseShotFilename('plain-image.png'), null);
  assert.equal(parseShotFilename('settings@ja-light.svg'), null);
  assert.equal(parseShotFilename(null), null);
});

test('groupShotsByScreen and resolveVariantShot resolve ja/en x light/dark with deterministic fallback', () => {
  const shots = [
    { shot_id: SHOT_JA_LIGHT, name: 'settings@ja-light.png' },
    { shot_id: SHOT_JA_DARK, name: 'settings@ja-dark.png' },
    { shot_id: SHOT_EN_LIGHT, name: 'settings@en-light.png' },
    { shot_id: 'shot_4444444444444444', name: 'home@ja-light.png' },
  ];

  const groups = groupShotsByScreen(shots);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].screenKey, 'screen:settings');
  assert.equal(groups[0].variants.length, 3);
  assert.equal(groups[1].screenKey, 'screen:home');

  // Exact match
  assert.equal(resolveShotForScreen(shots, 'settings', { locale: 'ja', theme: 'light' })?.shot_id, SHOT_JA_LIGHT);
  assert.equal(resolveShotForScreen(shots, 'settings', { locale: 'ja', theme: 'dark' })?.shot_id, SHOT_JA_DARK);
  assert.equal(resolveShotForScreen(shots, 'settings', { locale: 'en', theme: 'light' })?.shot_id, SHOT_EN_LIGHT);

  // Missing en-dark falls back to same locale (en-light) before switching locale
  assert.equal(resolveShotForScreen(shots, 'settings', { locale: 'en', theme: 'dark' })?.shot_id, SHOT_EN_LIGHT);

  // Missing locale (fr-dark) falls back to primaryLocale (ja) with matching theme (ja-dark)
  assert.equal(resolveShotForScreen(shots, 'settings', { locale: 'fr', theme: 'dark', primaryLocale: 'ja' })?.shot_id, SHOT_JA_DARK);

  // Looking up by member shot_id also resolves across siblings in the same screen group
  assert.equal(resolveShotForScreen(shots, SHOT_JA_LIGHT, { locale: 'en', theme: 'light' })?.shot_id, SHOT_EN_LIGHT);

  // Single-variant screen always falls back to that variant
  assert.equal(resolveShotForScreen(shots, 'home', { locale: 'en', theme: 'dark' })?.shot_id, 'shot_4444444444444444');
  assert.equal(resolveVariantShot([], { locale: 'ja', theme: 'light' }), null);
});

test('groupShotsByScreen isolates parsed screen prefixes from unparsed shot_id keys', () => {
  const shots = [
    { shot_id: SHOT_JA_LIGHT, name: `${SHOT_JA_DARK}@ja-light.png` },
    { shot_id: SHOT_JA_DARK, name: 'unparsed-screenshot.png' },
  ];

  const groups = groupShotsByScreen(shots);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].screenKey, `screen:${SHOT_JA_DARK}`);
  assert.deepEqual(groups[0].variants.map(v => v.shot_id), [SHOT_JA_LIGHT]);
  assert.equal(groups[1].screenKey, `shot:${SHOT_JA_DARK}`);
  assert.deepEqual(groups[1].variants.map(v => v.shot_id), [SHOT_JA_DARK]);
});

test('computeSlipPlacement opens downward for upper/mid items and upward with flush leader for bottom items', () => {
  // Upper-mid item (like B1 Theme at y=550) -> opens downward
  const down = computeSlipPlacement({
    viewLeft: 300,
    viewTop: 24,
    viewWidth: 442,
    viewHeight: 792,
    deskWidth: 1440,
    deskHeight: 840,
    targetInShot: { left: 20, top: 546, width: 70, height: 22 },
    scrollTop: 0,
    slipWidth: 380,
    slipHeight: 220,
  });
  assert.equal(down.slip.placement, 'down');
  assert.ok(down.slip.top !== null && down.slip.bottom === null);
  assert.equal(down.leader.left + down.leader.width, down.slip.left - 12);

  // Low item near bottom of desk (like B2 1冊・52 KB at y=750) -> opens upward, leader flush with slip bottom rule
  const up = computeSlipPlacement({
    viewLeft: 300,
    viewTop: 24,
    viewWidth: 442,
    viewHeight: 792,
    deskWidth: 1440,
    deskHeight: 840,
    targetInShot: { left: 68, top: 748, width: 72, height: 19 },
    scrollTop: 0,
    slipWidth: 380,
    slipHeight: 240,
  });
  assert.equal(up.slip.placement, 'up');
  assert.ok(up.slip.bottom !== null && up.slip.top === null);
  assert.equal(up.leader.left + up.leader.width, up.slip.left);
  assert.ok(Math.abs((840 - up.slip.bottom - 1) - up.leader.top) <= 1, 'bottom rule aligns with leader');

  // Preview offset clamps within [-(shotH - previewH), 0]
  assert.equal(computePreviewOffsetY(40, 20, 440, 800), 0);
  assert.equal(computePreviewOffsetY(780, 20, 440, 800), -360);
  assert.equal(computePreviewOffsetY(100, 20, 500, 400), 0);
});
