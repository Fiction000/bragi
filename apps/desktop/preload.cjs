'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('bragiDesktop', {
  chooseFolder: () => ipcRenderer.invoke('bragi:choose-folder'),
  revealWorkspace: () => ipcRenderer.invoke('bragi:reveal-workspace'),
  revealActivityLog: () => ipcRenderer.invoke('bragi:reveal-activity-log'),
});
