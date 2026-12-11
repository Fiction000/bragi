import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

// Windows cannot fsync a directory (EPERM); NTFS journals the rename itself.
export async function syncDir(dir) {
  if (process.platform === 'win32') return;
  const handle = await fs.open(dir, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}

// `mode` keeps the permissions of a file that is not Bragi's own. `beforeRename` runs with the new contents ready; if it
// throws, the old file stays and the temporary one is removed.
export async function atomicWrite(file, contents, { mode = null, beforeRename } = {}) {
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  const handle = await fs.open(temp, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(contents);
      if (mode !== null) await handle.chmod(mode);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await beforeRename?.();
    await fs.rename(temp, file);
  } catch (error) {
    await fs.rm(temp, { force: true });
    throw error;
  }
  await syncDir(path.dirname(file));
}

// The name is claimed empty, then the full file is renamed over the claim. Not a hard link: macOS reports no delete of a
// file whose inode was once linked, so the index would keep a file removed outside Bragi.
export async function claimName(file) {
  try { await (await fs.open(file, 'wx', 0o600)).close(); return true; } catch (error) { if (error.code === 'EEXIST') return false; throw error; }
}

export async function atomicWriteOnce(file, contents) {
  if (!(await claimName(file))) return false;
  try { await atomicWrite(file, contents); } catch (error) { await fs.rm(file, { force: true }); throw error; }
  return true;
}
