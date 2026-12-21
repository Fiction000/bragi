import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runCli, type CliIo } from '../src/cli-commands.ts';
import { connectClients, createDecision, renderDoctorReport, runDoctor } from '../src/index.ts';

async function withWorkspace(fn: (ctx: { home: string; vault: string; configFile: string; env: Record<string, string> }) => Promise<void>) {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-doctor-')));
  const vault = path.join(home, 'vault');
  await mkdir(path.join(vault, 'drafts'), { recursive: true });
  await mkdir(path.join(vault, 'ledger'), { recursive: true });
  await mkdir(path.join(vault, 'proposals'), { recursive: true });
  await createDecision(path.join(vault, 'ledger'), {
    id: 'D-2026-12-12-doctor-sample',
    scope: 'global',
    medium: null,
    draft: null,
    kind: 'phrasing',
    status: 'active',
    decided_by: '著者',
    decided_at: '2026-12-12',
    source: 'synthetic',
    check: { type: 'none' },
    body: 'テスト用の有効な判断。',
  });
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
    await fn({ home, vault, configFile, env });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

async function startMockEditor(status = 200) {
  const server = http.createServer((req, res) => {
    if (status === 403) {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Access required' }));
      return;
    }
    if (req.url === '/api/mode') {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ dashboard: true, ledger: true }));
      return;
    }
    if (req.url === '/api/dashboard') {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ drafts: [] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function runDoctorCli(argv: string[], env: Record<string, string>) {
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

test('bragi doctor: all 7 checks PASS after bragi connect with live editor HTTP and real stdio MCP ping', async () => {
  await withWorkspace(async ({ home, configFile, env }) => {
    const editor = await startMockEditor(200);
    try {
      const canary = 'sk-ant-canary-doctor-secret-111222';
      const richEnv = { ...env, BRAGI_ANTHROPIC_API_KEY: canary, BRAGI_WEBHOOK_SECRET: canary };

      await connectClients({
        clients: ['claude-code'],
        configPath: configFile,
        editorUrl: editor.url,
        home,
        env: richEnv,
        systemDirs: [],
        checkSystemApps: false,
      });

      const report = await runDoctor({
        configPath: configFile,
        editorUrl: editor.url,
        clients: ['claude-code'],
        home,
        env: richEnv,
        systemDirs: [],
        checkSystemApps: false,
      });
      assert.equal(report.ok, true, JSON.stringify(report, null, 2));
      assert.equal(report.exit_code, 0);
      assert.deepEqual(report.summary, { pass: 7, warn: 0, fail: 0, skip: 0 });
      assert.deepEqual(
        report.checks.map((c) => [c.id, c.status]),
        [
          ['config', 'pass'],
          ['folders', 'pass'],
          ['ledger', 'pass'],
          ['mcp_server', 'pass'],
          ['clients', 'pass'],
          ['skills', 'pass'],
          ['editor_http', 'pass'],
        ],
      );
      const rendered = renderDoctorReport(report);
      assert.match(rendered, /\[PASS\] mcp_server/);
      assert.match(rendered, /Summary: 7 passed, 0 warnings, 0 failed/);
      assert.ok(!rendered.includes(canary));
      assert.ok(!JSON.stringify(report).includes(canary));
    } finally {
      await editor.close();
    }
  });
});

test('bragi doctor: WARN / FAIL / SKIP states, --strict exit code, HTTP 403 warn, and MCP timeout handling', async () => {
  await withWorkspace(async ({ home, vault, configFile, env }) => {
    // 1. Offline flags (--no-mcp-ping --no-http) + unconnected client + unreadable ledger file -> WARN (exit 0 normally, exit 1 with --strict).
    await writeFile(path.join(vault, 'ledger', 'D-2026-12-12-broken.md'), 'not frontmatter');
    await writeFile(path.join(home, '.claude.json'), '{}');

    const warnReport = await runDoctor({
      configPath: configFile,
      noMcpPing: true,
      noHttp: true,
      clients: ['claude-code'],
      home,
      env,
      systemDirs: [],
      checkSystemApps: false,
    });
    assert.equal(warnReport.ok, true);
    assert.equal(warnReport.exit_code, 0);
    assert.equal(warnReport.checks.find((c) => c.id === 'ledger')?.status, 'warn');
    assert.equal(warnReport.checks.find((c) => c.id === 'clients')?.status, 'warn');
    assert.equal(warnReport.checks.find((c) => c.id === 'skills')?.status, 'warn');
    assert.equal(warnReport.checks.find((c) => c.id === 'mcp_server')?.status, 'skip');
    assert.equal(warnReport.checks.find((c) => c.id === 'editor_http')?.status, 'skip');

    const strictReport = await runDoctor({
      configPath: configFile,
      noMcpPing: true,
      noHttp: true,
      strict: true,
      clients: ['claude-code'],
      home,
      env,
      systemDirs: [],
      checkSystemApps: false,
    });
    assert.equal(strictReport.ok, false);
    assert.equal(strictReport.exit_code, 1);

    // 2. HTTP 403 (auth gate) is reported as WARN rather than FAIL.
    const gated = await startMockEditor(403);
    try {
      const gatedReport = await runDoctor({
        configPath: configFile,
        editorUrl: gated.url,
        noMcpPing: true,
        clients: ['claude-code'],
        home,
        env,
        systemDirs: [],
        checkSystemApps: false,
      });
      assert.equal(gatedReport.checks.find((c) => c.id === 'editor_http')?.status, 'warn');
    } finally {
      await gated.close();
    }

    // 3. Hanging MCP server times out promptly and fails cleanly.
    const hangScript = path.join(home, 'hang-mcp.mjs');
    await writeFile(hangScript, 'setInterval(() => {}, 10000);\n');
    const timedOut = await runDoctor({
      configPath: configFile,
      noHttp: true,
      timeoutMs: 250,
      clients: ['claude-code'],
      launch: { command: process.execPath, args: [hangScript], env: {}, blocked: null },
      home,
      env,
      systemDirs: [],
      checkSystemApps: false,
    });
    const mcpCheck = timedOut.checks.find((c) => c.id === 'mcp_server')!;
    assert.equal(mcpCheck.status, 'fail');
    assert.match(mcpCheck.summary, /250ms/);
    assert.equal(timedOut.exit_code, 1);

    // 4. Broken client JSON triggers clients FAIL with fix guide.
    await writeFile(path.join(home, '.claude.json'), '{ broken');
    const brokenClient = await runDoctor({
      configPath: configFile,
      noMcpPing: true,
      noHttp: true,
      clients: ['claude-code'],
      home,
      env,
      systemDirs: [],
      checkSystemApps: false,
    });
    assert.equal(brokenClient.checks.find((c) => c.id === 'clients')?.status, 'fail');
    assert.ok(brokenClient.checks.find((c) => c.id === 'clients')?.fix);
    assert.equal(brokenClient.exit_code, 1);
  });
});

test('bragi doctor CLI: --json, exit codes 0/1/2, and missing config failure', async () => {
  await withWorkspace(async ({ home, configFile, env }) => {
    const badTimeout = await runDoctorCli(['doctor', '--timeout-ms', '10', '--json'], env);
    assert.deepEqual([badTimeout.code, badTimeout.json().error.code], [2, 'USAGE']);

    const missingCfg = await runDoctorCli(['doctor', '--no-mcp-ping', '--no-http', '--json'], env);
    assert.equal(missingCfg.code, 1);
    assert.equal(missingCfg.json().checks.find((c: { id: string }) => c.id === 'config').status, 'fail');

    const editor = await startMockEditor(200);
    try {
      await connectClients({
        clients: ['claude-code'],
        configPath: configFile,
        editorUrl: editor.url,
        home,
        env,
        systemDirs: [],
        checkSystemApps: false,
      });
      const ok = await runDoctorCli(['doctor', '--config', configFile, '--editor-url', editor.url, '--client', 'claude-code', '--json'], env);
      assert.equal(ok.code, 0, ok.out);
      assert.equal(ok.json().ok, true);
      assert.equal(ok.json().summary.pass, 7);
    } finally {
      await editor.close();
    }
  });
});

test('bragi doctor regression: invalid editorUrl returns structured fail report (never crashes), even with --json --no-mcp-ping --no-http', async () => {
  await withWorkspace(async ({ home, configFile, env }) => {
    for (const [label, opts, cliArgs, cliEnv] of [
      [
        'flag http://example.com',
        { configPath: configFile, editorUrl: 'http://example.com', noMcpPing: true, noHttp: true, home, env, systemDirs: [], checkSystemApps: false },
        ['doctor', '--config', configFile, '--editor-url', 'http://example.com', '--no-mcp-ping', '--no-http', '--json'],
        env,
      ],
      [
        'env BRAGI_EDITOR_URL=ftp://bad',
        { configPath: configFile, noMcpPing: true, noHttp: true, home, env: { ...env, BRAGI_EDITOR_URL: 'ftp://bad' }, systemDirs: [], checkSystemApps: false },
        ['doctor', '--config', configFile, '--no-mcp-ping', '--no-http', '--json'],
        { ...env, BRAGI_EDITOR_URL: 'ftp://bad' },
      ],
    ] as const) {
      const report = await runDoctor({ ...opts, systemDirs: [...opts.systemDirs] });
      assert.equal(report.ok, false, label);
      assert.equal(report.exit_code, 1, label);
      assert.equal(report.editor_url, null, label);
      const httpCheck = report.checks.find((c) => c.id === 'editor_http');
      assert.equal(httpCheck?.status, 'fail', `${label}: ${JSON.stringify(report.checks)}`);
      assert.ok(httpCheck?.fix, label);

      const cli = await runDoctorCli([...cliArgs], cliEnv);
      assert.equal(cli.code, 1, `${label}: ${cli.out} ${cli.err}`);
      const parsed = cli.json();
      assert.equal(parsed.ok, false, label);
      assert.equal(parsed.exit_code, 1, label);
      assert.equal(parsed.checks.find((c: { id: string }) => c.id === 'editor_http')?.status, 'fail', label);
    }
  });
});

test('bragi doctor: HTTP 200 non-JSON response reports invalid JSON rather than unreachable', async () => {
  await withWorkspace(async ({ home, configFile, env }) => {
    const htmlServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html>login page</html>');
    });
    await new Promise<void>((resolve) => htmlServer.listen(0, '127.0.0.1', resolve));
    const port = (htmlServer.address() as { port: number }).port;
    try {
      const report = await runDoctor({
        configPath: configFile,
        editorUrl: `http://127.0.0.1:${port}`,
        noMcpPing: true,
        home,
        env,
        systemDirs: [],
        checkSystemApps: false,
      });
      const httpCheck = report.checks.find((c) => c.id === 'editor_http');
      assert.equal(httpCheck?.status, 'fail');
      assert.match(httpCheck?.summary ?? '', /invalid JSON/i);
      assert.doesNotMatch(httpCheck?.summary ?? '', /unreachable/i);
    } finally {
      await new Promise<void>((resolve) => htmlServer.close(() => resolve()));
    }
  });
});

test('bragi doctor: MCP server ignoring SIGTERM is force-killed cleanly without hanging', { skip: process.platform === 'win32' }, async () => {
  await withWorkspace(async ({ home, configFile, env }) => {
    const stubbornScript = path.join(home, 'stubborn-mcp.mjs');
    await writeFile(stubbornScript, 'process.on("SIGTERM", () => {}); setInterval(() => {}, 10000);\n');
    const started = Date.now();
    const report = await runDoctor({
      configPath: configFile,
      noHttp: true,
      timeoutMs: 200,
      clients: ['claude-code'],
      launch: { command: process.execPath, args: [stubbornScript], env: {}, blocked: null },
      home,
      env,
      systemDirs: [],
      checkSystemApps: false,
    });
    const elapsed = Date.now() - started;
    assert.equal(report.checks.find((c) => c.id === 'mcp_server')?.status, 'fail');
    assert.ok(elapsed < 5_000, `expected SIGKILL fallback to finish quickly, took ${elapsed}ms`);
  });
});

test('bragi doctor recommends `bragi-editor` (not `npm start`) when editor HTTP is unreachable', async () => {
  await withWorkspace(async ({ home, configFile, env }) => {
    const report = await runDoctor({
      configPath: configFile,
      editorUrl: 'http://127.0.0.1:1',
      noMcpPing: true,
      home,
      env,
      systemDirs: [],
      checkSystemApps: false,
      fetchImpl: async () => {
        throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
      },
    });
    const httpCheck = report.checks.find((c) => c.id === 'editor_http');
    assert.equal(httpCheck?.status, 'fail');
    assert.match(httpCheck?.fix ?? '', /bragi-editor/);
    assert.doesNotMatch(httpCheck?.fix ?? '', /npm start/);
  });
});

test('bragi doctor checks configured CLI agent binary (BRAGI_AGENT=claude / codex) and fails cleanly when missing', async () => {
  await withWorkspace(async ({ home, configFile, env }) => {
    const emptyBinDir = path.join(home, 'empty-bin');
    await mkdir(emptyBinDir, { recursive: true });

    // 1. BRAGI_AGENT=claude with missing `claude` binary -> agent check FAILS with actionable fix
    const missingClaude = await runDoctor({
      configPath: configFile,
      noMcpPing: true,
      noHttp: true,
      home,
      env: { ...env, PATH: emptyBinDir, BRAGI_AGENT: 'claude' },
      systemDirs: [],
      checkSystemApps: false,
    });
    const claudeFail = missingClaude.checks.find((c) => c.id === 'agent');
    assert.ok(claudeFail, `expected agent check in ${JSON.stringify(missingClaude.checks)}`);
    assert.equal(claudeFail.status, 'fail');
    assert.equal(missingClaude.exit_code, 1);
    assert.match(claudeFail.fix ?? '', /BRAGI_CLAUDE_BIN|claude/);

    // 2. BRAGI_AGENT=codex with missing `codex` binary -> agent check FAILS cleanly
    const missingCodex = await runDoctor({
      configPath: configFile,
      noMcpPing: true,
      noHttp: true,
      home,
      env: { ...env, PATH: emptyBinDir, BRAGI_AGENT: 'codex' },
      systemDirs: [],
      checkSystemApps: false,
    });
    const codexFail = missingCodex.checks.find((c) => c.id === 'agent');
    assert.ok(codexFail);
    assert.equal(codexFail.status, 'fail');
    assert.match(codexFail.fix ?? '', /codex/);

    // 3. BRAGI_AGENT=claude with explicit BRAGI_CLAUDE_BIN pointing to a real executable -> agent check PASSES
    const fakeClaude = path.join(home, 'fake-claude');
    await writeFile(fakeClaude, '#!/bin/sh\nexit 0\n');
    const { chmod } = await import('node:fs/promises');
    if (process.platform !== 'win32') await chmod(fakeClaude, 0o755);
    const presentClaude = await runDoctor({
      configPath: configFile,
      noMcpPing: true,
      noHttp: true,
      home,
      env: { ...env, PATH: emptyBinDir, BRAGI_AGENT: 'claude', BRAGI_CLAUDE_BIN: fakeClaude },
      systemDirs: [],
      checkSystemApps: false,
    });
    const claudePass = presentClaude.checks.find((c) => c.id === 'agent');
    assert.ok(claudePass);
    assert.equal(claudePass.status, 'pass');
  });
});

test('doctor trims whitespace around BRAGI_CODEX_BIN', async () => {
  await withWorkspace(async ({ home, configFile, env }) => {
    const report = await runDoctor({
      configPath: configFile, home, noMcpPing: true, noHttp: true, systemDirs: [], checkSystemApps: false,
      env: { ...env, PATH: '', BRAGI_AGENT: 'codex', BRAGI_CODEX_BIN: '  ' + process.execPath + '  ' },
    });
    assert.equal(report.checks.find(c => c.id === 'agent')?.status, 'pass');
  });
});

test('bragi doctor sends package.json version as MCP initialize clientInfo.version', async () => {
  const corePkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
  await withWorkspace(async ({ home, configFile, env }) => {
    const capturePath = path.join(home, 'init-client-info.json');
    const mockMcp = path.join(home, 'mock-mcp.mjs');
    await writeFile(
      mockMcp,
      [
        "import { writeFileSync } from 'node:fs';",
        "import { createInterface } from 'node:readline';",
        'const rl = createInterface({ input: process.stdin });',
        'rl.on("line", (line) => {',
        '  if (!line.trim()) return;',
        '  const msg = JSON.parse(line);',
        '  if (msg.method === "initialize") {',
        '    writeFileSync(process.env.CAPTURE_PATH, JSON.stringify(msg.params?.clientInfo ?? null));',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "mock", version: "0" } } }) + "\\n");',
        '  } else if (msg.method === "tools/list") {',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "submit_draft" }, { name: "get_context" }, { name: "list_drafts" }] } }) + "\\n");',
        '  } else if (msg.method === "tools/call") {',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify({ drafts: [], warnings: [] }) }] } }) + "\\n");',
        '  }',
        '});',
      ].join('\n'),
    );

    const report = await runDoctor({
      configPath: configFile,
      noHttp: true,
      clients: ['claude-code'],
      launch: { command: process.execPath, args: [mockMcp], env: { CAPTURE_PATH: capturePath }, blocked: null },
      home,
      env,
      systemDirs: [],
      checkSystemApps: false,
    });
    assert.equal(report.checks.find((c) => c.id === 'mcp_server')?.status, 'pass');
    const clientInfo = JSON.parse(await readFile(capturePath, 'utf8'));
    assert.deepEqual(clientInfo, { name: 'bragi-doctor', version: corePkg.version });
  });
});
