'use strict';

// The editor's top bar is a 60px obsidian masthead that doubles as the macOS title bar: the window frame is hidden
// and the traffic lights sit inside the bar, vertically centred (60px bar, 16px lights: y = 22).
const TRAFFIC_LIGHTS = { x: 16, y: 22 };

const PREFERRED = { width: 1180, height: 780 };
const MINIMUM = { width: 780, height: 580 };
const FALLBACK_WORK_AREA = { x: 0, y: 0, width: 1440, height: 900 };

function windowChrome(platform) {
  return platform === 'darwin' ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { ...TRAFFIC_LIGHTS } } : {};
}

// The first window takes 86% of the display, capped at 1180×780 and never below the minimum unless the display itself
// is smaller, and sits dead centre in the work area (which starts at negative x on a monitor left of the primary).
function initialWindowBounds(workArea = FALLBACK_WORK_AREA) {
  const minWidth = Math.min(MINIMUM.width, workArea.width);
  const minHeight = Math.min(MINIMUM.height, workArea.height);
  const width = Math.max(minWidth, Math.min(PREFERRED.width, Math.floor(workArea.width * 0.86)));
  const height = Math.max(minHeight, Math.min(PREFERRED.height, Math.floor(workArea.height * 0.86)));
  return {
    width,
    height,
    x: workArea.x + Math.round((workArea.width - width) / 2),
    y: workArea.y + Math.round((workArea.height - height) / 2),
    minWidth,
    minHeight,
  };
}

module.exports = { windowChrome, initialWindowBounds, TRAFFIC_LIGHTS, FALLBACK_WORK_AREA };
