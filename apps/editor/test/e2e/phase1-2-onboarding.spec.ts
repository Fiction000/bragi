// Phase 1-2 clean 3-minute onboarding E2E (ADR §4.4):
// Isolated mktemp -d HOME + fake codex/agy CLIs + live Editor server ->
// bragi connect --all --dry-run -> bragi connect --all -> re-run noop -> bragi doctor (7/7 PASS) ->
// bragi submit -> registered MCP entry (list_drafts, get_context, submit_draft) ->
// Playwright edit + UNCOMMITTED_EDITS_EXIST guard + finish -> dashboard stage=confirmed.
import { test, expect } from '@playwright/test';
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { createEditorServer } from '../../server.mjs';
// @ts-expect-error plain .mjs test fixture
import { callMcp } from '../fixtures/mcp-call.mjs';

const execFileAsync = promisify(execFile);
const bragiBin = path.resolve('../../packages/core/src/bragi.ts');

async function installFakeCli(binDir: string, name: string, scriptBody: string) {
  await mkdir(binDir, { recursive: true });
  const impl = path.join(binDir, `${name}-impl.mjs`);
  await writeFile(
    impl,
    `import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const argv = process.argv.slice(2);
${scriptBody}
`,
  );
  if (process.platform === 'win32') {
    await writeFile(path.join(binDir, `${name}.cmd`), `@echo off\r\n"${process.execPath}" "${impl}" %*\r\n`);
  } else {
    const sh = path.join(binDir, name);
    await writeFile(sh, `#!/bin/sh\nexec "${process.execPath}" "${impl}" "$@"\n`);
    await chmod(sh, 0o755);
  }
}

test('Phase 1-2 clean mktemp -d 3-minute onboarding loop (connect -> doctor -> submit -> MCP -> edit -> finish)', async ({ page }) => {
  const startedAt = performance.now();
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-onboard-e2e-')));
  const home = path.join(root, 'home');
  const vault = path.join(root, 'vault');
  const draftsRoot = path.join(vault, 'drafts');
  const ledgerDir = path.join(vault, 'ledger');
  const proposalsDir = path.join(vault, 'proposals');
  const binDir = path.join(root, 'fake-bin');

  await mkdir(home, { recursive: true });
  await mkdir(draftsRoot, { recursive: true });
  await mkdir(ledgerDir, { recursive: true });
  await mkdir(proposalsDir, { recursive: true });
  await mkdir(path.join(home, '.orca'), { recursive: true });
  await writeFile(path.join(home, '.claude.json'), '{}');

  await writeFile(
    path.join(ledgerDir, 'D-2026-12-12-onboard-rule.md'),
    [
      '---',
      'id: D-2026-12-12-onboard-rule',
      'scope: global',
      'kind: phrasing',
      'status: active',
      'decided_by: Sam',
      'decided_at: 2026-12-12',
      'source: onboarding',
      '---',
      '',
      'ONBOARD-RULE: write concrete sentences without filler.',
      '',
    ].join('\n'),
  );

  await installFakeCli(
    binDir,
    'codex',
    `
const file = path.join(process.env.HOME || process.env.USERPROFILE, '.codex', 'config.toml');
const q = s => JSON.stringify(s);
if (argv[0] === 'mcp' && argv[1] === 'add') {
  const env = {};
  let i = 3;
  while (i < argv.length && argv[i] !== '--') {
    if (argv[i] === '--env') { const kv = argv[++i]; const eq = kv.indexOf('='); env[kv.slice(0, eq)] = kv.slice(eq + 1); }
    i++;
  }
  const cmd = argv[i + 1], args = argv.slice(i + 2);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, ['[mcp_servers.bragi]', 'command = ' + q(cmd), 'args = [' + args.map(q).join(', ') + ']', '', '[mcp_servers.bragi.env]', ...Object.entries(env).map(([k, v]) => k + ' = ' + q(v))].join('\\n') + '\\n');
  process.exit(0);
}
process.exit(2);
`,
  );

  await installFakeCli(
    binDir,
    'agy',
    `
const file = path.join(process.env.HOME || process.env.USERPROFILE, '.gemini', 'config', 'mcp_config.json');
if (argv[0] === 'mcp' && argv[1] === 'list') { console.log('No MCP servers configured.'); process.exit(0); }
if (argv[0] === 'mcp' && argv[1] === 'add') {
  const env = {};
  let i = 2;
  while (i < argv.length && argv[i].startsWith('-')) {
    if (argv[i] === '--env') { const kv = argv[++i]; const eq = kv.indexOf('='); env[kv.slice(0, eq)] = kv.slice(eq + 1); }
    i++;
  }
  const name = argv[i++], command = argv[i++], args = argv.slice(i);
  const data = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { mcpServers: {} };
  data.mcpServers = { ...(data.mcpServers || {}), [name]: { command, args, env, disabled: false } };
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(data, null, 2) + '\\n');
  process.exit(0);
}
process.exit(2);
`,
  );

  const server = await createEditorServer({
    draftsRoot,
    ledgerDir,
    proposalsDir,
    github: null,
    taskNotesDir: null,
    distill: null,
    desktopToken: null,
    webhookUrl: undefined,
    port: 0,
  });

  try {
    const port = (server.address() as { port: number }).port;
    const origin = `http://127.0.0.1:${port}`;
    const configFile = path.join(root, 'bragi.config.json');
    await writeFile(
      configFile,
      JSON.stringify({ vault, drafts: 'drafts', ledger: 'ledger', proposals: 'proposals', editorUrl: origin }),
    );

    const isolatedEnv: Record<string, string> = {
      PATH: `${binDir}${path.delimiter}${path.dirname(process.execPath)}`,
      HOME: home,
      USERPROFILE: home,
      APPDATA: path.join(home, 'AppData', 'Roaming'),
      XDG_CONFIG_HOME: path.join(home, '.config'),
      TMPDIR: root,
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      ...(process.env.ComSpec ? { ComSpec: process.env.ComSpec } : {}),
    };

    const runBragi = async (args: string[]) => {
      const { stdout } = await execFileAsync(process.execPath, [bragiBin, ...args], { env: isolatedEnv });
      return JSON.parse(stdout);
    };

    // 1. Dry-run connect writes nothing.
    const dry = await runBragi(['connect', '--all', '--dry-run', '--config', configFile, '--editor-url', origin, '--json']);
    expect(dry.ok).toBe(true);
    expect(dry.dry_run).toBe(true);
    expect(await readFile(path.join(home, '.claude.json'), 'utf8')).toBe('{}');

    // 2. Real connect --all registers MCP + skills across all detected/requested clients.
    const connected = await runBragi(['connect', '--all', '--config', configFile, '--editor-url', origin, '--json']);
    expect(connected.ok).toBe(true);
    for (const id of ['claude-code', 'cursor', 'claude-desktop', 'codex', 'antigravity']) {
      expect(connected.clients.find((c: { id: string }) => c.id === id).mcp.state).toBe('current');
    }
    expect(connected.clients.find((c: { id: string }) => c.id === 'orca').skill.state).toBe('current');

    // 3. Re-running connect --all is a complete noop.
    const repeat = await runBragi(['connect', '--all', '--config', configFile, '--editor-url', origin, '--json']);
    expect(repeat.ok).toBe(true);
    for (const c of repeat.clients) {
      if (c.id !== 'orca') expect(c.mcp.action).toBe('noop');
      if (c.skill.action !== 'skipped') expect(c.skill.action).toBe('noop');
    }

    // 4. bragi doctor passes all 7 checks with exit 0.
    const doctor = await runBragi(['doctor', '--config', configFile, '--editor-url', origin, '--json']);
    expect(doctor.ok).toBe(true);
    expect(doctor.exit_code).toBe(0);
    expect(doctor.summary).toEqual({ pass: 7, warn: 0, fail: 0, skip: 0 });

    // 5. Submit initial draft via `bragi submit` CLI with review report.
    const sampleMd = path.join(root, 'sample.md');
    const reviewMd = path.join(root, 'copy-review-report-1.md');
    await writeFile(sampleMd, '# Hello Loop\n\n最初の一文です。\n');
    await writeFile(reviewMd, 'status: ok\n\n初回レビュー通過。\n');

    const submitted = await runBragi([
      'submit', sampleMd,
      '--slug', 'hello-loop',
      '--channel', 'blog',
      '--review-report', reviewMd,
      '--drafts-root', draftsRoot,
      '--editor-url', origin,
      '--json',
    ]);
    expect(submitted.created).toBe(true);
    expect(submitted.editor_url).toBe(`${origin}/r/${submitted.run_key}/`);

    // 6. Start MCP server directly from the written `.claude.json` entry and exercise list_drafts, get_context, submit_draft.
    const claudeEntry = JSON.parse(await readFile(path.join(home, '.claude.json'), 'utf8')).mcpServers.bragi;
    const mcpCalls = await callMcp(
      claudeEntry,
      [
        ['tools/call', { name: 'list_drafts', arguments: {} }],
        ['tools/call', { name: 'get_context', arguments: { slug: 'hello-loop' } }],
        ['tools/call', { name: 'submit_draft', arguments: { slug: 'mcp-loop', content: '# MCP Loop\n\nFrom MCP.\n', channel: 'blog' } }],
      ],
      { baseEnv: isolatedEnv },
    );
    expect(mcpCalls.results[0].content[0].text).toContain('hello-loop');
    expect(mcpCalls.results[1].content[0].text).toContain('ONBOARD-RULE');
    expect(mcpCalls.results[2].isError).not.toBe(true);
    expect(mcpCalls.results[2].structuredContent.slug).toBe('mcp-loop');

    // 7. Open hello-loop in Playwright, edit 1 sentence, verify UNCOMMITTED_EDITS_EXIST guard, then finish -> confirmed.
    await page.goto(submitted.editor_url);
    const editor = page.locator('.ProseMirror');
    await expect(editor).toBeVisible();
    await editor.locator('p').first().click();
    await page.keyboard.press('End');
    await page.keyboard.insertText('（確認編集）');
    await expect(page.locator('.save-state')).toHaveAttribute('data-save-state', 'saved', { timeout: 5000 });

    const refused = await callMcp(
      claudeEntry,
      [['tools/call', { name: 'submit_draft', arguments: { slug: 'hello-loop', content: '# Overwrite attempt\n' } }]],
      { baseEnv: isolatedEnv },
    );
    expect(refused.results[0].isError).toBe(true);
    expect(JSON.parse(refused.results[0].content[0].text).error.code).toBe('UNCOMMITTED_EDITS_EXIST');

    await page.getByRole('button', { name: '編集を完了' }).click();
    await page.locator('dialog[open]').getByRole('button', { name: '編集を完了' }).click();
    await expect(page.locator('.top .finished-mark')).toHaveText('編集完了');

    const dash = await (await page.request.get(`${origin}/api/dashboard`)).json();
    expect(dash.drafts.find((d: { slug: string }) => d.slug === 'hello-loop').stage).toBe('confirmed');
    expect(dash.drafts.find((d: { slug: string }) => d.slug === 'mcp-loop').stage).toBe('awaiting-confirm');

    const elapsedSec = (performance.now() - startedAt) / 1000;
    console.log(`Phase 1-2 clean onboarding E2E completed in ${elapsedSec.toFixed(2)}s`);
    expect(elapsedSec).toBeLessThan(180);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});
