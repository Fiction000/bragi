import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BADGE_PATH, GLYPH_PATH, MICRO_GLYPH_PATH, SLITS, EMBLEM_BOX } from '../src/brand-mark-paths.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const build = file => readFileSync(path.resolve(here, '..', '..', 'desktop', 'build', file), 'utf8');
const pathsOf = svg => [...svg.matchAll(/<path[^>]*?\sd="([^"]+)"/g)].map(m => m[1]);

test('the emblem and micro-mark paths are the ones in the app icon sources', () => {
  const [badge, , glyph] = pathsOf(build('icon.svg'));
  const [smallBadge, , smallGlyph] = pathsOf(build('icon-small.svg'));
  assert.equal(BADGE_PATH, badge);
  assert.equal(BADGE_PATH, smallBadge);
  assert.equal(GLYPH_PATH, glyph);
  assert.equal(MICRO_GLYPH_PATH, smallGlyph);
});

test('the three slits are the icon\'s grooves', () => {
  const big = build('icon.svg');
  const rects = [...big.matchAll(/<rect x="(\d+)" y="(\d+)" width="12" height="512" fill="#000000"\/>/g)].map(m => ({ x: Number(m[1]), y: Number(m[2]), width: 12, height: 512 }));
  assert.deepEqual(SLITS, rects);
  for (const slit of SLITS) assert.ok(slit.x >= EMBLEM_BOX.x && slit.x + slit.width <= EMBLEM_BOX.x + EMBLEM_BOX.width);
});

test('the components exist and the favicon is the micro-mark', () => {
  const tsx = readFileSync(path.join(here, '..', 'src', 'brand-mark.tsx'), 'utf8');
  for (const name of ['BrandEmblem', 'BrandMicroMark', 'BrandLockup', 'ThreeStrings']) assert.match(tsx, new RegExp(`export function ${name}\\b`));
  const html = readFileSync(path.join(here, '..', 'index.html'), 'utf8');
  assert.match(html, /rel="icon" type="image\/svg\+xml" href="data:image\/svg\+xml,/);
  assert.ok(decodeURIComponent(html).includes(MICRO_GLYPH_PATH));
  const css = readFileSync(path.join(here, '..', 'src', 'brand-mark.css'), 'utf8');
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)[^}]*\{[^}]*animation: none/);
});
