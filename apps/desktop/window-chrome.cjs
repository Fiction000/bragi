'use strict';

// The editor's top bar is a 60px obsidian masthead that doubles as the macOS title bar: the window frame is hidden
// and the traffic lights sit inside the bar, vertically centred (60px bar, 16px lights: y = 22).
const TRAFFIC_LIGHTS = { x: 16, y: 22 };

function windowChrome(platform) {
  return platform === 'darwin' ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { ...TRAFFIC_LIGHTS } } : {};
}

module.exports = { windowChrome, TRAFFIC_LIGHTS };
