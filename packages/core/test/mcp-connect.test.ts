import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runCli, type CliIo } from '../src/cli-commands.ts';
import {
  cliMcpLaunch,
  codexConfigPath,
  connectClients,
  inspectSkillFile,
  mcpConfigPath,
  renderBragiWorkflowSkill,
  skillPathForClient,
} from '../src/index.ts';

async function withHome(fn: (ctx: { home: string; env: Record<string, string>; configFile: string; vault: string }) => Promise<void>) {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-connect-core-')));
  const vault = path.join(home, 'vault');
  await mkdir(path.join(vault, 'drafts'), { recursive: true });
  await mkdir(path.join(vault, 'ledger'), { recursive: true });
  await mkdir(path.join(vault, 'proposals'), { recursive: true });
  const configFile = path.join(home, 'bragi.config.json');
  await writeFile(configFile, JSON.stringify({ vault, drafts: 'drafts', ledger: 'ledger', proposals: 'proposals' }));
  const env: Record<string, string> = {
    PATH: path.dirname(process.execPath),
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    XDG_CONFIG_HOME: path.join(home, '.config'),
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    ...(process.env.ComSpec ? { ComSpec: process.env.ComSpec } : {}),
  };
  try {
    await fn({ home, env, configFile, vault });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

async function installFakeCli(binDir: string, name: string, body: string) {
  await mkdir(binDir, { recursive: true });
  const impl = path.join(binDir, `${name}-impl.mjs`);
  const log = path.join(binDir, `${name}.calls.jsonl`);
  await writeFile(
    impl,
    `import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const argv = process.argv.slice(2);
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv, env: process.env }) + '\\n');
${body}
`,
  );
  if (process.platform === 'win32') {
    await writeFile(path.join(binDir, `${name}.cmd`), `@echo off\r\n"${process.execPath}" "${impl}" %*\r\n`);
  } else {
    const sh = path.join(binDir, name);
    await writeFile(sh, `#!/bin/sh\nexec "${process.execPath}" "${impl}" "$@"\n`);
    await chmod(sh, 0o755);
  }
  return { log };
}

const FAKE_CODEX = `
const base = process.env.CODEX_HOME || path.join(process.env.HOME || process.env.USERPROFILE, '.codex');
const file = path.join(base, 'config.toml');
const q = s => JSON.stringify(s);
if (argv[0] === 'mcp' && argv[1] === 'add') {
  const name = argv[2];
  const env = {};
  let i = 3;
  while (i < argv.length && argv[i] !== '--') {
    if (argv[i] === '--env') { const kv = argv[++i]; const eq = kv.indexOf('='); env[kv.slice(0, eq)] = kv.slice(eq + 1); }
    i++;
  }
  const cmd = argv[i + 1], args = argv.slice(i + 2);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, ['[mcp_servers.' + name + ']', 'command = ' + q(cmd), 'args = [' + args.map(q).join(', ') + ']', '', '[mcp_servers.' + name + '.env]', ...Object.entries(env).map(([k, v]) => k + ' = ' + q(v))].join('\\n') + '\\n');
  process.exit(0);
}
if (argv[0] === 'mcp' && argv[1] === 'remove') {
  if (existsSync(file)) writeFileSync(file, '');
  process.exit(0);
}
process.exit(2);
`;

const FAKE_AGY = `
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
if (argv[0] === 'mcp' && argv[1] === 'remove') {
  const data = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { mcpServers: {} };
  delete data.mcpServers[argv[2]];
  writeFileSync(file, JSON.stringify(data, null, 2) + '\\n');
  process.exit(0);
}
process.exit(2);
`;

async function runConnectCli(argv: string[], env: Record<string, string>) {
  let out = '';
  let err = '';
  const io: CliIo = {
    stdout: { write: (c: string) => { out += c; } },
    stderr: { write: (c: string) => { err += c; } },
    env,
    isTTY: false,
    readLine: async () => null,
  };
  const code = await runCli(argv, io);
  return { code, out, err, json: () => JSON.parse(out) };
}

test('bragi-workflow skill template contains no paths, usernames, or secrets and keeps BOM escape in mcp-connect.ts', async () => {
  const skill = renderBragiWorkflowSkill();
  assert.match(skill, /bragi_managed_version:\s*2/);
  assert.match(skill, /archived: true/);
  assert.match(skill, /submit_draft/);
  assert.match(skill, /get_context/);
  for (const forbidden of [/\/Users\//i, /\/home\//i, /[A-Z]:\\/, /~\//, /\bsk-[a-z0-9_-]{6,}/i, /ANTHROPIC_API_KEY|BRAGI_DESKTOP_TOKEN/]) {
    assert.doesNotMatch(skill, forbidden, String(forbidden));
  }
  const username = os.userInfo().username;
  if (username && username.length >= 3) assert.equal(skill.includes(username), false);

  const src = await readFile(path.resolve(import.meta.dirname, '../src/mcp-connect.ts'), 'utf8');
  assert.ok(!src.includes(String.fromCharCode(0xfeff)));
  assert.ok(src.includes('replace(/^\\ufeff/'));
});

test('connectClients --dry-run writes nothing and invokes no client CLI, then real connect registers all 6 clients + skills idempotently with zero secret leakage', async () => {
  await withHome(async ({ home, env, configFile }) => {
    const binDir = path.join(home, 'fake-bin');
    const codexLog = (await installFakeCli(binDir, 'codex', FAKE_CODEX)).log;
    await mkdir(path.join(home, '.gemini/config'), { recursive: true }); // legacy agy layout
    const agyLog = (await installFakeCli(binDir, 'agy', FAKE_AGY)).log;
    await mkdir(path.join(home, '.orca'), { recursive: true });
    await writeFile(path.join(home, '.claude.json'), JSON.stringify({ keep: true, mcpServers: { other: { command: 'x' } } }));

    const canary = 'sk-ant-canary-connect-secret-987654321';
    const richEnv = {
      ...env,
      PATH: `${binDir}${path.delimiter}${env.PATH}`,
      BRAGI_ANTHROPIC_API_KEY: canary,
      BRAGI_WEBHOOK_SECRET: canary,
      BRAGI_DESKTOP_TOKEN: canary,
      OPENAI_API_KEY: canary,
    };

    // 1. --dry-run creates no new files and invokes no mutating CLI.
    const dry = await connectClients({
      all: true,
      dryRun: true,
      configPath: configFile,
      editorUrl: 'https://editor.example.com',
      home,
      env: richEnv,
      systemDirs: [],
      checkSystemApps: false,
    });
    assert.equal(dry.ok, true);
    assert.equal(dry.dry_run, true);
    assert.equal(dry.clients.find((c) => c.id === 'claude-code')?.mcp.action, 'create');
    assert.equal(dry.clients.find((c) => c.id === 'claude-code')?.skill.action, 'create');
    assert.equal(dry.clients.find((c) => c.id === 'orca')?.mcp.action, 'delegated');
    assert.ok(!JSON.stringify(dry).includes(canary));
    // Verify no mutating codex add call and no skill file written.
    await assert.rejects(stat(codexLog), { code: 'ENOENT' });
    await assert.rejects(stat(skillPathForClient('claude-code', { home })!), { code: 'ENOENT' });
    // Orca never creates an invented MCP config file inside ~/.orca.
    assert.deepEqual(await readdir(path.join(home, '.orca')), []);

    // 2. Real connect --all registers MCP + installs skills for all 6 clients.
    const applied = await connectClients({
      all: true,
      configPath: configFile,
      editorUrl: 'https://editor.example.com',
      home,
      env: richEnv,
      systemDirs: [],
      checkSystemApps: false,
    });
    assert.equal(applied.ok, true);
    for (const id of ['claude-code', 'claude-desktop', 'cursor', 'codex', 'antigravity'] as const) {
      assert.equal(applied.clients.find((c) => c.id === id)?.mcp.state, 'current', id);
    }
    const orcaRow = applied.clients.find((c) => c.id === 'orca')!;
    assert.equal(orcaRow.mcp.action, 'delegated');
    assert.deepEqual(await readdir(path.join(home, '.orca')), [], 'Orca must not get an invented MCP config file');

    // Verify existing keys preserved and zero canary leakage across every written file and fake CLI log.
    const claudeJson = JSON.parse(await readFile(mcpConfigPath('claude-code', { home, env: richEnv }), 'utf8'));
    assert.equal(claudeJson.keep, true);
    assert.deepEqual(claudeJson.mcpServers.other, { command: 'x' });
    assert.deepEqual(claudeJson.mcpServers.bragi.env, {
      BRAGI_CONFIG: configFile,
      BRAGI_EDITOR_URL: 'https://editor.example.com',
    });

    for (const file of [
      mcpConfigPath('claude-code', { home, env: richEnv }),
      mcpConfigPath('cursor', { home, env: richEnv }),
      codexConfigPath({ home, env: richEnv }),
      path.join(home, '.gemini', 'config', 'mcp_config.json'),
      codexLog,
      agyLog,
      skillPathForClient('claude-code', { home })!,
      skillPathForClient('orca', { home })!,
      skillPathForClient('codex', { home })!,
      skillPathForClient('cursor', { home })!,
    ]) {
      const content = await readFile(file, 'utf8');
      assert.ok(!content.includes(canary), `canary leaked into ${file}`);
    }

    // 3. Re-running connect --all is a complete noop.
    const second = await connectClients({
      all: true,
      configPath: configFile,
      editorUrl: 'https://editor.example.com',
      home,
      env: richEnv,
      systemDirs: [],
      checkSystemApps: false,
    });
    assert.equal(second.ok, true);
    for (const row of second.clients) {
      if (row.id !== 'orca') assert.equal(row.mcp.action, 'noop', row.id);
      if (row.skill.action !== 'skipped') assert.equal(row.skill.action, 'noop', row.id);
    }
  });
});

test('skill customized protection, --force-skills override, broken JSON refusal, and --unregister', async () => {
  await withHome(async ({ home, env, configFile }) => {
    const skillPath = skillPathForClient('claude-code', { home })!;
    await mkdir(path.dirname(skillPath), { recursive: true });
    await writeFile(skillPath, '# My custom bragi skill\nDo my own thing.\n');
    assert.equal((await inspectSkillFile(skillPath)).state, 'customized');

    // Default connect protects customized skill.
    const protectedRun = await connectClients({
      clients: ['claude-code'],
      configPath: configFile,
      home,
      env,
      systemDirs: [],
      checkSystemApps: false,
    });
    assert.equal(protectedRun.ok, true);
    assert.equal(protectedRun.clients[0].skill.action, 'skip_customized');
    assert.equal(await readFile(skillPath, 'utf8'), '# My custom bragi skill\nDo my own thing.\n');

    // --force-skills overwrites customized skill.
    const forcedRun = await connectClients({
      clients: ['claude-code'],
      forceSkills: true,
      configPath: configFile,
      home,
      env,
      systemDirs: [],
      checkSystemApps: false,
    });
    assert.equal(forcedRun.clients[0].skill.action, 'updated');
    assert.equal((await inspectSkillFile(skillPath)).state, 'current');

    // Unregister removes bragi MCP entry and managed skill while keeping other entries.
    const unreg = await connectClients({
      clients: ['claude-code'],
      unregister: true,
      configPath: configFile,
      home,
      env,
      systemDirs: [],
      checkSystemApps: false,
    });
    assert.equal(unreg.ok, true);
    assert.equal(unreg.clients[0].mcp.action, 'removed');
    assert.equal(unreg.clients[0].skill.action, 'removed');

    // Broken JSON file is never overwritten and returns ok: false.
    const cursorFile = mcpConfigPath('cursor', { home, env });
    await mkdir(path.dirname(cursorFile), { recursive: true });
    await writeFile(cursorFile, '{ broken json');
    const broken = await connectClients({
      clients: ['cursor'],
      configPath: configFile,
      home,
      env,
      systemDirs: [],
      checkSystemApps: false,
    });
    assert.equal(broken.ok, false);
    assert.equal(broken.clients[0].mcp.action, 'error');
    assert.equal(broken.clients[0].mcp.code, 'parse');
    assert.equal(await readFile(cursorFile, 'utf8'), '{ broken json');
  });
});

test('bragi connect CLI validation and JSON output', async () => {
  await withHome(async ({ home, env, configFile }) => {
    const conflict = await runConnectCli(['connect', '--skip-skills', '--skills-only', '--json'], env);
    assert.deepEqual([conflict.code, conflict.json().error.code], [2, 'USAGE']);

    const badClient = await runConnectCli(['connect', '--client', 'unknown-ide', '--json'], env);
    assert.deepEqual([badClient.code, badClient.json().error.code], [2, 'USAGE']);

    const ok = await runConnectCli(['connect', '--client', 'claude-code', '--config', configFile, '--json'], env);
    assert.equal(ok.code, 0, ok.err);
    assert.equal(ok.json().ok, true);
    assert.equal(ok.json().clients[0].mcp.state, 'current');
    assert.equal(ok.json().clients[0].skill.state, 'current');

    // cliMcpLaunch supports env-only setup without BRAGI_CONFIG and excludes secrets.
    const envOnly = cliMcpLaunch({ env: { BRAGI_VAULT: home, BRAGI_ANTHROPIC_API_KEY: 'sk-secret' } });
    assert.deepEqual(envOnly.env, { BRAGI_VAULT: home });
  });
});

test('bragi connect refuses empty workspace env (exit 1, writes nothing) unless --unregister or --skills-only', async () => {
  await withHome(async ({ home, env }) => {
    const claudeFile = mcpConfigPath('claude-code', { home, env });

    // No BRAGI_CONFIG, BRAGI_VAULT, or BRAGI_DRAFTS+BRAGI_LEDGER -> fails with exit 1 and writes no config file.
    const empty = await runConnectCli(['connect', '--client', 'claude-code', '--json'], env);
    assert.equal(empty.code, 1, empty.out);
    assert.equal(empty.json().error.code, 'CONFIG_MISSING');
    assert.match(empty.err, /BRAGI_VAULT|BRAGI_CONFIG/);
    await assert.rejects(stat(claudeFile), { code: 'ENOENT' });

    // Partial env (BRAGI_DRAFTS without BRAGI_LEDGER) -> also fails with exit 1 and writes nothing.
    const partial = await runConnectCli(['connect', '--client', 'claude-code', '--json'], { ...env, BRAGI_DRAFTS: path.join(home, 'd') });
    assert.equal(partial.code, 1, partial.out);
    assert.equal(partial.json().error.code, 'CONFIG_MISSING');
    await assert.rejects(stat(claudeFile), { code: 'ENOENT' });

    // --skills-only works without workspace env.
    const skillsOnly = await runConnectCli(['connect', '--client', 'claude-code', '--skills-only', '--json'], env);
    assert.equal(skillsOnly.code, 0, skillsOnly.err);
    assert.equal(skillsOnly.json().ok, true);
    await assert.rejects(stat(claudeFile), { code: 'ENOENT' });

    // --unregister works without workspace env.
    const unreg = await runConnectCli(['connect', '--client', 'claude-code', '--unregister', '--json'], env);
    assert.equal(unreg.code, 0, unreg.err);
    assert.equal(unreg.json().ok, true);
  });
});

test('cliMcpLaunch normalizes Homebrew Cellar node execPath to stable symlink only when realpath matches', () => {
  const armCellar = '/opt/homebrew/Cellar/node/25.8.0/bin/node';
  const intelCellar = '/usr/local/Cellar/node/22.18.0/bin/node';

  // Matching Apple Silicon Homebrew symlink -> normalized to /opt/homebrew/bin/node
  const armMatch = cliMcpLaunch({
    env: { BRAGI_VAULT: '/tmp/v' },
    platform: 'darwin',
    execPath: armCellar,
    realpath: (p) => (p === '/opt/homebrew/bin/node' || p === armCellar ? armCellar : p),
  });
  assert.equal(armMatch.command, '/opt/homebrew/bin/node');

  // Matching Intel Homebrew symlink -> normalized to /usr/local/bin/node
  const intelMatch = cliMcpLaunch({
    env: { BRAGI_VAULT: '/tmp/v' },
    platform: 'darwin',
    execPath: intelCellar,
    realpath: (p) => (p === '/usr/local/bin/node' || p === intelCellar ? intelCellar : p),
  });
  assert.equal(intelMatch.command, '/usr/local/bin/node');

  // Mismatched symlink target (e.g. symlink points to different version) -> keep original execPath
  const mismatch = cliMcpLaunch({
    env: { BRAGI_VAULT: '/tmp/v' },
    platform: 'darwin',
    execPath: armCellar,
    realpath: (p) => (p === '/opt/homebrew/bin/node' ? '/opt/homebrew/Cellar/node/24.0.0/bin/node' : p),
  });
  assert.equal(mismatch.command, armCellar);

  // Missing symlink (ENOENT) -> keep original execPath
  const missing = cliMcpLaunch({
    env: { BRAGI_VAULT: '/tmp/v' },
    platform: 'darwin',
    execPath: armCellar,
    realpath: (p) => {
      if (p === '/opt/homebrew/bin/node') throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return p;
    },
  });
  assert.equal(missing.command, armCellar);

  // Non-Cellar node path -> untouched
  const nonCellar = cliMcpLaunch({
    env: { BRAGI_VAULT: '/tmp/v' },
    platform: 'darwin',
    execPath: '/custom/nvm/versions/node/v22.18.0/bin/node',
    realpath: (p) => p,
  });
  assert.equal(nonCellar.command, '/custom/nvm/versions/node/v22.18.0/bin/node');

  // Keg-only Homebrew formula (e.g. node@22): when /opt/homebrew/bin/node points elsewhere, normalize to /opt/homebrew/opt/node@22/bin/node if realpath matches
  const kegCellar = '/opt/homebrew/Cellar/node@22/22.18.0/bin/node';
  const kegMatch = cliMcpLaunch({
    env: { BRAGI_VAULT: '/tmp/v' },
    platform: 'darwin',
    execPath: kegCellar,
    realpath: (p) => {
      if (p === '/opt/homebrew/bin/node') return '/opt/homebrew/Cellar/node/25.8.0/bin/node';
      if (p === '/opt/homebrew/opt/node@22/bin/node' || p === kegCellar) return kegCellar;
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
  });
  assert.equal(kegMatch.command, '/opt/homebrew/opt/node@22/bin/node');

  // Keg-only mismatch -> keep original Cellar path
  const kegMismatch = cliMcpLaunch({
    env: { BRAGI_VAULT: '/tmp/v' },
    platform: 'darwin',
    execPath: kegCellar,
    realpath: (p) => (p === kegCellar ? kegCellar : '/opt/homebrew/Cellar/node@22/22.17.0/bin/node'),
  });
  assert.equal(kegMismatch.command, kegCellar);
});
