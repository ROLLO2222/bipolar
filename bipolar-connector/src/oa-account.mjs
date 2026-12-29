import fs from 'node:fs';
import { redactSecrets, writeFileAtomic } from './secret-store.mjs';

export function normalizeOaBaseUrl(raw) {
  if (typeof raw !== 'string' || /[\x00-\x1f\x7f?#\\]/.test(raw)) return null;
  try {
    const url = new URL(raw.trim());
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) return null;
    return url.origin + url.pathname.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

export function httpError(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

function profile(data) {
  if (!data?.user) throw httpError(502, 'OA 未返回有效员工身份');
  const { id, username, displayName, role, status, memberships = [], mustChangePassword } = data.user;
  const departments = memberships.filter(m => m.status === 'active').map(m => ({
    id: m.departmentId, name: m.departmentName, positionTitle: m.positionTitle, isDeptHead: !!m.isDeptHead,
  }));
  return {
    user: { id, username, displayName, role, status }, departments, sessionExpired: false,
    mustChangePassword: data.mustChangePassword === true || mustChangePassword === true,
  };
}

export class OaAccountStore {
  constructor(filePath, cryptoAdapter = null) {
    this.filePath = filePath;
    this.cryptoAdapter = cryptoAdapter;
    this.accountEpoch = 0;
    this.listeners = new Set();
    this.load();
  }

  load() {
    this.state = { oaUrl: '', user: null, departments: [], mustChangePassword: false, sessionExpired: false, updatedAt: null };
    this.cookie = '';
    this.cookieLocked = false;
    if (!fs.existsSync(this.filePath)) return this.getPublicState();
    try {
      const data = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      for (const k of Object.keys(this.state)) this.state[k] = data[k] ?? this.state[k];
      if (data.cookieEnc) {
        if (!normalizeOaBaseUrl(data.oaUrl)) throw new Error();
        if (data.cookieScheme === 'safeStorage') {
          if (!this.cryptoAdapter?.isAvailable()) throw new Error();
          this.cookie = this.cryptoAdapter.decrypt(data.cookieEnc);
        } else if (data.cookieScheme === 'plain') {
          this.cookie = Buffer.from(data.cookieEnc, 'base64').toString();
          if (this.cryptoAdapter?.isAvailable()) this.save();
        } else throw new Error();
      }
    } catch {
      // 无法解密或数据损坏时保持磁盘原样，禁止 Headless 降级覆盖钥匙串密文。
      this.cookie = '';
      this.cookieLocked = true;
    }
    return this.getPublicState();
  }

  canHealLocked() {
    return Boolean(this.cookieLocked && this.cryptoAdapter?.isAvailable());
  }

  save(state = this.state, cookie = this.cookie, { allowUnlock = false } = {}) {
    if (this.cookieLocked && !(allowUnlock && this.canHealLocked())) {
      throw httpError(409, '员工会话已锁定，请在原桌面环境解锁');
    }
    const data = { ...state };
    if (cookie) {
      if (this.cryptoAdapter && !this.cryptoAdapter.isAvailable()) throw httpError(503, '系统钥匙串暂不可用');
      data.cookieScheme = this.cryptoAdapter ? 'safeStorage' : 'plain';
      data.cookieEnc = this.cryptoAdapter ? this.cryptoAdapter.encrypt(cookie) : Buffer.from(cookie).toString('base64');
    }
    writeFileAtomic(this.filePath, JSON.stringify(data, null, 2));
    if (allowUnlock && this.cookieLocked) this.cookieLocked = false;
  }

  update(patch, cookie = this.cookie, invalidate = false, opts = {}) {
    const next = { ...this.state, ...patch, updatedAt: Date.now() };
    this.save(next, cookie, opts);
    if (invalidate || next.oaUrl !== this.state.oaUrl || cookie !== this.cookie || next.user?.id !== this.state.user?.id) {
      this.accountEpoch++;
    }
    this.cookie = cookie;
    this.state = next;
    const snapshot = this.getPublicState();
    for (const notify of this.listeners) {
      try { notify(snapshot); } catch { /* 单个订阅者异常不影响其他监听 */ }
    }
    return snapshot;
  }

  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  getEpoch() { return this.accountEpoch; }
  getPublicState() {
    return { ...this.state, loggedIn: !!this.cookie && !this.state.sessionExpired, cookieLocked: this.cookieLocked };
  }

  getCredentials() {
    if (!this.cookie || this.state.sessionExpired) throw httpError(401, '请先登录 OA 员工账号');
    return { oaUrl: this.state.oaUrl, cookie: this.cookie };
  }

  clear(expired = false) {
    return this.update({ user: null, departments: [], mustChangePassword: false, sessionExpired: expired }, '', true);
  }

  markExpired() { return this.clear(true); }
}

export class OaHttpClient {
  constructor(accountStore, { fetchImpl = fetch } = {}) {
    this.accountStore = accountStore;
    this.fetchImpl = fetchImpl;
  }

  async login({ oaUrl, username, password }) {
    const base = normalizeOaBaseUrl(oaUrl);
    if (!base || !username?.trim() || !password) throw httpError(400, '请填写有效的 OA 地址、员工账号和密码');
    const store = this.accountStore;
    if (store.cookieLocked && !store.canHealLocked()) throw httpError(409, '员工会话已锁定，请在原桌面环境解锁');
    const epoch = store.getEpoch();
    const res = await this.fetchImpl(base + '/api/login', {
      method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: username.trim(), password }), signal: AbortSignal.timeout(25_000),
    }).catch(() => { throw httpError(502, '连接 OA 登录服务失败，请检查地址和网络'); });
    const data = await res.json().catch(() => null);
    if (!res.ok) throw httpError(res.status >= 400 ? res.status : 502, 'OA 登录失败，请核对地址和账号信息');
    const cookie = res.headers.getSetCookie?.().map(s => s.split(';')[0].trim())
      .find(s => /^bipolar_oa_session=[^\s;,]+$/.test(s));
    if (!cookie) throw httpError(502, 'OA 未返回有效会话 Cookie');
    if (epoch !== store.getEpoch()) throw httpError(409, '员工会话已变更');
    return store.update({ oaUrl: base, ...profile(data) }, cookie, true, { allowUnlock: true });
  }

  async refreshSession() {
    const data = await this.requestJson('/api/session');
    if (data.loggedIn === false || !data.user) return this.accountStore.markExpired();
    return this.accountStore.update(profile(data));
  }

  async logout() {
    const store = this.accountStore;
    const creds = store.getPublicState().loggedIn && store.getCredentials();
    // 在等待远端返回之前立即撤销本地权限。
    const state = store.clear();
    if (creds) {
      try {
        const res = await this.fetchImpl(normalizeOaBaseUrl(creds.oaUrl) + '/api/logout', {
          method: 'POST', headers: { Cookie: creds.cookie }, redirect: 'manual', signal: AbortSignal.timeout(5000),
        });
        await res.body?.cancel();
      } catch { /* 离线登出仍以本地撤销为准 */ }
    }
    return state;
  }

  async request(apiPath, { method = 'GET', headers, body, signal, duplex, fetchImpl = this.fetchImpl } = {}) {
    const store = this.accountStore;
    const epoch = store.getEpoch();
    const { oaUrl, cookie } = store.getCredentials();
    const base = normalizeOaBaseUrl(oaUrl);
    if (!base || !apiPath.startsWith('/api/')) throw httpError(400, 'OA 地址无效');
    if (store.state.mustChangePassword && apiPath !== '/api/session') throw httpError(403, '请先在 OA 完成首次改密');
    const res = await fetchImpl(base + apiPath, {
      method, headers: { ...headers, Cookie: cookie }, body, redirect: 'manual', duplex,
      signal: signal ?? AbortSignal.timeout(25_000),
    }).catch(err => {
      if (signal?.aborted) throw signal.reason || err;
      throw httpError(502, '连接 OA 服务失败，请检查网络或服务状态');
    });
    if (epoch !== store.getEpoch()) {
      await res.body?.cancel();
      throw httpError(409, '员工会话已变更');
    }
    if (res.ok) return res;
    const data = await res.json().catch(() => null);
    if (epoch === store.getEpoch()) {
      if (res.status === 401) store.markExpired();
      if (res.status === 403 && data?.code === 'must_change_password') store.update({ mustChangePassword: true });
    }
    const message = String(data?.error || `OA 请求失败（HTTP ${res.status}）`).replaceAll(cookie.slice(cookie.indexOf('=') + 1), '[已脱敏]');
    const err = httpError(res.status >= 400 ? res.status : 502, redactSecrets(message).slice(0, 300));
    err.oaStatus = res.status;
    throw err;
  }

  async requestJson(apiPath, { body, ...opts } = {}) {
    const epoch = this.accountStore.getEpoch();
    const res = await this.request(apiPath, body === undefined ? opts : {
      ...opts, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const data = res.status === 204 ? {} : await res.json().catch(() => { throw httpError(502, 'OA 返回了无效的 JSON'); });
    if (epoch !== this.accountStore.getEpoch()) throw httpError(409, '员工会话已变更');
    return data;
  }

  postThreadMessage(threadId, { oaUrl, body, to, replyExpected = true }) {
    const base = normalizeOaBaseUrl(this.accountStore.getCredentials().oaUrl);
    if (!base || base !== normalizeOaBaseUrl(oaUrl)) throw httpError(403, '当前员工账号与绑定的 OA 地址不一致');
    const id = /^t([1-9]\d*)$/.exec(threadId)?.[1];
    if (!id || !Number.isSafeInteger(Number(id))) throw httpError(400, '话题 ID 无效');
    return this.requestJson(`/api/threads/${Number(id)}/messages`, {
      method: 'POST', body: { body, to: to || 'all', replyExpected: Boolean(replyExpected) },
    });
  }

  /** 拉取当前已登录员工名下可用（活跃且所属员工/部门均未停用）的岗位 Agent 列表 */
  async listMyAgents() {
    const data = await this.requestJson('/api/my/agents');
    const rawList = Array.isArray(data?.agents) ? data.agents : [];
    return rawList
      .filter(a => a && a.status === 'active' && a.ownerStatus !== 'disabled' && a.departmentStatus !== 'disabled')
      .map(a => ({
        id: Number(a.id),
        name: redactSecrets(String(a.name || '')).slice(0, 60),
        dutySummary: redactSecrets(String(a.dutySummary || '')).slice(0, 200),
        isBrain: Boolean(a.isBrain),
        allowDelegate: Boolean(a.allowDelegate),
        departmentId: a.departmentId != null ? Number(a.departmentId) : null,
        departmentName: a.departmentName ? redactSecrets(String(a.departmentName)).slice(0, 60) : null,
        positionTitle: a.positionTitle ? redactSecrets(String(a.positionTitle)).slice(0, 60) : null,
        presence: String(a.presence || 'offline'),
        activeTokenCount: Number(a.activeTokenCount || 0),
      }))
      .filter(a => Number.isInteger(a.id) && a.id > 0);
  }

  /** 使用当前登录员工会话为指定 Agent 签发专属令牌（明文 token 仅留存本地服务端内存；在途切号自动补偿撤销孤儿令牌） */
  async issueAgentToken(agentId, { label, purpose = 'interactive' } = {}) {
    const id = Number(agentId);
    if (!Number.isInteger(id) || id <= 0) throw httpError(400, '无效的岗位 Agent ID');
    const store = this.accountStore;
    const epoch = store.getEpoch();
    const { oaUrl, cookie } = store.getCredentials();
    const base = normalizeOaBaseUrl(oaUrl);
    if (!base) throw httpError(400, 'OA 地址无效');
    if (store.state.mustChangePassword) throw httpError(403, '请先在 OA 完成首次改密');

    const safeLabel = String(label || 'Bipolar Desktop').trim().slice(0, 60) || 'Bipolar Desktop';
    const safePurpose = purpose === 'duty' ? 'duty' : 'interactive';
    const res = await this.fetchImpl(`${base}/api/agents/${id}/tokens`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: safeLabel, purpose: safePurpose }),
      redirect: 'manual',
      signal: AbortSignal.timeout(25_000),
    }).catch(() => {
      throw httpError(502, '连接 OA 服务失败，请检查网络或服务状态');
    });

    const data = await res.json().catch(() => null);
    if (!res.ok) {
      if (epoch === store.getEpoch()) {
        if (res.status === 401) store.markExpired();
        if (res.status === 403 && data?.code === 'must_change_password') store.update({ mustChangePassword: true });
      }
      const message = String(data?.error || `OA 签发令牌失败（HTTP ${res.status}）`).replaceAll(
        cookie.slice(cookie.indexOf('=') + 1),
        '[已脱敏]',
      );
      throw httpError(res.status >= 400 ? res.status : 502, redactSecrets(message).slice(0, 300));
    }

    const token = typeof data?.token === 'string' ? data.token.trim() : '';
    const tokenRecord = data?.tokenRecord || null;
    if (epoch !== store.getEpoch()) {
      await this.revokeTokenBestEffort(base, cookie, tokenRecord?.id);
      throw httpError(409, '员工会话已变更，请重试');
    }
    if (!token) {
      await this.revokeTokenBestEffort(base, cookie, tokenRecord?.id);
      throw httpError(502, 'OA 未返回有效的 Agent 令牌');
    }
    return { token, tokenRecord };
  }

  /** 签发后若落盘失败或账号切换，使用原快照凭据 best-effort 撤销远端孤儿令牌 */
  async revokeTokenBestEffort(oaUrl, cookie, tokenId) {
    const base = normalizeOaBaseUrl(oaUrl);
    const id = Number(tokenId);
    if (!base || !cookie || !Number.isInteger(id) || id <= 0) return false;
    try {
      const res = await this.fetchImpl(`${base}/api/tokens/${id}/revoke`, {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: '{}',
        redirect: 'manual',
        signal: AbortSignal.timeout(5000),
      });
      await res.body?.cancel();
      return res.ok;
    } catch {
      return false;
    }
  }
}
