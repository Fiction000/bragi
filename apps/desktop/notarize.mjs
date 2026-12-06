// Sends a signed dmg to Apple's notary service, waits for the verdict, then staples the ticket to the dmg.
//
//   BRAGI_NOTARY_PROFILE=<notarytool keychain profile>                    node notarize.mjs <dmg>
//   APPLE_API_KEY_PATH=<AuthKey .p8> APPLE_API_KEY_ID=… APPLE_API_ISSUER=…  node notarize.mjs <dmg>
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { must, run as runProgram } from './run.mjs';

const API_KEY = { APPLE_API_KEY_PATH: '--key', APPLE_API_KEY_ID: '--key-id', APPLE_API_ISSUER: '--issuer' };

export function notaryAuth(env) {
  if (env.BRAGI_NOTARY_PROFILE) return ['--keychain-profile', env.BRAGI_NOTARY_PROFILE];
  const missing = Object.keys(API_KEY).filter(name => !env[name]);
  if (missing.length === 0) return Object.entries(API_KEY).flatMap(([name, flag]) => [flag, env[name]]);
  throw new Error(`No notary credentials. Set BRAGI_NOTARY_PROFILE, or all of ${Object.keys(API_KEY).join(', ')}; missing: ${missing.join(', ')}`);
}

const parse = text => { try { return JSON.parse(text) ?? {}; } catch { return {}; } };

export async function notarize(dmg, { env = process.env, run = runProgram } = {}) {
  const auth = notaryAuth(env);
  const submitted = await run('xcrun', ['notarytool', 'submit', dmg, '--wait', '--output-format', 'json', ...auth]);
  const { id, status } = parse(submitted.stdout);
  if (submitted.code !== 0 || status !== 'Accepted') {
    const log = /^[0-9a-f-]{36}$/i.test(id ?? '')
      ? `\nSee why: xcrun notarytool log ${id} followed by the same credential options (--keychain-profile, or --key --key-id --issuer).`
      : `\n${submitted.stderr.trim()}`;
    throw new Error(`Notarization was not accepted (status ${status ?? 'unknown'}, exit ${submitted.code}).${log}`);
  }
  for (const step of ['staple', 'validate']) await must(run, 'xcrun', ['stapler', step, dmg]);
  return { id };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dmg = process.argv[2];
  if (!dmg) throw new Error('usage: node notarize.mjs <dmg>');
  const { id } = await notarize(path.resolve(dmg));
  console.log(`Notarized and stapled (submission ${id}).`);
}
