import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
const TOKENS_FILE = 'tokens.css';

function stripComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function listCssFiles() {
  return readdirSync(SRC_DIR)
    .filter(name => name.endsWith('.css'))
    .sort();
}

function readCss(name) {
  return readFileSync(path.join(SRC_DIR, name), 'utf8');
}

function extractRuleBlocks(css) {
  const blocks = [];
  const cleaned = stripComments(css);
  const pattern = /([^{}@]+)\{([^{}]+)\}/g;
  for (const match of cleaned.matchAll(pattern)) {
    const selector = match[1].trim();
    const body = match[2].trim();
    if (selector && body) blocks.push({ selector, body });
  }
  return blocks;
}

test('tokens.css exists and defines semantic color, type, space, radius, and focus tokens', () => {
  const tokensPath = path.join(SRC_DIR, TOKENS_FILE);
  assert.equal(existsSync(tokensPath), true, 'apps/editor/src/tokens.css must exist');
  const css = stripComments(readCss(TOKENS_FILE));

  const requiredTokens = [
    '--paper',
    '--paper-elevated',
    '--paper-hover',
    '--paper-muted',
    '--ink',
    '--ink-strong',
    '--ink-muted',
    '--ink-inverse',
    '--border',
    '--border-strong',
    '--accent',
    '--accent-hover',
    '--accent-soft',
    '--danger',
    '--text-xs',
    '--text-sm',
    '--text-base',
    '--text-lg',
    '--text-xl',
    '--space-1',
    '--space-2',
    '--space-3',
    '--space-4',
    '--space-5',
    '--space-6',
    '--radius-sm',
    '--radius-md',
    '--focus-ring',
    '--focus-ring-inverse',
  ];

  const missing = requiredTokens.filter(token => !new RegExp(`${token}\\s*:`).test(css));
  assert.deepEqual(missing, [], `tokens.css is missing tokens: ${missing.join(', ')}`);
});

test('no raw hex or rgb/rgba color literals exist outside tokens.css', () => {
  const nonTokenFiles = listCssFiles().filter(name => name !== TOKENS_FILE);
  assert.ok(nonTokenFiles.length >= 7, 'expected at least 7 component stylesheets');

  const violations = [];
  for (const file of nonTokenFiles) {
    const css = stripComments(readCss(file));
    for (const match of css.matchAll(/#[0-9a-fA-F]{3,8}\b/g)) {
      violations.push(`${file}: raw hex ${match[0]}`);
    }
    for (const match of css.matchAll(/\brgba?\s*\(/gi)) {
      violations.push(`${file}: raw ${match[0]}`);
    }
  }

  assert.deepEqual(violations, [], `Found raw color literals outside ${TOKENS_FILE}:\n${violations.join('\n')}`);
});

test('transition: all is forbidden across all stylesheets', () => {
  const violations = [];
  for (const file of listCssFiles()) {
    const css = stripComments(readCss(file));
    for (const match of css.matchAll(/transition(?:-property)?\s*:[^;}]*\ball\b/gi)) {
      violations.push(`${file}: ${match[0].trim()}`);
    }
  }
  assert.deepEqual(violations, [], `Found forbidden transition: all:\n${violations.join('\n')}`);
});

test('prefers-reduced-motion: reduce fallback and html/body overflow-x: clip exist', () => {
  const allCss = listCssFiles().map(file => stripComments(readCss(file))).join('\n');
  assert.match(
    allCss,
    /@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)/,
    'Expected @media (prefers-reduced-motion: reduce) rule',
  );
  assert.match(
    allCss,
    /html\s*,\s*body\s*\{[^}]*overflow-x\s*:\s*clip/,
    'Expected html, body { overflow-x: clip }',
  );
});

test('no bare outline: none outside the explicit writing-canvas and bordered-note allowlist', () => {
  // Only the full-page writing canvas (.ProseMirror:focus, caret indicates focus) and
  // margin note textarea (.note textarea:focus, bordered focus indicator) may suppress outline.
  const ALLOWED_OUTLINE_NONE = new Map([
    ['style.css::.ProseMirror:focus', () => true],
    ['style.css::.note textarea:focus', body => /\bborder-bottom-color\s*:/i.test(body)],
  ]);

  const violations = [];
  for (const file of listCssFiles()) {
    const css = stripComments(readCss(file));
    const blocks = extractRuleBlocks(css);
    for (const { selector, body } of blocks) {
      if (!/\boutline\s*:\s*(?:none|0(?:\s*;|\s*$))/i.test(body)) continue;
      const parts = selector.split(',').map(s => s.trim());
      for (const part of parts) {
        const key = `${file}::${part}`;
        const check = ALLOWED_OUTLINE_NONE.get(key);
        if (!check || !check(body)) {
          violations.push(`${file}: disallowed outline:none on "${part}"`);
        }
      }
    }
  }
  assert.deepEqual(violations, [], `Found bare outline: none violations:\n${violations.join('\n')}`);
});

test('dark-surface controls use --focus-ring-inverse on :focus-visible', () => {
  const expected = [
    ['style.css', '.selection-tools button:focus-visible'],
    ['toolbar.css', '.writer-selection-tools button:focus-visible'],
    ['toolbar.css', '.writer-selection-tools select:focus-visible'],
    ['toolbar.css', '.writer-image-status button:focus-visible'],
  ];
  const missing = [];
  for (const [file, target] of expected) {
    const blocks = extractRuleBlocks(readCss(file));
    const matched = blocks.some(
      b =>
        b.selector
          .split(',')
          .map(s => s.trim())
          .includes(target) && /outline\s*:\s*var\(--focus-ring-inverse\)/.test(b.body),
    );
    if (!matched) missing.push(`${file}: ${target}`);
  }
  assert.deepEqual(missing, [], `Dark-surface controls missing --focus-ring-inverse:\n${missing.join('\n')}`);
});

test('connect.css and suggestions.css define explicit :focus-visible styles', () => {
  for (const file of ['connect.css', 'suggestions.css']) {
    const css = stripComments(readCss(file));
    assert.match(css, /:focus-visible/, `${file} must include :focus-visible styles`);
  }
});

test('style.css is formatted for human readability (not minified on one line)', () => {
  const raw = readCss('style.css');
  const lines = raw.split('\n');
  assert.ok(lines.length >= 100, `Expected formatted style.css with >= 100 lines, got ${lines.length}`);
  const longest = Math.max(...lines.map(l => l.length));
  assert.ok(longest <= 300, `Expected style.css max line length <= 300, got ${longest}`);
});
