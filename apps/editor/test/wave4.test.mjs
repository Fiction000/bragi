// Wave 4 of the /impeccable pass: the copy and the style rules the browser checks lean on, pinned where they are written.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import ja from '../src/locales/ja.ts';
import en from '../src/locales/en.ts';

const css = name => readFile(new URL(`../src/${name}`, import.meta.url), 'utf8');
/** The declarations of the first rule whose selector list is exactly `selector`, after `from` when given. */
const rule = (text, selector, from = 0) => {
  const at = text.indexOf(`${selector} {`, from);
  assert.ok(at >= 0, `no rule for ${selector}`);
  return text.slice(at, text.indexOf('}', at));
};

test('R3-F6 the ⋯ menu names the section review as the pill does', () => {
  assert.equal(ja['menu.review'], ja['review.start']);
  assert.equal(ja['menu.review'], 'この節を見てもらう');
  assert.equal(en['menu.review'], 'Review this section');
});

test('R3-F8 a broken pattern reads as a plain sentence, in the danger colour', async () => {
  assert.equal(ja['search.regexError'], '正規表現の形が正しくありません。記号をそのまま探すときは「正規表現」をオフにしてください。');
  assert.equal(en['search.regexError'], 'Invalid regular expression. Turn off Regular expression to search for symbols literally.');
  assert.ok(!ja['search.regexError'].includes('{error}'));
  assert.match(rule(await css('style.css'), '.search-error'), /color: var\(--danger\)/);
});

test('R3-F4 an empty replacement is named a deletion', () => {
  assert.equal(ja['search.deleteCue'], '（削除）');
  assert.equal(en['search.deleteCue'], '(delete)');
  assert.equal(ja['search.deleteSelected'], '選択した {n} 件を削除');
  assert.equal(en['search.deleteSelected'], 'Delete {n} selected');
  assert.ok(ja['search.show'] && en['search.show']);
});

test('R3-F9 the switcher title carries no key; the open version and a lone version have words', () => {
  assert.equal(ja['switcher.title'], '原稿を開く');
  assert.equal(en['switcher.title'], 'Open a draft');
  assert.equal(ja['switcher.current'], '表示中');
  assert.equal(en['switcher.current'], 'Current');
  assert.equal(ja['switcher.none'], 'ほかに開ける版はありません');
  assert.equal(en['switcher.none'], 'No other versions available');
});

test('R3-F5 the phone chip has a short word', () => {
  assert.equal(ja['rail.chipShort'], '判断 {n}');
  assert.equal(en['rail.chipShort'], 'Rules {n}');
});

test('R3-F7 片付ける is centred in its row; the editor menu shows no key caps on a phone or touch screen', async () => {
  const dash = await css('dashboard.css');
  assert.match(rule(dash, '  .q-row .q-menu-archive'), /align-items: center/);
  const shell = await css('shell.css');
  assert.match(shell, /@media \(max-width: 640px\), \(hover: none\), \(pointer: coarse\) \{\s*\.top \.mobile-editor-menu kbd \{\s*display: none;/);
});

test('R3-B4 the desktop row ⋯ is never faded at rest', async () => {
  const dash = await css('dashboard.css');
  assert.ok(!/\.q-row \.q-row-menu-trigger \{\s*opacity: 0\.45/.test(dash));
});
