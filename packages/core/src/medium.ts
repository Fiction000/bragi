// Medium name normalization and equivalence matching. Pure: no I/O.
// Handles fullwidth/halfwidth width and whitespace variance plus equivalent SNS wrappers
// (e.g. `SNS（X @sample_writer）` <-> `X（@sample_writer）`) without collapsing distinct media.

export type MediumAliases = ReadonlyMap<string, string>;

/** Index normalized names once per configuration. A name cannot belong to two channels. */
export function buildMediumAliases(groups: Record<string, string[]>): MediumAliases | null {
  const aliases = new Map<string, string>();
  for (const [id, names] of Object.entries(groups)) {
    const canonical = normalizeMediumKey(id);
    if (!canonical) return null;
    for (const name of [id, ...names]) {
      const key = normalizeMediumKey(name);
      if (!key || (aliases.has(key) && aliases.get(key) !== canonical)) return null;
      aliases.set(key, canonical);
    }
  }
  return aliases;
}

function unwrapOuterParens(value: string, prefix: string): string {
  const open = `${prefix}(`;
  if (!value.startsWith(open) || !value.endsWith(')')) return value;
  let depth = 0;
  for (let i = prefix.length; i < value.length; i++) {
    const ch = value[i];
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0 && i < value.length - 1) return value;
    }
  }
  if (depth !== 0) return value;
  const inner = value.slice(open.length, -1).trim();
  return inner || value;
}

/** Deterministic canonical key for a medium name, suitable for equality comparison. */
export function normalizeMediumKey(medium: string, aliases?: MediumAliases): string {
  let key = medium
    .normalize('NFKC')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\s*\(/g, '(')
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')')
    .replace(/\)\s+/g, ') ')
    .trim()
    .toLowerCase();
  if (!key) return '';

  // Strip an optional outer `SNS(...)` wrapper when it wraps a platform/handle specification.
  key = unwrapOuterParens(key, 'sns');

  // Canonicalize `<platform>(@<handle>)` to `<platform> @<handle>` so
  // `X（@sample_writer）` and `SNS（X @sample_writer）` produce the same key.
  key = key.replace(/^([^\s()]+)\((@[^\s()]+)\)$/, '$1 $2');

  return aliases?.get(key) ?? key;
}

/** True when both medium names are non-empty and resolve to the same canonical medium key. */
export function sameMedium(a: string | null | undefined, b: string | null | undefined, aliases?: MediumAliases): boolean {
  if (!a || !b) return false;
  const ka = normalizeMediumKey(a, aliases);
  const kb = normalizeMediumKey(b, aliases);
  return ka !== '' && ka === kb;
}
