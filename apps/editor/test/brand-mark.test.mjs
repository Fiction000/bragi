import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pathToFileURL } from 'node:url';
import { transformWithEsbuild } from 'vite';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { BADGE_PATH, GLYPH_PATH, MICRO_GLYPH_PATH, SLITS, EMBLEM_BOX, RAGI_PATH, WORDMARK_SLITS, WORDMARK_BOX } from '../src/brand-mark-paths.mjs';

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
  for (const name of ['BrandEmblem', 'BrandWordmark', 'ThreeStrings']) assert.match(tsx, new RegExp(`export function ${name}\\b`));
  const html = readFileSync(path.join(here, '..', 'index.html'), 'utf8');
  assert.match(html, /rel="icon" type="image\/svg\+xml" href="data:image\/svg\+xml,/);
  assert.ok(decodeURIComponent(html).includes(MICRO_GLYPH_PATH));
  const css = readFileSync(path.join(here, '..', 'src', 'brand-mark.css'), 'utf8');
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)[^}]*\{[^}]*animation: none/);
});

// The real component, compiled the way Vite compiles it, with its imports pointed at the installed modules.
async function brandMark() {
  const file = path.join(here, '..', 'src', 'brand-mark.tsx');
  const { code } = await transformWithEsbuild(readFileSync(file, 'utf8'), file, { jsx: 'automatic', format: 'esm' });
  const linked = code.replace(/from ['"]([^'"]+)['"]/g, (_, spec) => `from '${spec.startsWith('.') ? pathToFileURL(path.join(path.dirname(file), spec)).href : import.meta.resolve(spec)}'`);
  return import(`data:text/javascript;base64,${Buffer.from(linked).toString('base64')}`);
}
// Every on-curve and control point of an absolute M/L/H/V/Q/Z path.
function points(d) {
  const out = []; let x = 0, y = 0;
  for (const [, cmd, args] of d.matchAll(/([MLHVQZ])([^MLHVQZ]*)/g)) {
    const n = (args.match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number);
    if (cmd === 'H') for (const v of n) { x = v; out.push([x, y]); }
    else if (cmd === 'V') for (const v of n) { y = v; out.push([x, y]); }
    else for (let i = 0; i < n.length; i += 2) { x = n[i]; y = n[i + 1]; out.push([x, y]); }
  }
  return out;
}

test('the wordmark is the 4C B and "ragi" in one box centred on the cap band', () => {
  const xs = points(RAGI_PATH).map(p => p[0]), ys = points(RAGI_PATH).map(p => p[1]);
  // "ragi" starts after the B's bowl (ink right at 746) and stays inside the box, from the i's dot to the g's tail.
  assert.ok(Math.min(...xs) > 746 && Math.max(...xs) <= WORDMARK_BOX.x + WORDMARK_BOX.width);
  assert.ok(Math.min(...ys) >= WORDMARK_BOX.y && Math.max(...ys) <= WORDMARK_BOX.y + WORDMARK_BOX.height);
  // Its x-height letters sit on the B's baseline (760).
  assert.ok(ys.some(y => Math.abs(y - 760) < 1) && Math.max(...ys) > 760);
  assert.equal(WORDMARK_BOX.y + WORDMARK_BOX.height / 2, 512, 'the box is centred on the cap band 264..760');
  assert.equal(WORDMARK_BOX.x, EMBLEM_BOX.x);
});

test('the wordmark grooves are wider than the icon\'s and evenly cut into the B\'s stem', () => {
  const stem = { left: 336, right: 484 };
  assert.equal(WORDMARK_SLITS.length, 3);
  for (const slit of WORDMARK_SLITS) assert.ok(slit.width > SLITS[0].width, 'wider than the icon grooves so they survive at bar sizes');
  const edges = [stem.left, ...WORDMARK_SLITS.flatMap(s => [s.x, s.x + s.width]), stem.right];
  const lands = [0, 2, 4, 6].map(i => edges[i + 1] - edges[i]);
  assert.ok(lands.every(land => land > 0 && Math.abs(land - lands[0]) < 0.01), `four equal lands, got ${lands}`);
});

test('BrandWordmark draws the B once and names the product as text', async () => {
  const { BrandWordmark } = await brandMark();
  const html = renderToStaticMarkup(createElement(BrandWordmark, { className: 'setup-brand' }));
  assert.match(html, /^<span class="brand-wordmark setup-brand">/);
  // One drawing, hidden from assistive technology, holding the 4C B (with the wide grooves) and "ragi".
  assert.equal(html.match(/<svg/g).length, 1);
  assert.match(html, /<svg[^>]*aria-hidden="true"[^>]*focusable="false"/);
  assert.equal(html.split(`d="${GLYPH_PATH}"`).length - 1, 1, 'the B is drawn exactly once');
  assert.ok(html.includes(`d="${RAGI_PATH}"`));
  for (const slit of WORDMARK_SLITS) assert.ok(html.includes(`x="${slit.x}" y="${slit.y}" width="${slit.width}" height="${slit.height}"`));
  assert.ok(html.includes(`viewBox="${WORDMARK_BOX.x} ${WORDMARK_BOX.y} ${WORDMARK_BOX.width} ${WORDMARK_BOX.height}"`));
  // The only text is the name, once: what links, screen readers and text searches read.
  const text = html.replace(/<svg[\s\S]*<\/svg>/, '').replace(/<[^>]+>/g, '');
  assert.equal(text, 'Bragi');
  assert.match(html, /<span class="brand-wordmark-name">Bragi<\/span>/);
  // Two on one page keep their own groove masks.
  const two = renderToStaticMarkup(createElement('div', null, createElement(BrandWordmark), createElement(BrandWordmark)));
  const ids = [...two.matchAll(/<mask id="([^"]+)"/g)].map(m => m[1]);
  assert.equal(new Set(ids).size, 2);
});

test('the wordmark name is visually hidden and the cap height is the only size knob', () => {
  const css = readFileSync(path.join(here, '..', 'src', 'brand-mark.css'), 'utf8');
  const rule = css.match(/\.brand-wordmark-name \{([^}]*)\}/)[1];
  for (const decl of ['position: absolute', 'width: 1px', 'height: 1px', 'overflow: hidden', 'clip: rect(0 0 0 0)']) assert.ok(rule.includes(decl), decl);
  assert.match(css, /\.brand-wordmark svg \{[^}]*height: calc\(var\(--wordmark-cap\) \* 840 \/ 496\)/);
  assert.equal(WORDMARK_BOX.height, 840);
  // Defaults carry no specificity, so a placement's one class (hide it, resize it) wins in any stylesheet order.
  assert.match(css, /:where\(\.brand-wordmark\) \{[^}]*--wordmark-cap: 18\.5px;[^}]*display: inline-flex/);
  assert.doesNotMatch(css, /(^|\n)\.brand-wordmark \{/);
});
