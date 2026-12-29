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
  folder: [['path', { d: 'M3 6a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2ZM3 10h18' }]],
  file: [['path', { d: 'M6 3h8l5 5v13H5V3h1ZM14 3v6h5M9 13h6M9 17h4' }]],
  chat: [['path', { d: 'M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-5 3v-4a2 2 0 0 1-1-2V6a2 2 0 0 1 2-2ZM8 9h8M8 13h5' }]],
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
  sliders: [
    ['line', { x1: '4', x2: '20', y1: '6', y2: '6' }],
    ['line', { x1: '4', x2: '20', y1: '12', y2: '12' }],
    ['line', { x1: '4', x2: '20', y1: '18', y2: '18' }],
    ['circle', { cx: '9', cy: '6', r: '2' }],
    ['circle', { cx: '15', cy: '12', r: '2' }],
    ['circle', { cx: '10', cy: '18', r: '2' }],
  ],
  userCheck: [
    ['path', { d: 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2' }],
    ['circle', { cx: '9', cy: '7', r: '4' }],
    ['polyline', { points: '16 11 18 13 22 9' }],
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
    version: '1.1.0',
    platform: '',
    arch: '',
    homeDir: '',
    openAtLogin: false,
    encryptionActive: false,
  },
  selectedId: null,
  editingId: null,
  fetchProjectsSeq: 0,
  renderedDraftKey: '',
  clearedLogCutoff: new Map(), // bindingId -> ts，支持清屏而不删服务端历史
  streamAbort: null,
  streamReconnectTimer: null,
  confirmAction: null,
  envTools: [],
  theme: 'light',
  sessionBindMode: 'existing', // 'existing' | 'new'
  existingSelection: null, // { tool, agentSessionId, sessionTitle, cwd } | null
  newManualSessionId: '',
  verifiedAgentName: '',
  verifiedDepartmentName: '',
  agentProfile: null,
  autoFillDirty: {
    label: false,
    oaSessionName: false,
    oaRole: false,
  },
  scanner: {
    loading: false,
    error: '',
    data: { codex: [], claude: [] },
    activeTool: 'codex',
    selectedDir: '',
    dirQuery: '',
  },
  authMode: 'manual', // 'account' | 'manual'
  myAgents: [],
  myAgentsOaUrl: '',
  myAgentsLoading: false,
  myAgentsSeq: 0,
  nasAgentTarget: null, // { spaceSlug, spaceName, relativePath, entryKind }
  nasAgentMcpSeq: 0,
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
    'detailProject', 'detailParticipant', 'detailLastTask', 'detailToolBadge', 'detailSessionId', 'btnCopySessionId',
    'detailCwd', 'btnToggleListen', 'btnEditBinding', 'btnTriggerTest', 'btnKillProcess', 'btnDeleteBinding',
    'detailLockedAlert', 'lockedAlertIcon', 'detailErrorAlert', 'errorAlertIcon', 'detailErrorText',
    'localTaskCard', 'localTaskTarget', 'localTaskStatus', 'btnCopyLocalTask', 'btnCloseLocalTask',
    'localTaskInstruction', 'localTaskError', 'localTaskOutput',
    'draftCard', 'draftIcon', 'draftThreadId', 'draftTime', 'draftTextarea', 'btnDiscardDraft', 'btnApproveDraft',
    'guidanceForm', 'guidanceIcon', 'guidanceInput', 'btnSendGuidance',
    'terminalStatusDot', 'terminalLogCount', 'btnCopyLogs', 'btnClearLogs', 'terminalBody',
    'bindingModal', 'bindingModalTitle', 'btnCloseBindingModal',
    'btnToggleJsonImport', 'jsonImportIcon', 'jsonImportChevron', 'jsonImportPanel',
    'jsonImportInput', 'btnApplyJsonImport', 'jsonImportHint',
    'authModeSwitch', 'btnAuthModeAccount', 'btnAuthModeManual',
    'accountAgentPane', 'accountIdentityBadge', 'btnRefreshMyAgents', 'fieldAccountAgent',
    'accountAgentFeedback', 'accountAgentDupWarn', 'manualAuthPane',
    'bindForm', 'fieldId', 'fieldOaUrl', 'fieldLabel', 'fieldOaToken', 'oaTokenHint',
    'btnVerifyProfile', 'fetchProjectsFeedback',
    'agentProfileCard', 'agentProfileIcon', 'agentProfileName', 'agentProfileBadge', 'agentProfileSub', 'agentProfileNote',
    'btnBindModeExisting', 'btnBindModeNew', 'existingSessionPane', 'newSessionPane',
    'syncMcpWrap', 'fieldSyncMcp', 'fieldSyncMcpLabel',
    'selectedSessionSummary', 'selectedSessionIcon', 'selectedSessionTool', 'selectedSessionTitle',
    'selectedSessionOrigin', 'selectedSessionCwd', 'selectedSessionSid',
    'btnToggleAdvanced', 'advancedIcon', 'advancedSummary', 'advancedChevron', 'advancedPanel',
    'fieldScopeMode', 'singleProjectFields', 'projectPickerWrap', 'projectPicker',
    'btnFetchProjects', 'fieldProjectSlug', 'singleProjectFeedback',
    'fieldOaSessionName', 'fieldOaRole', 'fieldTool',
    'fieldAutoReply', 'fieldTimeoutSec', 'fieldCwd', 'btnPickDir',
    'fieldAgentSessionId', 'fieldEnabled',
    'btnScanSessions', 'btnScannerCodex', 'btnScannerClaude',
    'scannerCodexCount', 'scannerClaudeCount', 'scannerDirFilter',
    'scannerDirMeta', 'scannerSessionMeta', 'localSessionDirs', 'localSessionsList',
    'bindFormError', 'btnCancelBindingModal', 'btnSaveBinding',
    'nasAgentModal', 'nasAgentForm', 'btnCloseNasAgentModal',
    'nasAgentTargetKind', 'nasAgentTargetPath', 'nasAgentBinding', 'btnNasAgentNewBinding',
    'nasAgentBindingHint', 'nasAgentSyncMcpWrap', 'nasAgentSyncMcp', 'nasAgentSyncMcpLabel',
    'btnPromptSummary', 'btnPromptSpec', 'btnPromptList', 'nasAgentInstruction',
    'nasAgentFormError', 'btnCancelNasAgentModal', 'btnSubmitNasAgent',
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
  setIcon(dom.btnCloseNasAgentModal, 'x', 16, 1.8);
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
  setIcon(dom.agentProfileIcon, 'userCheck', 16, 1.75);
  setIcon(dom.selectedSessionIcon, 'check', 16, 1.85);
  setIcon(dom.advancedIcon, 'sliders', 14, 1.75);
  setIcon(dom.advancedChevron, 'chevronDown', 14, 1.8);
  setIcon(dom.secretModalIcon, 'lock', 18, 1.75);
  setIcon(dom.confirmIconWrap, 'alert', 19, 1.8);
}

// =========================================================================
// Toast 提示与通用表单错误
// =========================================================================
function showToast(message, kind = 'info') {
  // 最多保留 2 条同屏提示，避免高频操作时堆叠遮挡底部操作区
  while (dom.toastContainer.children.length >= 2) {
    dom.toastContainer.firstElementChild?.remove();
  }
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
    if (res.status === 401 && data.code === 'connector_auth' && !opts.silentAuth) {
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
  if (payload.oaAccount) updateAccount(payload.oaAccount);
  if (payload.transfers) updateTransfers(payload.transfers);
  if (payload.type === 'transfer' || payload.type === 'oa-account') return;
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
  const version = state.appInfo.version || '1.1.0';
  dom.appVersion.textContent = version.startsWith('v') ? version : `v${version}`;

  const encrypted = Boolean(state.settings.encryptionActive || state.appInfo.encryptionActive);
  dom.cryptoBadge.classList.toggle('is-encrypted', encrypted);
  setIcon(dom.cryptoIcon, encrypted ? 'shield' : 'lock', 12, 1.8);
  if (encrypted) {
    const plat = state.appInfo.platform;
    dom.cryptoBadgeText.textContent =
      plat === 'darwin' ? 'Keychain 已加密' : plat === 'win32' ? 'DPAPI 已加密' : '系统钥匙串已加密';
  } else {
    dom.cryptoBadgeText.textContent = '本地 0600 保护';
  }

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
    const isGlobalScope = (b.scopeMode || (b.projectSlug ? 'single' : 'all')) === 'all';
    if (isGlobalScope) {
      const countText = rt.authorizedProjectCount !== null && rt.authorizedProjectCount !== undefined
        ? String(rt.authorizedProjectCount)
        : '—';
      const labelText = `全项目接活 · ${countText} 个项目`;
      const projEl = createEl('span', 'bind-card-project', b.agentName ? `${b.agentName} · ${labelText}` : labelText);
      projEl.title = projEl.textContent;
      bottom.appendChild(projEl);
    } else {
      const projText = `${b.projectSlug}${rt.participantId ? ` (${rt.participantId})` : ''}`;
      const projEl = createEl('span', 'bind-card-project mono', projText);
      projEl.title = projText;
      bottom.appendChild(projEl);
    }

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

  renderThread(b);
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

  const isGlobalScope = (b.scopeMode || (b.projectSlug ? 'single' : 'all')) === 'all';
  if (isGlobalScope) {
    const countText = rt.authorizedProjectCount !== null && rt.authorizedProjectCount !== undefined
      ? String(rt.authorizedProjectCount)
      : '—';
    dom.detailProject.textContent = `全项目自动接活（已授权 ${countText} 个项目）`;
    dom.detailProject.classList.remove('mono');
    dom.detailParticipant.textContent = b.oaSessionName || 'worker';
    if (rt.lastTask?.projectName || rt.lastTask?.projectSlug) {
      const taskProj = rt.lastTask.projectName || rt.lastTask.projectSlug;
      const taskTitle = rt.lastTask.threadTitle ? ` · ${rt.lastTask.threadTitle}` : '';
      dom.detailLastTask.textContent = `最近接活：${taskProj}${taskTitle}`;
      dom.detailLastTask.title = dom.detailLastTask.textContent;
      dom.detailLastTask.classList.remove('is-hidden');
    } else {
      dom.detailLastTask.textContent = '';
      dom.detailLastTask.classList.add('is-hidden');
    }
  } else {
    dom.detailProject.textContent = `${b.projectSlug} / ${b.oaSessionName}`;
    dom.detailProject.classList.add('mono');
    dom.detailParticipant.textContent = rt.participantId || '未接入';
    dom.detailLastTask.textContent = '';
    dom.detailLastTask.classList.add('is-hidden');
  }

  dom.detailToolBadge.className = `tool-badge tool-${b.tool}`;
  dom.detailToolBadge.textContent = TOOL_BADGE[b.tool] || String(b.tool).toUpperCase();
  if (b.agentSessionId) {
    if (b.sessionTitle) {
      dom.detailSessionId.textContent = `${b.sessionTitle} (${shortId(b.agentSessionId, 10)})`;
      dom.detailSessionId.classList.remove('mono');
      dom.detailSessionId.title = `${b.sessionTitle}\n${b.agentSessionId}`;
    } else {
      dom.detailSessionId.textContent = b.agentSessionId;
      dom.detailSessionId.classList.add('mono');
      dom.detailSessionId.title = b.agentSessionId;
    }
  } else {
    dom.detailSessionId.textContent = '首次唤醒自动创建';
    dom.detailSessionId.classList.remove('mono');
    dom.detailSessionId.title = '';
  }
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

  // 最近本地 NAS 资料协作结果卡
  renderLocalTaskCard(b);

  // 待审核草稿卡（保留用户正在编辑的文本，仅在草稿版本变化时重置）
  if (rt.pendingDraft) {
    dom.draftCard.classList.remove('is-hidden');
    const draft = rt.pendingDraft;
    const draftProj = draft.projectName || draft.projectSlug || '';
    dom.draftThreadId.textContent = draftProj ? `${draftProj} · ${draft.threadId || '—'}` : (draft.threadId || '—');
    dom.draftTime.textContent = draft.createdAt ? fmtTime(draft.createdAt) : '';
    const nextDraftKey = `${b.id}:${draft.projectSlug || ''}:${draft.createdAt || ''}:${draft.threadId || ''}`;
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

function renderLocalTaskCard(b) {
  const task = b?.runtime?.lastLocalTask;
  if (!task) {
    dom.localTaskCard.classList.add('is-hidden');
    return;
  }
  dom.localTaskCard.classList.remove('is-hidden');
  const pathText = task.relativePath || '/';
  const kindText = task.entryKind === 'dir' ? ' (目录)' : '';
  dom.localTaskTarget.textContent = `NAS空间: ${task.spaceSlug || '—'} | ${pathText}${kindText}`;
  dom.localTaskTarget.title = task.spaceName ? `${task.spaceName} (${task.spaceSlug}) · ${pathText}` : pathText;

  const statusMap = {
    running: { cls: 'is-running', text: '执行中…' },
    done: { cls: 'is-listening', text: '已完成' },
    error: { cls: 'is-error', text: '执行失败' },
  };
  const info = statusMap[task.status] || { cls: 'is-stopped', text: String(task.status || '未知') };
  dom.localTaskStatus.className = `status-chip ${info.cls}`;
  dom.localTaskStatus.textContent = info.text;

  dom.localTaskInstruction.textContent = `指令：${task.instruction || '—'}`;
  setFormError(dom.localTaskError, task.error || '');

  const output = task.replyText
    ? String(task.replyText)
    : task.status === 'running'
      ? 'Agent 正在本地读取并分析该 NAS 资源，请稍候…（实时过程见下方终端）'
      : '（暂无正文输出）';
  dom.localTaskOutput.textContent = output;
  dom.btnCopyLocalTask.disabled = !task.replyText;
  dom.btnCloseLocalTask.disabled = task.status === 'running';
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
  if (el === dom.bindingModal) {
    cancelPendingFetchProjects();
    state.myAgentsSeq += 1;
  }
  if (el === dom.nasAgentModal) {
    state.nasAgentMcpSeq += 1;
  }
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
// 新增 / 编辑绑定模态框（2 步极简主流程 + 折叠高级选项）
// =========================================================================
function setJsonImportExpanded(expanded) {
  dom.btnToggleJsonImport.setAttribute('aria-expanded', String(Boolean(expanded)));
  dom.jsonImportPanel.classList.toggle('is-hidden', !expanded);
}

function setAdvancedExpanded(expanded) {
  dom.btnToggleAdvanced.setAttribute('aria-expanded', String(Boolean(expanded)));
  dom.advancedPanel.classList.toggle('is-hidden', !expanded);
}

function updateAdvancedSummary() {
  const scope = dom.fieldScopeMode.value;
  const timeout = Number(dom.fieldTimeoutSec.value) || 180;
  const slug = dom.fieldProjectSlug.value.trim();
  const scopeText = scope === 'single' ? `单项目兼容${slug ? ` (${slug})` : ''}` : '全项目接活';
  const parts = [scopeText];
  if (timeout !== 180) parts.push(`${timeout}s`);
  if (!dom.fieldEnabled.checked) parts.push('保存后暂不监听');
  dom.advancedSummary.textContent = parts.join(' · ');
}

function syncScopeModeUi() {
  const isSingle = dom.fieldScopeMode.value === 'single';
  dom.singleProjectFields.classList.toggle('is-hidden', !isSingle);
  updateAdvancedSummary();
}

function isAccountReady() {
  return Boolean(nas.account.loggedIn && !nas.account.mustChangePassword);
}

function normalizeUrlForCompare(raw) {
  const text = String(raw || '').trim();
  if (!text) return '';
  try {
    const u = new URL(text);
    const cleanPath = u.pathname.replace(/\/+$/, '');
    return `${u.origin.toLowerCase()}${cleanPath}`;
  } catch {
    return text.replace(/\/+$/, '').toLowerCase();
  }
}

function isSameMcpUrl(configuredUrl, oaUrl) {
  const base = String(oaUrl || '').trim().replace(/\/+$/, '');
  if (!configuredUrl || !base) return false;
  return normalizeUrlForCompare(configuredUrl) === normalizeUrlForCompare(`${base}/mcp`);
}

function getCurrentModalTool() {
  if (state.sessionBindMode === 'existing') {
    return state.existingSelection?.tool || state.scanner.activeTool || '';
  }
  return dom.fieldTool.value || '';
}

function updateSyncMcpVisibility() {
  const tool = getCurrentModalTool();
  const supportsMcp = tool === 'codex' || tool === 'claude';
  const eligible =
    state.authMode === 'account' ||
    !state.editingId ||
    dom.fieldOaToken.value.trim().length > 0;
  const visible = supportsMcp && eligible;
  dom.syncMcpWrap.classList.toggle('is-hidden', !visible);
  if (visible) {
    const clientName = tool === 'claude' ? 'Claude Code' : 'Codex CLI';
    dom.fieldSyncMcpLabel.textContent = `保存时同步将该岗位 OA MCP（含部门 NAS 权限）写入本机 ${clientName} 配置`;
  }
}

function updateAccountIdentityBadge() {
  const userName = nas.account.user?.displayName || nas.account.user?.username || '已登录员工';
  const oaUrl = state.myAgentsOaUrl || nas.account.oaUrl || '';
  dom.accountIdentityBadge.textContent = oaUrl ? `${userName} · ${oaUrl}` : userName;
}

function formatAgentOptionText(a) {
  if (a.isBrain) {
    const extra = [a.departmentName, a.positionTitle].filter(Boolean).join(' · ');
    return extra ? `[总大脑] ${a.name} · ${extra}` : `[总大脑] ${a.name}`;
  }
  const dept = a.departmentName ? ` · ${a.departmentName}` : '';
  const pos = a.positionTitle ? `（${a.positionTitle}）` : '';
  return `${a.name}${dept}${pos}`;
}

function getSelectedAccountAgent() {
  const id = Number(dom.fieldAccountAgent.value);
  if (!Number.isInteger(id) || id <= 0) return null;
  return state.myAgents.find((a) => a.id === id) || null;
}

function checkDuplicateAccountAgent() {
  if (state.authMode !== 'account' || state.editingId) {
    setInlineFeedback(dom.accountAgentDupWarn, '');
    return;
  }
  const agent = getSelectedAccountAgent();
  if (!agent) {
    setInlineFeedback(dom.accountAgentDupWarn, '');
    return;
  }
  const targetOa = normalizeUrlForCompare(state.myAgentsOaUrl || nas.account.oaUrl);
  const dup = state.bindings.find((b) => {
    const scope = b.scopeMode || (b.projectSlug ? 'single' : 'all');
    return (
      b.enabled &&
      scope === 'all' &&
      normalizeUrlForCompare(b.oaUrl) === targetOa &&
      b.agentName === agent.name
    );
  });
  if (dup) {
    setInlineFeedback(
      dom.accountAgentDupWarn,
      `温和提醒：已有绑定「${dup.label}」正在全项目监听同一岗位（${agent.name}），两条会话同时全项目监听可能会重复响应。如仅需分工，建议在高级选项中限定单个项目。`,
      'warn',
    );
  } else {
    setInlineFeedback(dom.accountAgentDupWarn, '');
  }
}

function applySelectedAccountAgent() {
  const agent = getSelectedAccountAgent();
  if (!agent) {
    checkDuplicateAccountAgent();
    return;
  }
  if (!state.autoFillDirty.label || !dom.fieldLabel.value.trim()) {
    dom.fieldLabel.value = !agent.isBrain && agent.departmentName
      ? `${agent.departmentName} · ${agent.name}`
      : agent.name;
  }
  const autoRole = agent.dutySummary || agent.positionTitle || agent.name || '';
  if (autoRole && (!state.autoFillDirty.oaRole || !dom.fieldOaRole.value.trim())) {
    dom.fieldOaRole.value = autoRole;
  }
  checkDuplicateAccountAgent();
}

function renderAccountAgentOptions(preserveId = null) {
  const list = state.myAgents;
  const frag = document.createDocumentFragment();
  if (!list.length) {
    const emptyOpt = new Option('当前账号下暂无可用岗位 Agent', '');
    emptyOpt.disabled = true;
    frag.appendChild(emptyOpt);
    dom.fieldAccountAgent.replaceChildren(frag);
    dom.fieldAccountAgent.value = '';
    checkDuplicateAccountAgent();
    return;
  }
  for (const a of list) {
    frag.appendChild(new Option(formatAgentOptionText(a), String(a.id)));
  }
  dom.fieldAccountAgent.replaceChildren(frag);
  const keep = preserveId && list.some((a) => String(a.id) === String(preserveId))
    ? String(preserveId)
    : String(list[0].id);
  dom.fieldAccountAgent.value = keep;
  applySelectedAccountAgent();
}

async function loadMyAgents() {
  if (!isAccountReady()) {
    state.myAgents = [];
    renderAccountAgentOptions();
    setInlineFeedback(dom.accountAgentFeedback, '请先去左侧「资料库」登录员工账号并完成改密。', 'warn');
    return;
  }
  const reqSeq = ++state.myAgentsSeq;
  state.myAgentsLoading = true;
  dom.btnRefreshMyAgents.disabled = true;
  dom.btnRefreshMyAgents.textContent = '刷新中…';
  setInlineFeedback(dom.accountAgentFeedback, '');
  const prevValue = dom.fieldAccountAgent.value;
  try {
    const res = await apiRequest('GET', '/api/oa/my-agents');
    if (reqSeq !== state.myAgentsSeq || dom.bindingModal.classList.contains('is-hidden') || state.authMode !== 'account') {
      return;
    }
    if (!res.ok) {
      state.myAgents = [];
      renderAccountAgentOptions();
      setInlineFeedback(dom.accountAgentFeedback, res.data?.error || '拉取账号岗位失败，可点击「刷新岗位」重试或切回手动填写令牌', 'error');
      return;
    }
    state.myAgentsOaUrl = res.data?.oaUrl || nas.account.oaUrl || '';
    state.myAgents = Array.isArray(res.data?.agents) ? res.data.agents : [];
    updateAccountIdentityBadge();
    renderAccountAgentOptions(prevValue);
    if (!state.myAgents.length) {
      setInlineFeedback(dom.accountAgentFeedback, '当前登录账号下未查询到可用岗位 Agent，可联系管理员分配或切换手动填写令牌。', 'warn');
    }
  } finally {
    if (reqSeq === state.myAgentsSeq) {
      state.myAgentsLoading = false;
      dom.btnRefreshMyAgents.disabled = false;
      dom.btnRefreshMyAgents.textContent = '刷新岗位';
    }
  }
}

function setAuthMode(mode, { fetchAgents = true, silentToast = false } = {}) {
  const wantAccount = mode === 'account';
  if (wantAccount) {
    if (state.editingId) {
      if (!silentToast) showToast('编辑既有绑定仅支持手动维护地址与令牌', 'info');
      return;
    }
    if (!isAccountReady()) {
      if (!silentToast) showToast('请先去左侧「资料库」登录员工账号并完成改密', 'warn');
      state.authMode = 'manual';
      dom.btnAuthModeAccount.classList.remove('is-active');
      dom.btnAuthModeAccount.setAttribute('aria-selected', 'false');
      dom.btnAuthModeManual.classList.add('is-active');
      dom.btnAuthModeManual.setAttribute('aria-selected', 'true');
      dom.accountAgentPane.classList.add('is-hidden');
      dom.manualAuthPane.classList.remove('is-hidden');
      updateSyncMcpVisibility();
      return;
    }
  }

  state.authMode = wantAccount ? 'account' : 'manual';
  dom.btnAuthModeAccount.classList.toggle('is-active', wantAccount);
  dom.btnAuthModeAccount.setAttribute('aria-selected', String(wantAccount));
  dom.btnAuthModeManual.classList.toggle('is-active', !wantAccount);
  dom.btnAuthModeManual.setAttribute('aria-selected', String(!wantAccount));
  dom.accountAgentPane.classList.toggle('is-hidden', !wantAccount);
  dom.manualAuthPane.classList.toggle('is-hidden', wantAccount);

  if (wantAccount) {
    updateAccountIdentityBadge();
    setFormError(dom.bindFormError, '');
    if (fetchAgents) void loadMyAgents();
    else checkDuplicateAccountAgent();
  } else {
    state.myAgentsSeq += 1;
    setInlineFeedback(dom.accountAgentDupWarn, '');
    setInlineFeedback(dom.accountAgentFeedback, '');
  }
  updateSyncMcpVisibility();
}

function setSessionBindMode(mode) {
  const next = mode === 'new' ? 'new' : 'existing';
  if (state.sessionBindMode === 'new' && next !== 'new') {
    // 切换离开空白模式前记住手动填写的 Session ID，绝不让 existing 的 ID 串进来
    state.newManualSessionId = dom.fieldAgentSessionId.value.trim();
  }
  state.sessionBindMode = next;
  const isExisting = next === 'existing';

  dom.btnBindModeExisting.classList.toggle('is-active', isExisting);
  dom.btnBindModeExisting.setAttribute('aria-selected', String(isExisting));
  dom.btnBindModeNew.classList.toggle('is-active', !isExisting);
  dom.btnBindModeNew.setAttribute('aria-selected', String(!isExisting));

  dom.existingSessionPane.classList.toggle('is-hidden', !isExisting);
  dom.newSessionPane.classList.toggle('is-hidden', isExisting);

  if (isExisting) {
    renderSelectedSessionSummary();
    renderLocalSessionsPicker();
  } else {
    dom.fieldAgentSessionId.value = state.newManualSessionId || '';
    if (!dom.fieldCwd.value.trim() && state.appInfo.homeDir) {
      dom.fieldCwd.value = state.appInfo.homeDir;
    }
  }
  updateSyncMcpVisibility();
}

function isSessionInScannedList(sel) {
  if (!sel || !sel.agentSessionId) return false;
  const list = sel.tool === 'claude' ? state.scanner.data?.claude : state.scanner.data?.codex;
  return Array.isArray(list) && list.some((s) => s.sessionId === sel.agentSessionId && s.tool === sel.tool);
}

function renderSelectedSessionSummary() {
  const sel = state.existingSelection;
  if (!sel || !sel.agentSessionId) {
    dom.selectedSessionSummary.classList.add('is-hidden');
    return;
  }
  dom.selectedSessionSummary.classList.remove('is-hidden');
  dom.selectedSessionTool.className = `tool-badge tool-${sel.tool}`;
  dom.selectedSessionTool.textContent = TOOL_BADGE[sel.tool] || String(sel.tool).toUpperCase();
  dom.selectedSessionTitle.textContent = sel.sessionTitle || sel.agentSessionId;
  dom.selectedSessionTitle.title = sel.sessionTitle || sel.agentSessionId;
  dom.selectedSessionCwd.textContent = sel.cwd || '—';
  dom.selectedSessionCwd.title = sel.cwd || '';
  dom.selectedSessionSid.textContent = shortId(sel.agentSessionId, 16);
  dom.selectedSessionSid.title = sel.agentSessionId;

  const showLegacyOrigin = !state.scanner.loading && !isSessionInScannedList(sel);
  dom.selectedSessionOrigin.classList.toggle('is-hidden', !showLegacyOrigin);
}

function resetAgentProfileCard() {
  state.agentProfile = null;
  state.verifiedAgentName = '';
  state.verifiedDepartmentName = '';
  dom.agentProfileCard.classList.add('is-hidden');
  dom.agentProfileCard.classList.remove('is-legacy');
  dom.agentProfileNote.classList.add('is-hidden');
  dom.agentProfileNote.textContent = '';
}

function renderAgentProfileCard(data) {
  if (!data || typeof data !== 'object') {
    resetAgentProfileCard();
    return;
  }

  const isLegacy = Boolean(data.legacyOaServer || data.legacyTokenUnsupported);
  const agent = data.agent || null;
  const projects = Array.isArray(data.authorizedProjects) ? data.authorizedProjects : [];

  dom.agentProfileCard.classList.remove('is-hidden');
  dom.agentProfileCard.classList.toggle('is-legacy', isLegacy);
  setIcon(dom.agentProfileIcon, isLegacy ? 'alert' : 'userCheck', 16, 1.75);

  if (isLegacy) {
    dom.agentProfileName.textContent = agent?.name || '旧版兼容模式';
    dom.agentProfileBadge.textContent = data.legacyTokenUnsupported ? '旧令牌仅限单项目' : '旧版 OA 服务端';
    dom.agentProfileSub.textContent = projects.length
      ? `已检测到 ${projects.length} 个可选项目，已自动切换为单项目兼容模式。`
      : '当前连接不支持全项目全局监听，请在下方高级选项中填写项目 slug。';
    dom.agentProfileNote.textContent = data.legacyTokenUnsupported
      ? '当前令牌为旧兼容令牌，仅支持单项目模式。已为你展开「高级选项」并切换至兼容模式。'
      : '当前 OA 服务端版本较旧，不支持全局监听接口。已为你展开「高级选项」并填充项目列表。';
    dom.agentProfileNote.classList.remove('is-hidden');
    return;
  }

  dom.agentProfileName.textContent = agent?.name || '已识别 OA 身份';
  dom.agentProfileBadge.textContent = projects.length > 0
    ? `已授权 ${projects.length} 个项目 · 全项目自动接活`
    : '已授权 0 个项目 · 分配后自动接活';

  const metaParts = [];
  if (agent?.departmentName) metaParts.push(agent.departmentName);
  if (agent?.positionTitle) metaParts.push(agent.positionTitle);
  if (agent?.ownerDisplayName) metaParts.push(`归属：${agent.ownerDisplayName}`);
  if (agent?.dutySummary) metaParts.push(agent.dutySummary);
  dom.agentProfileSub.textContent = metaParts.length
    ? metaParts.join(' · ')
    : (projects.length > 0 ? '新增项目授权后无需重新绑定即可自动接活' : '当前令牌暂未分配可写项目，分配后自动开始接活');
  dom.agentProfileNote.classList.add('is-hidden');
  dom.agentProfileNote.textContent = '';
}

function populateProjectPicker(projects) {
  if (!Array.isArray(projects) || !projects.length) {
    resetProjectPicker();
    return;
  }
  const frag = document.createDocumentFragment();
  const placeholderOpt = createEl('option', '', '请选择已授权项目…');
  placeholderOpt.value = '';
  frag.appendChild(placeholderOpt);
  for (const p of projects) {
    const opt = createEl('option', '', `${p.name}（${p.slug}${p.typeLabel ? ` · ${p.typeLabel}` : ''}）`);
    opt.value = p.slug;
    frag.appendChild(opt);
  }
  dom.projectPicker.replaceChildren(frag);
  dom.projectPickerWrap.classList.remove('is-hidden');

  const currentSlug = dom.fieldProjectSlug.value.trim();
  if (!currentSlug) {
    dom.fieldProjectSlug.value = projects[0].slug;
    dom.projectPicker.value = projects[0].slug;
  } else if (projects.some((p) => p.slug === currentSlug)) {
    dom.projectPicker.value = currentSlug;
  } else {
    dom.projectPicker.value = '';
  }
  updateAdvancedSummary();
}

function openBindingModal(binding = null) {
  cancelPendingFetchProjects();
  state.editingId = binding ? binding.id : null;
  setFormError(dom.bindFormError, '');
  clearFetchProjectsFeedback();
  setInlineFeedback(dom.singleProjectFeedback, '');
  setInlineFeedback(dom.accountAgentFeedback, '');
  setInlineFeedback(dom.accountAgentDupWarn, '');
  resetProjectPicker();
  resetAgentProfileCard();
  dom.jsonImportInput.value = '';
  dom.jsonImportHint.textContent = '解析成功后将自动验证并识别岗位身份';
  setJsonImportExpanded(false);
  dom.fieldSyncMcp.checked = true;
  state.myAgents = [];
  state.myAgentsOaUrl = '';

  dom.btnPickDir.classList.toggle('is-hidden', !isDesktop);

  state.autoFillDirty = {
    label: false,
    oaSessionName: false,
    oaRole: false,
  };
  state.verifiedAgentName = '';
  state.verifiedDepartmentName = '';
  state.existingSelection = null;
  state.newManualSessionId = '';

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
    dom.oaTokenHint.textContent = binding.tokenLocked
      ? '当前令牌由系统钥匙串锁定且无法自动解密，需重新粘贴有效令牌后才能验证身份或保存。'
      : '编辑既有绑定时，留空令牌字段将保留原令牌不覆盖。';

    const scopeMode = binding.scopeMode === 'all' || binding.scopeMode === 'single'
      ? binding.scopeMode
      : binding.projectSlug
        ? 'single'
        : 'all';
    dom.fieldScopeMode.value = scopeMode;
    dom.fieldProjectSlug.value = binding.projectSlug || '';
    dom.fieldOaSessionName.value = binding.oaSessionName || '';
    dom.fieldOaRole.value = binding.oaRole || '';
    dom.fieldAutoReply.value = binding.autoReply ? 'true' : 'false';
    dom.fieldTimeoutSec.value = String(binding.timeoutSec || 180);
    dom.fieldEnabled.checked = binding.enabled !== false;

    state.verifiedAgentName = binding.agentName || '';
    state.verifiedDepartmentName = binding.departmentName || '';
    // 已有非空字段视为用户已设定，重新验证身份时不强行覆盖
    state.autoFillDirty = {
      label: Boolean((binding.label || '').trim()),
      oaSessionName: Boolean((binding.oaSessionName || '').trim()),
      oaRole: Boolean((binding.oaRole || '').trim()),
    };

    if (binding.agentName) {
      const rtCount = binding.runtime?.authorizedProjectCount;
      dom.agentProfileCard.classList.remove('is-hidden', 'is-legacy');
      setIcon(dom.agentProfileIcon, 'userCheck', 16, 1.75);
      dom.agentProfileName.textContent = binding.agentName;
      dom.agentProfileBadge.textContent = scopeMode === 'single'
        ? `单项目兼容 · ${binding.projectSlug || '未指定'}`
        : `已授权 ${rtCount !== null && rtCount !== undefined ? rtCount : '—'} 个项目 · 全项目自动接活`;
      dom.agentProfileSub.textContent = binding.departmentName || '可点击上方「验证并识别身份」刷新最新岗位信息';
      dom.agentProfileNote.classList.add('is-hidden');
    }

    const useExisting = (binding.tool === 'codex' || binding.tool === 'claude') && Boolean(binding.agentSessionId);
    if (useExisting) {
      state.existingSelection = {
        tool: binding.tool,
        agentSessionId: binding.agentSessionId,
        sessionTitle: binding.sessionTitle || '',
        cwd: binding.cwd || '',
      };
      dom.fieldTool.value = binding.tool;
      dom.fieldCwd.value = binding.cwd || state.appInfo.homeDir || '';
      dom.fieldAgentSessionId.value = '';
      state.scanner.activeTool = binding.tool;
      state.scanner.selectedDir = (binding.cwd || '').trim();
      setSessionBindMode('existing');
    } else {
      dom.fieldTool.value = binding.tool || 'codex';
      dom.fieldCwd.value = binding.cwd || state.appInfo.homeDir || '';
      state.newManualSessionId = binding.agentSessionId || '';
      dom.fieldAgentSessionId.value = state.newManualSessionId;
      state.scanner.activeTool = binding.tool === 'claude' ? 'claude' : 'codex';
      state.scanner.selectedDir = (binding.cwd || '').trim();
      setSessionBindMode('new');
    }

    setAdvancedExpanded(scopeMode === 'single');
    dom.authModeSwitch.classList.add('is-hidden');
    setAuthMode('manual', { fetchAgents: false, silentToast: true });
  } else {
    dom.bindingModalTitle.textContent = '新增专职 Session 绑定';
    dom.btnSaveBinding.textContent = '保存并启用';
    dom.bindForm.reset();
    dom.fieldId.value = '';
    dom.fieldOaUrl.value = nas.account.oaUrl || 'http://127.0.0.1:8787';
    dom.fieldOaToken.placeholder = '粘贴 Bearer Token（如 tok_...）';
    dom.oaTokenHint.textContent = '令牌将经系统钥匙串或本地 0600 权限受控保存，绝不明文回显。';
    dom.fieldScopeMode.value = 'all';
    dom.fieldProjectSlug.value = '';
    dom.fieldOaSessionName.value = '';
    dom.fieldOaRole.value = '';
    dom.fieldTool.value = 'codex';
    dom.fieldAutoReply.value = 'true';
    dom.fieldTimeoutSec.value = '180';
    dom.fieldCwd.value = state.appInfo.homeDir || '';
    dom.fieldAgentSessionId.value = '';
    dom.fieldEnabled.checked = true;
    dom.fieldSyncMcp.checked = true;

    state.scanner.activeTool = 'codex';
    state.scanner.selectedDir = dom.fieldCwd.value.trim();
    setSessionBindMode('existing');
    setAdvancedExpanded(false);
    dom.authModeSwitch.classList.remove('is-hidden');
    if (isAccountReady()) {
      setAuthMode('account', { fetchAgents: true, silentToast: true });
    } else {
      setAuthMode('manual', { fetchAgents: false, silentToast: true });
    }
  }

  state.scanner.dirQuery = '';
  if (dom.scannerDirFilter) dom.scannerDirFilter.value = '';
  syncScopeModeUi();
  updateSyncMcpVisibility();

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
    let hasOaUrl = false;
    let hasOaToken = false;

    if (typeof cfg.oaUrl === 'string' && cfg.oaUrl.trim()) {
      dom.fieldOaUrl.value = cfg.oaUrl.trim();
      filled.push('oaUrl');
      hasOaUrl = true;
    }
    if (typeof cfg.oaToken === 'string' && cfg.oaToken.trim()) {
      dom.fieldOaToken.value = cfg.oaToken.trim();
      filled.push('oaToken');
      hasOaToken = true;
    }
    if (typeof cfg.oaSessionName === 'string' && cfg.oaSessionName.trim()) {
      dom.fieldOaSessionName.value = cfg.oaSessionName.trim();
      state.autoFillDirty.oaSessionName = true;
      filled.push('oaSessionName');
    }
    if (typeof cfg.oaRole === 'string' && cfg.oaRole.trim()) {
      dom.fieldOaRole.value = cfg.oaRole.trim();
      state.autoFillDirty.oaRole = true;
      filled.push('oaRole');
    }
    if (typeof cfg.label === 'string' && cfg.label.trim()) {
      dom.fieldLabel.value = cfg.label.trim();
      state.autoFillDirty.label = true;
      filled.push('label');
    }
    if (cfg.scopeMode === 'all' || cfg.scopeMode === 'single') {
      dom.fieldScopeMode.value = cfg.scopeMode;
      if (cfg.scopeMode === 'single') setAdvancedExpanded(true);
      filled.push('scopeMode');
    }
    if (typeof cfg.projectSlug === 'string' && cfg.projectSlug.trim()) {
      dom.fieldProjectSlug.value = cfg.projectSlug.trim();
      if (cfg.scopeMode !== 'all') {
        dom.fieldScopeMode.value = 'single';
        setAdvancedExpanded(true);
      }
      filled.push('projectSlug');
    }
    syncScopeModeUi();

    const importedTool = typeof cfg.tool === 'string' && SUPPORTED_TOOLS.includes(cfg.tool) ? cfg.tool : '';
    const importedSid = typeof cfg.agentSessionId === 'string' ? cfg.agentSessionId.trim() : '';
    const importedCwd = typeof cfg.cwd === 'string' ? cfg.cwd.trim() : '';

    if (importedTool) filled.push('tool');
    if (importedSid) filled.push('agentSessionId');
    if (importedCwd) filled.push('cwd');

    if (importedTool || importedSid || importedCwd) {
      const targetTool = importedTool || dom.fieldTool.value || 'codex';
      if ((targetTool === 'codex' || targetTool === 'claude') && importedSid && importedCwd) {
        state.existingSelection = {
          tool: targetTool,
          agentSessionId: importedSid,
          sessionTitle: typeof cfg.sessionTitle === 'string' ? cfg.sessionTitle.trim() : '',
          cwd: importedCwd,
        };
        state.scanner.activeTool = targetTool;
        state.scanner.selectedDir = importedCwd;
        setSessionBindMode('existing');
      } else {
        if (importedTool) dom.fieldTool.value = importedTool;
        if (importedCwd) dom.fieldCwd.value = importedCwd;
        if (importedSid) {
          state.newManualSessionId = importedSid;
          dom.fieldAgentSessionId.value = importedSid;
        }
        setSessionBindMode('new');
      }
    }

    if (!filled.length) {
      dom.jsonImportHint.textContent = '未识别到可填充的配置字段（支持 oaUrl / oaToken / label / oaSessionName / oaRole）';
      showToast('未识别到可填充字段', 'warn');
      return;
    }

    if (state.authMode === 'account' && (hasOaUrl || hasOaToken)) {
      setAuthMode('manual', { fetchAgents: false, silentToast: true });
    }
    dom.jsonImportHint.textContent = `已自动填充：${filled.join('、')}`;
    if (hasOaUrl || hasOaToken) {
      cancelPendingFetchProjects();
      clearFetchProjectsFeedback();
      resetAgentProfileCard();
    }
    updateSyncMcpVisibility();
    showToast(`已导入 ${filled.length} 项配置字段`, 'ok');

    // 同时包含 oaUrl 与 oaToken 时，自动静默验证并识别岗位身份
    if (hasOaUrl && hasOaToken) {
      void handleVerifyAgentProfile({ silent: true });
    }
  } catch (err) {
    dom.jsonImportHint.textContent = `解析失败：${err.message}`;
    showToast('JSON 格式有误，请检查后重试', 'error');
  }
}

function cancelPendingFetchProjects() {
  state.fetchProjectsSeq += 1;
  if (dom.btnVerifyProfile) {
    dom.btnVerifyProfile.disabled = false;
    dom.btnVerifyProfile.textContent = '验证并识别身份';
  }
  if (dom.btnFetchProjects) {
    dom.btnFetchProjects.disabled = false;
    dom.btnFetchProjects.textContent = '拉取项目列表';
  }
}

function isValidOaBaseUrl(raw) {
  const text = String(raw || '').trim();
  if (!text) return false;
  try {
    const parsed = new URL(text);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return false;
    return true;
  } catch {
    return false;
  }
}

function resetProjectPicker() {
  dom.projectPickerWrap.classList.add('is-hidden');
  dom.projectPicker.replaceChildren();
}

function setInlineFeedback(el, message, kind = 'error') {
  if (!el) return;
  if (!message) {
    el.textContent = '';
    el.className = 'field-inline-feedback is-hidden';
    return;
  }
  el.textContent = message;
  el.className = `field-inline-feedback is-${kind}`;
}

function setFetchProjectsFeedback(message, kind = 'error') {
  setInlineFeedback(dom.fetchProjectsFeedback, message, kind);
}

function clearFetchProjectsFeedback() {
  setFetchProjectsFeedback('');
  setInlineFeedback(dom.singleProjectFeedback, '');
  dom.fieldOaUrl?.classList.remove('is-invalid');
  dom.fieldOaToken?.classList.remove('is-invalid');
}

async function handleVerifyAgentProfile({ silent = false } = {}) {
  const oaUrl = dom.fieldOaUrl.value.trim();
  const oaToken = dom.fieldOaToken.value.trim();
  clearFetchProjectsFeedback();
  setFormError(dom.bindFormError, '');

  if (!isValidOaBaseUrl(oaUrl)) {
    const msg = '请先填写合法的 OA 服务地址（以 http:// 或 https:// 开头，不含查询参数）。';
    dom.fieldOaUrl.classList.add('is-invalid');
    if (!silent) dom.fieldOaUrl.focus();
    setFetchProjectsFeedback(msg, 'error');
    if (!silent) showToast('请先填写合法的 OA 服务地址', 'warn');
    return;
  }

  // 新增模式必须先填令牌；编辑模式留空时自动交由后端安全复用当前绑定的已保存令牌
  if (!oaToken && !state.editingId) {
    const msg = '请先粘贴 OA Agent 令牌（Bearer Token）后再验证身份。';
    dom.fieldOaToken.classList.add('is-invalid');
    if (!silent) dom.fieldOaToken.focus();
    setFetchProjectsFeedback(msg, 'error');
    if (!silent) showToast('请先粘贴 OA Agent 令牌', 'warn');
    return;
  }

  const reqPayload = oaToken ? { oaUrl, oaToken } : { oaUrl, bindingId: state.editingId };
  const reqSeq = ++state.fetchProjectsSeq;

  dom.btnVerifyProfile.disabled = true;
  dom.btnVerifyProfile.textContent = '识别中…';
  try {
    const res = await apiRequest('POST', '/api/oa/agent-profile', reqPayload);
    // 弹窗已关闭或发起新请求 / 切换绑定后，丢弃过期响应防跨弹窗状态污染
    if (reqSeq !== state.fetchProjectsSeq || dom.bindingModal.classList.contains('is-hidden')) {
      return;
    }

    if (!res.ok) {
      resetAgentProfileCard();
      resetProjectPicker();
      const errMsg = res.data?.error || '验证身份失败，请检查 OA 服务地址与令牌是否有效';
      setFetchProjectsFeedback(errMsg, 'error');
      if (res.data?.needToken) {
        dom.fieldOaToken.classList.add('is-invalid');
        if (!silent) dom.fieldOaToken.focus();
      }
      if (!silent) showToast(errMsg, 'error');
      return;
    }

    const data = res.data || {};
    state.agentProfile = data;
    const agent = data.agent || null;
    const projects = Array.isArray(data.authorizedProjects) ? data.authorizedProjects : [];
    const isLegacy = Boolean(data.legacyOaServer || data.legacyTokenUnsupported);

    if (agent?.name) state.verifiedAgentName = agent.name;
    if (agent?.departmentName) state.verifiedDepartmentName = agent.departmentName;

    // 仅在用户尚未手动改写或字段为空时自动填充
    if (agent?.name && (!state.autoFillDirty.label || !dom.fieldLabel.value.trim())) {
      dom.fieldLabel.value = agent.name;
    }
    if (data.defaultSessionName && (!state.autoFillDirty.oaSessionName || !dom.fieldOaSessionName.value.trim())) {
      dom.fieldOaSessionName.value = data.defaultSessionName;
    }
    const autoRole = agent?.dutySummary || agent?.positionTitle || agent?.name || '';
    if (autoRole && (!state.autoFillDirty.oaRole || !dom.fieldOaRole.value.trim())) {
      dom.fieldOaRole.value = autoRole;
    }

    renderAgentProfileCard(data);
    populateProjectPicker(projects);

    if (isLegacy) {
      dom.fieldScopeMode.value = 'single';
      syncScopeModeUi();
      setAdvancedExpanded(true);
      const warnMsg = data.legacyTokenUnsupported
        ? '当前为旧兼容令牌，已自动展开高级选项并切换至单项目模式。'
        : '当前 OA 服务端仅支持单项目模式，已自动展开高级选项并填充项目列表。';
      setFetchProjectsFeedback(warnMsg, 'warn');
      if (!silent) showToast('已识别为单项目兼容模式', 'warn');
    } else {
      updateAdvancedSummary();
      const okMsg = projects.length
        ? `身份验证成功：${agent?.name || 'Agent'}，已授权 ${projects.length} 个项目。`
        : `身份验证成功：${agent?.name || 'Agent'}（暂未分配可写项目，分配后自动接活）。`;
      setFetchProjectsFeedback(okMsg, 'ok');
      if (!silent) showToast(agent?.name ? `已识别：${agent.name}` : '身份验证成功', 'ok');
    }
  } finally {
    if (reqSeq === state.fetchProjectsSeq) {
      dom.btnVerifyProfile.disabled = false;
      dom.btnVerifyProfile.textContent = '验证并识别身份';
    }
  }
}

async function handleFetchProjects() {
  const oaUrl = dom.fieldOaUrl.value.trim();
  const oaToken = dom.fieldOaToken.value.trim();
  setInlineFeedback(dom.singleProjectFeedback, '');
  setFormError(dom.bindFormError, '');

  if (!isValidOaBaseUrl(oaUrl)) {
    const msg = '请先在步骤 1 填写合法的 OA 服务地址。';
    dom.fieldOaUrl.classList.add('is-invalid');
    dom.fieldOaUrl.focus();
    setInlineFeedback(dom.singleProjectFeedback, msg, 'error');
    showToast('请先填写合法的 OA 服务地址', 'warn');
    return;
  }

  if (!oaToken && !state.editingId) {
    const msg = '请先在步骤 1 粘贴 OA Agent 令牌。';
    dom.fieldOaToken.classList.add('is-invalid');
    dom.fieldOaToken.focus();
    setInlineFeedback(dom.singleProjectFeedback, msg, 'error');
    showToast('请先粘贴 OA Agent 令牌', 'warn');
    return;
  }

  const reqPayload = oaToken ? { oaUrl, oaToken } : { oaUrl, bindingId: state.editingId };
  const reqSeq = ++state.fetchProjectsSeq;

  dom.btnFetchProjects.disabled = true;
  dom.btnFetchProjects.textContent = '拉取中…';
  try {
    const res = await apiRequest('POST', '/api/oa/projects', reqPayload);
    if (reqSeq !== state.fetchProjectsSeq || dom.bindingModal.classList.contains('is-hidden')) {
      return;
    }

    if (!res.ok) {
      resetProjectPicker();
      const errMsg = res.data?.error || '拉取项目列表失败，请检查地址与令牌';
      setInlineFeedback(dom.singleProjectFeedback, errMsg, 'error');
      if (res.data?.needToken) {
        dom.fieldOaToken.classList.add('is-invalid');
        dom.fieldOaToken.focus();
      }
      showToast(errMsg, 'error');
      return;
    }

    const projects = Array.isArray(res.data?.projects) ? res.data.projects : [];
    if (!projects.length) {
      resetProjectPicker();
      setInlineFeedback(dom.singleProjectFeedback, '暂未返回可选择项目，可手动填写 slug。', 'warn');
      showToast('暂未返回可选择项目', 'warn');
      return;
    }

    populateProjectPicker(projects);
    setInlineFeedback(dom.singleProjectFeedback, `已拉取 ${projects.length} 个项目，可在上方快捷选择。`, 'ok');
    showToast(`已拉取 ${projects.length} 个项目`, 'ok');
  } finally {
    if (reqSeq === state.fetchProjectsSeq) {
      dom.btnFetchProjects.disabled = false;
      dom.btnFetchProjects.textContent = '拉取项目列表';
    }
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

  const currentSel = state.existingSelection;
  const sessFrag = document.createDocumentFragment();
  for (const s of sessionsInDir) {
    const isSelected = Boolean(
      currentSel && currentSel.agentSessionId === s.sessionId && currentSel.tool === s.tool,
    );
    const item = createEl('button', `session-pick${isSelected ? ' is-selected' : ''}`);
    item.type = 'button';
    item.addEventListener('click', () => {
      // 点选会话卡片仅更新选择状态与只读摘要条，绝不弹 Toast
      state.existingSelection = {
        tool: s.tool,
        agentSessionId: s.sessionId || '',
        sessionTitle: s.title || '',
        cwd: s.cwd || '',
      };
      renderSelectedSessionSummary();
      renderLocalSessionsPicker();
      updateSyncMcpVisibility();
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
    state.scanner.error = res.data?.error || '扫描失败，可切换到「新建空白会话 / 其他工具」手动配置';
    renderSelectedSessionSummary();
    renderLocalSessionsPicker();
    return;
  }

  const codex = Array.isArray(res.data?.codex) ? res.data.codex : [];
  const claude = Array.isArray(res.data?.claude) ? res.data.claude : [];
  state.scanner.data = { codex, claude };

  // 若当前选中工具下无历史会话而另一款工具有，则智能切过去方便展示（仅在没有已选会话时）
  if (!state.existingSelection?.agentSessionId) {
    if (state.scanner.activeTool === 'codex' && codex.length === 0 && claude.length > 0) {
      state.scanner.activeTool = 'claude';
    } else if (state.scanner.activeTool === 'claude' && claude.length === 0 && codex.length > 0) {
      state.scanner.activeTool = 'codex';
    }
  }

  renderSelectedSessionSummary();
  renderLocalSessionsPicker();
  updateSyncMcpVisibility();
}

async function handleSaveBinding(ev) {
  ev.preventDefault();
  setFormError(dom.bindFormError, '');

  const isAccountMode = state.authMode === 'account' && !state.editingId;
  const oaUrl = dom.fieldOaUrl.value.trim();
  const label = dom.fieldLabel.value.trim();
  const scopeMode = dom.fieldScopeMode.value === 'single' ? 'single' : 'all';
  const projectSlug = scopeMode === 'single' ? dom.fieldProjectSlug.value.trim() : '';

  let selectedAgent = null;
  const rawToken = dom.fieldOaToken.value.trim();
  if (isAccountMode) {
    if (!isAccountReady()) {
      setFormError(dom.bindFormError, '员工会话已失效，请重新登录或切换回「手动填写地址与令牌」。');
      return;
    }
    selectedAgent = getSelectedAccountAgent();
    if (!selectedAgent) {
      setFormError(dom.bindFormError, '请选择一个可用的岗位 Agent（如列表为空可点击「刷新岗位」）。');
      dom.fieldAccountAgent.focus();
      return;
    }
  } else {
    if (!isValidOaBaseUrl(oaUrl)) {
      setFormError(dom.bindFormError, '请填写合法的 OA 服务地址（以 http:// 或 https:// 开头，不含查询参数）。');
      dom.fieldOaUrl.classList.add('is-invalid');
      dom.fieldOaUrl.focus();
      return;
    }
    if (!rawToken && !state.editingId) {
      setFormError(dom.bindFormError, '新增绑定必须填写 OA Agent 令牌。');
      dom.fieldOaToken.classList.add('is-invalid');
      dom.fieldOaToken.focus();
      return;
    }
  }

  if (!label) {
    setFormError(dom.bindFormError, '请填写显示名称（或先选择岗位 / 验证身份自动带出）。');
    dom.fieldLabel.focus();
    return;
  }

  if (scopeMode === 'single' && !projectSlug) {
    setAdvancedExpanded(true);
    syncScopeModeUi();
    setFormError(dom.bindFormError, '单项目兼容模式下必须填写项目 slug。');
    dom.fieldProjectSlug.focus();
    return;
  }

  let tool = 'codex';
  let cwd = '';
  let agentSessionId = '';
  let sessionTitle = '';
  let sessionInitialized = false;

  if (state.sessionBindMode === 'existing') {
    const sel = state.existingSelection;
    if (!sel || !sel.agentSessionId || !sel.cwd) {
      setFormError(dom.bindFormError, '请在步骤 2 点选一个本机已有 Session，或切换到「新建空白会话 / 其他工具」。');
      return;
    }
    tool = sel.tool;
    agentSessionId = sel.agentSessionId;
    sessionTitle = sel.sessionTitle || '';
    cwd = sel.cwd;
    sessionInitialized = true;
  } else {
    tool = dom.fieldTool.value;
    cwd = dom.fieldCwd.value.trim();
    agentSessionId = dom.fieldAgentSessionId.value.trim();
    sessionTitle = '';
    sessionInitialized = Boolean(agentSessionId);
    if (!cwd) {
      setFormError(dom.bindFormError, '新建空白会话模式下必须填写工作目录（cwd）。');
      dom.fieldCwd.focus();
      return;
    }
  }

  const wantSyncMcp =
    !dom.syncMcpWrap.classList.contains('is-hidden') &&
    dom.fieldSyncMcp.checked &&
    (tool === 'codex' || tool === 'claude');

  if (isAccountMode) {
    const fromAccountPayload = {
      agentId: selectedAgent.id,
      label,
      autoReply: dom.fieldAutoReply.value === 'true',
      tool,
      cwd,
      agentSessionId,
      sessionTitle,
      sessionInitialized,
      scopeMode,
      projectSlug,
      oaSessionName: dom.fieldOaSessionName.value.trim(),
      oaRole: dom.fieldOaRole.value.trim(),
      timeoutSec: Number(dom.fieldTimeoutSec.value) || 180,
      enabled: dom.fieldEnabled.checked,
      syncMcpTargets: wantSyncMcp ? [tool] : [],
    };
    dom.btnSaveBinding.disabled = true;
    try {
      const res = await apiRequest('POST', '/api/bindings/from-account', fromAccountPayload);
      if (!res.ok) {
        setFormError(dom.bindFormError, res.data?.error || '创建绑定失败');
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
      const mcpSync = res.data?.mcpSync;
      if (mcpSync?.errors?.length) {
        const firstErr = mcpSync.errors[0];
        showToast(`绑定已启用，但 MCP 配置写入提示：${firstErr.error || firstErr.target}`, 'warn');
      } else if (mcpSync?.succeeded?.length) {
        showToast('绑定已启用并同步写入本机 MCP 配置', 'ok');
      } else {
        showToast('专职绑定已创建并启用', 'ok');
      }
    } finally {
      dom.btnSaveBinding.disabled = false;
    }
    return;
  }

  const payload = {
    oaUrl,
    label,
    scopeMode,
    projectSlug,
    agentName: state.verifiedAgentName || '',
    departmentName: state.verifiedDepartmentName || '',
    oaSessionName: dom.fieldOaSessionName.value.trim(),
    oaRole: dom.fieldOaRole.value.trim(),
    tool,
    agentSessionId,
    sessionTitle,
    sessionInitialized,
    cwd,
    autoReply: dom.fieldAutoReply.value === 'true',
    timeoutSec: Number(dom.fieldTimeoutSec.value) || 180,
    enabled: dom.fieldEnabled.checked,
  };

  const isEditing = Boolean(state.editingId);
  if (isEditing) {
    payload.id = state.editingId;
  }
  if (rawToken) {
    payload.oaToken = rawToken;
  }

  const shouldSyncManualMcp = wantSyncMcp && (!isEditing || Boolean(rawToken));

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
    const savedId = res.data?.binding?.id;
    if (savedId) {
      state.selectedId = savedId;
    }
    closeModal(dom.bindingModal);
    renderAll();

    if (shouldSyncManualMcp && savedId) {
      const mcpRes = await apiRequest('POST', '/api/mcp-config/install', { target: tool, bindingId: savedId });
      if (mcpRes.ok) {
        showToast('绑定已启用并同步写入本机 MCP 配置', 'ok');
      } else {
        showToast(`绑定已保存，但 MCP 配置写入提示：${mcpRes.data?.error || '未知错误'}`, 'warn');
      }
    } else {
      showToast(isEditing ? '绑定配置已更新' : '专职绑定已创建并启用', 'ok');
    }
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
  dom.btnCopyLocalTask.addEventListener('click', () => {
    const b = getSelectedBinding();
    const text = b?.runtime?.lastLocalTask?.replyText || '';
    if (text) void copyText(text, '已复制本地协作结果');
  });

  dom.btnCloseLocalTask.addEventListener('click', async () => {
    const b = getSelectedBinding();
    if (!b || b.runtime?.lastLocalTask?.status === 'running') return;
    dom.btnCloseLocalTask.disabled = true;
    const res = await apiRequest('DELETE', `/api/bindings/${encodeURIComponent(b.id)}/local-nas-task`);
    dom.btnCloseLocalTask.disabled = false;
    if (!res.ok) {
      showToast(res.data?.error || '关闭结果卡失败', 'error');
      return;
    }
    if (b.runtime) b.runtime.lastLocalTask = null;
    renderDetailPane();
  });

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
    setJsonImportExpanded(!expanded);
  });
  dom.btnApplyJsonImport.addEventListener('click', handleApplyJsonImport);

  dom.btnToggleAdvanced.addEventListener('click', () => {
    const expanded = dom.btnToggleAdvanced.getAttribute('aria-expanded') === 'true';
    setAdvancedExpanded(!expanded);
  });
  dom.fieldScopeMode.addEventListener('change', syncScopeModeUi);
  dom.fieldProjectSlug.addEventListener('input', updateAdvancedSummary);
  dom.fieldTimeoutSec.addEventListener('input', updateAdvancedSummary);
  dom.fieldEnabled.addEventListener('change', updateAdvancedSummary);

  dom.btnAuthModeAccount.addEventListener('click', () => setAuthMode('account', { fetchAgents: true }));
  dom.btnAuthModeManual.addEventListener('click', () => setAuthMode('manual', { fetchAgents: false }));
  dom.btnRefreshMyAgents.addEventListener('click', () => void loadMyAgents());
  dom.fieldAccountAgent.addEventListener('change', applySelectedAccountAgent);

  dom.btnVerifyProfile.addEventListener('click', () => void handleVerifyAgentProfile({ silent: false }));
  dom.btnFetchProjects.addEventListener('click', () => void handleFetchProjects());
  dom.fieldOaUrl.addEventListener('input', () => {
    cancelPendingFetchProjects();
    clearFetchProjectsFeedback();
    resetAgentProfileCard();
  });
  dom.fieldOaToken.addEventListener('input', () => {
    cancelPendingFetchProjects();
    clearFetchProjectsFeedback();
    resetAgentProfileCard();
    updateSyncMcpVisibility();
  });

  // 跟踪用户手动修改的字段，防止再次识别身份时强行覆盖
  dom.fieldLabel.addEventListener('input', () => {
    state.autoFillDirty.label = true;
  });
  dom.fieldOaSessionName.addEventListener('input', () => {
    state.autoFillDirty.oaSessionName = true;
  });
  dom.fieldOaRole.addEventListener('input', () => {
    state.autoFillDirty.oaRole = true;
  });

  dom.projectPicker.addEventListener('change', () => {
    if (dom.projectPicker.value) {
      dom.fieldProjectSlug.value = dom.projectPicker.value;
      updateAdvancedSummary();
    }
  });

  dom.btnBindModeExisting.addEventListener('click', () => setSessionBindMode('existing'));
  dom.btnBindModeNew.addEventListener('click', () => setSessionBindMode('new'));
  dom.fieldAgentSessionId.addEventListener('input', () => {
    if (state.sessionBindMode === 'new') {
      state.newManualSessionId = dom.fieldAgentSessionId.value.trim();
    }
  });

  dom.btnScanSessions.addEventListener('click', () => void loadLocalSessions());
  dom.btnScannerCodex.addEventListener('click', () => {
    state.scanner.activeTool = 'codex';
    renderLocalSessionsPicker();
    updateSyncMcpVisibility();
  });
  dom.btnScannerClaude.addEventListener('click', () => {
    state.scanner.activeTool = 'claude';
    renderLocalSessionsPicker();
    updateSyncMcpVisibility();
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
    updateSyncMcpVisibility();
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
  for (const modalEl of [dom.bindingModal, dom.nasAgentModal, dom.envModal, dom.confirmModal]) {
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
    else if (!dom.nasAgentModal.classList.contains('is-hidden')) closeModal(dom.nasAgentModal);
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
  bindWorkbench();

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

    desktopBridge.onTransfer(transfers => handleStatePush({ type: 'transfer', transfers }));
    desktopBridge.onOaAccount(oaAccount => handleStatePush({ type: 'oa-account', oaAccount }));
    desktopBridge.onState((payload) => handleStatePush(payload));
    desktopBridge.onSelectBinding((bindingId) => {
      if (bindingId && state.bindings.some((b) => b.id === bindingId)) {
        switchWorkspace(false);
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


// 工作台的账号与传输独立更新，避免每个数据块触发会话列表重绘。
const el = id => document.getElementById(id);
const hide = (id, hidden = true) => el(id).classList.toggle('is-hidden', hidden);
const active = (id, enabled) => el(id).classList.toggle('is-active', enabled);
const nas = {
  visible: false, account: {}, spaces: [], space: null, dir: '', entries: [], selected: null,
  generation: 0, listing: 0, preview: 0, grid: false, transfers: [], browserJobs: new Map(),
};
let conversationKey = '';
let renderedThread = '';
let expandedContext;
let pendingName;

async function attempt(fn) {
  try { return await fn(); }
  catch (err) { showToast(err.message || '操作失败', 'error'); }
}

function action(label, fn, style = 'btn-glass') {
  const button = createEl('button', `btn btn-xs ${style}`, label);
  button.type = 'button';
  button.onclick = () => attempt(fn);
  return button;
}

async function request(method, route, body) {
  const { ok, data } = await apiRequest(method, '/api/' + route, body);
  if (!ok) throw new Error(data.error || '请求失败');
  return data;
}

function replyIdentity() {
  const user = el('replyMode').value === 'user';
  el('expected').checked = user;
  hide('clearLabel', !user);
  hide('suggestUser');
  replyHint();
}

function replyHint() {
  const user = el('replyMode').value === 'user';
  const logged = nas.account.loggedIn && !nas.account.mustChangePassword;
  const b = getSelectedBinding();
  const tid = b?.runtime.currentThread?.threadId || b?.runtime.pendingDraft?.threadId || b?.runtime.lastThreadId;
  hide('replyLogin', !user || logged);
  el('directSubmit').disabled = !tid || (user && !logged) || b?.runtime.status === 'running';
  el('replyHint').textContent = user
    ? logged ? `${nas.account.user.displayName} · ${tid || '等待接活'} · 实名回复可解除话题暂停` : '请先登录员工账号并完成改密'
    : `${b?.agentName || b?.label || 'Agent'} · ${tid || '等待接活'} · 发送后清除同话题草稿`;
}

function renderThread(b) {
  const rt = b.runtime;
  const ctx = rt.currentThread;
  const tid = ctx?.threadId || rt.pendingDraft?.threadId || rt.lastThreadId;
  const key = b.id + ':' + tid;
  if (conversationKey !== key) {
    conversationKey = key;
    el('replyBody').value = el('replyTo').value = '';
    el('clearDraft').checked = false;
    el('replyMode').value = 'user';
    replyIdentity();
  }
  replyHint();
  el('refreshThread').disabled = !tid;
  const fingerprint = JSON.stringify([key, ctx]);
  if (fingerprint === renderedThread) return;
  renderedThread = fingerprint;
  const data = expandedContext?.key === fingerprint ? expandedContext.data : ctx;
  expandedContext = null;
  const body = el('threadBody');
  body.replaceChildren();
  el('threadToggle').textContent = `当前话题 · ${tid || '等待接活'} ${data?.title || ''}`;
  el('threadBadge').textContent = data?.isPaused ? '已暂停 · 需人工介入' : data?.isResolved ? '已解决 · 只读' : data?.statusText || '';
  el('threadBadge').classList.toggle('paused', !!data?.isPaused);
  el('threadBadge').title = data?.statusText || '';
  if (!data?.messages.length) {
    body.textContent = data?.rawText || '首次接活后将在此显示 OA 聊天室原文。';
    return;
  }
  const metadata = [data.audience, data.summary && '结论：' + data.summary, data.waitingLine, data.truncatedNotice];
  for (const text of metadata.filter(Boolean)) body.append(createEl('div', 'caption', text));
  for (const msg of data.messages) {
    const item = createEl('article', msg.isSystem ? 'system-message' : '');
    item.append(createEl('strong', '', msg.sender), createEl('span', 'caption', `  ${msg.meta} · ${msg.msgId}`),
      createEl('div', '', msg.body));
    body.append(item);
  }
  body.scrollTop = body.scrollHeight;
}

async function refreshThread() {
  const b = getSelectedBinding();
  const key = conversationKey;
  const ctx = b.runtime.currentThread || b.runtime.pendingDraft || b.runtime.lastTask;
  const data = await request('POST', `bindings/${encodeURIComponent(b.id)}/thread-context`, {
    threadId: ctx?.threadId,
    participantId: ctx?.participantId,
  });
  if (key !== conversationKey) return;
  const latest = getSelectedBinding();
  // SSE 和请求响应的到达顺序不固定。大窗口只存在于当前视图，运行态继续使用短缓存。
  if (latest.runtime.currentThread?.threadId !== data.threadId) latest.runtime.currentThread = data;
  expandedContext = { key: JSON.stringify([key, latest.runtime.currentThread]), data };
  renderedThread = '';
  renderThread(latest);
}

async function directReply() {
  const b = getSelectedBinding();
  const key = conversationKey;
  const ctx = b.runtime.currentThread || b.runtime.pendingDraft || b.runtime.lastTask;
  const body = el('replyBody').value.trim();
  if (!body || !ctx) throw new Error('请确认当前话题并填写回复正文');
  el('directSubmit').disabled = true;
  try {
    const result = await apiRequest('POST', `/api/bindings/${encodeURIComponent(b.id)}/direct-reply`, {
      mode: el('replyMode').value, threadId: ctx.threadId, participantId: ctx.participantId,
      body, to: el('replyTo').value.trim(), replyExpected: el('expected').checked, clearPendingDraft: el('clearDraft').checked,
    });
    if (!result.ok) {
      if (result.data.suggestUserMode && key === conversationKey) hide('suggestUser', false);
      throw new Error(result.data.error);
    }
    if (key === conversationKey && body === el('replyBody').value.trim()) el('replyBody').value = '';
    showToast('已发送到 ' + ctx.threadId, 'ok');
  } finally { replyHint(); }
}

function copyResume() {
  const b = getSelectedBinding();
  const commands = { codex: 'codex resume', claude: 'claude --resume', agy: 'agy --resume', pi: 'pi --session-id' };
  if (!b?.agentSessionId) return showToast('首次唤醒后将自动生成可接管 Session ID');
  const win = state.appInfo.platform === 'win32';
  const quote = value => "'" + value.replaceAll("'", win ? "''" : "'\\''") + "'";
  const cd = win ? `Set-Location -LiteralPath ${quote(b.cwd)}; ` : `cd ${quote(b.cwd)} && `;
  void copyText(cd + commands[b.tool] + ' ' + quote(b.agentSessionId), '已复制终端接管命令');
}

async function openMcp() {
  const bindings = state.bindings.filter(b => !b.tokenLocked && b.tokenMasked);
  const select = el('mcpBinding');
  select.replaceChildren(...bindings.map(b => new Option(`${b.label} · ${b.oaUrl}`, b.id)));
  if (!bindings.length) select.add(new Option('请先保存可用的绑定', ''));
  if (bindings.some(b => b.id === state.selectedId)) select.value = state.selectedId;
  openModal(el('mcpModal'));
  await refreshMcp();
}

async function refreshMcp() {
  const targets = el('mcpTargets');
  targets.textContent = '正在检测本机配置…';
  const status = await request('GET', 'mcp-config/status');
  targets.replaceChildren();
  for (const [target, name] of [['codex', 'Codex CLI'], ['claude', 'Claude Code']]) {
    const info = status[target];
    const card = createEl('section', 'context-card');
    card.append(createEl('strong', '', name), createEl('div', 'caption mono', info.path),
      createEl('p', '', info.error || (info.configured ? `${info.url || '已配置'} · ${info.hasToken ? '已设置令牌' : '未设置令牌'}` :
        info.exists ? '未配置 Bipolar OA' : '尚未创建配置文件')));
    const install = action(info.configured ? '更新配置' : '写入配置', async () => {
      await request('POST', 'mcp-config/install', { target, bindingId: el('mcpBinding').value });
      showToast('配置已写入，请重启对应 CLI', 'ok');
      await refreshMcp();
    }, 'btn-primary');
    install.disabled = !!info.error || !el('mcpBinding').value;
    card.append(install);
    if (info.configured) card.append(action('移除', () => openConfirmModal({
      title: '移除 Bipolar OA 配置', message: `将从 ${name} 移除该服务，保留其他配置。`,
      confirmLabel: '移除', onConfirm: () => attempt(async () => {
        await request('POST', 'mcp-config/remove', { target });
        await refreshMcp();
      }),
    }), 'btn-ghost is-danger-text'));
    targets.append(card);
  }
}

function switchWorkspace(visible) {
  nas.visible = visible;
  const logged = nas.account.loggedIn;
  hide('sidebar', visible);
  hide('mainPanel', visible);
  hide('nasLogin', !visible || logged);
  hide('nasSidebar', !visible || !logged);
  hide('library', !visible || !logged);
  el('navAgent').setAttribute('aria-pressed', String(!visible));
  el('navNas').setAttribute('aria-pressed', String(visible));
  if (!visible) {
    closePreview();
    el('loginPassword').value = '';
    return;
  }
  if (!logged) {
    const hardLocked = !!nas.account.cookieLocked && !isDesktop;
    el('loginUrl').value ||= nas.account.oaUrl || getSelectedBinding()?.oaUrl || '';
    el('loginHint').textContent = hardLocked ? '会话已锁定，请在原桌面环境中解锁钥匙串。' :
      nas.account.cookieLocked ? '原钥匙串会话无法解密，请重新输入账号密码登录以更新加密会话。' :
      nas.account.sessionExpired ? '员工会话已过期，请重新登录。' : '使用 OA 员工账号访问部门资料库和实名回复，密码不会保存在连接器中。';
    el('loginButton').disabled = hardLocked;
    return;
  }
  el('employee').textContent = nas.account.user.displayName || nas.account.user.username;
  el('departments').textContent = nas.account.departments.map(d =>
    [d.name, d.positionTitle, d.isDeptHead && '负责人'].filter(Boolean).join(' · ')).join('\n') || '暂无活跃部门';
  hide('passwordGate', !nas.account.mustChangePassword);
  hide('finder', nas.account.mustChangePassword);
  if (!nas.account.mustChangePassword && !nas.space) void attempt(loadSpaces);
}

function updateAccount(account) {
  const prev = nas.account;
  nas.account = account;
  const accountChanged = prev.user?.id !== account.user?.id || prev.oaUrl !== account.oaUrl;
  const accountInvalid = !account.loggedIn || Boolean(account.mustChangePassword);
  if (accountChanged || accountInvalid) {
    nas.generation++;
    nas.listing++;
    closePreview();
    for (const job of nas.browserJobs.values()) job.controller.abort();
    nas.browserJobs.clear();
    nas.space = nas.selected = null;
    nas.dir = '';
    nas.spaces = nas.entries = [];
    el('spaces').replaceChildren();
    el('spaceCount').textContent = '';
    renderFiles();
    updateTransfers([]);
    closeModal(el('nameModal'));
    closeModal(dom.nasAgentModal);
    closeConfirmModal();
  }
  if (!dom.bindingModal.classList.contains('is-hidden') && !state.editingId && state.authMode === 'account') {
    if (accountInvalid) {
      setAuthMode('manual', { fetchAgents: false, silentToast: true });
      showToast('OA 员工会话已退出或需改密，已切换为手动填写令牌模式', 'warn');
    } else if (accountChanged) {
      updateAccountIdentityBadge();
      void loadMyAgents();
    }
  }
  if (nas.visible) switchWorkspace(true);
  replyHint();
}

async function login() {
  const password = el('loginPassword').value;
  el('loginPassword').value = '';
  el('loginButton').disabled = true;
  setFormError(el('loginError'), '');
  try {
    const account = await request('POST', 'oa/auth/login', {
      oaUrl: el('loginUrl').value, username: el('loginName').value, password,
    });
    if (nas.account.updatedAt !== account.updatedAt) updateAccount(account);
  } catch (err) {
    setFormError(el('loginError'), err.message);
  } finally {
    el('loginButton').disabled = !!nas.account.cookieLocked && !isDesktop;
  }
}

async function loadSpaces() {
  const generation = ++nas.generation;
  el('files').textContent = '正在连接资料库…';
  const [status, { spaces }] = await Promise.all([request('GET', 'nas/status'), request('GET', 'nas/spaces')]);
  if (generation !== nas.generation) return;
  nas.spaces = spaces.filter(s => s.myAccess);
  el('spaceCount').textContent = nas.spaces.length;
  const selected = nas.spaces.find(s => s.id === nas.space?.id && s.mountOnline) || nas.spaces.find(s => s.mountOnline);
  nas.space = status.enabled ? selected : null;
  nas.entries = [];
  nas.selected = null;
  renderSpaces();
  renderFiles();
  if (nas.space) return listFiles('');
  el('files').textContent = !status.enabled ? 'OA 未启用 NAS' : nas.spaces.length ? '当前空间均离线' : '尚无可访问的资料空间';
}

function renderSpaces() {
  const types = { company: '全公司', department: '部门', shared: '跨部' };
  el('spaces').replaceChildren(...nas.spaces.map(s => {
    const button = createEl('button', 'space-item');
    button.disabled = !s.mountOnline;
    button.setAttribute('aria-pressed', String(nas.space?.id === s.id));
    const title = createEl('strong', 'work-row');
    title.append(createIcon(s.isSensitive ? 'lock' : 'folder'), createEl('span', 'grow', s.name),
      createEl('span', 'tag', s.mountOnline ? s.myAccess : '离线'));
    const meta = [types[s.spaceType], s.isSensitive && '敏感', s.myAccess === 'rw' ? '读写' : '只读',
      s.myExpiresAt && `${new Date(s.myExpiresAt).toLocaleString()} 到期`].filter(Boolean);
    button.append(title, createEl('span', 'caption', meta.join(' · ')));
    button.onclick = () => {
      nas.space = s;
      renderSpaces();
      void attempt(() => listFiles(''));
    };
    return button;
  }));
}

const spaceRoute = (id, suffix) => `nas/spaces/${id}/${suffix}`;
const writable = () => nas.space?.myAccess === 'rw' && nas.space.mountOnline && !nas.loading;

async function listFiles(dir = nas.dir) {
  if (!nas.space) return;
  const seq = ++nas.listing;
  const prevDir = nas.dir;
  const route = spaceRoute(nas.space.id, 'files?path=' + encodeURIComponent(dir));
  nas.dir = dir;
  nas.entries = [];
  nas.selected = null;
  nas.loading = true;
  el('fileSearch').value = '';
  renderFiles();
  try {
    const result = await request('GET', route);
    if (seq !== nas.listing) return;
    nas.dir = result.currentPath;
    nas.entries = result.entries;
    nas.space = result.space || nas.space;
    nas.loading = false;
    renderFiles();
  } catch (err) {
    if (seq === nas.listing) {
      nas.loading = false;
      nas.dir = prevDir;
      renderFiles();
      el('files').replaceChildren(createEl('div', 'files-empty', err.message || '读取目录失败'));
    }
  }
}

function bytes(value) {
  const n = Number(value || 0);
  const i = Math.max(0, Math.min(4, Math.floor(Math.log2(n || 1) / 10)));
  return `${(n / 1024 ** i).toFixed(i ? 1 : 0)} ${['B', 'KB', 'MB', 'GB', 'TB'][i]}`;
}

function entryActions(entry, preview = false) {
  const { slug, id } = nas.space;
  const ref = `NAS空间: ${slug} | 路径: ${entry.relativePath}`;
  const actions = [
    action('交给本地 Agent', () => openNasAgentModal(entry), 'btn-tonal'),
    action('复制 Agent 引用路径', () => copyText(ref)),
    action('仅复制路径', () => copyText(entry.relativePath)),
  ];
  if (entry.kind === 'file') {
    if (!preview) actions.unshift(action('预览', () => previewEntry(entry)));
    actions.push(action('下载', () => downloadEntry(id, entry), 'btn-primary'));
  }
  if (writable() && !preview) {
    actions.push(action('重命名', () => editName(entry)), action('删除', () => openConfirmModal({
      title: '删除' + (entry.kind === 'dir' ? '文件夹' : '文件'),
      message: `确认从「${nas.space.name}」删除 ${entry.relativePath}？此操作无法撤销。`, confirmLabel: '删除',
      onConfirm: () => attempt(async () => {
        await request('DELETE', spaceRoute(id, 'entry?path=' + encodeURIComponent(entry.relativePath)));
        await listFiles();
      }),
    }), 'btn-ghost is-danger-text'));
  }
  return actions;
}

function getSelectedNasAgentBinding() {
  const id = dom.nasAgentBinding.value;
  return state.bindings.find((b) => b.id === id) || null;
}

async function checkNasAgentMcpStatus() {
  const b = getSelectedNasAgentBinding();
  const reqSeq = ++state.nasAgentMcpSeq;
  if (!b || (b.tool !== 'codex' && b.tool !== 'claude') || b.tokenLocked) {
    dom.nasAgentSyncMcpWrap.classList.add('is-hidden');
    return;
  }
  const clientName = b.tool === 'claude' ? 'Claude Code' : 'Codex CLI';
  dom.nasAgentSyncMcpLabel.textContent = `启动前自动为 ${clientName} 补齐 Bipolar OA MCP 配置`;
  dom.nasAgentSyncMcpWrap.classList.add('is-hidden');
  const res = await apiRequest('GET', '/api/mcp-config/status');
  if (reqSeq !== state.nasAgentMcpSeq || dom.nasAgentModal.classList.contains('is-hidden')) {
    return;
  }
  if (!res.ok) return;
  const info = res.data?.[b.tool];
  const needsSync = !info?.configured || !info?.hasToken || !isSameMcpUrl(info.url, b.oaUrl);
  if (needsSync) {
    dom.nasAgentSyncMcp.checked = true;
    dom.nasAgentSyncMcpWrap.classList.remove('is-hidden');
  }
}

function openNasAgentModal(entry) {
  if (!nas.space) return;
  const target = {
    spaceSlug: nas.space.slug,
    spaceName: nas.space.name,
    relativePath: entry.relativePath || '',
    entryKind: entry.kind === 'dir' ? 'dir' : 'file',
  };
  state.nasAgentTarget = target;
  dom.nasAgentTargetKind.textContent = target.entryKind === 'dir' ? '文件夹' : '文件';
  dom.nasAgentTargetPath.textContent = `NAS空间: ${target.spaceSlug} | 路径: ${target.relativePath || '/'}`;
  setFormError(dom.nasAgentFormError, '');
  dom.nasAgentSyncMcpWrap.classList.add('is-hidden');
  dom.nasAgentSyncMcp.checked = true;

  const accountUrl = normalizeUrlForCompare(nas.account.oaUrl);
  const frag = document.createDocumentFragment();
  const usable = [];
  for (const b of state.bindings) {
    const isPi = b.tool === 'pi';
    const opt = new Option(
      isPi
        ? `${b.label} · PI (Pi 不支持工具调用)`
        : `${b.label} · ${TOOL_BADGE[b.tool] || String(b.tool).toUpperCase()} (${b.oaUrl})`,
      b.id,
    );
    if (isPi) opt.disabled = true;
    else usable.push(b);
    frag.appendChild(opt);
  }
  if (!state.bindings.length) {
    const opt = new Option('暂无已保存的专职会话绑定', '');
    opt.disabled = true;
    frag.appendChild(opt);
  }
  dom.nasAgentBinding.replaceChildren(frag);

  if (!usable.length) {
    dom.nasAgentBinding.value = '';
    dom.btnSubmitNasAgent.disabled = true;
    dom.btnNasAgentNewBinding.classList.remove('is-hidden');
    setInlineFeedback(
      dom.nasAgentBindingHint,
      state.bindings.length
        ? '当前仅有的 Pi 客户端不支持工具调用，请新增 Codex / Claude / Antigravity 绑定。'
        : '尚未绑定本机专职会话，请先新增一个专职绑定。',
      'warn',
    );
  } else {
    const preferred =
      usable.find((b) => normalizeUrlForCompare(b.oaUrl) === accountUrl && !b.tokenLocked) ||
      usable.find((b) => normalizeUrlForCompare(b.oaUrl) === accountUrl) ||
      usable[0];
    dom.nasAgentBinding.value = preferred.id;
    dom.btnSubmitNasAgent.disabled = false;
    dom.btnNasAgentNewBinding.classList.add('is-hidden');
    setInlineFeedback(dom.nasAgentBindingHint, '');
  }

  openModal(dom.nasAgentModal);
  void checkNasAgentMcpStatus();
}

function appendNasPromptChip(text) {
  const cur = dom.nasAgentInstruction.value.trim();
  if (!cur) {
    dom.nasAgentInstruction.value = text;
  } else if (!cur.includes(text)) {
    dom.nasAgentInstruction.value = `${cur}\n${text}`;
  }
  dom.nasAgentInstruction.focus();
}

async function handleSubmitNasAgent() {
  setFormError(dom.nasAgentFormError, '');
  const target = state.nasAgentTarget;
  const b = getSelectedNasAgentBinding();
  const instruction = dom.nasAgentInstruction.value.trim();
  if (!target) {
    setFormError(dom.nasAgentFormError, '未选择目标 NAS 资源');
    return;
  }
  if (!b || b.tool === 'pi') {
    setFormError(dom.nasAgentFormError, '请选择可用的非 Pi 专职会话绑定');
    return;
  }
  if (!instruction) {
    setFormError(dom.nasAgentFormError, '请填写或点选处理指令');
    dom.nasAgentInstruction.focus();
    return;
  }
  if (instruction.length > 4000) {
    setFormError(dom.nasAgentFormError, '指令长度不能超过 4000 个字符');
    return;
  }
  const syncMcp = !dom.nasAgentSyncMcpWrap.classList.contains('is-hidden') && dom.nasAgentSyncMcp.checked;
  dom.btnSubmitNasAgent.disabled = true;
  try {
    const res = await apiRequest('POST', `/api/bindings/${encodeURIComponent(b.id)}/local-nas-task`, {
      ...target,
      instruction,
      syncMcp,
    });
    if (!res.ok) {
      setFormError(dom.nasAgentFormError, res.data?.error || '启动本地协作任务失败');
      return;
    }
    if (res.data?.task && b.runtime) {
      b.runtime.lastLocalTask = res.data.task;
    }
    dom.nasAgentInstruction.value = '';
    closeModal(dom.nasAgentModal);
    closePreview();
    switchWorkspace(false);
    state.selectedId = b.id;
    state.renderedDraftKey = '';
    renderAll();

    if (res.data?.mcpSyncError) {
      showToast(`任务已启动，但 MCP 自动补齐失败：${res.data.mcpSyncError}`, 'warn');
    } else if (res.data?.mcpSynced) {
      showToast('已自动补齐 MCP 配置并启动本地处理任务', 'ok');
    } else {
      showToast(`已交给「${b.label}」在本地处理`, 'ok');
    }
  } finally {
    dom.btnSubmitNasAgent.disabled = false;
  }
}

function renderFiles() {
  const folder = nas.space;
  el('spaceName').textContent = folder?.name || '部门资料库';
  el('mkdir').disabled = el('upload').disabled = !writable();
  document.querySelector('.file-head').classList.toggle('is-hidden', nas.grid);
  const crumbs = el('crumbs');
  crumbs.replaceChildren();
  if (folder) {
    crumbs.append(action(folder.slug, () => listFiles(''), 'btn-tonal'));
    const parts = nas.dir.split('/').filter(Boolean);
    parts.forEach((name, i) => crumbs.append('›', action(name, () => listFiles(parts.slice(0, i + 1).join('/')), 'btn-ghost')));
  }
  const query = el('fileSearch').value.trim().toLowerCase();
  const entries = nas.entries.filter(x => x.name.toLowerCase().includes(query));
  const files = el('files');
  files.classList.toggle('grid', nas.grid);
  files.replaceChildren();
  const footer = el('fileActions');
  footer.replaceChildren(createEl('span', 'caption', `${entries.length} 项 · ${writable() ? '拖放文件到此处上传' : '只读'}`));
  if (!entries.length) {
    files.append(createEl('div', 'files-empty', nas.loading ? '正在读取…' : query ? '没有匹配项' : '文件夹为空'));
    return;
  }
  for (const entry of entries) {
    const dir = entry.kind === 'dir';
    const row = createEl('div', 'file-row');
    row.setAttribute('role', 'listitem');
    const name = createEl('button', 'file-name');
    name.title = entry.name;
    name.append(createIcon(dir ? 'folder' : 'file', nas.grid ? 38 : 20), createEl('span', '', entry.name));
    const select = () => {
      nas.selected = entry;
      files.querySelector('.selected')?.classList.remove('selected');
      row.classList.add('selected');
      footer.replaceChildren(...entryActions(entry));
    };
    const more = createEl('button', 'btn btn-xs btn-ghost', '•••');
    more.setAttribute('aria-label', entry.name + ' 的操作');
    row.onclick = select;
    name.onclick = event => {
      event.stopPropagation();
      select();
      void attempt(() => dir ? listFiles(entry.relativePath) : previewEntry(entry));
    };
    row.append(name, createEl('span', 'caption', dir ? '—' : bytes(entry.sizeBytes)),
      createEl('span', 'caption mtime', new Date(entry.mtimeMs).toLocaleString()), more);
    files.append(row);
  }
}

function editName(entry) {
  if (!writable()) return;
  pendingName = { entry, dir: nas.dir, id: nas.space.id };
  el('nameTitle').textContent = entry ? '重命名' : '新建文件夹';
  el('entryName').value = entry?.name || '';
  openModal(el('nameModal'));
  el('entryName').select();
}

async function saveName() {
  const { entry, dir, id } = pendingName;
  const name = el('entryName').value.trim();
  if (!name || /[\\/]/.test(name)) throw new Error('请输入不含路径分隔符的名称');
  if (entry) await request('POST', spaceRoute(id, 'rename'), { path: entry.relativePath, newName: name });
  else await request('POST', spaceRoute(id, 'mkdir'), { dir, name });
  closeModal(el('nameModal'));
  await listFiles();
}

function closePreview() {
  nas.preview++;
  hide('previewDrawer');
  el('previewContent').replaceChildren();
  el('previewActions').replaceChildren();
  if (nas.ticket) void request('DELETE', 'nas/media-ticket/' + nas.ticket).catch(() => {});
  nas.ticket = null;
}

function table(rows) {
  const grid = createEl('table');
  for (const values of rows) {
    const row = grid.insertRow();
    for (const value of values) row.insertCell().textContent = String(value ?? '');
  }
  return grid;
}

function renderDocument(container, raw) {
  container.replaceChildren();
  const data = raw?.preview && typeof raw.preview === 'object' ? raw.preview : raw;
  if (!data || raw?.mode === 'binary' || data.kind === 'binary') {
    container.append(createEl('p', 'caption', '此文件包含二进制或受保护内容，暂不支持内联预览，请下载后查看。'));
    return;
  }
  if (data.truncated) container.append(createEl('p', 'caption', '预览内容已截断，下载可查看原文件。'));
  if (data.kind === 'text') {
    container.append(createEl('pre', '', String(data.content ?? '')));
    return;
  }
  if (data.kind === 'docx') {
    const blocks = Array.isArray(data.blocks) ? data.blocks : [];
    if (!blocks.length) {
      container.append(createEl('p', 'caption', '文档暂无可预览内容。'));
      return;
    }
    for (const block of blocks) {
      if (block.type === 'table') container.append(table(Array.isArray(block.rows) ? block.rows : []));
      else {
        const tag = block.type === 'heading' ? ['h1', 'h2', 'h3'][block.level - 1] || 'h3' : block.bold ? 'strong' : 'p';
        container.append(createEl(tag, '', String(block.text ?? '')));
      }
    }
    return;
  }
  if (data.kind === 'xlsx') {
    const sheets = Array.isArray(data.sheets) ? data.sheets : [];
    if (!sheets.length) {
      container.append(createEl('p', 'caption', '表格暂无可预览工作表。'));
      return;
    }
    const select = createEl('select');
    select.setAttribute('aria-label', '工作表');
    const area = createEl('div');
    sheets.forEach((sheet, i) => select.add(new Option(sheet.name, String(i))));
    select.onchange = () => {
      const sheet = sheets[Number(select.value)];
      if (!sheet) return;
      const nodes = [];
      if (sheet.truncated) nodes.push(createEl('p', 'caption', '仅展示工作表部分内容'));
      nodes.push(table(Array.isArray(sheet.rows) ? sheet.rows : []));
      area.replaceChildren(...nodes);
    };
    container.append(select, area);
    select.onchange();
    return;
  }
  container.append(createEl('p', 'caption', '此文件暂不支持内联预览，请下载后查看。'));
}

function mediaTicket(id, entry, mode) {
  return request('POST', spaceRoute(id, 'media-ticket'), { path: entry.relativePath, filename: entry.name, mode });
}

async function previewEntry(entry) {
  closePreview();
  const seq = nas.preview;
  const id = nas.space.id;
  hide('previewDrawer', false);
  el('previewName').textContent = entry.name;
  el('previewActions').replaceChildren(...entryActions(entry, true));
  const content = el('previewContent');
  content.textContent = '正在加载预览…';
  const kind = entry.previewKind;
  try {
    if (['text', 'docx', 'xlsx'].includes(kind)) {
      const data = await request('GET', spaceRoute(id, 'preview?path=' + encodeURIComponent(entry.relativePath)));
      if (nas.preview === seq) renderDocument(content, data);
    } else if (['image', 'pdf', 'video', 'audio'].includes(kind)) {
      const { ticket, url } = await mediaTicket(id, entry, 'preview');
      if (nas.preview !== seq) return void request('DELETE', 'nas/media-ticket/' + ticket).catch(() => {});
      nas.ticket = ticket;
      const viewer = createEl(({ image: 'img', pdf: 'iframe', video: 'video', audio: 'audio' })[kind]);
      viewer.title = entry.name;
      viewer.controls = true;
      viewer.onerror = () => { if (seq === nas.preview) content.textContent = '预览失败，请下载查看或重新打开。'; };
      viewer.src = url;
      content.replaceChildren(viewer);
    } else content.textContent = '此类型暂不支持内联预览，请下载后查看。';
  } catch (err) {
    if (seq === nas.preview) content.textContent = err.message;
  }
}

async function downloadEntry(spaceId, entry) {
  if (isDesktop) {
    const task = await desktopBridge.downloadNasFile({ spaceId, path: entry.relativePath, filename: entry.name });
    if (task) closePreview();
  } else {
    const { url } = await mediaTicket(spaceId, entry, 'download');
    const link = createEl('a');
    link.href = url;
    link.download = entry.name;
    link.click();
  }
}

async function uploadFiles(files) {
  if (!writable()) return;
  const spaceId = nas.space.id;
  const dir = nas.dir;
  el('transfers').open = true;
  if (isDesktop) {
    const items = files ? await desktopBridge.registerDroppedFiles(Array.from(files)) : await desktopBridge.pickUploadFiles();
    if (items.length) await desktopBridge.startNasUpload({ spaceId, dir, fileTokens: items.map(f => f.fileToken) });
    return;
  }
  if (!files) return el('browserPicker').click();
  for (const file of Array.from(files)) void uploadBrowserFile(spaceId, dir, file);
}

// 浏览器没有本机路径权限，用 Blob.slice 和 XHR 原生上传进度逐片发送。
async function uploadBrowserFile(spaceId, dir, file) {
  const job = {
    taskId: crypto.randomUUID(), fileName: file.name, direction: 'upload', totalBytes: file.size, transferredBytes: 0,
    startedAt: Date.now(), status: 'running', chunked: file.size > 16 * 1024 ** 2, controller: new AbortController(),
  };
  nas.browserJobs.set(job.taskId, job);
  renderTransfers();
  const { signal } = job.controller;
  const base = spaceRoute(spaceId, '');
  let startOffset = 0;
  let lastUpdate = 0;
  function send(method, endpoint, from, end) {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open(method, '/api/' + base + endpoint);
      xhr.setRequestHeader('X-Connector-Secret', getStoredSecret());
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      const abort = () => xhr.abort();
      signal.addEventListener('abort', abort, { once: true });
      xhr.onloadend = () => signal.removeEventListener('abort', abort);
      xhr.upload.onprogress = event => {
        job.transferredBytes = from + event.loaded;
        const now = Date.now();
        job.bytesPerSecond = (job.transferredBytes - startOffset) * 1000 / Math.max(1, now - job.startedAt);
        if (now - lastUpdate >= 200) { lastUpdate = now; renderTransfers(); }
      };
      xhr.onerror = xhr.onabort = () => reject(new Error('上传中断'));
      xhr.responseType = 'json';
      xhr.onload = () => xhr.status >= 200 && xhr.status < 300 ? resolve(xhr.response)
        : reject(new Error(xhr.response?.error || '上传失败'));
      xhr.send(file.slice(from, end));
    });
  }
  try {
    if (!job.chunked) await send('POST', 'upload-stream?' + new URLSearchParams({ dir, name: file.name }), 0, file.size);
    else {
      const init = await request('POST', base + 'uploads/init', {
        dir, name: file.name, totalSize: file.size, lastModified: Math.floor(file.lastModified),
      });
      if (!/^[\w-]+$/.test(init.uploadId)) throw new Error('分片任务无效');
      job.route = base + 'uploads/' + init.uploadId;
      job.resumed = init.resumed;
      let offset = startOffset = init.uploadedBytes;
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > file.size ||
        !Number.isSafeInteger(init.chunkSize) || init.chunkSize < 1 || init.chunkSize > 64 * 1024 ** 2) throw new Error('续传参数无效');
      while (offset < file.size) {
        const end = Math.min(file.size, offset + init.chunkSize);
        const result = await send('PUT', `uploads/${init.uploadId}/chunk?offset=${offset}`, offset, end);
        if (result.uploadedBytes !== end) throw new Error('分片确认长度不匹配');
        offset = end;
      }
      signal.throwIfAborted();
      await request('POST', job.route + '/complete', {});
    }
    job.status = 'completed';
    job.transferredBytes = file.size;
    if (nas.space?.id === spaceId && nas.dir === dir) await listFiles();
  } catch (err) {
    job.status = signal.aborted ? 'canceled' : 'failed';
    if (!signal.aborted) job.error = err.message;
    if (signal.aborted && job.route && nas.browserJobs.has(job.taskId)) {
      await request('DELETE', job.route).catch(() => { job.error = '远端分片清理失败'; });
    }
  }
  renderTransfers();
}

function updateTransfers(transfers) {
  const completed = transfers.some(t => t.status === 'completed' && t.direction === 'upload' && Number(t.spaceId) === nas.space?.id &&
    nas.transfers.some(prev => prev.taskId === t.taskId && prev.status !== 'completed'));
  nas.transfers = transfers;
  renderTransfers();
  if (completed && nas.visible) void attempt(() => listFiles());
}

const isActiveJob = t => ['running', 'created'].includes(t.status);
function renderTransfers() {
  const jobs = [...nas.transfers, ...nas.browserJobs.values()];
  const running = jobs.filter(isActiveJob).length;
  hide('transfers', !jobs.length);
  el('transferTitle').textContent = `传输队列 · ${running} 项进行中 / 共 ${jobs.length} 项`;
  const statuses = { created: '准备中', running: '传输中', completed: '已完成', canceled: '已取消', failed: '失败' };
  el('transferList').replaceChildren(...jobs.reverse().map(t => {
    const row = createEl('div', 'work-row job');
    const details = createEl('div', 'grow');
    const info = [t.direction === 'upload' ? '上传' : '下载', t.fileName, t.chunked && (t.resumed ? '断点续传' : '分片'), statuses[t.status]];
    details.append(createEl('strong', '', info.filter(Boolean).join(' · ')));
    let stats = `${bytes(t.transferredBytes)} / ${bytes(t.totalBytes)}`;
    if (isActiveJob(t)) {
      const bar = createEl('progress');
      bar.max = t.totalBytes || 1;
      if (t.totalBytes) bar.value = t.transferredBytes;
      details.append(bar);
      if (t.bytesPerSecond) {
        stats += ` · ${bytes(t.bytesPerSecond)}/s`;
        if (t.totalBytes) stats += ` · 剩余约 ${Math.ceil((t.totalBytes - t.transferredBytes) / t.bytesPerSecond)} 秒`;
      }
    }
    details.append(createEl('div', 'caption', t.error || stats));
    row.append(details);
    if (isActiveJob(t)) row.append(action('取消', () => t.controller ? t.controller.abort() : request('POST', `transfers/${t.taskId}/cancel`)));
    if (t.direction === 'download' && t.status === 'completed' && isDesktop) {
      row.append(action(state.appInfo.platform === 'darwin' ? '在访达中显示' : '在资源管理器中显示', () => desktopBridge.showInFolder(t.taskId)));
    }
    return row;
  }));
}

function bindWorkbench() {
  const click = (id, fn) => { el(id).onclick = () => attempt(fn); };
  const submit = (id, fn) => {
    el(id).onsubmit = event => {
      event.preventDefault();
      void attempt(fn);
    };
  };
  for (const [id, icon] of [['navAgent', 'chat'], ['navNas', 'folder'], ['navMcp', 'layers']]) {
    el(id).prepend(createIcon(icon, 21));
  }
  click('navAgent', () => switchWorkspace(false));
  click('navNas', () => switchWorkspace(true));
  click('replyLogin', () => switchWorkspace(true));
  click('navMcp', openMcp);
  click('openMcp', openMcp);
  click('closeMcp', () => closeModal(el('mcpModal')));
  click('btnCloseNasAgentModal', () => closeModal(el('nasAgentModal')));
  click('btnCancelNasAgentModal', () => closeModal(el('nasAgentModal')));
  el('nasAgentBinding').onchange = () => void checkNasAgentMcpStatus();
  click('btnNasAgentNewBinding', () => {
    closeModal(el('nasAgentModal'));
    closePreview();
    switchWorkspace(false);
    openBindingModal(null);
  });
  click('btnPromptSummary', () => appendNasPromptChip('提炼核心要点与结论'));
  click('btnPromptSpec', () => appendNasPromptChip('核对数据与规格清单'));
  click('btnPromptList', () => appendNasPromptChip('梳理目录下相关资料'));
  submit('nasAgentForm', handleSubmitNasAgent);
  click('copyResume', copyResume);
  click('threadToggle', () => {
    const collapsed = el('threadBody').classList.toggle('is-hidden');
    el('threadToggle').setAttribute('aria-expanded', String(!collapsed));
  });
  click('refreshThread', refreshThread);
  function setDirect(direct) {
    hide('guidanceForm', direct);
    hide('directForm', !direct);
    active('guidanceMode', !direct);
    active('directMode', direct);
    if (!direct) hide('suggestUser');
    replyHint();
  }
  click('guidanceMode', () => setDirect(false));
  click('directMode', () => setDirect(true));
  el('replyMode').onchange = replyIdentity;
  click('suggestUser', () => {
    el('replyMode').value = 'user';
    replyIdentity();
  });
  submit('directForm', directReply);
  submit('loginForm', login);
  click('refreshAccount', async () => {
    const account = await request('POST', 'oa/auth/refresh');
    if (nas.account.updatedAt !== account.updatedAt) updateAccount(account);
    if (account.loggedIn && !account.mustChangePassword) await loadSpaces();
  });
  click('openOa', () => isDesktop ? desktopBridge.openExternal(nas.account.oaUrl) :
    window.open(nas.account.oaUrl, '_blank', 'noopener,noreferrer'));
  click('logout', async () => {
    const account = await request('POST', 'oa/auth/logout');
    if (nas.account.loggedIn && nas.account.updatedAt <= account.updatedAt) updateAccount(account);
  });
  click('refreshFiles', () => nas.space ? listFiles() : loadSpaces());
  click('closePreview', closePreview);
  click('mkdir', () => editName(null));
  submit('nameForm', saveName);
  click('cancelName', () => closeModal(el('nameModal')));
  el('fileSearch').oninput = renderFiles;
  for (const id of ['gridMode', 'listMode']) {
    click(id, () => {
      nas.grid = id === 'gridMode';
      active('gridMode', nas.grid);
      active('listMode', !nas.grid);
      renderFiles();
    });
  }
  click('upload', () => uploadFiles());
  el('browserPicker').onchange = event => {
    const files = [...event.target.files];
    event.target.value = '';
    void attempt(() => uploadFiles(files));
  };
  const finder = el('finder');
  window.addEventListener('dragover', e => e.preventDefault());
  window.addEventListener('drop', e => { e.preventDefault(); hide('dropZone'); });
  finder.ondragover = e => {
    if (writable() && e.dataTransfer.types.includes('Files')) hide('dropZone', false);
  };
  finder.ondragleave = e => { if (!finder.contains(e.relatedTarget)) hide('dropZone'); };
  finder.ondrop = e => {
    e.preventDefault();
    if (writable()) void attempt(() => uploadFiles(e.dataTransfer.files));
  };
  click('clearTransfers', async () => {
    for (const [key, job] of nas.browserJobs) if (!isActiveJob(job)) nas.browserJobs.delete(key);
    updateTransfers((await request('POST', 'transfers/clear-finished')).transfers);
  });
  document.addEventListener('keydown', event => {
    if (
      event.key !== 'Escape' ||
      !dom.confirmModal.classList.contains('is-hidden') ||
      !dom.nasAgentModal.classList.contains('is-hidden') ||
      !dom.bindingModal.classList.contains('is-hidden') ||
      !dom.envModal.classList.contains('is-hidden') ||
      !dom.secretModal.classList.contains('is-hidden')
    ) {
      return;
    }
    if (!el('nameModal').classList.contains('is-hidden')) closeModal(el('nameModal'));
    else if (!el('mcpModal').classList.contains('is-hidden')) closeModal(el('mcpModal'));
    else closePreview();
  }, true);
}

void bootstrap();
