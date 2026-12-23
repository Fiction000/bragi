import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { createEditorServer } from '../server.mjs';
import { agentErrorText } from '../src/agent-error.ts';
import { setLang } from '../src/i18n.ts';
import ja from '../src/locales/ja.ts';
import en from '../src/locales/en.ts';

const runFile = promisify(execFile);
const repoRoot = path.resolve(import.meta.dirname, '../../..');
const editorEntry = path.resolve(import.meta.dirname, '../server.mjs');
const runFixture = path.resolve(import.meta.dirname, 'fixtures/run');
const json = value => JSON.stringify(value);

function cleanEnv(home, extra = {}) {
  const base = Object.fromEntries(
    Object.entries(process.env).filter(
      ([k]) => !k.startsWith('BRAGI_') && k !== 'PORT' && k !== 'ELECTRON_RUN_AS_NODE',
    ),
  );
  return {
    ...base,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_STATE_HOME: path.join(home, '.local', 'state'),
    ...extra,
  };
}

function unsetAgentEnv() {
  const saved = {};
  for (const key of ['BRAGI_AGENT', 'BRAGI_CLAUDE_BIN', 'BRAGI_ANTHROPIC_API_KEY', 'BRAGI_HERMES_API_URL', 'BRAGI_HERMES_API_KEY', 'HERMES_API_URL', 'HERMES_API_KEY']) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  return () => {
    for (const [key, val] of Object.entries(saved)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  };
}

test('DEF-01: unconfigured agent returns structured code agent_unconfigured on edits/asks/reviews 503', async () => {
  const restore = unsetAgentEnv();
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-def01-api-')));
  const run = path.join(tmp, 'run');
  await cp(runFixture, run, { recursive: true });
  const server = await createEditorServer({ run, port: 0 });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const api = (url, init = {}) => fetch(origin + url, { ...init, headers: { ...(init.body ? { 'content-type': 'application/json', origin } : {}), ...init.headers } });
  try {
    const edits = await api('/api/edits', { method: 'POST', body: json({}) });
    assert.equal(edits.status, 503);
    assert.equal((await edits.json()).code, 'agent_unconfigured');

    const asks = await api('/api/asks', { method: 'POST', body: json({}) });
    assert.equal(asks.status, 503);
    assert.equal((await asks.json()).code, 'agent_unconfigured');

    const reviews = await api('/api/reviews/start?target=kawazoi', { method: 'POST', body: json({}) });
    assert.equal(reviews.status, 503);
    assert.equal((await reviews.json()).code, 'agent_unconfigured');
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(tmp, { recursive: true, force: true });
    restore();
  }
});

test('DEF-01: agentErrorText localizes code agent_unconfigured in ja and en for settings and CLI modes', () => {
  const raw = { error: 'Agent API is not configured', code: 'agent_unconfigured' };
  setLang('ja');
  try {
    assert.equal(agentErrorText(raw, 'fallback', { hasSettings: true }), ja['agent.unconfigured.settings']);
    assert.match(agentErrorText(raw, 'fallback', { hasSettings: true }), /エージェント・MCP/);
    assert.doesNotMatch(agentErrorText(raw, 'fallback', { hasSettings: true }), /Agent API is not configured/);
    assert.equal(agentErrorText(raw, 'fallback', { hasSettings: false }), ja['agent.unconfigured.cli']);
    assert.match(agentErrorText(raw, 'fallback', { hasSettings: false }), /BRAGI_AGENT=claude/);
    assert.doesNotMatch(agentErrorText(raw, 'fallback', { hasSettings: false }), /BRAGI_CLAUDE_BIN/);
  } finally {
    setLang('ja');
  }
  setLang('en');
  try {
    assert.equal(agentErrorText(raw, 'fallback', { hasSettings: true }), en['agent.unconfigured.settings']);
    assert.match(agentErrorText(raw, 'fallback', { hasSettings: true }), /Agent & MCP/);
    assert.doesNotMatch(agentErrorText(raw, 'fallback', { hasSettings: true }), /Agent API is not configured/);
    assert.equal(agentErrorText(raw, 'fallback', { hasSettings: false }), en['agent.unconfigured.cli']);
    assert.match(agentErrorText(raw, 'fallback', { hasSettings: false }), /BRAGI_AGENT=claude/);
    assert.doesNotMatch(agentErrorText(raw, 'fallback', { hasSettings: false }), /BRAGI_CLAUDE_BIN/);
  } finally {
    setLang('ja');
  }
});

test('DEF-04 & DEF-05: README uses unified package.json DMG links everywhere, reference docs use single-SemVer DMG flow, and MCP get_context documents optional slug/medium', async () => {
  const pkg = JSON.parse(await readFile(path.join(repoRoot, 'package.json'), 'utf8'));
  const readme = await readFile(path.join(repoRoot, 'README.md'), 'utf8');
  const reference = await readFile(path.join(repoRoot, 'docs', 'reference.md'), 'utf8');
  const expectedUrl = `https://github.com/Fiction000/bragi/releases/download/v${pkg.version}/Bragi-${pkg.version}-arm64.dmg`;
  const dmgLinks = [...readme.matchAll(/https:\/\/github\.com\/Fiction000\/bragi\/releases\/download\/[^)"'\s]+\.dmg/g)].map(m => m[0]);
  assert.doesNotMatch(readme, /0\.1\.0-beta\.\d+/);
  assert.ok(dmgLinks.length >= 2, `expected both hero and Quick Start DMG links in README.md, found ${dmgLinks.length}`);
  for (const link of dmgLinks) {
    assert.equal(link, expectedUrl, `DMG download link drifted: ${link}`);
  }
  assert.match(readme, new RegExp(`Download for macOS \\(Bragi-${pkg.version.replaceAll('.', '\\.')}-arm64\\.dmg\\)`));
  assert.match(readme, /follow the \[web editor setup instructions\]\(#cli\) for your shell/);
  assert.match(readme, /<a id="cli"><\/a>/);
  assert.doesNotMatch(readme, /`slug` is required; unregistered slugs return an error/);
  assert.match(readme, /get_context[\s\S]{0,220}optional/i);
  assert.match(readme, /get_context[\s\S]{0,260}medium/i);
  assert.doesNotMatch(reference, /BRAGI_DMG_VERSION=0\.1\.0-beta\./);
  assert.doesNotMatch(reference, /0\.1\.0-beta\.\d+/);
  assert.match(reference, /check-release-version\.mjs/);
  assert.match(reference, /dist\/Bragi-\$\{VERSION\}-arm64\.dmg/);
  assert.doesNotMatch(reference, /`slug` is required; unregistered slugs return an error/);
  assert.match(reference, /get_context[\s\S]{0,220}optional/i);
  assert.match(reference, /get_context[\s\S]{0,260}medium/i);
  assert.match(reference, /An unknown draft slug comes back as an error/);
  assert.match(reference, /The exception is `get_context`/);
  assert.match(reference, /article, as Markdown to paste into a brief/);
  assert.match(reference, /bragi context <draft>/);
});

test('README displays readme-hero.png and bragi-demo-loop.gif (<= 4 MB) before completion.png, and assets exist on disk', async () => {
  const readme = await readFile(path.join(repoRoot, 'README.md'), 'utf8');
  const heroRel = 'docs/images/readme-hero.png';
  const demoRel = 'docs/images/bragi-demo-loop.gif';
  const heroIdx = readme.indexOf(`src="${heroRel}"`);
  const demoIdx = readme.indexOf(`src="${demoRel}"`);
  assert.ok(heroIdx >= 0, `expected README.md to reference ${heroRel}`);
  assert.ok(demoIdx > heroIdx, `expected ${demoRel} to appear after ${heroRel}`);
  const completionIdx = readme.indexOf('src="docs/images/completion.png"');
  assert.ok(completionIdx > demoIdx, 'expected bragi-demo-loop.gif to appear before completion.png');
  const heroStat = await stat(path.join(repoRoot, heroRel));
  assert.ok(heroStat.isFile() && heroStat.size > 0, `expected ${heroRel} to be a non-empty file on disk`);
  const demoStat = await stat(path.join(repoRoot, demoRel));
  assert.ok(demoStat.isFile() && demoStat.size > 0, `expected ${demoRel} to be a non-empty file on disk`);
  assert.ok(demoStat.size <= 4 * 1024 * 1024, `expected ${demoRel} <= 4 MB, got ${demoStat.size} bytes`);
});

test('N05: workspace switcher uses dedicated short workspace.kind.* labels instead of Step 1 card titles', async () => {
  const src = await readFile(path.join(repoRoot, 'apps', 'editor', 'src', 'workspaces.tsx'), 'utf8');
  assert.match(src, /`workspace\.kind\.\$\{kind\}`/);
  assert.doesNotMatch(src, /setup\.kind\.\$\{kind\}\.name/);
  assert.equal(en['workspace.kind.folder'], 'Folder');
  assert.equal(en['workspace.kind.obsidian'], 'Obsidian');
  assert.equal(en['workspace.kind.github'], 'GitHub');
  assert.equal(en['workspace.kind.sample'], 'Sample');
  assert.equal(ja['workspace.kind.folder'], 'フォルダ');
  assert.equal(ja['workspace.kind.obsidian'], 'Obsidian');
  assert.equal(ja['workspace.kind.github'], 'GitHub');
  assert.equal(ja['workspace.kind.sample'], 'サンプル');
  assert.notEqual(en['workspace.kind.folder'], en['setup.kind.folder.name']);
  assert.notEqual(ja['workspace.kind.folder'], ja['setup.kind.folder.name']);
});

test('DEF-06: bragi-editor supports --help, -h, --version, and -v without BRAGI_VAULT', async () => {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-def06-')));
  const pkg = JSON.parse(await readFile(path.join(repoRoot, 'package.json'), 'utf8'));
  try {
    const env = cleanEnv(tmp);
    for (const flag of ['--help', '-h']) {
      const { stdout, stderr } = await runFile(process.execPath, [editorEntry, flag], { env });
      assert.equal(stderr, '');
      assert.match(stdout, /--port/);
      assert.match(stdout, /--desktop/);
      assert.match(stdout, /BRAGI_VAULT/);
    }
    for (const flag of ['--version', '-v']) {
      const { stdout, stderr } = await runFile(process.execPath, [editorEntry, flag], { env });
      assert.equal(stderr, '');
      assert.match(stdout.trim(), new RegExp(pkg.version.replaceAll('.', '\\.')));
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('DEF-07: bragi-editor exits 1 with occupied port and --port hint on EADDRINUSE', async () => {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-def07-')));
  const blocker = net.createServer();
  await new Promise(resolve => blocker.listen(0, '127.0.0.1', resolve));
  const occupiedPort = blocker.address().port;
  const configFile = path.join(tmp, 'bragi.config.json');
  try {
    await writeFile(configFile, '{}\n');
    let failed = null;
    try {
      await runFile(process.execPath, [editorEntry, '--desktop', '--port', String(occupiedPort)], {
        env: cleanEnv(tmp, { BRAGI_CONFIG: configFile }),
      });
    } catch (error) {
      failed = error;
    }
    assert.ok(failed, 'expected non-zero exit when port is occupied');
    assert.equal(failed.code, 1);
    assert.match(failed.stderr, new RegExp(`Port ${occupiedPort} is already in use`));
    assert.match(failed.stderr, new RegExp(`bragi-editor --port ${occupiedPort + 1}`));
  } finally {
    await new Promise(resolve => blocker.close(resolve));
    await rm(tmp, { recursive: true, force: true });
  }
});

test('DEF-10: frontmatter GET/POST returns sourceRaw reflecting whether frontmatter changed', async () => {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-def10-fm-')));
  const vault = path.join(tmp, 'notes');
  await mkdir(vault, { recursive: true });
  const initial = '---\ntitle: Before Title\n---\n\n本文です。\n';
  await writeFile(path.join(vault, 'note.md'), initial);
  const server = await createEditorServer({
    port: 0,
    draftsRoot: path.join(vault, '.bragi', 'runs'),
    ledgerDir: path.join(vault, '.bragi', 'ledger'),
    proposalsDir: path.join(vault, '.bragi', 'proposals'),
    plainRoot: vault,
    scope: { kind: 'folder', folders: [''] },
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    const dash = await (await fetch(`${origin}/api/dashboard`)).json();
    const key = dash.drafts[0].editorRuns[0].key;
    const targetId = dash.drafts[0].editorRuns[0].targets[0].id;
    const before = await (await fetch(`${origin}/r/${key}/api/drafts/${targetId}/frontmatter`)).json();
    assert.equal(before.sourceRaw, '---\ntitle: Before Title\n---\n\n');
    assert.equal(before.raw, before.sourceRaw);

    const updatedRes = await fetch(`${origin}/r/${key}/api/drafts/${targetId}/frontmatter`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin },
      body: json({ baseRevision: before.revision, set: { title: 'After Title Only' } }),
    });
    assert.equal(updatedRes.status, 200);
    const after = await updatedRes.json();
    assert.equal(after.sourceRaw, '---\ntitle: Before Title\n---\n\n');
    assert.notEqual(after.raw, after.sourceRaw);
    assert.match(after.raw, /After Title Only/);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(tmp, { recursive: true, force: true });
  }
});
