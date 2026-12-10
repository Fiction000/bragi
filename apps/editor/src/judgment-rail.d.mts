export type RailProposal = { number: number; refs: string[] };
export type RailStatus = { kind: 'passed' | 'applied' | 'idle'; numbers: number[] };
export function citedPositions(proposals: RailProposal[], decisionId: string): number[];
export function railStatus(decisionId: string, state: { waiting: boolean; proposals: RailProposal[] }): RailStatus;
export function refNames(ref: string, decisionId: string): boolean;
export function statementFor(ref: string, judgments: { id: string; statement: string }[]): string;
export function plainExcerpt(text: string, max?: number): string;
