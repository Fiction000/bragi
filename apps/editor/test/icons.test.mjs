import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ICONS_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'icons.tsx');

test('icons.tsx enforces Plan A 1.25px 16x16 currentColor stroke rules with no raw colors', () => {
  const source = readFileSync(ICONS_PATH, 'utf8');
  assert.match(source, /export const BRAGI_ICON_STROKE = 1\.25;/);
  assert.match(source, /viewBox="0 0 16 16"/);
  assert.match(source, /fill="none"/);
  assert.match(source, /stroke="currentColor"/);
  assert.match(source, /strokeWidth=\{BRAGI_ICON_STROKE\}/);
  assert.match(source, /strokeLinecap="round"/);
  assert.match(source, /strokeLinejoin="round"/);
  assert.doesNotMatch(source, /#[0-9a-fA-F]{3,8}\b/, 'icons must not hardcode hex colors');
  assert.doesNotMatch(source, /\brgba?\s*\(/i, 'icons must not hardcode rgb colors');
  for (const name of ['agent', 'edit-pen', 'ledger', 'check', 'ui-copy', 'setup-agent', 'setup-folder', 'setup-return', 'ch-sns', 'ch-site']) {
    assert.ok(source.includes(name), `expected icon "${name}" in ICON_PATHS`);
  }
});
