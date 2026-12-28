// Settings: nothing is found by a built-in path; environment and file decide, with defaults that name nobody.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { ConfigError, DEFAULT_AUTHOR, gateOf, renderCandidates, loadSettings, mentionedIds, proposalsDirFor, scanDrafts, today, type RawPr } from '../src/index.ts';

const run = promisify(execFile);
const drafts = path.resolve('test/fixtures/drafts');
const tmp = () => mkdtemp(path.join(os.tmpdir(), 'wle-config-'));

test('settings: with nothing set no folder is known, nobody is named, and no task id is recognised', () => {
  const s = loadSettings({});
  assert.deepEqual([s.vault, s.draftsRoot, s.ledgerDir, s.proposalsDir, s.taskNotesDir, s.author, s.taskIdPatterns], [null, null, null, null, null, DEFAULT_AUTHOR, []]);
  assert.equal(s.stageLabels['awaiting-decision'], '回答が必要');
  assert.deepEqual(mentionedIds('TASK-1 and job_12345678', s.taskIdPatterns), []);
});

test('settings: relative names are resolved against BRAGI_VAULT; an absolute path stands alone; the environment beats the file', async () => {
  const dir = await tmp();
  try {
    const file = path.join(dir, 'bragi.json');
    await writeFile(file, JSON.stringify({ vault: '/from/file', drafts: 'articles', ledger: 'decisions', proposals: 'ideas/proposed', taskNotes: 'tasks', author: 'Sam', taskIds: ['\\bWORK-\\d+\\b'], stageLabels: { writing: 'Drafting', 'awaiting-decision': '{author} to decide' } }));
    const a = loadSettings({ BRAGI_CONFIG: file });
    assert.deepEqual([a.draftsRoot, a.ledgerDir, a.proposalsDir, a.taskNotesDir, a.proposalsName, a.author], [path.resolve('/from/file/articles'), path.resolve('/from/file/decisions'), path.resolve('/from/file/ideas/proposed'), path.resolve('/from/file/tasks'), 'proposed', 'Sam']);
    assert.deepEqual([a.stageLabels.writing, a.stageLabels['awaiting-decision'], a.stageLabels.published], ['Drafting', 'Sam to decide', '完了']);
    assert.deepEqual(mentionedIds('see WORK-12, TASK-3', a.taskIdPatterns), ['WORK-12']);
    const b = loadSettings({ BRAGI_CONFIG: file, BRAGI_VAULT: '/v', BRAGI_LEDGER: '/elsewhere/ledger', BRAGI_AUTHOR: 'Kim', BRAGI_TASK_IDS: '\\bT-\\d+\\b|||\\bU-\\d+\\b' });
    assert.deepEqual([b.draftsRoot, b.ledgerDir, b.author, b.taskIdPatterns.length], [path.resolve('/v/articles'), path.normalize('/elsewhere/ledger'), 'Kim', 2]);
    assert.equal(b.stageLabels['awaiting-decision'], 'Kim to decide');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('settings: a broken config file is refused with its name in the message', async () => {
  const dir = await tmp();
  try {
    const bad = path.join(dir, 'bad.json'); await writeFile(bad, '{ nope');
    const badLabel = path.join(dir, 'label.json'); await writeFile(badLabel, JSON.stringify({ stageLabels: { nonsense: 'x' } }));
    for (const f of [bad, badLabel]) assert.throws(() => loadSettings({ BRAGI_CONFIG: f }), (e: Error) => e instanceof ConfigError && e.message.includes(f));
    assert.throws(() => loadSettings({ BRAGI_CONFIG: path.join(dir, 'missing.json') }), ConfigError);
    assert.throws(() => loadSettings({ BRAGI_TASK_IDS: '(' }), ConfigError);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('proposals sit next to the ledger folder under the configured name', () => {
  assert.equal(proposalsDirFor('/x/y/ledger', 'ideas'), path.resolve('/x/y/ideas'));
  assert.equal(proposalsDirFor('/x/y/ledger'), path.resolve('/x/y/proposals'));
});

test('today is a YYYY-MM-DD date in the named time zone', () => {
  assert.match(today({}), /^\d{4}-\d{2}-\d{2}$/);
  // UTC+14 and UTC-12 are 26 hours apart, so they never share a calendar date.
  assert.notEqual(today({ BRAGI_TIMEZONE: 'Pacific/Kiritimati' }), today({ BRAGI_TIMEZONE: 'Etc/GMT+12' }));
});

test('the scan names the author in stage labels and in its result; the labels come from the settings', async () => {
  const before = { a: process.env.BRAGI_AUTHOR, v: process.env.BRAGI_VAULT };
  process.env.BRAGI_AUTHOR = 'Sam';
  try {
    const s = await scanDrafts(drafts, { taskNotesDir: null });
    const d = s.drafts.find((x) => x.slug === 'deciding-sample')!;
    assert.deepEqual([s.author, d.stageLabel, d.waitingOn], ['Sam', '回答が必要', 'author']);
    assert.ok(d.reasons.some((r) => r.includes('回答が必要')), 'the reasons explain why attention is needed');
  } finally { if (before.a === undefined) delete process.env.BRAGI_AUTHOR; else process.env.BRAGI_AUTHOR = before.a; }
});

test('a gate that says NEEDS_<anyone> is reported as NEEDS_AUTHOR; an unknown verdict is not a verdict', () => {
  const raw = (body: string) => ({ headRefOid: 'a'.repeat(40), comments: { nodes: [{ body, createdAt: '2026-11-14T00:00:00Z' }] } }) as unknown as RawPr;
  assert.equal(gateOf(raw('pr_gate NEEDS_SOMEONE, head aaaaaaa'))!.verdict, 'NEEDS_AUTHOR');
  assert.equal(gateOf(raw('pr_gate MERGE_OK, head aaaaaaa'))!.verdict, 'MERGE_OK');
  assert.equal(gateOf(raw('pr_gate MAYBE, head aaaaaaa')), null);
});

test('bragi with no configuration says what to set and exits 1; with BRAGI_VAULT the default layout works', async () => {
  const dir = await tmp();
  try {
    const env = { PATH: process.env.PATH ?? '', HOME: dir };
    const bare = await run('node', ['src/bragi.ts', 'list'], { env }).catch((e) => e);
    assert.equal(bare.code, 1);
    assert.match(bare.stderr, /the drafts folder is not configured.*BRAGI_DRAFTS.*BRAGI_VAULT/);
    await mkdir(path.join(dir, 'drafts', 'my-note-20261101'), { recursive: true });
    await mkdir(path.join(dir, 'ledger'));
    const ok = await run('node', ['src/bragi.ts', 'list'], { env: { ...env, BRAGI_VAULT: dir } });
    assert.match(ok.stdout, /^my-note-20261101\t/);
    const ctx = await run('node', ['src/bragi.ts', 'context', 'my-note-20261101'], { env: { ...env, BRAGI_VAULT: dir } });
    assert.match(ctx.stdout, /^# スタイルルール：my-note-20261101/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('the committed example config is valid and says what the README says it does', () => {
  const s = loadSettings({ BRAGI_CONFIG: path.resolve('../../bragi.config.example.json') });
  assert.deepEqual([s.draftsRoot, s.ledgerDir, s.proposalsDir, s.author, s.stageLabels['awaiting-decision'], s.stageLabels.writing], [path.resolve('/path/to/your/vault/blog/drafts'), path.resolve('/path/to/your/vault/blog/decisions'), path.resolve('/path/to/your/vault/blog/proposed'), 'Sam', 'Sam to decide', 'Drafting']);
});

test('the candidates text names the author it is given (and the configured one by default)', () => {
  assert.match(renderCandidates('my-note', [], [], 'Sam'), /^スタイルルールには追加していません。追加できるのはSamだけ/m);
  assert.match(renderCandidates('my-note', [], []), new RegExp(`追加できるのは${DEFAULT_AUTHOR}だけ`));
});

test('settings: the interface language comes from BRAGI_LANG or the file key "lang"; anything but ja or en is refused', async () => {
  assert.equal(loadSettings({}).lang, null);
  assert.equal(loadSettings({ BRAGI_LANG: 'en' }).lang, 'en');
  assert.throws(() => loadSettings({ BRAGI_LANG: 'fr' }), ConfigError);
  const dir = await tmp();
  try {
    const file = path.join(dir, 'bragi.json');
    await writeFile(file, JSON.stringify({ lang: 'ja' }));
    assert.equal(loadSettings({ BRAGI_CONFIG: file }).lang, 'ja');
    assert.equal(loadSettings({ BRAGI_CONFIG: file, BRAGI_LANG: 'en' }).lang, 'en');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('settings: the range chosen on the first-launch screen (scope, git) is read; a file without them reads as null', async () => {
  const dir = await tmp();
  try {
    const file = path.join(dir, 'bragi.json');
    await writeFile(file, JSON.stringify({ vault: '/v', layout: 'plain', scope: { kind: 'github', folders: ['content/posts'], frontmatter: { key: 'status', value: 'draft' } }, git: { commit: true } }));
    const s = loadSettings({ BRAGI_CONFIG: file });
    assert.deepEqual(s.scope, { kind: 'github', folders: ['content/posts'], frontmatter: { key: 'status', value: 'draft' } });
    assert.deepEqual(s.git, { commit: true });
    await writeFile(file, JSON.stringify({ vault: '/v', layout: 'plain' }));
    const old = loadSettings({ BRAGI_CONFIG: file });
    assert.deepEqual([old.scope, old.git], [null, null]);
    await writeFile(file, JSON.stringify({ scope: { kind: 'nonsense', folders: [] } }));
    assert.throws(() => loadSettings({ BRAGI_CONFIG: file }), ConfigError);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('settings: layout "plain" defaults drafts/ledger/proposals to .bragi/{runs,ledger,proposals} unless explicitly overridden', async () => {
  const dir = await tmp();
  try {
    const file = path.join(dir, 'bragi.json');
    await writeFile(file, JSON.stringify({ layout: 'plain', vault: '/v' }));
    const plain = loadSettings({ BRAGI_CONFIG: file });
    assert.equal(plain.layout, 'plain');
    assert.equal(plain.draftsRoot, path.resolve('/v/.bragi/runs'));
    assert.equal(plain.ledgerDir, path.resolve('/v/.bragi/ledger'));
    assert.equal(plain.proposalsDir, path.resolve('/v/.bragi/proposals'));
    assert.equal(plain.proposalsName, 'proposals');

    // Explicit config overrides still win.
    await writeFile(file, JSON.stringify({ layout: 'plain', vault: '/v', drafts: 'custom-runs', ledger: 'custom-ledger', proposals: 'custom-proposals' }));
    const overridden = loadSettings({ BRAGI_CONFIG: file });
    assert.equal(overridden.draftsRoot, path.resolve('/v/custom-runs'));
    assert.equal(overridden.ledgerDir, path.resolve('/v/custom-ledger'));
    assert.equal(overridden.proposalsDir, path.resolve('/v/custom-proposals'));

    // Env overrides still beat plain defaults.
    await writeFile(file, JSON.stringify({ layout: 'plain', vault: '/v' }));
    const envWin = loadSettings({ BRAGI_CONFIG: file, BRAGI_DRAFTS: '/abs/runs', BRAGI_LEDGER: '/abs/ledger' });
    assert.equal(envWin.draftsRoot, path.normalize('/abs/runs'));
    assert.equal(envWin.ledgerDir, path.normalize('/abs/ledger'));
    assert.equal(envWin.proposalsDir, path.resolve('/v/.bragi/proposals'));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('settings: ledgerDir supports non-hidden custom paths (e.g. Obsidian bragi-rules/) and rejects workspace escape', async () => {
  const dir = await tmp();
  try {
    const file = path.join(dir, 'bragi.json');
    await writeFile(file, JSON.stringify({ layout: 'plain', vault: '/v', ledgerDir: 'bragi-rules', proposals: 'bragi-proposals' }));
    const visible = loadSettings({ BRAGI_CONFIG: file });
    assert.equal(visible.warnings.length, 0);
    assert.equal(visible.ledgerDir, path.resolve('/v/bragi-rules'));
    assert.equal(visible.proposalsDir, path.resolve('/v/bragi-proposals'));

    // Explicit `ledger` and BRAGI_LEDGER still take precedence over `ledgerDir`.
    await writeFile(file, JSON.stringify({ vault: '/v', ledger: 'preferred-rules', ledgerDir: 'bragi-rules' }));
    assert.equal(loadSettings({ BRAGI_CONFIG: file }).ledgerDir, path.resolve('/v/preferred-rules'));
    assert.equal(loadSettings({ BRAGI_CONFIG: file, BRAGI_LEDGER: '/env/rules' }).ledgerDir, path.normalize('/env/rules'));

    // Path-traversal, out-of-vault absolute paths, and symlink escapes in ledgerDir are rejected.
    for (const bad of ['../outside', 'rules/../../outside', '/outside/rules', 'bad\0path']) {
      await writeFile(file, JSON.stringify({ vault: '/v', ledgerDir: bad }));
      assert.throws(() => loadSettings({ BRAGI_CONFIG: file }), ConfigError, `ledgerDir=${bad}`);
    }
    for (const badNoVault of ['../outside', '/outside/rules']) {
      await writeFile(file, JSON.stringify({ ledgerDir: badNoVault }));
      assert.throws(() => loadSettings({ BRAGI_CONFIG: file }), ConfigError, `no-vault ledgerDir=${badNoVault}`);
    }
    const realVault = path.join(dir, 'vault');
    const outsideDir = path.join(dir, 'outside');
    await mkdir(realVault, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await symlink(outsideDir, path.join(realVault, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
    await writeFile(file, JSON.stringify({ vault: realVault, ledgerDir: 'link/rules' }));
    assert.throws(() => loadSettings({ BRAGI_CONFIG: file }), ConfigError, 'symlink escape inside vault must be rejected');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

// A newer version may write keys this one has never heard of; the file must stay usable (and must not be rewritten).
const withFile = async (content: unknown, check: (file: string) => void) => {
  const dir = await tmp();
  try {
    const file = path.join(dir, 'bragi.json');
    const bytes = JSON.stringify(content);
    await writeFile(file, bytes);
    check(file);
    assert.equal(await readFile(file, 'utf8'), bytes, 'reading never rewrites the file');
  } finally { await rm(dir, { recursive: true, force: true }); }
};

test('settings: an unknown top-level key is ignored with a warning that names the key and not its value', async () => {
  await withFile({ vault: '/v', author: 'Sam', futureFeature: { enabled: true, token: 'do-not-echo' }, vualt: '/x' }, (file) => {
    const s = loadSettings({ BRAGI_CONFIG: file });
    assert.deepEqual([s.vault, s.author], [path.resolve('/v'), 'Sam']);
    assert.equal(s.warnings.length, 2);
    assert.match(s.warnings.join('\n'), /"futureFeature"[\s\S]*"vualt"/);
    assert.doesNotMatch(s.warnings.join('\n'), /do-not-echo/);
  });
  assert.deepEqual(loadSettings({}).warnings, []);
});

test('settings: the settings files of earlier versions read as before, with no provider and no warning', async () => {
  const old = { layout: 'plain', vault: '/v' };
  for (const [content, agent, claudeBin] of [
    [old, null, null],
    [{ ...old, agent: 'claude', claudeBin: '/bin/claude' }, 'claude', '/bin/claude'],
    [{ ...old, agent: 'claude' }, 'claude', null],
    [{ ...old, agent: 'anthropic' }, 'anthropic', null],
    [{ ...old, agent: 'hermes' }, 'hermes', null],
  ] as const) {
    await withFile(content, (file) => {
      const s = loadSettings({ BRAGI_CONFIG: file });
      assert.deepEqual([s.agent, s.claudeBin, s.provider, s.distillProvider, s.warnings], [agent, claudeBin, null, null, []]);
    });
  }
});

test('settings: provider and distillProvider are read, an id this version does not know included', async () => {
  const provider = { id: 'future-agent-v9', model: null, baseUrl: null, futureField: 1 };
  const distillProvider = { id: 'codex-cli', bin: '/bin/codex', model: 'm', baseUrl: 'https://example.test/v1' };
  await withFile({ provider, distillProvider }, (file) => {
    const s = loadSettings({ BRAGI_CONFIG: file });
    assert.deepEqual(s.provider, { id: 'future-agent-v9', model: null, baseUrl: null });
    assert.deepEqual(s.distillProvider, distillProvider);
  });
});

test('settings: a known key of the wrong type is still refused, unknown keys beside it or not', async () => {
  for (const content of [
    { vault: 5 }, { agent: 'unknown-agent' }, { recentWorkspaces: [], scope: { kind: 'folder', folders: 'all' } }, { futureFeature: 1, claudeBin: 7 },
    { provider: 'claude-cli' }, { provider: {} }, { provider: { id: 7 } }, { provider: { id: 'anthropic', model: 7 } }, { provider: { id: 'claude-cli', bin: null } },
    { distillProvider: { id: '' } }, [], 'x',
  ]) {
    await withFile(content, (file) => assert.throws(() => loadSettings({ BRAGI_CONFIG: file }), ConfigError, JSON.stringify(content)));
  }
});

test('settings: copySources defaults to empty array and validates typed entries', async () => {
  assert.deepEqual(loadSettings({}).copySources, []);

  await withFile({
    vault: '/v',
    copySources: [
      {
        id: 'sample-app',
        label: 'サンプル アプリ',
        adapter: 'xcstrings',
        repo: '/repos/sample-app',
        files: ['App/Localizable.xcstrings'],
        screenshots: 'docs/copy-shots',
        locales: ['ja', 'en'],
        github: { owner: 'example-org', repo: 'sample-app', base: 'main' },
      },
      {
        id: 'site_web',
        label: 'example.dev',
        adapter: 'snapshot',
        repo: 'relative/site',
        github: { owner: 'example-org', repo: 'example.dev', base: 'master' },
      },
    ],
  }, (file) => {
    const s = loadSettings({ BRAGI_CONFIG: file });
    assert.equal(s.warnings.length, 0);
    assert.equal(s.copySources.length, 2);
    assert.deepEqual(s.copySources[0], {
      id: 'sample-app',
      label: 'サンプル アプリ',
      adapter: 'xcstrings',
      repo: path.normalize('/repos/sample-app'),
      files: ['App/Localizable.xcstrings'],
      screenshots: 'docs/copy-shots',
      locales: ['ja', 'en'],
      github: { owner: 'example-org', repo: 'sample-app', base: 'main' },
    });
    assert.deepEqual(s.copySources[1], {
      id: 'site_web',
      label: 'example.dev',
      adapter: 'snapshot',
      repo: path.join(path.resolve('/v'), 'relative/site'),
      github: { owner: 'example-org', repo: 'example.dev', base: 'master' },
    });
  });
});

test('settings: copySources refuses bad id, path-like label, duplicate id, unsafe files/screenshots, or bad adapter', async () => {
  const valid = { id: 'app1', label: 'App One', adapter: 'json', repo: '/repos/app1', files: ['copy.json'] };
  for (const content of [
    { copySources: 'nope' },
    { copySources: [{ ...valid, id: 'BadUpper' }] },
    { copySources: [{ ...valid, id: '-leading-dash' }] },
    { copySources: [{ ...valid, id: 'a'.repeat(65) }] },
    { copySources: [{ ...valid, label: 'path/like' }] },
    { copySources: [{ ...valid, label: 'back\\slash' }] },
    { copySources: [{ ...valid, label: '' }] },
    { copySources: [{ ...valid, adapter: 'markdown' }] },
    { copySources: [{ ...valid, repo: '' }] },
    { copySources: [{ ...valid, repo: 'relative/no-vault' }] },
    { copySources: [{ ...valid, files: ['/abs/file.json'] }] },
    { copySources: [{ ...valid, files: ['../escape.json'] }] },
    { copySources: [{ ...valid, screenshots: '../shots' }] },
    { copySources: [{ ...valid, locales: ['bad locale!'] }] },
    { copySources: [{ ...valid, github: { owner: 'bad/owner', repo: 'r', base: 'main' } }] },
    { copySources: [{ ...valid, github: { owner: 'ok', repo: 'r', base: '-bad' } }] },
    { copySources: [valid, { ...valid, label: 'Dup' }] },
  ]) {
    await withFile(content, (file) => assert.throws(() => loadSettings({ BRAGI_CONFIG: file }), ConfigError, JSON.stringify(content)));
  }
});

test('settings: webhooks.onFinish parses valid config and emits redacted warnings for invalid entries without throwing', async () => {
  assert.deepEqual(loadSettings({}).webhooks, { onFinish: null });

  const sampleKey = 'sig-sample-value';
  const sampleAuth = 'AuthSample val-123';
  const badKey = 'bad\r\ncanary-a';
  const badAuth = 'AuthSample bad\ncanary-b';

  await withFile({
    webhooks: {
      onFinish: {
        url: 'http://100.64.0.10:8080/hooks/abc?p=redacted-check',
        secret: sampleKey,
        authorization: sampleAuth,
        timeoutMs: 2500,
        headers: { 'X-Custom': 'yes' },
      },
    },
  }, (file) => {
    const s = loadSettings({ BRAGI_CONFIG: file });
    assert.deepEqual(s.warnings, []);
    assert.deepEqual(s.webhooks.onFinish, {
      url: 'http://100.64.0.10:8080/hooks/abc?p=redacted-check',
      secret: sampleKey,
      authorization: sampleAuth,
      timeoutMs: 2500,
      headers: { 'X-Custom': 'yes' },
    });
  });

  for (const [label, webhooks] of [
    ['non-object', 'bad-value-canary'],
    ['bad-onFinish', { onFinish: 42 }],
    ['ftp-scheme', { onFinish: { url: 'ftp://example.com/canary-path' } }],
    ['file-scheme', { onFinish: { url: 'file:///etc/passwd?canary=1' } }],
    ['userinfo', { onFinish: { url: 'https://user:canary-pass@example.com/hook' } }],
    ['fragment', { onFinish: { url: 'https://example.com/hook#canary-frag' } }],
    ['unknown-key', { other: { canary: 'secret-canary' } }],
  ] as const) {
    await withFile({ webhooks }, (file) => {
      const s = loadSettings({ BRAGI_CONFIG: file });
      assert.equal(s.webhooks.onFinish, null, label);
      assert.ok(s.warnings.length > 0, `${label} should warn`);
      const joined = s.warnings.join('\n');
      assert.doesNotMatch(joined, /canary|secret-token/, `${label} warning must not leak values`);
    });
  }

  await withFile({
    webhooks: {
      onFinish: {
        url: 'https://hooks.example.com/ok',
        secret: badKey,
        authorization: badAuth,
        timeoutMs: 'fast',
        headers: { 'X-Good': 'ok', 'X-Bad': 'line1\r\nline2-canary' },
      },
    },
  }, (file) => {
    const s = loadSettings({ BRAGI_CONFIG: file });
    assert.deepEqual(s.webhooks.onFinish, {
      url: 'https://hooks.example.com/ok',
      headers: { 'X-Good': 'ok' },
    });
    assert.doesNotMatch(s.warnings.join('\n'), /canary/);
    assert.equal(s.warnings.length, 4);
  });

  // Missing url (env-only URL override): no warning, all valid sibling fields preserved.
  await withFile({
    webhooks: {
      onFinish: {
        secret: sampleKey,
        authorization: sampleAuth,
        timeoutMs: 1800,
        headers: { 'X-Custom': 'env-override' },
      },
    },
  }, (file) => {
    const s = loadSettings({ BRAGI_CONFIG: file });
    assert.deepEqual(s.warnings, []);
    assert.deepEqual(s.webhooks.onFinish, {
      secret: sampleKey,
      authorization: sampleAuth,
      timeoutMs: 1800,
      headers: { 'X-Custom': 'env-override' },
    });
  });

  // Invalid file url: emits redacted warning and omits url, while keeping valid sibling fields.
  await withFile({
    webhooks: {
      onFinish: {
        url: 'ftp://example.com/canary-invalid',
        secret: sampleKey,
        authorization: sampleAuth,
        headers: { 'X-Keep': 'yes' },
      },
    },
  }, (file) => {
    const s = loadSettings({ BRAGI_CONFIG: file });
    assert.equal(s.warnings.length, 1);
    assert.doesNotMatch(s.warnings[0], /canary/);
    assert.deepEqual(s.webhooks.onFinish, {
      secret: sampleKey,
      authorization: sampleAuth,
      headers: { 'X-Keep': 'yes' },
    });
  });

  // Empty webhooks.onFinish (no valid fields at all) resolves to null.
  await withFile({ webhooks: { onFinish: {} } }, (file) => {
    const s = loadSettings({ BRAGI_CONFIG: file });
    assert.deepEqual(s.warnings, []);
    assert.equal(s.webhooks.onFinish, null);
  });

  // Non-Latin-1 characters (> U+00FF) in authorization or headers emit redacted warnings and are ignored.
  const nonLatinAuth = 'AuthSample \u3042';
  const nonLatinHdr = 'val-\u65e5\u672c\u8a9e';
  await withFile({
    webhooks: {
      onFinish: {
        url: 'https://hooks.example.com/ok',
        authorization: nonLatinAuth,
        headers: { 'X-Good': 'ascii-ok', 'X-NonLatin': nonLatinHdr },
      },
    },
  }, (file) => {
    const s = loadSettings({ BRAGI_CONFIG: file });
    assert.deepEqual(s.webhooks.onFinish, {
      url: 'https://hooks.example.com/ok',
      headers: { 'X-Good': 'ascii-ok' },
    });
    assert.equal(s.warnings.length, 2);
    assert.doesNotMatch(s.warnings.join('\n'), /\u3042|\u65e5\u672c\u8a9e/);
  });
});
