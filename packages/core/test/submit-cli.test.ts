import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { runCli, type CliIo } from '../src/cli-commands.ts';

const execFileAsync = promisify(execFile);

async function withTmp(fn: (dir: string) => Promise<void>) {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-submit-cli-')));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function runInProcess(argv: string[], opts: { env?: Record<string, string>; stdin?: string } = {}) {
  let out = '';
  let err = '';
  const io: CliIo = {
    stdout: { write: (c: string) => { out += c; } },
    stderr: { write: (c: string) => { err += c; } },
    env: opts.env ?? {},
    isTTY: false,
    readLine: async () => null,
    readStdin: async () => Buffer.from(opts.stdin ?? '', 'utf8'),
  };
  const code = await runCli(argv, io);
  return { code, out, err, json: () => JSON.parse(out) };
}

test('bragi submit: file input, --channel/--medium, --review-report, --json, and exit codes', async () => {
  await withTmp(async (dir) => {
    const drafts = path.join(dir, 'drafts');
    const postFile = path.join(dir, 'My Draft.md');
    const reviewFile = path.join(dir, 'copy-review-report-1.md');
    await writeFile(postFile, '# タイトル\n\n本文です。\n');
    await writeFile(reviewFile, 'status: ok\n\n指摘なし。\n');

    const ok = await runInProcess([
      'submit', postFile,
      '--channel', 'newsletter',
      '--review-report', reviewFile,
      '--repo', 'example-org/example-repo',
      '--branch', 'feat/my-draft',
      '--pr', '101',
      '--editor-url', 'https://editor.example.com',
      '--drafts-root', drafts,
      '--json',
    ]);
    assert.equal(ok.code, 0, ok.err);
    const data = ok.json();
    assert.equal(data.created, true);
    assert.equal(data.slug, 'my-draft');
    assert.equal(data.medium, 'newsletter');
    assert.equal(data.title, 'タイトル');
    assert.equal(data.review_report_file, 'copy-review-report-1.md');
    assert.equal(data.editor_url, `https://editor.example.com/r/${data.run_key}/`);

    // Conflicting --channel and --medium -> exit 2 (USAGE).
    const badChannel = await runInProcess(['submit', postFile, '--channel', 'a', '--medium', 'b', '--drafts-root', drafts, '--json']);
    assert.deepEqual([badChannel.code, badChannel.json().error.code], [2, 'USAGE']);

    // Uncommitted nat-final.md -> exit 4 (UNCOMMITTED_EDITS_EXIST); --new-version succeeds.
    const edDir = path.join(drafts, 'my-draft', 'editor-run-v1', '05_final', 'editor', 'main');
    await mkdir(edDir, { recursive: true });
    await writeFile(path.join(edDir, 'nat-final.md'), '# 著者の編集\n');

    await writeFile(postFile, '# タイトル v2\n\n更新。\n');
    const blocked = await runInProcess(['submit', postFile, '--drafts-root', drafts, '--json']);
    assert.deepEqual([blocked.code, blocked.json().error.code], [4, 'UNCOMMITTED_EDITS_EXIST']);

    const forced = await runInProcess(['submit', postFile, '--new-version', '--drafts-root', drafts, '--json']);
    assert.equal(forced.code, 0, forced.err);
    assert.equal(forced.json().run_name, 'editor-run-v2');
    assert.match(forced.err, /Preserved uncommitted edits/);
    assert.equal(await readFile(path.join(edDir, 'nat-final.md'), 'utf8'), '# 著者の編集\n');
  });
});

test('bragi submit -: reads from stdin, requires --slug, and prints clickable URL in text mode', async () => {
  await withTmp(async (dir) => {
    const drafts = path.join(dir, 'drafts');
    const missingSlug = await runInProcess(['submit', '-', '--drafts-root', drafts, '--json'], { stdin: '# Hi\n' });
    assert.deepEqual([missingSlug.code, missingSlug.json().error.code], [2, 'USAGE']);

    const ok = await runInProcess(
      ['submit', '-', '--slug', 'from-stdin', '--medium', 'zenn', '--editor-url', 'http://127.0.0.1:4327', '--drafts-root', drafts],
      { stdin: '# Stdin Post\n\nBody.\n' },
    );
    assert.equal(ok.code, 0, ok.err);
    const lines = ok.out.trim().split('\n');
    assert.match(lines[0], /^http:\/\/127\.0\.0\.1:4327\/r\/[A-Za-z0-9_-]+\/$/);
    assert.match(lines[1], /^from-stdin\teditor-run-v1\tzenn$/);

    // Invalid slug -> exit 5 (SCHEMA_INVALID).
    const badSlug = await runInProcess(['submit', '-', '--slug', '../bad', '--drafts-root', drafts, '--json'], { stdin: '# Hi\n' });
    assert.deepEqual([badSlug.code, badSlug.json().error.code], [5, 'SCHEMA_INVALID']);
  });
});

test('bragi submit via real node src/bragi.ts subprocess', async () => {
  await withTmp(async (dir) => {
    const drafts = path.join(dir, 'drafts');
    const file = path.join(dir, 'post.md');
    await writeFile(file, '# Real CLI\n\nHello.\n');
    const env = { PATH: process.env.PATH ?? '', HOME: dir, BRAGI_EDITOR_URL: 'http://127.0.0.1:4327' };
    const bragiBin = path.resolve(import.meta.dirname, '../src/bragi.ts');
    const { stdout } = await execFileAsync(process.execPath, [bragiBin, 'submit', file, '--slug', 'real-cli', '--drafts-root', drafts, '--json'], { env });
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.created, true);
    assert.equal(parsed.slug, 'real-cli');
    assert.match(parsed.editor_url, /^http:\/\/127\.0\.0\.1:4327\/r\//);
  });
});
