'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('bragiDesktop', {
  platform: process.platform,
  chooseFolder: () => ipcRenderer.invoke('bragi:choose-folder'),
  revealWorkspace: () => ipcRenderer.invoke('bragi:reveal-workspace'),
  setThemeSource: mode => ipcRenderer.invoke('bragi:set-theme-source', mode),
  revealActivityLog: () => ipcRenderer.invoke('bragi:reveal-activity-log'),
  finishOnboarding: nextPath => ipcRenderer.invoke('bragi:finish-onboarding', nextPath),
  closeWindow: () => ipcRenderer.invoke('bragi:close-window'),
});

// The page's stylesheet pads the masthead for the macOS traffic lights only inside the desktop app, so the flag goes on
// <html> as soon as it exists (before the first paint), not when scripts run.
const flag = () => {
  if (!document.documentElement) return false;
  document.documentElement.dataset.desktopPlatform = process.platform;
  return true;
};
if (!flag()) {
  const watch = new MutationObserver(() => { if (flag()) watch.disconnect(); });
  watch.observe(document, { childList: true });
}
