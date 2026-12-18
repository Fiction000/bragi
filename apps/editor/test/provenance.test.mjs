import { test } from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDecision, proposeDecision } from '@wle/core';
import { createEditorServer } from '../server.mjs';
import { isHostAbsolutePath, normalizeSourceForApi, resolveDraftSource } from '../provenance.mjs';
import { articleTitleFor, sourceDraft, storedTitle, withArticleTitle } from '../src/provenance.mjs';
import { formatLedgerSource, formatProvenance } from '../src/display-names.ts';

async function trySymlink(target, link, type = 'dir') {
  try { await symlink(target, link, type); return true; }
  catch (e) { if (process.platform === 'win32' && e.code === 'EPERM') return false; throw e; }
}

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

test('sourceDraft normalizes intra-drafts relative segments and rejects escapes, dots, absolute paths, and unsafe characters', () => {
  assert.equal(sourceDraft('drafts/./essay/editor-run/e#E00'), 'essay');
  assert.equal(sourceDraft('drafts/other/../essay/editor-run/e#E00'), 'essay');
  assert.equal(sourceDraft('drafts/essay/sub/../v1/e#E00 (title: 題)'), 'essay');

  for (const bad of [
    'drafts/../../../../etc/passwd',
    'drafts/../../../../Store/Workspace/Projects/Editorial/drafts/essay/v1/e#E00',
    'drafts/essay/../../outside/secret.md',
    'drafts/../drafts-evil/essay/v1/e#E00',
    'drafts/..',
    'drafts/.',
    'drafts/essay/..',
    'drafts/essay',
    'drafts//etc/passwd',
    'drafts/\\essay\\v1\\e',
    'drafts/essay/v1\\e',
    'drafts/essay/v1\0/e',
    '/opt/writer/drafts/essay/v1/e#E00',
    'D:\\writer\\drafts\\essay\\v1\\e#E00',
  ]) {
    assert.equal(sourceDraft(bad), null, `expected null for ${JSON.stringify(bad)}`);
  }

  assert.equal(
    formatProvenance({ meta: { draft: null, kind: 'structure', source: 'drafts/../../../../etc/passwd' } }, { '..': 'bad', passwd: 'bad' }),
    '構成',
  );
  assert.deepEqual(
    formatLedgerSource('drafts/../../../../etc/passwd', { '..': 'bad' }),
    { label: '記録元不明', anchor: null },
  );
});

test('proposals and ledger APIs normalize symlink-relative drafts/ sources inside draftsRoot, reject escapes and symlinks out, and never leak host paths', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-prov-'));
  try {
    const storeWorkspace = path.join(tmp, 'Store', 'Workspace');
    const realDrafts = path.join(storeWorkspace, 'Projects', 'Editorial', 'drafts');
    const slug = 'night-train-20261205';
    const runDir = path.join(realDrafts, slug, 'editor-run-v2');
    const siblingDrafts = path.join(storeWorkspace, 'Projects', 'Editorial', 'drafts-evil', slug, 'v1');
    const outsideDir = path.join(tmp, 'outside-secret');
    const led = path.join(tmp, 'ledger');
    const prop = path.join(tmp, 'proposals');

    await mkdir(runDir, { recursive: true });
    await mkdir(siblingDrafts, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await writeFile(path.join(outsideDir, 'secret.md'), 'top secret\n');

    const linkRoot = path.join(tmp, 'Workspace Link');
    const hasLinkRoot = await trySymlink(path.join('Store', 'Workspace'), linkRoot, 'dir');
    const draftsRoot = hasLinkRoot
      ? path.join(linkRoot, 'Projects', 'Editorial', 'drafts')
      : realDrafts;

    const hasEscapeLink = await trySymlink(outsideDir, path.join(realDrafts, 'escape-link'), 'dir');
    const hasDanglingLink = await trySymlink(path.join(tmp, 'does-not-exist-outside'), path.join(realDrafts, 'dangling-link'), 'dir');

    const symlinkRelSource = `drafts/../../../../Store/Workspace/Projects/Editorial/drafts/${slug}/editor-run-v2/draft-v2#E02`;
    const symlinkRelWithTitle = `drafts/../../../../Store/Workspace/Projects/Editorial/drafts/${slug}/editor-run-v2/draft-v2#E01 (title: 終電の設計)`;

    const mkProp = (pSlug, source, kind = 'structure') => proposeDecision(prop, led, {
      slug: pSlug, proposed_by: 'Bragi', scope: 'global', medium: null, draft: null, kind, source, body: `候補 ${pSlug} の本文。`,
    }, '2026-12-09');

    if (hasLinkRoot) {
      await mkProp('symlink-rel', symlinkRelSource);
      await mkProp('symlink-rel-title', symlinkRelWithTitle);
    }
    await mkProp('intra-rel', `drafts/other/../${slug}/editor-run-v2/draft-v2#E00`);
    await mkProp('normal-draft', `drafts/${slug}/copy-review-report.md#Q09（補足メモ）`);
    await mkProp('deleted-draft', 'drafts/deleted-essay-20261101/editor-run/e#E00 (title: 消えた記事)');
    await mkProp('non-draft', 'Research/Notes/Records/R-019 home-edit-pair.md（理由は未提示）');
    await mkProp('escape-etc', 'drafts/../../../../etc/passwd');
    await mkProp('escape-other-drafts', `drafts/../../../../OtherStore/drafts/${slug}/editor-run-v2/draft-v2#E00`);
    await mkProp('escape-sibling', `drafts/../drafts-evil/${slug}/v1/e#E00`);
    await mkProp('escape-nested', `drafts/${slug}/../../outside-secret/secret.md`);
    await mkProp('abs-posix', '/opt/writer/secret/notes.md');
    await mkProp('abs-win', 'D:\\writer\\secret\\notes.md');
    await mkProp('abs-unc', '\\\\server\\share\\secret.md');
    await mkProp('abs-after-drafts', 'drafts//opt/writer/secret.md');
    await mkProp('abs-inside-after-drafts', `drafts/${realDrafts.split(path.sep).join('/')}/${slug}/editor-run-v2/draft-v2#E00`);
    await mkProp('escape-host', 'drafts/../../../../opt/writer/secret.md');
    if (hasEscapeLink) {
      await mkProp('symlink-escape', 'drafts/escape-link/secret.md');
      await mkProp('symlink-escape-missing', 'drafts/escape-link/missing/deep/file.md');
    }
    if (hasDanglingLink) {
      await mkProp('dangling-escape', 'drafts/dangling-link/file.md');
      await mkProp('dangling-escape-deep', 'drafts/dangling-link/sub/file.md');
    }

    await createDecision(led, {
      id: 'D-2026-12-09-symlink-rel',
      scope: 'global',
      kind: 'phrasing',
      status: 'active',
      decided_by: '著者',
      decided_at: '2026-12-09',
      source: hasLinkRoot ? symlinkRelSource : `drafts/other/../${slug}/editor-run-v2/draft-v2#E02`,
      body: '台帳の判断。',
    });
    await createDecision(led, {
      id: 'D-2026-12-09-escape-etc',
      scope: 'global',
      kind: 'phrasing',
      status: 'active',
      decided_by: '著者',
      decided_at: '2026-12-09',
      source: 'drafts/../../../../etc/passwd',
      body: '脱出テストの判断。',
    });

    const server = await createEditorServer({ draftsRoot, ledgerDir: led, proposalsDir: prop, port: 0, github: null, taskNotesDir: null });
    const origin = `http://127.0.0.1:${server.address().port}`;
    try {
      const propRes = await (await fetch(`${origin}/api/proposals`)).json();
      const bySlug = new Map(propRes.proposals.map(p => [p.meta.id.replace(/^P-2026-12-09-/, ''), p]));
      const titles = { [slug]: '随筆【試作】終電の設計（改稿）メモ' };
      const cleanedTitle = '随筆【試作】終電の設計 改稿 メモ';

      if (hasLinkRoot) {
        const p = bySlug.get('symlink-rel');
        assert.equal(p.meta.source, `drafts/${slug}/editor-run-v2/draft-v2#E02`);
        assert.equal(sourceDraft(p.meta.source), slug);
        assert.equal(articleTitleFor(p.meta.source, titles), cleanedTitle);
        assert.equal(formatProvenance(p, titles), `「${cleanedTitle}」の直しから`);

        const pt = bySlug.get('symlink-rel-title');
        assert.equal(pt.meta.source, `drafts/${slug}/editor-run-v2/draft-v2#E01 (title: 終電の設計)`);
        assert.equal(articleTitleFor(pt.meta.source, titles), cleanedTitle);
        assert.equal(articleTitleFor(pt.meta.source, {}), '終電の設計');
      }

      assert.equal(bySlug.get('intra-rel').meta.source, `drafts/${slug}/editor-run-v2/draft-v2#E00`);
      assert.equal(articleTitleFor(bySlug.get('intra-rel').meta.source, titles), cleanedTitle);

      assert.equal(bySlug.get('normal-draft').meta.source, `drafts/${slug}/copy-review-report.md#Q09（補足メモ）`);
      assert.equal(articleTitleFor(bySlug.get('normal-draft').meta.source, titles), cleanedTitle);

      assert.equal(bySlug.get('deleted-draft').meta.source, 'drafts/deleted-essay-20261101/editor-run/e#E00 (title: 消えた記事)');
      assert.equal(articleTitleFor(bySlug.get('deleted-draft').meta.source, titles), '消えた記事');
      await assert.rejects(access(path.join(realDrafts, 'deleted-essay-20261101')), { code: 'ENOENT' });

      assert.equal(bySlug.get('non-draft').meta.source, 'Research/Notes/Records/R-019 home-edit-pair.md（理由は未提示）');
      assert.equal(formatProvenance(bySlug.get('non-draft'), titles), '構成');

      for (const badKey of [
        'escape-etc',
        'escape-other-drafts',
        'escape-sibling',
        'escape-nested',
        'abs-posix',
        'abs-win',
        'abs-unc',
        'abs-after-drafts',
        'abs-inside-after-drafts',
        'escape-host',
        ...(hasEscapeLink ? ['symlink-escape', 'symlink-escape-missing'] : []),
        ...(hasDanglingLink ? ['dangling-escape', 'dangling-escape-deep'] : []),
      ]) {
        const bad = bySlug.get(badKey);
        assert.equal(bad.meta.source, '', `${badKey}: source must be redacted`);
        assert.equal(sourceDraft(bad.meta.source), null, `${badKey}: sourceDraft must be null`);
        assert.equal(articleTitleFor(bad.meta.source, titles), null, `${badKey}: articleTitleFor must be null`);
        assert.equal(formatProvenance(bad, titles), '構成', `${badKey}: UI must fall back to kind`);
      }

      for (const p of propRes.proposals) {
        assert.doesNotMatch(p.meta.source, /^\/|^\\|^[A-Za-z]:[\\/]|\/opt\/|\/etc\/|\.\./, `leaked path in ${p.meta.id}: ${p.meta.source}`);
      }

      const ledRes = await (await fetch(`${origin}/api/ledger`)).json();
      const ledById = new Map(ledRes.decisions.map(d => [d.meta.id, d]));
      assert.equal(ledById.get('D-2026-12-09-symlink-rel').meta.source, `drafts/${slug}/editor-run-v2/draft-v2#E02`);
      assert.equal(articleTitleFor(ledById.get('D-2026-12-09-symlink-rel').meta.source, titles), cleanedTitle);
      assert.equal(ledById.get('D-2026-12-09-escape-etc').meta.source, '');
      assert.deepEqual(formatLedgerSource(ledById.get('D-2026-12-09-escape-etc').meta.source, titles), { label: '記録元不明', anchor: null });
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('resolveDraftSource and normalizeSourceForApi enforce strict containment, nested symlink rejection, and fail-closed defaults', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wle-prov-unit-'));
  try {
    const draftsRoot = path.join(tmp, 'drafts');
    const outside = path.join(tmp, 'outside');
    await mkdir(path.join(draftsRoot, 'essay', 'sub'), { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(path.join(outside, 'secret.md'), 'secret');

    const hasNestedLink = await trySymlink(outside, path.join(draftsRoot, 'essay', 'sub', 'out-link'), 'dir');

    assert.deepEqual(await resolveDraftSource('drafts/essay/editor-run/e#E00', draftsRoot), {
      source: 'drafts/essay/editor-run/e#E00',
      draft: 'essay',
      relativePath: 'essay/editor-run/e',
    });
    assert.deepEqual(await resolveDraftSource('drafts/a/../essay/./sub/file (2).md#Q01', draftsRoot), {
      source: 'drafts/essay/sub/file (2).md#Q01',
      draft: 'essay',
      relativePath: 'essay/sub/file (2).md',
    });

    for (const bad of ['drafts/..', 'drafts/.', 'drafts/essay/..', 'drafts/essay', 'drafts//etc/passwd', 'drafts/essay\\v1\\e', 'drafts/essay/v1\0/e', 'drafts/D:/temp/file.ini']) {
      assert.equal(await resolveDraftSource(bad, draftsRoot), null, `expected null for ${JSON.stringify(bad)}`);
    }
    assert.equal(await resolveDraftSource('drafts/essay/v1/e', path.join(tmp, 'no-such-drafts')), null);
    assert.equal(await resolveDraftSource('drafts/essay/v1/e', null), null);

    if (hasNestedLink) {
      assert.equal(await resolveDraftSource('drafts/essay/sub/out-link/secret.md', draftsRoot), null);
      assert.equal(await resolveDraftSource('drafts/essay/sub/out-link/missing/file.md', draftsRoot), null);
    }

    assert.equal(isHostAbsolutePath('/opt/writer/secret.md'), true);
    assert.equal(isHostAbsolutePath('D:\\writer\\secret.md'), true);
    assert.equal(isHostAbsolutePath('\\\\server\\share\\file.md'), true);
    assert.equal(isHostAbsolutePath('Research/Notes/file.md'), false);
    assert.equal(await normalizeSourceForApi('Research/../../etc/passwd', draftsRoot), '');
    assert.equal(await normalizeSourceForApi('/opt/writer/secret.md (title: 偽)', draftsRoot), '');
    assert.equal(await normalizeSourceForApi('synthetic#Q02', draftsRoot), 'synthetic#Q02');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
