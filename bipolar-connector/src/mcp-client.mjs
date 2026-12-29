/**
 * 面向 Bipolar OA (/mcp) 的零依赖 Streamable HTTP MCP 客户端（P1-1 / P1-6）。
 * - 统一超时与取消信号控制，保留 HTTP 状态码便于识别 401/403 撤权；
 * - 精准解析 join 返回中的 participantId、/listen/:key 及离线待回复话题；
 * - 精准解析 check_inbox 返回中「进行中 + 需要你回复」的全部目标话题列表与分页提示；
 * - 支持 list_rooms 拉取当前令牌有权限访问的项目列表供桌面端下拉选择。
 */

import { normalizeOaBaseUrl } from './oa-account.mjs';

function oaBase(raw) {
  const base = normalizeOaBaseUrl(raw);
  if (!base) throw new Error('OA 地址无效');
  return base;
}

function buildAbortSignal(timeoutMs, externalSignal) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!externalSignal) return timeoutSignal;
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([timeoutSignal, externalSignal]);
  }
  const ac = new AbortController();
  const onAbort = () => ac.abort();
  timeoutSignal.addEventListener('abort', onAbort, { once: true });
  externalSignal.addEventListener('abort', onAbort, { once: true });
  return ac.signal;
}

export async function mcpCall(oaUrl, token, toolName, args = {}, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? 25_000;
  const endpoint = `${oaBase(oaUrl)}/mcp`;
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: Date.now(),
      method: 'tools/call',
      params: { name: toolName, arguments: args },
    }),
    redirect: 'manual',
    signal: buildAbortSignal(timeoutMs, opts.signal),
  });

  const rawText = await res.text();
  if (!res.ok) {
    const err = new Error(`MCP HTTP ${res.status}: ${rawText.slice(0, 240)}`);
    err.status = res.status;
    throw err;
  }

  let payload;
  const trimmed = rawText.trim();
  if (trimmed.startsWith('{')) {
    payload = JSON.parse(trimmed);
  } else {
    const dataLine = trimmed
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l.startsWith('data:'));
    if (!dataLine) throw new Error(`无法解析 MCP 响应: ${trimmed.slice(0, 240)}`);
    payload = JSON.parse(dataLine.slice(5).trim());
  }

  if (payload.error) {
    const err = new Error(`MCP Error ${payload.error.code}: ${payload.error.message}`);
    err.rpcCode = payload.error.code;
    throw err;
  }

  const text = (payload.result?.content ?? [])
    .filter((c) => c.type === 'text')
    .map((c) => c.text)
    .join('\n');

  if (payload.result?.isError) {
    const err = new Error(text || `MCP 工具 ${toolName} 执行失败`);
    err.isToolError = true;
    throw err;
  }
  return text;
}

/** 解析 join 输出里“等你回复的话题”中状态为「进行中」的话题 ID 列表及未读数 */
export function parseJoinPendingInfo(joinText) {
  const lines = String(joinText || '').split('\n');
  const pendingThreadIds = [];
  let inPendingSection = false;

  for (const line of lines) {
    if (/^等你回复的话题（\d+）：/.test(line)) {
      inPendingSection = true;
      continue;
    }
    if (inPendingSection) {
      if (line.startsWith('用 reply(') || line.startsWith('其他发给你') || line.startsWith('你有 ') || line.startsWith('规则：')) {
        inPendingSection = false;
        continue;
      }
      const m = /^-\s+(t\d+)「[^」]*」([^\n]+)/.exec(line);
      if (m && !m[2].includes('已暂停') && !m[2].includes('已解决')) {
        if (!pendingThreadIds.includes(m[1])) pendingThreadIds.push(m[1]);
      }
    }
  }

  const unreadMatch = /你有\s+(\d+)\s+条未读/.exec(joinText);
  const unreadCount = unreadMatch ? Number(unreadMatch[1]) : 0;
  const globalPaused = joinText.includes('系统已全局暂停');
  const roomPaused = joinText.includes('聊天室已暂停');
  const muted = joinText.includes('你已被禁言');

  return { pendingThreadIds, unreadCount, globalPaused, roomPaused, muted };
}

/** 加入项目并解析 participant_id、/listen/:key 以及离线积压的待回复话题 */
export async function joinOaRoom({ oaUrl, token, projectSlug, sessionName, role, room, signal }) {
  const text = await mcpCall(
    oaUrl,
    token,
    'join',
    {
      project: projectSlug,
      session_name: sessionName,
      role: role || sessionName,
      ...(room ? { room } : {}),
    },
    { signal },
  );

  const pidMatch = /你是\s+(p\d+)/.exec(text);
  const listenMatch = /(https?:\/\/[^\s"'`]+\/listen\/lk_[a-zA-Z0-9_-]+)/.exec(text);
  if (!pidMatch) {
    throw new Error(`join 返回中未找到 participant_id: ${text.slice(0, 300)}`);
  }
  const pendingInfo = parseJoinPendingInfo(text);
  return {
    participantId: pidMatch[1],
    listenUrl: listenMatch ? listenMatch[1] : null,
    rawText: text,
    ...pendingInfo,
  };
}

/**
 * 精准解析 check_inbox 返回中：
 * 1) replyThreadIds：状态为「进行中」（非已解决/已暂停）且包含「需要你回复」消息的话题 ID（按先后去重）
 * 2) allOpenThreadIds：状态为「进行中」的全部话题 ID（供手动拉起时兜底）
 * 3) remaining：剩余未拉完的未读消息条数
 */
export function parseInboxThreads(inboxText) {
  const text = String(inboxText || '');
  const lines = text.split('\n');
  const replyThreadIds = [];
  const allOpenThreadIds = [];

  let currentThreadId = null;
  let currentOpen = false;
  let currentNeedsReply = false;

  const flush = () => {
    if (!currentThreadId) return;
    if (currentOpen) {
      if (!allOpenThreadIds.includes(currentThreadId)) allOpenThreadIds.push(currentThreadId);
      if (currentNeedsReply && !replyThreadIds.includes(currentThreadId)) {
        replyThreadIds.push(currentThreadId);
      }
    }
  };

  for (const line of lines) {
    const header = /^—\s+(t\d+)「[^」]*」(.+)\s+—$/.exec(line.trim());
    if (header) {
      flush();
      currentThreadId = header[1];
      const statusText = header[2];
      currentOpen = !statusText.includes('已暂停') && !statusText.includes('已解决');
      currentNeedsReply = false;
      continue;
    }
    if (currentThreadId && /^\[m\d+\]\s+.*需要你回复）/.test(line)) {
      currentNeedsReply = true;
    }
  }
  flush();

  const remMatch = /还有\s+(\d+)\s+条未读/.exec(text);
  const remaining = remMatch ? Number(remMatch[1]) : 0;

  return { replyThreadIds, allOpenThreadIds, remaining };
}

/** 兼容旧引用：返回最优先待处理话题 */
export function extractLatestThreadId(inboxText) {
  const parsed = parseInboxThreads(inboxText);
  if (parsed.replyThreadIds.length > 0) return parsed.replyThreadIds[parsed.replyThreadIds.length - 1];
  if (parsed.allOpenThreadIds.length > 0) return parsed.allOpenThreadIds[parsed.allOpenThreadIds.length - 1];
  const matches = [...String(inboxText || '').matchAll(/\b(t\d+)\b/g)].map((m) => m[1]);
  if (matches.length === 0) return null;
  const unique = [...new Set(matches)].sort((a, b) => Number(b.slice(1)) - Number(a.slice(1)));
  return unique[0];
}

/** 调用 list_rooms 解析当前令牌有权访问的项目列表，供桌面端配置弹窗下拉选择 */
export async function listOaProjects(oaUrl, token, signal) {
  const text = await mcpCall(oaUrl, token, 'list_rooms', {}, { signal });
  const projects = [];
  const regex = /^项目\s+([^\s（(]+)[（(](.+)[）)]：$/gm;
  let m;
  while ((m = regex.exec(text)) !== null) {
    const slug = m[1].trim();
    const meta = m[2].trim();
    const parts = meta.split(/\s*·\s*/);
    projects.push({
      slug,
      name: parts[0] || slug,
      typeLabel: parts[1] || '',
    });
  }
  return { projects, rawText: text };
}

/** 识别是否为“目标 OA 服务端尚未升级 Agent 全局监听端点”的响应（404 或旧 /api Cookie 拦截的 401） */
function isLegacyOaGlobalUnsupported(status, data, rawText) {
  if (status === 404) return true;
  if (status === 401 && data?.code !== 'agent_auth_failed') {
    const msg = String(data?.error || rawText || '');
    if (msg.includes('未登录') || msg.includes('会话已失效')) return true;
  }
  return false;
}

/** 通用 Bearer JSON 请求封装（供 /api/agent/* 使用） */
async function agentJsonRequest(oaUrl, token, method, apiPath, body, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? 25_000;
  const base = oaBase(oaUrl);
  const headers = {
    Accept: 'application/json',
    Authorization: `Bearer ${token}`,
  };
  const fetchOpts = {
    method,
    headers,
    redirect: 'manual',
    signal: buildAbortSignal(timeoutMs, opts.signal),
  };
  if (body !== undefined && method !== 'GET') {
    headers['Content-Type'] = 'application/json';
    fetchOpts.body = JSON.stringify(body);
  }
  const res = await fetch(`${base}${apiPath}`, fetchOpts);
  const rawText = await res.text();
  let data = null;
  try {
    data = rawText ? JSON.parse(rawText) : {};
  } catch {
    data = null;
  }
  if (!res.ok) {
    const err = new Error(data?.error || `OA HTTP ${res.status}: ${rawText.slice(0, 200)}`);
    err.status = res.status;
    err.code = data?.code || '';
    if (isLegacyOaGlobalUnsupported(res.status, data, rawText)) {
      err.isLegacyOaUnsupported = true;
    }
    throw err;
  }
  return data || {};
}

/**
 * 识别当前令牌绑定的岗位 Agent 身份与授权项目列表（方案 B）：
 * - 若目标 OA 尚未升级全局接口，自动降级调用 MCP list_rooms 验证令牌并返回 { legacyOaServer: true, authorizedProjects }。
 */
export async function getOaAgentProfile(oaUrl, token, signal) {
  try {
    const data = await agentJsonRequest(oaUrl, token, 'GET', '/api/agent/profile', undefined, { signal });
    return {
      legacyOaServer: false,
      legacyTokenUnsupported: false,
      agent: data.agent || null,
      defaultSessionName: data.defaultSessionName || '',
      authorizedProjects: Array.isArray(data.authorizedProjects) ? data.authorizedProjects : [],
    };
  } catch (err) {
    if (err.code === 'legacy_token_unsupported') {
      const fallback = await listOaProjects(oaUrl, token, signal);
      return {
        legacyOaServer: false,
        legacyTokenUnsupported: true,
        agent: null,
        defaultSessionName: '',
        authorizedProjects: fallback.projects || [],
      };
    }
    if (err.isLegacyOaUnsupported) {
      const fallback = await listOaProjects(oaUrl, token, signal);
      return {
        legacyOaServer: true,
        legacyTokenUnsupported: false,
        agent: null,
        defaultSessionName: '',
        authorizedProjects: fallback.projects || [],
      };
    }
    throw err;
  }
}

/** 建立/续期 Agent 级全局监听连接（返回 alk_ 监听密钥、身份与离线待回复任务） */
export async function connectOaAgentGlobal({ oaUrl, token, sessionName, role, projectSlug, signal }) {
  const data = await agentJsonRequest(
    oaUrl,
    token,
    'POST',
    '/api/agent/connect',
    {
      ...(sessionName ? { sessionName } : {}),
      ...(role ? { role } : {}),
      ...(projectSlug ? { projectSlug } : {}),
    },
    { signal },
  );
  const listenKey = String(data.listenKey || '').trim();
  if (!listenKey) {
    throw new Error('OA 全局连接响应中缺少 listenKey');
  }
  const cleanBase = oaBase(oaUrl);
  return {
    agent: data.agent || null,
    sessionName: data.sessionName || sessionName || '',
    role: data.role || role || '',
    listenKey,
    // 固定使用已配置规范化 oaUrl 拼接，避免服务端未设 PUBLIC_URL 时下发 127.0.0.1 导致跨机失联（P1-4）
    listenUrl: `${cleanBase}/listen-agent/${encodeURIComponent(listenKey)}`,
    globalPaused: !!data.globalPaused,
    authorizedProjectCount: Number(data.authorizedProjectCount || 0),
    pendingTasks: Array.isArray(data.pendingTasks) ? data.pendingTasks : [],
  };
}

/** 拉取当前 Agent 全部授权项目下的待回复任务（服务端自动按需安全 join 目标房间） */
export async function fetchOaAgentPending({ oaUrl, token, sessionName, role, projectSlug, includeOpenPending = false, signal }) {
  const data = await agentJsonRequest(
    oaUrl,
    token,
    'POST',
    '/api/agent/pending',
    {
      ...(sessionName ? { sessionName } : {}),
      ...(role ? { role } : {}),
      ...(projectSlug ? { projectSlug } : {}),
      includeOpenPending: !!includeOpenPending,
    },
    { signal },
  );
  return {
    tasks: Array.isArray(data.tasks) ? data.tasks : [],
    authorizedProjectCount: Number(data.authorizedProjectCount || 0),
  };
}

/** 对齐 formatReadThread。标题与发送者均可包含分隔符，故由最右侧合法后缀确定边界。 */
export function parseThreadContextText(rawText) {
  const raw = String(rawText ?? '');
  const lines = raw.split(/\r?\n/);
  const head = /^(t\d+)「(.+)」\s*(已解决，只读|已暂停·需人工介入.*|进行中 · .*)$/.exec(lines[0]);
  const statusText = head?.[3] || '';
  const result = {
    rawText: raw, threadId: head?.[1] || '', title: head?.[2] || '', statusText,
    isPaused: statusText.includes('已暂停'), isResolved: statusText.includes('已解决'),
    summary: '', waitingLine: '', truncatedNotice: '', audience: '', messages: [],
  };
  let current;
  let body = [];
  function finish() {
    if (current) current.body = body.join('\n');
    current = null;
    body = [];
  }
  const bodyLines = lines.slice(head ? 1 : 0);
  let lastNonEmptyIdx = -1;
  for (let i = bodyLines.length - 1; i >= 0; i -= 1) {
    if (bodyLines[i].trim()) {
      lastNonEmptyIdx = i;
      break;
    }
  }
  for (let idx = 0; idx < bodyLines.length; idx += 1) {
    const line = bodyLines[idx];
    const system = /^\[m(\d+)\]\s+系统：(.*)$/.exec(line);
    const sender = /^\[m(\d+)\]\s+(.+)（([^）]+)）：$/.exec(line);
    const inHeader = result.messages.length === 0;
    if (system || sender) {
      finish();
      if (system) {
        result.messages.push({ msgId: 'm' + system[1], sender: '系统', meta: '系统消息', body: system[2], isSystem: true });
      } else {
        current = { msgId: 'm' + sender[1], sender: sender[2], meta: sender[3], isSystem: false };
        result.messages.push(current);
      }
    } else if (inHeader && /^结论：/.test(line)) {
      result.summary = line.slice(3);
    } else if (
      (inHeader && /^(在等\s+|无人待回复$)/.test(line)) ||
      (!inHeader && idx === lastNonEmptyIdx && /^(?:在等\s+.+\s+回复|无人待回复)$/.test(line))
    ) {
      finish();
      result.waitingLine = line;
    } else if (inHeader && /^（前面还有\s+\d+\s+条/.test(line)) {
      result.truncatedNotice = line;
    } else if (current) body.push(line);
    else if (inHeader && line.startsWith('发起人 ')) result.audience = line;
  }
  finish();
  return result;
}
