export type BoldBoundary = { from: number; to: number; inner: string; left: boolean; right: boolean };
export function boldBoundaries(text: string): BoldBoundary[];
