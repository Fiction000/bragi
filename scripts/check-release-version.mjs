#!/usr/bin/env node
// Verifies that a release tag (vX.Y.Z[-prerelease]) matches package.json versions across the CLI package and Desktop app.
//
// Usage:
//   node scripts/check-release-version.mjs --tag v0.1.0 [--json] [--github-output <path>]
import { appendFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const SEMVER_TAG_RE = /^v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/;

export const VERSIONED_MANIFESTS = [
  'package.json',
  'apps/desktop/package.json',
  'packages/core/package.json',
  'packages/store/package.json',
  'apps/mcp/package.json',
];

export async function checkReleaseVersion({ tag, repoRoot = path.resolve(import.meta.dirname, '..') }) {
  if (typeof tag !== 'string' || !tag.trim()) {
    throw new Error('Release tag is required (pass --tag vX.Y.Z or set GITHUB_REF_NAME).');
  }
  const normalizedTag = tag.trim();
  const match = SEMVER_TAG_RE.exec(normalizedTag);
  if (!match) {
    throw new Error(`Invalid release tag "${normalizedTag}": expected format vMAJOR.MINOR.PATCH[-prerelease].`);
  }
  const expectedVersion = match[1];
  const prerelease = expectedVersion.includes('-');

  const manifests = [];
  const mismatches = [];
  let packageName = null;

  for (const rel of VERSIONED_MANIFESTS) {
    const abs = path.join(repoRoot, rel);
    const parsed = JSON.parse(await readFile(abs, 'utf8'));
    if (rel === 'package.json') packageName = parsed.name;
    manifests.push({ path: rel, name: parsed.name, version: parsed.version });
    if (parsed.version !== expectedVersion) {
      mismatches.push(`${rel} (${parsed.name ?? 'unnamed'}): found "${parsed.version}", expected "${expectedVersion}"`);
    }
  }

  if (mismatches.length > 0) {
    throw new Error(`Version mismatch for tag ${normalizedTag}:\n- ${mismatches.join('\n- ')}`);
  }

  const tarballBase = String(packageName ?? 'bragi-cms').replace(/^@/, '').replace(/\//g, '-');
  return {
    ok: true,
    tag: normalizedTag,
    version: expectedVersion,
    prerelease,
    packageName,
    tarballName: `${tarballBase}-${expectedVersion}.tgz`,
    dmgName: `Bragi-${expectedVersion}-arm64.dmg`,
    manifests,
  };
}

function parseCliArgs(argv) {
  let tag = process.env.GITHUB_REF_NAME ?? '';
  let json = false;
  let githubOutput = null;
  let repoRoot = path.resolve(import.meta.dirname, '..');
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--tag') tag = argv[++i] ?? '';
    else if (arg === '--json') json = true;
    else if (arg === '--github-output') githubOutput = argv[++i] ?? '';
    else if (arg === '--repo-root') repoRoot = path.resolve(argv[++i] ?? '.');
    else throw new Error(`Unknown option: ${arg}`);
  }
  return { tag, json, githubOutput, repoRoot };
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
}

if (isDirectRun()) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    const result = await checkReleaseVersion(opts);
    if (opts.githubOutput) {
      const lines = [
        `tag=${result.tag}`,
        `version=${result.version}`,
        `prerelease=${result.prerelease}`,
        `package_name=${result.packageName}`,
        `tarball_name=${result.tarballName}`,
        `dmg_name=${result.dmgName}`,
      ];
      await appendFile(opts.githubOutput, `${lines.join('\n')}\n`);
    }
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      process.stdout.write(`OK: tag ${result.tag} matches all ${result.manifests.length} manifests (${result.packageName}@${result.version})\n`);
    }
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
