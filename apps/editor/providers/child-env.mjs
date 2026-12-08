// The environment a CLI agent is started with: what it needs to start and to find its own login, and nothing else.
// Bragi's own settings and keys (BRAGI_*) and every other service's keys stay in this process (I2).
const ALLOWED = new Set([
  'PATH', 'HOME', 'USER', 'LANG', 'TMPDIR',
  // Windows: without these, node, cmd.exe and the CLI's own config lookups do not work.
  'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'PATHEXT', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'TEMP', 'TMP',
]);

/** Only the allowed names (plus LC_* and the CLI's own `extra`), matched without case as Windows does. */
export function cliEnv(env = process.env, extra = []) {
  const allowed = new Set([...ALLOWED, ...extra.map(name => name.toUpperCase())]);
  const out = {};
  for (const [name, value] of Object.entries(env)) {
    const upper = name.toUpperCase();
    if (typeof value === 'string' && (allowed.has(upper) || upper.startsWith('LC_'))) out[name] = value;
  }
  return out;
}
