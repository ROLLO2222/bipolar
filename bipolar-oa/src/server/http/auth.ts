/**
 * M01 多账号认证与防爆破服务（AuthService）。
 *
 * 严格落实 H2 安全要求：
 * 1. 多账号 sessions（user_id 强关联，绝不回退空用户）；
 * 2. 同形错误提示（无论用户名不存在、密码错误还是账号已停用均返回一致文案，防枚举）；
 * 3. 四层防爆破：
 *    - 单账号连续失败 5 次锁定 15 分钟（仅在登录成功或解锁期满后清零）；
 *    - 可信来源 IP 失败频率退避（15 分钟最多 20 次）；
 *    - 全局登录尝试容量限制（15 分钟最多 120 次）；
 *    - 密码哈希层 scrypt 并发信号量限流（见 crypto.ts）；
 * 4. 首次改密拦截器精确方法+路径白名单（仅允许 GET /api/session、POST /api/me/password、POST /api/logout）。
 */
import type { DB } from '../db.js';
import type { Clock } from '../clock.js';
import type { AuditService } from '../core/audit.js';
import type { UserRow } from '../core/context.js';
import { hashPasswordSync, randomToken, sha256Hex, verifyPassword } from '../crypto.js';

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const ACCOUNT_FAIL_LIMIT = 5;
const ACCOUNT_LOCK_MS = 15 * 60 * 1000;
const IP_WINDOW_MS = 15 * 60 * 1000;
const IP_FAIL_LIMIT = 20;
const GLOBAL_FAIL_LIMIT = 120;

export const COOKIE_NAME = 'bipolar_oa_session';
const DUMMY_HASH = hashPasswordSync('bipolar-oa-dummy-timing-shield-2026');

export interface LoginResult {
  ok: boolean;
  status: number;
  error?: string;
  cookieToken?: string;
  user?: UserRow;
}

export class AuthService {
  /** 按账号记录连续失败次数与锁定截止时间 */
  private accountFails = new Map<string, { count: number; lockUntil: number }>();
  /** 按来源 IP 记录窗口内失败时间戳 */
  private ipFails = new Map<string, number[]>();
  /** 全局失败时间戳 */
  private globalFails: number[] = [];

  constructor(
    private readonly db: DB,
    private readonly clock: Clock,
    private readonly audit: AuditService,
  ) {}

  private pruneWindow(list: number[], cutoff: number): number[] {
    let i = 0;
    while (i < list.length && list[i] <= cutoff) i++;
    return i === 0 ? list : list.slice(i);
  }

  private recordFailure(usernameKey: string, ip: string, now: number): void {
    const acc = this.accountFails.get(usernameKey) ?? { count: 0, lockUntil: 0 };
    if (acc.lockUntil > 0 && acc.lockUntil <= now) {
      acc.count = 0;
      acc.lockUntil = 0;
    }
    acc.count += 1;
    if (acc.count >= ACCOUNT_FAIL_LIMIT) {
      acc.lockUntil = now + ACCOUNT_LOCK_MS;
    }
    this.accountFails.set(usernameKey, acc);

    const cutoff = now - IP_WINDOW_MS;
    const ipList = this.pruneWindow(this.ipFails.get(ip) ?? [], cutoff);
    ipList.push(now);
    this.ipFails.set(ip, ipList);

    this.globalFails = this.pruneWindow(this.globalFails, cutoff);
    this.globalFails.push(now);
  }

  async login(usernameInput: string, passwordInput: string, ip: string): Promise<LoginResult> {
    const now = this.clock.now();
    const username = (usernameInput ?? '').trim();
    const usernameKey = username.toLowerCase();
    const password = typeof passwordInput === 'string' ? passwordInput : '';

    if (!username || !password) {
      return { ok: false, status: 400, error: '请输入账号和密码。' };
    }

    const cutoff = now - IP_WINDOW_MS;
    this.globalFails = this.pruneWindow(this.globalFails, cutoff);
    if (this.globalFails.length >= GLOBAL_FAIL_LIMIT) {
      return { ok: false, status: 429, error: '当前登录尝试过于频繁，请 15 分钟后再试。' };
    }

    const ipList = this.pruneWindow(this.ipFails.get(ip) ?? [], cutoff);
    this.ipFails.set(ip, ipList);
    if (ipList.length >= IP_FAIL_LIMIT) {
      return { ok: false, status: 429, error: '当前网络登录失败次数过多，请 15 分钟后再试。' };
    }

    const acc = this.accountFails.get(usernameKey);
    if (acc && acc.lockUntil > now) {
      const remainMin = Math.max(1, Math.ceil((acc.lockUntil - now) / 60000));
      return { ok: false, status: 429, error: `账号登录失败次数过多，请约 ${remainMin} 分钟后再试。` };
    }

    const user = this.db.prepare('SELECT * FROM users WHERE username = ?').get(username) as UserRow | undefined;

    // 无论账号是否存在或停用，均执行一次真实 scrypt 校验避免时序侧信道泄露用户名存在性
    const hashToCheck = user ? user.password_hash : DUMMY_HASH;
    const passOk = await verifyPassword(password, hashToCheck);

    if (!user || user.status !== 'active' || !passOk) {
      this.recordFailure(usernameKey, ip, now);
      return { ok: false, status: 401, error: '账号或密码错误，或账号不可用。' };
    }

    // 登录成功：清除该账号失败计数，创建持久化会话
    this.accountFails.delete(usernameKey);
    const cookieToken = this.createSession(user.id);

    this.audit.record({
      actor: {
        kind: 'user',
        userId: user.id,
        username: user.username,
        displayName: user.display_name,
        role: user.role,
        isBuiltinAdmin: user.is_builtin_admin === 1,
        mustChangePassword: user.must_change_password === 1,
      },
      action: 'auth.login',
      targetType: 'user',
      targetId: user.id,
      detail: `员工「${user.display_name}（${user.username}）」登录成功`,
    });

    return { ok: true, status: 200, cookieToken, user };
  }

  /** 为指定用户签发全新会话令牌（数据库仅存 SHA-256 哈希） */
  createSession(userId: number): string {
    const now = this.clock.now();
    this.db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now);
    const raw = randomToken('sess_');
    const hash = sha256Hex(raw);
    this.db
      .prepare('INSERT INTO sessions(id_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
      .run(hash, userId, now, now + SESSION_TTL_MS);
    return raw;
  }

  /** 校验会话 Cookie 并返回活跃用户行（任何 user_id 为空、过期或停用账号均拒绝） */
  authenticateSession(rawCookieToken: string | undefined): UserRow | null {
    if (!rawCookieToken) return null;
    const now = this.clock.now();
    const row = this.db
      .prepare(
        `SELECT u.*
           FROM sessions s
           JOIN users u ON u.id = s.user_id
          WHERE s.id_hash = ? AND s.expires_at > ? AND s.user_id IS NOT NULL`,
      )
      .get(sha256Hex(rawCookieToken), now) as UserRow | undefined;
    if (!row || row.status !== 'active') return null;
    return row;
  }

  logout(rawCookieToken: string | undefined): void {
    if (!rawCookieToken) return;
    this.db.prepare('DELETE FROM sessions WHERE id_hash = ?').run(sha256Hex(rawCookieToken));
  }

  /** 清除指定账号的失败锁记录（仅供测试或管理员极端排障用） */
  clearRateLimits(): void {
    this.accountFails.clear();
    this.ipFails.clear();
    this.globalFails = [];
  }
}

export function parseCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) return decodeURIComponent(part.slice(eq + 1).trim());
  }
  return undefined;
}

/** H2：首次改密强制阶段仅放行的精确方法+路径白名单 */
export function isAllowedWhileMustChangePassword(method: string, path: string): boolean {
  const m = method.toUpperCase();
  if (m === 'GET' && path === '/api/session') return true;
  if (m === 'POST' && path === '/api/me/password') return true;
  if (m === 'POST' && path === '/api/logout') return true;
  return false;
}
