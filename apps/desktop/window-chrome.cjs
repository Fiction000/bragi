'use strict';

// The editor's 38px titlebar (apps/editor/src/tokens.css --titlebar-h) is the window's title bar: the native one is hidden and the
// traffic lights sit inside the bar, vertically centred.
const TRAFFIC_LIGHTS = { x: 13, y: 12 };

const DEFAULT_RATIO = { width: 0.86, height: 0.82 };
const DEFAULT_MIN = { width: 960, height: 640 };
const DEFAULT_MAX = { width: 1540, height: 1020 };
const MINIMUM = { width: 780, height: 580 };
const ONBOARDING_SIZE = { width: 640, height: 480 };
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

function onboardingWindowBounds(workArea = FALLBACK_WORK_AREA) {
  const area = isValidWorkArea(workArea) ? workArea : FALLBACK_WORK_AREA;
  const maxWidth = Math.floor(area.width);
  const maxHeight = Math.floor(area.height);
  const width = Math.min(ONBOARDING_SIZE.width, maxWidth);
  const height = Math.min(ONBOARDING_SIZE.height, maxHeight);
  return {
    width,
    height,
    x: Math.round(area.x) + Math.round((maxWidth - width) / 2),
    y: Math.round(area.y) + Math.round((maxHeight - height) / 2),
  };
}

function onboardingWindowOptions(workArea = FALLBACK_WORK_AREA) {
  return {
    ...onboardingWindowBounds(workArea),
    title: 'Bragi',
    frame: false,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    backgroundColor: '#110E0B',
  };
}

module.exports = {
  windowChrome,
  initialWindowBounds,
  onboardingWindowBounds,
  onboardingWindowOptions,
  isValidWorkArea,
  clamp,
  TRAFFIC_LIGHTS,
  DEFAULT_RATIO,
  DEFAULT_MIN,
  DEFAULT_MAX,
  MINIMUM,
  ONBOARDING_SIZE,
  FALLBACK_WORK_AREA,
};
