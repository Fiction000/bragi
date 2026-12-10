'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { initialWindowBounds, isValidWorkArea, clamp, MINIMUM, FALLBACK_WORK_AREA } = require('./window-chrome.cjs');

const WINDOW_BOUNDS_FILE = 'window-bounds.json';
const DEFAULT_DEBOUNCE_MS = 250;

function parseWindowBounds(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const { x, y, width, height } = raw;
  if (
    typeof x !== 'number' || !Number.isFinite(x) ||
    typeof y !== 'number' || !Number.isFinite(y) ||
    typeof width !== 'number' || !Number.isFinite(width) ||
    typeof height !== 'number' || !Number.isFinite(height)
  ) return null;
  const rounded = {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.round(width),
    height: Math.round(height),
  };
  if (rounded.width <= 0 || rounded.height <= 0) return null;
  return rounded;
}

function fitsWithinWorkArea(bounds, area) {
  return (
    bounds.x >= area.x &&
    bounds.y >= area.y &&
    bounds.x + bounds.width <= area.x + area.width &&
    bounds.y + bounds.height <= area.y + area.height
  );
}

function intersectionArea(a, b) {
  const left = Math.max(a.x, b.x);
  const top = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  return right > left && bottom > top ? (right - left) * (bottom - top) : 0;
}

function chooseTargetWorkArea(bounds, workAreas, fallbackArea) {
  let best = null;
  let bestOverlap = 0;
  for (const area of workAreas) {
    const overlap = intersectionArea(bounds, area);
    if (overlap > bestOverlap) {
      bestOverlap = overlap;
      best = area;
    }
  }
  return best ?? fallbackArea;
}

function clampedCentredBounds(bounds, area) {
  const maxWidth = Math.floor(area.width);
  const maxHeight = Math.floor(area.height);
  const minWidth = Math.min(MINIMUM.width, maxWidth);
  const minHeight = Math.min(MINIMUM.height, maxHeight);
  const width = clamp(bounds.width, minWidth, maxWidth);
  const height = clamp(bounds.height, minHeight, maxHeight);
  return {
    width,
    height,
    x: Math.round(area.x) + Math.round((maxWidth - width) / 2),
    y: Math.round(area.y) + Math.round((maxHeight - height) / 2),
    minWidth,
    minHeight,
  };
}

// Resolves launch bounds: valid saved bounds that fit cleanly inside a connected display's workArea are preserved verbatim;
// off-screen, clipped, or oversized saved bounds are clamped to the target workArea and recentered; missing or corrupted
// saved bounds fall back to the adaptive first-launch default.
function resolveWindowBounds({ savedBounds = null, activeWorkArea = FALLBACK_WORK_AREA, workAreas = [] } = {}) {
  const fallback = isValidWorkArea(activeWorkArea) ? activeWorkArea : FALLBACK_WORK_AREA;
  const validAreas = Array.isArray(workAreas) ? workAreas.filter(isValidWorkArea) : [];
  const candidates = validAreas.length > 0 ? validAreas : [fallback];

  const parsed = parseWindowBounds(savedBounds);
  if (!parsed) return initialWindowBounds(fallback);

  const containing = candidates.find(area => fitsWithinWorkArea(parsed, area));
  if (containing) {
    const minWidth = Math.min(MINIMUM.width, Math.floor(containing.width));
    const minHeight = Math.min(MINIMUM.height, Math.floor(containing.height));
    if (parsed.width >= minWidth && parsed.height >= minHeight) {
      return {
        width: parsed.width,
        height: parsed.height,
        x: parsed.x,
        y: parsed.y,
        minWidth,
        minHeight,
      };
    }
    return clampedCentredBounds(parsed, containing);
  }

  const target = chooseTargetWorkArea(parsed, candidates, fallback);
  return clampedCentredBounds(parsed, target);
}

// Read-only boundary: never creates directories or files on miss or parse error.
function readWindowBounds(file) {
  try {
    return parseWindowBounds(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch {
    return null;
  }
}

function writeWindowBounds(file, bounds) {
  const parsed = parseWindowBounds(bounds);
  if (!parsed) return false;
  const dir = path.dirname(file);
  const temp = path.join(dir, `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(temp, JSON.stringify(parsed) + '\n', { flag: 'wx' });
    fs.renameSync(temp, file);
    return true;
  } catch {
    try { fs.rmSync(temp, { force: true }); } catch { /* ignore cleanup failure */ }
    return false;
  }
}

const boundsEqual = (a, b) => Boolean(a && b) && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;

function readNormalBounds(win) {
  if (!win || win.isDestroyed?.() || win.isMinimized?.() || win.isFullScreen?.()) return null;
  const raw = typeof win.getNormalBounds === 'function' ? win.getNormalBounds() : win.getBounds?.();
  return parseWindowBounds(raw);
}

function trackWindowBounds(win, { file, initialBounds = null, debounceMs = DEFAULT_DEBOUNCE_MS, write = writeWindowBounds } = {}) {
  let timer = null;
  let lastPersisted = parseWindowBounds(initialBounds);
  let pending = null;

  const cancel = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const flush = () => {
    cancel();
    const live = readNormalBounds(win);
    const next = live ?? pending;
    pending = null;
    if (!next || boundsEqual(next, lastPersisted)) return false;
    if (write(file, next)) {
      lastPersisted = next;
      return true;
    }
    return false;
  };

  const schedule = () => {
    const current = readNormalBounds(win);
    if (!current) return;
    if (boundsEqual(current, lastPersisted)) {
      pending = null;
      cancel();
      return;
    }
    pending = current;
    cancel();
    timer = setTimeout(() => {
      timer = null;
      flush();
    }, debounceMs);
    timer.unref?.();
  };

  win.on('resize', schedule);
  win.on('move', schedule);
  win.on('close', flush);
  win.on('closed', cancel);

  return { flush, cancel };
}

module.exports = {
  WINDOW_BOUNDS_FILE,
  DEFAULT_DEBOUNCE_MS,
  parseWindowBounds,
  fitsWithinWorkArea,
  resolveWindowBounds,
  readWindowBounds,
  writeWindowBounds,
  trackWindowBounds,
};
