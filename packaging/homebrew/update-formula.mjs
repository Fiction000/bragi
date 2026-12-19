#!/usr/bin/env node
// Updates Homebrew Formula (bragi.rb) and/or Cask (bragi.cask.rb / Casks/bragi.rb) from release version + SHA256.
//
// Usage:
//   node packaging/homebrew/update-formula.mjs \
//     --version 0.1.0 \
//     --formula packaging/homebrew/bragi.rb \
//     --sha256 <64-hex> | --tarball <file.tgz> | --checksums <SHA256SUMS.txt> \
//     [--cask packaging/homebrew/bragi.cask.rb] \
//     [--dmg-sha256 <64-hex> | --dmg <file.dmg>] \
//     [--repo Fiction000/bragi] [--package-name bragi-cms] [--url <override-url>] [--dry-run]
import { createHash } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
export const SHA256_RE = /^[0-9a-f]{64}$/;

export function normalizeVersion(raw) {
  const cleaned = String(raw ?? '').trim().replace(/^v/, '');
  if (!SEMVER_RE.test(cleaned)) {
    throw new Error(`Invalid semantic version "${raw}"`);
  }
  return cleaned;
}

export function assertSha256(raw, label = 'sha256') {
  const cleaned = String(raw ?? '').trim().toLowerCase();
  if (!SHA256_RE.test(cleaned)) {
    throw new Error(`Invalid ${label}: expected 64 lowercase hex characters, got "${raw}"`);
  }
  return cleaned;
}

export async function sha256File(filePath) {
  const bytes = await readFile(filePath);
  return createHash('sha256').update(bytes).digest('hex');
}

export function parseChecksumsFile(text) {
  const map = new Map();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line);
    if (!match) continue;
    const [, hash, filename] = match;
    const trimmed = filename.trim();
    if (trimmed.includes('/') || trimmed.includes('\\') || trimmed === '.' || trimmed === '..') {
      throw new Error(`Invalid SHA256SUMS.txt entry "${trimmed}": must be a basename only without path separators`);
    }
    map.set(trimmed, hash.toLowerCase());
  }
  return map;
}

export function renderUpdatedFormula(source, { url, sha256 }) {
  if (!/^https:\/\/\S+$/.test(url)) {
    throw new Error(`Formula url must be an https:// URL without spaces, got "${url}"`);
  }
  const validSha = assertSha256(sha256, 'formula sha256');
  const urlRe = /^(\s*url\s+)"[^"]*"/m;
  const shaRe = /^(\s*sha256\s+)"[^"]*"/m;
  if (!urlRe.test(source)) throw new Error('Formula template is missing a `url "..."` line');
  if (!shaRe.test(source)) throw new Error('Formula template is missing a `sha256 "..."` line');
  return source.replace(urlRe, `$1"${url}"`).replace(shaRe, `$1"${validSha}"`);
}

export function renderUpdatedCask(source, { version, sha256 }) {
  const validVersion = normalizeVersion(version);
  const validSha = assertSha256(sha256, 'cask sha256');
  const versionRe = /^(\s*version\s+)"[^"]*"/m;
  const shaRe = /^(\s*sha256\s+)"[^"]*"/m;
  if (!versionRe.test(source)) throw new Error('Cask template is missing a `version "..."` line');
  if (!shaRe.test(source)) throw new Error('Cask template is missing a `sha256 "..."` line');
  return source.replace(versionRe, `$1"${validVersion}"`).replace(shaRe, `$1"${validSha}"`);
}

async function atomicWriteText(filePath, content) {
  const tempPath = `${filePath}.${process.pid}.tmp`;
  try {
    await writeFile(tempPath, content, 'utf8');
    await rename(tempPath, filePath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

export async function updateHomebrewFiles({
  version,
  repo = 'Fiction000/bragi',
  packageName = 'bragi-cms',
  formulaPath = null,
  caskPath = null,
  url = null,
  sha256 = null,
  tarballPath = null,
  dmgSha256 = null,
  dmgPath = null,
  checksumsPath = null,
  dryRun = false,
}) {
  const cleanVersion = normalizeVersion(version);
  const tag = `v${cleanVersion}`;
  const tarballBase = String(packageName).replace(/^@/, '').replace(/\//g, '-');
  const tarballName = `${tarballBase}-${cleanVersion}.tgz`;
  const dmgName = `Bragi-${cleanVersion}-arm64.dmg`;
  const resolvedUrl = url ?? `https://github.com/${repo}/releases/download/${tag}/${tarballName}`;

  const checksums = checksumsPath ? parseChecksumsFile(await readFile(checksumsPath, 'utf8')) : new Map();
  const updated = {};

  if (formulaPath) {
    let formulaSha = sha256;
    if (!formulaSha && tarballPath) formulaSha = await sha256File(tarballPath);
    if (!formulaSha && checksums.has(tarballName)) formulaSha = checksums.get(tarballName);
    if (!formulaSha) {
      throw new Error(`Missing formula SHA-256 for ${tarballName}. Pass --sha256, --tarball, or --checksums.`);
    }
    const before = await readFile(formulaPath, 'utf8');
    const after = renderUpdatedFormula(before, { url: resolvedUrl, sha256: formulaSha });
    if (!dryRun) await atomicWriteText(formulaPath, after);
    updated.formula = { path: formulaPath, url: resolvedUrl, sha256: assertSha256(formulaSha), changed: before !== after };
  }

  if (caskPath) {
    let caskSha = dmgSha256;
    if (!caskSha && dmgPath) caskSha = await sha256File(dmgPath);
    if (!caskSha && checksums.has(dmgName)) caskSha = checksums.get(dmgName);
    if (!caskSha) {
      throw new Error(`Missing cask SHA-256 for ${dmgName}. Pass --dmg-sha256, --dmg, or --checksums.`);
    }
    const before = await readFile(caskPath, 'utf8');
    const after = renderUpdatedCask(before, { version: cleanVersion, sha256: caskSha });
    if (!dryRun) await atomicWriteText(caskPath, after);
    updated.cask = { path: caskPath, version: cleanVersion, sha256: assertSha256(caskSha), changed: before !== after };
  }

  if (!formulaPath && !caskPath) {
    throw new Error('Specify at least one of --formula or --cask.');
  }

  return { ok: true, version: cleanVersion, tag, dryRun, updated };
}

function parseCliArgs(argv) {
  const opts = {
    version: '',
    repo: 'Fiction000/bragi',
    packageName: 'bragi-cms',
    formulaPath: null,
    caskPath: null,
    url: null,
    sha256: null,
    tarballPath: null,
    dmgSha256: null,
    dmgPath: null,
    checksumsPath: null,
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--version' || arg === '--tag') opts.version = argv[++i] ?? '';
    else if (arg === '--repo') opts.repo = argv[++i] ?? '';
    else if (arg === '--package-name') opts.packageName = argv[++i] ?? '';
    else if (arg === '--formula') opts.formulaPath = path.resolve(argv[++i] ?? '');
    else if (arg === '--cask') opts.caskPath = path.resolve(argv[++i] ?? '');
    else if (arg === '--url') opts.url = argv[++i] ?? '';
    else if (arg === '--sha256') opts.sha256 = argv[++i] ?? '';
    else if (arg === '--tarball') opts.tarballPath = path.resolve(argv[++i] ?? '');
    else if (arg === '--dmg-sha256') opts.dmgSha256 = argv[++i] ?? '';
    else if (arg === '--dmg') opts.dmgPath = path.resolve(argv[++i] ?? '');
    else if (arg === '--checksums') opts.checksumsPath = path.resolve(argv[++i] ?? '');
    else if (arg === '--dry-run') opts.dryRun = true;
    else throw new Error(`Unknown option: ${arg}`);
  }
  return opts;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = await updateHomebrewFiles(parseCliArgs(process.argv.slice(2)));
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
