/**
 * Bipolar Connector Electron 主进程（生产级 v1.0 · P0-2 / P0-3 / P1-3 / P1-4 / P2-2）。
 * - 首行单实例锁，杜绝双实例互踢 listen_key；
 * - 强制使用 app.getPath('userData')，绝不写入只读 app.asar；
 * - app.whenReady() 后启用 safeStorage（macOS Keychain / Windows DPAPI）透明加密 oaToken；
 * - 系统托盘常驻（macOS Template 图标 / Windows 彩色图标）、开机自启、合盖/休眠唤醒自动补拉；
 * - BrowserWindow 严格 sandbox + contextIsolation，拦截任意外部导航；渲染层通过受控 IPC 调本地 API，零密钥暴露。
 */
const {
  app,
  BrowserWindow,
  Tray,
  Menu,
  Notification,
  dialog,
  ipcMain,
  nativeImage,
  powerMonitor,
  shell,
} = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const desktopInternalSecret = crypto.randomBytes(32).toString('hex');
const uploadHandles = new Map();
const downloads = new Map();
const savedPaths = new Set();

// 1. 单实例锁（P0-3）：防止员工重复双击启动两个连接器互相踢掉 OA listen_key
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
  process.exit(0);
}

let mainWindow = null;
let tray = null;
let serverInstance = null;
let isQuitting = false;

const APP_VERSION = app.getVersion() || '1.1.0';
const ALLOWED_METHODS = new Set(['GET', 'POST', 'PUT', 'DELETE']);

function buildCryptoAdapter() {
  try {
    const { safeStorage } = require('electron');
    return {
      isAvailable: () => Boolean(safeStorage && safeStorage.isEncryptionAvailable()),
      encrypt: (plain) => safeStorage.encryptString(String(plain)).toString('base64'),
      decrypt: (b64) => safeStorage.decryptString(Buffer.from(String(b64), 'base64')),
    };
  } catch {
    return { isAvailable: () => false };
  }
}

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function updateTrayMenu() {
  if (!tray || !serverInstance) return;
  const stats = serverInstance.engine.getSummaryStats();
  const statusText =
    stats.running > 0
      ? `执行中 (${stats.running}) · 在线监听 ${stats.listening}/${stats.total}`
      : stats.pendingReview > 0
        ? `待你审核 (${stats.pendingReview}) · 监听 ${stats.listening}/${stats.total}`
        : stats.listening > 0
          ? `24h 监听中 (${stats.listening}/${stats.total})`
          : `未启动监听 (共 ${stats.total} 个会话)`;

  const openAtLogin = Boolean(app.getLoginItemSettings().openAtLogin);
  tray.setToolTip(`Bipolar Connector · ${statusText}`);

  const menu = Menu.buildFromTemplate([
    { label: `Bipolar Connector v${APP_VERSION}`, enabled: false },
    { label: statusText, enabled: false },
    { type: 'separator' },
    { label: '打开主窗口', click: () => showMainWindow() },
    {
      label: '恢复全部监听',
      click: () => {
        void serverInstance.engine.startAllEnabled();
      },
    },
    {
      label: '暂停全部监听',
      click: () => {
        serverInstance.engine.stopAllListeners();
      },
    },
    { type: 'separator' },
    {
      label: '开机自动启动',
      type: 'checkbox',
      checked: openAtLogin,
      click: (menuItem) => {
        app.setLoginItemSettings({ openAtLogin: menuItem.checked });
        updateTrayMenu();
      },
    },
    { type: 'separator' },
    {
      label: '彻底退出 Bipolar Connector',
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);
  tray.setContextMenu(menu);
}

function createTray() {
  const assetsDir = path.join(__dirname, '..', 'assets');
  let icon;
  if (process.platform === 'darwin') {
    const tplPath = path.join(assetsDir, 'trayTemplate.png');
    icon = nativeImage.createFromPath(tplPath);
    icon.setTemplateImage(true);
  } else {
    const winPath = path.join(assetsDir, 'trayWin.png');
    icon = nativeImage.createFromPath(winPath);
  }

  tray = new Tray(icon);
  tray.on('click', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isVisible() && mainWindow.isFocused()) {
      mainWindow.hide();
    } else {
      showMainWindow();
    }
  });
  tray.on('double-click', () => showMainWindow());
  updateTrayMenu();
}

function createWindow(url) {
  const iconPath = path.join(__dirname, '..', 'assets', 'icon.png');
  mainWindow = new BrowserWindow({
    width: 1180,
    height: 780,
    minWidth: 920,
    minHeight: 620,
    title: 'Bipolar Connector · 桌面 Agent 连接器',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    backgroundColor: '#EEF1F6',
    show: false,
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    trafficLightPosition: process.platform === 'darwin' ? { x: 16, y: 13 } : undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
    },
  });

  // 严防窗口导航到任意外部网页（P0-2）
  const allowedOrigin = new URL(url).origin;
  mainWindow.webContents.on('will-navigate', (event, targetUrl) => {
    try {
      if (new URL(targetUrl).origin !== allowedOrigin) {
        event.preventDefault();
        if (/^https?:\/\//i.test(targetUrl)) void shell.openExternal(targetUrl);
      }
    } catch {
      event.preventDefault();
    }
  });

  mainWindow.webContents.setWindowOpenHandler(({ url: targetUrl }) => {
    if (/^https?:\/\//i.test(targetUrl)) {
      void shell.openExternal(targetUrl);
    }
    return { action: 'deny' };
  });

  // 点关闭按钮默认隐藏到托盘，保持 24h 监听不断开（P2-2）
  mainWindow.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault();
      mainWindow.hide();
    }
  });

  mainWindow.once('ready-to-show', () => {
    showMainWindow();
  });

  void mainWindow.loadURL(url);
}

function safeFilename(filename) {
  return path.win32.basename(String(filename || '')).replace(/[\\/:*?"<>|\x00-\x1f\x7f]/g, '')
    .replace(/^[.\s]+|[.\s]+$/g, '') || 'download';
}

function rememberDownload(taskId, savedPath) {
  if (downloads.size >= 512) {
    const oldest = downloads.keys().next().value;
    savedPaths.delete(downloads.get(oldest));
    downloads.delete(oldest);
  }
  downloads.set(taskId, savedPath);
  savedPaths.add(savedPath);
}

function registerAuthorizedUploadPaths(rawPaths, dataDir) {
  const home = app.getPath('home');
  const sensitive = ['.ssh', '.gnupg', '.aws', '.codex', '.claude', '.claude.json', '.npmrc', '.netrc', '.kube']
    .map(name => path.join(home, name));
  sensitive.push(dataDir);
  const normalize = p => path.resolve(p).normalize('NFC').toLowerCase() + path.sep;
  const blocked = sensitive.flatMap(p => [p, ...(fs.existsSync(p) ? [fs.realpathSync(p)] : [])]).map(normalize);
  const now = Date.now();
  for (const [key, item] of uploadHandles) if (item.expiresAt <= now) uploadHandles.delete(key);
  if (!Array.isArray(rawPaths) || rawPaths.length > 256) throw new Error('一次最多选择 256 个文件');
  const entries = rawPaths.map(p => {
    try {
      const st = fs.lstatSync(p);
      if (!st.isFile() || st.isSymbolicLink()) throw new Error();
      const realPath = fs.realpathSync(p);
      for (const candidate of [normalize(p), normalize(realPath)]) {
        if (blocked.some(root => root.startsWith(candidate) || candidate.startsWith(root))) throw new Error();
      }
      const { size, mtimeMs, dev, ino } = st;
      return {
        realPath, name: path.basename(p), sizeBytes: size, mtimeMs, expiresAt: now + 300_000,
        identity: { dev, ino, size, mtimeMs }, accountEpoch: serverInstance.oaAccountStore.getEpoch(),
      };
    } catch {
      throw new Error('只允许选择可读取的普通文件，不能上传目录、软链或凭据文件');
    }
  });
  return entries.map(item => {
    if (uploadHandles.size >= 256) uploadHandles.delete(uploadHandles.keys().next().value);
    const fileToken = crypto.randomBytes(32).toString('hex');
    uploadHandles.set(fileToken, item);
    return { name: item.name, fileToken, sizeBytes: item.sizeBytes };
  });
}

async function diskRequest(spaceId, operation, data) {
  if (!/^[1-9]\d*$/.test(spaceId)) throw new Error('空间 ID 无效');
  const res = await fetch(`${serverInstance.url}/api/internal/nas/spaces/${spaceId}/${operation}-disk`, {
    method: 'POST', redirect: 'manual',
    headers: {
      'Content-Type': 'application/json', 'X-Connector-Secret': serverInstance.secret,
      'X-Desktop-Internal-Secret': desktopInternalSecret,
    },
    body: JSON.stringify(data),
  });
  if (!res.ok) throw new Error('无法启动传输，请检查登录状态和文件授权');
  return res.json();
}

function registerNasHandlers(dataDir) {
  ipcMain.handle('bipolar:pick-upload-files', async () => {
    const epoch = serverInstance.oaAccountStore.getEpoch();
    const result = await dialog.showOpenDialog(mainWindow, { properties: ['openFile', 'multiSelections'] });
    if (result.canceled || epoch !== serverInstance.oaAccountStore.getEpoch()) return [];
    return registerAuthorizedUploadPaths(result.filePaths, dataDir);
  });
  ipcMain.handle('bipolar:register-upload-files', (_ev, paths) => registerAuthorizedUploadPaths(paths, dataDir));
  ipcMain.handle('bipolar:start-nas-upload', async (_ev, { spaceId, dir, fileTokens }) => {
    if (!Array.isArray(fileTokens) || !fileTokens.length || new Set(fileTokens).size !== fileTokens.length) {
      throw new Error('请选择有效文件');
    }
    const items = fileTokens.map(key => {
      const item = uploadHandles.get(key);
      if (!item || item.expiresAt <= Date.now() || item.accountEpoch !== serverInstance.oaAccountStore.getEpoch()) {
        throw new Error('文件授权已失效，请重新选择');
      }
      return item;
    });
    // 在第一个 await 前一次性消费全部句柄，阻止双击或并发重放。
    for (const key of fileTokens) uploadHandles.delete(key);
    return Promise.all(items.map(item => diskRequest(spaceId, 'upload', {
      dir, filePath: item.realPath, fileName: item.name, identity: item.identity, accountEpoch: item.accountEpoch,
    })));
  });
  ipcMain.handle('bipolar:download-nas-file', async (_ev, { spaceId, path: relPath, filename }) => {
    const accountEpoch = serverInstance.oaAccountStore.getEpoch();
    const fileName = safeFilename(filename);
    const result = await dialog.showSaveDialog(mainWindow, {
      defaultPath: path.join(app.getPath('downloads'), fileName),
    });
    if (result.canceled || !result.filePath) return null;
    return diskRequest(spaceId, 'download', { relPath, destPath: result.filePath, fileName, accountEpoch });
  });
  ipcMain.handle('bipolar:show-in-folder', (_ev, taskId) => {
    const savedPath = downloads.get(taskId);
    if (!savedPaths.has(savedPath) || !fs.existsSync(savedPath)) throw new Error('下载文件不存在或授权已失效');
    shell.showItemInFolder(savedPath);
    return true;
  });
}

function registerIpcHandlers(dataDir) {
  registerNasHandlers(dataDir);
  ipcMain.handle('bipolar:app-info', () => ({
    version: APP_VERSION,
    platform: process.platform,
    arch: process.arch,
    homeDir: app.getPath('home'),
    openAtLogin: Boolean(app.getLoginItemSettings().openAtLogin),
    dataDir,
    encryptionActive: Boolean(serverInstance?.engine.secretStore.hasSecureEncryption()),
  }));

  ipcMain.handle('bipolar:set-auto-launch', (_ev, enabled) => {
    app.setLoginItemSettings({ openAtLogin: Boolean(enabled) });
    updateTrayMenu();
    return { openAtLogin: Boolean(app.getLoginItemSettings().openAtLogin) };
  });

  ipcMain.handle('bipolar:pick-directory', async (_ev, defaultPath) => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '选择 Agent 会话工作目录',
      defaultPath: typeof defaultPath === 'string' && fs.existsSync(defaultPath) ? defaultPath : app.getPath('home'),
      properties: ['openDirectory', 'createDirectory'],
    });
    if (res.canceled || !res.filePaths?.[0]) return null;
    return res.filePaths[0];
  });

  ipcMain.handle('bipolar:open-external', async (_ev, rawUrl) => {
    if (typeof rawUrl === 'string' && /^https?:\/\//i.test(rawUrl)) {
      await shell.openExternal(rawUrl);
      return true;
    }
    return false;
  });

  // 主进程代理请求本地 HTTP 服务：X-Connector-Secret 永不进入渲染进程（P0-2）
  ipcMain.handle('bipolar:api', async (_ev, { method = 'GET', apiPath = '/api/state', body } = {}) => {
    if (!serverInstance) {
      return { ok: false, status: 503, data: { error: '本地连接器服务尚未就绪' } };
    }
    const upperMethod = String(method).toUpperCase();
    if (!ALLOWED_METHODS.has(upperMethod)) {
      return { ok: false, status: 405, data: { error: '不支持的请求方法' } };
    }
    const cleanPath = String(apiPath || '');
    const pathname = new URL(cleanPath, serverInstance.url).pathname;
    if (pathname.startsWith('/api/internal/')) {
      return { ok: false, status: 403, data: { error: '禁止调用主进程内部接口' } };
    }
    if (!cleanPath.startsWith('/api/') || !pathname.startsWith('/api/') || /[\r\n\\]/.test(cleanPath)) {
      return { ok: false, status: 400, data: { error: '非法的本地接口路径' } };
    }

    const headers = {
      'X-Connector-Secret': serverInstance.secret,
    };
    const fetchOpts = { method: upperMethod, headers, redirect: 'manual' };
    if (body !== undefined && upperMethod !== 'GET') {
      headers['Content-Type'] = 'application/json';
      fetchOpts.body = JSON.stringify(body);
    }

    const res = await fetch(`${serverInstance.url}${cleanPath}`, fetchOpts);
    const text = await res.text();
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { error: text.slice(0, 300) };
    }
    return { ok: res.ok, status: res.status, data };
  });
}

app.on('second-instance', () => {
  showMainWindow();
});

app.on('activate', () => {
  showMainWindow();
});

let closing;
app.on('before-quit', event => {
  isQuitting = true;
  if (!serverInstance) return;
  event.preventDefault();
  // 等 .part 清理及监听关闭完成后再允许 Electron 退出。
  closing ??= serverInstance.close().finally(() => {
    serverInstance = null;
    app.quit();
  });
});

app.whenReady().then(async () => {
  const dataDir = path.join(app.getPath('userData'), 'connector-data');
  fs.mkdirSync(dataDir, { recursive: true });

  const { createConnectorServer } = await import('../src/server.mjs');
  const cryptoAdapter = buildCryptoAdapter();

  serverInstance = await createConnectorServer({
    dataDir,
    desktopInternalSecret,
    onDownloaded: rememberDownload,
    port: 0, // Electron 模式下动态分配 127.0.0.1 端口，零端口冲突
    cryptoAdapter,
    appVersion: APP_VERSION,
    autoStartListeners: true,
    onNotify: ({ title, body, bindingId }) => {
      if (!Notification.isSupported()) return;
      const n = new Notification({ title, body, silent: false });
      n.on('click', () => {
        showMainWindow();
        if (bindingId && mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('bipolar:select-binding', bindingId);
        }
      });
      n.show();
    },
  });

  // 状态变化实时推送给主窗口并刷新托盘菜单
  serverInstance.engine.subscribe((bindings) => {
    updateTrayMenu();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('bipolar:state', {
        bindings,
        settings: serverInstance.engine.getSettings(),
      });
    }
  });

  // 设备从合盖/休眠恢复后立即重连 OA 并补拉离线未读（P1-1）
  powerMonitor.on('resume', () => {
    void serverInstance?.engine.handleSystemResume();
  });

  const push = (channel, value) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, value);
  };
  serverInstance.nasProxy.subscribeTransfers(items => push('bipolar:transfer', items));
  let lastEpoch = serverInstance.oaAccountStore.getEpoch();
  serverInstance.oaAccountStore.subscribe(account => {
    const epoch = serverInstance.oaAccountStore.getEpoch();
    if (epoch !== lastEpoch || account.mustChangePassword) {
      lastEpoch = epoch;
      uploadHandles.clear();
      downloads.clear();
      savedPaths.clear();
    }
    push('bipolar:oa-account', account);
  });
  registerIpcHandlers(dataDir);
  createTray();
  createWindow(serverInstance.url);
});

app.on('window-all-closed', () => {
  // 保持托盘常驻监听，不随窗口关闭退出
});
