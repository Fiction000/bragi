// Starting, streaming, polling and cancelling an agent run from the editor (⌘K and the Ask card).

/** Tell the server to stop a run no one waits for. keepalive, so it still goes out while the page closes. */
export function cancelAgentRun(url: string) {
  void fetch(url, { method: 'DELETE', headers: { 'content-type': 'application/json' }, keepalive: true }).catch(() => {});
}

/**
 * POST the request that starts a run. It is not aborted when the writer moves on: the server may have started the run
 * already, and only this answer carries the id that stops it. If `stillMine()` is false once the answer is read, that
 * run is cancelled and null comes back: the caller returns without touching its state or its pending run.
 */
export async function startAgentRun(url: string, body: unknown, stillMine: () => boolean, cancelUrl: (id: string) => string) {
  const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const opened = await response.json().catch(() => ({}));
  if (!stillMine()) {
    if (response.ok && typeof opened?.id === 'string') cancelAgentRun(cancelUrl(opened.id));
    return null;
  }
  return { response, opened };
}

export type AgentStreamChunk = { delta: string; chars?: number; preview?: string };

export type AgentRunOutcome<T = Record<string, any>> =
  | { ok: true; status: number; result: T; timedOut?: false }
  | { ok: false; status: number; result: T; timedOut?: boolean };

const TERMINAL_STATUSES = new Set(['completed', 'failed', 'invalid', 'stale']);

function waitAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const onAbort = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Waits briefly until IME composition finishes so an arriving suggestion never interrupts a composing input. */
export async function waitWhileComposing(isComposing: () => boolean, signal?: AbortSignal, intervalMs = 50): Promise<boolean> {
  while (isComposing()) {
    if (signal?.aborted) return false;
    await waitAbortable(intervalMs, signal);
  }
  return !signal?.aborted;
}

function parseSseBlock(block: string): { event: string; data: string } | null {
  const lines = block.split(/\r?\n/);
  let event = 'message';
  const dataLines: string[] = [];
  for (const line of lines) {
    if (!line || line.startsWith(':')) continue;
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) dataLines.push(line.startsWith('data: ') ? line.slice(6) : line.slice(5));
  }
  if (!dataLines.length) return null;
  return { event, data: dataLines.join('\n') };
}

/**
 * Awaits an edit/ask run using real SSE streaming when the provider supports it (0ms polling floor),
 * and gracefully falls back to GET polling for non-streaming providers (204 / streaming: false) or dropped streams.
 * Returns null if cancelled or superseded (`!stillMine()`).
 */
export async function awaitAgentRun<T extends Record<string, any> = Record<string, any>>({
  streamUrl,
  pollUrl,
  streaming = false,
  signal,
  stillMine,
  onChunk,
  pollMs = 700,
  maxPolls = 60,
  fetchImpl = fetch,
}: {
  streamUrl?: string;
  pollUrl: string;
  streaming?: boolean;
  signal?: AbortSignal;
  stillMine: () => boolean;
  onChunk?: (chunk: AgentStreamChunk) => void;
  pollMs?: number;
  maxPolls?: number;
  fetchImpl?: typeof fetch;
}): Promise<AgentRunOutcome<T> | null> {
  let immediatePoll = false;

  if (streaming && streamUrl) {
    let response: Response | null = null;
    try {
      response = await fetchImpl(streamUrl, { headers: { Accept: 'text/event-stream' }, signal });
    } catch (error) {
      if (!stillMine() || signal?.aborted || (error instanceof DOMException && error.name === 'AbortError')) return null;
      // Initial SSE connection failure: fall back immediately to GET polling without losing the active run.
      immediatePoll = true;
    }
    if (response) {
      if (!stillMine() || signal?.aborted) {
        void response.body?.cancel?.().catch(() => {});
        return null;
      }
      if (response.status === 204) {
        // Non-streaming provider: fall through to GET polling.
      } else if (!response.ok) {
        // Any non-ok /stream response falls back immediately to GET polling (which returns the definitive error if the run is gone).
        void response.body?.cancel?.().catch(() => {});
        immediatePoll = true;
      } else {
        const contentType = response.headers.get('content-type') ?? '';
        if (response.body && /\btext\/event-stream\b/i.test(contentType)) {
          const reader = response.body.getReader();
          const decoder = new TextDecoder('utf-8');
          let buffer = '';
          try {
            for (;;) {
              const { value, done } = await reader.read();
              if (!stillMine() || signal?.aborted) {
                void reader.cancel().catch(() => {});
                return null;
              }
              if (done) break;
              buffer += decoder.decode(value, { stream: true });
              const blocks = buffer.split(/\r?\n\r?\n/);
              buffer = blocks.pop() ?? '';
              for (const block of blocks) {
                const parsed = parseSseBlock(block);
                if (!parsed) continue;
                if (parsed.event === 'chunk') {
                  try {
                    const chunk = JSON.parse(parsed.data) as AgentStreamChunk;
                    if (stillMine()) onChunk?.(chunk);
                  } catch { /* ignore malformed chunk preview */ }
                } else if (parsed.event === 'done') {
                  const result = JSON.parse(parsed.data) as T;
                  void reader.cancel().catch(() => {});
                  return stillMine() ? { ok: true, status: 200, result } : null;
                }
              }
            }
            buffer += decoder.decode();
            const tail = parseSseBlock(buffer);
            if (tail?.event === 'done') {
              const result = JSON.parse(tail.data) as T;
              return stillMine() ? { ok: true, status: 200, result } : null;
            }
          } catch (error) {
            void reader.cancel().catch(() => {});
            if (!stillMine() || signal?.aborted || (error instanceof DOMException && error.name === 'AbortError')) return null;
            // If the SSE connection dropped before `done`, fall through to GET polling to recover the final state.
            immediatePoll = true;
          }
          // Stream ended cleanly without a terminal `done` frame: poll immediately once to pick up settled state.
          immediatePoll = true;
        } else {
          void response.body?.cancel?.().catch(() => {});
          immediatePoll = true;
        }
      }
    }
  }

  for (let attempt = 0; attempt < maxPolls; attempt++) {
    if (!immediatePoll || attempt > 0) await waitAbortable(pollMs, signal);
    if (!stillMine() || signal?.aborted) return null;
    const response = await fetchImpl(pollUrl, { signal });
    if (!stillMine() || signal?.aborted) return null;
    const result = await response.json().catch(() => ({})) as T;
    if (!stillMine() || signal?.aborted) return null;
    if (!response.ok) return { ok: false, status: response.status, result };
    if (typeof result?.status === 'string' && TERMINAL_STATUSES.has(result.status)) {
      return { ok: true, status: response.status, result };
    }
  }
  return { ok: false, status: 408, result: {} as T, timedOut: true };
}
