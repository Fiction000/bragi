#!/usr/bin/env node
// Verifies that release tags (vX.Y.Z[-prerelease]) advance monotonically in SemVer 2.0.0 order
// and that every workspace manifest shares one identical SemVer version.
//
// Usage:
//   node scripts/check-release-version.mjs --manifests-only [--json] [--repo-root <path>]
//   node scripts/check-release-version.mjs --tag v0.2.2 [--json] [--github-output <path>] [--repo-root <path>]
import { execFile } from 'node:child_process';
import { appendFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

export const SEMVER_TAG_RE =
  /^v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?)$/;

export const VERSIONED_MANIFESTS = [
  'package.json',
  'apps/desktop/package.json',
  'apps/editor/package.json',
  'apps/mcp/package.json',
  'packages/core/package.json',
  'packages/store/package.json',
];

export function parseSemver(input) {
  if (typeof input !== 'string') {
    throw new Error(`Invalid SemVer "${String(input)}": expected a string.`);
  }
  const normalized = input.trim();
  const match = SEMVER_RE.exec(normalized);
  if (!match) {
    throw new Error(`Invalid SemVer "${normalized}": expected MAJOR.MINOR.PATCH[-prerelease][+build].`);
  }
  return {
    raw: normalized,
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.') : [],
    build: match[5] ?? null,
  };
}

function comparePrereleaseIdentifiers(a, b) {
  const aNum = /^\d+$/.test(a);
  const bNum = /^\d+$/.test(b);
  if (aNum && bNum) {
    const diff = BigInt(a) - BigInt(b);
    return diff < 0n ? -1 : diff > 0n ? 1 : 0;
  }
  if (aNum) return -1;
  if (bNum) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

export function compareSemver(a, b) {
  const pa = typeof a === 'string' ? parseSemver(a) : a;
  const pb = typeof b === 'string' ? parseSemver(b) : b;

  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;

  const aHasPre = pa.prerelease.length > 0;
  const bHasPre = pb.prerelease.length > 0;
  if (!aHasPre && !bHasPre) return 0;
  if (!aHasPre && bHasPre) return 1;
  if (aHasPre && !bHasPre) return -1;

  const len = Math.min(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < len; i++) {
    const cmp = comparePrereleaseIdentifiers(pa.prerelease[i], pb.prerelease[i]);
    if (cmp !== 0) return cmp;
  }
  if (pa.prerelease.length !== pb.prerelease.length) {
    return pa.prerelease.length < pb.prerelease.length ? -1 : 1;
  }
  return 0;
}

export async function listGitVersionTags(repoRoot = path.resolve(import.meta.dirname, '..')) {
  const { stdout } = await execFileAsync('git', ['tag', '--list', 'v*'], { cwd: repoRoot });
  return stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

export async function checkManifestVersions({ repoRoot = path.resolve(import.meta.dirname, '..') } = {}) {
  const manifests = [];
  const invalid = [];
  let packageName = null;
  let baselineVersion = null;

  for (const rel of VERSIONED_MANIFESTS) {
    const abs = path.join(repoRoot, rel);
    const parsed = JSON.parse(await readFile(abs, 'utf8'));
    if (rel === 'package.json') {
      packageName = parsed.name;
      baselineVersion = parsed.version;
    }
    manifests.push({ path: rel, name: parsed.name, version: parsed.version });
    if (typeof parsed.version !== 'string') {
      invalid.push(`${rel} (${parsed.name ?? 'unnamed'}): invalid SemVer "${parsed.version}"`);
    } else if (parsed.version !== parsed.version.trim()) {
      invalid.push(`${rel} (${parsed.name ?? 'unnamed'}): version "${parsed.version}" contains leading or trailing whitespace`);
    } else if (!SEMVER_RE.test(parsed.version)) {
      invalid.push(`${rel} (${parsed.name ?? 'unnamed'}): invalid SemVer "${parsed.version}"`);
    }
  }

  if (invalid.length > 0) {
    throw new Error(`Invalid manifest version(s):\n- ${invalid.join('\n- ')}`);
  }

  const mismatches = [];
  for (const m of manifests) {
    if (m.version !== baselineVersion) {
      mismatches.push(`${m.path} (${m.name ?? 'unnamed'}): found "${m.version}", expected "${baselineVersion}" (from package.json)`);
    }
  }

  if (mismatches.length > 0) {
    throw new Error(`Manifest version mismatch across workspace packages:\n- ${mismatches.join('\n- ')}`);
  }

  return {
    ok: true,
    version: baselineVersion,
    prerelease: baselineVersion.includes('-'),
    packageName,
    manifests,
  };
}

export function checkMonotonicTag({ tag, existingTags }) {
  if (typeof tag !== 'string' || !tag.trim()) {
    throw new Error('Release tag is required (pass --tag vX.Y.Z or set GITHUB_REF_NAME).');
  }
  const normalizedTag = tag.trim();
  const match = SEMVER_TAG_RE.exec(normalizedTag);
  if (!match) {
    throw new Error(`Invalid release tag "${normalizedTag}": expected format vMAJOR.MINOR.PATCH[-prerelease].`);
  }
  const targetVersion = parseSemver(match[1]);

  const parsedOtherTags = [];
  let validTagCount = 0;
  for (const rawTag of Array.isArray(existingTags) ? existingTags : []) {
    if (typeof rawTag !== 'string') continue;
    const trimmed = rawTag.trim();
    if (!trimmed) continue;
    const m = SEMVER_TAG_RE.exec(trimmed);
    if (!m) continue;
    validTagCount += 1;
    if (trimmed === normalizedTag) continue;
    parsedOtherTags.push({ tag: trimmed, semver: parseSemver(m[1]) });
  }

  if (validTagCount === 0) {
    throw new Error(
      `No v* git tags found for monotonic check of "${normalizedTag}". Ensure repository tags are fetched (e.g. actions/checkout with fetch-tags: true or git fetch --tags).`,
    );
  }

  let maxStable = null;
  let maxSameCore = null;
  for (const entry of parsedOtherTags) {
    if (entry.semver.prerelease.length === 0) {
      if (!maxStable || compareSemver(entry.semver, maxStable.semver) > 0) {
        maxStable = entry;
      }
    }
    if (
      entry.semver.major === targetVersion.major &&
      entry.semver.minor === targetVersion.minor &&
      entry.semver.patch === targetVersion.patch
    ) {
      if (!maxSameCore || compareSemver(entry.semver, maxSameCore.semver) > 0) {
        maxSameCore = entry;
      }
    }
  }

  if (maxStable && compareSemver(targetVersion, maxStable.semver) <= 0) {
    throw new Error(
      `Non-monotonic release tag "${normalizedTag}": SemVer ${targetVersion.raw} is not greater than existing highest stable tag ${maxStable.tag} (${maxStable.semver.raw}).`,
    );
  }

  if (maxSameCore && compareSemver(targetVersion, maxSameCore.semver) <= 0) {
    throw new Error(
      `Non-monotonic release tag "${normalizedTag}": SemVer ${targetVersion.raw} is not greater than existing tag ${maxSameCore.tag} (${maxSameCore.semver.raw}) on the same ${targetVersion.major}.${targetVersion.minor}.${targetVersion.patch} line.`,
    );
  }

  return {
    ok: true,
    tag: normalizedTag,
    version: targetVersion.raw,
    highestStableTag: maxStable?.tag ?? null,
    highestSameCoreTag: maxSameCore?.tag ?? null,
  };
}

export async function checkReleaseVersion({
  tag,
  repoRoot = path.resolve(import.meta.dirname, '..'),
  existingTags,
}) {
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

  const tagsToCheck = existingTags ?? (await listGitVersionTags(repoRoot));
  checkMonotonicTag({ tag: normalizedTag, existingTags: tagsToCheck });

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
  let manifestsOnly = false;
  let json = false;
  let githubOutput = null;
  let repoRoot = path.resolve(import.meta.dirname, '..');
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--tag') tag = argv[++i] ?? '';
    else if (arg === '--manifests-only') manifestsOnly = true;
    else if (arg === '--json') json = true;
    else if (arg === '--github-output') githubOutput = argv[++i] ?? '';
    else if (arg === '--repo-root') repoRoot = path.resolve(argv[++i] ?? '.');
    else throw new Error(`Unknown option: ${arg}`);
  }
  return { tag, manifestsOnly, json, githubOutput, repoRoot };
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
}

if (isDirectRun()) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    if (opts.manifestsOnly) {
      const result = await checkManifestVersions({ repoRoot: opts.repoRoot });
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        process.stdout.write(`OK: all ${result.manifests.length} manifests match (${result.packageName}@${result.version})\n`);
      }
    } else {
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
    }
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
