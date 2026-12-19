// `bragi doctor`: 7-category end-to-end readiness diagnostics (config, folders, ledger, mcp_server, clients, skills, editor_http).
// Strictly read-only (never writes files or alters client configs), never leaks secrets, and returns structured JSON or human-readable output.
import { spawn } from 'node:child_process';
import { constants, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ConfigError, loadSettings, resolveEditorBaseUrl, type Settings } from './config.ts';
import { loadLedger } from './ledger.ts';
import {
  cliEnv,
  cliMcpLaunch,
  CONNECT_CLIENT_IDS,
  findCli,
  inspectConnectClients,
  type ConnectClientId,
  type LaunchSpec,
} from './mcp-connect.ts';
import { loadProposals, proposalsDirFor } from './proposals.ts';
import { inspectSkillFile, skillPathForClient, type SkillInspection } from './skill-template.ts';

export type DoctorStatus = 'pass' | 'warn' | 'fail' | 'skip';
export type DoctorCheckId = 'config' | 'folders' | 'ledger' | 'mcp_server' | 'clients' | 'skills' | 'editor_http' | 'agent';

export interface DoctorCheck {
  id: DoctorCheckId;
  status: DoctorStatus;
  summary: string;
  detail?: Record<string, unknown>;
  fix: string | null;
}

export interface DoctorReport {
  ok: boolean;
  exit_code: number;
  checked_at: string;
  editor_url: string | null;
  summary: { pass: number; warn: number; fail: number; skip: number };
  checks: DoctorCheck[];
}

export interface DoctorOptions {
  configPath?: string;
  editorUrl?: string;
  clients?: ConnectClientId[];
  timeoutMs?: number;
  noMcpPing?: boolean;
  noHttp?: boolean;
  strict?: boolean;
  home?: string;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  systemDirs?: string[];
  checkSystemApps?: boolean;
  launch?: LaunchSpec;
  fetchImpl?: typeof fetch;
}

const DEFAULT_TIMEOUT_MS = 5_000;

const CLI_AGENT_BINARIES: Readonly<Record<string, string>> = {
  claude: 'claude',
  'claude-cli': 'claude',
  codex: 'codex',
  'codex-cli': 'codex',
  agy: 'agy',
  'agy-cli': 'agy',
  'hermes-cli': 'hermes',
};

async function resolveExecutableCandidate(
  candidate: string,
  opts: { home: string; env: Record<string, string | undefined>; platform: NodeJS.Platform; systemDirs?: string[] },
): Promise<string | null> {
  const trimmed = candidate.trim();
  if (!trimmed) return null;
  if (trimmed.includes('/') || trimmed.includes('\\')) {
    try {
      await fs.access(trimmed, opts.platform === 'win32' ? constants.F_OK : constants.X_OK);
      if ((await fs.stat(trimmed)).isFile()) return trimmed;
    } catch {
      return null;
    }
    return null;
  }
  return findCli(trimmed, opts);
}

async function checkConfiguredAgentBinary(
  settings: Settings | null,
  env: Record<string, string | undefined>,
  opts: { home: string; platform: NodeJS.Platform; systemDirs?: string[] },
): Promise<DoctorCheck | null> {
  const rawEnv = String(env.BRAGI_AGENT ?? '').trim().toLowerCase();
  const rawConfig = String(settings?.provider?.id ?? settings?.agent ?? '').trim().toLowerCase();
  const chosen = rawEnv || rawConfig;
  if (!chosen || !Object.hasOwn(CLI_AGENT_BINARIES, chosen)) return null;

  const defaultBin = CLI_AGENT_BINARIES[chosen];
  const customBin =
    chosen === 'claude' || chosen === 'claude-cli'
      ? (env.BRAGI_CLAUDE_BIN?.trim() || (settings?.provider?.id === 'claude-cli' ? settings.provider.bin : null) || settings?.claudeBin || null)
      : (settings?.provider?.id === chosen ? (settings.provider.bin ?? null) : null);

  const targetBin = customBin || defaultBin;
  const resolved = await resolveExecutableCandidate(targetBin, { ...opts, env });
  if (resolved) {
    return {
      id: 'agent',
      status: 'pass',
      summary: `Agent "${chosen}" CLI binary resolved (${path.basename(resolved)})`,
      detail: { agent: chosen, binary: path.basename(resolved), resolved: true },
      fix: null,
    };
  }
  const isClaude = chosen === 'claude' || chosen === 'claude-cli';
  return {
    id: 'agent',
    status: 'fail',
    summary: `Configured agent "${chosen}" binary "${path.basename(targetBin)}" is not executable or not found on PATH`,
    detail: { agent: chosen, binary: path.basename(targetBin), resolved: false },
    fix: isClaude
      ? 'Install Claude Code CLI (`claude`), set `BRAGI_CLAUDE_BIN=/path/to/claude`, or unset `BRAGI_AGENT`'
      : `Install the \`${defaultBin}\` CLI on PATH, configure its executable path, or unset \`BRAGI_AGENT\``,
  };
}

async function pingMcpServer(
  launch: LaunchSpec,
  { home, env, platform, timeoutMs }: { home: string; env: Record<string, string | undefined>; platform: NodeJS.Platform; timeoutMs: number },
): Promise<{ toolCount: number; hasSubmitDraft: boolean; hasGetContext: boolean; listDraftsWarnings: number; listDraftsError: string | null }> {
  const safeBase = cliEnv({ env, home, platform });
  const child = spawn(launch.command, launch.args, {
    env: { ...safeBase, ...launch.env },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  let buffer = '';
  let nextId = 0;
  const waiting = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  const failAll = (error: Error) => {
    for (const { reject } of waiting.values()) reject(error);
    waiting.clear();
  };

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    buffer += chunk;
    for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
      const line = buffer.slice(0, end).trim();
      buffer = buffer.slice(end + 1);
      if (!line) continue;
      let msg: { id?: number; error?: { message?: string }; result?: unknown };
      try {
        msg = JSON.parse(line);
      } catch {
        failAll(new Error('MCP server emitted non-JSON output on stdout'));
        continue;
      }
      if (typeof msg.id === 'number' && waiting.has(msg.id)) {
        const waiter = waiting.get(msg.id)!;
        waiting.delete(msg.id);
        if (msg.error) waiter.reject(new Error(msg.error.message ?? 'MCP JSON-RPC error'));
        else waiter.resolve(msg.result);
      }
    }
  });
  child.stderr.on('data', () => {
    // Discard stderr to prevent secret leakage and pipe backpressure.
  });
  child.stdin.on('error', () => {});
  child.on('error', (err) => failAll(new Error(`Failed to spawn MCP server (${(err as NodeJS.ErrnoException).code ?? 'error'})`)));
  const exited = new Promise<void>((resolve) => child.on('close', () => resolve()));
  child.on('close', (code) => failAll(new Error(`MCP server exited unexpectedly (code ${code ?? 'null'})`)));

  const timer = setTimeout(() => {
    failAll(new Error(`MCP server did not respond within ${timeoutMs}ms`));
    try {
      child.kill();
    } catch {
      // ignore
    }
  }, timeoutMs);
  timer.unref?.();

  const send = (payload: Record<string, unknown>) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...payload })}\n`);
  const request = (method: string, params: Record<string, unknown>) =>
    new Promise<unknown>((resolve, reject) => {
      const id = ++nextId;
      waiting.set(id, { resolve, reject });
      send({ id, method, params });
    });

  try {
    await request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'bragi-doctor', version: '0.1.0' },
    });
    send({ method: 'notifications/initialized' });

    const listed = (await request('tools/list', {})) as { tools?: Array<{ name: string }> };
    const names = (listed.tools ?? []).map((t) => t.name);
    const hasSubmitDraft = names.includes('submit_draft');
    const hasGetContext = names.includes('get_context');

    const callRes = (await request('tools/call', { name: 'list_drafts', arguments: {} })) as {
      isError?: boolean;
      content?: Array<{ text?: string }>;
    };
    let listDraftsWarnings = 0;
    let listDraftsError: string | null = null;
    if (callRes.isError) {
      listDraftsError = 'list_drafts returned isError: true';
    } else {
      try {
        const parsed = JSON.parse(callRes.content?.[0]?.text ?? '{}') as { warnings?: unknown[] };
        listDraftsWarnings = Array.isArray(parsed.warnings) ? parsed.warnings.length : 0;
      } catch {
        listDraftsError = 'list_drafts did not return JSON';
      }
    }

    return {
      toolCount: names.length,
      hasSubmitDraft,
      hasGetContext,
      listDraftsWarnings,
      listDraftsError,
    };
  } finally {
    clearTimeout(timer);
    try {
      child.stdin.end();
    } catch {
      // ignore
    }
    try {
      child.kill();
    } catch {
      // ignore
    }
    let settled = false;
    void exited.then(() => {
      settled = true;
    });
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      exited,
      new Promise<void>((resolve) => {
        killTimer = setTimeout(resolve, 1_500);
        killTimer.unref?.();
      }),
    ]);
    if (killTimer) clearTimeout(killTimer);
    if (!settled) {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      let hardTimer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        exited,
        new Promise<void>((resolve) => {
          hardTimer = setTimeout(resolve, 500);
          hardTimer.unref?.();
        }),
      ]);
      if (hardTimer) clearTimeout(hardTimer);
    }
  }
}

async function checkDirAccess(
  label: string,
  dirPath: string | null,
  { requireExists, requireWrite }: { requireExists: boolean; requireWrite: boolean },
): Promise<{ status: 'ok' | 'missing_optional' | 'fail'; message: string }> {
  if (!dirPath) return { status: 'fail', message: `${label} is not configured` };
  let lst;
  try {
    lst = await fs.lstat(dirPath);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
      return requireExists
        ? { status: 'fail', message: `${label} does not exist` }
        : { status: 'missing_optional', message: `${label} does not exist yet (will be created on first use)` };
    }
    return { status: 'fail', message: `${label} cannot be inspected` };
  }
  if (lst.isSymbolicLink()) {
    try {
      const real = await fs.stat(dirPath);
      if (!real.isDirectory()) return { status: 'fail', message: `${label} symlink target is not a directory` };
    } catch {
      return { status: 'fail', message: `${label} is a broken symlink` };
    }
  } else if (!lst.isDirectory()) {
    return { status: 'fail', message: `${label} is not a directory` };
  }
  try {
    await fs.access(dirPath, requireWrite ? constants.R_OK | constants.W_OK : constants.R_OK);
  } catch {
    return { status: 'fail', message: `${label} is not ${requireWrite ? 'readable/writable' : 'readable'}` };
  }
  return { status: 'ok', message: `${label} ready` };
}

export async function runDoctor(opts: DoctorOptions = {}): Promise<DoctorReport> {
  const home = opts.home ?? os.homedir();
  const baseEnv = opts.env ?? process.env;
  const effectiveEnv = opts.configPath ? { ...baseEnv, BRAGI_CONFIG: path.resolve(opts.configPath) } : baseEnv;
  const platform = opts.platform ?? process.platform;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchImpl = opts.fetchImpl ?? fetch;

  const checks: DoctorCheck[] = [];

  // 1. config
  let settings: Settings | null = null;
  try {
    settings = loadSettings(effectiveEnv);
    if (!settings.draftsRoot || !settings.ledgerDir) {
      checks.push({
        id: 'config',
        status: 'fail',
        summary: 'Drafts or ledger folder is not configured',
        detail: { hasVault: Boolean(settings.vault), hasDrafts: Boolean(settings.draftsRoot), hasLedger: Boolean(settings.ledgerDir) },
        fix: 'Set BRAGI_CONFIG=/path/to/bragi.config.json or BRAGI_VAULT=/path/to/vault',
      });
    } else if (settings.warnings.length > 0) {
      checks.push({
        id: 'config',
        status: 'warn',
        summary: `Configuration loaded with ${settings.warnings.length} warning(s)`,
        detail: { warnings: settings.warnings },
        fix: 'Remove unknown keys from bragi.config.json or upgrade Bragi',
      });
    } else {
      checks.push({
        id: 'config',
        status: 'pass',
        summary: effectiveEnv.BRAGI_CONFIG ? `Loaded config (${path.basename(effectiveEnv.BRAGI_CONFIG)})` : 'Loaded settings from environment',
        detail: { layout: settings.layout ?? 'cms', hasConfigFile: Boolean(effectiveEnv.BRAGI_CONFIG) },
        fix: null,
      });
    }
  } catch (e) {
    const msg = e instanceof ConfigError ? e.message : (e as Error).message;
    checks.push({
      id: 'config',
      status: 'fail',
      summary: msg,
      fix: 'Fix BRAGI_CONFIG JSON or set BRAGI_VAULT=/path/to/vault',
    });
  }

  // Resolve editorUrl safely (independent of whether folders exist).
  let editorUrl: string | null = null;
  let editorUrlError: string | null = null;
  try {
    editorUrl = resolveEditorBaseUrl(opts.editorUrl, effectiveEnv, settings);
  } catch (e) {
    editorUrlError = (e as Error).message;
  }

  // 2. folders
  if (!settings || !settings.draftsRoot || !settings.ledgerDir) {
    checks.push({
      id: 'folders',
      status: 'fail',
      summary: 'Cannot verify folders without valid configuration',
      fix: 'Configure BRAGI_CONFIG or BRAGI_VAULT first',
    });
  } else {
    const proposalsDir = settings.proposalsDir ?? proposalsDirFor(settings.ledgerDir, settings.proposalsName);
    const results = [
      ...(settings.layout === 'plain' ? [await checkDirAccess('vault', settings.vault, { requireExists: true, requireWrite: true })] : []),
      await checkDirAccess('drafts', settings.draftsRoot, { requireExists: true, requireWrite: true }),
      await checkDirAccess('ledger', settings.ledgerDir, { requireExists: true, requireWrite: false }),
      await checkDirAccess('proposals', proposalsDir, { requireExists: false, requireWrite: true }),
    ];
    const fails = results.filter((r) => r.status === 'fail');
    const warns = results.filter((r) => r.status === 'missing_optional');
    if (fails.length > 0) {
      checks.push({
        id: 'folders',
        status: 'fail',
        summary: fails.map((f) => f.message).join('; '),
        fix: 'Create the missing drafts/ledger folders and ensure write permissions on drafts',
      });
    } else if (warns.length > 0) {
      checks.push({
        id: 'folders',
        status: 'warn',
        summary: warns.map((w) => w.message).join('; '),
        fix: `mkdir -p "${proposalsDir}"`,
      });
    } else {
      checks.push({
        id: 'folders',
        status: 'pass',
        summary: 'drafts, ledger, and proposals folders are ready',
        fix: null,
      });
    }
  }

  // 3. ledger
  if (!settings || !settings.ledgerDir) {
    checks.push({
      id: 'ledger',
      status: 'fail',
      summary: 'Cannot verify ledger without valid configuration',
      fix: 'Configure BRAGI_LEDGER or BRAGI_VAULT first',
    });
  } else {
    try {
      const proposalsDir = settings.proposalsDir ?? proposalsDirFor(settings.ledgerDir, settings.proposalsName);
      const [ledger, proposals] = await Promise.all([loadLedger(settings.ledgerDir), loadProposals(proposalsDir)]);
      const activeDecisions = ledger.decisions.filter((d) => d.meta.status === 'active').length;
      const pendingProposals = proposals.proposals.filter((p) => p.meta.status === 'pending').length;
      const problemFiles = [...ledger.problems, ...proposals.problems].map((p) => path.basename(p.file));
      if (problemFiles.length > 0) {
        checks.push({
          id: 'ledger',
          status: 'warn',
          summary: `${activeDecisions} active decisions, ${problemFiles.length} unreadable file(s): ${problemFiles.slice(0, 5).join(', ')}`,
          detail: { activeDecisions, totalDecisions: ledger.decisions.length, pendingProposals, problemFiles },
          fix: 'Inspect and fix YAML frontmatter in the listed ledger/proposal files',
        });
      } else {
        checks.push({
          id: 'ledger',
          status: 'pass',
          summary: `${activeDecisions} active decisions, ${pendingProposals} pending proposals, 0 problems`,
          detail: { activeDecisions, totalDecisions: ledger.decisions.length, pendingProposals, problemFiles: [] },
          fix: null,
        });
      }
    } catch (e) {
      checks.push({
        id: 'ledger',
        status: 'fail',
        summary: `Failed to read ledger/proposals: ${(e as Error).message}`,
        fix: 'Verify ledger and proposals directories are readable',
      });
    }
  }

  // 4. mcp_server
  const safeLaunchEnv = editorUrlError ? { ...effectiveEnv, BRAGI_EDITOR_URL: undefined } : effectiveEnv;
  const safeEditorUrlArg = editorUrlError ? undefined : opts.editorUrl;
  let launch: LaunchSpec;
  let launchError: string | null = null;
  if (opts.launch) {
    launch = opts.launch;
  } else {
    try {
      launch = cliMcpLaunch({ configPath: opts.configPath, editorUrl: safeEditorUrlArg, env: safeLaunchEnv, platform });
    } catch (e) {
      launchError = (e as Error).message;
      launch = { command: process.execPath, args: [], env: {}, blocked: 'noServer' };
    }
  }
  if (opts.noMcpPing) {
    checks.push({
      id: 'mcp_server',
      status: 'skip',
      summary: 'Skipped (--no-mcp-ping)',
      fix: null,
    });
  } else if (launchError) {
    checks.push({
      id: 'mcp_server',
      status: 'fail',
      summary: `MCP server launch failed: ${launchError}`,
      fix: 'Verify Bragi configuration and --editor-url / BRAGI_EDITOR_URL',
    });
  } else if (launch.blocked) {
    checks.push({
      id: 'mcp_server',
      status: 'fail',
      summary: `MCP server launch is blocked (${launch.blocked})`,
      detail: { blocked: launch.blocked },
      fix: launch.blocked === 'noServer' ? 'Verify apps/mcp/src/server.ts exists or rebuild bundle' : 'Move Bragi.app to /Applications',
    });
  } else {
    try {
      const ping = await pingMcpServer(launch, { home, env: effectiveEnv, platform, timeoutMs });
      if (!ping.hasSubmitDraft || !ping.hasGetContext) {
        checks.push({
          id: 'mcp_server',
          status: 'fail',
          summary: `MCP server missing required tools (submit_draft=${ping.hasSubmitDraft}, get_context=${ping.hasGetContext})`,
          detail: ping,
          fix: 'Update Bragi checkout and verify apps/mcp/src/server.ts registers submit_draft and get_context',
        });
      } else if (ping.listDraftsError) {
        checks.push({
          id: 'mcp_server',
          status: 'fail',
          summary: `MCP server started (${ping.toolCount} tools) but ${ping.listDraftsError}`,
          detail: ping,
          fix: 'Check BRAGI_CONFIG / BRAGI_VAULT / drafts folder settings',
        });
      } else if (ping.listDraftsWarnings > 0) {
        checks.push({
          id: 'mcp_server',
          status: 'warn',
          summary: `${ping.toolCount} tools ready (submit_draft, get_context verified; list_drafts reported ${ping.listDraftsWarnings} warning(s))`,
          detail: ping,
          fix: 'Run `bragi list` to inspect draft scan warnings',
        });
      } else {
        checks.push({
          id: 'mcp_server',
          status: 'pass',
          summary: `${ping.toolCount} tools ready (submit_draft, get_context verified)`,
          detail: ping,
          fix: null,
        });
      }
    } catch (e) {
      checks.push({
        id: 'mcp_server',
        status: 'fail',
        summary: (e as Error).message,
        fix: 'Ensure Node >= 22.18 is installed and `bragi.config.json` / `BRAGI_VAULT` is valid',
      });
    }
  }

  // 5 & 6. clients & skills (strictly read-only)
  const inspected = await inspectConnectClients({
    clients: opts.clients,
    configPath: opts.configPath,
    editorUrl: safeEditorUrlArg,
    home,
    env: safeLaunchEnv,
    platform,
    systemDirs: opts.systemDirs,
    checkSystemApps: opts.checkSystemApps,
    launch,
    cliTimeoutMs: timeoutMs,
  });

  const requestedClients = opts.clients && opts.clients.length > 0 ? opts.clients : null;
  const concreteIds: Array<Exclude<ConnectClientId, 'orca'>> = (
    requestedClients
      ? requestedClients.flatMap((id) => (id === 'orca' ? (['claude-code', 'codex', 'antigravity'] as const).filter((d) => inspected.detected[d]) : [id]))
      : CONNECT_CLIENT_IDS.filter((id): id is Exclude<ConnectClientId, 'orca'> => id !== 'orca' && inspected.detected[id])
  ).filter((v, i, arr) => arr.indexOf(v) === i) as Array<Exclude<ConnectClientId, 'orca'>>;

  const clientStates = concreteIds.map((id) => {
    const row = inspected.mcpByClient.get(id);
    return { id, state: row?.state ?? 'unavailable', code: row?.code };
  });

  const erroredClients = clientStates.filter((c) => c.state === 'error');
  const needsConnect = clientStates.filter((c) => c.state === 'absent' || c.state === 'outdated');
  const unavailableRequested = requestedClients ? clientStates.filter((c) => c.state === 'unavailable') : [];
  const currentClients = clientStates.filter((c) => c.state === 'current');

  if (erroredClients.length > 0) {
    checks.push({
      id: 'clients',
      status: 'fail',
      summary: `Broken settings in: ${erroredClients.map((c) => `${c.id} (${c.code ?? 'error'})`).join(', ')}`,
      detail: { clients: clientStates },
      fix: 'Repair invalid JSON/TOML in the affected client settings file, then run `bragi connect`',
    });
  } else if (clientStates.length === 0) {
    checks.push({
      id: 'clients',
      status: 'warn',
      summary: 'No MCP clients detected',
      detail: { clients: [] },
      fix: 'Run `bragi connect --all` or `bragi connect --client claude-code`',
    });
  } else if (needsConnect.length > 0 || unavailableRequested.length > 0) {
    const parts = [
      ...currentClients.map((c) => `${c.id} (current)`),
      ...needsConnect.map((c) => `${c.id} (${c.state})`),
      ...unavailableRequested.map((c) => `${c.id} (unavailable)`),
    ];
    checks.push({
      id: 'clients',
      status: 'warn',
      summary: parts.join(', '),
      detail: { clients: clientStates },
      fix: 'Run `bragi connect` to register or update Bragi MCP entries',
    });
  } else {
    checks.push({
      id: 'clients',
      status: 'pass',
      summary: currentClients.map((c) => `${c.id} (current)`).join(', '),
      detail: { clients: clientStates },
      fix: null,
    });
  }

  // 6. skills
  const skillTargetClients: ConnectClientId[] = requestedClients
    ? requestedClients
    : CONNECT_CLIENT_IDS.filter((id) => inspected.detected[id]);
  const skillPaths = new Set<string>();
  for (const id of skillTargetClients) {
    const sp = skillPathForClient(id, { home, platform });
    if (sp) skillPaths.add(sp);
  }
  if (skillPaths.size === 0) {
    const fallback = skillPathForClient('orca', { home, platform });
    if (fallback) skillPaths.add(fallback);
  }

  const skillResults: SkillInspection[] = await Promise.all([...skillPaths].map((p) => inspectSkillFile(p)));
  const skillErrors = skillResults.filter((s) => s.state === 'error');
  const skillMissingOrOutdated = skillResults.filter((s) => s.state === 'absent' || s.state === 'outdated');
  if (skillErrors.length > 0) {
    checks.push({
      id: 'skills',
      status: 'fail',
      summary: `Cannot read skill file(s): ${skillErrors.map((s) => s.error ?? 'error').join('; ')}`,
      detail: { count: skillResults.length, states: skillResults.map((s) => s.state) },
      fix: 'Fix permissions or remove conflicting directory at skill path, then run `bragi connect`',
    });
  } else if (skillMissingOrOutdated.length > 0) {
    checks.push({
      id: 'skills',
      status: 'warn',
      summary: `bragi-workflow skill missing or outdated in ${skillMissingOrOutdated.length} of ${skillResults.length} location(s)`,
      detail: { count: skillResults.length, states: skillResults.map((s) => s.state) },
      fix: 'Run `bragi connect` to install or update bragi-workflow SKILL.md',
    });
  } else {
    const customizedCount = skillResults.filter((s) => s.state === 'customized').length;
    checks.push({
      id: 'skills',
      status: 'pass',
      summary: `bragi-workflow installed (${skillResults.length} location(s)${customizedCount ? `, ${customizedCount} customized` : ''})`,
      detail: { count: skillResults.length, states: skillResults.map((s) => s.state) },
      fix: null,
    });
  }

  // 7. editor_http
  const cancelBody = async (res: Response) => {
    try {
      await res.body?.cancel();
    } catch {
      // ignore
    }
  };
  if (editorUrlError || !editorUrl) {
    checks.push({
      id: 'editor_http',
      status: 'fail',
      summary: editorUrlError ?? 'Invalid editor URL',
      fix: 'Pass a valid --editor-url (https://... or http://127.0.0.1:<port>) or fix BRAGI_EDITOR_URL',
    });
  } else if (opts.noHttp) {
    checks.push({
      id: 'editor_http',
      status: 'skip',
      summary: 'Skipped (--no-http)',
      fix: null,
    });
  } else {
    const httpTimeout = Math.min(timeoutMs, 2_000);
    try {
      const modeRes = await fetchImpl(`${editorUrl}/api/mode`, { signal: AbortSignal.timeout(httpTimeout) });
      const dashRes = await fetchImpl(`${editorUrl}/api/dashboard`, { signal: AbortSignal.timeout(httpTimeout) });
      if (modeRes.status === 403 || dashRes.status === 403) {
        await Promise.all([cancelBody(modeRes), cancelBody(dashRes)]);
        checks.push({
          id: 'editor_http',
          status: 'warn',
          summary: `${editorUrl} is reachable (HTTP 403 auth gate active)`,
          detail: { modeStatus: modeRes.status, dashboardStatus: dashRes.status },
          fix: 'Desktop cookie or Cloudflare Access auth is active; open in the browser/app to verify',
        });
      } else if (modeRes.status === 200 && dashRes.status === 200) {
        let jsonOk = true;
        try {
          await modeRes.json();
          await dashRes.json();
        } catch {
          jsonOk = false;
          await Promise.all([cancelBody(modeRes), cancelBody(dashRes)]);
        }
        if (!jsonOk) {
          checks.push({
            id: 'editor_http',
            status: 'fail',
            summary: `${editorUrl} returned invalid JSON response`,
            detail: { modeStatus: modeRes.status, dashboardStatus: dashRes.status, reason: 'invalid_json' },
            fix: 'Verify the URL points to a running Bragi editor server (not an HTML proxy or login page)',
          });
        } else {
          checks.push({
            id: 'editor_http',
            status: 'pass',
            summary: `${editorUrl}/api/dashboard -> 200`,
            detail: { modeStatus: modeRes.status, dashboardStatus: dashRes.status },
            fix: null,
          });
        }
      } else {
        await Promise.all([cancelBody(modeRes), cancelBody(dashRes)]);
        checks.push({
          id: 'editor_http',
          status: 'fail',
          summary: `${editorUrl} returned unexpected HTTP status (mode=${modeRes.status}, dashboard=${dashRes.status})`,
          detail: { modeStatus: modeRes.status, dashboardStatus: dashRes.status },
          fix: 'Verify Bragi editor server is configured with a drafts folder and running cleanly',
        });
      }
    } catch (e) {
      const err = e as Error & { cause?: { code?: string }; code?: string };
      const reason = err.name === 'TimeoutError' ? 'timeout' : (err.cause?.code ?? err.code ?? 'unreachable');
      checks.push({
        id: 'editor_http',
        status: 'fail',
        summary: `${editorUrl} is unreachable (${reason})`,
        detail: { reason },
        fix: 'Start Bragi editor (`bragi-editor` or Bragi.app) or pass `--editor-url <url>` (or `--no-http` for offline checks)',
      });
    }
  }

  // 8. agent (only when BRAGI_AGENT or config agent/provider explicitly names a CLI agent)
  const agentCheck = await checkConfiguredAgentBinary(settings, effectiveEnv, {
    home,
    platform,
    systemDirs: opts.systemDirs,
  });
  if (agentCheck) checks.push(agentCheck);

  const summary = {
    pass: checks.filter((c) => c.status === 'pass').length,
    warn: checks.filter((c) => c.status === 'warn').length,
    fail: checks.filter((c) => c.status === 'fail').length,
    skip: checks.filter((c) => c.status === 'skip').length,
  };
  const failed = summary.fail > 0 || (Boolean(opts.strict) && summary.warn > 0);
  return {
    ok: !failed,
    exit_code: failed ? 1 : 0,
    checked_at: new Date().toISOString(),
    editor_url: editorUrl,
    summary,
    checks,
  };
}

export function renderDoctorReport(report: DoctorReport): string {
  const badge: Record<DoctorStatus, string> = { pass: '[PASS]', warn: '[WARN]', fail: '[FAIL]', skip: '[SKIP]' };
  const lines: string[] = [];
  for (const c of report.checks) {
    lines.push(`${badge[c.status]} ${c.id.padEnd(12)} ${c.summary}`);
    if ((c.status === 'warn' || c.status === 'fail') && c.fix) {
      lines.push(`  Fix: ${c.fix}`);
    }
  }
  lines.push('');
  lines.push(`Summary: ${report.summary.pass} passed, ${report.summary.warn} warnings, ${report.summary.fail} failed${report.summary.skip ? `, ${report.summary.skip} skipped` : ''}`);
  return `${lines.join('\n')}\n`;
}
