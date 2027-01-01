import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const scanner = path.resolve(import.meta.dirname, '../scripts/check-invisible-unicode.mjs');

function fixtures(t, files) {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'bragi-unicode-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(cwd, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
  return cwd;
}

function scan(cwd, ...files) {
  const result = spawnSync(process.execPath, [scanner, ...files], { cwd, encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.stdout, '');
  return result;
}

for (const [rule, file, text, location] of [
  ['invisible-vs-run', 'src/a.ts', '`' + '\ufe00\u{e0100}'.repeat(16) + '`', '1:2'],
  ['invisible-vs-run', 'docs/a.md', '漢\u{e0100}\u{e01ef}', '1:2'],
  ['invisible-vs-run', 'test/a.ts', 'a\ufe00\ufe0f', '1:2'],
  ['invisible-vs-unanchored', 'src/a.ts', '`\ufe00', '1:2'],
  ['invisible-vs-supp-in-code', 'src/a.ts', '漢\u{e0100}', '1:2'],
  ['invisible-vs-supp-in-code', 'a.txt', 'a\u{e01ef}', '1:2'],
  ['trojan-source-bidi', 'test/a.md', 'one\r\n🚀\u202e', '2:2'],
  ['unicode-tag-chars', 'fixtures/a.ts', 'a\u{e0061}', '1:2'],
  ['trojan-source-bidi', 'a.js', Buffer.from([0xff, 0, 0xd8, 0x9c]), '1:3'],
  ['zero-width-non-emoji', 'src/a.ts', 'x\u200b', '1:2'],
  ['zero-width-non-emoji', 'test/evil.test.mjs', 'x\u200b', '1:2'],
  ['zero-width-non-emoji', 'src/a.spec.ts', 'a\u200c', '1:2'],
  ['zero-width-non-emoji', 'fixtures/a.ts', 'a\ufeff', '1:2'],
]) {
  test(`${rule} in ${file} reports a code point position without revealing the source`, (t) => {
    const cwd = fixtures(t, { [file]: text });
    const result = scan(cwd, file);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stderr.trim(), `${file}:${location}: ${rule}`);
  });
}

test('rejects BMP selectors interleaved with ASCII letters', (t) => {
  const file = 'src/evil.ts';
  const result = scan(fixtures(t, { [file]: '"H\ufe06e\ufe08l\ufe06l\ufe05o"' }), file);
  assert.equal(result.status, 1);
  assert.deepEqual(result.stderr.trim().split('\n'), [3, 5, 7, 9].map(col =>
    `${file}:1:${col}: invisible-vs-unanchored`));
});

test('rejects non-presentation selectors and incomplete or malformed keycaps', (t) => {
  const lines = ['⚠\ufe00', '⚠\ufe0d', 'a\ufe0f', '漢\ufe0e', '1\ufe0f', '#\ufe0e\u20e3', 'a\ufe0f\u20e3'];
  const result = scan(fixtures(t, { 'a.ts': lines.join('\n') }), 'a.ts');
  assert.equal(result.status, 1);
  assert.deepEqual(result.stderr.trim().split('\n'), lines.map((_, i) =>
    `a.ts:${i + 1}:2: invisible-vs-unanchored`));
});

test('allows complete keycaps and pictographic presentation selectors in code', (t) => {
  const text = '#\ufe0f\u20e3 *\ufe0f\u20e3 1\ufe0f\u20e3 ⚠\ufe0f ⚠\ufe0e';
  const result = scan(fixtures(t, { 'a.ts': text }), 'a.ts');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
});

test('a supplementary selector without a base in code violates both rules', (t) => {
  const result = scan(fixtures(t, { 'a.ts': '\u{e0100}' }), 'a.ts');
  assert.equal(result.status, 1);
  assert.deepEqual(result.stderr.trim().split('\n'), [
    'a.ts:1:1: invisible-vs-unanchored',
    'a.ts:1:1: invisible-vs-supp-in-code',
  ]);
});

test('rejects isolated selectors and non-emoji joiners across lines', (t) => {
  const cwd = fixtures(t, { 'a.js': '\ufe0f\n \ufe00\n"\ufe00\n;\ufe0f\nx\u200c\na\u200d🚀\n🚀\u200dx\n\ufeff\n\u2060' });
  const result = scan(cwd, 'a.js');
  assert.equal(result.status, 1);
  assert.deepEqual(result.stderr.trim().split('\n'), [
    'a.js:1:1: invisible-vs-unanchored',
    'a.js:2:2: invisible-vs-unanchored',
    'a.js:3:2: invisible-vs-unanchored',
    'a.js:4:2: invisible-vs-unanchored',
    'a.js:5:2: zero-width-non-emoji',
    'a.js:6:2: zero-width-non-emoji',
    'a.js:7:2: zero-width-non-emoji',
    'a.js:8:1: zero-width-non-emoji',
    'a.js:9:1: zero-width-non-emoji',
  ]);
});

test('allows emoji, initial BOM, source escapes and document IVS', (t) => {
  const files = {
    'src/a.ts': '\ufeff"\u26a0\ufe0f 👨\u200d👩\u200d👧\u200d👦 👩🏽\u200d💻 \u2764\ufe0f\u200d🔥 \\u200b"',
    'a.md': '葛\u{e0100}',
    'a.mdx': '𠮷\u{e01ef}',
    'a.txt': '漢\u{e0100}',
    'test/a.test.mjs': '👨\u200d👩\u200d👧\u200d👦 \\u200b',
  };
  const result = scan(fixtures(t, files), ...Object.keys(files));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
});

test('without arguments scans only tracked files, including paths with spaces', (t) => {
  const cwd = fixtures(t, { 'a b.js': '\u202e', 'untracked.ts': '\u200b', 'icon.png': Buffer.from([0xff, 0, 0xd8, 0x9c]) });
  execFileSync('git', ['init', '-q'], { cwd });
  execFileSync('git', ['add', 'a b.js', 'icon.png'], { cwd });
  const result = scan(cwd);
  assert.equal(result.status, 1);
  assert.equal(result.stderr.trim(), 'a b.js:1:1: trojan-source-bidi');
});

test('escapes controls and bidi characters in diagnostic paths', (t) => {
  const file = 'a\u0085\u202eb.ts';
  const result = scan(fixtures(t, { [file]: '\u200b' }), file);
  assert.equal(result.status, 1);
  assert.equal(result.stderr.trim(), 'a\\u{85}\\u{202e}b.ts:1:1: zero-width-non-emoji');
});

test('fails closed when a requested file is missing', (t) => {
  const result = scan(fixtures(t, {}), 'missing.ts');
  assert.equal(result.status, 1);
  assert.equal(result.stderr.trim(), 'missing.ts: ENOENT');
});
