import type { DocId } from './model.ts';
import type { DatabaseSync } from './sqlite.ts';

/** How an alias came about: found by Bragi, left by a rename, or set by the author. */
export type AliasOrigin = 'auto' | 'rename' | 'human';
export interface DocAlias { alias: string; doc_id: DocId; origin: AliasOrigin; created_at: string }

/** Points `alias` ("slug:<slug>", "runkey:<key>", "path:<source_id>:<path_key>") at `doc_id`, keeping when it was first made. */
export function upsertDocAlias(db: DatabaseSync, { alias, doc_id, origin }: { alias: string; doc_id: DocId; origin: AliasOrigin }) {
  db.prepare(`INSERT INTO state.doc_aliases (alias, doc_id, origin, created_at) VALUES (?, ?, ?, ?)
    ON CONFLICT (alias) DO UPDATE SET doc_id = excluded.doc_id, origin = excluded.origin`).run(alias, doc_id, origin, new Date().toISOString());
}

export function resolveDocIdByAlias(db: DatabaseSync, alias: string): DocId | null {
  const row = db.prepare('SELECT doc_id FROM state.doc_aliases WHERE alias = ?').get(alias) as { doc_id: DocId } | undefined;
  return row?.doc_id ?? null;
}

export function listAliasesForDoc(db: DatabaseSync, doc_id: DocId): DocAlias[] {
  return (db.prepare('SELECT alias, doc_id, origin, created_at FROM state.doc_aliases WHERE doc_id = ? ORDER BY alias').all(doc_id) as unknown as DocAlias[])
    .map(r => ({ ...r }));
}
