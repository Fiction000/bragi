#!/usr/bin/env node
// Validates and verifies release SHA256SUMS.txt files:
// 1. Every entry must use a plain basename (no `/`, `\`, or `..`), so `shasum -a 256 -c SHA256SUMS.txt`
//    always works when downloaded alongside release assets.
// 2. Every listed file must exist in --dir as a regular file and match its recorded SHA-256 digest.
// 3. Every --expect <filename> asset must be covered by SHA256SUMS.txt.
//
// Usage:
//   node scripts/verify-release-checksums.mjs --dir release-assets [--checksums SHA256SUMS.txt] [--expect <file>]...
//   node scripts/verify-release-checksums.mjs --format-only --checksums path/to/SHA256SUMS.txt [--expect <file>]...
import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const LINE_RE = /^([0-9a-fA-F]{64}) [ *](.+)$/;

export function assertBasenameOnly(filename) {
  const trimmed = String(filename ?? '').trim();
  if (!trimmed) {
    throw new Error('SHA256SUMS.txt contains an empty filename entry');
  }
  if (trimmed.includes('/') || trimmed.includes('\\') || trimmed === '.' || trimmed === '..' || trimmed.includes('\0')) {
    throw new Error(
      `SHA256SUMS.txt entry "${trimmed}" must use a basename only (no path separators like "dist/"). Generate SHA256SUMS.txt from inside the asset directory.`,
    );
  }
  return trimmed;
}

export function validateChecksumsFormat(text, { expectedFiles = [] } = {}) {
  const entries = [];
  const seen = new Map();
  const lines = String(text ?? '').split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (!raw.trim() || raw.trimStart().startsWith('#')) continue;
    const match = LINE_RE.exec(raw);
    if (!match) {
      throw new Error(`Invalid SHA256SUMS.txt format on line ${i + 1}: ${JSON.stringify(raw)}`);
    }
    const sha256 = match[1].toLowerCase();
    const filename = assertBasenameOnly(match[2]);
    if (seen.has(filename)) {
      throw new Error(`Duplicate filename "${filename}" in SHA256SUMS.txt`);
    }
    seen.set(filename, sha256);
    entries.push({ filename, sha256 });
  }

  if (entries.length === 0) {
    throw new Error('SHA256SUMS.txt contains no checksum entries');
  }

  for (const expected of expectedFiles) {
    const clean = assertBasenameOnly(expected);
    if (!seen.has(clean)) {
      throw new Error(`SHA256SUMS.txt is missing expected release asset "${clean}"`);
    }
  }

  return entries;
}

export async function verifyChecksumsDir({ dir, checksumsFile = 'SHA256SUMS.txt', expectedFiles = [] }) {
  const resolvedDir = path.resolve(dir);
  const resolvedSums = path.isAbsolute(checksumsFile) ? checksumsFile : path.join(resolvedDir, checksumsFile);
  const raw = await readFile(resolvedSums, 'utf8');
  const entries = validateChecksumsFormat(raw, { expectedFiles });

  for (const entry of entries) {
    const targetPath = path.join(resolvedDir, entry.filename);
    const stat = await lstat(targetPath).catch(() => null);
    if (!stat || !stat.isFile()) {
      throw new Error(`Checksum target "${entry.filename}" is missing or not a regular file in ${resolvedDir}`);
    }
    const bytes = await readFile(targetPath);
    const actual = createHash('sha256').update(bytes).digest('hex');
    if (actual !== entry.sha256) {
      throw new Error(`SHA-256 mismatch for "${entry.filename}": expected ${entry.sha256}, got ${actual}`);
    }
  }

  return { ok: true, dir: resolvedDir, checksumsFile: resolvedSums, entries };
}

function parseCliArgs(argv) {
  const opts = { dir: null, checksumsFile: 'SHA256SUMS.txt', expectedFiles: [], formatOnly: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dir') opts.dir = argv[++i] ?? null;
    else if (arg === '--checksums') opts.checksumsFile = argv[++i] ?? '';
    else if (arg === '--expect') opts.expectedFiles.push(argv[++i] ?? '');
    else if (arg === '--format-only') opts.formatOnly = true;
    else throw new Error(`Unknown option: ${arg}`);
  }
  return opts;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    if (opts.formatOnly) {
      const raw = await readFile(path.resolve(opts.checksumsFile), 'utf8');
      const entries = validateChecksumsFormat(raw, { expectedFiles: opts.expectedFiles });
      process.stdout.write(`${JSON.stringify({ ok: true, entries }, null, 2)}\n`);
    } else {
      if (!opts.dir) throw new Error('--dir <directory> is required (or pass --format-only)');
      const result = await verifyChecksumsDir(opts);
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    }
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
