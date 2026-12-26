/**
 * Bipolar OA ↔ CodeDeck 云端工作台核心治理服务（CodeDeckService）。
 *
 * 职责与安全红线：
 * 1. 双模式接入管理（仅老板）：
 *    - 模式 A（CodeDeck 平台 OAuth + PKCE + 4 位防钓鱼配对码）：换取 `audience='oa'` 长期 Bearer 令牌并 AES-256-GCM 密文落库；
 *    - 模式 B（自建 VPS 直连桥接）：配置实例地址与共享密钥，使用 HMAC-SHA256 + ±60s 时间窗 + 单次 Nonce 防重放签名通信；
 * 2. SSRF 防护：所有外联请求禁用 30x 自动跳转（`redirect: 'error'`）、禁止内嵌 URL 凭据、15s 超时，
 *    生产模式默认拦截所有私有/回环/链路本地/云元数据 IP（含 DNS 解析后全地址复核），仅允许显式白名单放行；
 * 3. 目录冲突与嵌套防线：同一实例上，个人工作区与部门共享目录之间禁止完全重复及父子嵌套，禁止绑定 `/` 或 `workspacesRoot` 自身；
 * 4. 权限边界：
 *    - 平台连接 / 直连桥接 / 沙箱模式：仅老板（boss）；
 *    - 个人工作区分配与回收：老板或系统管理员（sysadmin 不得操作自己、老板、其他管理员或内置 admin）；
 *    - 部门共享目录配置：老板、系统管理员或对应活跃部门的在职负责人（负责人仅可绑定远端已验证目录或在其下安全新建，禁止手输任意原始路径）；
 * 5. 即时回收与离线补偿队列：员工停用、任职结束、部门停用、改密重置、角色变更、撤销工作区或修改/撤销部门共享目录时，
 *    立即调用实例 `/api/workspace-admin/revoke` 断开 WS/PTY/AI 任务；实例离线时入 `codedeck_pending_revocations` 自动指数退避重试；
 * 6. 绝不向审计日志或前端 DTO 泄露明文凭据、bridgeSecret、OAuth verifier、handoff code 或 launchUrl。
 */
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import path from 'node:path';
import type { DB } from '../db.js';
import type { Clock } from '../clock.js';
import type { Config } from '../config.js';
import type { Notifier } from './notifier.js';
import type { AuditService } from './audit.js';
import type { PolicyEngine } from './policy.js';
import type { Actor, UserRow } from './context.js';
import { conflict, forbidden, invalid, notFound, unauthorized } from './errors.js';
import {
  computeOaPairDigest,
  computePkceChallengeS256,
  loadOrCreateSealKey,
  sealSecret,
  sha256Hex,
  unsealSecret,
} from '../crypto.js';
import type {
  CodeDeckConnectionDto,
  CodeDeckConnectionMode,
  CodeDeckConnectionStatus,
  CodeDeckDeptSharedDirDto,
  CodeDeckInstanceDto,
  CodeDeckLaunchResponseDto,
  CodeDeckOAuthStartResponseDto,
  CodeDeckProviderId,
  CodeDeckRemoteDirectoryDto,
  CodeDeckSandboxMode,
  CodeDeckSharedAccessMode,
  CodeDeckUserWorkspaceDto,
  MyCodeDeckWorkspaceDto,
  MyCodeDeckWorkspaceRootDto,
} from '../../shared/codedeck.js';

// P0-4: 仅放行已落实完整 workspaceScope 隔离适配器的供应商（cursor / opencode 暂未支持隔离，禁止分配）
const VALID_PROVIDERS = new Set<CodeDeckProviderId>(['claude', 'codex', 'antigravity']);
const DEFAULT_PROVIDERS: CodeDeckProviderId[] = ['claude', 'codex', 'antigravity'];
const FORBIDDEN_PATH_SEGMENTS = new Set(['node_modules', '__pycache__']);
const CONTAINER_SUBDIRS = new Set(['workspaces', 'shared']);
const VALID_SANDBOX_MODES = new Set<CodeDeckSandboxMode>(['auto', 'strict', 'off']);
const VALID_SHARED_ACCESS_MODES = new Set<CodeDeckSharedAccessMode>(['ro', 'rw']);
const SAFE_ORIGIN_RE = /^https?:\/\/(?:[a-zA-Z0-9.-]+|\[[0-9a-fA-F:]+\])(:\d{1,5})?$/;
const OAUTH_STATE_TTL_MS = 10 * 60_000;
const FETCH_TIMEOUT_MS = 15_000;
const REVOCATION_RETRY_INTERVAL_MS = 60_000;

interface ConnectionRow {
  id: number;
  name: string;
  mode: CodeDeckConnectionMode;
  portal_base_url: string | null;
  direct_instance_url: string | null;
  encrypted_secret: string;
  account_email: string | null;
  status: CodeDeckConnectionStatus;
  last_error: string | null;
  last_synced_at: number | null;
  created_by_user_id: number;
  created_at: number;
  updated_at: number;
}

interface InstanceRow {
  id: number;
  connection_id: number;
  remote_instance_id: string;
  name: string;
  base_url: string;
  online: number;
  version: string | null;
  workspace_scope_supported: number;
  bwrap_available: number;
  bwrap_reason: string | null;
  workspaces_root: string | null;
  sandbox_mode: CodeDeckSandboxMode;
  last_synced_at: number | null;
  created_at: number;
  updated_at: number;
}

interface UserWorkspaceRow {
  id: number;
  user_id: number;
  instance_id: number;
  directory_path: string;
  label: string;
  allowed_providers_json: string;
  allow_terminal: number;
  allow_create_project: number;
  status: 'active' | 'revoked';
  assigned_by_user_id: number;
  created_at: number;
  updated_at: number;
  revoked_at: number | null;
}

interface DeptSharedDirRow {
  id: number;
  department_id: number;
  instance_id: number;
  directory_path: string;
  label: string;
  access_mode: CodeDeckSharedAccessMode;
  status: 'active' | 'revoked';
  assigned_by_user_id: number;
  created_at: number;
  updated_at: number;
  revoked_at: number | null;
}

interface OAuthStateRow {
  state: string;
  user_id: number;
  connection_name: string;
  portal_base_url: string;
  code_verifier: string;
  pair_code: string;
  redirect_uri: string;
  expires_at: number;
  created_at: number;
}

interface PendingRevocationRow {
  id: number;
  instance_id: number;
  member_key: string;
  reason: string;
  attempts: number;
  next_retry_at: number;
  last_error: string | null;
  created_at: number;
}

interface WorkspaceAdminInfoPayload {
  version?: string;
  workspacesRoot?: string;
  capabilities?: { workspaceScopeV1?: boolean };
  bwrapAvailable?: boolean;
  bwrapReason?: string | null;
}

interface RemoteDirectoryItem {
  path: string;
  name: string;
  registered?: boolean;
  projectId?: string | null;
  customName?: string | null;
  sessionCount?: number;
  isArchived?: boolean;
}

export interface CodeDeckServiceOptions {
  fetchImpl?: typeof fetch;
  lookupImpl?: (hostname: string) => Promise<{ address: string; family: number }[]>;
  getBrandName?: () => string;
  disableRetryTimer?: boolean;
}

function userToActor(u: UserRow): Actor {
  return {
    kind: 'user',
    userId: u.id,
    username: u.username,
    displayName: u.display_name,
    role: u.role,
    isBuiltinAdmin: u.is_builtin_admin === 1,
    mustChangePassword: u.must_change_password === 1,
  };
}

/** 校验并规范化外部基址（移除末尾斜杠，拒绝凭据、查询串与锚点） */
function normalizeHttpBaseUrl(raw: string, label: string): URL {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) throw invalid(`${label}不能为空。`);
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw invalid(`${label}格式不正确，请填写完整的 http:// 或 https:// 地址。`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw invalid(`${label}仅支持 http:// 或 https:// 协议。`);
  }
  if (parsed.username || parsed.password) {
    throw invalid(`${label}不允许包含内嵌用户名或密码。`);
  }
  if (parsed.search || parsed.hash) {
    throw invalid(`${label}不允许包含查询参数或锚点。`);
  }
  return parsed;
}

/** 判断 IPv4 地址是否为回环、私有、链路本地、云元数据或保留地址 */
function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split('.');
  if (parts.length !== 4) return true;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = nums;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & AWS/cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a >= 224) return true; // multicast & reserved
  return false;
}

/** 判断 IPv6 地址（含 IPv4-mapped `::ffff:x.x.x.x`）是否为私有/回环/链路本地/保留地址 */
function isPrivateOrReservedIpv6(rawIp: string): boolean {
  const ip = rawIp.toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  if (ip === '::' || ip === '::1' || ip === '0:0:0:0:0:0:0:1' || ip === '0:0:0:0:0:0:0:0') return true;
  // IPv4-mapped IPv6（如 ::ffff:127.0.0.1 或 ::ffff:7f00:1）
  const v4Mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
  if (v4Mapped) return isPrivateOrReservedIpv4(v4Mapped[1]);
  const v4MappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ip);
  if (v4MappedHex) {
    const hi = parseInt(v4MappedHex[1], 16);
    const lo = parseInt(v4MappedHex[2], 16);
    const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    return isPrivateOrReservedIpv4(ipv4);
  }
  // Unique Local (fc00::/7), Link-local (fe80::/10), Multicast (ff00::/8)
  if (/^(fc|fd|fe[89ab]|ff)/i.test(ip)) return true;
  return false;
}

export function isPrivateOrReservedIp(ip: string): boolean {
  const clean = ip.replace(/^\[|\]$/g, '');
  const version = net.isIP(clean);
  if (version === 4) return isPrivateOrReservedIpv4(clean);
  if (version === 6) return isPrivateOrReservedIpv6(clean);
  return true;
}

/** 规范化 VPS 工作区绝对路径（POSIX，防路径穿越与根目录绑定） */
export function normalizeRemoteDirPath(raw: string): string {
  if (typeof raw !== 'string') throw invalid('目录路径必须为字符串。');
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('\0') || trimmed.includes('\\')) {
    throw invalid('目录路径格式无效（仅支持 VPS POSIX 绝对路径，且不允许包含反斜杠或空字节）。');
  }
  if (!trimmed.startsWith('/')) {
    throw invalid('目录路径必须以 / 开头。');
  }
  const unified = trimmed.replace(/\/+/g, '/');
  const segments = unified.split('/').filter(Boolean);
  if (segments.some((s) => s === '.' || s === '..')) {
    throw invalid('目录路径不允许包含 . 或 .. 相对跳转段。');
  }
  // P1-1: 严禁将隐藏点号目录（如 .codedeck/.ssh/.claude/.config）或系统依赖目录绑定为工作区
  if (segments.some((s) => s.startsWith('.') || FORBIDDEN_PATH_SEGMENTS.has(s))) {
    throw forbidden('禁止将隐藏目录（以 . 开头，如 .codedeck / .ssh / .claude）或系统依赖目录分配为工作区。');
  }
  const stripped = unified.replace(/\/+$/, '');
  if (!stripped || stripped === '/') {
    throw invalid('禁止将文件系统根目录 / 分配为工作区或共享目录。');
  }
  if (stripped.length > 512) {
    throw invalid('目录路径长度不能超过 512 个字符。');
  }
  return stripped;
}

/** 判断两个已规范化绝对路径是否存在精确相等或父子嵌套关系 */
export function pathsOverlapOrNest(a: string, b: string): boolean {
  if (a === b) return true;
  return a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function sanitizeOrigin(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!SAFE_ORIGIN_RE.test(trimmed)) return null;
  try {
    const u = new URL(trimmed);
    return u.origin === trimmed ? u.origin : null;
  } catch {
    return null;
  }
}

function parseProviders(raw: unknown): CodeDeckProviderId[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw invalid('至少需要选择一个允许使用的 AI 模型供应商。');
  }
  const out: CodeDeckProviderId[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !VALID_PROVIDERS.has(item as CodeDeckProviderId)) {
      throw invalid(`不支持的模型供应商：${String(item)}`);
    }
    const p = item as CodeDeckProviderId;
    if (!out.includes(p)) out.push(p);
  }
  return out;
}

function parseStoredProviders(json: string): CodeDeckProviderId[] {
  try {
    const arr = JSON.parse(json) as unknown;
    if (Array.isArray(arr)) {
      const valid = arr.filter(
        (x): x is CodeDeckProviderId => typeof x === 'string' && VALID_PROVIDERS.has(x as CodeDeckProviderId),
      );
      if (valid.length > 0) return valid;
    }
  } catch {
    /* fallback */
  }
  return [...DEFAULT_PROVIDERS];
}

function signDirectBridgeRequest(input: {
  secret: string;
  timestampMs: number;
  nonce: string;
  method: string;
  requestPath: string;
  rawBody: string;
}): string {
  const bodyHash = sha256Hex(input.rawBody);
  const message = `${input.timestampMs}.${input.nonce}.${input.method.toUpperCase()}.${input.requestPath}.${bodyHash}`;
  return crypto.createHmac('sha256', input.secret).update(message, 'utf8').digest('hex');
}

export class CodeDeckService {
  private readonly sealKey: Buffer;
  private readonly fetchImpl: typeof fetch;
  private readonly lookupImpl: (hostname: string) => Promise<{ address: string; family: number }[]>;
  private readonly getBrandName: () => string;
  private retryTimer: ReturnType<typeof setInterval> | null = null;
  private flushingRevocations = false;

  constructor(
    private readonly db: DB,
    private readonly clock: Clock,
    private readonly config: Config,
    private readonly notifier: Notifier,
    private readonly audit: AuditService,
    private readonly policy: PolicyEngine,
    opts: CodeDeckServiceOptions = {},
  ) {
    this.sealKey = loadOrCreateSealKey(config.dataDir, config.secretEncryptionKey);
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.lookupImpl = opts.lookupImpl ?? ((hostname) => dns.lookup(hostname, { all: true }));
    this.getBrandName = opts.getBrandName ?? (() => config.brandName || 'Bipolar OA');

    if (!opts.disableRetryTimer) {
      this.retryTimer = setInterval(() => {
        void this.flushPendingRevocations().catch(() => {});
      }, REVOCATION_RETRY_INTERVAL_MS);
      this.retryTimer.unref?.();
    }
  }

  /** 释放后台定时器资源（服务关闭或测试清理时调用） */
  dispose(): void {
    if (this.retryTimer) {
      clearInterval(this.retryTimer);
      this.retryTimer = null;
    }
  }

  /** 生成跨重连稳定的员工唯一作用域键（`bipolar-oa:u<id>`） */
  memberKeyForUser(userId: number): string {
    return `bipolar-oa:u${userId}`;
  }

  memberHashForUser(userId: number): string {
    return sha256Hex(this.memberKeyForUser(userId)).slice(0, 16);
  }

  /** 返回当前允许嵌套进 OA iframe 的 CodeDeck 实例标准 Origin 白名单（用于动态 CSP `frame-src`） */
  listAllowedFrameOrigins(): string[] {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT i.base_url
           FROM codedeck_instances i
           JOIN codedeck_connections c ON c.id = i.connection_id
          WHERE c.status != 'disconnected'`,
      )
      .all() as { base_url: string }[];
    const origins = new Set<string>();
    for (const r of rows) {
      try {
        const origin = sanitizeOrigin(new URL(r.base_url).origin);
        if (origin) origins.add(origin);
      } catch {
        /* ignore malformed */
      }
    }
    return [...origins];
  }

  // ---------------------------------------------------------------------------
  // SSRF 校验与外联请求封装
  // ---------------------------------------------------------------------------

  async assertSafeExternalUrl(rawUrl: string, label = '目标服务地址'): Promise<URL> {
    const parsed = normalizeHttpBaseUrl(rawUrl, label);
    const allowPrivate = this.config.codedeckAllowPrivateHosts ?? !this.config.isProduction;
    const allowedHosts = new Set((this.config.codedeckAllowedHosts ?? []).map((h) => h.toLowerCase()));
    const hostLower = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');

    if (allowPrivate || allowedHosts.has(hostLower)) {
      return parsed;
    }

    // 生产默认严格模式：禁止内网、回环、链路本地、云元数据及本地保留域名
    if (hostLower === 'localhost' || hostLower.endsWith('.localhost') || hostLower.endsWith('.local')) {
      throw forbidden(`生产环境禁止连接本机或局域网地址（${parsed.hostname}），如确需内网部署请配置 CODEDECK_ALLOWED_HOSTS。`);
    }

    if (net.isIP(hostLower)) {
      if (isPrivateOrReservedIp(hostLower)) {
        throw forbidden(`拒绝连接私有/回环/保留 IP 地址（${parsed.hostname}），以防 SSRF 攻击。`);
      }
      return parsed;
    }

    let records: { address: string; family: number }[];
    try {
      records = await this.lookupImpl(hostLower);
    } catch {
      throw invalid(`无法解析主机名「${parsed.hostname}」，请检查地址是否正确。`);
    }
    if (!records || records.length === 0) {
      throw invalid(`主机名「${parsed.hostname}」未返回任何有效 IP 地址。`);
    }
    for (const rec of records) {
      if (isPrivateOrReservedIp(rec.address)) {
        throw forbidden(
          `主机「${parsed.hostname}」解析到受限私有/保留地址，已拦截该外联请求（如需放行内网主机请显式配置 CODEDECK_ALLOWED_HOSTS）。`,
        );
      }
    }
    return parsed;
  }

  private async safeJsonFetch<T = Record<string, unknown>>(
    url: string,
    init: { method?: string; headers?: Record<string, string>; body?: string } = {},
  ): Promise<{ ok: boolean; status: number; data: T | null; errorText: string | null; errorCode: string | null }> {
    await this.assertSafeExternalUrl(url, 'CodeDeck 服务地址');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    timer.unref?.();
    try {
      const res = await this.fetchImpl(url, {
        method: init.method ?? 'GET',
        headers: init.headers,
        body: init.body,
        redirect: 'error',
        signal: controller.signal,
      });
      const text = await res.text();
      let parsed: unknown = null;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        parsed = null;
      }
      if (!res.ok) {
        const errObj = parsed as { error?: { message?: string; code?: string } | string; message?: string } | null;
        const msg =
          (typeof errObj?.error === 'object' ? errObj.error?.message : typeof errObj?.error === 'string' ? errObj.error : null) ??
          errObj?.message ??
          `远端返回 HTTP ${res.status}`;
        const code = typeof errObj?.error === 'object' && typeof errObj.error?.code === 'string' ? errObj.error.code : null;
        return { ok: false, status: res.status, data: parsed as T | null, errorText: msg, errorCode: code };
      }
      return { ok: true, status: res.status, data: parsed as T | null, errorText: null, errorCode: null };
    } catch (e: unknown) {
      const msg = e instanceof Error && e.name === 'AbortError' ? '连接 CodeDeck 服务超时（15 秒）' : '无法连接到 CodeDeck 服务';
      return { ok: false, status: 0, data: null, errorText: msg, errorCode: null };
    } finally {
      clearTimeout(timer);
    }
  }

  // ---------------------------------------------------------------------------
  // 权限辅助
  // ---------------------------------------------------------------------------

  private assertNotSysadminTouchingPrivileged(actor: UserRow, target: UserRow, actionLabel: string): void {
    if (actor.role !== 'sysadmin') return;
    if (target.id === actor.id) {
      throw forbidden(`系统管理员不能对自身账号执行「${actionLabel}」，以防越权自授。`);
    }
    if (target.role === 'boss' || target.role === 'sysadmin' || target.is_builtin_admin === 1) {
      throw forbidden(`系统管理员无权对老板、其他系统管理员或内置账号执行「${actionLabel}」。`);
    }
  }

  private assertCanReadAdminCatalog(actor: UserRow): void {
    if (actor.role === 'boss' || actor.role === 'sysadmin') return;
    if (this.policy.listActiveHeadDepartmentIds(actor.id).length > 0) return;
    throw forbidden('无权访问云端工作区管理目录，需要老板、系统管理员或活跃部门负责人身份。');
  }

  private assertCanManageDeptSharedDir(actor: UserRow, departmentId: number, actionLabel: string): void {
    if (actor.role === 'boss' || actor.role === 'sysadmin') return;
    const headDeptIds = this.policy.listActiveHeadDepartmentIds(actor.id);
    if (headDeptIds.includes(departmentId)) return;
    throw forbidden(`无权为该部门执行「${actionLabel}」，仅老板、系统管理员或该活跃部门的负责人可操作。`);
  }

  // ---------------------------------------------------------------------------
  // 远端实例管理凭证与通信封装
  // ---------------------------------------------------------------------------

  private getConnectionOrThrow(connectionId: number): ConnectionRow {
    const row = this.db.prepare('SELECT * FROM codedeck_connections WHERE id = ?').get(connectionId) as
      | ConnectionRow
      | undefined;
    if (!row) throw notFound('CodeDeck 连接不存在。');
    return row;
  }

  private getInstanceOrThrow(instanceId: number): { instance: InstanceRow; connection: ConnectionRow } {
    const instance = this.db.prepare('SELECT * FROM codedeck_instances WHERE id = ?').get(instanceId) as
      | InstanceRow
      | undefined;
    if (!instance) throw notFound('CodeDeck 实例不存在。');
    const connection = this.getConnectionOrThrow(instance.connection_id);
    return { instance, connection };
  }

  /** 向直连模式实例发送带 HMAC-SHA256 防重放签名的 POST 请求 */
  private async callDirectOaHandoff<T>(
    instanceBaseUrl: string,
    bridgeSecret: string,
    bodyObj: Record<string, unknown>,
  ): Promise<{ ok: boolean; status: number; data: T | null; errorText: string | null; errorCode: string | null }> {
    const requestPath = '/api/instance/oa-handoff';
    const rawBody = JSON.stringify(bodyObj);
    const timestampMs = this.clock.now();
    const nonce = crypto.randomBytes(16).toString('base64url');
    const signature = signDirectBridgeRequest({
      secret: bridgeSecret,
      timestampMs,
      nonce,
      method: 'POST',
      requestPath,
      rawBody,
    });
    return this.safeJsonFetch<T>(`${instanceBaseUrl.replace(/\/+$/, '')}${requestPath}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-OA-Timestamp': String(timestampMs),
        'X-OA-Nonce': nonce,
        'X-OA-Signature': signature,
      },
      body: rawBody,
    });
  }

  /** 为指定实例申请一次性短期 `workspace_admin` JWT（用于调用 `/api/workspace-admin/*`） */
  private async obtainInstanceAdminToken(
    connection: ConnectionRow,
    instance: Pick<InstanceRow, 'remote_instance_id' | 'base_url'>,
  ): Promise<{ token: string; upgradeRequired?: boolean }> {
    const secret = unsealSecret(connection.encrypted_secret, this.sealKey);
    const adminScope = { kind: 'workspace_admin' as const, issuer: 'bipolar-oa' };

    if (connection.mode === 'direct') {
      const res = await this.callDirectOaHandoff<{ success?: boolean; token?: string }>(
        instance.base_url,
        secret,
        { scope: adminScope, mode: 'token' },
      );
      if (!res.ok || !res.data?.token) {
        throw conflict(res.errorText || '直连 CodeDeck 实例鉴权失败。', '请确认实例已配置正确的 CODEDECK_OA_BRIDGE_SECRET 且版本支持工作区隔离。');
      }
      return { token: res.data.token };
    }

    // 平台模式：先向管理端申请 workspace_admin 一次性 handoff code，再向目标实例兑换短期 JWT
    const portalBase = (connection.portal_base_url ?? '').replace(/\/+$/, '');
    const issueRes = await this.safeJsonFetch<{ success?: boolean; code?: string; baseUrl?: string }>(
      `${portalBase}/api/portal/oa/instances/${encodeURIComponent(instance.remote_instance_id)}/handoff`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${secret}`,
        },
        body: JSON.stringify({ scope: adminScope }),
      },
    );
    if (!issueRes.ok || !issueRes.data?.code) {
      const revokedByPlatform =
        issueRes.status === 401 ||
        (issueRes.status === 403 && issueRes.errorCode === 'OA_INTEGRATION_NOT_ENABLED');
      if (revokedByPlatform) {
        this.db
          .prepare("UPDATE codedeck_connections SET status = 'disconnected', last_error = ?, updated_at = ? WHERE id = ?")
          .run((issueRes.errorText || 'CodeDeck 平台企业 OA 集成权限已失效或关闭').slice(0, 300), this.clock.now(), connection.id);
      }
      throw conflict(
        issueRes.errorText || '向 CodeDeck 平台申请实例管理凭证失败。',
        revokedByPlatform
          ? '请确认该 CodeDeck 账号已在平台管理端开启企业 OA 集成权限，并重新完成绑定。'
          : '请检查平台授权状态或稍后重试同步实例。',
      );
    }

    const redeemRes = await this.safeJsonFetch<{
      success?: boolean;
      token?: string;
      error?: { code?: string; message?: string };
    }>(`${instance.base_url.replace(/\/+$/, '')}/api/instance/handoff`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: issueRes.data.code }),
    });
    if (!redeemRes.ok || !redeemRes.data?.token) {
      const upgradeRequired = redeemRes.status === 409 || redeemRes.data?.error?.code === 'INSTANCE_UPGRADE_REQUIRED';
      if (upgradeRequired) {
        return { token: '', upgradeRequired: true };
      }
      throw conflict(
        redeemRes.errorText || '向 CodeDeck 实例兑换管理令牌失败。',
        '请确认目标 VPS 实例在线且已升级至支持工作区隔离的最新版本。',
      );
    }
    return { token: redeemRes.data.token };
  }

  private async probeInstanceInfoWithToken(
    baseUrl: string,
    adminToken: string,
  ): Promise<{
    supported: boolean;
    version: string | null;
    workspacesRoot: string | null;
    bwrapAvailable: boolean;
    bwrapReason: string | null;
  }> {
    const infoRes = await this.safeJsonFetch<{ success?: boolean; data?: WorkspaceAdminInfoPayload }>(
      `${baseUrl.replace(/\/+$/, '')}/api/workspace-admin/info`,
      {
        method: 'GET',
        headers: { Authorization: `Bearer ${adminToken}` },
      },
    );
    if (!infoRes.ok || !infoRes.data?.data) {
      return {
        supported: false,
        version: null,
        workspacesRoot: null,
        bwrapAvailable: false,
        bwrapReason: infoRes.errorText || '实例未提供 /api/workspace-admin/info 接口',
      };
    }
    const payload = infoRes.data.data;
    const supported = payload.capabilities?.workspaceScopeV1 === true;
    return {
      supported,
      version: typeof payload.version === 'string' ? payload.version : null,
      workspacesRoot: typeof payload.workspacesRoot === 'string' ? payload.workspacesRoot : null,
      bwrapAvailable: payload.bwrapAvailable === true,
      bwrapReason: typeof payload.bwrapReason === 'string' ? payload.bwrapReason : null,
    };
  }

  // ---------------------------------------------------------------------------
  // 1. 连接管理与实例同步（老板专属写操作）
  // ---------------------------------------------------------------------------

  listConnections(actor: UserRow): CodeDeckConnectionDto[] {
    this.policy.requireAdminOrBoss(actor, '查看 CodeDeck 连接列表');
    const rows = this.db.prepare('SELECT * FROM codedeck_connections ORDER BY id DESC').all() as ConnectionRow[];
    return rows.map((r) => this.hydrateConnection(r));
  }

  private hydrateConnection(row: ConnectionRow): CodeDeckConnectionDto {
    const countRow = this.db
      .prepare('SELECT COUNT(*) AS c FROM codedeck_instances WHERE connection_id = ?')
      .get(row.id) as { c: number };
    return {
      id: row.id,
      name: row.name,
      mode: row.mode,
      portalBaseUrl: row.portal_base_url,
      directInstanceUrl: row.direct_instance_url,
      accountEmail: row.account_email,
      status: row.status,
      lastError: row.last_error,
      lastSyncedAt: row.last_synced_at,
      instanceCount: countRow.c,
      createdByUserId: row.created_by_user_id,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  listInstances(actor: UserRow): CodeDeckInstanceDto[] {
    this.assertCanReadAdminCatalog(actor);
    const rows = this.db
      .prepare(
        `SELECT i.*, c.name AS connection_name, c.mode AS connection_mode
           FROM codedeck_instances i
           JOIN codedeck_connections c ON c.id = i.connection_id
          ORDER BY i.id ASC`,
      )
      .all() as (InstanceRow & { connection_name: string; connection_mode: CodeDeckConnectionMode })[];
    return rows.map((r) => this.hydrateInstance(r, r.connection_name, r.connection_mode));
  }

  private hydrateInstance(
    row: InstanceRow,
    connectionName: string,
    connectionMode: CodeDeckConnectionMode,
  ): CodeDeckInstanceDto {
    const userCount = (
      this.db
        .prepare("SELECT COUNT(*) AS c FROM codedeck_user_workspaces WHERE instance_id = ? AND status = 'active'")
        .get(row.id) as { c: number }
    ).c;
    const sharedCount = (
      this.db
        .prepare("SELECT COUNT(*) AS c FROM codedeck_dept_shared_dirs WHERE instance_id = ? AND status = 'active'")
        .get(row.id) as { c: number }
    ).c;
    return {
      id: row.id,
      connectionId: row.connection_id,
      connectionName,
      connectionMode,
      remoteInstanceId: row.remote_instance_id,
      name: row.name,
      baseUrl: row.base_url,
      online: row.online === 1,
      version: row.version,
      workspaceScopeSupported: row.workspace_scope_supported === 1,
      bwrapAvailable: row.bwrap_available === 1,
      bwrapReason: row.bwrap_reason,
      workspacesRoot: row.workspaces_root,
      sandboxMode: row.sandbox_mode,
      lastSyncedAt: row.last_synced_at,
      assignedUserCount: userCount,
      sharedDirCount: sharedCount,
    };
  }

  /** 模式 A 第 1 步：发起 CodeDeck 平台 OAuth PKCE 授权，生成 4 位防钓鱼配对码 */
  async startPlatformOAuth(
    actor: UserRow,
    input: { name: string; portalBaseUrl: string; manualMode?: boolean },
    oaBaseUrl: string,
  ): Promise<CodeDeckOAuthStartResponseDto> {
    this.policy.requireBoss(actor, '绑定 CodeDeck 平台账号');
    const name = (input.name ?? '').trim();
    if (!name || name.length > 60) throw invalid('连接名称不能为空且不超过 60 个字符。');

    const rawPortal = (input.portalBaseUrl ?? '').trim().replace(/\/+$/, '').replace(/\/portal$/i, '');
    const parsedPortal = await this.assertSafeExternalUrl(rawPortal, 'CodeDeck 平台地址');
    const portalBaseUrl = `${parsedPortal.origin}${parsedPortal.pathname}`.replace(/\/+$/, '');

    const now = this.clock.now();
    const state = crypto.randomBytes(24).toString('base64url');
    const codeVerifier = crypto.randomBytes(32).toString('base64url');
    const codeChallenge = computePkceChallengeS256(codeVerifier);
    const pairCode = String(crypto.randomInt(0, 10000)).padStart(4, '0');
    const pairDigest = computeOaPairDigest(state, pairCode);
    const expiresAt = now + OAUTH_STATE_TTL_MS;

    let redirectUri = '';
    if (!input.manualMode && oaBaseUrl) {
      try {
        const oaUrl = new URL(oaBaseUrl);
        redirectUri = `${oaUrl.origin}/api/codedeck/oauth/callback`;
      } catch {
        redirectUri = '';
      }
    }

    this.db.transaction(() => {
      this.db.prepare('DELETE FROM codedeck_oauth_states WHERE expires_at <= ?').run(now);
      this.db
        .prepare(
          `INSERT INTO codedeck_oauth_states(
             state, user_id, connection_name, portal_base_url, code_verifier, pair_code, redirect_uri, expires_at, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(state, actor.id, name, portalBaseUrl, codeVerifier, pairCode, redirectUri, expiresAt, now);

      this.audit.record({
        actor: userToActor(actor),
        action: 'codedeck.oauth.start',
        targetType: 'codedeck_connection',
        after: { name, portalBaseUrl, manualMode: !redirectUri },
        detail: `发起 CodeDeck 平台 OAuth 授权绑定「${name}」（${portalBaseUrl}）`,
      });
    })();
    this.audit.emitChanged({ actorUserId: actor.id });

    const params = new URLSearchParams({
      challenge: codeChallenge,
      state,
      oaName: this.getBrandName(),
    });
    if (redirectUri) {
      params.set('redirectUri', redirectUri);
      params.set('pairDigest', pairDigest);
    }

    return {
      authorizeUrl: `${portalBaseUrl}/portal/#/oa-authorize?${params.toString()}`,
      pairCode,
      state,
      expiresAt,
    };
  }

  /** 模式 A 第 2 步：用一次性 OAuth 授权码 + 服务端保存的 PKCE verifier 换取长期 OA 凭证并入库 */
  async completePlatformOAuth(
    actor: UserRow,
    input: { state: string; code: string },
  ): Promise<{ connection: CodeDeckConnectionDto; instances: CodeDeckInstanceDto[] }> {
    this.policy.requireBoss(actor, '完成 CodeDeck 平台授权绑定');
    const state = (input.state ?? '').trim();
    const code = (input.code ?? '').trim();
    if (!state || !code) throw invalid('缺少 OAuth state 或授权码 code。');

    const now = this.clock.now();
    // 原子单次消费 state（防并发重放）
    let oauthRow: OAuthStateRow | undefined;
    this.db.transaction(() => {
      oauthRow = this.db.prepare('SELECT * FROM codedeck_oauth_states WHERE state = ?').get(state) as
        | OAuthStateRow
        | undefined;
      if (oauthRow) {
        this.db.prepare('DELETE FROM codedeck_oauth_states WHERE state = ?').run(state);
      }
    })();

    if (!oauthRow) {
      throw invalid('OAuth 授权状态不存在或已被使用，请回到 OA 后台重新发起绑定。');
    }
    if (oauthRow.user_id !== actor.id) {
      throw forbidden('当前登录账号与发起 OAuth 绑定的老板账号不一致，已拒绝完成绑定。');
    }
    if (oauthRow.expires_at <= now) {
      throw invalid('OAuth 授权流程已超时（超过 10 分钟），请重新发起绑定。');
    }

    const tokenRes = await this.safeJsonFetch<{
      success?: boolean;
      token?: string;
      expiresAt?: string;
      user?: { id?: number; email?: string; username?: string; displayName?: string };
    }>(`${oauthRow.portal_base_url}/api/portal/oa/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code,
        verifier: oauthRow.code_verifier,
        redirectUri: oauthRow.redirect_uri || null,
      }),
    });

    if (!tokenRes.ok || !tokenRes.data?.token) {
      throw conflict(
        tokenRes.errorText || '向 CodeDeck 平台兑换 OA 凭证失败。',
        '请重新在 OA 后台发起平台账号绑定。',
      );
    }

    const sealed = sealSecret(tokenRes.data.token, this.sealKey);
    const accountEmail = tokenRes.data.user?.email ?? tokenRes.data.user?.username ?? null;
    const savedAt = this.clock.now();

    let connectionId = 0;
    this.db.transaction(() => {
      const res = this.db
        .prepare(
          `INSERT INTO codedeck_connections(
             name, mode, portal_base_url, direct_instance_url, encrypted_secret, account_email,
             status, last_error, last_synced_at, created_by_user_id, created_at, updated_at
           ) VALUES (?, 'platform', ?, NULL, ?, ?, 'active', NULL, NULL, ?, ?, ?)`,
        )
        .run(oauthRow!.connection_name, oauthRow!.portal_base_url, sealed, accountEmail, actor.id, savedAt, savedAt);
      connectionId = Number(res.lastInsertRowid);

      this.audit.record({
        actor: userToActor(actor),
        action: 'codedeck.connection.create',
        targetType: 'codedeck_connection',
        targetId: connectionId,
        after: { id: connectionId, name: oauthRow!.connection_name, mode: 'platform', portalBaseUrl: oauthRow!.portal_base_url, accountEmail },
        detail: `完成 CodeDeck 平台账号绑定「${oauthRow!.connection_name}」（${accountEmail ?? '未知账号'}）`,
      });
    })();

    this.audit.emitChanged({ actorUserId: actor.id });
    this.notifier.emit({ type: 'org' });

    // 绑定成功后立刻同步一次实例与能力位
    try {
      return await this.syncConnectionInstances(actor, connectionId);
    } catch {
      const conn = this.getConnectionOrThrow(connectionId);
      return { connection: this.hydrateConnection(conn), instances: [] };
    }
  }

  /** 模式 B：创建自建 VPS 直连桥接连接并立即校验 HMAC 签名与实例隔离能力 */
  async createDirectConnection(
    actor: UserRow,
    input: { name: string; instanceUrl: string; bridgeSecret: string; sandboxMode?: CodeDeckSandboxMode },
  ): Promise<{ connection: CodeDeckConnectionDto; instance: CodeDeckInstanceDto }> {
    this.policy.requireBoss(actor, '添加直连 CodeDeck VPS 实例');
    const name = (input.name ?? '').trim();
    if (!name || name.length > 60) throw invalid('连接名称不能为空且不超过 60 个字符。');
    const bridgeSecret = (input.bridgeSecret ?? '').trim();
    if (bridgeSecret.length < 16 || bridgeSecret.length > 256) {
      throw invalid('直连桥接密钥长度须在 16–256 个字符之间，且需与 VPS 侧 CODEDECK_OA_BRIDGE_SECRET 一致。');
    }
    const sandboxMode: CodeDeckSandboxMode = input.sandboxMode ?? 'auto';
    if (!VALID_SANDBOX_MODES.has(sandboxMode)) {
      throw invalid(`无效的沙箱策略：${String(sandboxMode)}`);
    }

    const parsedUrl = await this.assertSafeExternalUrl(input.instanceUrl, 'VPS 实例地址');
    const instanceBaseUrl = `${parsedUrl.origin}${parsedUrl.pathname}`.replace(/\/+$/, '');

    // 先实时探测 HMAC 桥接与 workspaceScopeV1 能力位，不通过则拒绝落库
    const adminRes = await this.callDirectOaHandoff<{ success?: boolean; token?: string }>(
      instanceBaseUrl,
      bridgeSecret,
      { scope: { kind: 'workspace_admin', issuer: 'bipolar-oa' }, mode: 'token' },
    );
    if (!adminRes.ok || !adminRes.data?.token) {
      throw conflict(
        adminRes.errorText || '直连 CodeDeck VPS 鉴权失败，请检查地址与 CODEDECK_OA_BRIDGE_SECRET 是否一致。',
        '确认目标 VPS 已启动并正确配置 CODEDECK_OA_BRIDGE_SECRET 后重试。',
      );
    }

    const info = await this.probeInstanceInfoWithToken(instanceBaseUrl, adminRes.data.token);
    if (!info.supported) {
      throw conflict(
        '目标 CodeDeck 实例未声明支持 workspaceScopeV1 隔离协议，已拒绝接入。',
        '请先将 VPS 上的 CodeDeck 升级到支持多员工目录隔离的最新版本。',
      );
    }

    const sealed = sealSecret(bridgeSecret, this.sealKey);
    const now = this.clock.now();
    let connectionId = 0;
    let instanceId = 0;

    this.db.transaction(() => {
      const cRes = this.db
        .prepare(
          `INSERT INTO codedeck_connections(
             name, mode, portal_base_url, direct_instance_url, encrypted_secret, account_email,
             status, last_error, last_synced_at, created_by_user_id, created_at, updated_at
           ) VALUES (?, 'direct', NULL, ?, ?, NULL, 'active', NULL, ?, ?, ?, ?)`,
        )
        .run(name, instanceBaseUrl, sealed, now, actor.id, now, now);
      connectionId = Number(cRes.lastInsertRowid);

      const iRes = this.db
        .prepare(
          `INSERT INTO codedeck_instances(
             connection_id, remote_instance_id, name, base_url, online, version,
             workspace_scope_supported, bwrap_available, bwrap_reason, workspaces_root,
             sandbox_mode, last_synced_at, created_at, updated_at
           ) VALUES (?, 'direct', ?, ?, 1, ?, 1, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          connectionId,
          name,
          instanceBaseUrl,
          info.version,
          info.bwrapAvailable ? 1 : 0,
          info.bwrapReason,
          info.workspacesRoot,
          sandboxMode,
          now,
          now,
          now,
        );
      instanceId = Number(iRes.lastInsertRowid);

      this.audit.record({
        actor: userToActor(actor),
        action: 'codedeck.connection.create',
        targetType: 'codedeck_connection',
        targetId: connectionId,
        after: {
          id: connectionId,
          name,
          mode: 'direct',
          directInstanceUrl: instanceBaseUrl,
          version: info.version,
          bwrapAvailable: info.bwrapAvailable,
          sandboxMode,
        },
        detail: `新增直连 CodeDeck VPS「${name}」（${instanceBaseUrl}）`,
      });
    })();

    this.audit.emitChanged({ actorUserId: actor.id });
    this.notifier.emit({ type: 'org' });

    const conn = this.getConnectionOrThrow(connectionId);
    const inst = this.db.prepare('SELECT * FROM codedeck_instances WHERE id = ?').get(instanceId) as InstanceRow;
    return {
      connection: this.hydrateConnection(conn),
      instance: this.hydrateInstance(inst, conn.name, conn.mode),
    };
  }

  /** 同步连接下的所有实例在线态、隔离能力位（workspaceScopeV1）与 bwrap 沙箱可用性 */
  async syncConnectionInstances(
    actor: UserRow,
    connectionId: number,
  ): Promise<{ connection: CodeDeckConnectionDto; instances: CodeDeckInstanceDto[] }> {
    this.policy.requireBoss(actor, '同步 CodeDeck 实例列表');
    const conn = this.getConnectionOrThrow(connectionId);
    const now = this.clock.now();

    if (conn.mode === 'direct') {
      const inst = this.db
        .prepare('SELECT * FROM codedeck_instances WHERE connection_id = ? LIMIT 1')
        .get(conn.id) as InstanceRow | undefined;
      if (!inst) {
        throw notFound('直连记录缺少对应的实例条目。');
      }
      try {
        const { token, upgradeRequired } = await this.obtainInstanceAdminToken(conn, inst);
        const info = upgradeRequired || !token
          ? { supported: false, version: inst.version, workspacesRoot: inst.workspaces_root, bwrapAvailable: false, bwrapReason: '实例版本过旧，需升级' }
          : await this.probeInstanceInfoWithToken(inst.base_url, token);
        this.db.transaction(() => {
          this.db
            .prepare(
              `UPDATE codedeck_instances
                  SET online = 1, version = COALESCE(?, version),
                      workspace_scope_supported = ?, bwrap_available = ?, bwrap_reason = ?,
                      workspaces_root = COALESCE(?, workspaces_root),
                      last_synced_at = ?, updated_at = ?
                WHERE id = ?`,
            )
            .run(
              info.version,
              info.supported ? 1 : 0,
              info.bwrapAvailable ? 1 : 0,
              info.bwrapReason,
              info.workspacesRoot,
              now,
              now,
              inst.id,
            );
          this.db
            .prepare("UPDATE codedeck_connections SET status = 'active', last_error = NULL, last_synced_at = ?, updated_at = ? WHERE id = ?")
            .run(now, now, conn.id);
        })();
      } catch (e: unknown) {
        const errMsg = e instanceof Error ? e.message : '同步失败';
        this.db.transaction(() => {
          this.db.prepare('UPDATE codedeck_instances SET online = 0, updated_at = ? WHERE id = ?').run(now, inst.id);
          this.db
            .prepare("UPDATE codedeck_connections SET status = 'error', last_error = ?, updated_at = ? WHERE id = ?")
            .run(errMsg.slice(0, 300), now, conn.id);
        })();
      }
    } else {
      const secret = unsealSecret(conn.encrypted_secret, this.sealKey);
      const portalBase = (conn.portal_base_url ?? '').replace(/\/+$/, '');
      const listRes = await this.safeJsonFetch<{
        success?: boolean;
        instances?: {
          id: string;
          name: string;
          url: string;
          online?: boolean;
          version?: string | null;
          status?: string;
        }[];
      }>(`${portalBase}/api/portal/oa/instances`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${secret}` },
      });

      if (!listRes.ok || !Array.isArray(listRes.data?.instances)) {
        const revokedByPlatform =
          listRes.status === 401 ||
          (listRes.status === 403 && listRes.errorCode === 'OA_INTEGRATION_NOT_ENABLED');
        const status: CodeDeckConnectionStatus = revokedByPlatform ? 'disconnected' : 'error';
        const errMsg = listRes.errorText || '获取 CodeDeck 平台实例列表失败';
        this.db
          .prepare('UPDATE codedeck_connections SET status = ?, last_error = ?, updated_at = ? WHERE id = ?')
          .run(status, errMsg.slice(0, 300), now, conn.id);
        throw conflict(
          errMsg,
          status === 'disconnected'
            ? 'CodeDeck 平台授权已失效或企业 OA 集成权限已关闭，请联系 CodeDeck 平台管理员确认后重新绑定。'
            : '请稍后重试同步。',
        );
      }

      const remoteIdsSeen = new Set<string>();
      for (const item of listRes.data.instances) {
        if (!item?.id || !item?.url) continue;
        let cleanBaseUrl: string;
        try {
          const u = await this.assertSafeExternalUrl(item.url, `实例「${item.name ?? item.id}」地址`);
          cleanBaseUrl = `${u.origin}${u.pathname}`.replace(/\/+$/, '');
        } catch {
          continue;
        }
        remoteIdsSeen.add(item.id);
        const isOnline = item.online === true && item.status === 'active';
        let scopeSupported = 0;
        let bwrapAvailable = 0;
        let bwrapReason: string | null = null;
        let workspacesRoot: string | null = null;
        let detectedVersion: string | null = item.version ?? null;

        if (isOnline) {
          try {
            const adminTokenRes = await this.obtainInstanceAdminToken(conn, {
              remote_instance_id: item.id,
              base_url: cleanBaseUrl,
            });
            if (!adminTokenRes.upgradeRequired && adminTokenRes.token) {
              const info = await this.probeInstanceInfoWithToken(cleanBaseUrl, adminTokenRes.token);
              scopeSupported = info.supported ? 1 : 0;
              bwrapAvailable = info.bwrapAvailable ? 1 : 0;
              bwrapReason = info.bwrapReason;
              workspacesRoot = info.workspacesRoot;
              if (info.version) detectedVersion = info.version;
            }
          } catch {
            // 探测失败时保持 scopeSupported = 0（Fail-Closed，绝不误放行旧实例）
            scopeSupported = 0;
          }
        }

        const existing = this.db
          .prepare('SELECT id FROM codedeck_instances WHERE connection_id = ? AND remote_instance_id = ?')
          .get(conn.id, item.id) as { id: number } | undefined;
        if (existing) {
          this.db
            .prepare(
              `UPDATE codedeck_instances
                  SET name = ?, base_url = ?, online = ?, version = COALESCE(?, version),
                      workspace_scope_supported = CASE WHEN ? = 1 THEN ? ELSE workspace_scope_supported END,
                      bwrap_available = CASE WHEN ? = 1 THEN ? ELSE bwrap_available END,
                      bwrap_reason = CASE WHEN ? = 1 THEN ? ELSE bwrap_reason END,
                      workspaces_root = COALESCE(?, workspaces_root),
                      last_synced_at = ?, updated_at = ?
                WHERE id = ?`,
            )
            .run(
              item.name || item.id,
              cleanBaseUrl,
              isOnline ? 1 : 0,
              detectedVersion,
              isOnline ? 1 : 0,
              scopeSupported,
              isOnline ? 1 : 0,
              bwrapAvailable,
              isOnline ? 1 : 0,
              bwrapReason,
              workspacesRoot,
              now,
              now,
              existing.id,
            );
        } else {
          this.db
            .prepare(
              `INSERT INTO codedeck_instances(
                 connection_id, remote_instance_id, name, base_url, online, version,
                 workspace_scope_supported, bwrap_available, bwrap_reason, workspaces_root,
                 sandbox_mode, last_synced_at, created_at, updated_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'auto', ?, ?, ?)`,
            )
            .run(
              conn.id,
              item.id,
              item.name || item.id,
              cleanBaseUrl,
              isOnline ? 1 : 0,
              detectedVersion,
              scopeSupported,
              bwrapAvailable,
              bwrapReason,
              workspacesRoot,
              now,
              now,
              now,
            );
        }
      }

      // 将平台已不再返回的实例标记离线（不静默销毁员工配置）
      const allLocal = this.db
        .prepare('SELECT id, remote_instance_id FROM codedeck_instances WHERE connection_id = ?')
        .all(conn.id) as { id: number; remote_instance_id: string }[];
      for (const local of allLocal) {
        if (!remoteIdsSeen.has(local.remote_instance_id)) {
          this.db.prepare('UPDATE codedeck_instances SET online = 0, updated_at = ? WHERE id = ?').run(now, local.id);
        }
      }

      this.db
        .prepare("UPDATE codedeck_connections SET status = 'active', last_error = NULL, last_synced_at = ?, updated_at = ? WHERE id = ?")
        .run(now, now, conn.id);
    }

    // 同步后立即触发一次离线撤销补偿队列
    void this.flushPendingRevocations().catch(() => {});

    this.audit.record({
      actor: userToActor(actor),
      action: 'codedeck.connection.sync',
      targetType: 'codedeck_connection',
      targetId: conn.id,
      detail: `同步 CodeDeck 连接「${conn.name}」下的 VPS 实例状态与能力位`,
    });
    this.audit.emitChanged({ actorUserId: actor.id });

    const freshConn = this.getConnectionOrThrow(conn.id);
    const instances = (
      this.db.prepare('SELECT * FROM codedeck_instances WHERE connection_id = ? ORDER BY id ASC').all(conn.id) as InstanceRow[]
    ).map((r) => this.hydrateInstance(r, freshConn.name, freshConn.mode));
    return { connection: this.hydrateConnection(freshConn), instances };
  }

  /** 删除连接：先尽力撤销所有活跃员工会话并通知平台注销 OA 凭证，再级联清理 */
  async deleteConnection(actor: UserRow, connectionId: number): Promise<void> {
    this.policy.requireBoss(actor, '解绑 CodeDeck 连接');
    const conn = this.getConnectionOrThrow(connectionId);

    // 1. 尽力通知该连接下所有实例立即撤销活跃员工令牌（含历史待补偿队列中的 member_key，P2-3）
    const instances = this.db
      .prepare('SELECT id FROM codedeck_instances WHERE connection_id = ?')
      .all(conn.id) as { id: number }[];
    const affectedUserIds = new Set<number>();
    for (const inst of instances) {
      const wsUsers = this.db
        .prepare("SELECT DISTINCT user_id FROM codedeck_user_workspaces WHERE instance_id = ? AND status = 'active'")
        .all(inst.id) as { user_id: number }[];
      const pendingKeys = (
        this.db
          .prepare('SELECT DISTINCT member_key FROM codedeck_pending_revocations WHERE instance_id = ?')
          .all(inst.id) as { member_key: string }[]
      ).map((r) => r.member_key);
      const ids = wsUsers.map((r) => r.user_id);
      for (const uid of ids) affectedUserIds.add(uid);
      const allMemberKeys = [...new Set([...ids.map((uid) => this.memberKeyForUser(uid)), ...pendingKeys])];
      if (allMemberKeys.length > 0) {
        await this.revokeMemberKeysOnInstance(inst.id, allMemberKeys, 'connection_deleted').catch(() => {});
      }
    }

    // 2. 平台模式尽力注销远端 OA Bearer 令牌
    if (conn.mode === 'platform' && conn.portal_base_url) {
      try {
        const secret = unsealSecret(conn.encrypted_secret, this.sealKey);
        await this.safeJsonFetch(`${conn.portal_base_url.replace(/\/+$/, '')}/api/portal/oa/logout`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${secret}` },
        });
      } catch {
        /* best effort */
      }
    }

    this.db.transaction(() => {
      this.db.prepare('DELETE FROM codedeck_connections WHERE id = ?').run(conn.id);
      this.audit.record({
        actor: userToActor(actor),
        action: 'codedeck.connection.delete',
        targetType: 'codedeck_connection',
        targetId: conn.id,
        before: { name: conn.name, mode: conn.mode, accountEmail: conn.account_email },
        detail: `解绑并删除 CodeDeck 连接「${conn.name}」`,
      });
    })();

    this.audit.emitChanged({ actorUserId: actor.id });
    if (affectedUserIds.size > 0) {
      this.notifier.emit({ type: 'authz_changed', userIds: [...affectedUserIds] });
    }
    this.notifier.emit({ type: 'org' });
  }

  /** 修改实例沙箱策略（auto / strict / off，仅老板）并立即回收该实例上已有会话 */
  async updateInstanceSandboxMode(
    actor: UserRow,
    instanceId: number,
    sandboxMode: CodeDeckSandboxMode,
  ): Promise<CodeDeckInstanceDto> {
    this.policy.requireBoss(actor, '调整实例沙箱策略');
    if (!VALID_SANDBOX_MODES.has(sandboxMode)) {
      throw invalid(`无效的沙箱策略：${String(sandboxMode)}（仅支持 auto / strict / off）`);
    }
    const { instance, connection } = this.getInstanceOrThrow(instanceId);
    const now = this.clock.now();

    this.db.transaction(() => {
      this.db
        .prepare('UPDATE codedeck_instances SET sandbox_mode = ?, updated_at = ? WHERE id = ?')
        .run(sandboxMode, now, instance.id);
      this.audit.record({
        actor: userToActor(actor),
        action: 'codedeck.instance.update_sandbox',
        targetType: 'codedeck_instance',
        targetId: instance.id,
        before: { sandboxMode: instance.sandbox_mode },
        after: { sandboxMode },
        detail: `将 CodeDeck 实例「${instance.name}」的沙箱策略从 ${instance.sandbox_mode} 调整为 ${sandboxMode}`,
      });
    })();

    // 策略变更后强制回收当前实例上的活跃员工会话，迫使下次以新沙箱策略重登
    const activeUsers = (
      this.db
        .prepare("SELECT DISTINCT user_id FROM codedeck_user_workspaces WHERE instance_id = ? AND status = 'active'")
        .all(instance.id) as { user_id: number }[]
    ).map((r) => r.user_id);
    if (activeUsers.length > 0) {
      await this.revokeUsersOnInstance(instance.id, activeUsers, 'sandbox_mode_changed').catch(() => {});
      this.notifier.emit({ type: 'authz_changed', userIds: activeUsers });
    }
    this.audit.emitChanged({ actorUserId: actor.id });

    const fresh = this.db.prepare('SELECT * FROM codedeck_instances WHERE id = ?').get(instance.id) as InstanceRow;
    return this.hydrateInstance(fresh, connection.name, connection.mode);
  }

  // ---------------------------------------------------------------------------
  // 2. 远端目录发现与安全新建
  // ---------------------------------------------------------------------------

  async listRemoteDirectories(
    actor: UserRow,
    instanceId: number,
  ): Promise<{ workspacesRoot: string | null; directories: CodeDeckRemoteDirectoryDto[] }> {
    this.assertCanReadAdminCatalog(actor);
    const { instance, connection } = this.getInstanceOrThrow(instanceId);
    const { token, upgradeRequired } = await this.obtainInstanceAdminToken(connection, instance);
    if (upgradeRequired || !token) {
      throw conflict('目标 CodeDeck 实例版本过旧，不支持工作区隔离协议。', '请先升级 VPS 上的 CodeDeck 实例。');
    }

    const res = await this.safeJsonFetch<{
      success?: boolean;
      data?: { workspacesRoot?: string; directories?: RemoteDirectoryItem[] };
    }>(`${instance.base_url.replace(/\/+$/, '')}/api/workspace-admin/directories`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok || !res.data?.data) {
      throw conflict(res.errorText || '读取远端 VPS 目录列表失败。', '请确认 VPS 实例在线后重试。');
    }

    const workspacesRoot = res.data.data.workspacesRoot ?? instance.workspaces_root ?? null;
    if (workspacesRoot && workspacesRoot !== instance.workspaces_root) {
      this.db
        .prepare('UPDATE codedeck_instances SET workspaces_root = ?, updated_at = ? WHERE id = ?')
        .run(workspacesRoot, this.clock.now(), instance.id);
    }

    // 标注已被本 OA 活跃绑定的目录，防止误重分配；部门负责人视图对非本部门占用做脱敏（P2-1）
    const isAdminOrBoss = actor.role === 'boss' || actor.role === 'sysadmin';
    const headDeptSet = isAdminOrBoss ? null : new Set(this.policy.listActiveHeadDepartmentIds(actor.id));
    const userAssignments = this.db
      .prepare(
        `SELECT w.directory_path, u.display_name, u.username
           FROM codedeck_user_workspaces w
           JOIN users u ON u.id = w.user_id
          WHERE w.instance_id = ? AND w.status = 'active'`,
      )
      .all(instance.id) as { directory_path: string; display_name: string; username: string }[];
    const deptAssignments = this.db
      .prepare(
        `SELECT s.department_id, s.directory_path, d.name AS department_name
           FROM codedeck_dept_shared_dirs s
           JOIN departments d ON d.id = s.department_id
          WHERE s.instance_id = ? AND s.status = 'active'`,
      )
      .all(instance.id) as { department_id: number; directory_path: string; department_name: string }[];

    const assignedMap = new Map<string, { kind: 'user' | 'department'; label: string }>();
    for (const u of userAssignments) {
      assignedMap.set(u.directory_path, {
        kind: 'user',
        label: isAdminOrBoss ? `${u.display_name}（${u.username}）` : '已被其他工作区占用',
      });
    }
    for (const d of deptAssignments) {
      const canSeeLabel = isAdminOrBoss || Boolean(headDeptSet?.has(d.department_id));
      assignedMap.set(d.directory_path, {
        kind: 'department',
        label: canSeeLabel ? `${d.department_name}共享目录` : '已被其他工作区占用',
      });
    }

    const directories: CodeDeckRemoteDirectoryDto[] = (res.data.data.directories ?? []).map((item) => ({
      path: item.path,
      name: item.name,
      projectId: item.projectId ?? null,
      customName: item.customName ?? null,
      isArchived: item.isArchived === true,
      sessionCount: typeof item.sessionCount === 'number' ? item.sessionCount : 0,
      assignedTo: assignedMap.get(item.path) ?? null,
    }));

    return { workspacesRoot, directories };
  }

  async createRemoteDirectory(
    actor: UserRow,
    instanceId: number,
    input: { folderName: string; parentSubdir?: '' | 'workspaces' | 'shared'; label?: string },
  ): Promise<CodeDeckRemoteDirectoryDto> {
    this.assertCanReadAdminCatalog(actor);
    const { instance, connection } = this.getInstanceOrThrow(instanceId);

    const folderName = (input.folderName ?? '').trim();
    if (!folderName || folderName.length > 80) {
      throw invalid('目录名称不能为空且不超过 80 个字符。');
    }
    if (
      folderName.startsWith('.') ||
      folderName.includes('/') ||
      folderName.includes('\\') ||
      folderName.includes('..') ||
      /[\x00-\x1f\x7f]/.test(folderName)
    ) {
      throw invalid('目录名称不能包含斜杠、相对路径段、控制字符或以点号开头。');
    }

    const isAdminOrBoss = actor.role === 'boss' || actor.role === 'sysadmin';
    const parentSubdir = isAdminOrBoss ? (input.parentSubdir ?? '') : 'shared';
    if (parentSubdir !== '' && parentSubdir !== 'workspaces' && parentSubdir !== 'shared') {
      throw invalid('仅允许在根目录、workspaces/ 或 shared/ 下创建新目录。');
    }

    const { token, upgradeRequired } = await this.obtainInstanceAdminToken(connection, instance);
    if (upgradeRequired || !token) {
      throw conflict('目标 CodeDeck 实例版本过旧，不支持工作区隔离协议。', '请先升级 VPS 上的 CodeDeck 实例。');
    }

    let workspacesRoot = instance.workspaces_root;
    if (!workspacesRoot) {
      const info = await this.probeInstanceInfoWithToken(instance.base_url, token);
      workspacesRoot = info.workspacesRoot;
      if (workspacesRoot) {
        this.db
          .prepare('UPDATE codedeck_instances SET workspaces_root = ?, updated_at = ? WHERE id = ?')
          .run(workspacesRoot, this.clock.now(), instance.id);
      }
    }
    if (!workspacesRoot) {
      throw conflict('无法确定 VPS 的工作区根目录（workspacesRoot），请先同步实例。', '请在连接管理中点击「同步实例」后重试。');
    }

    const targetPath = normalizeRemoteDirPath(
      parentSubdir ? path.posix.join(workspacesRoot, parentSubdir, folderName) : path.posix.join(workspacesRoot, folderName),
    );
    const label = (input.label ?? folderName).trim().slice(0, 80) || folderName;

    const res = await this.safeJsonFetch<{
      success?: boolean;
      data?: { directory?: RemoteDirectoryItem };
    }>(`${instance.base_url.replace(/\/+$/, '')}/api/workspace-admin/directories`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ path: targetPath, label }),
    });

    if (!res.ok || !res.data?.data?.directory) {
      throw conflict(res.errorText || '在 VPS 上创建工作目录失败。', '请检查目录名称是否合规及实例权限。');
    }

    const dir = res.data.data.directory;
    this.audit.record({
      actor: userToActor(actor),
      action: 'codedeck.directory.create',
      targetType: 'codedeck_instance',
      targetId: instance.id,
      after: { instanceId: instance.id, path: dir.path, label },
      detail: `在实例「${instance.name}」上新建远端工作目录「${dir.path}」`,
    });
    this.audit.emitChanged({ actorUserId: actor.id });

    return {
      path: dir.path,
      name: dir.name,
      projectId: dir.projectId ?? null,
      customName: dir.customName ?? null,
      isArchived: dir.isArchived === true,
      sessionCount: typeof dir.sessionCount === 'number' ? dir.sessionCount : 0,
      assignedTo: null,
    };
  }

  // ---------------------------------------------------------------------------
  // 目录独占与防父子嵌套校验（P1-4）
  // ---------------------------------------------------------------------------

  private assertDirectoryWithinRootAndNoConflict(
    instance: InstanceRow,
    directoryPath: string,
    exclude?: { userWorkspaceId?: number; deptSharedDirId?: number },
  ): void {
    const normalized = normalizeRemoteDirPath(directoryPath);

    if (instance.workspaces_root) {
      const rootNorm = instance.workspaces_root.replace(/\/+$/, '') || '/';
      if (normalized === rootNorm) {
        throw conflict(
          `禁止直接分配 VPS 工作区总根目录（${rootNorm}），否则会暴露其下所有员工与部门目录。`,
          '请为该员工或部门选择或新建一个独立子目录。',
        );
      }
      if (rootNorm !== '/' && !normalized.startsWith(`${rootNorm}/`)) {
        throw forbidden(`目录路径必须位于实例允许的工作区根目录（${rootNorm}）之内。`);
      }
      // P1-1: 禁止直接分配容器父目录 <workspacesRoot>/workspaces 或 <workspacesRoot>/shared 自身
      const rel = rootNorm === '/' ? normalized.slice(1) : normalized.slice(rootNorm.length + 1);
      if (CONTAINER_SUBDIRS.has(rel)) {
        throw conflict(
          `禁止直接分配容器父目录（${normalized}），否则会囊括其下多个员工或部门的子目录。`,
          '请在该容器目录下选择或新建具体子目录。',
        );
      }
    }

    // 校验所有活跃的员工个人工作区
    const userDirs = this.db
      .prepare(
        `SELECT w.id, w.directory_path, u.display_name
           FROM codedeck_user_workspaces w
           JOIN users u ON u.id = w.user_id
          WHERE w.instance_id = ? AND w.status = 'active'`,
      )
      .all(instance.id) as { id: number; directory_path: string; display_name: string }[];
    for (const row of userDirs) {
      if (exclude?.userWorkspaceId && row.id === exclude.userWorkspaceId) continue;
      if (pathsOverlapOrNest(normalized, row.directory_path)) {
        throw conflict(
          `目录「${normalized}」与员工「${row.display_name}」的个人工作区「${row.directory_path}」存在重复或父子嵌套冲突。`,
          '个人目录与共享目录必须互不包含，请更换为独立目录。',
        );
      }
    }

    // 校验所有活跃的部门共享目录
    const deptDirs = this.db
      .prepare(
        `SELECT s.id, s.directory_path, d.name AS department_name
           FROM codedeck_dept_shared_dirs s
           JOIN departments d ON d.id = s.department_id
          WHERE s.instance_id = ? AND s.status = 'active'`,
      )
      .all(instance.id) as { id: number; directory_path: string; department_name: string }[];
    for (const row of deptDirs) {
      if (exclude?.deptSharedDirId && row.id === exclude.deptSharedDirId) continue;
      if (pathsOverlapOrNest(normalized, row.directory_path)) {
        throw conflict(
          `目录「${normalized}」与部门「${row.department_name}」的共享目录「${row.directory_path}」存在重复或父子嵌套冲突。`,
          '个人目录与共享目录必须互不包含，请更换为独立目录。',
        );
      }
    }
  }

  // ---------------------------------------------------------------------------
  // 3. 员工个人工作区管理（boss / sysadmin，含防自提权）
  // ---------------------------------------------------------------------------

  private hydrateUserWorkspaceRow(
    row: UserWorkspaceRow & {
      username: string;
      user_display_name: string;
      user_status: 'active' | 'disabled';
      instance_name: string;
      instance_base_url: string;
      instance_online: number;
      workspace_scope_supported: number;
      bwrap_available: number;
    },
  ): CodeDeckUserWorkspaceDto {
    return {
      id: row.id,
      userId: row.user_id,
      username: row.username,
      userDisplayName: row.user_display_name,
      userStatus: row.user_status,
      instanceId: row.instance_id,
      instanceName: row.instance_name,
      instanceBaseUrl: row.instance_base_url,
      instanceOnline: row.instance_online === 1,
      workspaceScopeSupported: row.workspace_scope_supported === 1,
      bwrapAvailable: row.bwrap_available === 1,
      directoryPath: row.directory_path,
      label: row.label,
      allowedProviders: parseStoredProviders(row.allowed_providers_json),
      allowTerminal: row.allow_terminal === 1,
      allowCreateProject: row.allow_create_project === 1,
      status: row.status,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      revokedAt: row.revoked_at,
    };
  }

  listUserWorkspaces(actor: UserRow, filters?: { instanceId?: number; includeRevoked?: boolean }): CodeDeckUserWorkspaceDto[] {
    this.assertCanReadAdminCatalog(actor);
    const where: string[] = [];
    const params: unknown[] = [];

    if (!filters?.includeRevoked) {
      where.push("w.status = 'active'");
    }
    if (filters?.instanceId) {
      where.push('w.instance_id = ?');
      params.push(filters.instanceId);
    }
    if (actor.role !== 'boss' && actor.role !== 'sysadmin') {
      const headDeptIds = this.policy.listActiveHeadDepartmentIds(actor.id);
      if (headDeptIds.length === 0) return [];
      where.push(
        `w.user_id IN (SELECT DISTINCT user_id FROM memberships WHERE status = 'active' AND department_id IN (${headDeptIds.map(() => '?').join(',')}))`,
      );
      params.push(...headDeptIds);
    }

    const sql = `
      SELECT w.*,
             u.username, u.display_name AS user_display_name, u.status AS user_status,
             i.name AS instance_name, i.base_url AS instance_base_url,
             i.online AS instance_online, i.workspace_scope_supported, i.bwrap_available
        FROM codedeck_user_workspaces w
        JOIN users u ON u.id = w.user_id
        JOIN codedeck_instances i ON i.id = w.instance_id
       ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY w.status ASC, w.id DESC
    `;
    const rows = this.db.prepare(sql).all(...params) as Parameters<CodeDeckService['hydrateUserWorkspaceRow']>[0][];
    return rows.map((r) => this.hydrateUserWorkspaceRow(r));
  }

  assignUserWorkspace(
    actor: UserRow,
    input: {
      userId: number;
      instanceId: number;
      directoryPath: string;
      label?: string;
      allowedProviders?: CodeDeckProviderId[];
      allowTerminal?: boolean;
      allowCreateProject?: boolean;
    },
  ): CodeDeckUserWorkspaceDto {
    this.policy.requireAdminOrBoss(actor, '分配员工云端工作区');
    const target = this.policy.getUser(input.userId);
    if (!target) throw notFound('目标员工账号不存在。');
    if (target.status !== 'active') throw conflict('目标员工账号已停用，无法分配云端工作区。', '请先恢复账号后再分配。');
    this.assertNotSysadminTouchingPrivileged(actor, target, '分配员工云端工作区');

    const { instance } = this.getInstanceOrThrow(input.instanceId);
    if (instance.workspace_scope_supported !== 1) {
      throw conflict(
        `实例「${instance.name}」尚未升级支持工作区隔离协议（workspaceScopeV1），禁止分配给员工。`,
        '请先升级该 VPS 上的 CodeDeck 并点击「同步实例」。',
      );
    }

    const existingForUser = this.db
      .prepare("SELECT id FROM codedeck_user_workspaces WHERE user_id = ? AND instance_id = ? AND status = 'active'")
      .get(target.id, instance.id);
    if (existingForUser) {
      throw conflict(
        `员工「${target.display_name}」在实例「${instance.name}」上已分配个人工作区。`,
        '如需更换目录或调整权限，请直接编辑现有工作区。',
      );
    }

    const directoryPath = normalizeRemoteDirPath(input.directoryPath);
    this.assertDirectoryWithinRootAndNoConflict(instance, directoryPath);

    const fallbackLabel = path.posix.basename(directoryPath) || `${target.display_name}的工作区`;
    const label = (input.label ?? '').trim().slice(0, 80) || fallbackLabel;
    const allowedProviders = input.allowedProviders ? parseProviders(input.allowedProviders) : [...DEFAULT_PROVIDERS];
    const allowTerminal = input.allowTerminal === false ? 0 : 1;
    const allowCreateProject = input.allowCreateProject === true ? 1 : 0;
    const now = this.clock.now();

    let id = 0;
    this.db.transaction(() => {
      const res = this.db
        .prepare(
          `INSERT INTO codedeck_user_workspaces(
             user_id, instance_id, directory_path, label, allowed_providers_json,
             allow_terminal, allow_create_project, status, assigned_by_user_id, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
        )
        .run(
          target.id,
          instance.id,
          directoryPath,
          label,
          JSON.stringify(allowedProviders),
          allowTerminal,
          allowCreateProject,
          actor.id,
          now,
          now,
        );
      id = Number(res.lastInsertRowid);

      this.audit.record({
        actor: userToActor(actor),
        action: 'codedeck.user_workspace.assign',
        targetType: 'codedeck_user_workspace',
        targetId: id,
        after: {
          userId: target.id,
          username: target.username,
          instanceId: instance.id,
          directoryPath,
          label,
          allowedProviders,
          allowTerminal: allowTerminal === 1,
          allowCreateProject: allowCreateProject === 1,
        },
        detail: `为员工「${target.display_name}（${target.username}）」分配实例「${instance.name}」个人工作区「${directoryPath}」`,
      });
    })();

    this.audit.emitChanged({ actorUserId: actor.id });
    this.notifier.emit({ type: 'authz_changed', userIds: [target.id] });

    return this.getUserWorkspaceDtoById(id);
  }

  async updateUserWorkspace(
    actor: UserRow,
    workspaceId: number,
    patch: {
      directoryPath?: string;
      label?: string;
      allowedProviders?: CodeDeckProviderId[];
      allowTerminal?: boolean;
      allowCreateProject?: boolean;
    },
  ): Promise<CodeDeckUserWorkspaceDto> {
    this.policy.requireAdminOrBoss(actor, '编辑员工云端工作区');
    const row = this.db.prepare('SELECT * FROM codedeck_user_workspaces WHERE id = ?').get(workspaceId) as
      | UserWorkspaceRow
      | undefined;
    if (!row) throw notFound('员工云端工作区记录不存在。');
    if (row.status !== 'active') throw invalid('已撤销的工作区不能再修改，请重新分配。');

    const target = this.policy.getUser(row.user_id);
    if (!target) throw notFound('目标员工账号不存在。');
    this.assertNotSysadminTouchingPrivileged(actor, target, '编辑员工云端工作区');

    const { instance } = this.getInstanceOrThrow(row.instance_id);
    const nextDir = patch.directoryPath !== undefined ? normalizeRemoteDirPath(patch.directoryPath) : row.directory_path;
    if (nextDir !== row.directory_path) {
      this.assertDirectoryWithinRootAndNoConflict(instance, nextDir, { userWorkspaceId: row.id });
    }
    const nextLabel = patch.label !== undefined ? patch.label.trim().slice(0, 80) : row.label;
    if (!nextLabel) throw invalid('工作区展示名称不能为空。');
    const nextProviders =
      patch.allowedProviders !== undefined ? parseProviders(patch.allowedProviders) : parseStoredProviders(row.allowed_providers_json);
    const nextAllowTerminal = patch.allowTerminal !== undefined ? (patch.allowTerminal ? 1 : 0) : row.allow_terminal;
    const nextAllowCreate =
      patch.allowCreateProject !== undefined ? (patch.allowCreateProject ? 1 : 0) : row.allow_create_project;
    const now = this.clock.now();

    this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE codedeck_user_workspaces
              SET directory_path = ?, label = ?, allowed_providers_json = ?,
                  allow_terminal = ?, allow_create_project = ?, updated_at = ?
            WHERE id = ?`,
        )
        .run(nextDir, nextLabel, JSON.stringify(nextProviders), nextAllowTerminal, nextAllowCreate, now, row.id);

      this.audit.record({
        actor: userToActor(actor),
        action: 'codedeck.user_workspace.update',
        targetType: 'codedeck_user_workspace',
        targetId: row.id,
        before: {
          directoryPath: row.directory_path,
          label: row.label,
          allowedProviders: parseStoredProviders(row.allowed_providers_json),
          allowTerminal: row.allow_terminal === 1,
          allowCreateProject: row.allow_create_project === 1,
        },
        after: {
          directoryPath: nextDir,
          label: nextLabel,
          allowedProviders: nextProviders,
          allowTerminal: nextAllowTerminal === 1,
          allowCreateProject: nextAllowCreate === 1,
        },
        detail: `更新员工「${target.display_name}」在实例「${instance.name}」的工作区配置`,
      });
    })();

    // 权限/路径变更后立即回收旧令牌，强制下次以新边界重新签发
    await this.revokeUsersOnInstance(instance.id, [target.id], 'workspace_updated').catch(() => {});
    this.audit.emitChanged({ actorUserId: actor.id });
    this.notifier.emit({ type: 'authz_changed', userIds: [target.id] });

    return this.getUserWorkspaceDtoById(row.id);
  }

  async revokeUserWorkspace(actor: UserRow, workspaceId: number): Promise<void> {
    this.policy.requireAdminOrBoss(actor, '撤销员工云端工作区');
    const row = this.db.prepare('SELECT * FROM codedeck_user_workspaces WHERE id = ?').get(workspaceId) as
      | UserWorkspaceRow
      | undefined;
    if (!row) throw notFound('员工云端工作区记录不存在。');
    const target = this.policy.getUser(row.user_id);
    if (target) {
      this.assertNotSysadminTouchingPrivileged(actor, target, '撤销员工云端工作区');
    }
    if (row.status === 'revoked') return;

    const now = this.clock.now();
    this.db.transaction(() => {
      this.db
        .prepare("UPDATE codedeck_user_workspaces SET status = 'revoked', revoked_at = ?, updated_at = ? WHERE id = ?")
        .run(now, now, row.id);

      this.audit.record({
        actor: userToActor(actor),
        action: 'codedeck.user_workspace.revoke',
        targetType: 'codedeck_user_workspace',
        targetId: row.id,
        before: { userId: row.user_id, instanceId: row.instance_id, directoryPath: row.directory_path, status: 'active' },
        after: { status: 'revoked' },
        detail: `撤销员工「${target?.display_name ?? `#${row.user_id}`}」的云端工作区「${row.directory_path}」`,
      });
    })();

    await this.revokeUsersOnInstance(row.instance_id, [row.user_id], 'workspace_revoked').catch(() => {});
    this.audit.emitChanged({ actorUserId: actor.id });
    this.notifier.emit({ type: 'authz_changed', userIds: [row.user_id] });
  }

  private getUserWorkspaceDtoById(id: number): CodeDeckUserWorkspaceDto {
    const row = this.db
      .prepare(
        `SELECT w.*,
                u.username, u.display_name AS user_display_name, u.status AS user_status,
                i.name AS instance_name, i.base_url AS instance_base_url,
                i.online AS instance_online, i.workspace_scope_supported, i.bwrap_available
           FROM codedeck_user_workspaces w
           JOIN users u ON u.id = w.user_id
           JOIN codedeck_instances i ON i.id = w.instance_id
          WHERE w.id = ?`,
      )
      .get(id) as Parameters<CodeDeckService['hydrateUserWorkspaceRow']>[0];
    return this.hydrateUserWorkspaceRow(row);
  }

  // ---------------------------------------------------------------------------
  // 4. 部门共享目录管理（boss / sysadmin / 本活跃部门负责人）
  // ---------------------------------------------------------------------------

  private hydrateDeptSharedDirRow(
    row: DeptSharedDirRow & {
      department_name: string;
      department_status: 'active' | 'disabled';
      instance_name: string;
    },
  ): CodeDeckDeptSharedDirDto {
    return {
      id: row.id,
      departmentId: row.department_id,
      departmentName: row.department_name,
      departmentStatus: row.department_status,
      instanceId: row.instance_id,
      instanceName: row.instance_name,
      directoryPath: row.directory_path,
      label: row.label,
      accessMode: row.access_mode,
      status: row.status,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      revokedAt: row.revoked_at,
    };
  }

  listDeptSharedDirs(
    actor: UserRow,
    filters?: { departmentId?: number; instanceId?: number; includeRevoked?: boolean },
  ): CodeDeckDeptSharedDirDto[] {
    this.assertCanReadAdminCatalog(actor);
    const where: string[] = [];
    const params: unknown[] = [];

    if (!filters?.includeRevoked) {
      where.push("s.status = 'active'");
    }
    if (filters?.instanceId) {
      where.push('s.instance_id = ?');
      params.push(filters.instanceId);
    }
    if (filters?.departmentId) {
      where.push('s.department_id = ?');
      params.push(filters.departmentId);
    }
    if (actor.role !== 'boss' && actor.role !== 'sysadmin') {
      const headDeptIds = this.policy.listActiveHeadDepartmentIds(actor.id);
      if (headDeptIds.length === 0) return [];
      where.push(`s.department_id IN (${headDeptIds.map(() => '?').join(',')})`);
      params.push(...headDeptIds);
    }

    const sql = `
      SELECT s.*,
             d.name AS department_name, d.status AS department_status,
             i.name AS instance_name
        FROM codedeck_dept_shared_dirs s
        JOIN departments d ON d.id = s.department_id
        JOIN codedeck_instances i ON i.id = s.instance_id
       ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY s.status ASC, s.id DESC
    `;
    const rows = this.db.prepare(sql).all(...params) as Parameters<CodeDeckService['hydrateDeptSharedDirRow']>[0][];
    return rows.map((r) => this.hydrateDeptSharedDirRow(r));
  }

  /** 若调用方为部门负责人，必须核验目录存在于远端合法目录清单（禁止手输任意路径） */
  private async assertDeptHeadDirectoryVerified(actor: UserRow, instanceId: number, directoryPath: string): Promise<void> {
    if (actor.role === 'boss' || actor.role === 'sysadmin') return;
    const catalog = await this.listRemoteDirectories(actor, instanceId);
    const matched = catalog.directories.some((d) => d.path === directoryPath);
    if (!matched) {
      throw forbidden('部门负责人仅可选择远端目录列表中已存在的目录（或先通过「新建目录」创建），禁止直接绑定任意未校验路径。');
    }
  }

  async createDeptSharedDir(
    actor: UserRow,
    input: {
      departmentId: number;
      instanceId: number;
      directoryPath: string;
      label?: string;
      accessMode?: CodeDeckSharedAccessMode;
    },
  ): Promise<CodeDeckDeptSharedDirDto> {
    this.assertCanManageDeptSharedDir(actor, input.departmentId, '配置部门共享目录');
    const dept = this.policy.getDepartment(input.departmentId);
    if (!dept) throw notFound('部门不存在。');
    if (dept.status !== 'active') throw conflict('目标部门分支已停用，无法新增共享目录。', '请先由老板恢复部门分支。');

    const { instance } = this.getInstanceOrThrow(input.instanceId);
    if (instance.workspace_scope_supported !== 1) {
      throw conflict(
        `实例「${instance.name}」尚未升级支持工作区隔离协议（workspaceScopeV1），禁止配置共享目录。`,
        '请先升级该 VPS 上的 CodeDeck 并点击「同步实例」。',
      );
    }

    const accessMode: CodeDeckSharedAccessMode = input.accessMode ?? 'ro';
    if (!VALID_SHARED_ACCESS_MODES.has(accessMode)) {
      throw invalid('部门共享目录访问模式仅支持 ro（只读）或 rw（读写）。');
    }

    const directoryPath = normalizeRemoteDirPath(input.directoryPath);
    await this.assertDeptHeadDirectoryVerified(actor, instance.id, directoryPath);
    this.assertDirectoryWithinRootAndNoConflict(instance, directoryPath);

    const fallbackLabel = `${dept.name}共享资料`;
    const label = (input.label ?? '').trim().slice(0, 80) || fallbackLabel;
    const now = this.clock.now();

    let id = 0;
    this.db.transaction(() => {
      const res = this.db
        .prepare(
          `INSERT INTO codedeck_dept_shared_dirs(
             department_id, instance_id, directory_path, label, access_mode, status,
             assigned_by_user_id, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
        )
        .run(dept.id, instance.id, directoryPath, label, accessMode, actor.id, now, now);
      id = Number(res.lastInsertRowid);

      this.audit.record({
        actor: userToActor(actor),
        action: 'codedeck.dept_shared_dir.create',
        targetType: 'codedeck_dept_shared_dir',
        targetId: id,
        departmentId: dept.id,
        after: { departmentId: dept.id, instanceId: instance.id, directoryPath, label, accessMode },
        detail: `为部门「${dept.name}」配置实例「${instance.name}」共享目录「${directoryPath}」（${accessMode === 'ro' ? '只读' : '读写'}）`,
      });
    })();

    const memberIds = this.listActiveDepartmentUserIdsWithWorkspace(dept.id, instance.id);
    if (memberIds.length > 0) {
      await this.revokeUsersOnInstance(instance.id, memberIds, 'dept_shared_dir_added').catch(() => {});
      this.notifier.emit({ type: 'authz_changed', userIds: memberIds });
    }
    this.audit.emitChanged({ departmentId: dept.id, actorUserId: actor.id });

    return this.getDeptSharedDirDtoById(id);
  }

  async updateDeptSharedDir(
    actor: UserRow,
    sharedDirId: number,
    patch: { directoryPath?: string; label?: string; accessMode?: CodeDeckSharedAccessMode },
  ): Promise<CodeDeckDeptSharedDirDto> {
    const row = this.db.prepare('SELECT * FROM codedeck_dept_shared_dirs WHERE id = ?').get(sharedDirId) as
      | DeptSharedDirRow
      | undefined;
    if (!row) throw notFound('部门共享目录记录不存在。');
    if (row.status !== 'active') throw invalid('已撤销的共享目录不能再修改。');
    this.assertCanManageDeptSharedDir(actor, row.department_id, '修改部门共享目录');

    const { instance } = this.getInstanceOrThrow(row.instance_id);
    const nextDir = patch.directoryPath !== undefined ? normalizeRemoteDirPath(patch.directoryPath) : row.directory_path;
    if (nextDir !== row.directory_path) {
      await this.assertDeptHeadDirectoryVerified(actor, instance.id, nextDir);
      this.assertDirectoryWithinRootAndNoConflict(instance, nextDir, { deptSharedDirId: row.id });
    }
    const nextLabel = patch.label !== undefined ? patch.label.trim().slice(0, 80) : row.label;
    if (!nextLabel) throw invalid('共享目录展示名称不能为空。');
    const nextMode = patch.accessMode !== undefined ? patch.accessMode : row.access_mode;
    if (!VALID_SHARED_ACCESS_MODES.has(nextMode)) {
      throw invalid('部门共享目录访问模式仅支持 ro（只读）或 rw（读写）。');
    }
    const now = this.clock.now();

    this.db.transaction(() => {
      this.db
        .prepare(
          'UPDATE codedeck_dept_shared_dirs SET directory_path = ?, label = ?, access_mode = ?, updated_at = ? WHERE id = ?',
        )
        .run(nextDir, nextLabel, nextMode, now, row.id);

      this.audit.record({
        actor: userToActor(actor),
        action: 'codedeck.dept_shared_dir.update',
        targetType: 'codedeck_dept_shared_dir',
        targetId: row.id,
        departmentId: row.department_id,
        before: { directoryPath: row.directory_path, label: row.label, accessMode: row.access_mode },
        after: { directoryPath: nextDir, label: nextLabel, accessMode: nextMode },
        detail: `调整部门共享目录「${nextDir}」配置（模式：${nextMode === 'ro' ? '只读' : '读写'}）`,
      });
    })();

    // 修改共享目录（特别是 rw -> ro 降权或换路径）必须立刻回收本部门成员在该实例上的会话
    const memberIds = this.listActiveDepartmentUserIdsWithWorkspace(row.department_id, row.instance_id);
    if (memberIds.length > 0) {
      await this.revokeUsersOnInstance(row.instance_id, memberIds, 'dept_shared_dir_updated').catch(() => {});
      this.notifier.emit({ type: 'authz_changed', userIds: memberIds });
    }
    this.audit.emitChanged({ departmentId: row.department_id, actorUserId: actor.id });

    return this.getDeptSharedDirDtoById(row.id);
  }

  async revokeDeptSharedDir(actor: UserRow, sharedDirId: number): Promise<void> {
    const row = this.db.prepare('SELECT * FROM codedeck_dept_shared_dirs WHERE id = ?').get(sharedDirId) as
      | DeptSharedDirRow
      | undefined;
    if (!row) throw notFound('部门共享目录记录不存在。');
    this.assertCanManageDeptSharedDir(actor, row.department_id, '撤销部门共享目录');
    if (row.status === 'revoked') return;

    const now = this.clock.now();
    this.db.transaction(() => {
      this.db
        .prepare("UPDATE codedeck_dept_shared_dirs SET status = 'revoked', revoked_at = ?, updated_at = ? WHERE id = ?")
        .run(now, now, row.id);

      this.audit.record({
        actor: userToActor(actor),
        action: 'codedeck.dept_shared_dir.revoke',
        targetType: 'codedeck_dept_shared_dir',
        targetId: row.id,
        departmentId: row.department_id,
        before: { directoryPath: row.directory_path, accessMode: row.access_mode, status: 'active' },
        after: { status: 'revoked' },
        detail: `撤销部门共享目录「${row.directory_path}」`,
      });
    })();

    const memberIds = this.listActiveDepartmentUserIdsWithWorkspace(row.department_id, row.instance_id);
    if (memberIds.length > 0) {
      await this.revokeUsersOnInstance(row.instance_id, memberIds, 'dept_shared_dir_revoked').catch(() => {});
      this.notifier.emit({ type: 'authz_changed', userIds: memberIds });
    }
    this.audit.emitChanged({ departmentId: row.department_id, actorUserId: actor.id });
  }

  private getDeptSharedDirDtoById(id: number): CodeDeckDeptSharedDirDto {
    const row = this.db
      .prepare(
        `SELECT s.*,
                d.name AS department_name, d.status AS department_status,
                i.name AS instance_name
           FROM codedeck_dept_shared_dirs s
           JOIN departments d ON d.id = s.department_id
           JOIN codedeck_instances i ON i.id = s.instance_id
          WHERE s.id = ?`,
      )
      .get(id) as Parameters<CodeDeckService['hydrateDeptSharedDirRow']>[0];
    return this.hydrateDeptSharedDirRow(row);
  }

  private listActiveDepartmentUserIdsWithWorkspace(departmentId: number, instanceId: number): number[] {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT w.user_id
           FROM codedeck_user_workspaces w
           JOIN memberships m ON m.user_id = w.user_id AND m.department_id = ? AND m.status = 'active'
          WHERE w.instance_id = ? AND w.status = 'active'`,
      )
      .all(departmentId, instanceId) as { user_id: number }[];
    return rows.map((r) => r.user_id);
  }

  // ---------------------------------------------------------------------------
  // 5. 员工自助访问与免密启动 AI 工作台
  // ---------------------------------------------------------------------------

  private getSharedDirsForUserOnInstance(userId: number, instanceId: number): MyCodeDeckWorkspaceRootDto[] {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT s.directory_path, s.label, s.access_mode, s.department_id, d.name AS department_name
           FROM codedeck_dept_shared_dirs s
           JOIN departments d ON d.id = s.department_id AND d.status = 'active'
           JOIN memberships m ON m.department_id = d.id AND m.user_id = ? AND m.status = 'active'
          WHERE s.instance_id = ? AND s.status = 'active'
          ORDER BY s.id ASC`,
      )
      .all(userId, instanceId) as {
      directory_path: string;
      label: string;
      access_mode: CodeDeckSharedAccessMode;
      department_id: number;
      department_name: string;
    }[];

    return rows.map((r) => ({
      path: r.directory_path,
      label: r.label,
      kind: 'department_shared',
      mode: r.access_mode,
      departmentId: r.department_id,
      departmentName: r.department_name,
    }));
  }

  listMyWorkspaces(userId: number): MyCodeDeckWorkspaceDto[] {
    const user = this.policy.requireActiveUser(userId);
    if (user.must_change_password === 1) {
      throw forbidden('请先完成密码修改后再使用 AI 工作台。');
    }

    const rows = this.db
      .prepare(
        `SELECT w.*,
                i.name AS instance_name, i.base_url AS instance_base_url,
                i.online AS instance_online, i.workspace_scope_supported,
                i.bwrap_available, i.bwrap_reason, i.sandbox_mode
           FROM codedeck_user_workspaces w
           JOIN codedeck_instances i ON i.id = w.instance_id
           JOIN codedeck_connections c ON c.id = i.connection_id
          WHERE w.user_id = ? AND w.status = 'active' AND c.status != 'disconnected'
          ORDER BY w.id ASC`,
      )
      .all(user.id) as (UserWorkspaceRow & {
      instance_name: string;
      instance_base_url: string;
      instance_online: number;
      workspace_scope_supported: number;
      bwrap_available: number;
      bwrap_reason: string | null;
      sandbox_mode: CodeDeckSandboxMode;
    })[];

    return rows.map((r) => ({
      id: r.id,
      instanceId: r.instance_id,
      instanceName: r.instance_name,
      instanceBaseUrl: r.instance_base_url,
      instanceOnline: r.instance_online === 1,
      workspaceScopeSupported: r.workspace_scope_supported === 1,
      bwrapAvailable: r.bwrap_available === 1,
      bwrapReason: r.bwrap_reason,
      sandboxMode: r.sandbox_mode,
      directoryPath: r.directory_path,
      label: r.label,
      allowedProviders: parseStoredProviders(r.allowed_providers_json),
      allowTerminal: r.allow_terminal === 1,
      allowCreateProject: r.allow_create_project === 1,
      sharedDirs: this.getSharedDirsForUserOnInstance(user.id, r.instance_id),
    }));
  }

  async launchMyWorkspace(
    userId: number,
    workspaceId: number,
    oaOriginRaw?: string,
  ): Promise<CodeDeckLaunchResponseDto> {
    const user = this.policy.requireActiveUser(userId);
    if (user.must_change_password === 1) {
      throw forbidden('请先完成密码修改后再启动 AI 工作台。');
    }

    const ws = this.db
      .prepare("SELECT * FROM codedeck_user_workspaces WHERE id = ? AND user_id = ? AND status = 'active'")
      .get(workspaceId, user.id) as UserWorkspaceRow | undefined;
    if (!ws) throw notFound('未找到分配给你的有效云端工作区，请联系管理员配置。');

    const { instance, connection } = this.getInstanceOrThrow(ws.instance_id);
    if (connection.status === 'disconnected') {
      throw conflict('CodeDeck 平台授权已断开，请联系老板重新绑定账号。', '请联系管理员在「云端工作区」页面重新授权。');
    }
    if (instance.workspace_scope_supported !== 1) {
      throw conflict(
        `实例「${instance.name}」尚未升级支持多员工隔离协议（workspaceScopeV1），已拒绝启动以保护数据隔离。`,
        '请联系老板升级该 VPS 上的 CodeDeck 实例并同步状态。',
      );
    }

    const sharedDirs = this.getSharedDirsForUserOnInstance(user.id, instance.id);
    const roots: MyCodeDeckWorkspaceRootDto[] = [
      {
        path: ws.directory_path,
        label: ws.label,
        kind: 'personal',
        mode: 'rw',
      },
    ];
    for (const sd of sharedDirs) {
      if (!roots.some((r) => r.path === sd.path)) {
        roots.push(sd);
      }
    }

    const memberKey = this.memberKeyForUser(user.id);
    const memberHash = this.memberHashForUser(user.id);
    const allowedProviders = parseStoredProviders(ws.allowed_providers_json);
    const oaOrigin = sanitizeOrigin(oaOriginRaw ?? this.config.publicUrl);

    const scope = {
      kind: 'workspace_member' as const,
      memberKey,
      memberHash,
      externalUserId: String(user.id),
      displayName: user.display_name,
      roots: roots.map((r) => ({
        path: r.path,
        mode: r.mode,
        kind: r.kind,
        label: r.label,
        ...(r.departmentId ? { departmentId: r.departmentId } : {}),
      })),
      primaryRoot: ws.directory_path,
      allowedProviders,
      allowTerminal: ws.allow_terminal === 1,
      allowCreateProject: ws.allow_create_project === 1,
      sandboxMode: instance.sandbox_mode,
      ...(oaOrigin ? { oaOrigin } : {}),
    };

    const secret = unsealSecret(connection.encrypted_secret, this.sealKey);
    const instanceOrigin = new URL(instance.base_url).origin;
    let launchUrl = '';

    if (connection.mode === 'direct') {
      const res = await this.callDirectOaHandoff<{ success?: boolean; code?: string }>(
        instance.base_url,
        secret,
        { scope },
      );
      if (!res.ok || !res.data?.code) {
        throw conflict(res.errorText || '直连 CodeDeck VPS 签发工作台登录票据失败。', '请确认 VPS 在线后重试。');
      }
      launchUrl = `${instance.base_url.replace(/\/+$/, '')}/?embed=1&expectedMember=${encodeURIComponent(memberHash)}#handoff=${res.data.code}`;
    } else {
      const portalBase = (connection.portal_base_url ?? '').replace(/\/+$/, '');
      const res = await this.safeJsonFetch<{ success?: boolean; code?: string; url?: string; baseUrl?: string }>(
        `${portalBase}/api/portal/oa/instances/${encodeURIComponent(instance.remote_instance_id)}/handoff`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${secret}`,
          },
          body: JSON.stringify({ scope }),
        },
      );
      if (!res.ok || !res.data?.url) {
        const revokedByPlatform =
          res.status === 401 ||
          (res.status === 403 && res.errorCode === 'OA_INTEGRATION_NOT_ENABLED');
        if (revokedByPlatform) {
          this.db
            .prepare("UPDATE codedeck_connections SET status = 'disconnected', last_error = ?, updated_at = ? WHERE id = ?")
            .run((res.errorText || '平台 OA 授权已失效或企业 OA 集成权限已关闭').slice(0, 300), this.clock.now(), connection.id);
        }
        throw conflict(
          res.errorText || '申请 CodeDeck 云端工作台一次性免登凭证失败。',
          revokedByPlatform
            ? '请联系 CodeDeck 平台管理员确认已开启企业 OA 集成权限，并由老板在 OA 后台重新绑定。'
            : '请稍后重试或联系管理员检查实例状态。',
        );
      }
      launchUrl = res.data.url;
    }

    // 审计仅记元数据，严禁落盘 launchUrl / handoff code
    this.audit.record({
      actor: userToActor(user),
      action: 'codedeck.workspace.launch',
      targetType: 'codedeck_user_workspace',
      targetId: ws.id,
      after: {
        workspaceId: ws.id,
        instanceId: instance.id,
        rootCount: roots.length,
        sharedDirCount: roots.length - 1,
      },
      detail: `员工「${user.display_name}（${user.username}）」启动云端 AI 工作台「${instance.name} · ${ws.label}」`,
    });
    this.audit.emitChanged({ actorUserId: user.id });

    return {
      workspaceId: ws.id,
      launchUrl,
      expectedMemberHash: memberHash,
      instanceOrigin,
      instanceName: instance.name,
      bwrapAvailable: instance.bwrap_available === 1,
      bwrapReason: instance.bwrap_reason,
      roots,
    };
  }

  // ---------------------------------------------------------------------------
  // 6. 实时撤销与离线指数退避重试队列
  // ---------------------------------------------------------------------------

  private enqueuePendingRevocation(instanceId: number, memberKey: string, reason: string, errMsg: string): void {
    const now = this.clock.now();
    const existing = this.db
      .prepare('SELECT id, attempts FROM codedeck_pending_revocations WHERE instance_id = ? AND member_key = ?')
      .get(instanceId, memberKey) as { id: number; attempts: number } | undefined;
    if (existing) {
      const nextAttempts = existing.attempts + 1;
      const delayMs = Math.min(300_000, 15_000 * Math.pow(2, Math.min(nextAttempts, 5)));
      this.db
        .prepare(
          'UPDATE codedeck_pending_revocations SET reason = ?, attempts = ?, next_retry_at = ?, last_error = ? WHERE id = ?',
        )
        .run(reason, nextAttempts, now + delayMs, errMsg.slice(0, 300), existing.id);
    } else {
      this.db
        .prepare(
          `INSERT INTO codedeck_pending_revocations(instance_id, member_key, reason, attempts, next_retry_at, last_error, created_at)
           VALUES (?, ?, ?, 1, ?, ?, ?)`,
        )
        .run(instanceId, memberKey, reason, now + 15_000, errMsg.slice(0, 300), now);
    }
  }

  async revokeUsersOnInstance(instanceId: number, userIds: number[], reason: string): Promise<boolean> {
    const uniqueIds = [...new Set(userIds.filter((n) => Number.isInteger(n) && n > 0))];
    if (uniqueIds.length === 0) return true;
    const memberKeys = uniqueIds.map((uid) => this.memberKeyForUser(uid));
    return this.revokeMemberKeysOnInstance(instanceId, memberKeys, reason);
  }

  private async revokeMemberKeysOnInstance(instanceId: number, memberKeys: string[], reason: string): Promise<boolean> {
    if (memberKeys.length === 0) return true;
    const instance = this.db.prepare('SELECT * FROM codedeck_instances WHERE id = ?').get(instanceId) as
      | InstanceRow
      | undefined;
    if (!instance) return true;
    const connection = this.db.prepare('SELECT * FROM codedeck_connections WHERE id = ?').get(instance.connection_id) as
      | ConnectionRow
      | undefined;
    if (!connection) return true;

    try {
      const { token, upgradeRequired } = await this.obtainInstanceAdminToken(connection, instance);
      if (upgradeRequired || !token) {
        throw new Error('实例未升级工作区隔离协议');
      }
      const res = await this.safeJsonFetch<{ success?: boolean }>(
        `${instance.base_url.replace(/\/+$/, '')}/api/workspace-admin/revoke`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ memberKeys }),
        },
      );
      if (!res.ok) {
        throw new Error(res.errorText || `远端撤销返回 HTTP ${res.status}`);
      }
      // 撤销成功，清理补偿队列中对应记录
      const del = this.db.prepare('DELETE FROM codedeck_pending_revocations WHERE instance_id = ? AND member_key = ?');
      for (const mk of memberKeys) del.run(instanceId, mk);
      return true;
    } catch (e: unknown) {
      const errMsg = e instanceof Error ? e.message : '远端撤销失败';
      for (const mk of memberKeys) {
        this.enqueuePendingRevocation(instanceId, mk, reason, errMsg);
      }
      return false;
    }
  }

  /** 在所有曾给指定用户分配过工作区的实例上执行即时撤销（供 OrgService / ChangeSetService 生命周期钩子调用） */
  async revokeUsersOnAllInstances(userIds: number[], reason: string): Promise<void> {
    const uniqueIds = [...new Set(userIds.filter((n) => Number.isInteger(n) && n > 0))];
    if (uniqueIds.length === 0) return;

    const rows = this.db
      .prepare(
        `SELECT DISTINCT instance_id, user_id
           FROM codedeck_user_workspaces
          WHERE user_id IN (${uniqueIds.map(() => '?').join(',')})`,
      )
      .all(...uniqueIds) as { instance_id: number; user_id: number }[];

    const byInstance = new Map<number, number[]>();
    for (const r of rows) {
      const list = byInstance.get(r.instance_id) ?? [];
      list.push(r.user_id);
      byInstance.set(r.instance_id, list);
    }

    await Promise.all(
      [...byInstance.entries()].map(([instId, uids]) =>
        this.revokeUsersOnInstance(instId, uids, reason).catch(() => false),
      ),
    );
  }

  /** 停用部门分支时，立即撤销该部门所有在职成员在各实例上的工作台会话 */
  async revokeDepartmentMembersOnAllInstances(departmentId: number, reason: string): Promise<void> {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT w.instance_id, w.user_id
           FROM codedeck_user_workspaces w
           JOIN memberships m ON m.user_id = w.user_id
          WHERE m.department_id = ? AND m.status = 'active' AND w.status = 'active'`,
      )
      .all(departmentId) as { instance_id: number; user_id: number }[];

    const byInstance = new Map<number, number[]>();
    for (const r of rows) {
      const list = byInstance.get(r.instance_id) ?? [];
      list.push(r.user_id);
      byInstance.set(r.instance_id, list);
    }

    await Promise.all(
      [...byInstance.entries()].map(([instId, uids]) =>
        this.revokeUsersOnInstance(instId, uids, reason).catch(() => false),
      ),
    );
  }

  /** 刷新并重试已到期的离线撤销补偿队列 */
  async flushPendingRevocations(): Promise<{ attempted: number; succeeded: number }> {
    if (this.flushingRevocations) return { attempted: 0, succeeded: 0 };
    this.flushingRevocations = true;
    try {
      const now = this.clock.now();
      const dueRows = this.db
        .prepare('SELECT * FROM codedeck_pending_revocations WHERE next_retry_at <= ? ORDER BY id ASC LIMIT 200')
        .all(now) as PendingRevocationRow[];
      if (dueRows.length === 0) return { attempted: 0, succeeded: 0 };

      const byInstance = new Map<number, { keys: string[]; reason: string }>();
      for (const r of dueRows) {
        const entry = byInstance.get(r.instance_id) ?? { keys: [], reason: r.reason };
        entry.keys.push(r.member_key);
        byInstance.set(r.instance_id, entry);
      }

      let succeeded = 0;
      for (const [instId, entry] of byInstance.entries()) {
        const ok = await this.revokeMemberKeysOnInstance(instId, entry.keys, entry.reason);
        if (ok) succeeded += entry.keys.length;
      }
      return { attempted: dueRows.length, succeeded };
    } finally {
      this.flushingRevocations = false;
    }
  }
}
