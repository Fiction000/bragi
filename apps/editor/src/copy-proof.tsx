import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react';
import { t, type MessageKey } from './i18n';
import { setConfirmLeave } from './base';
import { copyHashOf, parseCopyHash } from './routes';
import { CloseIcon } from './close-icon';
import { ConflictPanel } from './conflict-panel';
import { useFocusTrap } from './focus-trap';
import type { ConflictResolution, ConflictView } from './conflict-resolve.mjs';
import CopyConfirm from './copy-confirm';
import CopySpreadView from './copy-spread';
import { extractShotAnchor } from './copy-anchor';
import {
  PLURAL_CATEGORIES,
  buildScreenBuckets,
  countCopyCharsClient,
  deleteCopyChange,
  findPlaceholderSample,
  isEntryReadonly,
  makeChangeKey,
  pinPositionForRect,
  primaryFormsOf,
  primaryLocaleOf,
  readDisplayBaseline,
  readEntryValue,
  saveCopyChange,
  scanPlaceholders,
  secondaryLocaleOf,
  validateCopyEditClient,
  type CopyCatalog,
  type CopyCatalogResponse,
  type CopyChangeRow,
  type CopyConflictItem,
  type CopyDiagnostic,
  type CopyEntry,
  type CopyEntryMetaRow,
  type CopyPlaceholder,
  type CopyPlanResponse,
  type CopyShotRow,
  type CopyValidationResult,
  type ScreenBucket,
  type ScreenEntry,
} from './copy-client';
import './copy-proof.css';

export interface DraftEdit {
  entry_id: string;
  locale: string;
  form: string;
  before: string | null;
  after: string;
  check: CopyValidationResult;
  saving?: boolean;
  saveError?: boolean;
}

interface PendingSavePayload {
  catalogId: string;
  entry: CopyEntry;
  locale: string;
  form: string;
  before: string | null;
  after: string;
}

type QueuedKeyOp =
  | { kind: 'save'; seq: number; catalogId: string; entry: CopyEntry; locale: string; form: string; before: string | null; after: string }
  | { kind: 'delete'; seq: number; catalogId: string; entryId: string; locale: string; form: string };

interface InflightRequest {
  controller: AbortController;
  seq: number;
  keepalive: boolean;
}

type FailedOp =
  | { kind: 'save'; catalogId: string; entry: CopyEntry; locale: string; form: string; before: string | null; after: string }
  | { kind: 'delete'; catalogId: string; entryId: string; locale: string; form: string; prevDraft: DraftEdit | null };

interface CopyBanner {
  kind: 'ok' | 'error';
  text: string;
  url?: string;
  saveFailed?: boolean;
  pendingBack?: boolean;
}

function safeHttpUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return parsed.href;
    return null;
  } catch {
    return null;
  }
}

function serializeEditableNode(root: HTMLElement): string {
  let out = '';
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      out += node.textContent ?? '';
      return;
    }
    if (node.nodeType === Node.ELEMENT_NODE) {
      const el = node as HTMLElement;
      const phToken = el.dataset.phToken;
      if (phToken !== undefined) {
        out += phToken;
        return;
      }
      if (el.tagName === 'BR') {
        out += '\n';
        return;
      }
      for (const child of el.childNodes) walk(child);
    }
  };
  for (const child of root.childNodes) walk(child);
  return out;
}

function populateEditableDom(el: HTMLElement, value: string, placeholders: readonly CopyPlaceholder[]) {
  const { spans } = scanPlaceholders(value);
  const frag = document.createDocumentFragment();
  let cursor = 0;
  for (const span of spans) {
    if (span.start > cursor) {
      frag.appendChild(document.createTextNode(value.slice(cursor, span.start)));
    }
    const tokenEl = document.createElement('span');
    tokenEl.className = 'cp-ph';
    tokenEl.contentEditable = 'false';
    tokenEl.dataset.phToken = span.placeholder.token;
    const sample = findPlaceholderSample(span.placeholder, placeholders);
    tokenEl.textContent = sample ?? span.placeholder.token;
    frag.appendChild(tokenEl);
    cursor = span.end;
  }
  if (cursor < value.length) {
    frag.appendChild(document.createTextNode(value.slice(cursor)));
  }
  el.replaceChildren(frag);
}

export function renderStaticWithPlaceholders(value: string, placeholders: readonly CopyPlaceholder[]) {
  const { spans } = scanPlaceholders(value);
  if (!spans.length) return value;
  const parts: ReactNode[] = [];
  let cursor = 0;
  spans.forEach((span, idx) => {
    if (span.start > cursor) parts.push(value.slice(cursor, span.start));
    const sample = findPlaceholderSample(span.placeholder, placeholders);
    parts.push(<span key={idx} className="cp-ph">{sample ?? span.placeholder.token}</span>);
    cursor = span.end;
  });
  if (cursor < value.length) parts.push(value.slice(cursor));
  return parts;
}

export function EditableCopyLine({
  value,
  placeholders,
  className,
  ariaLabel,
  readOnly,
  allowMultiline,
  focusRef,
  onFocus,
  onBlur,
  onChange,
  onCommit,
  onCancel,
  onKeyDownExtra,
}: {
  value: string;
  placeholders: readonly CopyPlaceholder[];
  className: string;
  ariaLabel: string;
  readOnly: boolean;
  allowMultiline: boolean;
  focusRef?: (el: HTMLSpanElement | null) => void;
  onFocus: () => void;
  onBlur: () => void;
  onChange: (next: string) => void;
  onCommit: () => void;
  onCancel?: (restoreValue: string) => void;
  onKeyDownExtra?: (e: ReactKeyboardEvent<HTMLSpanElement>) => void;
}) {
  const elRef = useRef<HTMLSpanElement | null>(null);
  const composingRef = useRef(false);
  const initialValueRef = useRef(value);
  const escapedRef = useRef(false);

  const setRef = useCallback((node: HTMLSpanElement | null) => {
    elRef.current = node;
    focusRef?.(node);
  }, [focusRef]);

  useLayoutEffect(() => {
    const el = elRef.current;
    if (!el || composingRef.current) return;
    if (serializeEditableNode(el) !== value) {
      populateEditableDom(el, value, placeholders);
    }
  }, [value, placeholders]);

  const emitChange = () => {
    const el = elRef.current;
    if (!el) return;
    onChange(serializeEditableNode(el));
  };

  return (
    <span
      ref={setRef}
      className={className}
      role="textbox"
      aria-label={ariaLabel}
      aria-readonly={readOnly || undefined}
      data-readonly={readOnly ? 'true' : undefined}
      contentEditable={!readOnly}
      suppressContentEditableWarning
      spellCheck={false}
      tabIndex={0}
      onFocus={() => {
        initialValueRef.current = value;
        escapedRef.current = false;
        onFocus();
      }}
      onBlur={() => {
        if (escapedRef.current) {
          escapedRef.current = false;
          composingRef.current = false;
          return;
        }
        if (composingRef.current) {
          composingRef.current = false;
          emitChange();
        }
        onBlur();
      }}
      onCompositionStart={() => { composingRef.current = true; }}
      onCompositionEnd={() => {
        composingRef.current = false;
        emitChange();
      }}
      onInput={() => {
        if (composingRef.current) return;
        emitChange();
      }}
      onPaste={e => {
        if (readOnly) { e.preventDefault(); return; }
        e.preventDefault();
        const raw = e.clipboardData.getData('text/plain');
        const cleaned = allowMultiline ? raw : raw.replace(/\r?\n/g, ' ');
        const sel = window.getSelection();
        if (sel && sel.rangeCount > 0) {
          const range = sel.getRangeAt(0);
          range.deleteContents();
          const textNode = document.createTextNode(cleaned);
          range.insertNode(textNode);
          range.setStartAfter(textNode);
          range.collapse(true);
          sel.removeAllRanges();
          sel.addRange(range);
        }
        emitChange();
      }}
      onKeyDown={e => {
        if (e.nativeEvent.isComposing || composingRef.current) return;
        onKeyDownExtra?.(e);
        if (e.defaultPrevented) return;
        if (e.key === 'Enter' && (!allowMultiline || !e.shiftKey)) {
          e.preventDefault();
          onCommit();
          elRef.current?.blur();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          escapedRef.current = true;
          const restore = initialValueRef.current;
          if (elRef.current) {
            populateEditableDom(elRef.current, restore, placeholders);
          }
          onCancel?.(restore);
          elRef.current?.blur();
        }
      }}
    />
  );
}

interface SearchHit {
  screenId: string;
  screenLabel: string;
  entry: CopyEntry;
  primaryText: string;
}

function CopySearchOverlay({
  items,
  onSelect,
  onClose,
}: {
  items: readonly SearchHit[];
  onSelect: (hit: SearchHit) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const boxRef = useRef<HTMLElement | null>(null);
  const listId = useId();
  useFocusTrap(boxRef);

  const needle = query.trim().toLowerCase();
  const shown = useMemo(() => {
    if (!needle) return items.slice(0, 60);
    return items.filter(it =>
      it.primaryText.toLowerCase().includes(needle)
      || it.entry.label.toLowerCase().includes(needle)
      || it.screenLabel.toLowerCase().includes(needle),
    ).slice(0, 80);
  }, [items, needle]);

  const idx = Math.min(active, Math.max(0, shown.length - 1));

  useEffect(() => { inputRef.current?.focus(); }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose(); }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [onClose]);

  const handleKeyDown = (e: ReactKeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'ArrowDown' && shown.length) { e.preventDefault(); setActive((idx + 1) % shown.length); }
    else if (e.key === 'ArrowUp' && shown.length) { e.preventDefault(); setActive((idx + shown.length - 1) % shown.length); }
    else if (e.key === 'Enter' && shown[idx]) { e.preventDefault(); onSelect(shown[idx]); }
  };

  return (
    <div
      className="cp-search-backdrop"
      onMouseDown={e => { if (e.target === e.currentTarget) { e.preventDefault(); onClose(); } }}
    >
      <section ref={boxRef} className="cp-search-panel" role="dialog" aria-modal="true" aria-label={t('copy.search.title')}>
        <header className="cp-search-head">
          <h2>{t('copy.search.title')}</h2>
          <button type="button" className="cp-search-close" aria-label={t('action.close')} onClick={onClose}>
            <CloseIcon />
          </button>
        </header>
        <input
          ref={inputRef}
          type="search"
          className="cp-search-field"
          role="combobox"
          aria-expanded={shown.length > 0}
          aria-controls={shown.length > 0 ? listId : undefined}
          aria-label={t('copy.search.placeholder')}
          placeholder={t('copy.search.placeholder')}
          value={query}
          autoComplete="off"
          spellCheck={false}
          onChange={e => { setQuery(e.target.value); setActive(0); }}
          onKeyDown={handleKeyDown}
        />
        {shown.length === 0 ? (
          <p className="cp-search-empty" role="status">{t('copy.search.none')}</p>
        ) : (
          <ul className="cp-search-list" id={listId} role="listbox" aria-label={t('copy.search.list')}>
            {shown.map((hit, i) => (
              <li key={`${hit.screenId}:${hit.entry.id}`} role="none">
                <button
                  type="button"
                  role="option"
                  aria-selected={i === idx}
                  data-active={i === idx ? 'true' : undefined}
                  className="cp-search-item"
                  onMouseEnter={() => setActive(i)}
                  onClick={() => onSelect(hit)}
                >
                  <span className="cp-search-text">{hit.primaryText || hit.entry.label}</span>
                  <span className="cp-search-meta">
                    <span>{hit.screenLabel}</span>
                    <span className="cp-mono">{hit.entry.label}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

function ShotLightbox({
  title,
  shotId,
  alt,
  entries,
  currentEntryId,
  changedSet,
  blockedSet,
  onPickEntry,
  onClose,
}: {
  title: string;
  shotId: string;
  alt: string;
  entries: readonly ScreenEntry[];
  currentEntryId: string | null;
  changedSet: ReadonlySet<string>;
  blockedSet: ReadonlySet<string>;
  onPickEntry: (entryId: string) => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
    return () => { if (d?.open) d.close(); };
  }, []);

  return (
    <dialog
      ref={ref}
      className="cp-lightbox"
      aria-label={title}
      onCancel={e => { e.preventDefault(); onClose(); }}
      onClick={e => { if (e.target === ref.current) onClose(); }}
    >
      <div className="cp-lightbox-head">
        <h2>{title}</h2>
        <button type="button" className="cp-search-close" aria-label={t('action.close')} onClick={onClose}>
          <CloseIcon />
        </button>
      </div>
      <div className="cp-shot">
        <img src={`/api/copy/shots/${encodeURIComponent(shotId)}`} alt={alt} />
        {entries.map(item => {
          if (!item.rect) return null;
          const pos = pinPositionForRect(item.rect);
          const isChanged = changedSet.has(item.entry.id);
          const isBlocked = blockedSet.has(item.entry.id);
          const isCurrent = currentEntryId === item.entry.id;
          return (
            <button
              key={item.entry.id}
              type="button"
              className={`cp-pin${isChanged ? ' is-changed' : ''}${isBlocked ? ' is-blocked' : ''}${isCurrent ? ' is-current' : ''}`}
              style={{ left: pos.left, top: pos.top }}
              aria-label={String(item.ordinal)}
              onClick={() => { onPickEntry(item.entry.id); onClose(); }}
            >
              {item.ordinal}
            </button>
          );
        })}
      </div>
    </dialog>
  );
}

const plainClick = (e: ReactMouseEvent) => e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;

export default function CopyProof({
  catalogId,
  screen,
  onNavigate,
  onBack,
  onChanged,
}: {
  catalogId: string | null;
  screen: string | null;
  onNavigate: (hash: string) => void;
  onBack: () => void;
  onChanged?: () => void;
}) {
  const [catalog, setCatalog] = useState<CopyCatalog | null>(null);
  const [metaRows, setMetaRows] = useState<CopyEntryMetaRow[]>([]);
  const [shots, setShots] = useState<CopyShotRow[]>([]);
  const [drafts, setDrafts] = useState<Map<string, DraftEdit>>(new Map());
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [banner, setBanner] = useState<CopyBanner | null>(null);
  const [showEn, setShowEn] = useState(false);
  const [currentEntryId, setCurrentEntryId] = useState<string | null>(null);
  const [currentForm, setCurrentForm] = useState<string>('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [spreadFocusTick, setSpreadFocusTick] = useState(0);

  // Confirm sheet state
  const [plan, setPlan] = useState<CopyPlanResponse | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [confirmError, setConfirmError] = useState<string | null>(null);

  // 3-way conflict state
  const [conflicts, setConflicts] = useState<CopyConflictItem[]>([]);
  const [conflictHash, setConflictHash] = useState('');
  const [conflictBusy, setConflictBusy] = useState(false);
  const [conflictNotice, setConflictNotice] = useState('');

  // Stable refs for async queues and unmount safety
  const loadGenRef = useRef(0);
  const mountedRef = useRef(true);
  const catalogIdRef = useRef(catalogId);
  catalogIdRef.current = catalogId;
  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;
  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;

  const timersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const seqRef = useRef<Map<string, number>>(new Map());
  const keyQueuesRef = useRef<Map<string, Promise<unknown>>>(new Map());
  const pendingPayloadRef = useRef<Map<string, PendingSavePayload>>(new Map());
  const inflightAbortRef = useRef<Map<string, InflightRequest>>(new Map());
  const latestQueuedOpRef = useRef<Map<string, QueuedKeyOp>>(new Map());
  const failedOpsRef = useRef<Map<string, FailedOp>>(new Map());
  const serverValueRef = useRef<Map<string, string>>(new Map());
  const serverDirtyKeysRef = useRef<Set<string>>(new Set());
  const lineRefs = useRef<Map<string, HTMLSpanElement>>(new Map());
  const pendingFocusRef = useRef<string | null>(null);

  const clearPendingTimers = useCallback(() => {
    for (const timer of timersRef.current.values()) clearTimeout(timer);
    timersRef.current.clear();
    pendingPayloadRef.current.clear();
  }, []);

  // Per-key serialized promise chain so PUT and DELETE for the same (entry_id, locale, form) never race.
  const enqueueKeyOp = useCallback(<T,>(key: string, op: () => Promise<T>): Promise<T> => {
    const prev = keyQueuesRef.current.get(key);
    let next: Promise<T>;
    if (prev) {
      next = prev.catch(() => undefined).then(() => op());
    } else {
      try {
        next = op();
      } catch (err) {
        next = Promise.reject(err);
      }
    }
    const cleanup = () => {
      if (keyQueuesRef.current.get(key) === tail) {
        keyQueuesRef.current.delete(key);
      }
    };
    const tail: Promise<void> = next.then(cleanup, cleanup);
    keyQueuesRef.current.set(key, tail);
    return next;
  }, []);

  // Normal SPA leave / React unmount flush: enqueue pending debounced edits at the tail of each
  // key's serialized queue with keepalive: true so in-flight -> pending order is preserved.
  const flushPendingQueuedKeepalive = useCallback(() => {
    for (const timer of timersRef.current.values()) clearTimeout(timer);
    timersRef.current.clear();
    const pending = [...pendingPayloadRef.current.entries()];
    pendingPayloadRef.current.clear();
    for (const [key, payload] of pending) {
      const seq = (seqRef.current.get(key) ?? 0) + 1;
      seqRef.current.set(key, seq);
      latestQueuedOpRef.current.set(key, {
        kind: 'save',
        seq,
        catalogId: payload.catalogId,
        entry: payload.entry,
        locale: payload.locale,
        form: payload.form,
        before: payload.before,
        after: payload.after,
      });
      void enqueueKeyOp(key, async () => {
        if (seqRef.current.get(key) !== seq) {
          if (latestQueuedOpRef.current.get(key)?.seq === seq) {
            latestQueuedOpRef.current.delete(key);
          }
          return;
        }
        serverDirtyKeysRef.current.add(key);
        const ac = new AbortController();
        inflightAbortRef.current.set(key, { controller: ac, seq, keepalive: true });
        try {
          await saveCopyChange(
            payload.catalogId,
            {
              entry_id: payload.entry.id,
              locale: payload.locale,
              form: payload.form || undefined,
              before: payload.before,
              after: payload.after,
              base_entry_hash: payload.entry.entry_hash,
            },
            { keepalive: true, signal: ac.signal },
          );
        } catch {
          // Best-effort keepalive flush during SPA leave or unmount
        } finally {
          if (inflightAbortRef.current.get(key)?.controller === ac) {
            inflightAbortRef.current.delete(key);
          }
          if (latestQueuedOpRef.current.get(key)?.seq === seq) {
            latestQueuedOpRef.current.delete(key);
          }
        }
      });
    }
  }, [enqueueKeyOp]);

  // pagehide flush (tab close / full navigation / bfcache eviction — must start in the same tick):
  // abort any stale in-flight request for each dirty key first, then synchronously start only the
  // single latest operation with keepalive: true so an older PUT cannot overwrite a newer value.
  const flushPagehideKeepalive = useCallback(() => {
    for (const timer of timersRef.current.values()) clearTimeout(timer);
    timersRef.current.clear();

    const pending = new Map(pendingPayloadRef.current);
    pendingPayloadRef.current.clear();

    const queued = new Map(latestQueuedOpRef.current);
    latestQueuedOpRef.current.clear();

    const keys = new Set<string>([...pending.keys(), ...queued.keys()]);
    for (const key of keys) {
      const pendingPayload = pending.get(key);
      const queuedOp = queued.get(key);
      const inflight = inflightAbortRef.current.get(key);

      if (!pendingPayload && queuedOp && inflight && inflight.seq === queuedOp.seq && inflight.keepalive) {
        continue;
      }

      const seq = (seqRef.current.get(key) ?? 0) + 1;
      seqRef.current.set(key, seq);

      if (inflight) {
        inflightAbortRef.current.delete(key);
        inflight.controller.abort();
      }

      if (pendingPayload) {
        serverDirtyKeysRef.current.add(key);
        try {
          void saveCopyChange(
            pendingPayload.catalogId,
            {
              entry_id: pendingPayload.entry.id,
              locale: pendingPayload.locale,
              form: pendingPayload.form || undefined,
              before: pendingPayload.before,
              after: pendingPayload.after,
              base_entry_hash: pendingPayload.entry.entry_hash,
            },
            { keepalive: true },
          ).catch(() => {
            // Best-effort keepalive flush during pagehide
          });
        } catch {
          // Best-effort keepalive flush during pagehide
        }
      } else if (queuedOp) {
        if (queuedOp.kind === 'save') {
          serverDirtyKeysRef.current.add(key);
          try {
            void saveCopyChange(
              queuedOp.catalogId,
              {
                entry_id: queuedOp.entry.id,
                locale: queuedOp.locale,
                form: queuedOp.form || undefined,
                before: queuedOp.before,
                after: queuedOp.after,
                base_entry_hash: queuedOp.entry.entry_hash,
              },
              { keepalive: true },
            ).catch(() => {
              // Best-effort keepalive flush during pagehide
            });
          } catch {
            // Best-effort keepalive flush during pagehide
          }
        } else {
          try {
            void deleteCopyChange(
              queuedOp.catalogId,
              queuedOp.entryId,
              queuedOp.locale,
              queuedOp.form,
              { keepalive: true },
            ).catch(() => {
              // Best-effort keepalive flush during pagehide
            });
          } catch {
            // Best-effort keepalive flush during pagehide
          }
        }
      }
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (timersRef.current.size > 0 || keyQueuesRef.current.size > 0 || failedOpsRef.current.size > 0) {
        e.preventDefault();
        e.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    window.addEventListener('pagehide', flushPagehideKeepalive);
    return () => {
      mountedRef.current = false;
      loadGenRef.current += 1;
      window.removeEventListener('beforeunload', onBeforeUnload);
      window.removeEventListener('pagehide', flushPagehideKeepalive);
      flushPendingQueuedKeepalive();
    };
  }, [flushPagehideKeepalive, flushPendingQueuedKeepalive]);

  const drainAllQueues = useCallback(async () => {
    while (keyQueuesRef.current.size > 0) {
      await Promise.allSettled([...keyQueuesRef.current.values()]);
    }
  }, []);

  const saveEditNow = useCallback((
    entry: CopyEntry,
    locale: string,
    form: string,
    before: string | null,
    after: string,
    targetCatalogId?: string | null,
  ): Promise<boolean> => {
    const cid = targetCatalogId ?? catalogIdRef.current;
    if (!cid) return Promise.resolve(true);
    const key = makeChangeKey(entry.id, locale, form);
    const existingTimer = timersRef.current.get(key);
    if (existingTimer) {
      clearTimeout(existingTimer);
      timersRef.current.delete(key);
    }
    pendingPayloadRef.current.delete(key);

    const seq = (seqRef.current.get(key) ?? 0) + 1;
    seqRef.current.set(key, seq);
    latestQueuedOpRef.current.set(key, {
      kind: 'save',
      seq,
      catalogId: cid,
      entry,
      locale,
      form,
      before,
      after,
    });

    setDrafts(prev => {
      const cur = prev.get(key);
      if (!cur || (cur.saving && !cur.saveError)) return prev;
      const next = new Map(prev);
      next.set(key, { ...cur, saving: true, saveError: false });
      return next;
    });

    return enqueueKeyOp(key, async () => {
      if (seqRef.current.get(key) !== seq) {
        if (latestQueuedOpRef.current.get(key)?.seq === seq) {
          latestQueuedOpRef.current.delete(key);
        }
        return true;
      }
      serverDirtyKeysRef.current.add(key);
      const ac = new AbortController();
      inflightAbortRef.current.set(key, { controller: ac, seq, keepalive: false });
      try {
        const res = await saveCopyChange(
          cid,
          {
            entry_id: entry.id,
            locale,
            form: form || undefined,
            before,
            after,
            base_entry_hash: entry.entry_hash,
          },
          { signal: ac.signal },
        );
        if (!mountedRef.current || catalogIdRef.current !== cid) return res.ok;
        if (seqRef.current.get(key) !== seq) return true;
        if (res.status === 409) {
          failedOpsRef.current.set(key, { kind: 'save', catalogId: cid, entry, locale, form, before, after });
          setDrafts(prev => {
            const cur = prev.get(key);
            if (!cur) return prev;
            const next = new Map(prev);
            next.set(key, { ...cur, saving: false, saveError: true });
            return next;
          });
          setBanner({ kind: 'error', text: t('copy.err.stale'), saveFailed: true });
          return false;
        }
        if (!res.ok) {
          failedOpsRef.current.set(key, { kind: 'save', catalogId: cid, entry, locale, form, before, after });
          setDrafts(prev => {
            const cur = prev.get(key);
            if (!cur) return prev;
            const next = new Map(prev);
            next.set(key, { ...cur, saving: false, saveError: true });
            return next;
          });
          setBanner({ kind: 'error', text: t('copy.err.save'), saveFailed: true });
          return false;
        }
        const data = await res.json() as { check?: CopyValidationResult };
        if (!mountedRef.current || catalogIdRef.current !== cid) return true;
        if (seqRef.current.get(key) !== seq) return true;
        failedOpsRef.current.delete(key);
        serverValueRef.current.set(key, after);
        setDrafts(prev => {
          const cur = prev.get(key);
          if (!cur) return prev;
          const next = new Map(prev);
          next.set(key, { ...cur, check: data.check ?? cur.check, saving: false, saveError: false });
          return next;
        });
        onChangedRef.current?.();
        return true;
      } catch {
        if (!mountedRef.current || catalogIdRef.current !== cid) return false;
        if (seqRef.current.get(key) !== seq) return true;
        failedOpsRef.current.set(key, { kind: 'save', catalogId: cid, entry, locale, form, before, after });
        setDrafts(prev => {
          const cur = prev.get(key);
          if (!cur) return prev;
          const next = new Map(prev);
          next.set(key, { ...cur, saving: false, saveError: true });
          return next;
        });
        setBanner({ kind: 'error', text: t('copy.err.save'), saveFailed: true });
        return false;
      } finally {
        if (inflightAbortRef.current.get(key)?.controller === ac) {
          inflightAbortRef.current.delete(key);
        }
        if (latestQueuedOpRef.current.get(key)?.seq === seq) {
          latestQueuedOpRef.current.delete(key);
        }
      }
    });
  }, [enqueueKeyOp]);

  const deleteEditNow = useCallback((
    entryId: string,
    locale: string,
    form = '',
    targetCatalogId?: string | null,
    fallbackDraft?: DraftEdit | null,
  ): Promise<boolean> => {
    const cid = targetCatalogId ?? catalogIdRef.current;
    if (!cid) return Promise.resolve(true);
    const key = makeChangeKey(entryId, locale, form);
    const existingTimer = timersRef.current.get(key);
    if (existingTimer) {
      clearTimeout(existingTimer);
      timersRef.current.delete(key);
    }
    pendingPayloadRef.current.delete(key);

    const seq = (seqRef.current.get(key) ?? 0) + 1;
    seqRef.current.set(key, seq);
    latestQueuedOpRef.current.set(key, {
      kind: 'delete',
      seq,
      catalogId: cid,
      entryId,
      locale,
      form,
    });
    const prevDraft = draftsRef.current.get(key) ?? fallbackDraft ?? null;

    setDrafts(prev => {
      if (!prev.has(key)) return prev;
      const next = new Map(prev);
      next.delete(key);
      return next;
    });

    return enqueueKeyOp(key, async () => {
      if (seqRef.current.get(key) !== seq) {
        if (latestQueuedOpRef.current.get(key)?.seq === seq) {
          latestQueuedOpRef.current.delete(key);
        }
        return true;
      }
      const ac = new AbortController();
      inflightAbortRef.current.set(key, { controller: ac, seq, keepalive: false });
      try {
        const res = await deleteCopyChange(cid, entryId, locale, form, { signal: ac.signal });
        if (!mountedRef.current || catalogIdRef.current !== cid) return res.ok;
        if (seqRef.current.get(key) !== seq) return true;
        if (!res.ok) {
          failedOpsRef.current.set(key, { kind: 'delete', catalogId: cid, entryId, locale, form, prevDraft });
          if (prevDraft) {
            setDrafts(prev => {
              const next = new Map(prev);
              next.set(key, { ...prevDraft, saving: false, saveError: true });
              return next;
            });
          }
          setBanner({ kind: 'error', text: t('copy.err.save'), saveFailed: true });
          return false;
        }
        failedOpsRef.current.delete(key);
        serverValueRef.current.delete(key);
        serverDirtyKeysRef.current.delete(key);
        onChangedRef.current?.();
        return true;
      } catch {
        if (!mountedRef.current || catalogIdRef.current !== cid) return false;
        if (seqRef.current.get(key) !== seq) return true;
        failedOpsRef.current.set(key, { kind: 'delete', catalogId: cid, entryId, locale, form, prevDraft });
        if (prevDraft) {
          setDrafts(prev => {
            const next = new Map(prev);
            next.set(key, { ...prevDraft, saving: false, saveError: true });
            return next;
          });
        }
        setBanner({ kind: 'error', text: t('copy.err.save'), saveFailed: true });
        return false;
      } finally {
        if (inflightAbortRef.current.get(key)?.controller === ac) {
          inflightAbortRef.current.delete(key);
        }
        if (latestQueuedOpRef.current.get(key)?.seq === seq) {
          latestQueuedOpRef.current.delete(key);
        }
      }
    });
  }, [enqueueKeyOp]);

  const flushAllSaves = useCallback(async (): Promise<boolean> => {
    let allOk = true;
    while (timersRef.current.size > 0 || keyQueuesRef.current.size > 0) {
      const flushes: Promise<boolean>[] = [];
      for (const [key, timer] of [...timersRef.current.entries()]) {
        clearTimeout(timer);
        timersRef.current.delete(key);
        const payload = pendingPayloadRef.current.get(key);
        pendingPayloadRef.current.delete(key);
        if (payload) {
          flushes.push(saveEditNow(payload.entry, payload.locale, payload.form, payload.before, payload.after, payload.catalogId));
        }
      }
      if (flushes.length > 0) {
        const results = await Promise.all(flushes);
        if (results.some(ok => !ok)) allOk = false;
      }
      if (keyQueuesRef.current.size > 0) {
        await Promise.all([...keyQueuesRef.current.values()]);
      }
    }
    return allOk && failedOpsRef.current.size === 0;
  }, [saveEditNow]);

  const discardFailedEdits = useCallback(() => {
    clearPendingTimers();
    for (const key of failedOpsRef.current.keys()) {
      seqRef.current.set(key, (seqRef.current.get(key) ?? 0) + 1);
    }
    for (const key of keyQueuesRef.current.keys()) {
      seqRef.current.set(key, (seqRef.current.get(key) ?? 0) + 1);
    }
    latestQueuedOpRef.current.clear();
    failedOpsRef.current.clear();
  }, [clearPendingTimers]);

  useEffect(() => {
    const canLeave = (_proceed: () => void, nextHash?: string) => {
      if (nextHash !== undefined) {
        const parsed = parseCopyHash(nextHash);
        if (parsed && parsed.catalogId === catalogIdRef.current) return true;
      }
      const hasPending = timersRef.current.size > 0 || keyQueuesRef.current.size > 0;
      const hasFailed = failedOpsRef.current.size > 0;
      if (!hasPending && !hasFailed) return true;
      const ok = window.confirm(`${t('leave.title')}\n${t('leave.note')}`);
      if (ok) {
        flushPendingQueuedKeepalive();
        failedOpsRef.current.clear();
        return true;
      }
      if (timersRef.current.size > 0) {
        void flushAllSaves();
      }
      return false;
    };
    setConfirmLeave(canLeave);
    return () => setConfirmLeave(undefined);
  }, [flushAllSaves, flushPendingQueuedKeepalive]);

  const retryFailedSaves = useCallback(async (): Promise<boolean> => {
    const ops = [...failedOpsRef.current.values()];
    if (ops.length === 0) {
      const ok = await flushAllSaves();
      if (ok) setBanner(null);
      return ok;
    }
    const results = await Promise.all(ops.map(op => (
      op.kind === 'save'
        ? saveEditNow(op.entry, op.locale, op.form, op.before, op.after, op.catalogId)
        : deleteEditNow(op.entryId, op.locale, op.form, op.catalogId, op.prevDraft)
    )));
    const ok = results.every(Boolean) && failedOpsRef.current.size === 0;
    if (ok && mountedRef.current) {
      setBanner(null);
    }
    return ok;
  }, [deleteEditNow, flushAllSaves, saveEditNow]);

  const loadCatalog = useCallback(async (id: string, opts?: { discardUnsaved?: boolean }) => {
    const gen = ++loadGenRef.current;
    setLoading(true);
    setLoadError(null);
    if (opts?.discardUnsaved) {
      discardFailedEdits();
      setBanner(null);
      while (keyQueuesRef.current.size > 0) {
        await Promise.allSettled([...keyQueuesRef.current.values()]);
      }
      if (!mountedRef.current || loadGenRef.current !== gen) return;
    } else {
      const flushedOk = await flushAllSaves();
      await drainAllQueues();
      if (!mountedRef.current || loadGenRef.current !== gen) return;
      if (!flushedOk && id === catalogIdRef.current) {
        setLoading(false);
        return;
      }
    }
    try {
      const allEntries: CopyEntry[] = [];
      let cursor: string | null = null;
      let firstRes: CopyCatalogResponse | null = null;
      do {
        const qs = new URLSearchParams({ limit: '1000' });
        if (cursor) qs.set('cursor', cursor);
        const res = await fetch(`/api/copy/catalogs/${encodeURIComponent(id)}?${qs.toString()}`);
        if (!mountedRef.current || loadGenRef.current !== gen) return;
        if (!res.ok) {
          throw new Error(`${res.status}`);
        }
        const body = (await res.json()) as CopyCatalogResponse;
        if (!mountedRef.current || loadGenRef.current !== gen) return;
        if (!firstRes) firstRes = body;
        allEntries.push(...body.catalog.entries);
        cursor = body.next_cursor;
      } while (cursor);

      if (!firstRes) throw new Error('empty');
      if (!mountedRef.current || loadGenRef.current !== gen) return;
      const mergedCatalog: CopyCatalog = { ...firstRes.catalog, entries: allEntries };
      const entriesById = new Map(allEntries.map(e => [e.id, e]));
      const nextDrafts = new Map<string, DraftEdit>();
      const nextServerValues = new Map<string, string>();
      const nextServerDirty = new Set<string>();
      for (const ch of firstRes.changes as CopyChangeRow[]) {
        const entry = entriesById.get(ch.entry_id);
        const check = ch.check ?? (entry
          ? validateCopyEditClient(entry, { locale: ch.locale, value: ch.after_value, form: ch.form, sourceLanguage: mergedCatalog.source_language })
          : { ok: true, blocking: [], warnings: [], charCount: ch.after_value.length, hasPlaceholders: false });
        const key = makeChangeKey(ch.entry_id, ch.locale, ch.form);
        nextDrafts.set(key, {
          entry_id: ch.entry_id,
          locale: ch.locale,
          form: ch.form,
          before: ch.before_value,
          after: ch.after_value,
          check,
        });
        nextServerValues.set(key, ch.after_value);
        nextServerDirty.add(key);
      }
      serverValueRef.current = nextServerValues;
      serverDirtyKeysRef.current = nextServerDirty;
      failedOpsRef.current.clear();
      setCatalog(mergedCatalog);
      setMetaRows(firstRes.meta);
      setShots(firstRes.shots);
      setDrafts(nextDrafts);
      setCurrentEntryId(null);
    } catch {
      if (!mountedRef.current || loadGenRef.current !== gen) return;
      setLoadError(t('copy.err.load'));
    } finally {
      if (mountedRef.current && loadGenRef.current === gen) setLoading(false);
    }
  }, [discardFailedEdits, drainAllQueues, flushAllSaves]);

  // Reset and reload when catalogId changes (entity-switch safety).
  useEffect(() => {
    setBanner(null);
    setPlan(null);
    setConflicts([]);
    setConfirmError(null);
    if (!catalogId) {
      setCatalog(null);
      setLoading(false);
      return;
    }
    void loadCatalog(catalogId);
  }, [catalogId, loadCatalog]);

  useEffect(() => {
    document.title = t('app.pageTitle', { name: catalog?.label ?? t('side.group.copy') });
  }, [catalog?.label]);

  const { screens, unscreened } = useMemo(() => {
    if (!catalog) {
      return { screens: [] as ScreenBucket[], unscreened: { id: '~', label: t('copy.screen.unscreened'), shotId: null, shotVariants: [], entries: [], groups: [] } as ScreenBucket };
    }
    return buildScreenBuckets(catalog, metaRows, shots);
  }, [catalog, metaRows, shots]);

  const activeBucket: ScreenBucket = useMemo(() => {
    if (screen === '~') return unscreened;
    if (screen) {
      const found = screens.find(s => s.id === screen);
      if (found) return found;
    }
    return screens[0] ?? unscreened;
  }, [screen, screens, unscreened]);

  const isUnscreenedView = activeBucket.id === '~' || !activeBucket.shotId;
  const forceProof = typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('mode') === 'proof';
  const hasSpreadAnchors = useMemo(() => {
    if (isUnscreenedView || !activeBucket.shotId) return false;
    return activeBucket.entries.some(item => {
      if (item.rect) return true;
      for (const v of activeBucket.shotVariants) {
        if (extractShotAnchor(item.meta?.shot_rect_json, v.shot_id, item.entry.screenshot)) return true;
      }
      return false;
    });
  }, [activeBucket, isUnscreenedView]);
  const useSpread = !forceProof && hasSpreadAnchors;
  const primaryLocale = catalog ? primaryLocaleOf(catalog) : 'ja';
  const secondaryLocale = catalog ? secondaryLocaleOf(catalog) : null;

  // Focus an entry after a search jump switches screens.
  useEffect(() => {
    const targetId = pendingFocusRef.current;
    if (!targetId) return;
    if (useSpread) {
      if (activeBucket.entries.some(e => e.entry.id === targetId)) {
        pendingFocusRef.current = null;
        setCurrentEntryId(targetId);
        setSpreadFocusTick(n => n + 1);
      }
      return;
    }
    const node = lineRefs.current.get(targetId);
    if (node) {
      pendingFocusRef.current = null;
      node.scrollIntoView({ block: 'center' });
      node.focus();
      setCurrentEntryId(targetId);
    }
  }, [activeBucket.id, activeBucket.entries, catalog, useSpread]);

  // Global keyboard shortcuts: `/` or `Cmd/Ctrl+K` opens search overlay.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (plan || conflicts.length > 0 || lightboxOpen) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setSearchOpen(true);
        return;
      }
      if (e.key === '/' && !e.metaKey && !e.ctrlKey && !e.altKey) {
        const target = e.target as HTMLElement | null;
        if (target && (target.isContentEditable || target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return;
        e.preventDefault();
        setSearchOpen(true);
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [plan, conflicts.length, lightboxOpen]);

  const handleEditChange = useCallback((entry: CopyEntry, locale: string, form: string, nextValue: string) => {
    const cid = catalogIdRef.current;
    if (!catalog || !cid) return;
    const key = makeChangeKey(entry.id, locale, form);
    const rawBefore = readEntryValue(entry, locale, form);
    const baselineShown = readDisplayBaseline(entry, locale, form);

    const existingTimer = timersRef.current.get(key);
    if (existingTimer) { clearTimeout(existingTimer); timersRef.current.delete(key); }

    if (nextValue === baselineShown) {
      pendingPayloadRef.current.delete(key);
      const hasServerState = serverDirtyKeysRef.current.has(key) || keyQueuesRef.current.has(key);
      if (hasServerState) {
        void deleteEditNow(entry.id, locale, form, cid);
      } else {
        failedOpsRef.current.delete(key);
        setDrafts(prev => {
          if (!prev.has(key)) return prev;
          const next = new Map(prev);
          next.delete(key);
          return next;
        });
      }
      return;
    }

    const check = validateCopyEditClient(entry, {
      locale,
      value: nextValue,
      form,
      sourceLanguage: catalog.source_language,
    });
    const beforeToSend = rawBefore !== null ? rawBefore : (entry.locales[locale]?.implicit_from_key ? baselineShown : null);

    setDrafts(prev => {
      const next = new Map(prev);
      next.set(key, { entry_id: entry.id, locale, form, before: beforeToSend, after: nextValue, check, saving: true, saveError: false });
      return next;
    });

    pendingPayloadRef.current.set(key, { catalogId: cid, entry, locale, form, before: beforeToSend, after: nextValue });
    const timer = setTimeout(() => {
      timersRef.current.delete(key);
      void saveEditNow(entry, locale, form, beforeToSend, nextValue, cid);
    }, 300);
    timersRef.current.set(key, timer);
  }, [catalog, deleteEditNow, saveEditNow]);

  const handleEditCommit = useCallback((entry: CopyEntry, locale: string, form: string) => {
    const key = makeChangeKey(entry.id, locale, form);
    const timer = timersRef.current.get(key);
    if (timer) {
      clearTimeout(timer);
      timersRef.current.delete(key);
      const payload = pendingPayloadRef.current.get(key);
      pendingPayloadRef.current.delete(key);
      if (payload) void saveEditNow(payload.entry, payload.locale, payload.form, payload.before, payload.after, payload.catalogId);
    }
  }, [saveEditNow]);

  const handleEditCancel = useCallback((entry: CopyEntry, locale: string, form: string, restoreValue: string) => {
    const cid = catalogIdRef.current;
    if (!catalog || !cid) return;
    const key = makeChangeKey(entry.id, locale, form);
    const existingTimer = timersRef.current.get(key);
    if (existingTimer) {
      clearTimeout(existingTimer);
      timersRef.current.delete(key);
    }
    pendingPayloadRef.current.delete(key);

    const rawBefore = readEntryValue(entry, locale, form);
    const baselineShown = readDisplayBaseline(entry, locale, form);
    const hasServerState = serverDirtyKeysRef.current.has(key) || keyQueuesRef.current.has(key);

    if (restoreValue === baselineShown) {
      if (hasServerState) {
        void deleteEditNow(entry.id, locale, form, cid);
      } else {
        failedOpsRef.current.delete(key);
        setDrafts(prev => {
          if (!prev.has(key)) return prev;
          const next = new Map(prev);
          next.delete(key);
          return next;
        });
      }
      return;
    }

    const check = validateCopyEditClient(entry, {
      locale,
      value: restoreValue,
      form,
      sourceLanguage: catalog.source_language,
    });
    const beforeToSend = rawBefore !== null ? rawBefore : (entry.locales[locale]?.implicit_from_key ? baselineShown : null);
    const serverMatches = serverValueRef.current.get(key) === restoreValue && !keyQueuesRef.current.has(key);

    setDrafts(prev => {
      const next = new Map(prev);
      next.set(key, { entry_id: entry.id, locale, form, before: beforeToSend, after: restoreValue, check, saving: !serverMatches, saveError: false });
      return next;
    });
    if (!serverMatches) {
      void saveEditNow(entry, locale, form, beforeToSend, restoreValue, cid);
    }
  }, [catalog, deleteEditNow, saveEditNow]);

  // Aggregate counts across all draft edits
  const { changedCount, blockingCount, changedEntryIds, blockedEntryIds } = useMemo(() => {
    const changedEntries = new Set<string>();
    const blockedEntries = new Set<string>();
    let blockingTotal = 0;
    for (const d of drafts.values()) {
      changedEntries.add(d.entry_id);
      if (d.check.blocking.length > 0) {
        blockingTotal += 1;
        blockedEntries.add(d.entry_id);
      }
    }
    return {
      changedCount: drafts.size,
      blockingCount: blockingTotal,
      changedEntryIds: changedEntries,
      blockedEntryIds: blockedEntries,
    };
  }, [drafts]);

  const openConfirmSheet = async () => {
    if (!catalogId || changedCount === 0 || blockingCount > 0) return;
    setConfirmError(null);
    setConfirmBusy(true);
    try {
      const saved = await flushAllSaves();
      if (!saved) {
        setBanner(prev => prev?.kind === 'error'
          ? { ...prev, saveFailed: true }
          : { kind: 'error', text: t('copy.err.save'), saveFailed: true });
        return;
      }
      const res = await fetch(`/api/copy/catalogs/${encodeURIComponent(catalogId)}/plan`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      if (!res.ok) {
        setBanner({ kind: 'error', text: t('copy.err.plan') });
        return;
      }
      const data = await res.json() as CopyPlanResponse;
      if (data.blocking_count > 0) {
        setBanner({ kind: 'error', text: t('copy.err.planBlocking', { n: data.blocking_count }) });
        await loadCatalog(catalogId);
        return;
      }
      if (!data.can_submit) {
        setBanner({ kind: 'error', text: t('copy.err.planCannotSubmit') });
        await loadCatalog(catalogId);
        return;
      }
      setPlan(data);
    } catch {
      setBanner({ kind: 'error', text: t('copy.err.plan') });
    } finally {
      setConfirmBusy(false);
    }
  };

  const handleConfirmSubmit = async () => {
    if (!catalog || !catalogId || !plan) return;
    setConfirmBusy(true);
    setConfirmError(null);
    try {
      const mode = catalog.adapter === 'snapshot' ? 'webhook' : 'pr';
      const res = await fetch(`/api/copy/catalogs/${encodeURIComponent(catalogId)}/submit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          change_set_id: plan.change_set_id ?? undefined,
          mode,
          confirmed: true,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 409 && data.code === 'CONFLICT' && Array.isArray(data.conflicts)) {
        setPlan(null);
        setConflicts(data.conflicts as CopyConflictItem[]);
        setConflictHash(String(data.current_hash ?? ''));
        setConflictNotice('');
        return;
      }
      if (!res.ok) {
        setConfirmError(data.error || t('copy.err.submit'));
        return;
      }
      setPlan(null);
      if (mode === 'webhook') {
        setBanner({ kind: 'ok', text: t('copy.done.webhook') });
      } else if (data.pr?.url) {
        const safeUrl = safeHttpUrl(String(data.pr.url)) ?? undefined;
        setBanner({ kind: 'ok', text: t('copy.done.pr'), url: safeUrl });
      } else {
        setBanner({ kind: 'ok', text: t('copy.done.noDiff') });
      }
      await loadCatalog(catalogId);
      onChangedRef.current?.();
    } catch {
      setConfirmError(t('copy.err.submit'));
    } finally {
      setConfirmBusy(false);
    }
  };

  const activeConflict = conflicts[0] ?? null;
  const activeConflictView: ConflictView | null = useMemo(() => {
    if (!activeConflict) return null;
    const baseText = activeConflict.base ?? '';
    const externalText = activeConflict.theirs ?? '';
    const authorText = activeConflict.ours;
    return {
      conflicted: true,
      externalDeleted: activeConflict.reason === 'deleted_upstream',
      originHash: conflictHash,
      currentHash: conflictHash || null,
      revision: '',
      baseText,
      externalText,
      authorText,
      diff: {
        hasConflicts: true,
        blocks: [{
          status: 'conflict',
          external: externalText,
          base: baseText,
          author: authorText,
        }],
      },
    };
  }, [activeConflict, conflictHash]);

  const handleResolveConflict = async (resolution: ConflictResolution, mergedText?: string) => {
    if (!catalogId || !activeConflict) return;
    setConflictBusy(true);
    setConflictNotice('');
    try {
      const res = await fetch(`/api/copy/catalogs/${encodeURIComponent(catalogId)}/conflicts/resolve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ref: 'upstream',
          resolutions: [{
            entry_id: activeConflict.entry_id,
            locale: activeConflict.locale,
            form: activeConflict.form,
            resolution,
            ...(resolution === 'manual' ? { merged_value: mergedText ?? '' } : {}),
          }],
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setConflictNotice(data.error || t('conflict.failed', { status: res.status }));
        return;
      }
      const remaining = Array.isArray(data.remaining_conflicts) ? (data.remaining_conflicts as CopyConflictItem[]) : [];
      setConflicts(remaining);
      if (remaining.length === 0) {
        await loadCatalog(catalogId);
        onChanged?.();
      }
    } catch {
      setConflictNotice(t('conflict.failed', { status: 0 }));
    } finally {
      setConflictBusy(false);
    }
  };

  const handleBack = async () => {
    const saved = await flushAllSaves();
    if (!saved) {
      setBanner(prev => ({
        kind: 'error',
        text: prev?.kind === 'error' ? prev.text : t('copy.err.save'),
        saveFailed: true,
        pendingBack: true,
      }));
      return;
    }
    onBack();
  };

  const allNavScreens = useMemo(() => {
    const list: { id: string; label: string }[] = screens.map(s => ({ id: s.id, label: s.label }));
    if (unscreened.entries.length > 0 || list.length === 0) {
      list.push({ id: '~', label: unscreened.label });
    }
    return list;
  }, [screens, unscreened]);

  const activeNavIndex = allNavScreens.findIndex(s => s.id === activeBucket.id);
  const stepScreen = (delta: number) => {
    if (!catalogId || allNavScreens.length <= 1) return;
    const nextIdx = (activeNavIndex + delta + allNavScreens.length) % allNavScreens.length;
    onNavigate(copyHashOf(catalogId, allNavScreens[nextIdx].id));
  };

  const searchItems: SearchHit[] = useMemo(() => {
    if (!catalog) return [];
    const list: SearchHit[] = [];
    for (const s of [...screens, unscreened]) {
      for (const item of s.entries) {
        const forms = primaryFormsOf(item.entry, primaryLocale);
        const texts = forms.map(form => {
          const draft = drafts.get(makeChangeKey(item.entry.id, primaryLocale, form));
          return draft ? draft.after : readDisplayBaseline(item.entry, primaryLocale, form);
        }).filter(Boolean);
        list.push({ screenId: s.id, screenLabel: s.label, entry: item.entry, primaryText: texts.join(' / ') });
      }
    }
    return list;
  }, [catalog, screens, unscreened, drafts, primaryLocale]);

  const jumpToEntry = (screenId: string, entryId: string) => {
    setSearchOpen(false);
    if (screenId === activeBucket.id) {
      if (useSpread) {
        setCurrentEntryId(entryId);
        setSpreadFocusTick(n => n + 1);
      } else {
        const node = lineRefs.current.get(entryId);
        if (node) {
          node.scrollIntoView({ block: 'center' });
          node.focus();
        }
        setCurrentEntryId(entryId);
      }
    } else if (catalogId) {
      pendingFocusRef.current = entryId;
      onNavigate(copyHashOf(catalogId, screenId));
    }
  };

  // Crop offset for the narrow 176px screenshot strip so the focused entry stays visible.
  const narrowCropTop = useMemo(() => {
    const focusItem = activeBucket.entries.find(e => e.entry.id === currentEntryId) ?? activeBucket.entries[0];
    if (!focusItem?.rect) return 0;
    // Approximate rendered height of a tall portrait screenshot at 358px width (~760px)
    const approxH = 740;
    const center = (focusItem.rect.y + focusItem.rect.h / 2) * approxH;
    return -Math.max(0, Math.round(center - 88));
  }, [activeBucket.entries, currentEntryId]);

  const isSnapshot = catalog?.adapter === 'snapshot';
  const submitDisabled = changedCount === 0 || blockingCount > 0 || confirmBusy;
  const confirmOpen = Boolean(plan);

  const confirmScreenLabel = useMemo(() => {
    if (!plan) return null;
    const changedIds = new Set(plan.changes.map(c => c.entry_id));
    const matchingScreens = screens.filter(s => s.entries.some(e => changedIds.has(e.entry.id)));
    if (matchingScreens.length === 1 && !unscreened.entries.some(e => changedIds.has(e.entry.id))) {
      return matchingScreens[0].label;
    }
    return null;
  }, [plan, screens, unscreened]);

  const screenLinks = (extraClass = '') => (
    <ul className={`cp-screens${extraClass ? ` ${extraClass}` : ''}`}>
      {allNavScreens.map(s => {
        const href = catalogId ? `/${copyHashOf(catalogId, s.id)}` : '#/copy';
        const isCur = s.id === activeBucket.id;
        return (
          <li key={s.id}>
            <a
              href={href}
              aria-current={isCur ? 'page' : undefined}
              onClick={e => {
                if (!plainClick(e) || !catalogId) return;
                e.preventDefault();
                onNavigate(copyHashOf(catalogId, s.id));
              }}
            >
              {s.label}
            </a>
          </li>
        );
      })}
    </ul>
  );

  if (!catalogId || (!loading && !catalog)) {
    return (
      <div className="cp-root">
        <header className="cp-mast">
          <button type="button" className="cp-mast-back" onClick={onBack}>← {t('copy.back')}</button>
          <span className="cp-mast-sep" aria-hidden="true" />
          <p className="cp-mast-title">{t('side.group.copy')}</p>
        </header>
        <header className="cp-mhead">
          <button type="button" className="cp-mast-back" aria-label={t('copy.back')} onClick={onBack}>←</button>
          <p className="cp-mast-title">{t('side.group.copy')}</p>
        </header>
        <main className="cp-empty">
          <p>{loadError ?? t('copy.err.emptyCatalog')}</p>
          {loadError && catalogId && (
            <button type="button" className="btn-secondary" onClick={() => void loadCatalog(catalogId)}>{t('copy.reload')}</button>
          )}
        </main>
      </div>
    );
  }

  const bannerNode = banner ? (() => {
    const safeBannerUrl = safeHttpUrl(banner.url);
    return (
      <aside className={`cp-banner${banner.kind === 'error' ? ' is-error' : ''}`} role={banner.kind === 'error' ? 'alert' : 'status'}>
        <span>{banner.text}</span>
        <span className="cp-banner-actions">
          {safeBannerUrl && <a href={safeBannerUrl} target="_blank" rel="noreferrer">{t('copy.done.prOpen')}</a>}
          {banner.kind === 'error' && banner.saveFailed && (
            <>
              <button type="button" className="cp-link-btn" onClick={() => void retryFailedSaves()}>{t('copy.retrySave')}</button>
              {banner.pendingBack && (
                <button
                  type="button"
                  className="cp-link-btn"
                  onClick={() => {
                    discardFailedEdits();
                    setBanner(null);
                    onBack();
                  }}
                >
                  {t('copy.discardAndBack')}
                </button>
              )}
              {catalogId && (
                <button type="button" className="cp-link-btn" onClick={() => void loadCatalog(catalogId, { discardUnsaved: true })}>
                  {t('copy.discardAndReload')}
                </button>
              )}
            </>
          )}
          {banner.kind === 'error' && !banner.saveFailed && catalogId && (
            <button type="button" className="cp-link-btn" onClick={() => void loadCatalog(catalogId)}>{t('copy.reload')}</button>
          )}
          <button type="button" className="cp-search-close" aria-label={t('action.close')} onClick={() => setBanner(null)}>
            <CloseIcon />
          </button>
        </span>
      </aside>
    );
  })() : null;

  return (
    <div
      className={`cp-root${confirmOpen ? ' is-confirming' : ''}`}
      data-testid="copy-proof"
      data-copy-mode={useSpread ? 'spread' : 'proof'}
    >
      {!loading && catalog && useSpread ? (
        <CopySpreadView
          catalog={catalog}
          activeBucket={activeBucket}
          primaryLocale={primaryLocale}
          secondaryLocale={secondaryLocale}
          drafts={drafts}
          currentEntryId={currentEntryId}
          onSelectEntry={setCurrentEntryId}
          allNavScreens={allNavScreens}
          onStepScreen={stepScreen}
          onBack={() => void handleBack()}
          changedCount={changedCount}
          blockingCount={blockingCount}
          submitDisabled={submitDisabled}
          confirmOpen={confirmOpen}
          onOpenConfirm={() => void openConfirmSheet()}
          onOpenSearch={() => setSearchOpen(true)}
          onEditChange={handleEditChange}
          onEditCommit={handleEditCommit}
          onEditCancel={handleEditCancel}
          onDeleteEdit={(entryId, locale, form) => void deleteEditNow(entryId, locale, form)}
          focusRequestTick={spreadFocusTick}
          bannerNode={bannerNode}
        />
      ) : (
        <>
          <header className="cp-mast">
            <button type="button" className="cp-mast-back" onClick={() => void handleBack()}>← {t('copy.back')}</button>
            <span className="cp-mast-sep" aria-hidden="true" />
            <p className="cp-mast-title">{catalog?.label ?? t('side.group.copy')}</p>
            <span className="cp-mast-space" />
            {secondaryLocale && (
              <button
                type="button"
                className="cp-mast-chip"
                aria-pressed={showEn}
                onClick={() => setShowEn(v => !v)}
              >
                {t('copy.showEn')}
              </button>
            )}
            <span className="cp-mast-count" data-testid="copy-count">
              {changedCount > 0 ? (
                <>
                  <strong className="figures">{changedCount}</strong> {t('copy.changedUnit', { n: changedCount })}
                  {blockingCount > 0 && (
                    <span className="cp-mast-block-hint">{t('copy.blockingHint', { n: blockingCount })}</span>
                  )}
                </>
              ) : t('copy.noChanges')}
            </span>
            <button
              type="button"
              className="cp-mast-primary"
              disabled={submitDisabled}
              onClick={() => void openConfirmSheet()}
            >
              {t(isSnapshot ? 'copy.submit.webhook' : 'copy.submit.pr')}
            </button>
          </header>

          <header className="cp-mhead">
            <button type="button" className="cp-mast-back" aria-label={t('copy.back')} onClick={() => void handleBack()}>←</button>
            <p className="cp-mast-title">{activeBucket.label || catalog?.label || t('side.group.copy')}</p>
            <span className="cp-mast-space" />
            <span className="cp-mast-count">
              {changedCount > 0 ? (
                <><strong className="figures">{changedCount}</strong> {t('copy.changedUnit', { n: changedCount })}</>
              ) : t('copy.noChanges')}
            </span>
          </header>

          {bannerNode}

          {!loading && catalog && (
        <>
          {!isUnscreenedView && activeBucket.shotId && (
            <section className="cp-band" aria-label={t('copy.stage.aria')}>
              <button
                type="button"
                className="cp-band-crop"
                aria-label={t('copy.stage.expandAria')}
                onClick={() => setLightboxOpen(true)}
              >
                <span className="cp-shot" style={{ top: `${narrowCropTop}px` }}>
                  <img
                    src={`/api/copy/shots/${encodeURIComponent(activeBucket.shotId)}`}
                    alt={t('copy.stage.imgAlt', { catalog: catalog.label, screen: activeBucket.label })}
                  />
                  {activeBucket.entries.map(item => {
                    if (!item.rect) return null;
                    const pos = pinPositionForRect(item.rect);
                    const isChanged = changedEntryIds.has(item.entry.id);
                    const isBlocked = blockedEntryIds.has(item.entry.id);
                    const isCurrent = currentEntryId === item.entry.id;
                    return (
                      <span
                        key={item.entry.id}
                        className={`cp-pin${isChanged ? ' is-changed' : ''}${isBlocked ? ' is-blocked' : ''}${isCurrent ? ' is-current' : ''}`}
                        style={{ left: pos.left, top: pos.top }}
                        aria-hidden="true"
                      >
                        {item.ordinal}
                      </span>
                    );
                  })}
                </span>
              </button>
              <div className="cp-band-bar">
                <span className="cp-band-flip">
                  {allNavScreens.length > 1 && (
                    <button type="button" aria-label={t('copy.stage.prevScreen')} onClick={() => stepScreen(-1)}>‹</button>
                  )}
                  <span>{activeBucket.label}</span>
                  {allNavScreens.length > 1 && (
                    <button type="button" aria-label={t('copy.stage.nextScreen')} onClick={() => stepScreen(1)}>›</button>
                  )}
                </span>
                <span className="cp-band-actions">
                  {secondaryLocale && (
                    <button type="button" className="cp-link-btn" aria-pressed={showEn} onClick={() => setShowEn(v => !v)}>
                      {t('copy.showEn')}
                    </button>
                  )}
                  <button type="button" className="cp-link-btn" onClick={() => setLightboxOpen(true)}>
                    {t('copy.stage.expand')}
                  </button>
                </span>
              </div>
            </section>
          )}

          <main className={`cp-proof${isUnscreenedView ? ' is-unscreened' : ''}`}>
            {!isUnscreenedView && activeBucket.shotId && (
              <section className="cp-stage" aria-label={t('copy.stage.aria')}>
                <div className="cp-stage-inner">
                  <div className="cp-shot">
                    <img
                      src={`/api/copy/shots/${encodeURIComponent(activeBucket.shotId)}`}
                      alt={t('copy.stage.imgAlt', { catalog: catalog.label, screen: activeBucket.label })}
                    />
                    {activeBucket.entries.map(item => {
                      if (!item.rect) return null;
                      const pos = pinPositionForRect(item.rect);
                      const isChanged = changedEntryIds.has(item.entry.id);
                      const isBlocked = blockedEntryIds.has(item.entry.id);
                      const isCurrent = currentEntryId === item.entry.id;
                      return (
                        <button
                          key={item.entry.id}
                          type="button"
                          className={`cp-pin${isChanged ? ' is-changed' : ''}${isBlocked ? ' is-blocked' : ''}${isCurrent ? ' is-current' : ''}`}
                          style={{ left: pos.left, top: pos.top }}
                          aria-label={String(item.ordinal)}
                          data-pin-entry={item.entry.id}
                          onClick={() => jumpToEntry(activeBucket.id, item.entry.id)}
                        >
                          {item.ordinal}
                        </button>
                      );
                    })}
                  </div>
                  {screenLinks()}
                </div>
              </section>
            )}

            <section className="cp-ms" aria-label={t('copy.ms.aria')}>
              <div className="cp-ms-col">
                {isUnscreenedView && screens.length > 0 && screenLinks('cp-screens-inline')}
                <header className="cp-ms-head">
                  <h1>{activeBucket.label}</h1>
                  <p>
                    {isUnscreenedView
                      ? t('copy.screen.unscreenedCount', { n: activeBucket.entries.length })
                      : t('copy.screen.count', { n: activeBucket.entries.length })}
                  </p>
                </header>

                {activeBucket.groups.map((groupItems, gIdx) => (
                  <div className="cp-ms-group" key={`${activeBucket.id}-g-${gIdx}`}>
                    {groupItems.map(item => {
                      const { entry, ordinal } = item;
                      const primaryForms = primaryFormsOf(entry, primaryLocale);
                      const isPrimaryMultiPlural = primaryForms.length > 1;
                      const singlePrimaryForm = primaryForms[0];
                      const activeFormForCount = currentEntryId === entry.id && primaryForms.includes(currentForm)
                        ? currentForm
                        : singlePrimaryForm;
                      const activePrimaryDraft = drafts.get(makeChangeKey(entry.id, primaryLocale, activeFormForCount));
                      const activePrimaryBaseline = readDisplayBaseline(entry, primaryLocale, activeFormForCount);
                      const activePrimaryValue = activePrimaryDraft ? activePrimaryDraft.after : activePrimaryBaseline;
                      const readOnly = isEntryReadonly(entry);

                      // Collect all drafts for this entry (primary + secondary/plural)
                      const entryDrafts = [...drafts.values()].filter(d => d.entry_id === entry.id);
                      const isChanged = entryDrafts.length > 0;
                      const isSaving = entryDrafts.some(d => d.saving);
                      const allBlocking: { diag: CopyDiagnostic; locale: string; form: string }[] = [];
                      const allWarnings: CopyDiagnostic[] = [];
                      for (const d of entryDrafts) {
                        for (const b of d.check.blocking) allBlocking.push({ diag: b, locale: d.locale, form: d.form });
                        for (const w of d.check.warnings) allWarnings.push(w);
                      }
                      const isBlocked = allBlocking.length > 0;
                      const isCurrent = currentEntryId === entry.id;
                      const showNotes = isCurrent || isBlocked || allWarnings.length > 0;
                      const hasNoteAbove = activeBucket.entries.some(other => {
                        if (other.ordinal >= ordinal || other.ordinal < ordinal - 4) return false;
                        if (currentEntryId === other.entry.id) return true;
                        for (const d of drafts.values()) {
                          if (d.entry_id === other.entry.id && (d.check.blocking.length > 0 || d.check.warnings.length > 0)) return true;
                        }
                        return false;
                      });
                      const isNearEnd = ordinal > activeBucket.entries.length - 2 && activeBucket.entries.length >= 6 && !hasNoteAbove;
                      const charCount = isCurrent ? countCopyCharsClient(activePrimaryValue, primaryLocale, entry.placeholders) : 0;
                      const maxChars = entry.maxChars?.[primaryLocale];
                      const hasPh = entry.placeholders.length > 0;

                      // Secondary locale rows (when "Show English" is ON)
                      const secondaryText = secondaryLocale ? entry.locales[secondaryLocale] : undefined;
                      const secondaryPlurals = secondaryText?.plural
                        ? PLURAL_CATEGORIES.filter(cat => Boolean(secondaryText.plural?.[cat]))
                        : [];

                      return (
                        <div
                          key={entry.id}
                          className={`cp-line${isChanged ? ' is-changed' : ''}${isBlocked ? ' is-blocked' : ''}${isCurrent ? ' is-current' : ''}`}
                          data-entry-id={entry.id}
                          data-saving={isSaving ? 'true' : undefined}
                        >
                          <span className="cp-line-no" aria-hidden="true">{ordinal}</span>
                          {!isPrimaryMultiPlural ? (
                            (() => {
                              const primaryDraft = drafts.get(makeChangeKey(entry.id, primaryLocale, singlePrimaryForm));
                              const primaryBaseline = readDisplayBaseline(entry, primaryLocale, singlePrimaryForm);
                              const primaryValue = primaryDraft ? primaryDraft.after : primaryBaseline;
                              return (
                                <>
                                  {primaryDraft && (
                                    <span className="cp-was">
                                      <span className="sr-only">{t('copy.wasSr')}</span>
                                      {renderStaticWithPlaceholders(primaryBaseline, entry.placeholders)}
                                    </span>
                                  )}
                                  <EditableCopyLine
                                    value={primaryValue}
                                    placeholders={entry.placeholders}
                                    className="cp-now"
                                    ariaLabel={entry.label}
                                    readOnly={readOnly}
                                    allowMultiline={primaryBaseline.includes('\n')}
                                    focusRef={el => {
                                      if (el) lineRefs.current.set(entry.id, el);
                                      else lineRefs.current.delete(entry.id);
                                    }}
                                    onFocus={() => { setCurrentEntryId(entry.id); setCurrentForm(singlePrimaryForm); }}
                                    onBlur={() => handleEditCommit(entry, primaryLocale, singlePrimaryForm)}
                                    onChange={nextVal => handleEditChange(entry, primaryLocale, singlePrimaryForm, nextVal)}
                                    onCommit={() => handleEditCommit(entry, primaryLocale, singlePrimaryForm)}
                                    onCancel={restoreVal => handleEditCancel(entry, primaryLocale, singlePrimaryForm, restoreVal)}
                                  />
                                </>
                              );
                            })()
                          ) : (
                            <div className="cp-primary-plural-block">
                              {primaryForms.map((form, fIdx) => {
                                const cat = form.slice('plural:'.length);
                                const formDraft = drafts.get(makeChangeKey(entry.id, primaryLocale, form));
                                const formBase = readDisplayBaseline(entry, primaryLocale, form);
                                const formVal = formDraft ? formDraft.after : formBase;
                                return (
                                  <div key={form}>
                                    {formDraft && (
                                      <span className="cp-was">
                                        <span className="sr-only">{t('copy.wasSr')}</span>
                                        {renderStaticWithPlaceholders(formBase, entry.placeholders)}
                                      </span>
                                    )}
                                    <div className="cp-primary-plural-row">
                                      <span className="cp-en-form">{t(`copy.plural.${cat}` as MessageKey)}</span>
                                      <EditableCopyLine
                                        value={formVal}
                                        placeholders={entry.placeholders}
                                        className="cp-now"
                                        ariaLabel={`${entry.label} (${cat})`}
                                        readOnly={readOnly}
                                        allowMultiline={formBase.includes('\n')}
                                        focusRef={fIdx === 0 ? (el => {
                                          if (el) lineRefs.current.set(entry.id, el);
                                          else lineRefs.current.delete(entry.id);
                                        }) : undefined}
                                        onFocus={() => { setCurrentEntryId(entry.id); setCurrentForm(form); }}
                                        onBlur={() => handleEditCommit(entry, primaryLocale, form)}
                                        onChange={nextVal => handleEditChange(entry, primaryLocale, form, nextVal)}
                                        onCommit={() => handleEditCommit(entry, primaryLocale, form)}
                                        onCancel={restoreVal => handleEditCancel(entry, primaryLocale, form, restoreVal)}
                                      />
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          )}

                          {showEn && secondaryLocale && (
                            <div className="cp-en-block" data-testid={`copy-en-${entry.id}`}>
                              {secondaryPlurals.length > 0 ? (
                                secondaryPlurals.map(cat => {
                                  const form = `plural:${cat}`;
                                  const secDraft = drafts.get(makeChangeKey(entry.id, secondaryLocale, form));
                                  const secBase = readDisplayBaseline(entry, secondaryLocale, form);
                                  const secVal = secDraft ? secDraft.after : secBase;
                                  return (
                                    <div key={form}>
                                      {secDraft && (
                                        <span className="cp-was">
                                          <span className="sr-only">{t('copy.wasSr')}</span>
                                          {renderStaticWithPlaceholders(secBase, entry.placeholders)}
                                        </span>
                                      )}
                                      <div className="cp-en-row">
                                        <span className="cp-en-form">{t(`copy.plural.${cat}` as MessageKey)}</span>
                                        <EditableCopyLine
                                          value={secVal}
                                          placeholders={entry.placeholders}
                                          className="cp-en-now"
                                          ariaLabel={`${entry.label} (${secondaryLocale} ${cat})`}
                                          readOnly={readOnly}
                                          allowMultiline={secBase.includes('\n')}
                                          onFocus={() => setCurrentEntryId(entry.id)}
                                          onBlur={() => handleEditCommit(entry, secondaryLocale, form)}
                                          onChange={nextVal => handleEditChange(entry, secondaryLocale, form, nextVal)}
                                          onCommit={() => handleEditCommit(entry, secondaryLocale, form)}
                                          onCancel={restoreVal => handleEditCancel(entry, secondaryLocale, form, restoreVal)}
                                        />
                                      </div>
                                    </div>
                                  );
                                })
                              ) : (
                                (() => {
                                  const secDraft = drafts.get(makeChangeKey(entry.id, secondaryLocale, ''));
                                  const secBase = readDisplayBaseline(entry, secondaryLocale, '');
                                  const secVal = secDraft ? secDraft.after : secBase;
                                  return (
                                    <>
                                      {secDraft && (
                                        <span className="cp-was">
                                          <span className="sr-only">{t('copy.wasSr')}</span>
                                          {renderStaticWithPlaceholders(secBase, entry.placeholders)}
                                        </span>
                                      )}
                                      <EditableCopyLine
                                        value={secVal}
                                        placeholders={entry.placeholders}
                                        className="cp-en-now"
                                        ariaLabel={`${entry.label} (${secondaryLocale})`}
                                        readOnly={readOnly}
                                        allowMultiline={secBase.includes('\n')}
                                        onFocus={() => setCurrentEntryId(entry.id)}
                                        onBlur={() => handleEditCommit(entry, secondaryLocale, '')}
                                        onChange={nextVal => handleEditChange(entry, secondaryLocale, '', nextVal)}
                                        onCommit={() => handleEditCommit(entry, secondaryLocale, '')}
                                        onCancel={restoreVal => handleEditCancel(entry, secondaryLocale, '', restoreVal)}
                                      />
                                    </>
                                  );
                                })()
                              )}
                            </div>
                          )}

                          {showNotes && (
                            <div className={`cp-note-stack${isNearEnd ? ' is-up' : ''}`} data-testid={`copy-margin-${entry.id}`}>
                              {allBlocking.map((b, bIdx) => (
                                <p key={`b-${bIdx}`} className="cp-note is-block" role="alert">
                                  {b.diag.message}
                                  <button
                                    type="button"
                                    className="cp-link-btn"
                                    onClick={() => void deleteEditNow(entry.id, b.locale, b.form)}
                                  >
                                    {t('copy.revert')}
                                  </button>
                                </p>
                              ))}
                              {allWarnings.map((w, wIdx) => (
                                <p key={`w-${wIdx}`} className="cp-note is-warn">{w.message}</p>
                              ))}
                              {isCurrent && readOnly && !isBlocked && (
                                <p className="cp-note is-warn">{t('copy.readonly')}</p>
                              )}
                              {isCurrent && !isBlocked && (
                                <p className="cp-note">
                                  {t('copy.keyLabel')}
                                  <span className="cp-note-key">{entry.label}</span>
                                  <span className="cp-note-meta">
                                    {maxChars !== undefined
                                      ? t('copy.charsLimit', { n: charCount, max: maxChars })
                                      : t('copy.chars', { n: charCount })}
                                  </span>
                                  {hasPh && (
                                    <>
                                      <span className="cp-note-ph">
                                        {entry.placeholders.map(p => p.token).join(' ')}
                                      </span>
                                      <span className="cp-note-hint">{t('copy.charsSampleNote')}</span>
                                    </>
                                  )}
                                  {showEn && secondaryLocale && entry.locales[secondaryLocale]?.implicit_from_key && (
                                    <span className="cp-note-hint">{t('copy.implicitEn')}</span>
                                  )}
                                  {isChanged && !isBlocked && (
                                    <button
                                      type="button"
                                      className="cp-link-btn"
                                      onClick={() => {
                                        for (const d of entryDrafts) void deleteEditNow(d.entry_id, d.locale, d.form);
                                      }}
                                    >
                                      {t('copy.revert')}
                                    </button>
                                  )}
                                </p>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                ))}

                <div className="cp-rule" aria-hidden="true" />
                <p className="cp-ms-foot">
                  {!isUnscreenedView && unscreened.entries.length > 0 && catalogId && (
                    <button
                      type="button"
                      className="cp-foot-btn"
                      onClick={() => onNavigate(copyHashOf(catalogId, '~'))}
                    >
                      <strong>{t('copy.foot.unscreened')}</strong>{' '}
                      {t('copy.foot.unscreenedN', { n: unscreened.entries.length })}
                    </button>
                  )}
                  <button type="button" className="cp-foot-btn" onClick={() => setSearchOpen(true)}>
                    <kbd>/</kbd> {t('copy.foot.findAll', { n: catalog.entries.length })}
                  </button>
                </p>
              </div>
            </section>
          </main>

          <div className="cp-dock">
            {blockingCount > 0 && (
              <p className="cp-dock-block">{t('copy.blockingHint', { n: blockingCount })}</p>
            )}
            <button
              type="button"
              className="cp-dock-primary"
              disabled={submitDisabled}
              onClick={() => void openConfirmSheet()}
            >
              {changedCount > 0
                ? t(isSnapshot ? 'copy.submit.webhookCount' : 'copy.submit.prCount', { n: changedCount })
                : t(isSnapshot ? 'copy.submit.webhook' : 'copy.submit.pr')}
            </button>
          </div>
        </>
          )}
        </>
      )}

      {searchOpen && (
        <CopySearchOverlay
          items={searchItems}
          onSelect={hit => jumpToEntry(hit.screenId, hit.entry.id)}
          onClose={() => setSearchOpen(false)}
        />
      )}

      {lightboxOpen && catalog && activeBucket.shotId && (
        <ShotLightbox
          title={activeBucket.label}
          shotId={activeBucket.shotId}
          alt={t('copy.stage.imgAlt', { catalog: catalog.label, screen: activeBucket.label })}
          entries={activeBucket.entries}
          currentEntryId={currentEntryId}
          changedSet={changedEntryIds}
          blockedSet={blockedEntryIds}
          onPickEntry={id => jumpToEntry(activeBucket.id, id)}
          onClose={() => setLightboxOpen(false)}
        />
      )}

      {plan && catalog && (
        <CopyConfirm
          catalog={catalog}
          plan={plan}
          screenLabel={confirmScreenLabel}
          busy={confirmBusy}
          error={confirmError}
          onCancel={() => { setPlan(null); setConfirmError(null); }}
          onConfirm={() => void handleConfirmSubmit()}
        />
      )}

      {activeConflict && activeConflictView && (
        <ConflictPanel
          conflict={activeConflictView}
          busy={conflictBusy}
          notice={conflictNotice || (activeConflict.reason === 'deleted_upstream' ? t('copy.conflict.deleted') : '')}
          onResolve={(resolution, merged) => void handleResolveConflict(resolution, merged)}
          onClose={() => setConflicts([])}
        />
      )}
    </div>
  );
}
