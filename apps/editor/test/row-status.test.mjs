import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setLang, t } from '../src/i18n.ts';
import { formatRowMeta } from '../src/row-status.ts';

function withLang(lang, fn) {
  setLang(lang);
  try { return fn(); } finally { setLang('ja'); }
}

const NOW = new Date('2026-12-20T07:00:00Z');

function makeDraft(over = {}) {
  return {
    slug: 'sample',
    title: 'Sample draft',
    medium: 'Zenn',
    stage: 'awaiting-confirm',
    lifecycle: 'draft',
    openDecisions: 0,
    placeholders: [],
    due: null,
    dueFrom: null,
    source: 'folder',
    prs: [],
    overridden: false,
    archived: false,
    reasons: [],
    warnings: [],
    updatedAt: '2026-12-20T05:00:00Z',
    ...over,
  };
}

function runMeta(draftOver = {}, ctxOver = {}) {
  const draft = makeDraft(draftOver);
  const stageText = ctxOver.stageText ?? t(`dash.stage.${draft.stage}`);
  return formatRowMeta({
    plain: false,
    shownView: 'mine',
    grouped: true,
    searching: false,
    rawAuthor: '著者',
    now: NOW,
    stageText,
    draft,
    ...ctxOver,
  });
}

test('review-needed draft with unknown/disconnected PR shows only 確認が必要, never 要確認 or PR 状態不明', () => {
  withLang('ja', () => {
    const res = runMeta({
      stage: 'awaiting-confirm',
      prUnchecked: true,
      prs: [{ url: 'https://github.com/example/site/pull/161', number: 161, state: 'unknown', via: 'record', error: 'GitHub との連携はオフです' }],
      warnings: ['PR #161: GitHub との連携はオフです', 'PR の状態を確認できませんでした'],
      reasons: ['PR の状態を確認できません。編集が終わっていない対象が 1 件あります'],
    });
    assert.equal(res.status?.kind, 'stage');
    assert.equal(res.status?.label, '確認が必要');
    assert.ok(res.status?.title?.includes('PR #161'), 'unknown PR detail tucked into tooltip');
    assert.equal(res.contextParts.length, 0);
  });

  withLang('en', () => {
    const res = runMeta({
      stage: 'awaiting-confirm',
      prUnchecked: true,
      prs: [{ url: 'https://github.com/example/site/pull/161', number: 161, state: 'unknown', via: 'record', error: 'offline' }],
      warnings: ['PR #161: offline'],
    });
    assert.equal(res.status?.kind, 'stage');
    assert.equal(res.status?.label, 'Needs your review');
    assert.ok(res.status?.title?.includes('PR #161'));
  });
});

test('review-needed draft with non-PR warning still emits only 確認が必要 and folds warning into tooltip', () => {
  withLang('ja', () => {
    const res = runMeta({
      stage: 'awaiting-confirm',
      warnings: ['article.yaml を読み込めませんでした'],
    });
    assert.equal(res.status?.kind, 'stage');
    assert.equal(res.status?.label, '確認が必要');
    assert.ok(res.status?.title?.includes('article.yaml'));
  });
});

test('clean draft with disconnected/unknown PR suppresses 状態不明 and 要確認 spam', () => {
  withLang('ja', () => {
    const res = runMeta({
      stage: 'writing',
      prUnchecked: true,
      prs: [{ url: 'https://github.com/example/site/pull/172', number: 172, state: 'unknown', via: 'record', error: 'GitHub との連携はオフです' }],
      warnings: ['PR #172: GitHub との連携はオフです', 'PR の状態を確認できませんでした'],
    });
    assert.equal(res.status, null);
    assert.equal(res.hasInlineMeta, false);
    assert.ok(res.tooltipNotes.some(n => n.includes('PR #172')));
  });
});

test('clean draft with genuine non-PR warning surfaces single calm 要確認 badge', () => {
  withLang('ja', () => {
    const res = runMeta({
      stage: 'writing',
      warnings: ['status.override.json を読み込めませんでした'],
    });
    assert.equal(res.status?.kind, 'warn');
    assert.equal(res.status?.label, '要確認');
    assert.ok(res.status?.title?.includes('status.override.json'));
  });
});

test('clean draft without warnings or PRs emits zero inline status metadata', () => {
  withLang('ja', () => {
    const res = runMeta({ stage: 'writing' });
    assert.equal(res.status, null);
    assert.equal(res.hasInlineMeta, false);
  });
});

test('done draft with known open PR and CI failure surfaces actionable PR + CI without duplicate review text', () => {
  withLang('ja', () => {
    const res = runMeta({
      lifecycle: 'done',
      stage: 'gate-ci',
      prs: [{
        url: 'https://github.com/example/site/pull/201',
        number: 201,
        state: 'open',
        via: 'record',
        ci: { state: 'failure', total: 2, failing: ['lint'], pending: 0 },
        gate: { verdict: 'BLOCKED', headSha: 'abc1234', stale: false, at: '2026-12-20T00:00:00Z', url: null },
        unresolvedReviews: 2,
      }],
    }, { shownView: 'done' });
    assert.equal(res.status?.kind, 'pr');
    assert.equal(res.status?.label, 'PR #201 オープン');
    assert.equal(res.status?.ci?.label, 'CI 失敗');
    assert.equal(res.status?.gate?.verdict, 'BLOCKED');
    assert.equal(res.status?.unresolved, '未解決 2');
  });
});

test('done draft with known merged PR surfaces single calm merged PR badge', () => {
  withLang('ja', () => {
    const res = runMeta({
      lifecycle: 'done',
      stage: 'published',
      prs: [{ url: 'https://github.com/example/site/pull/165', number: 165, state: 'merged', via: 'record' }],
    }, { shownView: 'done' });
    assert.equal(res.status?.kind, 'pr');
    assert.equal(res.status?.label, 'PR #165 マージ済み');
    assert.equal(res.status?.ci, undefined);
  });
});

test('done draft with unknown PR or guessed PR suppresses inline PR badge', () => {
  withLang('ja', () => {
    const unknownRes = runMeta({
      lifecycle: 'done',
      stage: 'confirmed',
      prUnchecked: true,
      prs: [{ url: 'https://github.com/example/site/pull/165', number: 165, state: 'unknown', via: 'record', error: 'offline' }],
      warnings: ['PR #165: offline'],
    }, { shownView: 'done' });
    assert.equal(unknownRes.status, null);

    const guessedRes = runMeta({
      lifecycle: 'done',
      stage: 'confirmed',
      prs: [{ url: 'https://github.com/example/site/pull/999', number: 999, state: 'merged', via: 'report' }],
      warnings: ['PR #999 は、報告の記載かブランチ名から推測しました。完了の判定には使いません'],
    }, { shownView: 'done' });
    assert.equal(guessedRes.status, null);
  });
});

test('AI working and unfinished edits take single-indicator priority without duplicating review badges', () => {
  withLang('ja', () => {
    const aiRes = runMeta({ stage: 'awaiting-confirm', aiWorking: true, warnings: ['some warning'] });
    assert.equal(aiRes.status?.kind, 'ai');
    assert.equal(aiRes.status?.label, 'AI 作業中');

    const unfinishedRes = runMeta({ lifecycle: 'done', stage: 'confirmed', edited: true }, { shownView: 'done' });
    assert.equal(unfinishedRes.status?.kind, 'unfinished');
    assert.equal(unfinishedRes.status?.label, '未完了の編集あり');
  });
});

test('awaiting-decision and open placeholders each emit one calm indicator with due date as context', () => {
  withLang('ja', () => {
    const deciding = runMeta({
      stage: 'awaiting-decision',
      openDecisions: 3,
      due: '2026-12-05',
      dueFrom: 'brief',
    });
    assert.equal(deciding.status?.kind, 'stage');
    assert.equal(deciding.status?.label, '回答が必要 (3)');
    assert.deepEqual(deciding.contextParts, ['期限 2026-12-05']);

    const placeholder = runMeta({
      stage: 'awaiting-confirm',
      openDecisions: 1,
      placeholders: ['要確認：数字'],
    });
    assert.equal(placeholder.status?.kind, 'open');
    assert.equal(placeholder.status?.label, '要回答 1');
    assert.ok(placeholder.status?.title?.includes('要確認：数字'));
  });
});

test('archived view and search-archived rows show calm archive status without review noise', () => {
  withLang('ja', () => {
    const autoArchived = runMeta({
      archived: true,
      archivedBy: 'auto',
      autoArchivedAt: '2026-12-18T00:00:00Z',
    }, { shownView: 'archived' });
    assert.equal(autoArchived.status?.kind, 'archive-source');
    assert.equal(autoArchived.status?.testId, 'archive-source-auto');
    assert.ok(autoArchived.status?.label.includes('自動'));

    const manualNewVersion = runMeta({
      archived: true,
      archivedBy: 'author',
      hasNewVersion: true,
    }, { shownView: 'archived' });
    assert.equal(manualNewVersion.status?.testId, 'archive-source-manual');
    assert.equal(manualNewVersion.newVersionTag?.testId, 'badge-new-version');

    const searchHit = runMeta({ archived: true }, { shownView: 'mine', searching: true });
    assert.equal(searchHit.status?.kind, 'archived-tag');
    assert.equal(searchHit.status?.label, 'アーカイブ');
  });
});

test('plain folder mode preserves folder label and single state indicator', () => {
  withLang('ja', () => {
    const editing = runMeta({ folder: 'Blog/Tech', edited: true, stage: 'writing' }, { plain: true });
    assert.equal(editing.folder, 'Blog / Tech');
    assert.equal(editing.status?.kind, 'plain-state');
    assert.equal(editing.status?.variant, 'editing');
    assert.equal(editing.status?.label, '編集中');

    const done = runMeta({ folder: '', lifecycle: 'done', stage: 'finished' }, { plain: true, shownView: 'done' });
    assert.equal(done.folder, '直下');
    assert.equal(done.status?.kind, 'plain-state');
    assert.equal(done.status?.variant, 'finished');
  });
});
