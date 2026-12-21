import { readFileSync } from 'node:fs';

declare const __BRAGI_BUNDLED_VERSION__: string | undefined;

export const BRAGI_PACKAGE_NAMES: ReadonlySet<string> = new Set([
  'bragi-cms',
  'bragi-desktop',
  '@wle/core',
  '@wle/store',
  '@wle/editor',
  '@wle/mcp',
]);

/**
 * Resolves the current Bragi package version.
 * Prefers the build-time bundled version (injected by esbuild for dist/ and packaged Electron bundles)
 * so bundled binaries are never overridden by a stale parent package.json, and falls back to the nearest
 * Bragi package.json relative to `metaUrl` when running unbundled from src/.
 */
export function readPackageVersion(metaUrl: string | URL = import.meta.url): string {
  if (typeof __BRAGI_BUNDLED_VERSION__ === 'string' && __BRAGI_BUNDLED_VERSION__.trim()) {
    return __BRAGI_BUNDLED_VERSION__.trim();
  }
  for (const rel of ['./package.json', '../package.json', '../../package.json']) {
    try {
      const raw = readFileSync(new URL(rel, metaUrl), 'utf8');
      const parsed = JSON.parse(raw) as { name?: unknown; version?: unknown };
      if (
        typeof parsed.name === 'string' &&
        BRAGI_PACKAGE_NAMES.has(parsed.name) &&
        typeof parsed.version === 'string' &&
        parsed.version.trim()
      ) {
        return parsed.version.trim();
      }
    } catch {
      // try next candidate
    }
  }
  return '0.0.0-dev';
}
