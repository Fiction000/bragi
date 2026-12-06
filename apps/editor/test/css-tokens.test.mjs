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
    '--surface',
    '--sunken',
    '--hold',
    '--selection',
    '--rule',
    '--paper-elevated',
    '--paper-hover',
    '--paper-muted',
    '--accent-wash',
    '--accent-text',
    '--accent-mark',
    '--accent-border',
    '--on-accent-muted',
    '--font-display',
    '--font-serif',
    '--font-sans',
    '--font-mono',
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

test('tokens.css carries the Brand Book 5 palette exactly', () => {
  const css = stripComments(readCss(TOKENS_FILE));
  const expected = {
    '--paper': '#F6F3EC', '--surface': '#FBF9F4', '--sunken': '#EEE9DE', '--hold': '#F1EAD8', '--selection': '#E7DDC8',
    '--border': '#D9D3C7', '--rule': '#BFB8AB', '--ink-strong': '#1C1916', '--ink': '#2B2723', '--ink-muted': '#655F55',
    '--ink-inverse': '#F6F3EC', '--border-strong': '#1C1916', '--accent': '#1C1916', '--accent-hover': '#3A352F',
    '--accent-soft': '#E7DDC8', '--accent-wash': '#F2EAD9', '--accent-text': '#7A5A24', '--accent-mark': '#8B672D',
    '--danger': '#9A2E22', '--on-accent-muted': '#D2CBBF', '--accent-border': '#3A352F',
  };
  const wrong = Object.entries(expected).filter(([name, hex]) => !new RegExp(`${name}\\s*:\\s*${hex}\\s*;`, 'i').test(css)).map(([name]) => name);
  assert.deepEqual(wrong, [], `tokens with the wrong value: ${wrong.join(', ')}`);
  assert.match(css, /--scrim\s*:\s*rgba\(28, 25, 22, 0\.28\)/);
  assert.match(css, /--radius-sm\s*:\s*2px/);
  assert.match(css, /--radius-md\s*:\s*4px/);
  assert.match(css, /--shadow-md\s*:\s*0 12px 32px rgba\(28, 25, 22, 0\.14\)/);
  assert.match(css, /--shadow-sm\s*:\s*none/);
  assert.match(css, /--text-lg\s*:\s*22px/);
  assert.match(css, /--text-xl\s*:\s*30px/);
  assert.match(css, /--focus-ring-inverse\s*:\s*2px solid var\(--ink-inverse\)/);
  assert.match(css, /--font-display\s*:\s*'Bodoni Moda'/);
});

test('the legacy vermilion palette is gone from every source file', () => {
  const legacy = ['#A34432', '#8E3A2A', '#F6E8E2', '#E8D5CA', '#EAD5CB'];
  const hits = [];
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      const text = readFileSync(full, 'utf8').toUpperCase();
      for (const hex of legacy) if (text.includes(hex)) hits.push(`${path.relative(SRC_DIR, full)}: ${hex}`);
    }
  };
  walk(SRC_DIR);
  assert.deepEqual(hits, [], `legacy vermilion found:\n${hits.join('\n')}`);
});

test('every var() in the stylesheets and components refers to a defined token', () => {
  const tokens = stripComments(readCss(TOKENS_FILE));
  const defined = new Set([...tokens.matchAll(/(--[a-z0-9-]+)\s*:/g)].map(m => m[1]));
  const local = new Set();
  const used = [];
  for (const file of listCssFiles()) {
    const css = stripComments(readCss(file));
    for (const m of css.matchAll(/(--[a-z0-9-]+)\s*:/g)) local.add(m[1]);
    for (const m of css.matchAll(/var\(\s*(--[a-z0-9-]+)\s*(,|\))/g)) used.push([file, m[1], m[2]]);
  }
  const undefinedTokens = used.filter(([, name, end]) => !defined.has(name) && !local.has(name) && end !== ',').map(([file, name]) => `${file}: ${name}`);
  assert.deepEqual([...new Set(undefinedTokens)], [], `undefined tokens:\n${undefinedTokens.join('\n')}`);
});

test('the shell is an obsidian masthead with a paper-on-obsidian primary and macOS drag regions', () => {
  const css = stripComments(readCss('shell.css'));
  assert.match(css, /\.shell-tabs,\s*\.top\s*\{[^}]*height:\s*60px[^}]*background:\s*var\(--accent\)/);
  assert.match(css, /\.top \.finish-primary\s*\{[^}]*background:\s*var\(--ink-inverse\)[^}]*color:\s*var\(--ink-strong\)/);
  assert.match(css, /html\[data-desktop-platform="darwin"\] \.shell-tabs,\s*html\[data-desktop-platform="darwin"\] \.top\s*\{[^}]*padding-left:\s*max\(var\(--frame-pad\),\s*84px\)/);
  assert.match(css, /-webkit-app-region:\s*drag/);
  // Floating layers mounted inside the drag region must opt out, or scrolling them would drag the window.
  const noDrag = [...css.matchAll(/([^{}]+)\{[^{}]*-webkit-app-region:\s*no-drag/g)].map(m => m[1]).join(',');
  for (const overlay of ['.mobile-editor-menu', '.judgments-pop', '.diff-legend-popover', '.save-notice', '[role="menu"]', '[role="dialog"]']) {
    assert.ok(noDrag.includes(overlay), `${overlay} inside .top must be no-drag`);
  }
  assert.match(css, /\.top \.diff-legend-trigger:focus-visible,\s*\.top \.judgments-chip:focus-visible\s*\{[^}]*outline-offset:\s*var\(--focus-offset\)/);
  assert.match(css, /-webkit-app-region:\s*no-drag/);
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
    ['shell.css', '.shell-tabs a:focus-visible'],
    ['shell.css', '.top .finish-primary:focus-visible'],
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
