'use strict';

// The editor's top bar is a 60px obsidian masthead that doubles as the macOS title bar: the window frame is hidden
// and the traffic lights sit inside the bar, vertically centred (60px bar, 16px lights: y = 22).
const TRAFFIC_LIGHTS = { x: 16, y: 22 };

const DEFAULT_RATIO = { width: 0.86, height: 0.82 };
const DEFAULT_MIN = { width: 960, height: 640 };
const DEFAULT_MAX = { width: 1540, height: 1020 };
const MINIMUM = { width: 780, height: 580 };
const FALLBACK_WORK_AREA = { x: 0, y: 0, width: 1440, height: 900 };

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

function isValidWorkArea(area) {
  return (
    area !== null &&
    typeof area === 'object' &&
    !Array.isArray(area) &&
    typeof area.x === 'number' && Number.isFinite(area.x) &&
    typeof area.y === 'number' && Number.isFinite(area.y) &&
    typeof area.width === 'number' && Number.isFinite(area.width) && area.width >= 1 &&
    typeof area.height === 'number' && Number.isFinite(area.height) && area.height >= 1
  );
}

function windowChrome(platform) {
  return platform === 'darwin' ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { ...TRAFFIC_LIGHTS } } : {};
}

// The first window adapts to the display work area (86% width clamped to 960..1540, 82% height clamped to 640..1020),
// never overflows an unusually small display, and sits centred in the work area (including negative multi-monitor origins).
function initialWindowBounds(workArea = FALLBACK_WORK_AREA) {
  const area = isValidWorkArea(workArea) ? workArea : FALLBACK_WORK_AREA;
  const maxWidth = Math.floor(area.width);
  const maxHeight = Math.floor(area.height);
  const minWidth = Math.min(MINIMUM.width, maxWidth);
  const minHeight = Math.min(MINIMUM.height, maxHeight);
  const width = Math.min(maxWidth, clamp(Math.round(area.width * DEFAULT_RATIO.width), DEFAULT_MIN.width, DEFAULT_MAX.width));
  const height = Math.min(maxHeight, clamp(Math.round(area.height * DEFAULT_RATIO.height), DEFAULT_MIN.height, DEFAULT_MAX.height));
  return {
    width,
    height,
    x: Math.round(area.x) + Math.round((maxWidth - width) / 2),
    y: Math.round(area.y) + Math.round((maxHeight - height) / 2),
    minWidth,
    minHeight,
  };
}

module.exports = {
  windowChrome,
  initialWindowBounds,
  isValidWorkArea,
  clamp,
  TRAFFIC_LIGHTS,
  DEFAULT_RATIO,
  DEFAULT_MIN,
  DEFAULT_MAX,
  MINIMUM,
  FALLBACK_WORK_AREA,
};
