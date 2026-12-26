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
    '--hair',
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
    '--border': '#D9D3C7', '--hair': '#E4DED2', '--rule': '#BFB8AB', '--ink-strong': '#1C1916', '--ink': '#2B2723', '--ink-muted': '#655F55',
    '--ink-inverse': '#F6F3EC', '--border-strong': '#1C1916', '--accent': '#1C1916', '--accent-hover': '#3A352F',
    '--accent-soft': '#F3DFDC', '--accent-wash': '#F7EAE7', '--accent-text': '#8C2324', '--accent-mark': '#9E2A2B',
    '--vermilion': '#9E2A2B',
    '--danger': '#9A2E22', '--on-accent-muted': '#D2CBBF', '--accent-border': '#3A352F',
  };
  const wrong = Object.entries(expected).filter(([name, hex]) => !new RegExp(`${name}\\s*:\\s*${hex}\\s*;`, 'i').test(css)).map(([name]) => name);
  assert.deepEqual(wrong, [], `tokens with the wrong value: ${wrong.join(', ')}`);
  assert.match(css, /--scrim\s*:\s*rgba\(28, 25, 22, 0\.28\)/);
  assert.match(css, /--radius-mark\s*:\s*2px/);
  assert.match(css, /--radius-thumb\s*:\s*3px/);
  assert.match(css, /--radius-control\s*:\s*4px/);
  assert.match(css, /--radius-card\s*:\s*4px/);
  assert.match(css, /--radius-sm\s*:\s*var\(--radius-mark\)/);
  assert.match(css, /--radius-md\s*:\s*var\(--radius-control\)/);
  assert.match(css, /--control-h\s*:\s*32px/);
  assert.match(css, /--button-h\s*:\s*32px/);
  assert.match(css, /--diff-gap\s*:\s*4px/);
  assert.match(css, /--shadow-md\s*:\s*0 12px 32px rgba\(28, 25, 22, 0\.14\)/);
  assert.match(css, /--shadow-sm\s*:\s*none/);
  assert.match(css, /--text-lg\s*:\s*22px/);
  assert.match(css, /--text-xl\s*:\s*30px/);
  assert.match(css, /--focus-ring-inverse\s*:\s*2px solid var\(--ink-inverse\)/);
  assert.match(css, /--font-display\s*:\s*'Newsreader'/);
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

test('the shell uses a paper bar with --hair divider, an obsidian primary CTA on paper, and macOS-only drag regions', () => {
  const css = stripComments(readCss('shell.css'));
  assert.match(css, /\n\.titlebar\s*\{[^}]*height:\s*var\(--titlebar-h\)[^}]*border-bottom:\s*1px solid var\(--hair\)[^}]*background:\s*var\(--paper\)[^}]*color:\s*var\(--ink\)/);
  assert.match(css, /\.top \.finish-primary\s*\{[^}]*background:\s*var\(--accent\)[^}]*color:\s*var\(--ink-inverse\)/);
  assert.match(css, /html\[data-desktop-platform="darwin"\] \.titlebar\.is-lead\s*\{[^}]*padding-left:\s*var\(--titlebar-lights\)/);
  // Only the macOS hidden title bar needs a drag region; Windows and Linux keep their own frame.
  const drag = [...css.matchAll(/([^{}]+)\{[^{}]*-webkit-app-region:\s*drag/g)].map(m => m[1].trim());
  assert.deepEqual(drag, ['html[data-desktop-platform="darwin"] .titlebar']);
  // Floating layers mounted inside the drag region must opt out, or scrolling them would drag the window.
  const noDrag = [...css.matchAll(/([^{}]+)\{[^{}]*-webkit-app-region:\s*no-drag/g)].map(m => m[1]).join(',');
  for (const overlay of ['.mobile-editor-menu', '.judgments-pop', '.diff-legend-popover', '.save-notice', '[role="menu"]', '[role="dialog"]']) {
    assert.ok(noDrag.includes(overlay), `${overlay} inside .top must be no-drag`);
  }
  assert.match(css, /\.top \.inspector-toggle:focus-visible\s*\{[^}]*outline-offset:\s*var\(--focus-offset\)/);
  assert.match(css, /-webkit-app-region:\s*no-drag/);
});

test('the titlebar and the app chrome take their type from one quiet scale', () => {
  const css = stripComments(readCss(TOKENS_FILE));
  for (const [name, font] of Object.entries({
    '--ui-title': '500 13px/1.3', '--ui-title-count': '400 12px/1.3', '--ui-action': '500 12px/1', '--ui-section': '500 11px/1.2',
    '--ui-nav': '450 12.5px/1.3', '--ui-nav-count': '400 11px/1', '--ui-group': '500 12px/1', '--ui-group-count': '400 11.5px/1',
    '--ui-row': '450 13px/1.35', '--ui-meta': '400 11.5px/1.35',
  })) assert.ok(css.includes(`${name}: ${font} var(--font-sans);`), `${name} should be ${font}`);
  assert.match(css, /--titlebar-h\s*:\s*38px/);
  // Kanji at 600 or more clogs at these sizes.
  assert.deepEqual([...css.matchAll(/--ui-[a-z-]+\s*:\s*([6-9]00)\b/g)].map(m => m[0]), []);
  assert.deepEqual(listCssFiles().filter(file => /border-left\s*:\s*(?:[2-9]|\d{2,})px\s+solid/.test(stripComments(readCss(file)))), [], 'no decorative left accent bar');
});

const DARK = {
  '--masthead': '#110F0D', '--masthead-rule': '#4A433A', '--on-masthead': '#ECE7DE', '--paper': '#1B1815', '--surface': '#24201C', '--sunken': '#161311',
  '--hold': '#2C261B', '--selection': '#4A3D26', '--accent-soft': '#3D2320', '--accent-wash': '#2B1B19', '--border': '#37312A', '--hair': '#2E2924', '--rule': '#4F473E',
  '--border-strong': '#DBD5CA', '--accent-border': '#3A342D', '--ink-strong': '#ECE7DE', '--ink': '#DBD5CA', '--ink-muted': '#C0B9AC', '--ink-inverse': '#161311',
  '--on-accent-muted': '#C0B9AC', '--vermilion': '#DC7466', '--accent': '#ECE7DE', '--accent-hover': '#D6CFC3', '--accent-text': '#E48C80', '--accent-mark': '#DC7466', '--danger': '#F5A596',
  '--diff-del-bg': '#3B251F', '--diff-del-ink': '#E5AC9D', '--diff-ins-bg': '#36201D', '--diff-ins-ink': '#F2B5AC', '--diff-ins-line': '#DC7466',
  '--control-edge': '#857B6D', '--thumb': '#37312A', '--selected': '#2B1F1C', '--selected-edge': '#8E4B43',
  '--ob-bg': '#110E0B', '--ob-surface': '#1B1713', '--ob-ink': '#EDE8E0', '--ob-muted': '#ABA398', '--ob-line': '#332D27', '--ob-edge': '#574F46',
  '--ob-control': '#6B6359', '--ob-dot': '#4A433B', '--ob-disabled-bg': '#2A2520', '--ob-disabled-ink': '#8F877C', '--ob-cta-hover': '#F7F3EC', '--ob-vermilion': '#DC7466',
};

// The body of the first `{ ... }` block that follows `header` (nested one level for the media query).
function declarationsAfter(css, header) {
  const at = css.indexOf(header);
  assert.ok(at >= 0, `missing ${header}`);
  const open = css.indexOf('{', at);
  let depth = 0, end = open;
  for (; end < css.length; end += 1) { if (css[end] === '{') depth += 1; else if (css[end] === '}' && --depth === 0) break; }
  return css.slice(open + 1, end);
}
const parseDecls = body => new Map([...body.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)].map(m => [m[1], m[2].trim()]));

test('tokens.css carries the light masthead tokens in :root', () => {
  const css = stripComments(readCss(TOKENS_FILE));
  const root = parseDecls(declarationsAfter(css, ':root {'));
  assert.equal(root.get('--masthead'), '#1C1916');
  assert.equal(root.get('--masthead-rule'), '#3A352F');
  assert.equal(root.get('--on-masthead'), '#F6F3EC');
});

test('dark tokens: the OS media query and data-theme="dark" declare the same names and values (no drift)', () => {
  const css = stripComments(readCss(TOKENS_FILE));
  const mediaBlock = declarationsAfter(css, '@media (prefers-color-scheme: dark)');
  assert.match(mediaBlock, /:root:not\(\[data-theme="light"\]\)\s*\{/);
  const fromMedia = parseDecls(declarationsAfter(mediaBlock, ':root:not([data-theme="light"])'));
  const fromAttr = parseDecls(declarationsAfter(css, ':root[data-theme="dark"]'));
  assert.equal(fromMedia.size, 56, '42 base dark tokens + --vermilion + 13 Direction A onboarding tokens: 56 tokens, plus color-scheme');
  assert.deepEqual([...fromAttr.entries()].sort(), [...fromMedia.entries()].sort());
  for (const [name, hex] of Object.entries(DARK)) assert.equal(fromAttr.get(name)?.toUpperCase(), hex, name);
  assert.equal(fromAttr.get('--ob-vermilion-hover'), 'rgba(220, 116, 102, 0.16)');
  assert.equal(fromAttr.get('--side-hover'), 'rgba(236, 231, 222, 0.045)');
  assert.equal(fromAttr.get('--side-active'), 'rgba(236, 231, 222, 0.07)');
  assert.equal(fromAttr.get('--list-band')?.toUpperCase(), '#211E1B');
  assert.equal(fromAttr.get('--row-hover')?.toUpperCase(), '#221F1C');
  assert.equal(fromAttr.get('--scrim'), 'rgba(0, 0, 0, 0.56)');
  assert.equal(fromAttr.get('--shadow-md'), '0 12px 32px rgba(0, 0, 0, 0.48)');
  assert.equal(fromAttr.get('--focus-ring'), '2px solid var(--ink-strong)');
  assert.equal(fromAttr.get('--focus-ring-inverse'), '2px solid var(--on-masthead)');
  assert.match(declarationsAfter(css, ':root[data-theme="dark"]'), /color-scheme:\s*dark/);
  assert.match(mediaBlock, /color-scheme:\s*dark/);
  assert.match(declarationsAfter(css, ':root[data-theme="light"]'), /color-scheme:\s*light/);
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

const ALLOWED_OUTLINE_NONE = new Map([
  ['style.css::.ProseMirror:focus', () => true],
  ['style.css::.note textarea:focus', body => /\bborder-bottom-color\s*:/i.test(body)],
  // The page's own pane (tabIndex -1): script moves focus there, Tab never does, and a ring would frame the whole window.
  ['dashboard.css::.dash:focus', () => true],
]);

function splitSelectors(sel) {
  const out = [];
  let cur = '';
  let depth = 0;
  for (const ch of sel) {
    if (ch === '(') depth += 1;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    if (ch === ',' && depth === 0) {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function hasGenuineFocusVisibleOutline(blocks) {
  for (const { selector, body } of blocks) {
    if (!/\boutline\s*:/i.test(body)) continue;
    if (/\boutline\s*:\s*(?:none|0(?:\s*;|\s*$))/i.test(body)) continue;
    const parts = splitSelectors(selector);
    for (const part of parts) {
      // Strip :not(...) arguments so :focus:not(:focus-visible) cannot satisfy the check.
      const withoutNot = part.replace(/:not\([^)]*\)/g, '');
      if (/:focus-visible\b/.test(withoutNot)) return true;
    }
  }
  return false;
}

function findBareOutlineViolations(file, rawCss) {
  const css = stripComments(rawCss);
  const blocks = extractRuleBlocks(css);
  const hasVisibleFocusRing = hasGenuineFocusVisibleOutline(blocks);
  const violations = [];
  for (const { selector, body } of blocks) {
    if (!/\boutline\s*:\s*(?:none|0(?:\s*;|\s*$))/i.test(body)) continue;
    const parts = splitSelectors(selector);
    for (const part of parts) {
      if (/:focus:not\(:focus-visible\)\s*$/.test(part)) {
        if (!hasVisibleFocusRing) {
          violations.push(`${file}: :focus:not(:focus-visible) without matching :focus-visible`);
        }
        continue;
      }
      const key = `${file}::${part}`;
      const check = ALLOWED_OUTLINE_NONE.get(key);
      if (!check || !check(body)) {
        violations.push(`${file}: disallowed outline:none on "${part}"`);
      }
    }
  }
  return violations;
}

test('no bare outline: none outside the explicit writing-canvas and bordered-note allowlist', () => {
  // Only the full-page writing canvas (.ProseMirror:focus, caret indicates focus), the script-focused page pane (.dash) and
  // margin note textarea (.note textarea:focus, bordered focus indicator) may suppress outline.
  const violations = [];
  for (const file of listCssFiles()) {
    violations.push(...findBareOutlineViolations(file, readCss(file)));
  }
  assert.deepEqual(violations, [], `Found bare outline: none violations:\n${violations.join('\n')}`);
});

test(':focus:not(:focus-visible) outline suppression requires a genuine visible :focus-visible rule', () => {
  const onlyNegated = '.x:focus:not(:focus-visible) { outline: none; }';
  assert.deepEqual(
    findBareOutlineViolations('fixture.css', onlyNegated),
    ['fixture.css: :focus:not(:focus-visible) without matching :focus-visible'],
    'must fail when stylesheet has only :focus:not(:focus-visible) and no genuine :focus-visible rule',
  );

  const noOutlineOnFocusVisible = `
    .x:focus:not(:focus-visible) { outline: none; }
    .x:focus-visible { background: var(--side-hover); }
  `;
  assert.deepEqual(
    findBareOutlineViolations('fixture.css', noOutlineOnFocusVisible),
    ['fixture.css: :focus:not(:focus-visible) without matching :focus-visible'],
    'must fail when :focus-visible does not declare a visible outline',
  );

  const outlineNoneFocusVisible = `
    .x:focus:not(:focus-visible) { outline: none; }
    .x:focus-visible { outline: none; }
  `;
  assert.deepEqual(
    findBareOutlineViolations('fixture.css', outlineNoneFocusVisible),
    [
      'fixture.css: :focus:not(:focus-visible) without matching :focus-visible',
      'fixture.css: disallowed outline:none on ".x:focus-visible"',
    ],
    'must fail when :focus-visible itself suppresses outline',
  );

  const validPair = `
    .x:focus:not(:focus-visible) { outline: none; }
    .x:focus-visible { outline: var(--focus-ring); }
  `;
  assert.deepEqual(findBareOutlineViolations('fixture.css', validPair), []);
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

test('no stylesheet draws a left accent bar (Brand Book Floor)', () => {
  // The two checkmark glyphs are drawn from a left and a bottom border; they are icons, not bands.
  const CHECKMARKS = new Set(['dashboard.css::.q-state-finished::before', 'shell.css::.top .finished-check']);
  const violations = [];
  for (const file of listCssFiles()) {
    for (const { selector, body } of extractRuleBlocks(readCss(file))) {
      if (CHECKMARKS.has(`${file}::${selector}`)) continue;
      for (const [decl, value] of body.matchAll(/(?:border-left|border-inline-start)(?:-width)?\s*:\s*([^;}]+)/g)) {
        if (!/^(?:0|none)\b/.test(value.trim())) violations.push(`${file}: ${selector} { ${decl} }`);
      }
      for (const [decl] of body.matchAll(/box-shadow\s*:[^;}]*\binset\s+-?(?!0(?![.\d]))[\d.]+[^;}]*/g)) violations.push(`${file}: ${selector} { ${decl} }`);
    }
  }
  assert.deepEqual(violations, [], `Found left bars:\n${violations.join('\n')}`);
});

test('the first-step card, the recovery notice and the confirm quote are set off by rules above and below', () => {
  for (const [file, target] of [['dashboard.css', '.dash-orient'], ['setup.css', '.setup-recovery'], ['dashboard.css', '.confirm-dialog blockquote']]) {
    const bodies = extractRuleBlocks(readCss(file)).filter(b => b.selector === target).map(b => b.body).join(';');
    assert.match(bodies, /border-block\s*:\s*1px solid var\(--rule\)/, `${file}: ${target}`);
    assert.doesNotMatch(bodies, /(?:^|;)\s*border\s*:/, `${file}: ${target} must not be a box`);
  }
});
