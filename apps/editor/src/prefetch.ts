// Local, $0 lookahead controller for selection settle (250ms) and ⌘K / Ask open.
// Pre-computes local selection targets (keyed by immutable ProseMirror doc + selection coordinates)
// and pre-warms server-side read-only context caches (judgmentBrief + reviewSections + articleWindow).
// NEVER calls any paid LLM API; every pending prefetch aborts immediately on edit, selection change, or switch.

export type SelectionSnapshot = {
  doc: unknown;
  from: number;
  to: number;
  isNode: boolean;
};

/**
 * Truncates `text` to at most `maxCodePoints` Unicode code points without splitting UTF-16 surrogate pairs
 * and strips any unpaired surrogates so `encodeURIComponent()` can never throw `URIError`.
 */
export function safeFocusSnippet(text: string, maxCodePoints = 80): string {
  const cleaned = String(text ?? '')
    .trim()
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '');
  return Array.from(cleaned).slice(0, maxCodePoints).join('');
}

const sameSnapshot = (a: SelectionSnapshot | null, b: SelectionSnapshot) =>
  Boolean(a && a.doc === b.doc && a.from === b.from && a.to === b.to && a.isNode === b.isNode);

export function createLookaheadController({ settleMs = 250 }: { settleMs?: number } = {}) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: AbortController | undefined;
  let inlineCache: { snapshot: SelectionSnapshot; value: unknown } | null = null;
  let askCache: { snapshot: SelectionSnapshot; value: unknown } | null = null;
  let lastWarmedKey = '';
  let generation = 0;

  const cancelPending = () => {
    generation += 1;
    if (timer !== undefined) { clearTimeout(timer); timer = undefined; }
    if (abort) { abort.abort(); abort = undefined; }
  };

  const warmServer = (key: string, run: (signal: AbortSignal) => Promise<void> | void) => {
    if (!key || key === lastWarmedKey) return;
    if (abort) { abort.abort(); abort = undefined; }
    const controller = new AbortController();
    abort = controller;
    const mine = generation;
    lastWarmedKey = key;
    void Promise.resolve(run(controller.signal)).catch(() => {
      // A failed or aborted prewarm must not suppress the next attempt.
      if (generation === mine && lastWarmedKey === key) lastWarmedKey = '';
    }).finally(() => {
      if (abort === controller) abort = undefined;
    });
  };

  return {
    /**
     * Called on selectionUpdate. Cancels any prior settle timer / in-flight prefetch and drops stale targets.
     * After `settleMs` with no further changes, runs local target extraction and optional local server prewarm.
     */
    scheduleSelection(
      snapshot: SelectionSnapshot,
      {
        computeInline,
        computeAsk,
        warmKey,
        warm,
      }: {
        computeInline?: () => unknown;
        computeAsk?: () => unknown;
        warmKey?: string;
        warm?: (signal: AbortSignal) => Promise<void> | void;
      },
    ) {
      cancelPending();
      if (inlineCache && !sameSnapshot(inlineCache.snapshot, snapshot)) inlineCache = null;
      if (askCache && !sameSnapshot(askCache.snapshot, snapshot)) askCache = null;
      const mine = generation;
      timer = setTimeout(() => {
        timer = undefined;
        if (generation !== mine) return;
        if (computeInline && !sameSnapshot(inlineCache?.snapshot ?? null, snapshot)) {
          try { inlineCache = { snapshot, value: computeInline() }; } catch { inlineCache = null; }
        }
        if (computeAsk && !sameSnapshot(askCache?.snapshot ?? null, snapshot)) {
          try { askCache = { snapshot, value: computeAsk() }; } catch { askCache = null; }
        }
        if (warmKey && warm) warmServer(warmKey, warm);
      }, settleMs);
    },

    /** Returns the pre-computed inline target if doc + selection still match exactly; otherwise computes fresh. */
    getInlineTarget<T>(snapshot: SelectionSnapshot, compute: () => T): T {
      if (inlineCache && sameSnapshot(inlineCache.snapshot, snapshot)) return inlineCache.value as T;
      const value = compute();
      inlineCache = { snapshot, value };
      return value;
    },

    /** Returns the pre-computed Ask target if doc + selection still match exactly; otherwise computes fresh. */
    getAskTarget<T>(snapshot: SelectionSnapshot, compute: () => T): T {
      if (askCache && sameSnapshot(askCache.snapshot, snapshot)) return askCache.value as T;
      const value = compute();
      askCache = { snapshot, value };
      return value;
    },

    /** Immediately warms server-side local context when ⌘K or Ask opens (no-op if already warmed for this key). */
    warmNow(key: string, run: (signal: AbortSignal) => Promise<void> | void) {
      if (timer !== undefined) { clearTimeout(timer); timer = undefined; }
      warmServer(key, run);
    },

    /** Immediately invalidates cached selection targets and cancels pending lookahead (called on edit / switch). */
    invalidate({ docChanged = false }: { docChanged?: boolean } = {}) {
      cancelPending();
      inlineCache = null;
      askCache = null;
      if (docChanged) lastWarmedKey = '';
    },

    /** Test/debug inspection of whether a cached target is currently held for `snapshot`. */
    hasCachedInline(snapshot: SelectionSnapshot) {
      return sameSnapshot(inlineCache?.snapshot ?? null, snapshot);
    },

    hasCachedAsk(snapshot: SelectionSnapshot) {
      return sameSnapshot(askCache?.snapshot ?? null, snapshot);
    },

    dispose() {
      this.invalidate({ docChanged: true });
    },
  };
}
