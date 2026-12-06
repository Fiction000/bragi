// Checks a finished dmg the way a downloader's Mac would, and changes nothing in it: both signatures, the stapled ticket,
// Gatekeeper's verdict on the app, and get_context over MCP from the app as mounted.
//
//   node verify-signed.mjs <dmg>
import { mkdtemp, realpath, rmdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { must, run as runProgram } from './run.mjs';
import { checkSignature } from './signature.mjs';

const SMOKE = fileURLToPath(new URL('smoke-mcp.mjs', import.meta.url));

export async function verifySigned(dmg, { run = runProgram, mountPoint }) {
  await checkSignature(run, dmg, { runtime: false });
  await must(run, 'xcrun', ['stapler', 'validate', dmg]);
  await must(run, 'hdiutil', ['attach', dmg, '-readonly', '-nobrowse', '-noautoopen', '-mountpoint', mountPoint]);
  try {
    const app = path.join(mountPoint, 'Bragi.app');
    await checkSignature(run, app, { runtime: true });
    const assessed = await must(run, 'spctl', ['--assess', '--type', 'execute', '-vv', app]);
    if (!/^source=Notarized Developer ID$/m.test(assessed.stderr)) throw new Error(`Gatekeeper does not see a notarized app:\n${assessed.stderr}`);
    await must(run, process.execPath, [SMOKE, '--app', path.join(app, 'Contents', 'MacOS', 'Bragi')]);
  } finally {
    const detached = await run('hdiutil', ['detach', mountPoint]);
    if (detached.code !== 0) await must(run, 'hdiutil', ['detach', mountPoint, '-force']);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dmg = process.argv[2];
  if (!dmg) throw new Error('usage: node verify-signed.mjs <dmg>');
  // The server resolves symlinks in its own path, so the mount point must be given resolved (/var is a link on macOS).
  const mountPoint = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bragi-verify-')));
  try {
    await verifySigned(path.resolve(dmg), { mountPoint });
    console.log('OK: Developer ID signed, hardened, timestamped, notarized, and the mounted app answers get_context.');
  } finally { await rmdir(mountPoint).catch(() => {}); }
}
