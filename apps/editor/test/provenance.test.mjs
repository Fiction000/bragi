import { test } from 'node:test';
import assert from 'node:assert/strict';
import { articleTitleFor, sourceDraft, storedTitle, withArticleTitle } from '../src/provenance.mjs';

test('withArticleTitle writes the title into a source once, without brackets or line breaks that would break it', () => {
  const source = 'drafts/essay/editor-run/e#E00';
  assert.equal(withArticleTitle(source, '終電の設計'), 'drafts/essay/editor-run/e#E00 (title: 終電の設計)');
  assert.equal(withArticleTitle(withArticleTitle(source, '終電の設計'), '別の題'), 'drafts/essay/editor-run/e#E00 (title: 終電の設計)');
  assert.equal(withArticleTitle(source, '「橋」（下書き）\n続き (a)'), 'drafts/essay/editor-run/e#E00 (title: 「橋」 下書き 続き a)');
  assert.equal(withArticleTitle(source, '   '), source);
  assert.equal(withArticleTitle(source, null), source);
  assert.equal(Array.from(storedTitle(withArticleTitle(source, 'あ'.repeat(200)))).length, 80);
});

test('storedTitle reads back what withArticleTitle wrote, and nothing from older sources', () => {
  assert.equal(storedTitle('drafts/essay/editor-run/e#E00 (title: 終電の設計)'), '終電の設計');
  assert.equal(storedTitle('drafts/essay/copy-review-report-x.md#Q02'), null);
  assert.equal(storedTitle('synthetic'), null);
  assert.equal(storedTitle('drafts/essay/x.md#Q02 (title: )'), null);
});

test('sourceDraft is the article folder of a drafts/ source, else null', () => {
  assert.equal(sourceDraft('drafts/essay/editor-run/e#E00 (title: x)'), 'essay');
  assert.equal(sourceDraft('drafts/essay-2/review-abc.md#F1'), 'essay-2');
  assert.equal(sourceDraft('synthetic'), null);
  assert.equal(sourceDraft('notes/essay/x'), null);
});

test('articleTitleFor: the list\'s current title first, then the stored one, else null', () => {
  const source = 'drafts/essay/editor-run/e#E00 (title: 古い題)';
  assert.equal(articleTitleFor(source, { essay: '新しい題' }), '新しい題');
  assert.equal(articleTitleFor(source, { other: '別' }), '古い題');
  assert.equal(articleTitleFor(source, undefined), '古い題');
  assert.equal(articleTitleFor('drafts/essay/editor-run/e#E00', { other: '別' }), null);
  assert.equal(articleTitleFor('drafts/essay/x.md#Q02', { essay: '題' }), '題');
  assert.equal(articleTitleFor('drafts/toString/x.md#Q02', {}), null);
});
