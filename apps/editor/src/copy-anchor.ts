// Pure coordinate, anchor, background-fill clamping, and screenshot variant resolution helpers
// for Direction B "screen spread" (PR-6b). Zero DOM or Node dependencies.

export const SHOT_ID_RE = /^shot_[0-9a-f]{16}$/;
const SHOT_FILENAME_THEMED_RE = /^([^\\/]+?)@([A-Za-z]{2,3}(?:-[A-Za-z0-9]+)*)-(light|dark)\.(png|jpe?g|webp)$/i;
const SHOT_FILENAME_LOCALE_RE = /^([^\\/]+?)@([A-Za-z]{2,3}(?:-[A-Za-z0-9]+)*)\.(png|jpe?g|webp)$/i;
const ALLOWED_ANCHOR_PROPS = new Set(['rect', 'fill', 'em', 'weight']);
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export type ShotTheme = 'light' | 'dark';

export interface NormalizedRectBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface ShotAnchor {
  rect: [number, number, number, number];
  fill?: [number, number];
  em?: number;
  weight?: number;
}

export interface PixelRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface LivePatchGeometry {
  box: PixelRect;
  sample: PixelRect;
  backgroundSize: string;
  backgroundPosition: string;
  fontSize: number;
  fontWeight: number;
}

export interface ParsedShotName {
  screen: string;
  locale: string;
  theme: ShotTheme | null;
  ext: string;
  filename: string;
}

export interface ShotDescriptor {
  shot_id: string;
  name?: string | null;
  rel_path?: string | null;
}

export interface ShotVariant {
  shot_id: string;
  filename: string | null;
  screen: string | null;
  locale: string | null;
  theme: ShotTheme | null;
}

export interface ShotScreenGroup {
  screenKey: string;
  primaryShotId: string;
  variants: ShotVariant[];
}

export interface SlipPlacement {
  target: PixelRect;
  leader: { left: number; top: number; width: number };
  slip: { left: number; top: number | null; bottom: number | null; placement: 'down' | 'up' };
  visibleInView: boolean;
}

function clamp(n: number, min: number, max: number): number {
  if (!Number.isFinite(n)) return min;
  if (n < min) return min;
  if (n > max) return max;
  return n;
}

function round2(n: number): number {
  const v = Math.round(n * 100) / 100;
  return v === 0 ? 0 : v;
}

function round4(n: number): number {
  const v = Math.round(n * 10000) / 10000;
  return v === 0 ? 0 : v;
}

function isFiniteUnit(n: unknown): n is number {
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1;
}

export function isValidRectTuple(rect: unknown): rect is [number, number, number, number] {
  if (!Array.isArray(rect) || rect.length !== 4) return false;
  const [x, y, w, h] = rect;
  return (
    isFiniteUnit(x) &&
    isFiniteUnit(y) &&
    typeof w === 'number' && Number.isFinite(w) && w > 0 && w <= 1 &&
    typeof h === 'number' && Number.isFinite(h) && h > 0 && h <= 1 &&
    x + w <= 1 + 1e-6 &&
    y + h <= 1 + 1e-6
  );
}

function toRectTuple(raw: unknown): [number, number, number, number] | null {
  if (isValidRectTuple(raw)) {
    return [raw[0], raw[1], raw[2], raw[3]];
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const o = raw as Record<string, unknown>;
    const tuple: unknown = [o.x, o.y, o.w, o.h];
    if (isValidRectTuple(tuple)) return tuple;
  }
  return null;
}

export function isValidShotAnchor(value: unknown): value is ShotAnchor {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const o = value as Record<string, unknown>;
  for (const key of Object.keys(o)) {
    if (!ALLOWED_ANCHOR_PROPS.has(key)) return false;
  }
  if (!isValidRectTuple(o.rect)) return false;
  if (o.fill !== undefined) {
    if (
      !Array.isArray(o.fill) ||
      o.fill.length !== 2 ||
      typeof o.fill[0] !== 'number' || !Number.isFinite(o.fill[0]) || Math.abs(o.fill[0]) > 1 ||
      typeof o.fill[1] !== 'number' || !Number.isFinite(o.fill[1]) || Math.abs(o.fill[1]) > 1
    ) {
      return false;
    }
  }
  if (o.em !== undefined) {
    if (typeof o.em !== 'number' || !Number.isFinite(o.em) || o.em <= 0 || o.em > 200) return false;
  }
  if (o.weight !== undefined) {
    if (typeof o.weight !== 'number' || !Number.isInteger(o.weight) || o.weight < 100 || o.weight > 900) return false;
  }
  return true;
}

function cloneAnchor(a: ShotAnchor): ShotAnchor {
  return {
    rect: [a.rect[0], a.rect[1], a.rect[2], a.rect[3]],
    ...(a.fill !== undefined ? { fill: [a.fill[0], a.fill[1]] } : {}),
    ...(a.em !== undefined ? { em: a.em } : {}),
    ...(a.weight !== undefined ? { weight: a.weight } : {}),
  };
}

/**
 * Safely parses `shot_rect_json` into a clean shot-id keyed map.
 * Ignores malformed entries and prototype-pollution keys without throwing.
 */
export function parseShotRectMap(raw: string | null | undefined): Record<string, ShotAnchor> {
  const out: Record<string, ShotAnchor> = {};
  if (!raw || typeof raw !== 'string') return out;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return out;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return out;
  const rec = parsed as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    if (FORBIDDEN_KEYS.has(key) || !SHOT_ID_RE.test(key)) continue;
    const val = rec[key];
    if (isValidShotAnchor(val)) {
      out[key] = cloneAnchor(val);
    } else {
      const tuple = toRectTuple(val);
      if (tuple) out[key] = { rect: tuple };
    }
  }
  return out;
}

/**
 * Extracts the ShotAnchor for one specific `shotId` from `shot_rect_json` or fallback screenshot ref.
 * Never steals another shot's anchor from a shot-keyed map.
 */
export function extractShotAnchor(
  raw: string | null | undefined,
  shotId: string | null,
  fallback?: { shot_id: string; rect?: NormalizedRectBox | [number, number, number, number] } | null,
): ShotAnchor | null {
  if (!shotId) return null;
  if (raw && typeof raw === 'string') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }
    if (parsed !== null) {
      const direct = toRectTuple(parsed);
      if (direct) {
        if (!fallback || fallback.shot_id === shotId) {
          return { rect: direct };
        }
        return null;
      }
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>;
        if (!FORBIDDEN_KEYS.has(shotId) && Object.prototype.hasOwnProperty.call(rec, shotId)) {
          const hit = rec[shotId];
          if (isValidShotAnchor(hit)) return cloneAnchor(hit);
          const tuple = toRectTuple(hit);
          if (tuple) return { rect: tuple };
        }
        return null;
      }
    }
  }
  if (fallback && fallback.shot_id === shotId && fallback.rect) {
    const tuple = toRectTuple(fallback.rect);
    if (tuple) return { rect: tuple };
  }
  return null;
}

/**
 * Validates and serializes a shot anchor map into canonical JSON accepted by PUT /api/copy/catalogs/:id/meta/:entryId.
 */
export function serializeShotRectMap(map: Record<string, ShotAnchor>): string {
  const keys = Object.keys(map).sort();
  if (keys.length === 0) {
    throw new Error('Shot anchor map must not be empty');
  }
  const clean: Record<string, ShotAnchor> = {};
  for (const key of keys) {
    if (FORBIDDEN_KEYS.has(key) || !SHOT_ID_RE.test(key)) {
      throw new Error(`Invalid shot_id key: ${key}`);
    }
    const anchor = map[key];
    if (!isValidShotAnchor(anchor)) {
      throw new Error(`Invalid shot anchor for ${key}`);
    }
    clean[key] = cloneAnchor(anchor);
  }
  return JSON.stringify(clean);
}

/**
 * Converts a normalized [x, y, w, h] (0..1) rect to clamped display pixel coordinates.
 */
export function normalizedRectToPixels(
  rect: NormalizedRectBox | [number, number, number, number],
  displayWidth: number,
  displayHeight: number,
): PixelRect {
  if (!Number.isFinite(displayWidth) || !Number.isFinite(displayHeight) || displayWidth <= 0 || displayHeight <= 0) {
    return { left: 0, top: 0, width: 0, height: 0 };
  }
  const [nx, ny, nw, nh] = Array.isArray(rect) ? rect : [rect.x, rect.y, rect.w, rect.h];
  const left = clamp(nx * displayWidth, 0, displayWidth);
  const top = clamp(ny * displayHeight, 0, displayHeight);
  const width = clamp(nw * displayWidth, 0, Math.max(0, displayWidth - left));
  const height = clamp(nh * displayHeight, 0, Math.max(0, displayHeight - top));
  return {
    left: round2(left),
    top: round2(top),
    width: round2(width),
    height: round2(height),
  };
}

/**
 * Converts display pixel coordinates back to normalized [x, y, w, h] within [0, 1].
 */
export function pixelsToNormalizedRect(
  px: PixelRect,
  displayWidth: number,
  displayHeight: number,
): [number, number, number, number] {
  if (!Number.isFinite(displayWidth) || !Number.isFinite(displayHeight) || displayWidth <= 0 || displayHeight <= 0) {
    return [0, 0, 0, 0];
  }
  const x = clamp(px.left / displayWidth, 0, 1);
  const y = clamp(px.top / displayHeight, 0, 1);
  const w = clamp(px.width / displayWidth, 0, Math.max(0, 1 - x));
  const h = clamp(px.height / displayHeight, 0, Math.max(0, 1 - y));
  return [round4(x), round4(y), round4(w), round4(h)];
}

/**
 * Computes exact live replacement overlay geometry and background cutout coordinates.
 * Guarantees that the background sample rect `[sample.left, sample.top, sample.width, sample.height]`
 * stays completely inside `[0, displayWidth] x [0, displayHeight]`.
 */
export function computeLivePatchGeometry(
  anchor: ShotAnchor,
  metrics: {
    displayWidth: number;
    displayHeight: number;
    naturalWidth?: number;
    naturalHeight?: number;
  },
): LivePatchGeometry {
  const displayWidth = Math.max(0, metrics.displayWidth);
  const displayHeight = Math.max(0, metrics.displayHeight);
  const box = normalizedRectToPixels(anchor.rect, displayWidth, displayHeight);

  const [nx, ny, nw, nh] = anchor.rect;
  let fillDx: number;
  let fillDy: number;
  if (anchor.fill) {
    fillDx = anchor.fill[0];
    fillDy = anchor.fill[1];
  } else if (nx + nw + 0.04 + nw <= 1) {
    // Default: sample empty strip to the right on the same row
    fillDx = nw + 0.04;
    fillDy = 0;
  } else if (nx - nw - 0.04 >= 0) {
    // Or to the left on the same row
    fillDx = -(nw + 0.04);
    fillDy = 0;
  } else if (ny >= nh) {
    // Or immediately above
    fillDx = 0;
    fillDy = -nh;
  } else {
    fillDx = 0;
    fillDy = nh;
  }

  const rawSampleLeft = (nx + fillDx) * displayWidth;
  const rawSampleTop = (ny + fillDy) * displayHeight;
  const maxSampleLeft = Math.max(0, displayWidth - box.width);
  const maxSampleTop = Math.max(0, displayHeight - box.height);
  const sampleLeft = round2(clamp(rawSampleLeft, 0, maxSampleLeft));
  const sampleTop = round2(clamp(rawSampleTop, 0, maxSampleTop));

  let rawFontSize: number;
  if (anchor.em !== undefined) {
    if (anchor.em < 1) {
      rawFontSize = anchor.em * displayHeight;
    } else if (metrics.naturalWidth && metrics.naturalWidth > 0) {
      rawFontSize = anchor.em * (displayWidth / metrics.naturalWidth);
    } else {
      rawFontSize = anchor.em;
    }
  } else {
    rawFontSize = clamp(box.height * 0.72, 10, 32);
  }
  const maxFitFont = box.height > 0 ? Math.max(10, Math.min(box.height * 0.84, box.height - 4)) : 32;
  const fontSize = round2(clamp(rawFontSize, 10, maxFitFont));
  const fontWeight = anchor.weight ?? 400;

  return {
    box,
    sample: {
      left: sampleLeft,
      top: sampleTop,
      width: box.width,
      height: box.height,
    },
    backgroundSize: `${round2(displayWidth)}px ${round2(displayHeight)}px`,
    backgroundPosition: `${round2(-sampleLeft)}px ${round2(-sampleTop)}px`,
    fontSize,
    fontWeight,
  };
}

function baseNameOnly(raw: string): string {
  const normalized = raw.replace(/\\/g, '/');
  const idx = normalized.lastIndexOf('/');
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

/**
 * Parses `<screen>@<locale>-<theme>.png` (or `<screen>@<locale>.png`) screenshot filenames.
 */
export function parseShotFilename(raw: string | null | undefined): ParsedShotName | null {
  if (!raw || typeof raw !== 'string') return null;
  const filename = baseNameOnly(raw.trim());
  if (!filename) return null;

  const themed = SHOT_FILENAME_THEMED_RE.exec(filename);
  if (themed) {
    return {
      screen: themed[1],
      locale: themed[2],
      theme: themed[3].toLowerCase() as ShotTheme,
      ext: themed[4].toLowerCase(),
      filename,
    };
  }
  const unthemed = SHOT_FILENAME_LOCALE_RE.exec(filename);
  if (unthemed) {
    return {
      screen: unthemed[1],
      locale: unthemed[2],
      theme: null,
      ext: unthemed[3].toLowerCase(),
      filename,
    };
  }
  return null;
}

/**
 * Groups catalog screenshots sharing the same `<screen>` prefix into logical screen groups.
 */
export function groupShotsByScreen(shots: readonly ShotDescriptor[]): ShotScreenGroup[] {
  const byKey = new Map<string, ShotScreenGroup>();
  for (const shot of shots) {
    const rawName = shot.name ?? shot.rel_path ?? null;
    const parsed = parseShotFilename(rawName);
    const variant: ShotVariant = {
      shot_id: shot.shot_id,
      filename: parsed?.filename ?? (rawName ? baseNameOnly(rawName) : null),
      screen: parsed?.screen ?? null,
      locale: parsed?.locale ?? null,
      theme: parsed?.theme ?? null,
    };
    const key = parsed ? `screen:${parsed.screen}` : `shot:${shot.shot_id}`;
    const existing = byKey.get(key);
    if (existing) {
      existing.variants.push(variant);
    } else {
      byKey.set(key, {
        screenKey: key,
        primaryShotId: shot.shot_id,
        variants: [variant],
      });
    }
  }
  return [...byKey.values()];
}

/**
 * Resolves the best matching screenshot variant for `(locale, theme)` with deterministic fallback:
 * 1. Exact locale + exact theme
 * 2. Exact locale + light (or any theme)
 * 3. Primary locale + exact theme
 * 4. Primary locale + any theme
 * 5. Any locale + exact theme
 * 6. First available variant
 */
export function resolveVariantShot(
  variants: readonly ShotVariant[],
  wanted: { locale: string; theme: ShotTheme; primaryLocale?: string },
): ShotVariant | null {
  if (variants.length === 0) return null;
  const targetLocale = wanted.locale.toLowerCase();
  const primaryLocale = (wanted.primaryLocale ?? 'ja').toLowerCase();
  const targetTheme = wanted.theme;

  const locMatch = (v: ShotVariant, loc: string) => (v.locale ?? '').toLowerCase() === loc;

  return (
    variants.find(v => locMatch(v, targetLocale) && v.theme === targetTheme) ??
    variants.find(v => locMatch(v, targetLocale) && v.theme === 'light') ??
    variants.find(v => locMatch(v, targetLocale)) ??
    variants.find(v => locMatch(v, primaryLocale) && v.theme === targetTheme) ??
    variants.find(v => locMatch(v, primaryLocale) && v.theme === 'light') ??
    variants.find(v => locMatch(v, primaryLocale)) ??
    variants.find(v => v.theme === targetTheme) ??
    variants[0]
  );
}

/**
 * Resolves a variant shot given either a `screen` key or any `shot_id` belonging to a screen group.
 */
export function resolveShotForScreen(
  shots: readonly ShotDescriptor[],
  screenKeyOrShotId: string,
  wanted: { locale: string; theme: ShotTheme; primaryLocale?: string },
): ShotVariant | null {
  const groups = groupShotsByScreen(shots);
  const group = groups.find(
    g => g.screenKey === screenKeyOrShotId
      || g.screenKey === `screen:${screenKeyOrShotId}`
      || g.variants.some(v => v.shot_id === screenKeyOrShotId),
  );
  if (!group) return null;
  return resolveVariantShot(group.variants, wanted);
}

/**
 * Computes desktop target outline, leader hairline, and proofing slip placement.
 * Automatically flips the slip upward when the selected copy sits low in the desk,
 * aligning the slip's bottom 1px rule flush with the leader (matching Phase 1C mock B2).
 */
export function computeSlipPlacement(params: {
  viewLeft: number;
  viewTop: number;
  viewWidth: number;
  viewHeight: number;
  deskWidth: number;
  deskHeight: number;
  targetInShot: PixelRect;
  scrollTop: number;
  slipWidth: number;
  slipHeight: number;
  leaderGap?: number;
}): SlipPlacement {
  const {
    viewLeft,
    viewTop,
    viewWidth,
    viewHeight,
    deskWidth,
    deskHeight,
    targetInShot,
    scrollTop,
    slipWidth,
    slipHeight,
  } = params;
  const gap = params.leaderGap ?? 64;
  const border = 1;
  const pad = 2;

  const relTop = targetInShot.top - scrollTop;
  const relBottom = relTop + targetInShot.height;
  const visibleInView = relBottom > 0 && relTop < viewHeight;

  const clampedRelTop = clamp(relTop, 0, Math.max(0, viewHeight - targetInShot.height));
  const tx0 = round2(viewLeft + border + targetInShot.left - pad);
  const ty0 = round2(viewTop + border + clampedRelTop - pad);
  const tw = round2(Math.min(viewWidth - 2 * border, targetInShot.width + pad * 2));
  const th = round2(targetInShot.height + pad * 2);
  const midY = round2(ty0 + th / 2);

  const idealSlipLeft = viewLeft + viewWidth + gap;
  const maxSlipLeft = Math.max(viewLeft + viewWidth + 24, deskWidth - slipWidth - 24);
  const slipLeft = round2(Math.min(idealSlipLeft, maxSlipLeft));

  const opensUpward = (midY - 34 + slipHeight) > (deskHeight - 24);
  const leaderStart = round2(tx0 + tw + 8);
  const leaderEnd = opensUpward ? slipLeft : slipLeft - 12;
  const leaderWidth = round2(Math.max(12, leaderEnd - leaderStart));

  if (opensUpward) {
    const bottom = round2(clamp(deskHeight - midY - 1, 24, Math.max(24, deskHeight - slipHeight - 24)));
    return {
      target: { left: tx0, top: ty0, width: tw, height: th },
      leader: { left: leaderStart, top: midY, width: leaderWidth },
      slip: { left: slipLeft, top: null, bottom, placement: 'up' },
      visibleInView,
    };
  }

  const top = round2(clamp(midY - 34, 24, Math.max(24, deskHeight - slipHeight - 24)));
  return {
    target: { left: tx0, top: ty0, width: tw, height: th },
    leader: { left: leaderStart, top: midY, width: leaderWidth },
    slip: { left: slipLeft, top, bottom: null, placement: 'down' },
    visibleInView,
  };
}

/**
 * Computes scroll offset (<= 0, CSS `top`) for narrow mobile preview so the selected word
 * rests comfortably inside the upper preview window without scrolling past image bounds.
 */
export function computePreviewOffsetY(
  targetTopInShot: number,
  targetHeightInShot: number,
  previewHeight: number,
  shotDisplayHeight: number,
): number {
  if (shotDisplayHeight <= previewHeight) return 0;
  const desiredTopInPreview = Math.min(130, previewHeight * 0.3);
  const rawScroll = targetTopInShot - desiredTopInPreview + targetHeightInShot / 2 - 12;
  const maxScroll = Math.max(0, shotDisplayHeight - previewHeight);
  return round2(-clamp(rawScroll, 0, maxScroll));
}
