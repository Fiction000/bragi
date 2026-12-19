// Wave 3 of the /impeccable pass: placeholders that live in code are not slots to fill, the Finish list names its overflow,
// the margin's example excerpts read as prose, the Japanese error copy is grammatical, and the spring curve stays on toggles.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
// Namespace imports, so a missing export fails its own assertion rather than the whole file's load.
import * as placeholders from '../src/placeholders.mjs';
import * as rail from '../src/judgment-rail.mjs';
import ja from '../src/locales/ja.ts';

const { findPlaceholders } = placeholders;

test('R2-F5 a 【…】 inside a fenced block or an inline code span is not a placeholder; the same slot in prose still is', () => {
  const md = [
    '本文に【体験談を書く】がある。',
    '',
    '```text',
    'プロンプト例：【検索語】で探して',
    '```',
    '',
    '~~~',
    '〔要確認：コードの中〕',
    '~~~',
    '',
    '設定は `【検索語】` のように書く。〔要確認：出典〕',
  ].join('\n');
  assert.deepEqual(findPlaceholders(md), ['【体験談を書く】', '〔要確認：出典〕']);
  assert.deepEqual(findPlaceholders('`【a b】` と ``【二つ】``'), []);
  assert.deepEqual(findPlaceholders('閉じない ```\n【まだ本文】'), ['【まだ本文】']);
});

test('R2-F5 past three slots the list says how many more, so the count and the list agree', () => {
  const { placeholderItems } = placeholders;
  assert.equal(typeof placeholderItems, 'function');
  const more = n => ja['finish.ask.placeholdersMore'].replace('{n}', String(n));
  assert.equal(placeholderItems(['【一】', '【二】'], more), '【一】 / 【二】');
  assert.equal(placeholderItems(['【一】', '【二】', '【三】'], more), '【一】 / 【二】 / 【三】');
  assert.equal(placeholderItems(['【一】', '【二】', '【三】', '【四】', '【五】'], more), '【一】 / 【二】 / 【三】 / ほか 2 件');
});

test('R2-F17 an example excerpt drops Markdown block and emphasis marks', () => {
  const { plainExcerpt } = rail;
  assert.equal(typeof plainExcerpt, 'function');
  assert.equal(plainExcerpt('#### 参照中の修正事例'), '参照中の修正事例');
  assert.equal(plainExcerpt('- 箇条の一行目\n- **強調**と`コード`'), '箇条の一行目 強調とコード');
  assert.equal(plainExcerpt('1. 番号つき\n> 引用の文'), '番号つき 引用の文');
  assert.equal(plainExcerpt('ふつうの文。#はそのまま'), 'ふつうの文。#はそのまま');
  assert.equal(plainExcerpt('あ'.repeat(40)), `${'あ'.repeat(36)}…`);
});

test('R2-F13 no ungrammatical 戻しられ in the Japanese copy', () => {
  assert.ok(!Object.values(ja).some(v => typeof v === 'string' && v.includes('戻しられ')));
  assert.match(ja['dash.err.restore'], /戻せませんでした/);
  assert.match(ja['dash.err.restorePartial'], /戻せませんでした/);
});

test('the spring curve is kept for toggle thumbs: the setup check mark settles with ease-out', async () => {
  const css = await readFile(new URL('../src/setup.css', import.meta.url), 'utf8');
  const at = css.search(/\.setup-cards\.agent-picker \.setup-radio[\s,{]/);
  assert.ok(at >= 0);
  const rule = css.slice(at, css.indexOf('}', at));
  assert.ok(rule.includes('transition'));
  assert.ok(!rule.includes('--ease-spring'));
  assert.ok(!css.includes('--ease-spring'), 'setup.css must not use --ease-spring');
});
