import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import { t, type MessageKey } from './i18n';
import {
  computeLivePatchGeometry,
  computePreviewOffsetY,
  computeSlipPlacement,
  extractShotAnchor,
  normalizedRectToPixels,
  resolveVariantShot,
  type LivePatchGeometry,
  type PixelRect,
  type ShotAnchor,
  type ShotTheme,
} from './copy-anchor';
import {
  PLURAL_CATEGORIES,
  findPlaceholderSample,
  isEntryReadonly,
  makeChangeKey,
  primaryFormsOf,
  readDisplayBaseline,
  scanPlaceholders,
  type CopyCatalog,
  type CopyDiagnostic,
  type CopyEntry,
  type CopyPlaceholder,
  type ScreenBucket,
  type ScreenEntry,
} from './copy-client';
import {
  EditableCopyLine,
  renderStaticWithPlaceholders,
  type DraftEdit,
} from './copy-line';
import { demoShots } from './copy-demo';
import './copy-spread.css';

const DESKTOP_SHOT_WIDTH = 440;
const DESKTOP_SLIP_WIDTH = 380;
const NARROW_MEDIA_QUERY = '(max-width: 1023px)';
const EN_INT_PLURAL_RE = /%(?:\d+\$)?(?:hh|h|ll|l|q|L|z|t|j)?[dDiuU]\s+[A-Za-z]{2,}s\b/;

function detectResolvedTheme(): ShotTheme {
  if (typeof document !== 'undefined') {
    const attr = document.documentElement.dataset.theme;
    if (attr === 'dark' || attr === 'light') return attr;
  }
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  return 'light';
}

function useResolvedTheme(): ShotTheme {
  const [theme, setTheme] = useState<ShotTheme>(detectResolvedTheme);

  useEffect(() => {
    const sync = () => setTheme(detectResolvedTheme());
    const mq = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)') : null;
    mq?.addEventListener('change', sync);
    const mo = new MutationObserver(sync);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => {
      mq?.removeEventListener('change', sync);
      mo.disconnect();
    };
  }, []);

  return theme;
}

function detectNarrowViewport(): boolean {
  if (typeof window === 'undefined') return false;
  if (typeof window.matchMedia === 'function') {
    return window.matchMedia(NARROW_MEDIA_QUERY).matches;
  }
  return window.innerWidth < 1024;
}

function useIsNarrowViewport(): boolean {
  const [narrow, setNarrow] = useState<boolean>(detectNarrowViewport);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia(NARROW_MEDIA_QUERY);
    const sync = () => setNarrow(mq.matches);
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, []);

  return narrow;
}

function formatLiveDisplayText(value: string, placeholders: readonly CopyPlaceholder[]): string {
  const { spans } = scanPlaceholders(value);
  if (!spans.length) return value;
  let out = '';
  let cursor = 0;
  for (const span of spans) {
    if (span.start > cursor) out += value.slice(cursor, span.start);
    const sample = findPlaceholderSample(span.placeholder, placeholders);
    out += sample ?? span.placeholder.token;
    cursor = span.end;
  }
  if (cursor < value.length) out += value.slice(cursor);
  return out;
}

function hasMissingEnglishPlural(entry: CopyEntry, enValue: string): boolean {
  const enText = entry.locales.en;
  if (!enText || enText.plural) return false;
  if (!entry.placeholders.some(p => p.type === 'int')) return false;
  return EN_INT_PLURAL_RE.test(enValue);
}

function focusEditableAtEnd(target: HTMLElement) {
  target.focus();
  const sel = window.getSelection();
  if (sel) {
    const range = document.createRange();
    range.selectNodeContents(target);
    range.collapse(false);
    sel.removeAllRanges();
    sel.addRange(range);
  }
}

interface AnchoredSpreadItem {
  item: ScreenEntry;
  anchor: ShotAnchor;
}

export interface CopySpreadViewProps {
  demo?: boolean;
  catalog: CopyCatalog;
  activeBucket: ScreenBucket;
  primaryLocale: string;
  secondaryLocale: string | null;
  drafts: ReadonlyMap<string, DraftEdit>;
  currentEntryId: string | null;
  onSelectEntry: (entryId: string) => void;
  allNavScreens: readonly { id: string; label: string }[];
  onStepScreen: (delta: number) => void;
  onBack: () => void;
  changedCount: number;
  blockingCount: number;
  submitDisabled: boolean;
  confirmOpen: boolean;
  onOpenConfirm: () => void;
  onOpenSearch: () => void;
  onEditChange: (entry: CopyEntry, locale: string, form: string, nextValue: string) => void;
  onEditCommit: (entry: CopyEntry, locale: string, form: string) => void;
  onEditCancel: (entry: CopyEntry, locale: string, form: string, restoreValue: string) => void;
  onDeleteEdit: (entryId: string, locale: string, form: string) => void;
  focusRequestTick: number;
  bannerNode: ReactNode;
}

export default function CopySpreadView({
  demo,
  catalog,
  activeBucket,
  primaryLocale,
  secondaryLocale,
  drafts,
  currentEntryId,
  onSelectEntry,
  allNavScreens,
  onStepScreen,
  onBack,
  changedCount,
  blockingCount,
  submitDisabled,
  onOpenConfirm,
  onOpenSearch,
  onEditChange,
  onEditCommit,
  onEditCancel,
  onDeleteEdit,
  focusRequestTick,
  bannerNode,
}: CopySpreadViewProps) {
  const appTheme = useResolvedTheme();
  const [previewTheme, setPreviewTheme] = useState<ShotTheme>();
  const resolvedTheme = previewTheme ?? appTheme;
  const isNarrow = useIsNarrowViewport();
  const [activeLang, setActiveLang] = useState<string>(primaryLocale);
  const [shotNatural, setShotNatural] = useState<{ shotId: string; width: number; height: number } | null>(null);
  const [shotLoadFailed, setShotLoadFailed] = useState<boolean>(false);
  const [deskSize, setDeskSize] = useState<{ width: number; height: number }>({ width: 1440, height: 840 });
  const [slipHeight, setSlipHeight] = useState<number>(220);
  const [scrollTop, setScrollTop] = useState<number>(0);
  const [previewSize, setPreviewSize] = useState<{ width: number; height: number }>({ width: 390, height: 420 });

  const deskRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<HTMLDivElement | null>(null);
  const slipRef = useRef<HTMLElement | null>(null);
  const previewRef = useRef<HTMLElement | null>(null);
  const shotImgRef = useRef<HTMLImageElement | null>(null);
  const primaryFieldRef = useRef<HTMLSpanElement | null>(null);
  const secondaryFieldRef = useRef<HTMLSpanElement | null>(null);
  const hotspotRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const unanchoredRowRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const unanchoredPrimaryRefs = useRef<Map<string, HTMLSpanElement>>(new Map());
  const unanchoredSecondaryRefs = useRef<Map<string, HTMLSpanElement>>(new Map());
  const pendingFocusFieldRef = useRef<'primary' | 'secondary' | null>(null);
  const lastFocusTickRef = useRef<number>(focusRequestTick);

  // Reset language to primaryLocale when switching catalogs
  useEffect(() => {
    setActiveLang(primaryLocale);
  }, [catalog.catalog_id, primaryLocale]);

  // Resolve active screenshot for current (activeLang, resolvedTheme)
  const resolvedShot = useMemo(() => {
    const variants = activeBucket.shotVariants.length > 0
      ? activeBucket.shotVariants
      : (activeBucket.shotId
        ? [{ shot_id: activeBucket.shotId, filename: null, screen: null, locale: null, theme: null }]
        : []);
    return resolveVariantShot(variants, {
      locale: activeLang,
      theme: resolvedTheme,
      primaryLocale,
    });
  }, [activeBucket.shotId, activeBucket.shotVariants, activeLang, resolvedTheme, primaryLocale]);

  const activeShotId = resolvedShot?.shot_id ?? activeBucket.shotId ?? '';
  const demoShot = demo ? demoShots.get(activeShotId) : undefined;
  const shotUrl = demo ? demoShot?.url : activeShotId ? `/api/copy/shots/${encodeURIComponent(activeShotId)}` : '';

  // Reset image failure state whenever activeShotId or shotUrl changes
  useEffect(() => {
    setShotLoadFailed(false);
  }, [activeShotId, shotUrl]);

  // Partition bucket entries cleanly into items anchored on activeShotId vs unanchored/other-variant-only items
  const { anchoredItems, unanchoredItems } = useMemo(() => {
    if (shotLoadFailed) {
      return {
        anchoredItems: [] as AnchoredSpreadItem[],
        unanchoredItems: [...activeBucket.entries],
      };
    }
    const anchored: AnchoredSpreadItem[] = [];
    const unanchored: ScreenEntry[] = [];
    for (const item of activeBucket.entries) {
      const anchor = extractShotAnchor(
        item.meta?.shot_rect_json,
        activeShotId,
        item.entry.screenshot,
      );
      if (anchor) {
        anchored.push({ item, anchor });
      } else {
        unanchored.push(item);
      }
    }
    // Sort anchored items top-to-bottom, left-to-right for deterministic reading and Tab order
    anchored.sort((a, b) => {
      const dy = a.anchor.rect[1] - b.anchor.rect[1];
      if (Math.abs(dy) > 0.004) return dy;
      const dx = a.anchor.rect[0] - b.anchor.rect[0];
      if (dx !== 0) return dx;
      return a.item.ordinal - b.item.ordinal;
    });
    return { anchoredItems: anchored, unanchoredItems: unanchored };
  }, [activeBucket.entries, activeShotId, shotLoadFailed]);

  const bucketEntryIds = useMemo(
    () => new Set(activeBucket.entries.map(e => e.entry.id)),
    [activeBucket.entries],
  );

  // Never silently overwrite currentEntryId when it exists in activeBucket (even if unanchored on activeShotId).
  // Only auto-select when currentEntryId is null or outside the active bucket.
  const selectedEntryId: string | null = useMemo(() => {
    if (currentEntryId && bucketEntryIds.has(currentEntryId)) {
      return currentEntryId;
    }
    return anchoredItems[0]?.item.entry.id ?? unanchoredItems[0]?.entry.id ?? null;
  }, [currentEntryId, bucketEntryIds, anchoredItems, unanchoredItems]);

  const selectedAnchored: AnchoredSpreadItem | null = useMemo(() => {
    if (!selectedEntryId) return null;
    return anchoredItems.find(a => a.item.entry.id === selectedEntryId) ?? null;
  }, [anchoredItems, selectedEntryId]);

  const selectedUnanchored: ScreenEntry | null = useMemo(() => {
    if (!selectedEntryId || selectedAnchored) return null;
    return unanchoredItems.find(u => u.entry.id === selectedEntryId) ?? null;
  }, [unanchoredItems, selectedEntryId, selectedAnchored]);

  const selectedIndex = selectedAnchored
    ? anchoredItems.findIndex(a => a.item.entry.id === selectedAnchored.item.entry.id)
    : -1;

  // Keep refs fresh for event handlers and tick-driven focus without adding activeLang to effect deps
  const activeLangRef = useRef(activeLang);
  activeLangRef.current = activeLang;
  const secondaryLocaleRef = useRef(secondaryLocale);
  secondaryLocaleRef.current = secondaryLocale;
  const selectedEntryIdRef = useRef(selectedEntryId);
  selectedEntryIdRef.current = selectedEntryId;
  const selectedAnchoredRef = useRef(selectedAnchored);
  selectedAnchoredRef.current = selectedAnchored;

  // Keep parent currentEntryId aligned ONLY when missing or outside the current bucket
  useEffect(() => {
    if (selectedEntryId && selectedEntryId !== currentEntryId) {
      onSelectEntry(selectedEntryId);
    }
  }, [selectedEntryId, currentEntryId, onSelectEntry]);

  // Read natural image size (or detect already-broken image) when shot or viewport layout changes
  useEffect(() => {
    if (shotLoadFailed || !shotUrl) return;
    const img = shotImgRef.current;
    if (!img || !img.complete) return;
    if (img.naturalWidth > 0 && img.naturalHeight > 0) {
      setShotNatural({ shotId: activeShotId, width: img.naturalWidth, height: img.naturalHeight });
    } else {
      setShotLoadFailed(true);
      setShotNatural(null);
    }
  }, [activeShotId, shotUrl, isNarrow, shotLoadFailed]);

  const handleImgLoad = useCallback((img: HTMLImageElement) => {
    if (img.naturalWidth > 0 && img.naturalHeight > 0) {
      setShotLoadFailed(false);
      setShotNatural({ shotId: activeShotId, width: img.naturalWidth, height: img.naturalHeight });
    } else {
      setShotLoadFailed(true);
      setShotNatural(null);
    }
  }, [activeShotId]);

  const handleImgError = useCallback(() => {
    setShotLoadFailed(true);
    setShotNatural(null);
  }, []);

  const naturalWidth = !shotLoadFailed && shotNatural?.shotId === activeShotId ? shotNatural.width : 0;
  const naturalHeight = !shotLoadFailed && shotNatural?.shotId === activeShotId ? shotNatural.height : 0;
  const desktopShotHeight = naturalWidth > 0 ? Math.round((DESKTOP_SHOT_WIDTH * naturalHeight / naturalWidth) * 100) / 100 : 0;
  const mobileShotWidth = previewSize.width;
  const mobileShotHeight = naturalWidth > 0 ? Math.round((mobileShotWidth * naturalHeight / naturalWidth) * 100) / 100 : 0;
  const slipMounted = Boolean(!isNarrow && selectedAnchored && desktopShotHeight > 0);

  // Observe desk, slip (including initial mount when desktopShotHeight becomes > 0), and mobile preview dimensions
  useLayoutEffect(() => {
    const updateSizes = () => {
      if (deskRef.current) {
        const r = deskRef.current.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) {
          setDeskSize(prev => (Math.abs(prev.width - r.width) < 1 && Math.abs(prev.height - r.height) < 1
            ? prev
            : { width: r.width, height: r.height }));
        }
      }
      if (slipRef.current) {
        const r = slipRef.current.getBoundingClientRect();
        if (r.height > 0) {
          setSlipHeight(prev => (Math.abs(prev - r.height) < 1 ? prev : r.height));
        }
      }
      if (previewRef.current) {
        const r = previewRef.current.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) {
          setPreviewSize(prev => (Math.abs(prev.width - r.width) < 1 && Math.abs(prev.height - r.height) < 1
            ? prev
            : { width: r.width, height: r.height }));
        }
      }
    };
    updateSizes();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updateSizes) : null;
    if (ro) {
      if (deskRef.current) ro.observe(deskRef.current);
      if (slipRef.current) ro.observe(slipRef.current);
      if (previewRef.current) ro.observe(previewRef.current);
    }
    window.addEventListener('resize', updateSizes);
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', updateSizes);
    };
  }, [selectedEntryId, drafts, isNarrow, slipMounted, activeShotId, shotLoadFailed]);

  // Desk geometry (matches Phase 1C B1/B2 at 1440x900: viewLeft=300, viewTop=24, viewW=442, viewH=792, slipLeft=806)
  const viewWidth = DESKTOP_SHOT_WIDTH + 2;
  const viewTop = 24;
  const viewHeight = Math.max(320, Math.min(demo && desktopShotHeight ? desktopShotHeight + 2 : 792, Math.floor(deskSize.height - 48)));
  const leaderGap = deskSize.width >= 1200 ? 64 : 40;
  const viewLeft = deskSize.width >= 1400
    ? 300
    : Math.max(24, Math.min(300, Math.round((deskSize.width - (viewWidth + leaderGap + DESKTOP_SLIP_WIDTH)) * 0.52)));

  // Auto-scroll desktop screenshot view when selected anchored entry changes
  useEffect(() => {
    const viewEl = viewRef.current;
    if (!viewEl || !selectedAnchored || desktopShotHeight <= 0) return;
    const rectPx = normalizedRectToPixels(selectedAnchored.anchor.rect, DESKTOP_SHOT_WIDTH, desktopShotHeight);
    const pad = 48;
    const currentTop = viewEl.scrollTop;
    const maxScroll = Math.max(0, desktopShotHeight - viewHeight);
    let nextScroll = currentTop;
    if (rectPx.top < currentTop + pad) {
      nextScroll = Math.max(0, rectPx.top - pad);
    } else if (rectPx.top + rectPx.height > currentTop + viewHeight - pad) {
      nextScroll = Math.min(maxScroll, rectPx.top + rectPx.height - viewHeight + pad);
    }
    if (Math.abs(nextScroll - currentTop) > 1) {
      viewEl.scrollTop = nextScroll;
      setScrollTop(nextScroll);
    }
  }, [selectedEntryId, selectedAnchored, desktopShotHeight, viewHeight, activeShotId, isNarrow]);

  // Scroll selected unanchored entry into view when selected
  useEffect(() => {
    if (!selectedUnanchored) return;
    unanchoredRowRefs.current.get(selectedUnanchored.entry.id)?.scrollIntoView({ block: 'nearest' });
  }, [selectedUnanchored]);

  // Focus either the active proofing slip/sheet field (for anchored entries) or the unanchored row field
  const focusEntryField = useCallback((entryId: string | null, which: 'primary' | 'secondary'): boolean => {
    if (!entryId) return false;
    if (selectedAnchoredRef.current?.item.entry.id === entryId) {
      const target = which === 'secondary'
        ? secondaryFieldRef.current ?? primaryFieldRef.current
        : primaryFieldRef.current;
      if (target) {
        focusEditableAtEnd(target);
        return true;
      }
      return false;
    }
    const row = unanchoredRowRefs.current.get(entryId);
    row?.scrollIntoView({ block: 'nearest' });
    const target = which === 'secondary'
      ? unanchoredSecondaryRefs.current.get(entryId) ?? unanchoredPrimaryRefs.current.get(entryId)
      : unanchoredPrimaryRefs.current.get(entryId);
    if (target) {
      focusEditableAtEnd(target);
      return true;
    }
    return false;
  }, []);

  useEffect(() => {
    const which = pendingFocusFieldRef.current;
    if (!which || !selectedEntryId) return;
    if (focusEntryField(selectedEntryId, which)) {
      pendingFocusFieldRef.current = null;
    }
  }, [selectedEntryId, slipMounted, isNarrow, shotLoadFailed, focusEntryField]);

  // Only move focus when focusRequestTick actually increments (never when toggling activeLang)
  useEffect(() => {
    if (focusRequestTick > 0 && focusRequestTick !== lastFocusTickRef.current) {
      lastFocusTickRef.current = focusRequestTick;
      const which = activeLangRef.current === secondaryLocaleRef.current ? 'secondary' : 'primary';
      const targetId = selectedEntryIdRef.current;
      if (targetId && !focusEntryField(targetId, which)) {
        pendingFocusFieldRef.current = which;
      }
    }
  }, [focusRequestTick, focusEntryField]);

  const selectAndFocus = useCallback((entryId: string, which?: 'primary' | 'secondary') => {
    const desired = which ?? (activeLangRef.current === secondaryLocaleRef.current ? 'secondary' : 'primary');
    if (entryId === selectedEntryIdRef.current) {
      if (!focusEntryField(entryId, desired)) {
        pendingFocusFieldRef.current = desired;
      }
    } else {
      pendingFocusFieldRef.current = desired;
      onSelectEntry(entryId);
    }
  }, [focusEntryField, onSelectEntry]);

  const stepEntry = useCallback((delta: number, which?: 'primary' | 'secondary') => {
    if (anchoredItems.length <= 1 || selectedIndex < 0) return;
    const nextIdx = (selectedIndex + delta + anchoredItems.length) % anchoredItems.length;
    selectAndFocus(anchoredItems[nextIdx].item.entry.id, which);
  }, [anchoredItems, selectedIndex, selectAndFocus]);

  // Non-wrapping Tab / Shift+Tab inside proofing slip fields:
  // - Steps between anchored entries while preserving primary/secondary field choice
  // - Never calls preventDefault() at the first item (Shift+Tab) or last item (Tab) so keyboard users
  //   naturally escape to hotspots, slip buttons, corner find, unanchored rows, and the masthead (WCAG 2.1.2).
  const handleFieldTabKey = useCallback((
    e: ReactKeyboardEvent<HTMLSpanElement>,
    entry: CopyEntry,
    locale: string,
    form: string,
    which: 'primary' | 'secondary',
    subIndex = 0,
    subCount = 1,
  ) => {
    if (e.nativeEvent.isComposing || e.key !== 'Tab' || e.metaKey || e.ctrlKey || e.altKey) return;
    if (selectedIndex < 0 || anchoredItems.length <= 1) return;
    if (e.shiftKey) {
      if (subIndex > 0) return;
      if (selectedIndex <= 0) return;
      e.preventDefault();
      onEditCommit(entry, locale, form);
      selectAndFocus(anchoredItems[selectedIndex - 1].item.entry.id, which);
    } else {
      if (subIndex < subCount - 1) return;
      if (selectedIndex >= anchoredItems.length - 1) return;
      e.preventDefault();
      onEditCommit(entry, locale, form);
      selectAndFocus(anchoredItems[selectedIndex + 1].item.entry.id, which);
    }
  }, [anchoredItems, selectedIndex, onEditCommit, selectAndFocus]);

  // Selected anchored entry state & diagnostics
  const selectedEntry = selectedAnchored?.item.entry ?? null;
  const selectedDrafts = useMemo(() => {
    if (!selectedEntry) return [] as DraftEdit[];
    return [...drafts.values()].filter(d => d.entry_id === selectedEntry.id);
  }, [drafts, selectedEntry]);

  const selectedBlocking = useMemo(() => {
    const out: { diag: CopyDiagnostic; locale: string; form: string }[] = [];
    for (const d of selectedDrafts) {
      for (const b of d.check.blocking) out.push({ diag: b, locale: d.locale, form: d.form });
    }
    return out;
  }, [selectedDrafts]);

  const selectedWarnings = useMemo(() => {
    const out: CopyDiagnostic[] = [];
    for (const d of selectedDrafts) {
      for (const w of d.check.warnings) out.push(w);
    }
    return out;
  }, [selectedDrafts]);

  const selectedIsBlocked = selectedBlocking.length > 0;

  // Screen-scoped changed count for bottom-left corner summary
  const screenChangedCount = useMemo(() => {
    const screenEntryIds = new Set(activeBucket.entries.map(e => e.entry.id));
    let count = 0;
    for (const d of drafts.values()) {
      if (screenEntryIds.has(d.entry_id)) count += 1;
    }
    return count;
  }, [activeBucket.entries, drafts]);

  // Compute desktop target, leader, and slip placement
  const desktopPlacement = useMemo(() => {
    if (!selectedAnchored || desktopShotHeight <= 0) return null;
    const targetInShot = normalizedRectToPixels(selectedAnchored.anchor.rect, DESKTOP_SHOT_WIDTH, desktopShotHeight);
    return computeSlipPlacement({
      viewLeft,
      viewTop,
      viewWidth,
      viewHeight,
      deskWidth: deskSize.width,
      deskHeight: deskSize.height,
      targetInShot,
      scrollTop,
      slipWidth: DESKTOP_SLIP_WIDTH,
      slipHeight,
      leaderGap,
    });
  }, [selectedAnchored, desktopShotHeight, viewLeft, viewTop, viewWidth, viewHeight, deskSize.width, deskSize.height, scrollTop, slipHeight, leaderGap]);

  // Compute mobile preview offset and target box
  const mobilePreviewState = useMemo(() => {
    if (!selectedAnchored || mobileShotHeight <= 0) return { offsetY: 0, target: null as PixelRect | null };
    const rectPx = normalizedRectToPixels(selectedAnchored.anchor.rect, mobileShotWidth, mobileShotHeight);
    const offsetY = computePreviewOffsetY(rectPx.top, rectPx.height, previewSize.height, mobileShotHeight);
    const pad = 2;
    return {
      offsetY,
      target: {
        left: Math.max(0, rectPx.left - pad),
        top: rectPx.top + offsetY - pad,
        width: Math.min(mobileShotWidth, rectPx.width + pad * 2),
        height: rectPx.height + pad * 2,
      },
    };
  }, [selectedAnchored, mobileShotWidth, mobileShotHeight, previewSize.height]);

  const isSnapshot = catalog.adapter === 'snapshot';

  // Build live replacement patches for a given display size
  const renderLivePatches = (displayWidth: number, displayHeight: number) => {
    if (displayWidth <= 0 || displayHeight <= 0 || !shotUrl) return null;
    return anchoredItems.map(({ item, anchor }) => {
      const forms = primaryFormsOf(item.entry, activeLang);
      const form = forms[0];
      const draft = drafts.get(makeChangeKey(item.entry.id, activeLang, form));
      if (!draft) return null;
      const geom: LivePatchGeometry = computeLivePatchGeometry(anchor, {
        displayWidth,
        displayHeight,
        naturalWidth: naturalWidth || undefined,
        naturalHeight: naturalHeight || undefined,
      });
      const isSelected = item.entry.id === selectedEntryId;
      const isBlocked = draft.check.blocking.length > 0;
      const liveText = formatLiveDisplayText(draft.after, item.entry.placeholders);
      return (
        <div
          key={`patch-${item.entry.id}`}
          className={`cs-patch${!isSelected ? ' is-applied' : ''}${isBlocked ? ' is-blocked' : ''}`}
          data-testid={`spread-patch-${item.entry.id}`}
          data-entry-id={item.entry.id}
          data-sample-left={geom.sample.left}
          data-sample-top={geom.sample.top}
          data-sample-width={geom.sample.width}
          data-sample-height={geom.sample.height}
          data-display-width={displayWidth}
          data-display-height={displayHeight}
          style={{
            left: `${geom.box.left}px`,
            top: `${geom.box.top}px`,
            width: `${geom.box.width}px`,
            height: `${geom.box.height}px`,
            backgroundImage: `url("${shotUrl}")`,
            backgroundSize: geom.backgroundSize,
            backgroundPosition: geom.backgroundPosition,
          }}
        >
          <span
            className="cs-patch-text"
            style={{
              fontSize: `${geom.fontSize}px`,
              fontWeight: geom.fontWeight,
              color: demoShot?.ink,
            }}
          >
            {liveText}
          </span>
        </div>
      );
    });
  };

  const renderHotspots = (displayWidth: number, displayHeight: number) => {
    if (displayWidth <= 0 || displayHeight <= 0) return null;
    return anchoredItems.map(({ item, anchor }, idx) => {
      const px = normalizedRectToPixels(anchor.rect, displayWidth, displayHeight);
      const forms = primaryFormsOf(item.entry, activeLang);
      const form = forms[0];
      const draft = drafts.get(makeChangeKey(item.entry.id, activeLang, form));
      const labelText = formatLiveDisplayText(
        draft ? draft.after : readDisplayBaseline(item.entry, activeLang, form),
        item.entry.placeholders,
      ) || item.entry.label;
      return (
        <button
          key={`spot-${item.entry.id}`}
          ref={el => {
            if (el) hotspotRefs.current.set(item.entry.id, el);
            else hotspotRefs.current.delete(item.entry.id);
          }}
          type="button"
          className="cs-hotspot"
          data-testid={`spread-hotspot-${item.entry.id}`}
          data-entry-id={item.entry.id}
          aria-label={t('copy.spread.wordSelectAria', { text: labelText })}
          aria-current={item.entry.id === selectedEntryId ? 'true' : undefined}
          style={{
            left: `${px.left}px`,
            top: `${px.top}px`,
            width: `${Math.max(16, px.width)}px`,
            height: `${Math.max(16, px.height)}px`,
          }}
          onClick={() => selectAndFocus(item.entry.id)}
          onKeyDown={e => {
            if (e.key === 'ArrowDown' && idx < anchoredItems.length - 1) {
              e.preventDefault();
              hotspotRefs.current.get(anchoredItems[idx + 1].item.entry.id)?.focus();
            } else if (e.key === 'ArrowUp' && idx > 0) {
              e.preventDefault();
              hotspotRefs.current.get(anchoredItems[idx - 1].item.entry.id)?.focus();
            }
          }}
        />
      );
    });
  };

  // Shared slip body (rendered exclusively in desktop .cs-slip OR mobile .cs-sheet)
  const renderSlipFields = () => {
    if (!selectedEntry) return null;
    const readOnly = isEntryReadonly(selectedEntry);
    const primaryForms = primaryFormsOf(selectedEntry, primaryLocale);
    const isPrimaryMultiPlural = primaryForms.length > 1;
    const singlePrimaryForm = primaryForms[0];
    const secondaryText = secondaryLocale ? selectedEntry.locales[secondaryLocale] : undefined;
    const secondaryPlurals = secondaryText?.plural
      ? PLURAL_CATEGORIES.filter(cat => Boolean(secondaryText.plural?.[cat]))
      : [];

    const primaryFieldSetter = (el: HTMLSpanElement | null) => {
      primaryFieldRef.current = el;
    };
    const secondaryFieldSetter = (el: HTMLSpanElement | null) => {
      secondaryFieldRef.current = el;
    };

    const enForm = secondaryLocale ? primaryFormsOf(selectedEntry, secondaryLocale)[0] : '';
    const enDraft = secondaryLocale ? drafts.get(makeChangeKey(selectedEntry.id, secondaryLocale, enForm)) : undefined;
    const enCurrentVal = secondaryLocale
      ? (enDraft ? enDraft.after : readDisplayBaseline(selectedEntry, secondaryLocale, enForm))
      : '';
    const showEnPluralMissing = secondaryLocale === 'en' && hasMissingEnglishPlural(selectedEntry, enCurrentVal);

    return (
      <>
        {!isPrimaryMultiPlural ? (() => {
          const pDraft = drafts.get(makeChangeKey(selectedEntry.id, primaryLocale, singlePrimaryForm));
          const pBase = readDisplayBaseline(selectedEntry, primaryLocale, singlePrimaryForm);
          const pVal = pDraft ? pDraft.after : pBase;
          return (
            <>
              <EditableCopyLine
                key={`slip:${selectedEntry.id}:${primaryLocale}:${singlePrimaryForm}`}
                value={pVal}
                placeholders={selectedEntry.placeholders}
                className="cs-slip-ja"
                ariaLabel={selectedEntry.label}
                readOnly={readOnly}
                allowMultiline={pBase.includes('\n')}
                focusRef={primaryFieldSetter}
                onFocus={() => {}}
                onBlur={() => onEditCommit(selectedEntry, primaryLocale, singlePrimaryForm)}
                onChange={nextVal => onEditChange(selectedEntry, primaryLocale, singlePrimaryForm, nextVal)}
                onCommit={() => onEditCommit(selectedEntry, primaryLocale, singlePrimaryForm)}
                onCancel={restoreVal => onEditCancel(selectedEntry, primaryLocale, singlePrimaryForm, restoreVal)}
                onKeyDownExtra={e => handleFieldTabKey(e, selectedEntry, primaryLocale, singlePrimaryForm, 'primary')}
              />
              {pDraft && (
                <span className="cs-slip-was">
                  <span className="sr-only">{t('copy.wasSr')}</span>
                  {renderStaticWithPlaceholders(pBase, selectedEntry.placeholders)}
                </span>
              )}
            </>
          );
        })() : (
          primaryForms.map((form, fIdx) => {
            const cat = form.slice('plural:'.length);
            const pDraft = drafts.get(makeChangeKey(selectedEntry.id, primaryLocale, form));
            const pBase = readDisplayBaseline(selectedEntry, primaryLocale, form);
            const pVal = pDraft ? pDraft.after : pBase;
            return (
              <div key={form}>
                <div className="cs-slip-plural-row">
                  <span className="cp-en-form">{t(`copy.plural.${cat}` as MessageKey)}</span>
                  <EditableCopyLine
                    key={`slip:${selectedEntry.id}:${primaryLocale}:${form}`}
                    value={pVal}
                    placeholders={selectedEntry.placeholders}
                    className="cs-slip-ja"
                    ariaLabel={`${selectedEntry.label} (${cat})`}
                    readOnly={readOnly}
                    allowMultiline={pBase.includes('\n')}
                    focusRef={fIdx === 0 ? primaryFieldSetter : undefined}
                    onFocus={() => {}}
                    onBlur={() => onEditCommit(selectedEntry, primaryLocale, form)}
                    onChange={nextVal => onEditChange(selectedEntry, primaryLocale, form, nextVal)}
                    onCommit={() => onEditCommit(selectedEntry, primaryLocale, form)}
                    onCancel={restoreVal => onEditCancel(selectedEntry, primaryLocale, form, restoreVal)}
                    onKeyDownExtra={e => handleFieldTabKey(e, selectedEntry, primaryLocale, form, 'primary', fIdx, primaryForms.length)}
                  />
                </div>
                {pDraft && (
                  <span className="cs-slip-was">
                    <span className="sr-only">{t('copy.wasSr')}</span>
                    {renderStaticWithPlaceholders(pBase, selectedEntry.placeholders)}
                  </span>
                )}
              </div>
            );
          })
        )}

        {secondaryLocale && (
          <>
            <span className="cs-slip-label">{t('copy.enLabel')}</span>
            {secondaryPlurals.length > 0 ? (
              secondaryPlurals.map((cat, idx) => {
                const form = `plural:${cat}`;
                const sDraft = drafts.get(makeChangeKey(selectedEntry.id, secondaryLocale, form));
                const sBase = readDisplayBaseline(selectedEntry, secondaryLocale, form);
                const sVal = sDraft ? sDraft.after : sBase;
                return (
                  <div key={form}>
                    <div className="cs-slip-plural-row">
                      <span className="cp-en-form">{t(`copy.plural.${cat}` as MessageKey)}</span>
                      <EditableCopyLine
                        key={`slip:${selectedEntry.id}:${secondaryLocale}:${form}`}
                        value={sVal}
                        placeholders={selectedEntry.placeholders}
                        className="cs-slip-en"
                        ariaLabel={`${selectedEntry.label} (${secondaryLocale} ${cat})`}
                        readOnly={readOnly}
                        allowMultiline={sBase.includes('\n')}
                        focusRef={idx === 0 ? secondaryFieldSetter : undefined}
                        onFocus={() => {}}
                        onBlur={() => onEditCommit(selectedEntry, secondaryLocale, form)}
                        onChange={nextVal => onEditChange(selectedEntry, secondaryLocale, form, nextVal)}
                        onCommit={() => onEditCommit(selectedEntry, secondaryLocale, form)}
                        onCancel={restoreVal => onEditCancel(selectedEntry, secondaryLocale, form, restoreVal)}
                        onKeyDownExtra={e => handleFieldTabKey(e, selectedEntry, secondaryLocale, form, 'secondary', idx, secondaryPlurals.length)}
                      />
                    </div>
                    {sDraft && (
                      <span className="cs-slip-was">
                        <span className="sr-only">{t('copy.wasSr')}</span>
                        {renderStaticWithPlaceholders(sBase, selectedEntry.placeholders)}
                      </span>
                    )}
                  </div>
                );
              })
            ) : (() => {
              const sDraft = drafts.get(makeChangeKey(selectedEntry.id, secondaryLocale, ''));
              const sBase = readDisplayBaseline(selectedEntry, secondaryLocale, '');
              const sVal = sDraft ? sDraft.after : sBase;
              return (
                <>
                  <EditableCopyLine
                    key={`slip:${selectedEntry.id}:${secondaryLocale}:`}
                    value={sVal}
                    placeholders={selectedEntry.placeholders}
                    className="cs-slip-en"
                    ariaLabel={`${selectedEntry.label} (${secondaryLocale})`}
                    readOnly={readOnly}
                    allowMultiline={sBase.includes('\n')}
                    focusRef={secondaryFieldSetter}
                    onFocus={() => {}}
                    onBlur={() => onEditCommit(selectedEntry, secondaryLocale, '')}
                    onChange={nextVal => onEditChange(selectedEntry, secondaryLocale, '', nextVal)}
                    onCommit={() => onEditCommit(selectedEntry, secondaryLocale, '')}
                    onCancel={restoreVal => onEditCancel(selectedEntry, secondaryLocale, '', restoreVal)}
                    onKeyDownExtra={e => handleFieldTabKey(e, selectedEntry, secondaryLocale, '', 'secondary')}
                  />
                  {sDraft && (
                    <span className="cs-slip-was">
                      <span className="sr-only">{t('copy.wasSr')}</span>
                      {renderStaticWithPlaceholders(sBase, selectedEntry.placeholders)}
                    </span>
                  )}
                </>
              );
            })()}
            {secondaryText?.implicit_from_key && (
              <span className="cs-slip-hint-sub">{t('copy.implicitEn')}</span>
            )}
          </>
        )}

        {selectedBlocking.map((b, bIdx) => (
          <p key={`b-${bIdx}`} className="cs-slip-note is-block" role="alert">
            {b.diag.message}
            <button
              type="button"
              className="cp-link-btn"
              onClick={() => onDeleteEdit(selectedEntry.id, b.locale, b.form)}
            >
              {t('copy.revert')}
            </button>
          </p>
        ))}

        {selectedWarnings.map((w, wIdx) => (
          <p key={`w-${wIdx}`} className="cs-slip-note is-warn">{w.message}</p>
        ))}

        {showEnPluralMissing && (
          <p className="cs-slip-note is-warn">{t('copy.spread.enPluralNote')}</p>
        )}

        {readOnly && !selectedIsBlocked && (
          <p className="cs-slip-note is-warn">{t('copy.readonly')}</p>
        )}

        {selectedDrafts.length > 0 && !selectedIsBlocked && (
          <p className="cs-slip-revert-row">
            <button
              type="button"
              className="cp-link-btn"
              onClick={() => {
                for (const d of selectedDrafts) onDeleteEdit(d.entry_id, d.locale, d.form);
              }}
            >
              {t('copy.revert')}
            </button>
          </p>
        )}
      </>
    );
  };

  // Quiet single-column manuscript fallback for entries in the current screen bucket
  // that lack an anchor on activeShotId (rect unset, or anchored only on another variant).
  // Renders nothing when unanchoredItems.length === 0 so B1-B4 visuals remain untouched.
  const renderUnanchoredSection = () => {
    if (unanchoredItems.length === 0) return null;
    return (
      <section
        className="cs-unanchored"
        data-testid="spread-unanchored"
        aria-label={t('copy.spread.otherHeading')}
      >
        <div className="cs-unanchored-inner">
          <div className="cs-unanchored-rule" aria-hidden="true" />
          <h2 className="cs-unanchored-head">{t('copy.spread.otherHeading')}</h2>
          <div className="cs-unanchored-list">
            {unanchoredItems.map(item => {
              const { entry } = item;
              const readOnly = isEntryReadonly(entry);
              const primaryForms = primaryFormsOf(entry, primaryLocale);
              const isPrimaryMultiPlural = primaryForms.length > 1;
              const singlePrimaryForm = primaryForms[0];
              const secondaryText = secondaryLocale ? entry.locales[secondaryLocale] : undefined;
              const secondaryPlurals = secondaryText?.plural
                ? PLURAL_CATEGORIES.filter(cat => Boolean(secondaryText.plural?.[cat]))
                : [];

              const entryDrafts = [...drafts.values()].filter(d => d.entry_id === entry.id);
              const isChanged = entryDrafts.length > 0;
              const entryBlocking: { diag: CopyDiagnostic; locale: string; form: string }[] = [];
              const entryWarnings: CopyDiagnostic[] = [];
              for (const d of entryDrafts) {
                for (const b of d.check.blocking) entryBlocking.push({ diag: b, locale: d.locale, form: d.form });
                for (const w of d.check.warnings) entryWarnings.push(w);
              }
              const isBlocked = entryBlocking.length > 0;
              const isCurrent = selectedEntryId === entry.id;

              const enForm = secondaryLocale ? primaryFormsOf(entry, secondaryLocale)[0] : '';
              const enDraft = secondaryLocale ? drafts.get(makeChangeKey(entry.id, secondaryLocale, enForm)) : undefined;
              const enCurrentVal = secondaryLocale
                ? (enDraft ? enDraft.after : readDisplayBaseline(entry, secondaryLocale, enForm))
                : '';
              const showEnPluralMissing = secondaryLocale === 'en' && hasMissingEnglishPlural(entry, enCurrentVal);

              const setPrimaryRef = (el: HTMLSpanElement | null) => {
                if (el) unanchoredPrimaryRefs.current.set(entry.id, el);
                else unanchoredPrimaryRefs.current.delete(entry.id);
              };
              const setSecondaryRef = (el: HTMLSpanElement | null) => {
                if (el) unanchoredSecondaryRefs.current.set(entry.id, el);
                else unanchoredSecondaryRefs.current.delete(entry.id);
              };

              return (
                <div
                  key={entry.id}
                  ref={el => {
                    if (el) unanchoredRowRefs.current.set(entry.id, el);
                    else unanchoredRowRefs.current.delete(entry.id);
                  }}
                  className={`cs-unanchored-item${isChanged ? ' is-changed' : ''}${isBlocked ? ' is-blocked' : ''}${isCurrent ? ' is-current' : ''}`}
                  data-testid={`spread-unanchored-${entry.id}`}
                  data-entry-id={entry.id}
                  data-selected={isCurrent ? 'true' : undefined}
                >
                  {!isPrimaryMultiPlural ? (() => {
                    const pDraft = drafts.get(makeChangeKey(entry.id, primaryLocale, singlePrimaryForm));
                    const pBase = readDisplayBaseline(entry, primaryLocale, singlePrimaryForm);
                    const pVal = pDraft ? pDraft.after : pBase;
                    return (
                      <>
                        {pDraft && (
                          <span className="cs-slip-was">
                            <span className="sr-only">{t('copy.wasSr')}</span>
                            {renderStaticWithPlaceholders(pBase, entry.placeholders)}
                          </span>
                        )}
                        <EditableCopyLine
                          key={`unanchored:${entry.id}:${primaryLocale}:${singlePrimaryForm}`}
                          value={pVal}
                          placeholders={entry.placeholders}
                          className={`cs-unanchored-ja${pDraft ? ' is-changed' : ''}`}
                          ariaLabel={entry.label}
                          readOnly={readOnly}
                          allowMultiline={pBase.includes('\n')}
                          focusRef={setPrimaryRef}
                          onFocus={() => onSelectEntry(entry.id)}
                          onBlur={() => onEditCommit(entry, primaryLocale, singlePrimaryForm)}
                          onChange={nextVal => onEditChange(entry, primaryLocale, singlePrimaryForm, nextVal)}
                          onCommit={() => onEditCommit(entry, primaryLocale, singlePrimaryForm)}
                          onCancel={restoreVal => onEditCancel(entry, primaryLocale, singlePrimaryForm, restoreVal)}
                        />
                      </>
                    );
                  })() : (
                    primaryForms.map((form, fIdx) => {
                      const cat = form.slice('plural:'.length);
                      const pDraft = drafts.get(makeChangeKey(entry.id, primaryLocale, form));
                      const pBase = readDisplayBaseline(entry, primaryLocale, form);
                      const pVal = pDraft ? pDraft.after : pBase;
                      return (
                        <div key={form}>
                          {pDraft && (
                            <span className="cs-slip-was">
                              <span className="sr-only">{t('copy.wasSr')}</span>
                              {renderStaticWithPlaceholders(pBase, entry.placeholders)}
                            </span>
                          )}
                          <div className="cs-slip-plural-row">
                            <span className="cp-en-form">{t(`copy.plural.${cat}` as MessageKey)}</span>
                            <EditableCopyLine
                              key={`unanchored:${entry.id}:${primaryLocale}:${form}`}
                              value={pVal}
                              placeholders={entry.placeholders}
                              className={`cs-unanchored-ja${pDraft ? ' is-changed' : ''}`}
                              ariaLabel={`${entry.label} (${cat})`}
                              readOnly={readOnly}
                              allowMultiline={pBase.includes('\n')}
                              focusRef={fIdx === 0 ? setPrimaryRef : undefined}
                              onFocus={() => onSelectEntry(entry.id)}
                              onBlur={() => onEditCommit(entry, primaryLocale, form)}
                              onChange={nextVal => onEditChange(entry, primaryLocale, form, nextVal)}
                              onCommit={() => onEditCommit(entry, primaryLocale, form)}
                              onCancel={restoreVal => onEditCancel(entry, primaryLocale, form, restoreVal)}
                            />
                          </div>
                        </div>
                      );
                    })
                  )}

                  {secondaryLocale && (
                    <div className="cs-unanchored-sec">
                      <span className="cs-slip-label">{t('copy.enLabel')}</span>
                      {secondaryPlurals.length > 0 ? (
                        secondaryPlurals.map((cat, idx) => {
                          const form = `plural:${cat}`;
                          const sDraft = drafts.get(makeChangeKey(entry.id, secondaryLocale, form));
                          const sBase = readDisplayBaseline(entry, secondaryLocale, form);
                          const sVal = sDraft ? sDraft.after : sBase;
                          return (
                            <div key={form}>
                              {sDraft && (
                                <span className="cs-slip-was">
                                  <span className="sr-only">{t('copy.wasSr')}</span>
                                  {renderStaticWithPlaceholders(sBase, entry.placeholders)}
                                </span>
                              )}
                              <div className="cs-slip-plural-row">
                                <span className="cp-en-form">{t(`copy.plural.${cat}` as MessageKey)}</span>
                                <EditableCopyLine
                                  key={`unanchored:${entry.id}:${secondaryLocale}:${form}`}
                                  value={sVal}
                                  placeholders={entry.placeholders}
                                  className={`cs-unanchored-en${sDraft ? ' is-changed' : ''}`}
                                  ariaLabel={`${entry.label} (${secondaryLocale} ${cat})`}
                                  readOnly={readOnly}
                                  allowMultiline={sBase.includes('\n')}
                                  focusRef={idx === 0 ? setSecondaryRef : undefined}
                                  onFocus={() => onSelectEntry(entry.id)}
                                  onBlur={() => onEditCommit(entry, secondaryLocale, form)}
                                  onChange={nextVal => onEditChange(entry, secondaryLocale, form, nextVal)}
                                  onCommit={() => onEditCommit(entry, secondaryLocale, form)}
                                  onCancel={restoreVal => onEditCancel(entry, secondaryLocale, form, restoreVal)}
                                />
                              </div>
                            </div>
                          );
                        })
                      ) : (() => {
                        const sDraft = drafts.get(makeChangeKey(entry.id, secondaryLocale, ''));
                        const sBase = readDisplayBaseline(entry, secondaryLocale, '');
                        const sVal = sDraft ? sDraft.after : sBase;
                        return (
                          <>
                            {sDraft && (
                              <span className="cs-slip-was">
                                <span className="sr-only">{t('copy.wasSr')}</span>
                                {renderStaticWithPlaceholders(sBase, entry.placeholders)}
                              </span>
                            )}
                            <EditableCopyLine
                              key={`unanchored:${entry.id}:${secondaryLocale}:`}
                              value={sVal}
                              placeholders={entry.placeholders}
                              className={`cs-unanchored-en${sDraft ? ' is-changed' : ''}`}
                              ariaLabel={`${entry.label} (${secondaryLocale})`}
                              readOnly={readOnly}
                              allowMultiline={sBase.includes('\n')}
                              focusRef={setSecondaryRef}
                              onFocus={() => onSelectEntry(entry.id)}
                              onBlur={() => onEditCommit(entry, secondaryLocale, '')}
                              onChange={nextVal => onEditChange(entry, secondaryLocale, '', nextVal)}
                              onCommit={() => onEditCommit(entry, secondaryLocale, '')}
                              onCancel={restoreVal => onEditCancel(entry, secondaryLocale, '', restoreVal)}
                            />
                          </>
                        );
                      })()}
                      {secondaryText?.implicit_from_key && (
                        <span className="cs-slip-hint-sub">{t('copy.implicitEn')}</span>
                      )}
                    </div>
                  )}

                  {entryBlocking.map((b, bIdx) => (
                    <p key={`b-${bIdx}`} className="cs-slip-note is-block" role="alert">
                      {b.diag.message}
                      <button
                        type="button"
                        className="cp-link-btn"
                        onClick={() => onDeleteEdit(entry.id, b.locale, b.form)}
                      >
                        {t('copy.revert')}
                      </button>
                    </p>
                  ))}

                  {entryWarnings.map((w, wIdx) => (
                    <p key={`w-${wIdx}`} className="cs-slip-note is-warn">{w.message}</p>
                  ))}

                  {showEnPluralMissing && (
                    <p className="cs-slip-note is-warn">{t('copy.spread.enPluralNote')}</p>
                  )}

                  {readOnly && !isBlocked && (
                    <p className="cs-slip-note is-warn">{t('copy.readonly')}</p>
                  )}

                  {isChanged && !isBlocked && (
                    <p className="cs-slip-revert-row">
                      <button
                        type="button"
                        className="cp-link-btn"
                        onClick={() => {
                          for (const d of entryDrafts) onDeleteEdit(d.entry_id, d.locale, d.form);
                        }}
                      >
                        {t('copy.revert')}
                      </button>
                    </p>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </section>
    );
  };

  const languageControl = secondaryLocale && (
    <div className="cs-mast-seg" role="group" aria-label={t('copy.spread.langGroup')} data-testid="spread-lang-seg">
      <button
        type="button"
        aria-pressed={activeLang === primaryLocale}
        onClick={() => setActiveLang(primaryLocale)}
      >
        {primaryLocale === 'ja' ? t('copy.spread.langJa') : primaryLocale}
      </button>
      <button
        type="button"
        aria-pressed={activeLang === secondaryLocale}
        onClick={() => setActiveLang(secondaryLocale)}
      >
        {secondaryLocale === 'en' ? t('copy.spread.langEn') : secondaryLocale}
      </button>
    </div>
  );
  const canFlipScreen = allNavScreens.length > 1;
  const canStepEntry = anchoredItems.length > 1;

  return (
    <>
      {demo ? (
        <header className="cp-mast cs-demo titlebar is-lead">
          <button type="button" className="cp-mast-back" aria-label={t('copy.back')} onClick={onBack}>←</button>
          <div className="cp-mast-space">
            <h1 className="cp-mast-title titlebar-title">{catalog.label}</h1>
            <span className="cp-mast-count">{t('copy.demo.note')}</span>
          </div>
          {languageControl}
          <div className="cs-mast-seg" role="group" aria-label={t('settings.theme.title')}>
            {(['light', 'dark'] as const).map(theme => (
              <button type="button" key={theme} aria-pressed={resolvedTheme === theme} onClick={() => setPreviewTheme(theme)}>
                {t(theme === 'light' ? 'settings.theme.light' : 'settings.theme.dark')}
              </button>
            ))}
          </div>
        </header>
      ) : <>
      <header className="cp-mast titlebar is-lead">
        <button type="button" className="cp-mast-back" onClick={onBack}>← {t('copy.back')}</button>
        <span className="cp-mast-sep" aria-hidden="true" />
        <h1 className="cp-mast-title titlebar-title">{catalog.label}</h1>
        <span className="cs-mast-flip" data-testid="spread-screen-flip">
          <button
            type="button"
            aria-label={t('copy.stage.prevScreen')}
            disabled={!canFlipScreen}
            onClick={() => onStepScreen(-1)}
          >
            ‹
          </button>
          <span className="cs-mast-flip-label">{activeBucket.label}</span>
          <button
            type="button"
            aria-label={t('copy.stage.nextScreen')}
            disabled={!canFlipScreen}
            onClick={() => onStepScreen(1)}
          >
            ›
          </button>
        </span>
        <span className="cp-mast-space" />
        {languageControl}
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
          onClick={onOpenConfirm}
        >
          {t(isSnapshot ? 'copy.submit.webhook' : 'copy.submit.pr')}
        </button>
      </header>

      <header className="cp-mhead titlebar is-lead">
        <button type="button" className="cp-mast-back" aria-label={t('copy.back')} onClick={onBack}>←</button>
        <p className="cp-mast-title titlebar-title">{catalog.label}</p>
        <span className="cs-mast-flip">
          <button
            type="button"
            aria-label={t('copy.stage.prevScreen')}
            disabled={!canFlipScreen}
            onClick={() => onStepScreen(-1)}
          >
            ‹
          </button>
          <span className="cs-mast-flip-label">{activeBucket.label}</span>
          <button
            type="button"
            aria-label={t('copy.stage.nextScreen')}
            disabled={!canFlipScreen}
            onClick={() => onStepScreen(1)}
          >
            ›
          </button>
        </span>
        <span className="cp-mast-space" />
        <span className="cp-mast-count">
          {changedCount > 0 ? (
            <><strong className="figures">{changedCount}</strong> {t('copy.changedUnit', { n: changedCount })}</>
          ) : t('copy.noChanges')}
        </span>
      </header>

      </>}
      {bannerNode}

      {/* Exclusive mount: render desktop spread OR mobile spread (never both simultaneously) */}
      {!isNarrow ? (
        <main className="cs-main" data-shot-id={activeShotId}>
          {shotLoadFailed ? (
            <div className="cs-shot-fallback" data-testid="spread-shot-fallback">
              <p className="cs-shot-fallback-note" role="status">
                {t('copy.spread.shotLoadFailed')}
              </p>
            </div>
          ) : (
            <div className="cs-desk" ref={deskRef} data-testid="copy-spread-desk" data-shot-id={activeShotId}>
              <div
                ref={viewRef}
                className="cs-view"
                style={{
                  left: `${viewLeft}px`,
                  top: `${viewTop}px`,
                  width: `${viewWidth}px`,
                  height: `${viewHeight}px`,
                }}
                onScroll={e => setScrollTop(e.currentTarget.scrollTop)}
              >
                <div className="cs-shot-canvas">
                  {shotUrl && (
                    <img
                      key={shotUrl}
                      ref={shotImgRef}
                      className="cs-shot-img"
                      src={shotUrl}
                      alt={t('copy.stage.imgAlt', { catalog: catalog.label, screen: activeBucket.label })}
                      onLoad={e => handleImgLoad(e.currentTarget)}
                      onError={handleImgError}
                    />
                  )}
                  {renderLivePatches(DESKTOP_SHOT_WIDTH, desktopShotHeight)}
                  {renderHotspots(DESKTOP_SHOT_WIDTH, desktopShotHeight)}
                </div>
              </div>

              {desktopPlacement && selectedEntry && (
                <>
                  {desktopPlacement.visibleInView && (
                    <>
                      <span
                        className={`cs-target${selectedIsBlocked ? ' is-blocked' : ''}`}
                        data-testid="spread-target"
                        style={{
                          left: `${desktopPlacement.target.left}px`,
                          top: `${desktopPlacement.target.top}px`,
                          width: `${desktopPlacement.target.width}px`,
                          height: `${desktopPlacement.target.height}px`,
                        }}
                        aria-hidden="true"
                      />
                      <span
                        className="cs-leader"
                        data-testid="spread-leader"
                        style={{
                          left: `${desktopPlacement.leader.left}px`,
                          top: `${desktopPlacement.leader.top}px`,
                          width: `${desktopPlacement.leader.width}px`,
                        }}
                        aria-hidden="true"
                      />
                    </>
                  )}

                  <section
                    ref={slipRef}
                    className="cs-slip"
                    data-testid="spread-slip"
                    data-entry-id={selectedEntry.id}
                    data-placement={desktopPlacement.slip.placement}
                    aria-label={t('copy.spread.slipAria')}
                    style={{
                      left: `${desktopPlacement.slip.left}px`,
                      ...(desktopPlacement.slip.top !== null ? { top: `${desktopPlacement.slip.top}px` } : {}),
                      ...(desktopPlacement.slip.bottom !== null ? { bottom: `${desktopPlacement.slip.bottom}px` } : {}),
                    }}
                  >
                    {renderSlipFields()}
                    <div className="cs-slip-nav-rule" aria-hidden="true" />
                    <div className="cs-slip-nav">
                      <button
                        type="button"
                        className="cs-nav-btn"
                        disabled={!canStepEntry}
                        onClick={() => stepEntry(-1)}
                      >
                        ‹ {t('copy.spread.prevEntry')}
                      </button>
                      <span className="cs-nav-hint">
                        <kbd>Tab</kbd> {t('copy.spread.tabHint')}
                      </span>
                      <button
                        type="button"
                        className="cs-nav-btn"
                        disabled={!canStepEntry}
                        onClick={() => stepEntry(1)}
                      >
                        {t('copy.spread.nextEntry')} ›
                      </button>
                    </div>
                  </section>
                </>
              )}

              <div className="cs-corner" data-testid="spread-corner">
                <strong>
                  {screenChangedCount > 0
                    ? t('copy.spread.screenChanged', { n: screenChangedCount })
                    : t('copy.spread.screenUnchanged')}
                </strong>
                <button type="button" className="cs-corner-find" onClick={onOpenSearch}>
                  <kbd>/</kbd> {t('copy.spread.findShort')}
                </button>
              </div>
            </div>
          )}

          {renderUnanchoredSection()}
        </main>
      ) : (
        <main className="cs-mobile" data-testid="copy-spread-mobile" data-shot-id={activeShotId}>
          {shotLoadFailed ? (
            <div className="cs-shot-fallback" data-testid="spread-shot-fallback">
              <p className="cs-shot-fallback-note" role="status">
                {t('copy.spread.shotLoadFailed')}
              </p>
            </div>
          ) : (
            <section className="cs-preview" ref={previewRef} aria-label={t('copy.stage.aria')}>
              <div className="cs-preview-stage" style={{ top: `${mobilePreviewState.offsetY}px` }}>
                {shotUrl && (
                  <img
                    key={shotUrl}
                    ref={shotImgRef}
                    className="cs-shot-img"
                    src={shotUrl}
                    alt={t('copy.stage.imgAlt', { catalog: catalog.label, screen: activeBucket.label })}
                    onLoad={e => handleImgLoad(e.currentTarget)}
                    onError={handleImgError}
                  />
                )}
                {renderLivePatches(mobileShotWidth, mobileShotHeight)}
                {renderHotspots(mobileShotWidth, mobileShotHeight)}
              </div>
              {mobilePreviewState.target && (
                <span
                  className={`cs-target${selectedIsBlocked ? ' is-blocked' : ''}`}
                  style={{
                    left: `${mobilePreviewState.target.left}px`,
                    top: `${mobilePreviewState.target.top}px`,
                    width: `${mobilePreviewState.target.width}px`,
                    height: `${mobilePreviewState.target.height}px`,
                  }}
                  aria-hidden="true"
                />
              )}
            </section>
          )}

          {selectedEntry && (
            <section className="cs-sheet" data-testid="spread-sheet" data-entry-id={selectedEntry.id} aria-label={t('copy.spread.slipAria')}>
              {renderSlipFields()}
              <div className="cs-sheet-nav">
                <button
                  type="button"
                  className="cs-nav-btn"
                  disabled={!canStepEntry}
                  onClick={() => stepEntry(-1)}
                >
                  ‹ {t('copy.spread.prevEntry')}
                </button>
                <button
                  type="button"
                  className="cs-nav-btn"
                  disabled={!canStepEntry}
                  onClick={() => stepEntry(1)}
                >
                  {t('copy.spread.nextEntry')} ›
                </button>
              </div>
            </section>
          )}

          {renderUnanchoredSection()}
        </main>
      )}

      {!demo && <div className="cp-dock">
        {blockingCount > 0 && (
          <p className="cp-dock-block">{t('copy.blockingHint', { n: blockingCount })}</p>
        )}
        <button
          type="button"
          className="cp-dock-primary"
          disabled={submitDisabled}
          onClick={onOpenConfirm}
        >
          {changedCount > 0
            ? t(isSnapshot ? 'copy.submit.webhookCount' : 'copy.submit.prCount', { n: changedCount })
            : t(isSnapshot ? 'copy.submit.webhook' : 'copy.submit.pr')}
        </button>
      </div>}
    </>
  );
}
