/**
 * Bipolar Connector · 生产级前端控制逻辑（ES Module，零构建步骤，严格 CSP 兼容）
 * 安全铁律：
 * 1. 无任何内联事件属性与内联脚本，全部通过 addEventListener 绑定；
 * 2. 零 innerHTML / outerHTML / insertAdjacentHTML，全部动态节点使用 createElement + textContent 安全渲染；
 * 3. 双模式通信：Electron 桌面模式走 window.bipolarDesktop 受控 IPC；纯浏览器 Headless 模式走 sessionStorage 密钥 + fetch + ReadableStream SSE（严禁 EventSource）。
 */

const SECRET_STORAGE_KEY = 'bipolar_connector_secret';
const THEME_STORAGE_KEY = 'bipolar_connector_theme';
const SVG_NS = 'http://www.w3.org/2000/svg';

const STATUS_LABEL = {
  listening: '监听中',
  connecting: '接入中',
  running: '执行中',
  pending_review: '待审核',
  paused: '暂停',
  error: '异常',
  stopped: '已停止',
};

const TOOL_BADGE = {
  codex: 'CODEX',
  claude: 'CLAUDE',
  agy: 'AGY',
  pi: 'PI',
};

const LOG_TAG_LABEL = {
  wake: 'WAKE',
  ok: 'OK',
  warn: 'WARN',
  error: 'ERR',
  session: 'SID',
  assistant: 'OUT',
  thinking: 'THK',
  tool: 'CMD',
  info: 'INFO',
  log: 'LOG',
};

const SUPPORTED_TOOLS = ['codex', 'claude', 'agy', 'pi'];

// 线性 SVG 图标路径集合（仿 Lucide，stroke-width 1.65，圆角端点）
const ICON_PATHS = {
  plus: [
    ['path', { d: 'M12 5v14' }],
    ['path', { d: 'M5 12h14' }],
  ],
  wrench: [
    ['path', { d: 'M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z' }],
  ],
  sun: [
    ['circle', { cx: '12', cy: '12', r: '4' }],
    ['path', { d: 'M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41' }],
  ],
  moon: [
    ['path', { d: 'M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z' }],
  ],
  x: [
    ['path', { d: 'M18 6 6 18' }],
    ['path', { d: 'm6 6 12 12' }],
  ],
  copy: [
    ['rect', { width: '14', height: '14', x: '8', y: '8', rx: '2', ry: '2' }],
    ['path', { d: 'M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2' }],
  ],
  trash: [
    ['path', { d: 'M3 6h18' }],
    ['path', { d: 'M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6' }],
    ['path', { d: 'M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2' }],
  ],
  shield: [
    ['path', { d: 'M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z' }],
    ['path', { d: 'm9 12 2 2 4-4' }],
  ],
  lock: [
    ['rect', { width: '18', height: '11', x: '3', y: '11', rx: '2', ry: '2' }],
    ['path', { d: 'M7 11V7a5 5 0 0 1 10 0v4' }],
  ],
  power: [
    ['path', { d: 'M12 2v10' }],
    ['path', { d: 'M18.4 6.6a9 9 0 1 1-12.77.04' }],
  ],
  alert: [
    ['path', { d: 'm21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z' }],
    ['path', { d: 'M12 9v4' }],
    ['path', { d: 'M12 17h.01' }],
  ],
  check: [
    ['circle', { cx: '12', cy: '12', r: '10' }],
    ['path', { d: 'm9 12 2 2 4-4' }],
  ],
  info: [
    ['circle', { cx: '12', cy: '12', r: '10' }],
    ['path', { d: 'M12 16v-4' }],
    ['path', { d: 'M12 8h.01' }],
  ],
  terminal: [
    ['polyline', { points: '4 17 10 11 4 5' }],
    ['line', { x1: '12', x2: '20', y1: '19', y2: '19' }],
  ],
  sparkles: [
    ['path', { d: 'm12 3-1.9 5.8a2 2 0 0 1-1.3 1.3L3 12l5.8 1.9a2 2 0 0 1 1.3 1.3L12 21l1.9-5.8a2 2 0 0 1 1.3-1.3L21 12l-5.8-1.9a2 2 0 0 1-1.3-1.3Z' }],
  ],
  clipboard: [
    ['rect', { width: '8', height: '4', x: '8', y: '2', rx: '1', ry: '1' }],
    ['path', { d: 'M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2' }],
  ],
  chevronDown: [
    ['path', { d: 'm6 9 6 6 6-6' }],
  ],
  layers: [
    ['path', { d: 'm12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z' }],
    ['path', { d: 'm22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65' }],
    ['path', { d: 'm22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65' }],
  ],
  edit: [
    ['path', { d: 'M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z' }],
  ],
};

function createIcon(name, size = 16, strokeWidth = 1.65) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', String(strokeWidth));
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');

  const specs = ICON_PATHS[name] || ICON_PATHS.info;
  for (const [tag, attrs] of specs) {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) {
      el.setAttribute(k, v);
    }
    svg.appendChild(el);
  }
  return svg;
}

function setIcon(targetEl, name, size = 16, strokeWidth = 1.65) {
  if (!targetEl) return;
  targetEl.replaceChildren(createIcon(name, size, strokeWidth));
}

function createEl(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined && text !== null) el.textContent = String(text);
  return el;
}

function fmtTime(ts) {
  if (!ts) return '—';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toTimeString().slice(0, 8);
}

function shortId(id, len = 14) {
  if (!id) return '待初始化';
  return id.length > len ? `${id.slice(0, len)}…` : id;
}

// =========================================================================
// 应用状态
// =========================================================================
const desktopBridge = window.bipolarDesktop?.isDesktop ? window.bipolarDesktop : null;
const isDesktop = Boolean(desktopBridge);

const state = {
  bindings: [],
  settings: {
    customBins: {},
    notifyOnWake: true,
    notifyOnReview: true,
    theme: 'light',
    encryptionActive: false,
  },
  appInfo: {
    version: '1.0.0',
    platform: '',
    arch: '',
    homeDir: '',
    openAtLogin: false,
    encryptionActive: false,
  },
  selectedId: null,
  editingId: null,
  renderedDraftKey: '',
  clearedLogCutoff: new Map(), // bindingId -> ts，支持清屏而不删服务端历史
  streamAbort: null,
  streamReconnectTimer: null,
  confirmAction: null,
  envTools: [],
  theme: 'light',
  scanner: {
    loading: false,
    error: '',
    data: { codex: [], claude: [] },
    activeTool: 'codex',
    selectedDir: '',
    dirQuery: '',
  },
};

const dom = {};

function cacheDom() {
  const ids = [
    'btnAddBinding', 'btnEnvCheck', 'btnThemeToggle',
    'statListening', 'statRunning', 'statPending', 'btnToggleAll',
    'bindCount', 'bindList',
    'autoLaunchRow', 'autoLaunchIcon', 'switchAutoLaunch',
    'cryptoBadge', 'cryptoIcon', 'cryptoBadgeText', 'appVersion',
    'emptyState', 'emptyIconWrap', 'emptyAddBtn', 'emptyEnvBtn',
    'detailView', 'detailTitle', 'detailStatusChip', 'detailModeChip', 'detailQueueBadge',
    'detailProject', 'detailParticipant', 'detailToolBadge', 'detailSessionId', 'btnCopySessionId',
    'detailCwd', 'btnToggleListen', 'btnEditBinding', 'btnTriggerTest', 'btnKillProcess', 'btnDeleteBinding',
    'detailLockedAlert', 'lockedAlertIcon', 'detailErrorAlert', 'errorAlertIcon', 'detailErrorText',
    'draftCard', 'draftIcon', 'draftThreadId', 'draftTime', 'draftTextarea', 'btnDiscardDraft', 'btnApproveDraft',
    'guidanceForm', 'guidanceIcon', 'guidanceInput', 'btnSendGuidance',
    'terminalStatusDot', 'terminalLogCount', 'btnCopyLogs', 'btnClearLogs', 'terminalBody',
    'bindingModal', 'bindingModalTitle', 'btnCloseBindingModal',
    'btnToggleJsonImport', 'jsonImportIcon', 'jsonImportChevron', 'jsonImportPanel',
    'jsonImportInput', 'btnApplyJsonImport', 'jsonImportHint',
    'bindForm', 'fieldId', 'fieldOaUrl', 'fieldLabel', 'fieldOaToken', 'oaTokenHint',
    'btnFetchProjects', 'projectPickerWrap', 'projectPicker',
    'fieldProjectSlug', 'fieldOaSessionName', 'fieldOaRole', 'fieldTool',
    'fieldAutoReply', 'fieldTimeoutSec', 'fieldCwd', 'btnPickDir',
    'fieldAgentSessionId', 'fieldEnabled',
    'btnScanSessions', 'btnScannerCodex', 'btnScannerClaude',
    'scannerCodexCount', 'scannerClaudeCount', 'scannerDirFilter',
    'scannerDirMeta', 'scannerSessionMeta', 'localSessionDirs', 'localSessionsList',
    'bindFormError', 'btnCancelBindingModal', 'btnSaveBinding',
    'envModal', 'envModalTitle', 'envMeta', 'btnCloseEnvModal', 'btnRefreshEnvCheck',
    'envToolsList', 'switchNotifyWake', 'switchNotifyReview', 'envFormError',
    'btnCancelEnvModal', 'btnSaveSettings',
    'secretModal', 'secretModalIcon', 'secretForm', 'fieldSecret', 'secretModalError', 'btnSubmitSecret',
    'confirmModal', 'confirmIconWrap', 'confirmTitle', 'confirmMessage', 'btnCancelConfirm', 'btnDoConfirm',
    'toastContainer',
  ];
  for (const id of ids) {
    dom[id] = document.getElementById(id);
  }
}

function initStaticIcons() {
  setIcon(dom.btnAddBinding, 'plus', 16, 2);
  setIcon(dom.btnEnvCheck, 'wrench', 15, 1.65);
  setIcon(dom.btnCloseBindingModal, 'x', 16, 1.8);
  setIcon(dom.btnCloseEnvModal, 'x', 16, 1.8);
  setIcon(dom.btnCopySessionId, 'copy', 13, 1.75);
  setIcon(dom.btnDeleteBinding, 'trash', 15, 1.65);
  setIcon(dom.autoLaunchIcon, 'power', 14, 1.7);
  setIcon(dom.emptyIconWrap, 'layers', 26, 1.6);
  setIcon(dom.lockedAlertIcon, 'lock', 15, 1.75);
  setIcon(dom.errorAlertIcon, 'alert', 15, 1.75);
  setIcon(dom.draftIcon, 'edit', 15, 1.8);
  setIcon(dom.guidanceIcon, 'sparkles', 15, 1.7);
  setIcon(dom.jsonImportIcon, 'clipboard', 14, 1.75);
  setIcon(dom.jsonImportChevron, 'chevronDown', 14, 1.8);
  setIcon(dom.secretModalIcon, 'lock', 18, 1.75);
  setIcon(dom.confirmIconWrap, 'alert', 19, 1.8);
}

// =========================================================================
// Toast 提示与通用表单错误
// =========================================================================
function showToast(message, kind = 'info') {
  const toast = createEl('div', `toast is-${kind}`);
  const iconWrap = createEl('span', 'toast-icon');
  const iconName = kind === 'ok' ? 'check' : kind === 'error' || kind === 'warn' ? 'alert' : 'info';
  iconWrap.appendChild(createIcon(iconName, 15, 1.85));
  toast.appendChild(iconWrap);
  toast.appendChild(createEl('span', '', message));
  dom.toastContainer.appendChild(toast);

  setTimeout(() => {
    toast.remove();
  }, 3200);
}

function setFormError(el, message) {
  if (!el) return;
  if (!message) {
    el.textContent = '';
    el.classList.add('is-hidden');
  } else {
    el.textContent = message;
    el.classList.remove('is-hidden');
  }
}

async function copyText(text, okMsg = '已复制到剪贴板') {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
    } else {
      const ta = createEl('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    showToast(okMsg, 'ok');
  } catch {
    showToast('复制失败，请手动选中复制', 'error');
  }
}

// =========================================================================
// 主题切换（浅色液态玻璃 / 暗夜指挥台）
// =========================================================================
function applyTheme(theme) {
  const normalized = theme === 'dark' ? 'dark' : 'light';
  state.theme = normalized;
  document.documentElement.dataset.theme = normalized;
  setIcon(dom.btnThemeToggle, normalized === 'dark' ? 'sun' : 'moon', 15, 1.65);
  dom.btnThemeToggle.title = normalized === 'dark' ? '切换到浅色液态玻璃主题' : '切换到暗夜指挥台主题';
}

async function toggleTheme() {
  const next = state.theme === 'dark' ? 'light' : 'dark';
  applyTheme(next);
  try {
    localStorage.setItem(THEME_STORAGE_KEY, next);
  } catch {
    /* ignore */
  }
  const res = await apiRequest('PUT', '/api/settings', { theme: next }, { silentAuth: true });
  if (res.ok && res.data?.settings) {
    state.settings = res.data.settings;
  }
}

// =========================================================================
// 双模式通信层（Electron 受控 IPC vs 浏览器 Headless Fetch + ReadableStream SSE）
// =========================================================================
function getStoredSecret() {
  try {
    return sessionStorage.getItem(SECRET_STORAGE_KEY) || '';
  } catch {
    return '';
  }
}

function setStoredSecret(secret) {
  try {
    if (secret) sessionStorage.setItem(SECRET_STORAGE_KEY, secret);
    else sessionStorage.removeItem(SECRET_STORAGE_KEY);
  } catch {
    /* ignore */
  }
}

async function apiRequest(method, apiPath, body, opts = {}) {
  if (desktopBridge) {
    try {
      const res = await desktopBridge.apiRequest(method, apiPath, body);
      return res || { ok: false, status: 500, data: { error: 'IPC 响应为空' } };
    } catch (err) {
      return { ok: false, status: 500, data: { error: err?.message || '本地通信异常' } };
    }
  }

  const secret = getStoredSecret();
  const headers = {};
  if (secret) headers['X-Connector-Secret'] = secret;
  const fetchOpts = { method: method.toUpperCase(), headers };
  if (body !== undefined && fetchOpts.method !== 'GET') {
    headers['Content-Type'] = 'application/json';
    fetchOpts.body = JSON.stringify(body);
  }

  try {
    const res = await fetch(apiPath, fetchOpts);
    const raw = await res.text();
    let data = {};
    try {
      data = raw ? JSON.parse(raw) : {};
    } catch {
      data = { error: raw.slice(0, 240) };
    }
    if (res.status === 401 && !opts.silentAuth) {
      stopBrowserStream();
      openSecretModal('访问密钥无效或已过期，请重新输入终端密钥。');
    }
    return { ok: res.ok, status: res.status, data };
  } catch (err) {
    return { ok: false, status: 0, data: { error: err?.message || '网络请求失败' } };
  }
}

function stopBrowserStream() {
  if (state.streamReconnectTimer) {
    clearTimeout(state.streamReconnectTimer);
    state.streamReconnectTimer = null;
  }
  if (state.streamAbort) {
    state.streamAbort.abort();
    state.streamAbort = null;
  }
}

function scheduleBrowserReconnect() {
  if (desktopBridge || state.streamReconnectTimer) return;
  if (!getStoredSecret()) return;
  state.streamReconnectTimer = setTimeout(() => {
    state.streamReconnectTimer = null;
    void startBrowserStream();
  }, 3000);
}

/** 纯浏览器模式使用 fetch + ReadableStream 逐行解析 SSE（严禁使用 new EventSource） */
async function startBrowserStream() {
  if (desktopBridge) return;
  const secret = getStoredSecret();
  if (!secret) {
    openSecretModal('');
    return;
  }

  stopBrowserStream();
  const ac = new AbortController();
  state.streamAbort = ac;

  try {
    const res = await fetch('/api/stream', {
      method: 'GET',
      headers: {
        'X-Connector-Secret': secret,
        Accept: 'text/event-stream',
      },
      signal: ac.signal,
    });

    if (res.status === 401) {
      openSecretModal('访问密钥校验未通过，请重新输入。');
      return;
    }
    if (!res.ok || !res.body) {
      scheduleBrowserReconnect();
      return;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || '';

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || line.startsWith(':')) continue;
        if (line.startsWith('data:')) {
          const jsonText = line.slice(5).trim();
          if (!jsonText) continue;
          try {
            const payload = JSON.parse(jsonText);
            handleStatePush(payload);
          } catch {
            /* ignore malformed line */
          }
        }
      }
    }

    if (!ac.signal.aborted) {
      scheduleBrowserReconnect();
    }
  } catch {
    if (!ac.signal.aborted) {
      scheduleBrowserReconnect();
    }
  }
}

// =========================================================================
// 状态同步与安全 DOM 渲染
// =========================================================================
function handleStatePush(payload) {
  if (!payload || typeof payload !== 'object') return;
  if (Array.isArray(payload.bindings)) {
    state.bindings = payload.bindings;
  }
  if (payload.settings && typeof payload.settings === 'object') {
    state.settings = { ...state.settings, ...payload.settings };
  }
  if (payload.version) state.appInfo.version = payload.version;
  if (payload.platform) state.appInfo.platform = payload.platform;
  if (payload.arch) state.appInfo.arch = payload.arch;
  if (payload.homeDir) state.appInfo.homeDir = payload.homeDir;

  if (!state.selectedId && state.bindings.length > 0) {
    state.selectedId = state.bindings[0].id;
  } else if (state.selectedId && !state.bindings.some((b) => b.id === state.selectedId)) {
    state.selectedId = state.bindings[0]?.id || null;
  }

  renderAll();
}

function getSelectedBinding() {
  return state.bindings.find((b) => b.id === state.selectedId) || null;
}

function renderAll() {
  renderFooter();
  renderOverview();
  renderBindList();
  renderDetailPane();
}

function renderFooter() {
  const version = state.appInfo.version || '1.0.0';
  dom.appVersion.textContent = version.startsWith('v') ? version : `v${version}`;

  const encrypted = Boolean(state.settings.encryptionActive || state.appInfo.encryptionActive);
  dom.cryptoBadge.classList.toggle('is-encrypted', encrypted);
  setIcon(dom.cryptoIcon, encrypted ? 'shield' : 'lock', 12, 1.8);
  dom.cryptoBadgeText.textContent = encrypted ? 'Keychain / DPAPI 已加密' : '本地 0600 保护';

  if (isDesktop) {
    dom.autoLaunchRow.classList.remove('is-hidden');
    dom.switchAutoLaunch.checked = Boolean(state.appInfo.openAtLogin);
  } else {
    dom.autoLaunchRow.classList.add('is-hidden');
  }
}

function renderOverview() {
  let listening = 0;
  let running = 0;
  let pending = 0;
  let hasActive = false;

  for (const b of state.bindings) {
    const status = b.runtime?.status || 'stopped';
    if (status === 'listening') {
      listening += 1;
      hasActive = true;
    } else if (status === 'running') {
      running += 1;
      hasActive = true;
    } else if (status === 'pending_review') {
      pending += 1;
      hasActive = true;
    } else if (status === 'connecting') {
      hasActive = true;
    }
  }

  dom.statListening.textContent = String(listening);
  dom.statRunning.textContent = String(running);
  dom.statPending.textContent = String(pending);
  dom.bindCount.textContent = String(state.bindings.length);

  dom.btnToggleAll.disabled = state.bindings.length === 0;
  dom.btnToggleAll.textContent = hasActive ? '暂停全部' : '恢复全部';
  dom.btnToggleAll.dataset.mode = hasActive ? 'pause' : 'resume';
}

function renderBindList() {
  const frag = document.createDocumentFragment();
  if (!state.bindings.length) {
    frag.appendChild(createEl('div', 'bind-list-empty', '暂无专职会话绑定，点击上方「+」开始添加'));
    dom.bindList.replaceChildren(frag);
    return;
  }

  for (const b of state.bindings) {
    const rt = b.runtime || {};
    const status = rt.status || 'stopped';

    const card = createEl('button', `bind-card${b.id === state.selectedId ? ' is-active' : ''}`);
    card.type = 'button';
    card.setAttribute('role', 'option');
    card.setAttribute('aria-selected', String(b.id === state.selectedId));
    card.addEventListener('click', () => {
      state.selectedId = b.id;
      state.renderedDraftKey = '';
      renderBindList();
      renderDetailPane();
    });

    const top = createEl('div', 'bind-card-top');
    top.appendChild(createEl('span', 'bind-card-name', b.label));
    top.appendChild(createEl('span', `status-chip is-${status}`, STATUS_LABEL[status] || status));

    const mid = createEl('div', 'bind-card-mid');
    mid.appendChild(createEl('span', `tool-badge tool-${b.tool}`, TOOL_BADGE[b.tool] || String(b.tool).toUpperCase()));
    mid.appendChild(createEl('span', 'bind-card-sid mono', shortId(b.agentSessionId, 16)));

    const bottom = createEl('div', 'bind-card-bottom');
    const projText = `${b.projectSlug}${rt.participantId ? ` (${rt.participantId})` : ''}`;
    bottom.appendChild(createEl('span', 'bind-card-project mono', projText));

    const flags = createEl('div', 'bind-card-flags');
    if (b.tokenLocked) {
      const lockBadge = createEl('span', 'lock-badge', '钥匙串锁定');
      flags.appendChild(lockBadge);
    }
    if ((rt.queuedCount || 0) > 0) {
      flags.appendChild(createEl('span', 'queue-chip tabular-nums', `排队 ${rt.queuedCount}`));
    }
    bottom.appendChild(flags);

    card.append(top, mid, bottom);
    frag.appendChild(card);
  }

  dom.bindList.replaceChildren(frag);
}

function renderDetailPane() {
  const b = getSelectedBinding();
  if (!b) {
    dom.emptyState.classList.remove('is-hidden');
    dom.detailView.classList.add('is-hidden');
    return;
  }

  dom.emptyState.classList.add('is-hidden');
  dom.detailView.classList.remove('is-hidden');

  const rt = b.runtime || {};
  const status = rt.status || 'stopped';

  dom.detailTitle.textContent = b.label;
  dom.detailStatusChip.className = `status-chip is-${status}`;
  dom.detailStatusChip.textContent = STATUS_LABEL[status] || status;

  dom.detailModeChip.className = `mode-chip${b.autoReply ? '' : ' is-review'}`;
  dom.detailModeChip.textContent = b.autoReply ? '自动回群' : '人工审核草稿';

  if ((rt.queuedCount || 0) > 0) {
    dom.detailQueueBadge.classList.remove('is-hidden');
    dom.detailQueueBadge.textContent = `排队 ${rt.queuedCount}`;
  } else {
    dom.detailQueueBadge.classList.add('is-hidden');
  }

  dom.detailProject.textContent = `${b.projectSlug} / ${b.oaSessionName}`;
  dom.detailParticipant.textContent = rt.participantId || '未接入';
  dom.detailToolBadge.className = `tool-badge tool-${b.tool}`;
  dom.detailToolBadge.textContent = TOOL_BADGE[b.tool] || String(b.tool).toUpperCase();
  dom.detailSessionId.textContent = b.agentSessionId || '首次唤醒自动创建';
  dom.btnCopySessionId.disabled = !b.agentSessionId;
  dom.detailCwd.textContent = b.cwd || '—';

  const isActive = status === 'listening' || status === 'connecting' || status === 'running' || status === 'pending_review';
  dom.btnToggleListen.textContent = isActive ? '停止监听' : '开启监听';
  dom.btnToggleListen.className = `btn btn-compact ${isActive ? 'btn-glass' : 'btn-primary'}`;
  dom.btnToggleListen.dataset.action = isActive ? 'stop' : 'start';

  dom.btnKillProcess.classList.toggle('is-hidden', status !== 'running');

  // 异常与钥匙串锁定提示条
  dom.detailLockedAlert.classList.toggle('is-hidden', !b.tokenLocked);
  if (rt.lastError) {
    dom.detailErrorAlert.classList.remove('is-hidden');
    dom.detailErrorText.textContent = rt.lastError;
  } else {
    dom.detailErrorAlert.classList.add('is-hidden');
    dom.detailErrorText.textContent = '';
  }

  // 待审核草稿卡（保留用户正在编辑的文本，仅在草稿版本变化时重置）
  if (rt.pendingDraft) {
    dom.draftCard.classList.remove('is-hidden');
    const draft = rt.pendingDraft;
    dom.draftThreadId.textContent = draft.threadId || '—';
    dom.draftTime.textContent = draft.createdAt ? fmtTime(draft.createdAt) : '';
    const nextDraftKey = `${b.id}:${draft.createdAt || ''}:${draft.threadId || ''}`;
    if (state.renderedDraftKey !== nextDraftKey) {
      dom.draftTextarea.value = draft.body || '';
      state.renderedDraftKey = nextDraftKey;
    }
  } else {
    dom.draftCard.classList.add('is-hidden');
    state.renderedDraftKey = '';
  }

  // Obsidian 终端日志
  dom.terminalStatusDot.className = `terminal-dot is-${status}`;
  renderTerminalLogs(b.id, Array.isArray(rt.logs) ? rt.logs : []);
}

function renderTerminalLogs(bindingId, logs) {
  const cutoff = state.clearedLogCutoff.get(bindingId) || 0;
  const visible = cutoff ? logs.filter((l) => (l.ts || 0) > cutoff) : logs;
  dom.terminalLogCount.textContent = `${visible.length} 条`;

  const body = dom.terminalBody;
  const isNearBottom = body.scrollHeight - body.scrollTop - body.clientHeight < 48;

  const frag = document.createDocumentFragment();
  if (!visible.length) {
    frag.appendChild(createEl('div', 'terminal-empty', '终端已就绪，等待 OA 定向唤醒或手动触发执行…'));
  } else {
    for (const entry of visible) {
      const kind = String(entry.kind || 'info');
      const row = createEl('div', 'log-row');
      row.appendChild(createEl('span', 'log-ts tabular-nums', fmtTime(entry.ts)));
      row.appendChild(createEl('span', `log-tag kind-${kind}`, LOG_TAG_LABEL[kind] || kind.slice(0, 4).toUpperCase()));
      row.appendChild(createEl('span', `log-msg kind-${kind}`, entry.message || ''));
      frag.appendChild(row);
    }
  }
  body.replaceChildren(frag);

  if (isNearBottom) {
    body.scrollTop = body.scrollHeight;
  }
}

// =========================================================================
// 模态框工具（支持 Escape 关闭最顶层）
// =========================================================================
function openModal(el) {
  el.classList.remove('is-hidden');
}

function closeModal(el) {
  el.classList.add('is-hidden');
}

function openConfirmModal({ title, message, confirmLabel, onConfirm }) {
  dom.confirmTitle.textContent = title;
  dom.confirmMessage.textContent = message;
  dom.btnDoConfirm.textContent = confirmLabel;
  state.confirmAction = onConfirm;
  openModal(dom.confirmModal);
  dom.btnDoConfirm.focus();
}

function closeConfirmModal() {
  state.confirmAction = null;
  closeModal(dom.confirmModal);
}

function openSecretModal(errMsg = '') {
  setFormError(dom.secretModalError, errMsg);
  dom.fieldSecret.value = '';
  openModal(dom.secretModal);
  setTimeout(() => dom.fieldSecret.focus(), 40);
}

// =========================================================================
// 新增 / 编辑绑定模态框
// =========================================================================
function openBindingModal(binding = null) {
  state.editingId = binding ? binding.id : null;
  setFormError(dom.bindFormError, '');
  dom.projectPickerWrap.classList.add('is-hidden');
  dom.projectPicker.replaceChildren();
  dom.jsonImportInput.value = '';
  dom.jsonImportHint.textContent = '支持自动解析并填充下方表单字段';

  dom.btnPickDir.classList.toggle('is-hidden', !isDesktop);

  if (binding) {
    dom.bindingModalTitle.textContent = '编辑专职 Session 绑定';
    dom.btnSaveBinding.textContent = '保存修改';
    dom.fieldId.value = binding.id;
    dom.fieldOaUrl.value = binding.oaUrl || 'http://127.0.0.1:8787';
    dom.fieldLabel.value = binding.label || '';
    dom.fieldOaToken.value = '';
    dom.fieldOaToken.placeholder = binding.tokenLocked
      ? '钥匙串已锁定，请重新输入 OA 令牌'
      : `留空则保留原令牌（${binding.tokenMasked || '已配置'}）`;
    dom.oaTokenHint.textContent = '编辑既有绑定时，留空令牌字段将保留原令牌不覆盖。';
    dom.fieldProjectSlug.value = binding.projectSlug || '';
    dom.fieldOaSessionName.value = binding.oaSessionName || '';
    dom.fieldOaRole.value = binding.oaRole || '';
    dom.fieldTool.value = binding.tool || 'codex';
    dom.fieldAutoReply.value = binding.autoReply ? 'true' : 'false';
    dom.fieldTimeoutSec.value = String(binding.timeoutSec || 180);
    dom.fieldCwd.value = binding.cwd || '';
    dom.fieldAgentSessionId.value = binding.agentSessionId || '';
    dom.fieldEnabled.checked = binding.enabled !== false;
  } else {
    dom.bindingModalTitle.textContent = '新增专职 Session 绑定';
    dom.btnSaveBinding.textContent = '保存并启用';
    dom.bindForm.reset();
    dom.fieldId.value = '';
    dom.fieldOaUrl.value = 'http://127.0.0.1:8787';
    dom.fieldOaToken.placeholder = '粘贴 Bearer Token（如 tok_...）';
    dom.oaTokenHint.textContent = '令牌将经系统钥匙串或本地 0600 权限受控保存，绝不明文回显。';
    dom.fieldTool.value = 'codex';
    dom.fieldAutoReply.value = 'true';
    dom.fieldTimeoutSec.value = '180';
    dom.fieldCwd.value = state.appInfo.homeDir || '';
    dom.fieldEnabled.checked = true;
  }

  const initTool = dom.fieldTool.value === 'claude' ? 'claude' : 'codex';
  state.scanner.activeTool = initTool;
  state.scanner.selectedDir = dom.fieldCwd.value.trim();
  state.scanner.dirQuery = '';
  if (dom.scannerDirFilter) dom.scannerDirFilter.value = '';

  openModal(dom.bindingModal);
  void loadLocalSessions();
}

function parseJsonConfig(raw) {
  const text = String(raw || '').trim();
  if (!text) throw new Error('请先粘贴 OA 连接配置 JSON');
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const candidate = fenced ? fenced[1].trim() : text;
  const parsed = JSON.parse(candidate);
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('JSON 内容必须为对象格式');
  }
  return parsed;
}

function handleApplyJsonImport() {
  try {
    const cfg = parseJsonConfig(dom.jsonImportInput.value);
    const filled = [];

    if (typeof cfg.oaUrl === 'string' && cfg.oaUrl.trim()) {
      dom.fieldOaUrl.value = cfg.oaUrl.trim();
      filled.push('oaUrl');
    }
    if (typeof cfg.oaToken === 'string' && cfg.oaToken.trim()) {
      dom.fieldOaToken.value = cfg.oaToken.trim();
      filled.push('oaToken');
    }
    if (typeof cfg.oaSessionName === 'string' && cfg.oaSessionName.trim()) {
      dom.fieldOaSessionName.value = cfg.oaSessionName.trim();
      filled.push('oaSessionName');
    }
    if (typeof cfg.oaRole === 'string' && cfg.oaRole.trim()) {
      dom.fieldOaRole.value = cfg.oaRole.trim();
      filled.push('oaRole');
    }
    if (typeof cfg.label === 'string' && cfg.label.trim()) {
      dom.fieldLabel.value = cfg.label.trim();
      filled.push('label');
    }
    if (typeof cfg.projectSlug === 'string' && cfg.projectSlug.trim()) {
      dom.fieldProjectSlug.value = cfg.projectSlug.trim();
      filled.push('projectSlug');
    }
    if (typeof cfg.tool === 'string' && SUPPORTED_TOOLS.includes(cfg.tool)) {
      dom.fieldTool.value = cfg.tool;
      filled.push('tool');
    }
    if (typeof cfg.agentSessionId === 'string' && cfg.agentSessionId.trim()) {
      dom.fieldAgentSessionId.value = cfg.agentSessionId.trim();
      filled.push('agentSessionId');
    }
    if (typeof cfg.cwd === 'string' && cfg.cwd.trim()) {
      dom.fieldCwd.value = cfg.cwd.trim();
      filled.push('cwd');
    }

    if (!filled.length) {
      dom.jsonImportHint.textContent = '未识别到可填充的配置字段（支持 oaUrl / oaToken / oaSessionName / oaRole / label）';
      showToast('未识别到可填充字段', 'warn');
      return;
    }

    dom.jsonImportHint.textContent = `已自动填充：${filled.join('、')}`;
    showToast(`已导入 ${filled.length} 项配置字段`, 'ok');
  } catch (err) {
    dom.jsonImportHint.textContent = `解析失败：${err.message}`;
    showToast('JSON 格式有误，请检查后重试', 'error');
  }
}

async function handleFetchProjects() {
  const oaUrl = dom.fieldOaUrl.value.trim();
  const oaToken = dom.fieldOaToken.value.trim();
  setFormError(dom.bindFormError, '');

  if (!oaUrl || !oaToken) {
    setFormError(dom.bindFormError, '拉取授权项目前，请先填写 OA 服务地址与 OA Agent 令牌（编辑模式下若令牌留空请直接手填项目 slug）。');
    return;
  }

  dom.btnFetchProjects.disabled = true;
  dom.btnFetchProjects.textContent = '拉取中…';
  try {
    const res = await apiRequest('POST', '/api/oa/projects', { oaUrl, oaToken });
    if (!res.ok) {
      setFormError(dom.bindFormError, res.data?.error || '拉取授权项目失败');
      return;
    }
    const projects = Array.isArray(res.data?.projects) ? res.data.projects : [];
    if (!projects.length) {
      dom.projectPickerWrap.classList.add('is-hidden');
      showToast('该令牌下暂未返回可选择项目，可手动填写 slug', 'warn');
      return;
    }

    const frag = document.createDocumentFragment();
    frag.appendChild(createEl('option', '', '请选择已授权项目…'));
    for (const p of projects) {
      const opt = createEl('option', '', `${p.name}（${p.slug}${p.typeLabel ? ` · ${p.typeLabel}` : ''}）`);
      opt.value = p.slug;
      frag.appendChild(opt);
    }
    dom.projectPicker.replaceChildren(frag);
    dom.projectPickerWrap.classList.remove('is-hidden');

    if (!dom.fieldProjectSlug.value.trim()) {
      dom.fieldProjectSlug.value = projects[0].slug;
      dom.projectPicker.value = projects[0].slug;
    }
    showToast(`已拉取 ${projects.length} 个授权项目`, 'ok');
  } finally {
    dom.btnFetchProjects.disabled = false;
    dom.btnFetchProjects.textContent = '自动拉取授权项目';
  }
}

function dirBaseName(cwd) {
  if (!cwd) return '未记录目录';
  const normalized = String(cwd).replace(/[\\/]+$/, '');
  if (!normalized) return '/';
  const parts = normalized.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || normalized;
}

function fmtShortDate(ts) {
  if (!ts) return '';
  const diffMs = Date.now() - ts;
  if (diffMs >= 0 && diffMs < 60_000) return '刚刚';
  if (diffMs >= 0 && diffMs < 3600_000) return `${Math.floor(diffMs / 60_000)} 分钟前`;
  if (diffMs >= 0 && diffMs < 86_400_000) return `${Math.floor(diffMs / 3600_000)} 小时前`;
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}`;
}

function groupSessionsByDir(sessions) {
  const map = new Map();
  for (const s of sessions) {
    const cwd = (s.cwd || '').trim() || '(未知目录)';
    let entry = map.get(cwd);
    if (!entry) {
      entry = { cwd, name: dirBaseName(cwd), sessions: [], latestAt: 0 };
      map.set(cwd, entry);
    }
    entry.sessions.push(s);
    if ((s.updatedAt || 0) > entry.latestAt) entry.latestAt = s.updatedAt || 0;
  }
  const list = [...map.values()];
  for (const g of list) {
    g.sessions.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }
  list.sort((a, b) => b.latestAt - a.latestAt);
  return list;
}

function renderLocalSessionsPicker() {
  const sc = state.scanner;
  const codexList = Array.isArray(sc.data?.codex) ? sc.data.codex : [];
  const claudeList = Array.isArray(sc.data?.claude) ? sc.data.claude : [];

  dom.scannerCodexCount.textContent = String(codexList.length);
  dom.scannerClaudeCount.textContent = String(claudeList.length);
  dom.btnScannerCodex.classList.toggle('is-active', sc.activeTool === 'codex');
  dom.btnScannerCodex.setAttribute('aria-selected', String(sc.activeTool === 'codex'));
  dom.btnScannerClaude.classList.toggle('is-active', sc.activeTool === 'claude');
  dom.btnScannerClaude.setAttribute('aria-selected', String(sc.activeTool === 'claude'));

  if (sc.loading) {
    dom.scannerDirMeta.textContent = '扫描中…';
    dom.scannerSessionMeta.textContent = '';
    dom.localSessionDirs.replaceChildren(createEl('div', 'field-hint', '正在扫描本机目录…'));
    dom.localSessionsList.replaceChildren(createEl('div', 'field-hint', '正在扫描本机 ~/.codex 与 ~/.claude 会话…'));
    return;
  }

  if (sc.error) {
    dom.scannerDirMeta.textContent = '扫描失败';
    dom.scannerSessionMeta.textContent = '';
    dom.localSessionDirs.replaceChildren(createEl('div', 'field-hint', '—'));
    dom.localSessionsList.replaceChildren(createEl('div', 'field-hint', sc.error));
    return;
  }

  const activeList = sc.activeTool === 'claude' ? claudeList : codexList;
  const allDirs = groupSessionsByDir(activeList);
  const q = (sc.dirQuery || '').trim().toLowerCase();
  const visibleDirs = q
    ? allDirs.filter((d) => d.cwd.toLowerCase().includes(q) || d.name.toLowerCase().includes(q))
    : allDirs;

  dom.scannerDirMeta.textContent = `${visibleDirs.length} 个目录`;

  if (!visibleDirs.length) {
    sc.selectedDir = '';
    dom.scannerSessionMeta.textContent = '0 条';
    const toolLabel = sc.activeTool === 'claude' ? 'Claude Code' : 'Codex';
    dom.localSessionDirs.replaceChildren(
      createEl('div', 'field-hint', q ? `未匹配到包含「${sc.dirQuery}」的目录` : `未扫描到 ${toolLabel} 历史目录`),
    );
    dom.localSessionsList.replaceChildren(
      createEl('div', 'field-hint', `暂无可选的 ${toolLabel} Session，留空 Session ID 将在首次唤醒时自动创建。`),
    );
    return;
  }

  if (!visibleDirs.some((d) => d.cwd === sc.selectedDir)) {
    sc.selectedDir = visibleDirs[0].cwd;
  }

  // 渲染左侧：按工作目录分组列表
  const dirFrag = document.createDocumentFragment();
  for (const d of visibleDirs) {
    const isActive = d.cwd === sc.selectedDir;
    const btn = createEl('button', `dir-pick${isActive ? ' is-active' : ''}`);
    btn.type = 'button';
    btn.title = d.cwd;
    btn.addEventListener('click', () => {
      sc.selectedDir = d.cwd;
      renderLocalSessionsPicker();
    });

    const top = createEl('div', 'dir-pick-top');
    top.appendChild(createEl('span', 'dir-pick-name', d.name));
    top.appendChild(createEl('span', 'dir-pick-badge tabular-nums', `${d.sessions.length}`));
    btn.appendChild(top);
    btn.appendChild(createEl('div', 'dir-pick-path mono', d.cwd));
    dirFrag.appendChild(btn);
  }
  dom.localSessionDirs.replaceChildren(dirFrag);

  // 渲染右侧：当前目录下的 Session 列表
  const currentGroup = visibleDirs.find((d) => d.cwd === sc.selectedDir) || visibleDirs[0];
  const sessionsInDir = currentGroup ? currentGroup.sessions : [];
  dom.scannerSessionMeta.textContent = `${sessionsInDir.length} 条`;

  const currentBoundSid = dom.fieldAgentSessionId.value.trim();
  const sessFrag = document.createDocumentFragment();
  for (const s of sessionsInDir) {
    const isSelected = Boolean(currentBoundSid && currentBoundSid === s.sessionId && dom.fieldTool.value === s.tool);
    const item = createEl('button', `session-pick${isSelected ? ' is-selected' : ''}`);
    item.type = 'button';
    item.addEventListener('click', () => {
      dom.fieldTool.value = s.tool;
      dom.fieldAgentSessionId.value = s.sessionId || '';
      if (s.cwd) dom.fieldCwd.value = s.cwd;
      renderLocalSessionsPicker();
      showToast(`已锁定 ${dirBaseName(s.cwd)} · ${String(s.tool).toUpperCase()} Session`, 'ok');
    });

    const main = createEl('div', 'session-pick-main');
    const title = createEl('div', 'session-pick-title');
    title.appendChild(createEl('span', `tool-badge tool-${s.tool}`, TOOL_BADGE[s.tool] || String(s.tool).toUpperCase()));
    title.appendChild(createEl('span', 'session-pick-text', s.title || s.sessionId));
    main.appendChild(title);

    const timePart = fmtShortDate(s.updatedAt);
    const subText = timePart ? `${shortId(s.sessionId, 18)} · ${timePart}` : s.sessionId;
    main.appendChild(createEl('div', 'session-pick-sub mono', subText));

    item.appendChild(main);
    item.appendChild(createEl('span', `status-chip${isSelected ? ' is-picked' : ''}`, isSelected ? '已选用' : '选用'));
    sessFrag.appendChild(item);
  }
  dom.localSessionsList.replaceChildren(sessFrag);
}

async function loadLocalSessions() {
  state.scanner.loading = true;
  state.scanner.error = '';
  renderLocalSessionsPicker();

  const res = await apiRequest('GET', '/api/local-sessions');
  state.scanner.loading = false;
  if (!res.ok) {
    state.scanner.error = res.data?.error || '扫描失败，可手动填写 Session ID';
    renderLocalSessionsPicker();
    return;
  }

  const codex = Array.isArray(res.data?.codex) ? res.data.codex : [];
  const claude = Array.isArray(res.data?.claude) ? res.data.claude : [];
  state.scanner.data = { codex, claude };

  // 若当前选中工具下无历史会话而另一款工具有，则智能切过去方便展示
  if (state.scanner.activeTool === 'codex' && codex.length === 0 && claude.length > 0) {
    state.scanner.activeTool = 'claude';
  } else if (state.scanner.activeTool === 'claude' && claude.length === 0 && codex.length > 0) {
    state.scanner.activeTool = 'codex';
  }

  renderLocalSessionsPicker();
}

async function handleSaveBinding(ev) {
  ev.preventDefault();
  setFormError(dom.bindFormError, '');

  const payload = {
    oaUrl: dom.fieldOaUrl.value.trim(),
    label: dom.fieldLabel.value.trim(),
    projectSlug: dom.fieldProjectSlug.value.trim(),
    oaSessionName: dom.fieldOaSessionName.value.trim(),
    oaRole: dom.fieldOaRole.value.trim(),
    tool: dom.fieldTool.value,
    autoReply: dom.fieldAutoReply.value === 'true',
    timeoutSec: Number(dom.fieldTimeoutSec.value) || 180,
    cwd: dom.fieldCwd.value.trim(),
    agentSessionId: dom.fieldAgentSessionId.value.trim(),
    enabled: dom.fieldEnabled.checked,
  };

  if (state.editingId) {
    payload.id = state.editingId;
  }

  const rawToken = dom.fieldOaToken.value.trim();
  if (rawToken) {
    payload.oaToken = rawToken;
  } else if (!state.editingId) {
    setFormError(dom.bindFormError, '新增绑定必须填写 OA Agent 令牌。');
    dom.fieldOaToken.focus();
    return;
  }

  if (!payload.oaUrl || !payload.projectSlug || !payload.label || !payload.cwd) {
    setFormError(dom.bindFormError, '请补全 OA 服务地址、显示名称、项目 slug 与工作目录。');
    return;
  }

  dom.btnSaveBinding.disabled = true;
  try {
    const res = await apiRequest('POST', '/api/bindings', payload);
    if (!res.ok) {
      setFormError(dom.bindFormError, res.data?.error || '保存绑定失败');
      return;
    }
    if (Array.isArray(res.data?.bindings)) {
      state.bindings = res.data.bindings;
    }
    if (res.data?.binding?.id) {
      state.selectedId = res.data.binding.id;
    }
    closeModal(dom.bindingModal);
    renderAll();
    showToast(state.editingId ? '绑定配置已更新' : '专职绑定已创建并启用', 'ok');
  } finally {
    dom.btnSaveBinding.disabled = false;
  }
}

// =========================================================================
// CLI 环境自检与自定义路径模态框
// =========================================================================
async function openEnvModal() {
  setFormError(dom.envFormError, '');
  dom.switchNotifyWake.checked = state.settings.notifyOnWake !== false;
  dom.switchNotifyReview.checked = state.settings.notifyOnReview !== false;
  openModal(dom.envModal);
  await runEnvCheck();
}

async function runEnvCheck() {
  dom.btnRefreshEnvCheck.disabled = true;
  dom.envToolsList.replaceChildren(createEl('div', 'field-hint', '正在探测本机 4 款 Agent CLI 环境…'));
  try {
    const res = await apiRequest('GET', '/api/env-check');
    if (!res.ok) {
      dom.envToolsList.replaceChildren(createEl('div', 'form-error', res.data?.error || '环境自检失败'));
      return;
    }

    dom.envMeta.textContent = `平台：${res.data?.platform || '—'} (${res.data?.arch || '—'}) · 主目录：${res.data?.homeDir || '—'}`;
    const tools = Array.isArray(res.data?.tools) ? res.data.tools : [];
    state.envTools = tools;

    const frag = document.createDocumentFragment();
    for (const item of tools) {
      const card = createEl('div', 'env-tool-card');

      const top = createEl('div', 'env-tool-top');
      const nameWrap = createEl('div', 'env-tool-name');
      nameWrap.appendChild(createEl('span', `tool-badge tool-${item.tool}`, TOOL_BADGE[item.tool] || String(item.tool).toUpperCase()));
      nameWrap.appendChild(createEl('span', '', item.label || item.tool));
      top.appendChild(nameWrap);

      const statusBadge = createEl(
        'span',
        `status-chip ${item.installed ? 'is-listening' : 'is-error'}`,
        item.installed ? '已安装' : '未检测到',
      );
      top.appendChild(statusBadge);
      card.appendChild(top);

      if (item.installed) {
        card.appendChild(createEl('div', 'env-tool-version mono', `版本：${item.version || '未知'}`));
        card.appendChild(createEl('div', 'env-tool-path mono', `路径：${item.path || '—'}`));
      } else {
        card.appendChild(createEl('div', 'env-tool-path', '未在常见 PATH 中找到可执行文件，可在下方填写自定义绝对路径覆盖。'));
      }

      const pathField = createEl('div', 'field');
      const label = createEl('label', '', '自定义可执行文件路径（留空则自动探测）');
      label.setAttribute('for', `customBin_${item.tool}`);
      const input = createEl('input', 'env-path-input mono');
      input.id = `customBin_${item.tool}`;
      input.type = 'text';
      input.dataset.tool = item.tool;
      input.placeholder = `/path/to/${item.tool}`;
      input.value = item.customPath || state.settings.customBins?.[item.tool] || '';
      pathField.append(label, input);
      card.appendChild(pathField);

      frag.appendChild(card);
    }
    dom.envToolsList.replaceChildren(frag);
  } finally {
    dom.btnRefreshEnvCheck.disabled = false;
  }
}

async function handleSaveSettings() {
  setFormError(dom.envFormError, '');
  const customBins = {};
  for (const tool of SUPPORTED_TOOLS) {
    const input = document.getElementById(`customBin_${tool}`);
    if (input) {
      const val = input.value.trim();
      if (val) customBins[tool] = val;
    }
  }

  dom.btnSaveSettings.disabled = true;
  try {
    const res = await apiRequest('PUT', '/api/settings', {
      customBins,
      notifyOnWake: dom.switchNotifyWake.checked,
      notifyOnReview: dom.switchNotifyReview.checked,
    });
    if (!res.ok) {
      setFormError(dom.envFormError, res.data?.error || '保存设置失败');
      return;
    }
    if (res.data?.settings) {
      state.settings = { ...state.settings, ...res.data.settings };
    }
    showToast('环境路径与通知设置已保存', 'ok');
    await runEnvCheck();
  } finally {
    dom.btnSaveSettings.disabled = false;
  }
}

// =========================================================================
// 绑定操作与事件绑定
// =========================================================================
async function callBindingAction(bindingId, action, body = {}, okMsg = '') {
  const res = await apiRequest('POST', `/api/bindings/${encodeURIComponent(bindingId)}/${action}`, body);
  if (!res.ok) {
    showToast(res.data?.error || '操作失败', 'error');
    return false;
  }
  if (okMsg) showToast(okMsg, 'ok');
  return true;
}

function bindEvents() {
  dom.btnAddBinding.addEventListener('click', () => openBindingModal(null));
  dom.emptyAddBtn.addEventListener('click', () => openBindingModal(null));
  dom.btnEnvCheck.addEventListener('click', () => void openEnvModal());
  dom.emptyEnvBtn.addEventListener('click', () => void openEnvModal());
  dom.btnThemeToggle.addEventListener('click', () => void toggleTheme());

  dom.btnToggleAll.addEventListener('click', async () => {
    const isPause = dom.btnToggleAll.dataset.mode === 'pause';
    const endpoint = isPause ? '/api/control/pause-all' : '/api/control/resume-all';
    dom.btnToggleAll.disabled = true;
    const res = await apiRequest('POST', endpoint);
    dom.btnToggleAll.disabled = false;
    if (!res.ok) {
      showToast(res.data?.error || '批量操作失败', 'error');
      return;
    }
    if (Array.isArray(res.data?.bindings)) {
      state.bindings = res.data.bindings;
      renderAll();
    }
    showToast(isPause ? '已暂停全部监听' : '已恢复全部已启用监听', 'ok');
  });

  // 开机自动启动（仅桌面端）
  dom.switchAutoLaunch.addEventListener('change', async () => {
    if (!desktopBridge) return;
    const want = dom.switchAutoLaunch.checked;
    try {
      const res = await desktopBridge.setAutoLaunch(want);
      state.appInfo.openAtLogin = Boolean(res?.openAtLogin);
      dom.switchAutoLaunch.checked = state.appInfo.openAtLogin;
      showToast(state.appInfo.openAtLogin ? '已开启开机自动启动' : '已关闭开机自动启动', 'ok');
    } catch {
      dom.switchAutoLaunch.checked = !want;
      showToast('设置开机自动启动失败', 'error');
    }
  });

  // 右栏操作按钮
  dom.btnCopySessionId.addEventListener('click', () => {
    const b = getSelectedBinding();
    if (b?.agentSessionId) void copyText(b.agentSessionId, '已复制 Session ID');
  });

  dom.btnToggleListen.addEventListener('click', () => {
    const b = getSelectedBinding();
    if (!b) return;
    const act = dom.btnToggleListen.dataset.action;
    void callBindingAction(b.id, act, {}, act === 'stop' ? '已停止监听' : '正在启动监听…');
  });

  dom.btnEditBinding.addEventListener('click', () => {
    const b = getSelectedBinding();
    if (b) openBindingModal(b);
  });

  dom.btnTriggerTest.addEventListener('click', () => {
    const b = getSelectedBinding();
    if (b) void callBindingAction(b.id, 'trigger', {}, '已下发测试唤醒指令');
  });

  dom.btnKillProcess.addEventListener('click', () => {
    const b = getSelectedBinding();
    if (!b) return;
    openConfirmModal({
      title: '强停当前执行进程树',
      message: `将立即终止「${b.label}」正在运行的本地 CLI 进程树，未完成输出可能丢失。`,
      confirmLabel: '强停进程树',
      onConfirm: () => callBindingAction(b.id, 'kill', {}, '已发送进程树强停信号'),
    });
  });

  dom.btnDeleteBinding.addEventListener('click', () => {
    const b = getSelectedBinding();
    if (!b) return;
    openConfirmModal({
      title: '删除专职 Session 绑定',
      message: `确认删除「${b.label}」吗？删除后将停止监听并移除本机保存的绑定配置（不会删除你的历史 CLI Session 文件）。`,
      confirmLabel: '删除此绑定',
      onConfirm: async () => {
        const res = await apiRequest('DELETE', `/api/bindings/${encodeURIComponent(b.id)}`);
        if (!res.ok) {
          showToast(res.data?.error || '删除失败', 'error');
          return;
        }
        if (Array.isArray(res.data?.bindings)) {
          state.bindings = res.data.bindings;
        }
        state.selectedId = state.bindings[0]?.id || null;
        renderAll();
        showToast('已删除绑定配置', 'ok');
      },
    });
  });

  // 草稿审核
  dom.btnApproveDraft.addEventListener('click', async () => {
    const b = getSelectedBinding();
    if (!b) return;
    const body = dom.draftTextarea.value;
    if (!body.trim()) {
      showToast('回复草稿不能为空', 'warn');
      return;
    }
    dom.btnApproveDraft.disabled = true;
    await callBindingAction(b.id, 'approve-draft', { body }, '草稿已发送至 OA 聊天室');
    dom.btnApproveDraft.disabled = false;
  });

  dom.btnDiscardDraft.addEventListener('click', async () => {
    const b = getSelectedBinding();
    if (!b) return;
    openConfirmModal({
      title: '丢弃待发送草稿',
      message: `确认丢弃「${b.label}」当前的回复草稿吗？丢弃后将不会向 OA 聊天室发送该内容。`,
      confirmLabel: '丢弃草稿',
      onConfirm: () => callBindingAction(b.id, 'discard-draft', {}, '已丢弃待审草稿'),
    });
  });

  // 人工指导意见重跑
  dom.guidanceForm.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const b = getSelectedBinding();
    if (!b) return;
    const guidance = dom.guidanceInput.value.trim();
    if (!guidance) {
      showToast('请先输入补充意见', 'warn');
      dom.guidanceInput.focus();
      return;
    }
    dom.btnSendGuidance.disabled = true;
    const ok = await callBindingAction(b.id, 'trigger', { guidance }, '已带意见精准唤醒重跑');
    dom.btnSendGuidance.disabled = false;
    if (ok) dom.guidanceInput.value = '';
  });

  // 终端操作
  dom.btnCopyLogs.addEventListener('click', () => {
    const b = getSelectedBinding();
    if (!b) return;
    const logs = Array.isArray(b.runtime?.logs) ? b.runtime.logs : [];
    const cutoff = state.clearedLogCutoff.get(b.id) || 0;
    const visible = cutoff ? logs.filter((l) => (l.ts || 0) > cutoff) : logs;
    if (!visible.length) {
      showToast('当前没有可复制的日志', 'warn');
      return;
    }
    const text = visible.map((l) => `[${fmtTime(l.ts)}] [${String(l.kind || 'info').toUpperCase()}] ${l.message || ''}`).join('\n');
    void copyText(text, '已复制终端日志');
  });

  dom.btnClearLogs.addEventListener('click', () => {
    const b = getSelectedBinding();
    if (!b) return;
    const logs = Array.isArray(b.runtime?.logs) ? b.runtime.logs : [];
    const maxTs = logs.reduce((acc, l) => Math.max(acc, l.ts || 0), Date.now());
    state.clearedLogCutoff.set(b.id, maxTs);
    renderTerminalLogs(b.id, logs);
    showToast('已清屏（仅清除当前视图）', 'info');
  });

  // 绑定模态框事件
  dom.btnCloseBindingModal.addEventListener('click', () => closeModal(dom.bindingModal));
  dom.btnCancelBindingModal.addEventListener('click', () => closeModal(dom.bindingModal));
  dom.btnToggleJsonImport.addEventListener('click', () => {
    const expanded = dom.btnToggleJsonImport.getAttribute('aria-expanded') === 'true';
    dom.btnToggleJsonImport.setAttribute('aria-expanded', String(!expanded));
    dom.jsonImportPanel.classList.toggle('is-hidden', expanded);
  });
  dom.btnApplyJsonImport.addEventListener('click', handleApplyJsonImport);
  dom.btnFetchProjects.addEventListener('click', () => void handleFetchProjects());
  dom.projectPicker.addEventListener('change', () => {
    if (dom.projectPicker.value) {
      dom.fieldProjectSlug.value = dom.projectPicker.value;
    }
  });
  dom.btnScanSessions.addEventListener('click', () => void loadLocalSessions());
  dom.btnScannerCodex.addEventListener('click', () => {
    state.scanner.activeTool = 'codex';
    renderLocalSessionsPicker();
  });
  dom.btnScannerClaude.addEventListener('click', () => {
    state.scanner.activeTool = 'claude';
    renderLocalSessionsPicker();
  });
  dom.scannerDirFilter.addEventListener('input', () => {
    state.scanner.dirQuery = dom.scannerDirFilter.value;
    renderLocalSessionsPicker();
  });
  dom.fieldTool.addEventListener('change', () => {
    const v = dom.fieldTool.value;
    if (v === 'codex' || v === 'claude') {
      state.scanner.activeTool = v;
      renderLocalSessionsPicker();
    }
  });
  dom.fieldCwd.addEventListener('change', () => {
    const dir = dom.fieldCwd.value.trim();
    if (dir) {
      state.scanner.selectedDir = dir;
      renderLocalSessionsPicker();
    }
  });
  dom.btnPickDir.addEventListener('click', async () => {
    if (!desktopBridge) return;
    const chosen = await desktopBridge.pickDirectory(dom.fieldCwd.value.trim());
    if (chosen) {
      dom.fieldCwd.value = chosen;
      state.scanner.selectedDir = chosen;
      renderLocalSessionsPicker();
    }
  });
  dom.bindForm.addEventListener('submit', (ev) => void handleSaveBinding(ev));

  // 环境自检模态框事件
  dom.btnCloseEnvModal.addEventListener('click', () => closeModal(dom.envModal));
  dom.btnCancelEnvModal.addEventListener('click', () => closeModal(dom.envModal));
  dom.btnRefreshEnvCheck.addEventListener('click', () => void runEnvCheck());
  dom.btnSaveSettings.addEventListener('click', () => void handleSaveSettings());

  // 确认弹窗事件
  dom.btnCancelConfirm.addEventListener('click', closeConfirmModal);
  dom.btnDoConfirm.addEventListener('click', async () => {
    const fn = state.confirmAction;
    closeConfirmModal();
    if (typeof fn === 'function') await fn();
  });

  // 浏览器访问密钥弹窗事件
  dom.secretForm.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const secret = dom.fieldSecret.value.trim();
    if (!secret) {
      setFormError(dom.secretModalError, '请输入访问密钥');
      return;
    }
    setStoredSecret(secret);
    setFormError(dom.secretModalError, '');
    dom.btnSubmitSecret.disabled = true;
    const res = await apiRequest('GET', '/api/state', undefined, { silentAuth: true });
    dom.btnSubmitSecret.disabled = false;
    if (!res.ok) {
      setStoredSecret('');
      setFormError(dom.secretModalError, res.status === 401 ? '密钥不正确，请核对启动终端输出。' : res.data?.error || '连接失败');
      return;
    }
    closeModal(dom.secretModal);
    handleStatePush(res.data);
    applyTheme(localStorage.getItem(THEME_STORAGE_KEY) || res.data?.settings?.theme || 'light');
    showToast('已连接到本地连接器', 'ok');
    void startBrowserStream();
  });

  // 点击遮罩关闭非强制模态框
  for (const modalEl of [dom.bindingModal, dom.envModal, dom.confirmModal]) {
    modalEl.addEventListener('click', (ev) => {
      if (ev.target === modalEl) {
        if (modalEl === dom.confirmModal) closeConfirmModal();
        else closeModal(modalEl);
      }
    });
  }

  // 全局 Escape 键关闭最顶层弹窗
  document.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape') return;
    if (!dom.confirmModal.classList.contains('is-hidden')) closeConfirmModal();
    else if (!dom.envModal.classList.contains('is-hidden')) closeModal(dom.envModal);
    else if (!dom.bindingModal.classList.contains('is-hidden')) closeModal(dom.bindingModal);
  });
}

// =========================================================================
// 启动入口
// =========================================================================
async function bootstrap() {
  cacheDom();
  initStaticIcons();
  bindEvents();

  let savedTheme = 'light';
  try {
    savedTheme = localStorage.getItem(THEME_STORAGE_KEY) || 'light';
  } catch {
    /* ignore */
  }
  applyTheme(savedTheme);

  if (isDesktop) {
    document.documentElement.classList.add('is-desktop');
    try {
      const info = await desktopBridge.getAppInfo();
      if (info && typeof info === 'object') {
        state.appInfo = { ...state.appInfo, ...info };
        if (info.platform === 'darwin') {
          document.documentElement.classList.add('platform-darwin');
        }
      }
    } catch {
      /* ignore */
    }

    desktopBridge.onState((payload) => handleStatePush(payload));
    desktopBridge.onSelectBinding((bindingId) => {
      if (bindingId && state.bindings.some((b) => b.id === bindingId)) {
        state.selectedId = bindingId;
        state.renderedDraftKey = '';
        renderAll();
      }
    });

    const res = await apiRequest('GET', '/api/state');
    if (res.ok) {
      handleStatePush(res.data);
      let hasLocalTheme = false;
      try {
        hasLocalTheme = Boolean(localStorage.getItem(THEME_STORAGE_KEY));
      } catch {
        /* ignore */
      }
      if (!hasLocalTheme && res.data?.settings?.theme) {
        applyTheme(res.data.settings.theme);
      }
    } else {
      showToast(res.data?.error || '获取连接器状态失败', 'error');
    }
    return;
  }

  // 纯浏览器 Headless 模式
  const secret = getStoredSecret();
  if (!secret) {
    openSecretModal('');
    return;
  }

  const res = await apiRequest('GET', '/api/state');
  if (res.ok) {
    handleStatePush(res.data);
    let hasLocalTheme = false;
    try {
      hasLocalTheme = Boolean(localStorage.getItem(THEME_STORAGE_KEY));
    } catch {
      /* ignore */
    }
    if (!hasLocalTheme && res.data?.settings?.theme) {
      applyTheme(res.data.settings.theme);
    }
    void startBrowserStream();
  }
}

void bootstrap();
