import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { loadSettings, normalizeMediumKey, readArticleYaml, sameMedium, scanDrafts } from '../src/index.ts';

const run = promisify(execFile);

/** A drafts root with one article folder per case. All names are invented. */
async function root(articles: Record<string, Record<string, string>>) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'wle-medium-'));
  const drafts = path.join(dir, 'drafts');
  for (const [slug, files] of Object.entries(articles)) {
    for (const [name, text] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(drafts, slug, name)), { recursive: true });
      await writeFile(path.join(drafts, slug, name), text);
    }
  }
  return { dir, drafts };
}
const mediumOf = async (drafts: string, slug: string) => (await scanDrafts(drafts, { github: null })).drafts.find((d) => d.slug === slug);
const report = (line: string) => `status: needs_edit\n${line}\n`;
const targets = (medium: string) => JSON.stringify({ targets: [{ id: 'main', title: 't', medium, version: 'v1', source: 'a.md' }] });

test('medium: article.yaml `medium` gives the medium when nothing else does', async () => {
  const { dir, drafts } = await root({ 'sample-a-20260101': { 'article.yaml': 'medium: ニュースレター\n' } });
  try {
    const d = await mediumOf(drafts, 'sample-a-20260101');
    assert.equal(d?.medium, 'ニュースレター');
    assert.deepEqual(d?.warnings, []);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('medium: article.yaml with repo/branch/pr and a medium keeps the record', async () => {
  const { dir, drafts } = await root({ 'sample-b-20260101': { 'article.yaml': 'repo: example/site\nbranch: content/sample-b\npr: [7]\nmedium: 解説記事\n' } });
  try {
    const d = await mediumOf(drafts, 'sample-b-20260101');
    assert.equal(d?.medium, '解説記事');
    assert.deepEqual(d?.prs.map((p) => [p.repo, p.number, p.via]), [['example/site', 7, 'record']]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('medium: priority is editor-targets, then article.yaml, then the report line', async () => {
  const { dir, drafts } = await root({
    'all-three-20260101': { 'article.yaml': 'medium: 媒体B\n', 'copy-review-report-x.md': report('媒体: 媒体C'), 'editor-targets.json': targets('媒体A'), 'a.md': 'x\n' },
    'yaml-and-report-20260101': { 'article.yaml': 'medium: 媒体B\n', 'copy-review-report-x.md': report('媒体: 媒体C') },
    'report-only-20260101': { 'copy-review-report-x.md': report('媒体: 媒体C') },
  });
  try {
    assert.equal((await mediumOf(drafts, 'all-three-20260101'))?.medium, '媒体A');
    assert.equal((await mediumOf(drafts, 'yaml-and-report-20260101'))?.medium, '媒体B');
    assert.equal((await mediumOf(drafts, 'report-only-20260101'))?.medium, '媒体C');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('medium: a hand-registered drafts.index.yaml medium is not overridden by an article.yaml in its folder', async () => {
  const { dir, drafts } = await root({ 'indexed-20260101': { 'article.yaml': 'medium: 媒体B\n' } });
  try {
    const indexFile = path.join(dir, 'hand.index.yaml');
    await writeFile(indexFile, 'drafts:\n  - slug: manual-20260101\n    title: 手で登録\n    medium: 媒体M\n    dir: drafts/indexed-20260101\n');
    const result = await scanDrafts(drafts, { github: null, indexFile });
    assert.equal(result.drafts.find((d) => d.slug === 'manual-20260101')?.medium, '媒体M');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('medium: an article.yaml without `medium` reads as before, and the report line still applies', async () => {
  const { dir, drafts } = await root({ 'old-20260101': { 'article.yaml': 'repo: example/site\nbranch: content/old\npr: 3\n', 'copy-review-report-x.md': report('媒体: 媒体C') } });
  try {
    const d = await mediumOf(drafts, 'old-20260101');
    assert.equal(d?.medium, '媒体C');
    assert.deepEqual(d?.prs.map((p) => p.number), [3]);
    assert.doesNotMatch(d?.warnings.join() ?? '', /article\.yaml/);
    const a = await readArticleYaml(path.join(drafts, 'old-20260101', 'article.yaml'));
    assert.deepEqual(a?.problems, []);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('medium: an empty or non-string `medium` is reported and the article falls back to the report line', async () => {
  const { dir, drafts } = await root({
    'empty-20260101': { 'article.yaml': 'medium: ""\n', 'copy-review-report-x.md': report('媒体: 媒体C') },
    'number-20260101': { 'article.yaml': 'medium: 5\n' },
  });
  try {
    const e = await mediumOf(drafts, 'empty-20260101');
    assert.equal(e?.medium, '媒体C');
    assert.match(e?.warnings.join() ?? '', /article\.yaml を読み込めませんでした/);
    const n = await mediumOf(drafts, 'number-20260101');
    assert.equal(n?.medium, null);
    assert.match(n?.warnings.join() ?? '', /article\.yaml を読み込めませんでした/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('bragi context: an unknown medium prints one warning on stderr and leaves stdout as it was; a known one prints none', async () => {
  const { dir, drafts } = await root({
    'unknown-20260101': { 'article.yaml': 'repo: example/site\n' },
    'known-20260101': { 'article.yaml': 'medium: ニュースレター\n' },
  });
  try {
    const args = ['--drafts-root', drafts, '--ledger', path.join(dir, 'ledger'), '--tasknotes', path.join(dir, 'none')];
    const unknown = await run('node', ['src/bragi.ts', 'context', 'unknown-20260101', ...args]);
    assert.match(unknown.stdout, /^# スタイルルール：unknown-20260101 に適用されるルール\n\n掲載先: （不明）/);
    assert.equal(unknown.stderr, 'bragi: medium is unknown for unknown-20260101: add `medium:` to article.yaml\n');
    const known = await run('node', ['src/bragi.ts', 'context', 'known-20260101', ...args]);
    assert.match(known.stdout, /掲載先: ニュースレター/);
    assert.equal(known.stderr, '');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('article.yaml: a refused file names the offending key instead of a bare "["', async () => {
  const { dir, drafts } = await root({
    'unknown-key-20260101': { 'article.yaml': 'title: 見出し\nrepo: example/site\nbranch: content/x\n' },
    'bad-repo-20260101': { 'article.yaml': 'repo: not a repo\n' },
  });
  try {
    const unknown = (await mediumOf(drafts, 'unknown-key-20260101'))?.warnings.join() ?? '';
    assert.match(unknown, /article\.yaml を読み込めませんでした: unknown key title/);
    const badRepo = (await mediumOf(drafts, 'bad-repo-20260101'))?.warnings.join() ?? '';
    assert.match(badRepo, /: repo: repo is owner\/name/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('status.override.json: a refused file names the offending key', async () => {
  const { dir, drafts } = await root({ 'override-20260101': { 'status.override.json': '{"surprise": 1}', 'a.md': 'x\n' } });
  try {
    const w = (await mediumOf(drafts, 'override-20260101'))?.warnings.join() ?? '';
    assert.match(w, /status\.override\.json を読み込めませんでした。手動の設定は反映されていません: unknown key surprise/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('medium normalization: SNS/X wrapper, fullwidth parens, spacing, and case match without over-matching distinct media', () => {
  // Equivalent X handle forms all collapse to the same key.
  const xVariants = [
    'SNS（X @sample_writer）',
    'X（@sample_writer）',
    'X (@sample_writer)',
    'X(@sample_writer)',
    'X @sample_writer',
    'SNS (X  @sample_writer)',
    'SNS（X　@sample_writer）',
    'SNS（X（@sample_writer））',
    'sns(x @sample_writer)',
  ];
  for (const a of xVariants) {
    assert.equal(normalizeMediumKey(a), 'x @sample_writer', a);
    for (const b of xVariants) {
      assert.equal(sameMedium(a, b), true, `${a} should match ${b}`);
    }
  }

  // Distinct media remain strictly isolated.
  const distinct = ['Zenn', 'Kotori', '文芸誌', 'example.dev', 'X（@sample_writer）', 'X（@other_handle）', 'X', 'SNS', 'SNS（Threads @sample_writer）'];
  for (let i = 0; i < distinct.length; i++) {
    for (let j = 0; j < distinct.length; j++) {
      assert.equal(sameMedium(distinct[i], distinct[j]), i === j, `${distinct[i]} vs ${distinct[j]}`);
    }
  }

  // Case/width normalization for non-SNS media.
  assert.equal(sameMedium('Zenn', 'zenn'), true);
  assert.equal(sameMedium('Ｋｏｔｏｒｉ', 'Kotori'), true);
  assert.equal(sameMedium('SNS（a） + SNS（b）', 'a) + sns(b'), false);

  // Null/empty inputs never match.
  assert.equal(sameMedium(null, 'Zenn'), false);
  assert.equal(sameMedium('Zenn', null), false);
  assert.equal(sameMedium(null, null), false);
  assert.equal(sameMedium('   ', '   '), false);
});

test('configured medium aliases normalize both sides and keep unlisted accounts separate', async t => {
  const { dir } = await root({});
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'bragi.config.json');
  const groups = {
    'x-personal': ['x', 'Ｘ（＠sample_writer）'],
    'x-team': ['Team Journal', 'SNS(X @sample_team)'],
    'daily-column': ['Daily Column', 'Daily Column（別冊）'],
    journal: ['週末の記録'], articles: ['Articles'], updates: ['Updates'], 'example-site': ['example.com'],
    'social-work': ['Social（@sample_writer）'],
  };
  await writeFile(file, JSON.stringify({ mediumAliases: groups }));
  const { mediumAliases, warnings } = loadSettings({ BRAGI_CONFIG: file });
  assert.deepEqual(warnings, []);
  for (const [key, names] of Object.entries(groups)) {
    for (const name of [key, ...names]) assert.equal(normalizeMediumKey(name, mediumAliases), key, name);
  }
  assert.equal(sameMedium('x', 'SNS（X @sample_writer）', mediumAliases), true);
  assert.equal(sameMedium('x', 'X（@sample_team）', mediumAliases), false);
  assert.equal(sameMedium('x', 'Social（@sample_writer）', mediumAliases), false);
  assert.equal(sameMedium('Daily Column（付録）', 'daily-column', mediumAliases), false);
  assert.equal(sameMedium('x', 'SNS（X @sample_writer）'), false, 'loading a config must not affect other workspaces');
});

test('invalid or ambiguous aliases do not merge channels or disclose private names in warnings', async t => {
  const { dir } = await root({});
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'bragi.config.json');
  for (const mediumAliases of [
    { a: ['X（@private_writer）'], b: ['SNS(X @private_writer)'] },
    { a: ['b'], b: ['c'] }, { a: ['  '] }, { a: 'not-a-list' },
  ]) {
    await writeFile(file, JSON.stringify({ mediumAliases }));
    const settings = loadSettings({ BRAGI_CONFIG: file });
    assert.match(settings.warnings.join(' '), /mediumAliases.*invalid or conflicting/);
    assert.doesNotMatch(settings.warnings.join(' '), /private_writer/);
    assert.equal(sameMedium('a', 'b', settings.mediumAliases), false);
  }
});
