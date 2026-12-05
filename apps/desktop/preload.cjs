'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('bragiDesktop', {
  chooseFolder: () => ipcRenderer.invoke('bragi:choose-folder'),
  revealActivityLog: () => ipcRenderer.invoke('bragi:reveal-activity-log'),
});
