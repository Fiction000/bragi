import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const tmpdir = async (prefix = 'wle-store-') => realpath(await mkdtemp(path.join(os.tmpdir(), prefix)));

/** Every file under `root` (dot entries included) mapped to its SHA-256, for before/after comparisons. */
export async function treeHashes(root: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const entry of await readdir(root, { withFileTypes: true, recursive: true })) {
    const full = path.join(entry.parentPath, entry.name);
    const rel = path.relative(root, full).split(path.sep).join('/');
    out[rel] = entry.isFile() ? createHash('sha256').update(await readFile(full)).digest('hex') : `<${entry.isDirectory() ? 'dir' : 'other'}>`;
  }
  return out;
}
