import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { sha256Hex } from '@wle/store';
import {
  BragiToolError,
  ConfigError,
  encodeRunKey,
  extractDraftTitle,
  getCandidates,
  loadSettings,
  MAX_REVIEW_REPORT_BYTES,
  MAX_SUBMIT_CONTENT_BYTES,
  readArticleYaml,
  resolveEditorBaseUrl,
  sanitizeSlugFromFilename,
  scanDrafts,
  SourceError,
  submitDraft,
  validateEditorBaseUrl,
} from '../src/index.ts';

async function withTmp(fn: (dir: string) => Promise<void>) {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-submit-')));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('editorUrl validation and resolution precedence', async () => {
  await withTmp(async (dir) => {
    const cfgPath = path.join(dir, 'bragi.config.json');
    await writeFile(cfgPath, JSON.stringify({ vault: dir, editorUrl: 'https://editor.example.com/' }));
    const s = loadSettings({ BRAGI_CONFIG: cfgPath });
    assert.equal(s.editorUrl, 'https://editor.example.com');

    // Flag beats env, env beats config, config beats port fallback.
    assert.equal(resolveEditorBaseUrl('http://127.0.0.1:4327/', { BRAGI_EDITOR_URL: 'https://env.example' }, s), 'http://127.0.0.1:4327');
    assert.equal(resolveEditorBaseUrl(undefined, { BRAGI_EDITOR_URL: 'https://env.example/' }, s), 'https://env.example');
    assert.equal(resolveEditorBaseUrl(undefined, {}, s), 'https://editor.example.com');
    assert.equal(resolveEditorBaseUrl(undefined, { BRAGI_PORT: '4327' }, null), 'http://127.0.0.1:4327');
    assert.equal(resolveEditorBaseUrl(undefined, { PORT: '4399' }, null), 'http://127.0.0.1:4399');
    assert.equal(resolveEditorBaseUrl(undefined, {}, null), 'http://127.0.0.1:4317');

    // Live runtime origin file next to BRAGI_CONFIG is used when PID is alive, and ignored when PID is dead or non-loopback.
    const cfgNoUrl = path.join(dir, 'live', 'bragi.config.json');
    await mkdir(path.dirname(cfgNoUrl), { recursive: true });
    const liveVault = path.join(dir, 'live-vault');
    await mkdir(path.join(liveVault, 'drafts'), { recursive: true });
    await writeFile(cfgNoUrl, JSON.stringify({ vault: liveVault }));
    const originFile = path.join(path.dirname(cfgNoUrl), 'editor-origin.json');
    await writeFile(originFile, JSON.stringify({ origin: 'http://127.0.0.1:43170', pid: process.pid, startedAt: new Date().toISOString() }));

    assert.equal(
      resolveEditorBaseUrl(undefined, { BRAGI_CONFIG: cfgNoUrl }, loadSettings({ BRAGI_CONFIG: cfgNoUrl })),
      'http://127.0.0.1:43170',
    );
    // Explicit BRAGI_EDITOR_URL and config editorUrl still beat live runtime origin.
    assert.equal(
      resolveEditorBaseUrl(undefined, { BRAGI_CONFIG: cfgNoUrl, BRAGI_EDITOR_URL: 'https://override.example' }, loadSettings({ BRAGI_CONFIG: cfgNoUrl })),
      'https://override.example',
    );
    assert.equal(
      resolveEditorBaseUrl(undefined, { BRAGI_CONFIG: cfgNoUrl }, { editorUrl: 'https://cfg.example' }),
      'https://cfg.example',
    );

    // submitDraft uses the live runtime origin end-to-end.
    const submittedLive = await submitDraft(
      { env: { BRAGI_CONFIG: cfgNoUrl } },
      { slug: 'live-origin-post', content: '# Live Origin\n\nBody.\n' },
    );
    assert.ok(submittedLive.editor_url.startsWith('http://127.0.0.1:43170/r/'), submittedLive.editor_url);

    // Stale / dead PID in editor-origin.json is safely ignored and falls back to DEFAULT_EDITOR_PORT.
    await writeFile(originFile, JSON.stringify({ origin: 'http://127.0.0.1:43170', pid: 99999999, startedAt: new Date().toISOString() }));
    assert.equal(
      resolveEditorBaseUrl(undefined, { BRAGI_CONFIG: cfgNoUrl }, loadSettings({ BRAGI_CONFIG: cfgNoUrl }), { isPidAlive: () => false }),
      'http://127.0.0.1:4317',
    );

    // Non-loopback origin in editor-origin.json is rejected/ignored.
    await writeFile(originFile, JSON.stringify({ origin: 'https://evil.example', pid: process.pid, startedAt: new Date().toISOString() }));
    assert.equal(
      resolveEditorBaseUrl(undefined, { BRAGI_CONFIG: cfgNoUrl }, loadSettings({ BRAGI_CONFIG: cfgNoUrl })),
      'http://127.0.0.1:4317',
    );
    assert.equal(validateEditorBaseUrl('http://localhost:4317/'), 'http://localhost:4317');

    // Forbidden URL shapes.
    for (const bad of [
      'http://editor.example.com',
      'https://user:pass@editor.example.com',
      'https://editor.example.com?x=1',
      'https://editor.example.com#top',
      'javascript:alert(1)',
      'ftp://127.0.0.1:4317',
      'not-a-url',
    ]) {
      assert.throws(() => validateEditorBaseUrl(bad), ConfigError, bad);
    }
  });
});

test('1. initial CMS submit creates editor-run-v1, article.yaml, editor_url and is listed by scanDrafts', async () => {
  await withTmp(async (dir) => {
    const drafts = path.join(dir, 'drafts');
    const res = await submitDraft(
      { draftsRoot: drafts, editorUrl: 'https://editor.example.com', env: {} },
      {
        slug: 'my-first-post-20261212',
        content: '---\ntitle: 最初の記事\n---\n\n本文の段落です。\n',
        channel: 'newsletter',
        article: { repo: 'example-org/example-site', branch: 'content/my-first-post' },
      },
    );
    assert.equal(res.created, true);
    assert.equal(res.slug, 'my-first-post-20261212');
    assert.equal(res.title, '最初の記事');
    assert.equal(res.medium, 'newsletter');
    assert.equal(res.target_id, 'main');
    assert.equal(res.version, 'v1');
    assert.equal(res.run_name, 'editor-run-v1');
    assert.equal(res.rel_path, 'my-first-post-20261212/editor-run-v1');
    assert.equal(res.run_key, encodeRunKey('my-first-post-20261212/editor-run-v1'));
    assert.equal(res.editor_url, `https://editor.example.com/r/${res.run_key}/`);
    assert.equal(res.article_yaml_updated, true);
    assert.equal(res.review_report_file, null);

    const art = await readArticleYaml(path.join(drafts, 'my-first-post-20261212', 'article.yaml'));
    assert.equal(art?.medium, 'newsletter');
    assert.equal(art?.record.repo, 'example-org/example-site');
    assert.equal(art?.record.branch, 'content/my-first-post');

    const scan = await scanDrafts(drafts, { taskNotesDir: null });
    assert.equal(scan.drafts.length, 1);
    assert.equal(scan.drafts[0].slug, 'my-first-post-20261212');
    assert.equal(scan.drafts[0].stage, 'awaiting-confirm');
    assert.equal(scan.drafts[0].medium, 'newsletter');
    assert.equal(scan.drafts[0].editorRuns[0].key, res.run_key);
  });
});

test('2 & 3. uncommitted nat-final.md protection (default refuse vs allow_new_version) and post-finish v2', async () => {
  await withTmp(async (dir) => {
    const drafts = path.join(dir, 'drafts');
    const v1 = await submitDraft({ draftsRoot: drafts, editorUrl: 'http://127.0.0.1:4327', env: {} }, { slug: 'protect-me', content: '# V1\n\nOriginal.\n' });
    const editorDir = path.join(drafts, 'protect-me', 'editor-run-v1', '05_final', 'editor', 'main');
    await mkdir(editorDir, { recursive: true });
    const natFinalPath = path.join(editorDir, 'nat-final.md');
    const authorEdit = '# V1\n\nAuthor edited this sentence.\n';
    await writeFile(natFinalPath, authorEdit);

    // Default submission MUST refuse without touching v1 or creating v2.
    await assert.rejects(
      submitDraft({ draftsRoot: drafts, editorUrl: 'http://127.0.0.1:4327', env: {} }, { slug: 'protect-me', content: '# V2\n\nUpdated.\n' }),
      (e: unknown) => {
        assert.ok(e instanceof BragiToolError);
        assert.equal(e.code, 'UNCOMMITTED_EDITS_EXIST');
        assert.equal(e.retryable, false);
        assert.equal(e.active_run_key, v1.run_key);
        assert.equal(e.editor_url, v1.editor_url);
        assert.deepEqual(e.edited_targets, ['main']);
        return true;
      },
    );
    assert.equal(await readFile(natFinalPath, 'utf8'), authorEdit);
    assert.deepEqual((await readdir(path.join(drafts, 'protect-me'))).filter((n) => n.startsWith('editor-run')), ['editor-run-v1']);

    // Explicit allow_new_version creates v2 while keeping v1/nat-final.md byte-identical.
    const v2 = await submitDraft(
      { draftsRoot: drafts, editorUrl: 'http://127.0.0.1:4327', env: {} },
      { slug: 'protect-me', content: '# V2\n\nUpdated.\n', allow_new_version: true },
    );
    assert.equal(v2.created, true);
    assert.equal(v2.run_name, 'editor-run-v2');
    assert.deepEqual(v2.superseded_uncommitted_run, { run_key: v1.run_key, rel_path: v1.rel_path, edited_targets: ['main'] });
    assert.ok(v2.warnings.length > 0);
    assert.equal(await readFile(natFinalPath, 'utf8'), authorEdit);

    // After finishing v2, next submit creates v3 without requiring allow_new_version.
    const v2EditorDir = path.join(drafts, 'protect-me', 'editor-run-v2', '05_final', 'editor', 'main');
    await mkdir(v2EditorDir, { recursive: true });
    await writeFile(path.join(v2EditorDir, 'nat-final.md'), '# V2\n\nFinished edit.\n');
    await writeFile(path.join(v2EditorDir, 'finished.json'), JSON.stringify({ id: 'main', finishedAt: '2026-12-12T00:00:00Z' }));
    const v3 = await submitDraft({ draftsRoot: drafts, editorUrl: 'http://127.0.0.1:4327', env: {} }, { slug: 'protect-me', content: '# V3\n\nNext.\n' });
    assert.equal(v3.run_name, 'editor-run-v3');
    assert.equal(v3.superseded_uncommitted_run, undefined);
  });
});

test('4. unversioned legacy editor-run/ allocates editor-run-v2 and still protects uncommitted nat-final.md', async () => {
  await withTmp(async (dir) => {
    const drafts = path.join(dir, 'drafts');
    const legacyRun = path.join(drafts, 'legacy-post', 'editor-run');
    await mkdir(path.join(legacyRun, '05_final', 'editor', 'main'), { recursive: true });
    await writeFile(path.join(legacyRun, '05_final', 'draft.md'), '# Legacy\n');
    await writeFile(path.join(legacyRun, 'editor-targets.json'), JSON.stringify({ targets: [{ id: 'main', title: 'Legacy', medium: 'blog', version: 'v1', source: '05_final/draft.md' }] }));
    await writeFile(path.join(legacyRun, '05_final', 'editor', 'main', 'nat-final.md'), '# Legacy edited\n');

    await assert.rejects(
      submitDraft({ draftsRoot: drafts, env: {} }, { slug: 'legacy-post', content: '# New\n' }),
      (e: unknown) => e instanceof BragiToolError && e.code === 'UNCOMMITTED_EDITS_EXIST',
    );

    await writeFile(path.join(legacyRun, '05_final', 'editor', 'main', 'finished.json'), JSON.stringify({ id: 'main' }));
    const next = await submitDraft({ draftsRoot: drafts, env: {} }, { slug: 'legacy-post', content: '# New\n' });
    assert.equal(next.run_name, 'editor-run-v2', 'must jump to v2 so activeEditorRuns supersedes unversioned editor-run');
    const scan = await scanDrafts(drafts, { taskNotesDir: null });
    assert.equal(scan.drafts[0].stage, 'awaiting-confirm');
  });
});

test('5. idempotency_key dedupe, IDEMPOTENCY_CONFLICT, and keyless content dedupe', async () => {
  await withTmp(async (dir) => {
    const drafts = path.join(dir, 'drafts');
    const first = await submitDraft({ draftsRoot: drafts, env: {} }, { slug: 'idem-post', content: '# Same\n\nBody.\n', idempotency_key: 'idem-key-0001' });
    assert.equal(first.created, true);

    const replay = await submitDraft({ draftsRoot: drafts, env: {} }, { slug: 'idem-post', content: '# Same\n\nBody.\n', idempotency_key: 'idem-key-0001' });
    assert.equal(replay.created, false);
    assert.equal(replay.run_key, first.run_key);

    await assert.rejects(
      submitDraft({ draftsRoot: drafts, env: {} }, { slug: 'idem-post', content: '# Different\n\nBody.\n', idempotency_key: 'idem-key-0001' }),
      (e: unknown) => e instanceof BragiToolError && e.code === 'IDEMPOTENCY_CONFLICT',
    );

    // Keyless identical re-submit while unfinished and unedited returns created: false.
    const keyless1 = await submitDraft({ draftsRoot: drafts, env: {} }, { slug: 'keyless-post', content: '# Same\n' });
    const keyless2 = await submitDraft({ draftsRoot: drafts, env: {} }, { slug: 'keyless-post', content: '# Same\n' });
    assert.deepEqual([keyless1.created, keyless2.created, keyless2.run_key], [true, false, keyless1.run_key]);
  });
});

test('6. concurrent submits on the same slug serialize via lock into distinct versions', async () => {
  await withTmp(async (dir) => {
    const drafts = path.join(dir, 'drafts');
    const [a, b] = await Promise.all([
      submitDraft({ draftsRoot: drafts, env: {} }, { slug: 'race-post', content: '# Version A\n' }),
      submitDraft({ draftsRoot: drafts, env: {} }, { slug: 'race-post', content: '# Version B\n' }),
    ]);
    assert.deepEqual([a.run_name, b.run_name].sort(), ['editor-run-v1', 'editor-run-v2']);
    const leftover = (await readdir(path.join(drafts, 'race-post'))).filter((n) => n.endsWith('.tmp'));
    assert.deepEqual(leftover, []);
  });
});

test('7. symlink containment refuses linked slug, article.yaml, and run folder without touching target', { skip: process.platform === 'win32' }, async () => {
  await withTmp(async (dir) => {
    const drafts = path.join(dir, 'drafts');
    const outside = path.join(dir, 'outside');
    await mkdir(drafts, { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(path.join(outside, 'secret.txt'), 'keep');
    await symlink(outside, path.join(drafts, 'evil-slug'));

    await assert.rejects(
      submitDraft({ draftsRoot: drafts, env: {} }, { slug: 'evil-slug', content: '# Attack\n' }),
      (e: unknown) => e instanceof SourceError && e.code === 'SYMLINK_FORBIDDEN',
    );
    assert.deepEqual(await readdir(outside), ['secret.txt']);

    // Symlinked article.yaml inside a real slug dir.
    await mkdir(path.join(drafts, 'linked-meta'), { recursive: true });
    await symlink(path.join(outside, 'secret.txt'), path.join(drafts, 'linked-meta', 'article.yaml'));
    await assert.rejects(
      submitDraft({ draftsRoot: drafts, env: {} }, { slug: 'linked-meta', content: '# Attack\n', medium: 'blog' }),
      (e: unknown) => e instanceof SourceError && e.code === 'SYMLINK_FORBIDDEN',
    );
    assert.equal(await readFile(path.join(outside, 'secret.txt'), 'utf8'), 'keep');
  });
});

test('8. Japanese filename slug sanitization, frontmatter title, and BOM/CRLF preservation', async () => {
  assert.match(sanitizeSlugFromFilename('サンプル-下書き.md'), /^draft-[0-9a-f]{8}$/);
  assert.equal(sanitizeSlugFromFilename('My Post 2026!.md'), 'my-post-2026');
  assert.match(sanitizeSlugFromFilename('CON.md'), /^draft-[0-9a-f]{8}$/);
  assert.equal(extractDraftTitle('\ufeff---\ntitle: "見出し"\n---\r\n\r\n本文\r\n', 'fallback'), '見出し');
  assert.equal(extractDraftTitle('# H1 タイトル\n\n本文\n', 'fallback'), 'H1 タイトル');

  await withTmp(async (dir) => {
    const drafts = path.join(dir, 'drafts');
    const raw = '\ufeff---\r\ntitle: 改行保持\r\n---\r\n\r\n段落1。\r\n';
    const res = await submitDraft({ draftsRoot: drafts, env: {} }, { slug: 'crlf-post', content: raw });
    assert.equal(res.title, '改行保持');
    const saved = await readFile(path.join(drafts, 'crlf-post', 'editor-run-v1', '05_final', 'draft.md'), 'utf8');
    assert.equal(saved, raw);
  });
});

test('9. review_report normalization, getCandidates integration, and non-destructive dedupe', async () => {
  await withTmp(async (dir) => {
    const drafts = path.join(dir, 'drafts');
    const ledger = path.join(dir, 'ledger');
    await mkdir(ledger, { recursive: true });
    const reportMd = 'status: needs_input\n媒体: newsletter\n\n- **Q01（表現）: 語尾を統一するか。** 根拠: 混在 選択肢: A（推奨）だ・である B です・ます\n';
    const r1 = await submitDraft(
      { draftsRoot: drafts, env: {} },
      {
        slug: 'reviewed-post',
        content: '# Reviewed\n\nBody.\n',
        review_report: { markdown: reportMd, filename: 'notes.md' },
      },
    );
    assert.equal(r1.review_report_file, 'copy-review-report-notes.md');
    const candidates = await getCandidates({ draftsRoot: drafts, ledgerDir: ledger }, 'reviewed-post');
    assert.equal(candidates.candidates.length, 1);
    assert.equal(candidates.candidates[0].id, 'Q01');

    // Second submit with different report content under same requested filename allocates -2.md instead of overwriting.
    const r2 = await submitDraft(
      { draftsRoot: drafts, env: {} },
      {
        slug: 'reviewed-post',
        content: '# Reviewed v2\n\nBody.\n',
        review_report: { markdown: reportMd + '\n追記。\n', filename: 'notes.md' },
      },
    );
    assert.equal(r2.review_report_file, 'copy-review-report-notes-2.md');
    assert.equal(await readFile(path.join(drafts, 'reviewed-post', 'copy-review-report-notes.md'), 'utf8'), reportMd);
  });
});

test('10. corrupt article.yaml is preserved with warning; valid article.yaml merges safely', async () => {
  await withTmp(async (dir) => {
    const drafts = path.join(dir, 'drafts');
    await mkdir(path.join(drafts, 'broken-yaml'), { recursive: true });
    await writeFile(path.join(drafts, 'broken-yaml', 'article.yaml'), 'unknown_key: 123\n');
    const res = await submitDraft({ draftsRoot: drafts, env: {} }, { slug: 'broken-yaml', content: '# Test\n', medium: 'blog' });
    assert.equal(res.article_yaml_updated, false);
    assert.ok(res.warnings.some((w) => w.includes('article.yaml')));
    assert.equal(await readFile(path.join(drafts, 'broken-yaml', 'article.yaml'), 'utf8'), 'unknown_key: 123\n');

    // Valid article.yaml preserves repo/branch/pr when updating medium.
    await mkdir(path.join(drafts, 'merge-yaml'), { recursive: true });
    await writeFile(path.join(drafts, 'merge-yaml', 'article.yaml'), 'repo: example-org/site\nbranch: feat/a\npr:\n  - 42\n');
    const merged = await submitDraft(
      { draftsRoot: drafts, env: {} },
      { slug: 'merge-yaml', content: '# Merge\n', medium: 'blog', article: { pr: [43] } },
    );
    assert.equal(merged.article_yaml_updated, true);
    const art = await readArticleYaml(path.join(drafts, 'merge-yaml', 'article.yaml'));
    assert.equal(art?.medium, 'blog');
    assert.equal(art?.record.repo, 'example-org/site');
    assert.equal(art?.record.branch, 'feat/a');
    assert.deepEqual(art?.record.prs.map((p) => p.number), [42, 43]);
  });
});

test('11. input validation rejects oversized payloads, NUL bytes, bad slugs, and conflicting channel/medium', async () => {
  await withTmp(async (dir) => {
    const drafts = path.join(dir, 'drafts');
    await assert.rejects(
      submitDraft({ draftsRoot: drafts, env: {} }, { slug: 'too-big', content: 'a'.repeat(MAX_SUBMIT_CONTENT_BYTES + 1) }),
      (e: unknown) => e instanceof BragiToolError && e.code === 'TOO_LARGE',
    );
    await assert.rejects(
      submitDraft({ draftsRoot: drafts, env: {} }, { slug: 'big-report', content: '# Ok\n', review_report: { markdown: 'r'.repeat(MAX_REVIEW_REPORT_BYTES + 1) } }),
      (e: unknown) => e instanceof BragiToolError && e.code === 'TOO_LARGE',
    );
    await assert.rejects(
      submitDraft({ draftsRoot: drafts, env: {} }, { slug: 'nul-body', content: 'hello\0world' }),
      (e: unknown) => e instanceof BragiToolError && e.code === 'SCHEMA_INVALID',
    );
    for (const badSlug of ['../evil', 'CON', 'UpperCase', '', '.hidden', 'a/b']) {
      await assert.rejects(
        submitDraft({ draftsRoot: drafts, env: {} }, { slug: badSlug, content: '# Hi\n' }),
        (e: unknown) => e instanceof BragiToolError && e.code === 'SCHEMA_INVALID',
        badSlug,
      );
    }
    await assert.rejects(
      submitDraft({ draftsRoot: drafts, env: {} }, { slug: 'mismatch', content: '# Hi\n', channel: 'blog', medium: 'zenn' }),
      (e: unknown) => e instanceof BragiToolError && e.code === 'SCHEMA_INVALID',
    );
  });
});

test('12. plain workspace mode protects uncommitted edits, refuses overwrite by default, and backs up finished file on allow_new_version', async () => {
  await withTmp(async (dir) => {
    const vault = path.join(dir, 'vault');
    await mkdir(vault, { recursive: true });
    const first = await submitDraft(
      { vault, layout: 'plain', editorUrl: 'http://127.0.0.1:4317', env: {} },
      { slug: 'plain-note', content: '# Plain V1\n\nBody.\n', channel: 'essay' },
    );
    assert.equal(first.created, true);
    assert.equal(first.target_id, 'text');
    assert.equal(first.run_name, 'v1');
    assert.equal(await readFile(path.join(vault, 'plain-note.md'), 'utf8'), '# Plain V1\n\nBody.\n');

    // Existing file without allow_new_version is refused with EXISTS.
    await assert.rejects(
      submitDraft({ vault, layout: 'plain', env: {} }, { slug: 'plain-note', content: '# Plain V2\n' }),
      (e: unknown) => e instanceof BragiToolError && e.code === 'EXISTS',
    );

    // Uncommitted nat-final.md refuses even with allow_new_version.
    const edDir = path.join(vault, '.bragi', 'runs', first.slug, 'v1', '05_final', 'editor', 'text');
    await mkdir(edDir, { recursive: true });
    await writeFile(path.join(edDir, 'nat-final.md'), '# User edit\n');
    await assert.rejects(
      submitDraft({ vault, layout: 'plain', env: {} }, { slug: 'plain-note', content: '# Plain V2\n', allow_new_version: true }),
      (e: unknown) => e instanceof BragiToolError && e.code === 'UNCOMMITTED_EDITS_EXIST',
    );

    // Once finished, allow_new_version backs up old file into .bragi/backups and writes v2.
    await writeFile(path.join(edDir, 'finished.json'), JSON.stringify({ id: 'text', finishedAt: '2026-12-12T00:00:00Z' }));
    const second = await submitDraft(
      { vault, layout: 'plain', env: {} },
      { slug: 'plain-note', content: '# Plain V2\n\nUpdated.\n', allow_new_version: true },
    );
    assert.equal(second.created, true);
    assert.equal(second.run_name, 'v2');
    assert.equal(await readFile(path.join(vault, 'plain-note.md'), 'utf8'), '# Plain V2\n\nUpdated.\n');
    const backups = await readdir(path.join(vault, '.bragi', 'backups'));
    assert.equal(backups.length, 1);
    assert.equal(await readFile(path.join(vault, '.bragi', 'backups', backups[0]), 'utf8'), '# Plain V1\n\nBody.\n');
  });
});

test('13. plain mode regression: run rename failure does not leave orphan originFile and allows idempotent retry', async () => {
  await withTmp(async (dir) => {
    const vault = path.join(dir, 'vault');
    await mkdir(vault, { recursive: true });
    const relFile = 'retry-plain.md';
    const plainSlug = `retry-plain-${sha256Hex(relFile).slice(0, 8)}`;
    // Pre-create a non-empty blocking file at `.bragi/runs/<plainSlug>/v1` (not matching directory `v1`) so rename(stagingDir, runDir) fails.
    const runsBase = path.join(vault, '.bragi', 'runs', plainSlug);
    const blockingPath = path.join(runsBase, 'v1');
    await mkdir(runsBase, { recursive: true });
    await writeFile(blockingPath, 'blocker');

    await assert.rejects(
      submitDraft({ vault, layout: 'plain', env: {} }, { slug: 'retry-plain', content: '# Retry Plain\n\nBody.\n' }),
    );
    // originFile must NOT have been created when run creation failed.
    await assert.rejects(readFile(path.join(vault, relFile), 'utf8'), { code: 'ENOENT' });

    // Once blocker is removed, retrying with identical arguments (allow_new_version: false) succeeds.
    await rm(blockingPath, { force: true });
    const retried = await submitDraft({ vault, layout: 'plain', env: {} }, { slug: 'retry-plain', content: '# Retry Plain\n\nBody.\n' });
    assert.equal(retried.created, true);
    assert.equal(retried.run_name, 'v1');
    assert.equal(await readFile(path.join(vault, relFile), 'utf8'), '# Retry Plain\n\nBody.\n');
  });
});

test('14. long review_report filename preserves .md suffix within 120 chars and stale lock.recovery is reclaimed', async () => {
  await withTmp(async (dir) => {
    const drafts = path.join(dir, 'drafts');
    const ledger = path.join(dir, 'ledger');
    await mkdir(ledger, { recursive: true });

    // Pre-seed a stale lock + crashed stale .recovery file with a dead PID and old mtime.
    const lockDir = path.join(drafts, '.bragi-submit-locks');
    await mkdir(lockDir, { recursive: true });
    const staleLock = path.join(lockDir, 'slug-long-report.lock');
    const staleRecovery = `${staleLock}.recovery`;
    const oldTime = new Date(Date.now() - 60_000);
    await writeFile(staleLock, '999999:dead');
    await writeFile(staleRecovery, '999999:crashed');
    await utimes(staleLock, oldTime, oldTime);
    await utimes(staleRecovery, oldTime, oldTime);

    const longName = `${'a'.repeat(110)}.md`;
    const reportMd = 'status: needs_input\n\n- **Q01（表現）: テスト。** 根拠: 確認 選択肢: A（推奨）案1 B 案2\n';
    const res = await submitDraft(
      { draftsRoot: drafts, env: {} },
      { slug: 'long-report', content: '# Long Report\n\nBody.\n', review_report: { markdown: reportMd, filename: longName } },
    );
    assert.ok(res.review_report_file);
    assert.ok(res.review_report_file.length <= 120, `length=${res.review_report_file.length}`);
    assert.ok(res.review_report_file.endsWith('.md'), res.review_report_file);
    assert.ok(res.review_report_file.startsWith('copy-review-report-'), res.review_report_file);
    const candidates = await getCandidates({ draftsRoot: drafts, ledgerDir: ledger }, 'long-report');
    assert.equal(candidates.candidates.length, 1);
  });
});
