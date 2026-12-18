import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setLang } from '../src/i18n.ts';
import {
  formatCandidateScope,
  formatLedgerSource,
  formatProvenance,
  formatScope,
  mediumLabel,
  shortSource,
  sourceLabel,
} from '../src/display-names.ts';

function withLang(lang, fn) {
  setLang(lang);
  try { return fn(); } finally { setLang('ja'); }
}

test('mediumLabel maps known internal medium IDs in ja and en, and preserves custom names', () => {
  withLang('ja', () => {
    assert.equal(mediumLabel('article'), '記事');
    assert.equal(mediumLabel('Article'), '記事');
    assert.equal(mediumLabel('note'), 'ノート');
    assert.equal(mediumLabel('blog'), 'ブログ');
    assert.equal(mediumLabel('book'), '書籍');
    assert.equal(mediumLabel('doc'), 'ドキュメント');
    assert.equal(mediumLabel('docs'), 'ドキュメント');
    assert.equal(mediumLabel('essay'), 'エッセイ');
    assert.equal(mediumLabel('column'), 'コラム');
    assert.equal(mediumLabel('newsletter'), 'ニュースレター');
    assert.equal(mediumLabel('explainer'), '解説記事');
    assert.equal(mediumLabel('エッセイ'), 'エッセイ');
    assert.equal(mediumLabel('Zenn'), 'Zenn');
    assert.equal(mediumLabel('  '), '');
  });
  withLang('en', () => {
    assert.equal(mediumLabel('article'), 'Article');
    assert.equal(mediumLabel('note'), 'Note');
    assert.equal(mediumLabel('blog'), 'Blog');
    assert.equal(mediumLabel('book'), 'Book');
    assert.equal(mediumLabel('doc'), 'Doc');
    assert.equal(mediumLabel('docs'), 'Docs');
    assert.equal(mediumLabel('essay'), 'Essay');
    assert.equal(mediumLabel('column'), 'Column');
    assert.equal(mediumLabel('newsletter'), 'Newsletter');
    assert.equal(mediumLabel('explainer'), 'Explainer');
    assert.equal(mediumLabel('Zenn'), 'Zenn');
  });
});

test('sourceLabel maps known internal source IDs in ja and en and returns null for unknown IDs', () => {
  withLang('ja', () => {
    assert.equal(sourceLabel('text'), '本文の直し');
    assert.equal(sourceLabel('synthetic'), 'サンプル');
    assert.equal(sourceLabel('synthetic#Q02'), 'サンプル');
    assert.equal(sourceLabel('editor:finish'), '編集完了画面');
    assert.equal(sourceLabel('editor:ledger'), 'スタイルルール');
    assert.equal(sourceLabel('manual'), '手動登録');
    assert.equal(sourceLabel('written by hand'), '手動登録');
    assert.equal(sourceLabel('unknown-internal-id'), null);
    assert.equal(sourceLabel('toString'), null);
  });
  withLang('en', () => {
    assert.equal(sourceLabel('text'), 'Edits to the text');
    assert.equal(sourceLabel('synthetic'), 'Sample');
    assert.equal(sourceLabel('synthetic#Q02'), 'Sample');
    assert.equal(sourceLabel('editor:finish'), 'Finish screen');
    assert.equal(sourceLabel('editor:ledger'), 'Style rules');
    assert.equal(sourceLabel('manual'), 'Manual entry');
    assert.equal(sourceLabel('unknown-internal-id'), null);
  });
});

test('a real file name or path is never read as an internal source ID', () => {
  for (const source of ['review.md', 'text.md', 'notes/review', 'notes\\text', 'sample.mdx#Q01', 'review (2).md']) {
    assert.equal(sourceLabel(source), null, source);
  }
  assert.equal(sourceLabel('review'), 'レビュー');
  assert.deepEqual(formatLedgerSource('review.md#Q03'), { label: '記録元不明', anchor: 'Q03' });
  assert.equal(formatProvenance({ meta: { draft: null, kind: 'phrasing', source: 'drafts/gone/v1/text.md' } }), '言い回し');
});

test('formatProvenance resolves article titles, localizes known IDs, and falls back safely for unknown IDs', () => {
  const proposal = (over = {}) => ({
    meta: { draft: null, kind: 'phrasing', source: 'text', ...over },
  });

  withLang('ja', () => {
    assert.equal(formatProvenance(proposal({ draft: 'my-draft', source: 'synthetic' }), { 'my-draft': '終電の設計' }), '「終電の設計」の直しから');
    assert.equal(formatProvenance(proposal({ source: 'drafts/my-draft/v1/text#E00 (title: 終電の設計)' })), '「終電の設計」の直しから');
    assert.equal(formatProvenance(proposal({ source: 'drafts/my-draft/v1/text#E00' }), { 'my-draft': '終電の設計' }), '「終電の設計」の直しから');
    assert.equal(formatProvenance(proposal({ source: 'text' })), '本文の直しから');
    assert.equal(formatProvenance(proposal({ source: 'drafts/gone/v1/text#E00' })), '本文の直しから');
    assert.equal(formatProvenance(proposal({ source: 'synthetic#Q01' })), 'サンプルから');
    assert.equal(formatProvenance(proposal({ source: 'unknown_internal_42', kind: 'phrasing' })), '言い回し');
    assert.equal(formatProvenance(proposal({ source: 'unknown_internal_42', kind: 'weird_kind' })), '記録元不明');
    assert.doesNotMatch(formatProvenance(proposal({ source: 'text' })), /textから/);
    assert.doesNotMatch(formatProvenance(proposal({ source: 'synthetic' })), /synthetic/);
  });

  withLang('en', () => {
    assert.equal(formatProvenance(proposal({ draft: 'my-draft', source: 'synthetic' }), { 'my-draft': 'Night Train' }), 'From your edits to “Night Train”');
    assert.equal(formatProvenance(proposal({ source: 'drafts/my-draft/v1/text#E00 (title: Night Train)' })), 'From your edits to “Night Train”');
    assert.equal(formatProvenance(proposal({ source: 'text' })), 'Source: Edits to the text');
    assert.equal(formatProvenance(proposal({ source: 'synthetic#Q01' })), 'Source: Sample');
    assert.equal(formatProvenance(proposal({ source: 'unknown_internal_42', kind: 'phrasing' })), 'Phrasing');
    assert.equal(formatProvenance(proposal({ source: 'unknown_internal_42', kind: 'weird_kind' })), 'Unknown source');
    assert.doesNotMatch(formatProvenance(proposal({ source: 'text' })), /From text/i);
    assert.doesNotMatch(formatProvenance(proposal({ source: 'synthetic' })), /synthetic/i);
  });
});

test('formatLedgerSource localizes known source IDs, preserves anchors, and hides unknown raw IDs', () => {
  withLang('ja', () => {
    assert.deepEqual(formatLedgerSource('drafts/essay/v1/text#E00 (title: 終電の設計)'), { label: '「終電の設計」から', anchor: null });
    assert.deepEqual(formatLedgerSource('drafts/gone/v1/text#E00'), { label: '元の原稿は見つかりません', anchor: null });
    assert.deepEqual(formatLedgerSource('synthetic#Q02'), { label: 'サンプル', anchor: 'Q02' });
    assert.deepEqual(formatLedgerSource('text'), { label: '本文の直し', anchor: null });
    assert.deepEqual(formatLedgerSource('unknown_internal_42#Q09'), { label: '記録元不明', anchor: 'Q09' });
  });
  withLang('en', () => {
    assert.deepEqual(formatLedgerSource('drafts/essay/v1/text#E00 (title: Night Train)'), { label: 'From “Night Train”', anchor: null });
    assert.deepEqual(formatLedgerSource('drafts/gone/v1/text#E00'), { label: 'The original document is gone', anchor: null });
    assert.deepEqual(formatLedgerSource('synthetic#Q02'), { label: 'Sample', anchor: 'Q02' });
    assert.deepEqual(formatLedgerSource('text'), { label: 'Edits to the text', anchor: null });
    assert.deepEqual(formatLedgerSource('unknown_internal_42'), { label: 'Unknown source', anchor: null });
  });
});

test('formatScope and formatCandidateScope share one localized format with no raw article', () => {
  withLang('ja', () => {
    assert.equal(formatScope({ scope: 'medium', medium: 'article', draft: null }), '掲載先：記事');
    assert.equal(formatCandidateScope({ scope: 'medium', medium: 'article' }), '掲載先：記事');
    assert.equal(formatScope({ scope: 'medium', medium: 'blog', draft: null }), '掲載先：ブログ');
    assert.equal(formatCandidateScope({ scope: 'medium', medium: 'blog' }), '掲載先：ブログ');
    assert.equal(formatScope({ scope: 'draft', medium: null, draft: 'slug-1' }, { 'slug-1': '記事題名' }), 'この原稿：記事題名');
    assert.equal(formatCandidateScope({ scope: 'draft', medium: null }), 'この原稿');
    assert.equal(formatScope({ scope: 'global', medium: null, draft: null }), 'すべて');
    assert.equal(formatCandidateScope({ scope: 'global', medium: null }), 'すべて');
  });
  withLang('en', () => {
    assert.equal(formatScope({ scope: 'medium', medium: 'article', draft: null }), 'Platform: Article');
    assert.equal(formatCandidateScope({ scope: 'medium', medium: 'article' }), 'Platform: Article');
    assert.equal(formatScope({ scope: 'medium', medium: 'note', draft: null }), 'Platform: Note');
    assert.equal(formatCandidateScope({ scope: 'medium', medium: 'note' }), 'Platform: Note');
    assert.equal(formatScope({ scope: 'global', medium: null, draft: null }), 'Everywhere');
    assert.equal(formatCandidateScope({ scope: 'global', medium: null }), 'Everywhere');
  });
});

test('shortSource extracts filename stem and Q anchor', () => {
  assert.deepEqual(shortSource('drafts/a/report.md#Q09 (title: Foo)'), { name: 'report', anchor: 'Q09' });
  assert.deepEqual(shortSource('synthetic#Q02'), { name: 'synthetic', anchor: 'Q02' });
});
