#!/usr/bin/env node
// Verifies a packed npm tarball in a completely cold, clean environment outside the repo:
// 1. Inspects tarball manifest for required runtime assets and zero forbidden/private files.
// 2. Installs the .tgz into an empty temp directory with an empty npm cache.
// 3. Runs `npx bragi-cms --version`, `bragi --help`, `bragi doctor --no-http --json` (including real MCP stdio ping),
//    and `bragi-editor` (verifying Web UI index.html and /api/dashboard over loopback HTTP).
// 4. Cleans up the temporary directory unconditionally.
//
// Usage:
//   node scripts/smoke-pack.mjs <path-to-tarball.tgz>
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const REQUIRED_PATHS = [
  'package/package.json',
  'package/LICENSE',
  'package/README.md',
  'package/bragi.config.example.json',
  'package/dist/bragi.mjs',
  'package/dist/mcp.mjs',
  'package/dist/server.mjs',
  'package/dist/index.mjs',
  'package/dist/dist/index.html',
  'package/dist/contracts/review.schema.json',
  'package/dist/contracts/ask.schema.json',
  'package/dist/contracts/distill.schema.json',
  'package/dist/contracts/edit-single.schema.json',
  'package/dist/contracts/edit-multi.schema.json',
  'package/dist/contracts/edit-image.schema.json',
];

const FORBIDDEN_PATTERNS = [
  /(^|\/)\.env($|\.)/i,
  /(^|\/)\.DS_Store$/,
  /(^|\/)bragi\.config\.json$/,
  /(^|\/)node_modules\//,
  /(^|\/)\.git\//,
  /\.test\.[cm]?[jt]sx?$/,
  /\.spec\.[cm]?[jt]sx?$/,
  /(^|\/)test\//,
  /(^|\/)eval\//,
  /(^|\/)apps\/desktop\//,
  /\.p12$|\.p8$|\.pem$|\.key$/i,
  /\.woff$/i,
];

export const MAX_TARBALL_BYTES = 28 * 1024 * 1024;
export const MAX_TARBALL_FILES = 900;

export function auditTarballLimits({
  compressedBytes,
  fileCount,
  maxBytes = MAX_TARBALL_BYTES,
  maxFiles = MAX_TARBALL_FILES,
}) {
  const errors = [];
  if (compressedBytes > maxBytes) {
    errors.push(
      `Compressed tarball size ${(compressedBytes / (1024 * 1024)).toFixed(2)} MB exceeds ceiling ${(maxBytes / (1024 * 1024)).toFixed(2)} MB`,
    );
  }
  if (fileCount > maxFiles) {
    errors.push(`Tarball file count ${fileCount} exceeds ceiling ${maxFiles}`);
  }
  return { ok: errors.length === 0, compressedBytes, fileCount, maxBytes, maxFiles, errors };
}

export function auditTarballManifest(entries) {
  const normalized = entries.map((e) => e.trim().replace(/^\.\//, '')).filter(Boolean);
  const entrySet = new Set(normalized);
  const missing = REQUIRED_PATHS.filter((req) => !entrySet.has(req));
  const forbidden = normalized.filter((entry) => FORBIDDEN_PATTERNS.some((re) => re.test(entry)));
  const hasWebAsset = normalized.some((e) => /^package\/dist\/dist\/assets\/index-[^/]+\.js$/.test(e));
  if (!hasWebAsset) missing.push('package/dist/dist/assets/index-*.js');
  return { count: normalized.length, missing, forbidden, entries: normalized };
}

function cleanEnv(extra = {}) {
  const base = Object.fromEntries(
    Object.entries(process.env).filter(
      ([k]) =>
        !k.startsWith('BRAGI_') &&
        k !== 'CLAUDE_CONFIG_DIR' &&
        k !== 'CODEX_HOME' &&
        k !== 'ELECTRON_RUN_AS_NODE' &&
        k !== 'npm_config_cache',
    ),
  );
  return { ...base, ...extra };
}

function binName(base) {
  return process.platform === 'win32' ? `${base}.cmd` : base;
}

async function waitForEditor(child, timeoutMs = 15_000) {
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`bragi-editor did not start within ${timeoutMs}ms\nstdout: ${stdout}\nstderr: ${stderr}`));
    }, timeoutMs);
    timer.unref?.();
    const finish = (fn, val) => {
      clearTimeout(timer);
      fn(val);
    };
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      const m = /listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(stdout);
      if (m) finish(resolve, m[1]);
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.once('error', (err) => finish(reject, err));
    child.once('exit', (code) => finish(reject, new Error(`bragi-editor exited early (${code}): ${stderr}`)));
  });
}

async function stopChild(child) {
  if (!child || child.exitCode !== null) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGTERM');
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 3_000))]);
  if (child.exitCode === null) {
    child.kill('SIGKILL');
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 1_000))]);
  }
}

export async function runSmokePack(tarballPath) {
  const absTarball = path.resolve(tarballPath);
  const { stdout: tarList } = await execFileAsync('tar', ['-tzf', absTarball]);
  const manifest = auditTarballManifest(tarList.split(/\r?\n/));
  assert.deepEqual(manifest.missing, [], `Missing required files in tarball: ${manifest.missing.join(', ')}`);
  assert.deepEqual(manifest.forbidden, [], `Forbidden files found in tarball: ${manifest.forbidden.join(', ')}`);
  const tarballStat = await stat(absTarball);
  const limits = auditTarballLimits({ compressedBytes: tarballStat.size, fileCount: manifest.count });
  assert.equal(limits.ok, true, `Tarball exceeded package size/file ceiling: ${limits.errors.join('; ')}`);

  const tmpRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-pack-smoke-')));
  const cacheDir = path.join(tmpRoot, 'npm-cache');
  const installDir = path.join(tmpRoot, 'install');
  const homeDir = path.join(tmpRoot, 'home');
  const vaultDir = path.join(tmpRoot, 'vault');
  const draftsDir = path.join(vaultDir, 'drafts');
  const ledgerDir = path.join(vaultDir, 'ledger');
  const proposalsDir = path.join(vaultDir, 'proposals');

  try {
    await Promise.all([
      mkdir(cacheDir, { recursive: true }),
      mkdir(installDir, { recursive: true }),
      mkdir(homeDir, { recursive: true }),
      mkdir(draftsDir, { recursive: true }),
      mkdir(ledgerDir, { recursive: true }),
      mkdir(proposalsDir, { recursive: true }),
    ]);

    const pkgRaw = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
    const expectedVersion = pkgRaw.version;
    const pkgName = pkgRaw.name;

    await writeFile(path.join(installDir, 'package.json'), JSON.stringify({ name: 'bragi-smoke-consumer', private: true }, null, 2));
    await writeFile(
      path.join(ledgerDir, 'D-2026-12-13-smoke.md'),
      [
        '---',
        'id: D-2026-12-13-smoke',
        'scope: global',
        'kind: fact',
        'status: active',
        'decided_by: Smoke',
        'decided_at: 2026-12-13',
        'source: smoke-pack',
        '---',
        '',
        'Keep sentences concise and grounded in observed evidence.',
        '',
      ].join('\n'),
    );

    const env = cleanEnv({
      HOME: homeDir,
      USERPROFILE: homeDir,
      XDG_CONFIG_HOME: path.join(homeDir, '.config'),
      XDG_STATE_HOME: path.join(homeDir, '.local', 'state'),
      npm_config_cache: cacheDir,
      npm_config_update_notifier: 'false',
      npm_config_audit: 'false',
      npm_config_fund: 'false',
    });

    const npmBin = binName('npm');
    const npxBin = binName('npx');

    // 1. Cold `npx --yes --package <tarball>` from an empty directory with an empty npm cache (no prior install)
    const coldDir = path.join(tmpRoot, 'cold-npx');
    await mkdir(coldDir, { recursive: true });
    const coldVersion = await execFileAsync(npxBin, ['--yes', '--package', absTarball, '--', 'bragi', '--version'], {
      cwd: coldDir,
      env,
      shell: process.platform === 'win32',
    });
    assert.equal(coldVersion.stdout.trim(), `bragi ${expectedVersion}`);

    // 2. Clean `npm install <tarball>` + `npx --no -- <pkgName> --version`
    await execFileAsync(npmBin, ['install', '--no-audit', '--no-fund', '--prefer-offline', absTarball], {
      cwd: installDir,
      env,
      shell: process.platform === 'win32',
    });

    const bragiBin = path.join(installDir, 'node_modules', '.bin', binName('bragi'));
    const editorBin = path.join(installDir, 'node_modules', '.bin', binName('bragi-editor'));

    const npxVersion = await execFileAsync(npxBin, ['--no', '--', pkgName, '--version'], {
      cwd: installDir,
      env,
      shell: process.platform === 'win32',
    });
    assert.equal(npxVersion.stdout.trim(), `bragi ${expectedVersion}`);

    // 2. bragi --version & bragi --help
    const versionOut = await execFileAsync(bragiBin, ['--version'], {
      cwd: tmpRoot,
      env,
      shell: process.platform === 'win32',
    });
    assert.equal(versionOut.stdout.trim(), `bragi ${expectedVersion}`);

    const helpOut = await execFileAsync(bragiBin, ['--help'], {
      cwd: tmpRoot,
      env,
      shell: process.platform === 'win32',
    });
    assert.match(helpOut.stdout, new RegExp(`bragi ${expectedVersion.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    assert.match(helpOut.stdout, /bragi learn/);
    assert.match(helpOut.stdout, /bragi doctor/);
    assert.match(helpOut.stdout, /bragi submit/);
    assert.match(helpOut.stdout, /bragi connect/);

    // 2b. bragi learn --help & offline --before/--after --dry-run --json
    const learnHelp = await execFileAsync(bragiBin, ['learn', '--help'], {
      cwd: tmpRoot,
      env,
      shell: process.platform === 'win32',
    });
    assert.match(`${learnHelp.stdout}\n${learnHelp.stderr}`, /bragi learn/);

    const learnBefore = path.join(tmpRoot, 'learn-before.md');
    const learnAfter = path.join(tmpRoot, 'learn-after.md');
    await writeFile(learnBefore, '# Draft\n\nSQLite WAL mode is a game-changer for blazing-fast reads.\n');
    await writeFile(learnAfter, '# Draft\n\nSQLite WAL mode cut p95 read latency from 42 ms to 6 ms.\n');
    const learnDry = await execFileAsync(
      bragiBin,
      ['learn', '--before', learnBefore, '--after', learnAfter, '--medium', 'blog', '--dry-run', '--json'],
      {
        cwd: tmpRoot,
        env,
        shell: process.platform === 'win32',
      },
    );
    const learnReport = JSON.parse(learnDry.stdout);
    assert.equal(learnReport.mode, 'before-after');
    assert.equal(learnReport.dryRun, true);
    assert.equal(learnReport.governance, 'dry-run');
    assert.equal(learnReport.medium, 'blog');
    assert.equal(learnReport.pairCount, 1);
    assert.equal(learnReport.files.length, 1);
    assert.equal(learnReport.files[0].pairs[0].before, 'SQLite WAL mode is a game-changer for blazing-fast reads.');
    assert.equal(learnReport.files[0].pairs[0].after, 'SQLite WAL mode cut p95 read latency from 42 ms to 6 ms.');

    // 3. bragi doctor (real MCP server stdio ping outside repo checkout!)
    const doctorEnv = { ...env, BRAGI_VAULT: vaultDir };
    const doctorOut = await execFileAsync(bragiBin, ['doctor', '--no-http', '--json'], {
      cwd: tmpRoot,
      env: doctorEnv,
      shell: process.platform === 'win32',
    });
    const doctorReport = JSON.parse(doctorOut.stdout);
    const byId = Object.fromEntries(doctorReport.checks.map((c) => [c.id, c]));
    assert.equal(doctorReport.ok, true, `bragi doctor failed: ${doctorOut.stdout}`);
    assert.equal(byId.config.status, 'pass', JSON.stringify(byId.config));
    assert.equal(byId.folders.status, 'pass', JSON.stringify(byId.folders));
    assert.equal(byId.ledger.status, 'pass', JSON.stringify(byId.ledger));
    assert.equal(byId.mcp_server.status, 'pass', JSON.stringify(byId.mcp_server));
    assert.equal(byId.mcp_server.detail.hasSubmitDraft, true);
    assert.equal(byId.mcp_server.detail.hasGetContext, true);
    assert.ok(byId.mcp_server.detail.toolCount >= 7, `unexpected toolCount: ${byId.mcp_server.detail.toolCount}`);

    // 4. bragi-editor server + Web UI static assets over loopback HTTP
    const editorChild = spawn(editorBin, ['--port', '0', '--drafts-root', draftsDir, '--ledger', ledgerDir], {
      cwd: tmpRoot,
      env: doctorEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: process.platform === 'win32',
    });
    let editorUrl;
    try {
      editorUrl = await waitForEditor(editorChild);
      const htmlRes = await fetch(`${editorUrl}/`);
      assert.equal(htmlRes.status, 200);
      const html = await htmlRes.text();
      assert.match(html, /<!doctype html>/i);

      const dashRes = await fetch(`${editorUrl}/api/dashboard`);
      assert.equal(dashRes.status, 200);
      const dash = await dashRes.json();
      assert.ok(Array.isArray(dash.drafts));

      // Also verify `bragi doctor` HTTP check passes against the packaged editor!
      const liveDoctorOut = await execFileAsync(bragiBin, ['doctor', '--editor-url', editorUrl, '--json'], {
        cwd: tmpRoot,
        env: doctorEnv,
        shell: process.platform === 'win32',
      });
      const liveDoctor = JSON.parse(liveDoctorOut.stdout);
      const liveById = Object.fromEntries(liveDoctor.checks.map((c) => [c.id, c]));
      assert.equal(liveById.editor_http.status, 'pass', JSON.stringify(liveById.editor_http));
    } finally {
      await stopChild(editorChild);
    }

    return {
      ok: true,
      tarball: path.basename(absTarball),
      compressedBytes: tarballStat.size,
      manifestCount: manifest.count,
      version: versionOut.stdout.trim(),
      mcpToolCount: byId.mcp_server.detail.toolCount,
      doctorSummary: doctorReport.summary,
      editorVerified: Boolean(editorUrl),
    };
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const tarball = process.argv[2];
  if (!tarball) {
    process.stderr.write('usage: node scripts/smoke-pack.mjs <path-to-tarball.tgz>\n');
    process.exitCode = 2;
  } else {
    const result = await runSmokePack(tarball);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  }
}
