'use strict';

// The appearance the page may ask the window frame to follow (Electron's nativeTheme.themeSource).
const THEME_SOURCES = Object.freeze(['system', 'light', 'dark']);

const isThemeSource = mode => typeof mode === 'string' && THEME_SOURCES.includes(mode);

function applyThemeSource(nativeTheme, mode) {
  if (!isThemeSource(mode)) return false;
  nativeTheme.themeSource = mode;
  return true;
}

module.exports = { THEME_SOURCES, isThemeSource, applyThemeSource };
