/**
 * Bipolar Connector Preload 隔离桥（sandbox: true, contextIsolation: true）。
 * 严禁向 window 暴露任何 Node API 或原始 X-Connector-Secret 密钥，仅暴露最小受控业务方法。
 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('bipolarDesktop', {
  isDesktop: true,
  getAppInfo: () => ipcRenderer.invoke('bipolar:app-info'),
  setAutoLaunch: (enabled) => ipcRenderer.invoke('bipolar:set-auto-launch', Boolean(enabled)),
  pickDirectory: (defaultPath) => ipcRenderer.invoke('bipolar:pick-directory', defaultPath),
  openExternal: (url) => ipcRenderer.invoke('bipolar:open-external', url),
  apiRequest: (method, apiPath, body) => ipcRenderer.invoke('bipolar:api', { method, apiPath, body }),
  onState: (callback) => {
    const listener = (_ev, payload) => callback(payload);
    ipcRenderer.on('bipolar:state', listener);
    return () => ipcRenderer.removeListener('bipolar:state', listener);
  },
  onSelectBinding: (callback) => {
    const listener = (_ev, bindingId) => callback(bindingId);
    ipcRenderer.on('bipolar:select-binding', listener);
    return () => ipcRenderer.removeListener('bipolar:select-binding', listener);
  },
});
