import type { ConflictView } from './conflict-resolve.mjs';

export type StoreDecision = { quote: string; replacement: string; status: 'accepted' | 'rejected' };
export type SentStoreDecision = { id: string; quote: string; replacement: string; source: 'store_proposal'; status: 'accepted' | 'rejected' };

export function pendingStoreDecisions(decisions: Map<string, StoreDecision>, listedIds: Iterable<string>): SentStoreDecision[];
export function settleStoreDecisions(decisions: Map<string, StoreDecision>, sent: SentStoreDecision[], results: unknown): { failed: string[] };
export function readConflictResponse(status: number, data: unknown): { ok: boolean; conflict: ConflictView | null };
