import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { transformWithEsbuild } from 'vite';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const here = path.dirname(fileURLToPath(import.meta.url));
const ICONS_PATH = path.resolve(here, '..', 'src', 'icons.tsx');

const EXPECTED_21 = [
  // Sidebar (drafts)
  'my-turn',
  'agent-ci',
  'others',
  'published',
  'all-drafts',
  // Sidebar (judgments, copy, management)
  'proposals',
  'ledger',
  'ui-copy',
  'archived',
  'settings',
  // Channels & category sections
  'ch-sns',
  'ch-zenn',
  'ch-note',
  'ch-site',
  'ch-poetry',
  // Setup & editor actions
  'setup-folder',
  'setup-agent',
  'setup-return',
  'editor-source',
  'editor-done',
  'edit-pen',
];

async function loadIconsModule() {
  const { code } = await transformWithEsbuild(readFileSync(ICONS_PATH, 'utf8'), ICONS_PATH, {
    jsx: 'automatic',
    format: 'esm',
  });
  const linked = code.replace(
    /from ['"]([^'"]+)['"]/g,
    (_, spec) =>
      `from '${
        spec.startsWith('.')
          ? pathToFileURL(path.join(path.dirname(ICONS_PATH), spec)).href
          : import.meta.resolve(spec)
      }'`,
  );
  return import(`data:text/javascript;base64,${Buffer.from(linked).toString('base64')}`);
}

test('icons.tsx defines exactly the 21 approved Plan A icons with no raw colors', async () => {
  const source = readFileSync(ICONS_PATH, 'utf8');
  assert.match(source, /export const BRAGI_ICON_STROKE = 1\.25;/);
  assert.doesNotMatch(source, /#[0-9a-fA-F]{3,8}\b/, 'icons must not hardcode hex colors');
  assert.doesNotMatch(source, /\brgba?\s*\(/i, 'icons must not hardcode rgb colors');

  const { BRAGI_ICON_NAMES, ICON_PATHS } = await loadIconsModule();
  assert.equal(Object.keys(ICON_PATHS).length, 21, 'expected exactly 21 icons in ICON_PATHS');
  assert.deepEqual([...BRAGI_ICON_NAMES].sort(), [...EXPECTED_21].sort());
});

test('BragiIcon renders all 21 icons with Plan A 1.25px 16x16 currentColor SVG markup', async () => {
  const { BragiIcon } = await loadIconsModule();
  for (const name of EXPECTED_21) {
    const html = renderToStaticMarkup(createElement(BragiIcon, { name }));
    assert.match(html, /^<svg\b[^>]*>[\s\S]+<\/svg>$/, `${name} must render an <svg>`);
    assert.match(html, /\bclass="bragi-icon"/, `${name}: class`);
    assert.match(html, new RegExp(`\\bdata-icon="${name}"`), `${name}: data-icon`);
    assert.match(html, /\bviewBox="0 0 16 16"/, `${name}: viewBox`);
    assert.match(html, /\bwidth="16"/, `${name}: default width`);
    assert.match(html, /\bheight="16"/, `${name}: default height`);
    assert.match(html, /\bfill="none"/, `${name}: fill`);
    assert.match(html, /\bstroke="currentColor"/, `${name}: stroke`);
    assert.match(html, /\bstroke-width="1\.25"/, `${name}: stroke-width`);
    assert.match(html, /\bstroke-linecap="round"/, `${name}: stroke-linecap`);
    assert.match(html, /\bstroke-linejoin="round"/, `${name}: stroke-linejoin`);
    assert.match(html, /\baria-hidden="true"/, `${name}: aria-hidden`);
    assert.match(html, /\bfocusable="false"/, `${name}: focusable`);
    assert.match(html, /<(?:path|rect|circle)\b/, `${name}: must contain SVG geometry`);
    assert.doesNotMatch(html, /#[0-9a-fA-F]{3,8}\b/, `${name}: no raw hex color`);
  }

  const sized = renderToStaticMarkup(
    createElement(BragiIcon, { name: 'ch-zenn', size: 14, className: 'q-group-icon' }),
  );
  assert.match(sized, /\bclass="bragi-icon q-group-icon"/);
  assert.match(sized, /\bwidth="14"/);
  assert.match(sized, /\bheight="14"/);
});

test('channelIconFor resolves normalized category keys and raw medium names with all-drafts fallback', async () => {
  const { channelIconFor } = await import('../src/icon-resolve.ts');

  for (const sns of ['x', 'X', 'SNS', 'SNS (X @example_author)', 'X記事 (@example_author)', 'Twitter', 'Threads', 'Instagram', 'custom:sns']) {
    assert.equal(channelIconFor(sns), 'ch-sns', `expected ch-sns for "${sns}"`);
  }
  for (const zenn of ['zenn', 'Zenn', 'Zenn (技術記事・未公開下書き用)', 'Qiita', '技術記事']) {
    assert.equal(channelIconFor(zenn), 'ch-zenn', `expected ch-zenn for "${zenn}"`);
  }
  for (const note of ['medium:note', 'note', 'ノート', 'medium:essay', 'エッセイ', 'medium:column', 'medium:article', '記事', 'medium:newsletter']) {
    assert.equal(channelIconFor(note), 'ch-note', `expected ch-note for "${note}"`);
  }
  for (const site of ['site:garden.example', 'garden.example', 'studio.example.org', 'Web サイト (garden.example)', 'Webサイト', 'medium:blog', 'ブログ']) {
    assert.equal(channelIconFor(site), 'ch-site', `expected ch-site for "${site}"`);
  }
  for (const poetry of ['custom:\u8a69\u96c6', '\u8a69\u96c6', 'Short Verse (Poem)', 'poem', 'poetry', 'medium:book', 'custom:文芸ノート']) {
    assert.equal(channelIconFor(poetry), 'ch-poetry', `expected ch-poetry for "${poetry}"`);
  }
  for (const unknown of ['__other__', 'その他', 'other', 'Booklog', 'custom:booklog', 'unknown-medium', '', '   ', null, undefined]) {
    assert.equal(channelIconFor(unknown), 'all-drafts', `expected all-drafts fallback for "${String(unknown)}"`);
  }
});

test('viewIconFor and ledgerScopeIconFor map every sidebar view and ledger scope cleanly', async () => {
  const { viewIconFor, ledgerScopeIconFor } = await import('../src/icon-resolve.ts');

  assert.equal(viewIconFor('mine'), 'my-turn');
  assert.equal(viewIconFor('agents'), 'agent-ci');
  assert.equal(viewIconFor('others'), 'others');
  assert.equal(viewIconFor('finished'), 'published');
  assert.equal(viewIconFor('published'), 'published');
  assert.equal(viewIconFor('all'), 'all-drafts');
  assert.equal(viewIconFor('proposals'), 'proposals');
  assert.equal(viewIconFor('ledger'), 'ledger');
  assert.equal(viewIconFor('examples'), 'ledger');
  assert.equal(viewIconFor('archived'), 'archived');
  assert.equal(viewIconFor('settings'), 'settings');
  assert.equal(viewIconFor('copy'), 'ui-copy');

  assert.equal(ledgerScopeIconFor('draft'), 'ch-note');
  assert.equal(ledgerScopeIconFor('medium'), 'ch-poetry');
  assert.equal(ledgerScopeIconFor('global'), 'ch-site');
});
