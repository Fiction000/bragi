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

export async function atomicWriteOnce(file, contents) {
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  const handle = await fs.open(temp, 'wx', 0o600);
  try {
    await handle.writeFile(contents);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await fs.link(temp, file);
  } catch (error) {
    await fs.unlink(temp);
    if (error.code === 'EEXIST') return false;
    throw error;
  }
  await fs.unlink(temp);
  await syncDir(path.dirname(file));
  return true;
}
