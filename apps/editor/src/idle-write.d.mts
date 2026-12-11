export type IdleWriter = { readonly pending: boolean; touch(): void; flush(): boolean; forget(): void };
export function idleWriter(options: {
  run: () => void;
  pause: number;
  ready?: () => boolean;
  timers?: { setTimeout: (fn: () => void, ms: number) => unknown; clearTimeout: (handle: unknown) => void };
}): IdleWriter;
