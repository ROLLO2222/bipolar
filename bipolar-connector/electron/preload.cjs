/**
 * Bipolar Connector Preload 隔离桥（sandbox: true, contextIsolation: true）。
 * 严禁向 window 暴露任何 Node API 或原始 X-Connector-Secret 密钥，仅暴露最小受控业务方法。
 */
const { contextBridge, ipcRenderer, webUtils } = require('electron');

function subscribe(channel, callback) {
  const listener = (_event, value) => callback(value);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('bipolarDesktop', {
  isDesktop: true,
  getAppInfo: () => ipcRenderer.invoke('bipolar:app-info'),
  setAutoLaunch: (enabled) => ipcRenderer.invoke('bipolar:set-auto-launch', Boolean(enabled)),
  pickDirectory: (defaultPath) => ipcRenderer.invoke('bipolar:pick-directory', defaultPath),
  openExternal: (url) => ipcRenderer.invoke('bipolar:open-external', url),
  apiRequest: (method, apiPath, body) => ipcRenderer.invoke('bipolar:api', { method, apiPath, body }),
  pickUploadFiles: () => ipcRenderer.invoke('bipolar:pick-upload-files'),
  registerDroppedFiles: async files => {
    if (!webUtils?.getPathForFile) throw new Error('当前版本不支持拖放，请使用选择文件');
    const paths = Array.from(files, file => webUtils.getPathForFile(file));
    if (paths.some(p => !p)) throw new Error('无法读取拖放文件，请使用选择文件');
    return ipcRenderer.invoke('bipolar:register-upload-files', paths);
  },
  startNasUpload: ({ spaceId, dir, fileTokens }) => ipcRenderer.invoke('bipolar:start-nas-upload', { spaceId, dir, fileTokens }),
  downloadNasFile: ({ spaceId, path, filename }) => ipcRenderer.invoke('bipolar:download-nas-file', { spaceId, path, filename }),
  showInFolder: taskId => ipcRenderer.invoke('bipolar:show-in-folder', taskId),
  onTransfer: callback => subscribe('bipolar:transfer', callback),
  onOaAccount: callback => subscribe('bipolar:oa-account', callback),
  onState: callback => subscribe('bipolar:state', callback),
  onSelectBinding: callback => subscribe('bipolar:select-binding', callback),
});
