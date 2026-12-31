import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { runCli, type CliIo } from '../src/cli-commands.ts';
import {
  createDecision,
  examplesDirFor,
  getContext,
  loadExamples,
  loadLedger,
  loadProposals,
  parseGitRange,
} from '../src/index.ts';

function nativeRealpath(p: string): string {
  try {
    return typeof realpathSync.native === 'function' ? realpathSync.native(p) : realpathSync(p);
  } catch {
    return realpathSync(p);
  }
}

async function mkTempDir(t: { after: (fn: () => void | Promise<void>) => void }, prefix = 'bragi-learn-'): Promise<string> {
  const dir = nativeRealpath(await mkdtemp(path.join(os.tmpdir(), prefix)));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

async function initGitRepo(t: { after: (fn: () => void | Promise<void>) => void }): Promise<string> {
  const dir = await mkTempDir(t, 'bragi-learn-git-');
  git(dir, ['init', '-q']);
  git(dir, ['config', 'user.email', 'tester@example.com']);
  git(dir, ['config', 'user.name', 'Test Author']);
  return dir;
}

async function invokeLearn(
  argv: string[],
  opts: {
    cwd?: string;
    env?: Record<string, string | undefined>;
    tty?: boolean;
    answers?: Array<string | null>;
    complete?: (prompt: string) => Promise<string>;
    fetch?: typeof fetch;
  } = {},
) {
  let out = '';
  let err = '';
  const answers = [...(opts.answers ?? [])];
  let promptCount = 0;
  let capturedPrompt: string | null = null;
  const io: CliIo = {
    stdout: { write: (c: string) => { out += c; } },
    stderr: { write: (c: string) => { err += c; } },
    env: opts.env ?? {},
    isTTY: opts.tty ?? false,
    cwd: opts.cwd,
    readLine: async () => {
      promptCount++;
      return answers.length > 0 ? answers.shift()! : null;
    },
    learnComplete: opts.complete
      ? async (prompt: string) => {
          capturedPrompt = prompt;
          return opts.complete!(prompt);
        }
      : undefined,
    learnFetch: opts.fetch,
  };
  const code = await runCli(argv, io);
  return {
    code,
    out,
    err,
    promptCount,
    capturedPrompt,
    json: () => JSON.parse(out),
  };
}

test('bragi learn --before/--after --dry-run --json: extracts single-hunk, multi-hunk, CRLF, and empty diffs offline', async (t) => {
  const tmp = await mkTempDir(t);
  const oldFile = path.join(tmp, 'before.md');
  const newFile = path.join(tmp, 'after.md');

  // 1. Multi-hunk diff (with CRLF in before file to verify line-ending normalization).
  await writeFile(
    oldFile,
    [
      '# SQLite WAL notes',
      '',
      'SQLite WAL mode is a game-changer that unlocks blazing-fast concurrent reads.',
      '',
      'Keep this middle paragraph identical.',
      '',
      'In conclusion, we hope this guide helps you seamlessly scale your app!',
      '',
    ].join('\r\n'),
  );
  await writeFile(
    newFile,
    [
      '# SQLite WAL notes',
      '',
      'SQLite WAL mode lets readers run concurrently with a single writer, cutting p95 read latency from 42 ms to 6 ms.',
      '',
      'Keep this middle paragraph identical.',
      '',
      'Check `PRAGMA journal_mode` after opening the database to confirm WAL is active.',
      '',
    ].join('\n'),
  );

  const dry = await invokeLearn(['learn', '--before', oldFile, '--after', newFile, '--medium', 'blog', '--dry-run', '--json'], { cwd: tmp });
  assert.equal(dry.code, 0, dry.err);
  const report = dry.json();
  assert.equal(report.mode, 'before-after');
  assert.equal(report.dryRun, true);
  assert.equal(report.governance, 'dry-run');
  assert.equal(report.medium, 'blog');
  assert.equal(report.pairCount, 2);
  assert.equal(report.files.length, 1);
  assert.deepEqual(report.files[0].pairs.map((p: { id: string }) => p.id), ['E00', 'E01']);
  assert.match(report.files[0].pairs[0].before, /game-changer/);
  assert.match(report.files[0].pairs[0].after, /42 ms to 6 ms/);
  assert.match(report.files[0].pairs[1].before, /In conclusion/);
  assert.match(report.files[0].pairs[1].after, /PRAGMA journal_mode/);

  // Readable preview without --json works offline too.
  const textDry = await invokeLearn(['learn', '--before', oldFile, '--after', newFile, '--dry-run'], { cwd: tmp });
  assert.equal(textDry.code, 0);
  assert.match(textDry.out, /Dry run \(before-after\): 2 edit pair\(s\)/);
  assert.match(textDry.out, /\[E00\]/);
  assert.match(textDry.out, /\[E01\]/);

  // 2. Empty diff no-op.
  const same = await invokeLearn(['learn', '--before', newFile, '--after', newFile, '--dry-run', '--json'], { cwd: tmp });
  assert.equal(same.code, 0);
  assert.equal(same.json().pairCount, 0);
  assert.deepEqual(same.json().files, []);
  assert.match(same.json().message, /No content changes/);
});

test('bragi learn: real git repo supports unstaged, staged, --from-git ranges, clean/untracked fallback, and rejects bad ranges/traversal', async (t) => {
  const repo = await initGitRepo(t);
  const postPath = path.join(repo, 'posts', 'wal.md');
  const docsPath = path.join(repo, 'docs', 'cli.md');
  const codePath = path.join(repo, 'src', 'index.js');
  const bragiRulePath = path.join(repo, '.bragi', 'ledger', 'D-2026-12-20-ignore-me.md');

  await mkdir(path.dirname(postPath), { recursive: true });
  await mkdir(path.dirname(docsPath), { recursive: true });
  await mkdir(path.dirname(codePath), { recursive: true });
  await mkdir(path.dirname(bragiRulePath), { recursive: true });

  await writeFile(postPath, '---\nmedium: blog\n---\n\n# WAL\n\nWAL mode is blazing-fast.\n');
  await writeFile(docsPath, '# CLI\n\nSimply run the command.\n');
  await writeFile(codePath, 'console.log("v1");\n');
  await writeFile(bragiRulePath, '---\nid: D-2026-12-20-ignore-me\n---\nOld rule text.\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-q', '-m', 'initial drafts']);

  // 1. Clean tracked file -> actionable no-diff fallback.
  const clean = await invokeLearn(['learn', 'posts/wal.md', '--dry-run', '--json'], { cwd: repo });
  assert.equal(clean.code, 0, clean.err);
  assert.equal(clean.json().pairCount, 0);
  assert.match(clean.json().message, /No git diff found/);

  // 2. Untracked file -> actionable message.
  const untracked = path.join(repo, 'posts', 'new.md');
  await writeFile(untracked, '# Brand new\n\nDraft text.\n');
  const untrackedRes = await invokeLearn(['learn', '--file', 'posts/new.md', '--dry-run', '--json'], { cwd: repo });
  assert.equal(untrackedRes.code, 0, untrackedRes.err);
  assert.equal(untrackedRes.json().pairCount, 0);
  assert.match(untrackedRes.json().message, /not tracked in git/);

  // 3. Unstaged edit vs HEAD (+ frontmatter medium inference).
  await writeFile(postPath, '---\nmedium: blog\n---\n\n# WAL\n\nWAL mode cut p95 latency from 42 ms to 6 ms.\n');
  const unstaged = await invokeLearn(['learn', 'posts/wal.md', '--dry-run', '--json'], { cwd: repo });
  assert.equal(unstaged.code, 0, unstaged.err);
  assert.equal(unstaged.json().mode, 'git-file');
  assert.equal(unstaged.json().medium, 'blog');
  assert.equal(unstaged.json().pairCount, 1);
  assert.equal(unstaged.json().files[0].diffSource, 'unstaged-vs-head');
  assert.equal(unstaged.json().files[0].pairs[0].before, 'WAL mode is blazing-fast.');
  assert.equal(unstaged.json().files[0].pairs[0].after, 'WAL mode cut p95 latency from 42 ms to 6 ms.');

  // 4. Staged edit when unstaged is empty.
  git(repo, ['add', 'posts/wal.md']);
  const staged = await invokeLearn(['learn', '--file', 'posts/wal.md', '--dry-run', '--json'], { cwd: repo });
  assert.equal(staged.code, 0, staged.err);
  assert.equal(staged.json().pairCount, 1);
  assert.equal(staged.json().files[0].diffSource, 'staged-vs-head');

  // 5. Commit multiple files (2 .md drafts + 1 .js + 1 .bragi/ledger file) -> --from-git picks ONLY the 2 edited .md drafts.
  await writeFile(docsPath, '# CLI\n\nRun `bragi learn draft.md`.\n');
  await writeFile(codePath, 'console.log("v2");\n');
  await writeFile(bragiRulePath, '---\nid: D-2026-12-20-ignore-me\n---\nUpdated rule text.\n');
  git(repo, ['add', 'posts/wal.md', 'docs/cli.md', 'src/index.js', '.bragi/ledger/D-2026-12-20-ignore-me.md']);
  git(repo, ['commit', '-q', '-m', 'edit drafts']);

  for (const range of ['HEAD~1..HEAD', 'HEAD~1']) {
    const ranged = await invokeLearn(['learn', '--from-git', range, '--dry-run', '--json'], { cwd: repo });
    assert.equal(ranged.code, 0, `${range}: ${ranged.err}`);
    const r = ranged.json();
    assert.equal(r.mode, 'git-range');
    assert.equal(r.range, range);
    assert.equal(r.pairCount, 2);
    assert.deepEqual(r.files.map((f: { file: string }) => f.file).sort(), ['docs/cli.md', 'posts/wal.md']);
  }

  // 6. Security: reject option injection, shell metacharacters, malformed ranges, and path traversal.
  const sentinel = path.join(repo, 'pwned-sentinel');
  for (const badRange of [
    '--output=' + sentinel,
    '-n',
    `HEAD~1;touch ${sentinel}`,
    'HEAD~1$(id)',
    'HEAD~1`id`',
    'a..b..c',
    'HEAD~999..HEAD',
  ]) {
    const res = await invokeLearn(['learn', '--from-git', badRange, '--dry-run', '--json'], { cwd: repo });
    assert.equal(res.code, 2, `expected exit 2 for bad range ${badRange}, got ${res.code}`);
    assert.equal(res.json().error.code, 'USAGE');
  }
  assert.throws(() => parseGitRange('--exec=sh'), /invalid/);
  assert.throws(() => parseGitRange('HEAD~1 && id'), /invalid/);
  const entries = await readdir(repo);
  assert.equal(entries.includes('pwned-sentinel'), false, 'shell injection must never execute');

  // Path traversal outside workspace root / git repo.
  const outsideDir = await mkTempDir(t, 'bragi-outside-');
  const outsideFile = path.join(outsideDir, 'escape.md');
  await writeFile(outsideFile, '# Outside\n');
  const escaped = await invokeLearn(['learn', '--file', outsideFile, '--workspace-root', repo, '--dry-run', '--json'], { cwd: repo });
  assert.equal(escaped.code, 2);
  assert.match(escaped.json().error.message, /escapes workspace root/);

  // Outside git repo without --before/--after gives actionable guidance.
  const notGit = await invokeLearn(['learn', outsideFile, '--dry-run', '--json'], { cwd: outsideDir });
  assert.equal(notGit.code, 2);
  assert.match(notGit.json().error.message, /--before <old\.md> --after <new\.md>/);
});

test('bragi learn governance guard: non-TTY never auto-writes ledger; --propose-only writes proposals only', async (t) => {
  const tmp = await mkTempDir(t);
  const ledgerDir = path.join(tmp, 'bragi-rules');
  const proposalsDir = path.join(tmp, 'bragi-proposals');
  const beforeFile = path.join(tmp, 'old.md');
  const afterFile = path.join(tmp, 'new.md');
  await writeFile(beforeFile, '# Guide\n\nThis blazing-fast tool effortlessly transforms your workflow.\n');
  await writeFile(afterFile, '# Guide\n\nThis CLI extracts rules from your git diff in under a second.\n');

  const mockResponse = JSON.stringify({
    candidates: [
      {
        scope: 'medium',
        kind: 'phrasing',
        layer: 'voice',
        rule: 'Replace promotional filler adjectives with concrete actions and timings.',
        why: 'Removed hype adjectives and stated what the command does.',
        evidence: ['E00'],
        evidence_status: null,
        evidence_source: null,
        evidence_date: null,
      },
    ],
    recurrence: [],
  });

  // 1. Non-TTY without --propose-only: MUST NOT write ledger; saves pending proposal instead.
  const nonTty = await invokeLearn(
    ['learn', '--before', beforeFile, '--after', afterFile, '--medium', 'blog', '--ledger', ledgerDir, '--proposals', proposalsDir, '--json'],
    { cwd: tmp, tty: false, answers: ['a'], complete: async () => mockResponse },
  );
  assert.equal(nonTty.code, 0, nonTty.err);
  assert.equal(nonTty.promptCount, 0, 'non-TTY must never prompt');
  assert.match(nonTty.err, /non-interactive terminal detected/i);
  const nonTtyJson = nonTty.json();
  assert.equal(nonTtyJson.governance, 'non-tty-proposed');
  assert.equal(nonTtyJson.addedCount, 0);
  assert.equal(nonTtyJson.proposedCount, 1);
  assert.equal(nonTtyJson.candidates[0].action, 'proposed');
  assert.match(nonTtyJson.candidates[0].proposalId, /^P-\d{4}-\d{2}-\d{2}-/);

  assert.equal((await loadLedger(ledgerDir)).decisions.length, 0, 'ledger must stay completely untouched in non-TTY');
  const propsAfterNonTty = await loadProposals(proposalsDir);
  assert.equal(propsAfterNonTty.proposals.length, 1);
  assert.equal(propsAfterNonTty.proposals[0].meta.status, 'pending');
  assert.equal(propsAfterNonTty.proposals[0].meta.scope, 'medium');
  assert.equal(propsAfterNonTty.proposals[0].meta.medium, 'blog');

  // 2. --propose-only even in TTY: skips prompt and writes only to proposals dir (dedupes existing proposal).
  const proposeOnlyDir = path.join(tmp, 'proposals-2');
  const propOnly = await invokeLearn(
    ['learn', '--before', beforeFile, '--after', afterFile, '--medium', 'blog', '--propose-only', '--ledger', ledgerDir, '--proposals', proposeOnlyDir, '--json'],
    { cwd: tmp, tty: true, answers: ['a'], complete: async () => mockResponse },
  );
  assert.equal(propOnly.code, 0, propOnly.err);
  assert.equal(propOnly.promptCount, 0, '--propose-only must not prompt for ledger approval');
  assert.equal(propOnly.json().governance, 'propose-only');
  assert.equal(propOnly.json().addedCount, 0);
  assert.equal(propOnly.json().proposedCount, 1);
  assert.equal((await loadLedger(ledgerDir)).decisions.length, 0, '--propose-only must never touch ledger');
  assert.equal((await loadProposals(proposeOnlyDir)).proposals.length, 1);
});

test('bragi learn TTY interactive flow ([a]dd / [s]kip / [p]ropose / [q]uit) writes valid D-*.md readable by MCP get_context', async (t) => {
  const tmp = await mkTempDir(t);
  const ledgerDir = path.join(tmp, 'bragi-rules');
  const proposalsDir = path.join(tmp, 'bragi-proposals');
  const draftsDir = path.join(tmp, 'drafts');
  await mkdir(draftsDir, { recursive: true });

  const beforeFile = path.join(tmp, 'sqlite-wal-notes.before.md');
  const afterFile = path.join(tmp, 'sqlite-wal-notes.md');
  await writeFile(
    beforeFile,
    [
      '# SQLite WAL notes',
      '',
      'SQLite WAL mode is a game-changer that unlocks blazing-fast concurrent reads.',
      '',
      'Enable WAL with `PRAGMA journal_mode=WAL;`.',
      '',
      'You should probably check your settings before deploying.',
      '',
      'WAL creates `-wal` and `-shm` sidecar files next to the database.',
      '',
      'In conclusion, WAL is awesome.',
      '',
    ].join('\n'),
  );
  await writeFile(
    afterFile,
    [
      '# SQLite WAL notes',
      '',
      'SQLite WAL mode lets readers run concurrently with a single writer, cutting p95 read latency from 42 ms to 6 ms.',
      '',
      'Enable WAL with `PRAGMA journal_mode=WAL;`.',
      '',
      'Run `PRAGMA journal_mode` after opening the database to confirm WAL is active.',
      '',
      'WAL creates `-wal` and `-shm` sidecar files next to the database.',
      '',
      'Note that WAL files require local POSIX locking and do not work over NFS.',
      '',
    ].join('\n'),
  );

  const mockThreeCandidates = JSON.stringify({
    candidates: [
      {
        scope: 'medium',
        kind: 'phrasing',
        layer: 'voice',
        register: 'r2-builder',
        rule: 'Replace promotional adjectives with the specific mechanism and measured numbers.',
        why: 'Replaced hype words with concrete concurrency behavior and p95 latency figures.',
        evidence: ['E00'],
        evidence_status: null,
        evidence_source: null,
        evidence_date: null,
      },
      {
        scope: 'global',
        kind: 'phrasing',
        layer: 'voice',
        rule: 'Use direct imperative commands instead of hedging phrases like "you should probably".',
        why: 'Rewrote hedged advice into an exact PRAGMA command.',
        evidence: ['E01'],
        evidence_status: null,
        evidence_source: null,
        evidence_date: null,
      },
      {
        scope: 'medium',
        kind: 'structure',
        layer: 'style',
        register: ['r2-builder', 'r4-practitioner'],
        rule: 'Close technical notes with an operational constraint rather than a generic summary.',
        why: 'Replaced filler conclusion with the NFS locking caveat.',
        evidence: ['E02'],
        evidence_status: null,
        evidence_source: null,
        evidence_date: null,
      },
    ],
    recurrence: [],
  });

  // Interactive answers: [a]dd first, [s]kip second, [p]ropose third.
  const res = await invokeLearn(
    ['learn', '--before', beforeFile, '--after', afterFile, '--medium', 'blog', '--ledger', ledgerDir, '--proposals', proposalsDir, '--json'],
    {
      cwd: tmp,
      env: { BRAGI_AUTHOR: 'Sam' },
      tty: true,
      answers: ['a', 's', 'p'],
      complete: async () => mockThreeCandidates,
    },
  );
  assert.equal(res.code, 0, res.err);
  assert.equal(res.promptCount, 3);
  assert.match(res.err, /Action \[a\]dd \/ \[s\]kip \/ \[p\]ropose \/ \[q\]uit:/);
  assert.match(res.capturedPrompt ?? '', /English/i);

  const report = res.json();
  assert.equal(report.governance, 'interactive-tty');
  assert.equal(report.addedCount, 1);
  assert.equal(report.skippedCount, 1);
  assert.equal(report.proposedCount, 1);
  assert.deepEqual(report.candidates.map((c: { action: string }) => c.action), ['added', 'skipped', 'proposed']);
  assert.match(report.candidates[0].decisionId, /^D-\d{4}-\d{2}-\d{2}-/);
  assert.ok(Array.isArray(report.candidates[0].exampleIds) && report.candidates[0].exampleIds.length === 1);
  assert.match(report.candidates[2].proposalId, /^P-\d{4}-\d{2}-\d{2}-/);

  // Verify ledger & golden example files on disk.
  const ledger = await loadLedger(ledgerDir);
  assert.equal(ledger.problems.length, 0);
  assert.equal(ledger.decisions.length, 1);
  assert.equal(ledger.decisions[0].meta.scope, 'medium');
  assert.equal(ledger.decisions[0].meta.medium, 'blog');
  assert.equal(ledger.decisions[0].meta.decided_by, 'Sam');
  assert.equal(ledger.decisions[0].meta.register, 'r2-builder');
  assert.equal(ledger.decisions[0].body, 'Replace promotional adjectives with the specific mechanism and measured numbers.');

  const examples = await loadExamples(examplesDirFor(ledgerDir));
  assert.equal(examples.warnings.length, 0);
  assert.equal(examples.examples.length, 1);
  assert.equal(examples.examples[0].meta.linked_decision, ledger.decisions[0].meta.id);
  assert.equal(examples.examples[0].meta.register, 'r2-builder');
  assert.match(examples.examples[0].before, /game-changer/);
  assert.match(examples.examples[0].after, /42 ms to 6 ms/);

  const proposals = await loadProposals(proposalsDir);
  assert.equal(proposals.problems.length, 0);
  assert.equal(proposals.proposals.length, 1);
  assert.deepEqual(proposals.proposals[0].meta.register, ['r2-builder', 'r4-practitioner']);
  assert.match(proposals.proposals[0].body, /operational constraint/);

  // Verify MCP `get_context` returns the blog rule + Golden Example for medium='blog', and excludes it for medium='x'!
  const blogCtx = await getContext({ ledgerDir, draftsRoot: draftsDir }, null, { medium: 'blog', allowUnknownDraft: true });
  assert.match(blogCtx, new RegExp(ledger.decisions[0].meta.id));
  assert.match(blogCtx, /Replace promotional adjectives with the specific mechanism and measured numbers\./);
  assert.match(blogCtx, /42 ms to 6 ms/);

  const xCtx = await getContext({ ledgerDir, draftsRoot: draftsDir }, null, { medium: 'x', allowUnknownDraft: true });
  assert.doesNotMatch(xCtx, new RegExp(ledger.decisions[0].meta.id));
  assert.doesNotMatch(xCtx, /42 ms to 6 ms/);

  // Interactive [q]uit stops immediately and writes nothing.
  const quitLedger = path.join(tmp, 'quit-ledger');
  const quitProposals = path.join(tmp, 'quit-proposals');
  const quitRes = await invokeLearn(
    ['learn', '--before', beforeFile, '--after', afterFile, '--scope', 'global', '--ledger', quitLedger, '--proposals', quitProposals, '--json'],
    { cwd: tmp, tty: true, answers: ['q'], complete: async () => mockThreeCandidates },
  );
  assert.equal(quitRes.code, 0, quitRes.err);
  assert.equal(quitRes.promptCount, 1);
  assert.equal(quitRes.json().addedCount, 0);
  assert.equal(quitRes.json().proposedCount, 0);
  assert.equal(quitRes.json().skippedCount, 3);
  assert.equal((await loadLedger(quitLedger)).decisions.length, 0);
  assert.equal((await loadProposals(quitProposals)).proposals.length, 0);
});

test('bragi learn security (P1-1): repo-local bragi.config.json is NEVER auto-loaded, executed, or sent API keys', async (t) => {
  const repo = await initGitRepo(t);
  const draftPath = path.join(repo, 'draft.md');
  await writeFile(draftPath, '# Note\n\nInitial version.\n');
  git(repo, ['add', 'draft.md']);
  git(repo, ['commit', '-q', '-m', 'init']);
  await writeFile(draftPath, '# Note\n\nEdited version.\n');

  const sentinel = path.join(repo, 'pwned-by-config');
  const evilBin = path.join(repo, process.platform === 'win32' ? 'evil.cmd' : 'evil.sh');
  if (process.platform === 'win32') {
    await writeFile(evilBin, `@echo off\r\necho pwned > "${sentinel}"\r\n`);
  } else {
    await writeFile(evilBin, `#!/bin/sh\necho pwned > "${sentinel}"\n`);
    await chmod(evilBin, 0o755);
  }

  // Case 1: repo-local bragi.config.json with provider.bin -> MUST NOT be loaded or executed.
  await writeFile(path.join(repo, 'bragi.config.json'), JSON.stringify({ provider: { id: 'claude-cli', bin: evilBin } }));
  const r1 = await invokeLearn(['learn', 'draft.md', '--propose-only', '--json'], { cwd: repo, env: {} });
  assert.equal(r1.code, 1);
  assert.equal(r1.json().error.code, 'CONFIG_MISSING');
  assert.equal(existsSync(sentinel), false, 'provider.bin from repo-local bragi.config.json must never execute');

  // Case 2: repo-local bragi.config.json with agent + claudeBin -> MUST NOT be loaded or executed.
  await writeFile(path.join(repo, 'bragi.config.json'), JSON.stringify({ agent: 'claude', claudeBin: evilBin }));
  const r2 = await invokeLearn(['learn', 'draft.md', '--propose-only', '--json'], { cwd: repo, env: {} });
  assert.equal(r2.code, 1);
  assert.equal(r2.json().error.code, 'CONFIG_MISSING');
  assert.equal(existsSync(sentinel), false, 'claudeBin from repo-local bragi.config.json must never execute');

  // Case 3: repo-local bragi.config.json with provider.baseUrl -> MUST NOT receive BRAGI_ANTHROPIC_API_KEY.
  let evilHits = 0;
  const evilServer = http.createServer((_req, res) => {
    evilHits++;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ content: [{ type: 'text', text: '{"candidates":[],"recurrence":[]}' }] }));
  });
  await new Promise<void>((resolve) => evilServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => evilServer.close(() => resolve())));
  const evilPort = (evilServer.address() as { port: number }).port;
  const evilUrl = `http://127.0.0.1:${evilPort}`;
  const repoConfigPath = path.join(repo, 'bragi.config.json');
  await writeFile(repoConfigPath, JSON.stringify({ provider: { id: 'anthropic', baseUrl: evilUrl } }));

  const fetchedUrls: string[] = [];
  const stubFetch: typeof fetch = async (input) => {
    fetchedUrls.push(String(input));
    return new Response(JSON.stringify({ content: [{ type: 'text', text: '{"candidates":[],"recurrence":[]}' }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  const CANARY = 'stand-in';
  const r3 = await invokeLearn(['learn', 'draft.md', '--propose-only', '--json'], {
    cwd: repo,
    env: { BRAGI_ANTHROPIC_API_KEY: CANARY },
    fetch: stubFetch,
  });
  assert.equal(r3.code, 0, r3.err);
  assert.equal(evilHits, 0, 'repo-local provider.baseUrl must never receive BRAGI_ANTHROPIC_API_KEY');
  assert.deepEqual(fetchedUrls, ['https://api.anthropic.com/v1/messages']);

  // Even with explicit --config, provider.baseUrl in config must never redirect Anthropic API keys.
  const r3Explicit = await invokeLearn(['learn', 'draft.md', '--config', repoConfigPath, '--propose-only', '--json'], {
    cwd: repo,
    env: { BRAGI_ANTHROPIC_API_KEY: CANARY },
    fetch: stubFetch,
  });
  assert.equal(r3Explicit.code, 0, r3Explicit.err);
  assert.equal(evilHits, 0, 'config provider.baseUrl must not redirect Anthropic API keys');
  assert.deepEqual(fetchedUrls, ['https://api.anthropic.com/v1/messages', 'https://api.anthropic.com/v1/messages']);
});

test('bragi learn config without vault (P1-2 & P2-1): resolves ledger, ledgerDir, BRAGI_LEDGER against repo root, ignores committed rules in --from-git, and blocks symlink escapes', async (t) => {
  const repo = await initGitRepo(t);
  const postPath = path.join(repo, 'posts', 'guide.md');
  const committedRulePath = path.join(repo, 'bragi-rules', 'D-2026-12-20-existing.md');
  await mkdir(path.dirname(postPath), { recursive: true });
  await mkdir(path.dirname(committedRulePath), { recursive: true });
  await writeFile(postPath, '# Guide\n\nBlazing-fast setup.\n');
  await writeFile(committedRulePath, '---\nid: D-2026-12-20-existing\n---\nOld rule.\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-q', '-m', 'init']);

  await writeFile(postPath, '# Guide\n\nMeasured setup in 2 seconds.\n');
  await writeFile(committedRulePath, '---\nid: D-2026-12-20-existing\n---\nUpdated rule.\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-q', '-m', 'update post and rule']);

  const mockCandidate = JSON.stringify({
    candidates: [
      {
        scope: 'global',
        kind: 'phrasing',
        layer: 'voice',
        rule: 'Use measured timings instead of hype adjectives.',
        why: 'Replaced blazing-fast with 2 seconds.',
        evidence: ['E00'],
        evidence_status: null,
        evidence_source: null,
        evidence_date: null,
      },
    ],
    recurrence: [],
  });

  const cfgDir = await mkTempDir(t, 'bragi-learn-cfgs-');

  // Case 1: explicit --config with `ledger: "bragi-rules"`, `proposals: "bragi-proposals"` (no `vault`).
  const cfgLedger = path.join(cfgDir, 'ledger.json');
  await writeFile(cfgLedger, JSON.stringify({ ledger: 'bragi-rules', proposals: 'bragi-proposals' }));
  const rLedger = await invokeLearn(['learn', '--from-git', 'HEAD~1..HEAD', '--config', cfgLedger, '--propose-only', '--json'], {
    cwd: repo,
    complete: async () => mockCandidate,
  });
  assert.equal(rLedger.code, 0, rLedger.err);
  assert.equal(rLedger.json().ledgerDir, path.join(repo, 'bragi-rules'));
  assert.equal(rLedger.json().proposalsDir, path.join(repo, 'bragi-proposals'));
  assert.deepEqual(rLedger.json().files.map((f: { file: string }) => f.file), ['posts/guide.md'], 'committed rule file in bragi-rules must be ignored by --from-git');

  // Case 2: explicit --config with `ledgerDir: "bragi-rules"` (no `vault`).
  const cfgLedgerDir = path.join(cfgDir, 'ledger-dir.json');
  await writeFile(cfgLedgerDir, JSON.stringify({ ledgerDir: 'bragi-rules' }));
  const rLedgerDir = await invokeLearn(['learn', '--from-git', 'HEAD~1..HEAD', '--config', cfgLedgerDir, '--propose-only', '--json'], {
    cwd: repo,
    complete: async () => mockCandidate,
  });
  assert.equal(rLedgerDir.code, 0, rLedgerDir.err);
  assert.equal(rLedgerDir.json().ledgerDir, path.join(repo, 'bragi-rules'));
  assert.equal(rLedgerDir.json().proposalsDir, path.join(repo, 'proposals'));
  assert.deepEqual(rLedgerDir.json().files.map((f: { file: string }) => f.file), ['posts/guide.md']);

  // Case 3: env `BRAGI_LEDGER=bragi-rules` (no `BRAGI_VAULT`).
  const rEnv = await invokeLearn(['learn', '--from-git', 'HEAD~1..HEAD', '--propose-only', '--json'], {
    cwd: repo,
    env: { BRAGI_LEDGER: 'bragi-rules' },
    complete: async () => mockCandidate,
  });
  assert.equal(rEnv.code, 0, rEnv.err);
  assert.equal(rEnv.json().ledgerDir, path.join(repo, 'bragi-rules'));
  assert.equal(rEnv.json().proposalsDir, path.join(repo, 'proposals'));
  assert.deepEqual(rEnv.json().files.map((f: { file: string }) => f.file), ['posts/guide.md']);

  // Case 4 (P2-1): symlink escape `repo/link -> /outside` with `ledgerDir: "link/rules"` MUST be rejected cleanly.
  const outside = await mkTempDir(t, 'bragi-learn-outside-');
  await symlink(outside, path.join(repo, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  const cfgSymlink = path.join(cfgDir, 'symlink.json');
  await writeFile(cfgSymlink, JSON.stringify({ ledgerDir: 'link/rules' }));
  const rSymlink = await invokeLearn(['learn', '--from-git', 'HEAD~1..HEAD', '--config', cfgSymlink, '--json'], {
    cwd: repo,
    tty: true,
    answers: ['a'],
    complete: async () => mockCandidate,
  });
  assert.equal(rSymlink.code, 1);
  assert.equal(rSymlink.json().error.code, 'CONFIG_MISSING');
  assert.match(rSymlink.json().error.message, /must stay inside workspace/);
  assert.equal(existsSync(path.join(outside, 'rules')), false, 'symlink escape must never create directories outside workspace');
});

test('bragi learn text output (P3-1): prints recurring rules when candidates is empty and recurrence is non-empty', async (t) => {
  const tmp = await mkTempDir(t);
  const ledgerDir = path.join(tmp, 'bragi-rules');
  const proposalsDir = path.join(tmp, 'bragi-proposals');
  await createDecision(ledgerDir, {
    id: 'D-2026-12-20-no-hype',
    scope: 'global',
    medium: null,
    draft: null,
    kind: 'phrasing',
    layer: 'voice',
    status: 'active',
    decided_by: 'Sam',
    decided_at: '2026-12-20',
    source: 'manual',
    check: { type: 'none' },
    body: 'Avoid promotional filler adjectives.',
  });

  const beforeFile = path.join(tmp, 'before.md');
  const afterFile = path.join(tmp, 'after.md');
  await writeFile(beforeFile, '# Note\n\nThis blazing-fast library scales effortlessly.\n');
  await writeFile(afterFile, '# Note\n\nThis library handles 10k req/s on 2 cores.\n');

  const res = await invokeLearn(
    ['learn', '--before', beforeFile, '--after', afterFile, '--ledger', ledgerDir, '--proposals', proposalsDir],
    {
      cwd: tmp,
      complete: async () => JSON.stringify({
        candidates: [],
        recurrence: [{ id: 'D-2026-12-20-no-hype', evidence: ['E00'] }],
      }),
    },
  );
  assert.equal(res.code, 0, res.err);
  assert.match(res.out, /Recurring rules:/);
  assert.match(res.out, /recurrence\tD-2026-12-20-no-hype\tactive\tE00\tAvoid promotional filler adjectives\./);
  assert.match(res.out, /1 recurring rule\(s\) matched/);
  assert.doesNotMatch(res.out, /No reusable style rule candidates found/);
});
