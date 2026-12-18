import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ja from '../src/locales/ja.ts';
import en from '../src/locales/en.ts';
import { t, getLang, setLang, resolveLang, localeTag } from '../src/i18n.ts';

const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');
const JAPANESE = /[\u3000-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uff00-\uffef]/;
const forms = value => (typeof value === 'string' ? [value] : Object.values(value));
const placeholders = text => [...text.matchAll(/\{(\w+)\}/g)].map(m => m[1]).sort().join(',');

test('ja and en have exactly the same keys', () => {
  const only = (a, b) => Object.keys(a).filter(key => !(key in b));
  assert.deepEqual(only(ja, en), [], 'keys only in ja');
  assert.deepEqual(only(en, ja), [], 'keys only in en');
  assert.ok(Object.keys(ja).length > 100, 'the dictionary is actually populated');
});

test('every en message has the same placeholders as its ja message and no Japanese', () => {
  for (const key of Object.keys(ja)) {
    const want = placeholders(forms(ja[key]).join(' '));
    const entry = en[key];
    if (typeof entry === 'string') {
      assert.ok(entry.trim() !== '', `${key} is empty in en`);
      assert.equal(placeholders(entry), want, `${key}: placeholders differ`);
      assert.doesNotMatch(entry, JAPANESE, `${key}: Japanese in en`);
    } else {
      assert.ok(entry.one.trim() !== '' && entry.other.trim() !== '', `${key} is empty in en`);
      assert.equal(placeholders(entry.other), want, `${key}.other: placeholders differ`);
      const onePh = placeholders(entry.one);
      const wantWithoutN = [...ja[key].matchAll(/\{(\w+)\}/g)].map(m => m[1]).filter(p => p !== 'n').sort().join(',');
      assert.ok(onePh === want || onePh === wantWithoutN, `${key}.one: placeholders differ (got "${onePh}", want "${want}" or "${wantWithoutN}")`);
      assert.doesNotMatch(entry.one, JAPANESE, `${key}.one: Japanese in en`);
      assert.doesNotMatch(entry.other, JAPANESE, `${key}.other: Japanese in en`);
    }
    for (const form of forms(ja[key])) assert.ok(form !== '' || key.endsWith('.empty'), `${key} is empty in ja`);
  }
});

test('resolveLang: ?lang= beats the stored choice, which beats the browser language', () => {
  assert.equal(resolveLang({ search: '?lang=en', stored: 'ja', languages: ['ja-JP'] }), 'en');
  assert.equal(resolveLang({ search: '', stored: 'en', languages: ['ja-JP'] }), 'en');
  assert.equal(resolveLang({ search: '?a=1&lang=ja', stored: null, languages: ['en-US'] }), 'ja');
  assert.equal(resolveLang({ search: '', stored: null, languages: ['ja-JP', 'en-US'] }), 'ja');
  assert.equal(resolveLang({ search: '', stored: null, languages: ['fr-FR', 'ja'] }), 'ja');
  assert.equal(resolveLang({ search: '', stored: null, languages: ['en-GB'] }), 'en');
});

test('resolveLang: unsupported values fall through; unknown browser languages get English', () => {
  assert.equal(resolveLang({ search: '?lang=xx', stored: 'zz', languages: ['ja'] }), 'ja');
  assert.equal(resolveLang({ search: '?lang=auto', stored: 'en', languages: ['ja'] }), 'ja');
  assert.equal(resolveLang({ search: '', stored: null, languages: ['fr-FR'] }), 'en');
  assert.equal(resolveLang({}), 'en');
});

test('t(): ja is the default outside a browser, interpolates, and picks plural forms in en', () => {
  assert.equal(getLang(), 'ja');
  assert.equal(t('side.group.drafts'), ja['side.group.drafts']);
  setLang('en');
  try {
    assert.equal(getLang(), 'en');
    assert.equal(localeTag(), 'en-US');
    assert.equal(t('side.group.drafts'), en['side.group.drafts']);
    assert.equal(t('suggestion.count', { n: 1 }), en['suggestion.count'].one.replace('{n}', '1'));
    assert.equal(t('suggestion.count', { n: 3 }), en['suggestion.count'].other.replace('{n}', '3'));
    assert.equal(t('no.such.key'), 'no.such.key');
  } finally { setLang('ja'); }
  assert.equal(localeTag(), 'ja-JP');
  assert.equal(t('suggestion.count', { n: 3 }), ja['suggestion.count'].replace('{n}', '3'));
});

// Japanese that must stay in code: it is data produced by another component, not screen text. Each entry needs a reason.
const ALLOWED = [
  { file: 'review-panel.tsx', text: "'本文'", reason: 'heading packages/core gives the part before the first heading; compared, never shown' },
  { file: 'placeholders.mjs', text: '要確認|要入力|未記入', reason: 'the words that mark a note in the text as still open, matched against the text and never shown' },
  { file: 'settings.tsx', text: "'日本語'", reason: "a language is named in its own language in the language switch, whichever language the screen is in" },
];

function sources(dir) {
  return readdirSync(dir).flatMap(name => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return name === 'locales' ? [] : sources(full);
    return /\.(tsx?|mts|mjs)$/.test(name) ? [full] : [];
  });
}

test('no Japanese is left outside the dictionaries in apps/editor/src', () => {
  const found = [];
  for (const file of sources(src)) {
    const rel = path.relative(src, file);
    readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
      if (!JAPANESE.test(line)) return;
      const rest = ALLOWED.filter(a => a.file === rel).reduce((l, a) => l.split(a.text).join(''), line);
      if (JAPANESE.test(rest)) found.push(`${rel}:${i + 1}: ${line.trim().slice(0, 100)}`);
    });
  }
  assert.deepEqual(found, []);
});

test('every literal t() key used in src exists in the dictionary', () => {
  const missing = [];
  for (const file of sources(src)) {
    for (const m of readFileSync(file, 'utf8').matchAll(/\bt\(\s*'([\w.-]+)'/g)) if (!(m[1] in ja)) missing.push(`${path.relative(src, file)}: ${m[1]}`);
  }
  assert.deepEqual(missing, []);
});

test('resolveLang: the server-set language (BRAGI_LANG) beats the browser but not an explicit or stored choice', () => {
  assert.equal(resolveLang({ search: '', stored: null, configured: 'ja', languages: ['en-JP', 'ja-JP'] }), 'ja');
  assert.equal(resolveLang({ search: '', stored: 'en', configured: 'ja', languages: ['ja-JP'] }), 'en');
  assert.equal(resolveLang({ search: '?lang=en', stored: null, configured: 'ja', languages: [] }), 'en');
  assert.equal(resolveLang({ search: '', stored: null, configured: 'xx', languages: ['ja-JP'] }), 'ja');
});

test('ja copy: Before/After labels are localized, rename title/submit follow spec, and numbers have a half-width space before units', () => {
  assert.equal(ja['example.before'], '直す前');
  assert.equal(ja['example.after'], '直した後');
  assert.doesNotMatch(ja['example.err.same'], /\b(Before|After)\b/);

  assert.equal(ja['draft.rename.title'], 'ファイル名を変更');
  assert.equal(ja['draft.rename.submit'], '変更');
  assert.equal(en['draft.rename.title'], 'Rename file');
  assert.equal(en['draft.rename.submit'], 'Rename');

  const UNSPACED_UNIT = /(?:\{(?:n|done|applied|dismissed|withReason|total|k)\}|\d)(?:件|か所|本|秒|分|時間|字|段落|項目|フォルダ|MB)/;
  const bad = Object.entries(ja).filter(([, value]) => UNSPACED_UNIT.test(value)).map(([key, value]) => `${key}: ${value}`);
  assert.deepEqual(bad, []);
});

test('PR 2 naming invariants: retired keys removed, forbidden legacy terms absent, straight apostrophes in en, official tagline set', () => {
  for (const retired of ['side.library', 'side.published', 'dash.sectionAgents', 'dash.sectionRest']) {
    assert.equal(Object.hasOwn(ja, retired), false, `retired key still in ja: ${retired}`);
    assert.equal(Object.hasOwn(en, retired), false, `retired key still in en: ${retired}`);
  }

  assert.equal(ja['setup.brand.tagline'], 'その直し、AIが覚えます。');
  assert.equal(en['setup.brand.tagline'], 'Your edits, remembered by AI.');

  const bannedJa = ['判断台帳', '採否待ち', '片付けたもの', 'エージェント・CI', '公開待ち', '公開済み', 'ライブラリ', '修正事例', '確定待ち', '判断待ち'];
  for (const term of bannedJa) {
    const hits = Object.entries(ja).filter(([, v]) => v.includes(term)).map(([k]) => k);
    assert.deepEqual(hits, [], `forbidden JA legacy term "${term}" found in: ${hits.join(', ')}`);
  }

  const bannedEn = ['Decision ledger', 'decision ledger', 'Judgments ledger', 'Put away', 'put away', 'Agents & CI', 'To decide'];
  for (const term of bannedEn) {
    const hits = Object.entries(en).filter(([, v]) => forms(v).some(s => s.includes(term))).map(([k]) => k);
    assert.deepEqual(hits, [], `forbidden EN legacy term "${term}" found in: ${hits.join(', ')}`);
  }

  const curly = Object.entries(en).filter(([, v]) => forms(v).some(s => s.includes('\u2019'))).map(([k]) => k);
  assert.deepEqual(curly, [], `curly apostrophes found in en.ts: ${curly.join(', ')}`);

  assert.equal(ja['scope.global'], '共通');
  assert.equal(en['scope.global'], 'Everywhere');
  assert.equal(ja['example.showRetired'], '無効な修正例も表示');
  assert.equal(en['example.showRetired'], 'Show examples that are off');
  assert.equal(ja['conflict.manualNote'], '両方の変更を表示しています。編集してから解決してください。');
  assert.equal(ja['dash.viaReport'], 'レビュー報告から推測した PR');
  assert.equal(en['queue.prev'], 'Previous suggested rule');
  assert.equal(en['queue.next'], 'Next suggested rule');
  assert.equal(en['judge.none'], "Bragi hasn't looked for rules in this document yet.");
});

test('user-facing locales contain no internal Orca references and include Mode A empty-state guidance', () => {
  for (const [lang, dict] of [['ja', ja], ['en', en]]) {
    const leaks = Object.entries(dict)
      .filter(([, value]) => forms(value).some(text => /\borca\b/i.test(text)))
      .map(([key]) => `${lang}:${key}`);
    assert.deepEqual(leaks, []);
    assert.ok(dict['dash.emptyHintSubmit'].includes('{cmd}'), `${lang}: submit hint`);
    assert.ok(dict['dash.emptyHintMore'].includes('{connect}') && dict['dash.emptyHintMore'].includes('{desktop}'), `${lang}: connect/desktop hint`);
    assert.ok(dict['setup.agent.none.name'].trim().length > 0, `${lang}: no-agent setup option`);
  }
});
