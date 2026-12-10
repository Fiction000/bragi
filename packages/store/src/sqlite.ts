import type * as Sqlite from 'node:sqlite';

export type { DatabaseSync } from 'node:sqlite';

let loaded: typeof Sqlite | undefined;

/**
 * node:sqlite, loaded on first use so that importing this package never touches it. Node 22 prints
 * "ExperimentalWarning: SQLite is an experimental feature" when the module loads, and the desktop app treats startup
 * stderr as a failed start; only that one warning is dropped, every other warning passes through.
 */
export function loadSqlite(): typeof Sqlite {
  if (loaded) return loaded;
  const emitWarning = process.emitWarning;
  process.emitWarning = function (this: unknown, warning: string | Error, ...rest: unknown[]) {
    const options = rest[0];
    const type = typeof options === 'string' ? options : (options as { type?: string } | undefined)?.type ?? (warning instanceof Error ? warning.name : 'Warning');
    const message = warning instanceof Error ? warning.message : String(warning);
    if (type === 'ExperimentalWarning' && message.startsWith('SQLite is an experimental feature')) return;
    return Reflect.apply(emitWarning, process, [warning, ...rest]);
  } as typeof process.emitWarning;
  try {
    loaded = process.getBuiltinModule?.('node:sqlite');
  } finally {
    process.emitWarning = emitWarning;
  }
  if (!loaded) throw new Error(`node:sqlite is not available in this runtime (${process.version}); Bragi needs Node 22.13 or later`);
  return loaded;
}
