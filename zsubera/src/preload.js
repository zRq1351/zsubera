'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('zsubera', {
  getState: () => ipcRenderer.invoke('state:get'),
  saveSettings: (patch) => ipcRenderer.invoke('settings:save', patch),
  testProvider: (candidate) => ipcRenderer.invoke('provider:test', candidate),
  startTask: (intent) => ipcRenderer.invoke('tasks:start', intent),
  confirmTask: (id, approved) => ipcRenderer.invoke('tasks:confirm', { id, approved }),
  cancelTask: (taskId) => ipcRenderer.invoke('tasks:cancel', taskId),
  clearData: () => ipcRenderer.invoke('data:clear'),
  exportAudit: (taskId) => ipcRenderer.invoke('audit:export', taskId),
  exportAuditData: (taskId) => ipcRenderer.invoke('audit:exportData', taskId),
  openExternal: (url) => ipcRenderer.invoke('app:openExternal', url),
  appInfo: () => ipcRenderer.invoke('app:info'),
  onTaskUpdate: (callback) => {
    const listener = (_event, task) => callback(task);
    ipcRenderer.on('task:update', listener);
    return () => ipcRenderer.removeListener('task:update', listener);
  }
});
