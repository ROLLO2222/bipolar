/**
 * M14 只追加操作审计服务（AuditService）。
 *
 * 安全铁律（H3 / H4）：
 * 1. 仅使用纯 INSERT 写入 audit_log，绝不使用 INSERT OR REPLACE；数据库层已挂 BEFORE UPDATE/DELETE 触发器；
 * 2. 写入前强制递归剥离一切敏感字段（password/password_hash/token/token_hash/secret/listen_key/confirm_token 等）；
 * 3. 每条审计记录保留 project_id / department_id / membership_id 上下文，支持在 SQL 分页前按角色精准行级过滤：
 *    - boss：全部记录；
 *    - sysadmin：仅配置类/组织类/系统类及自己有显式授权的项目记录（禁止通过审计泄露未授权对话或敏感项目）；
 *    - 部门负责人：本部门相关与本人有权项目记录 + 本人记录；
 *    - 跨部门项目管理者：所管项目记录 + 本人记录；
 *    - 普通员工：仅本人操作或本人 Agent 触发的记录。
 */
import type { DB } from '../db.js';
import type { Clock } from '../clock.js';
import type { Notifier } from './notifier.js';
import type { AuditLogDto } from '../../shared/audit.js';
import type { Actor, AuditContext } from './context.js';
import type { PolicyEngine } from './policy.js';

const FORBIDDEN_SECRET_KEYS = new Set([
  'password',
  'newpassword',
  'oldpassword',
  'initialpassword',
  'passwordhash',
  'password_hash',
  'token',
  'tokenhash',
  'token_hash',
  'confirmtoken',
  'confirm_token',
  'confirmtokenhash',
  'confirm_token_hash',
  'listenkey',
  'listen_key',
  'secret',
  'secrets',
  'createdusersecrets',
  'cookie',
  'authorization',
  'encryptedsecret',
  'encrypted_secret',
  'bridgesecret',
  'bridge_secret',
  'codeverifier',
  'code_verifier',
  'handoffurl',
  'handoff_url',
  'launchurl',
  'launch_url',
  'accesstoken',
  'access_token',
  'paircode',
  'pair_code',
]);

/** 递归清洗对象中的敏感字段，防止任何口令、哈希或令牌落入审计日志 */
export function sanitizeAuditPayload(value: unknown, depth = 0): unknown {
  if (depth > 8 || value === null || value === undefined) return value ?? null;
  if (typeof value === 'string') {
    if (value.length > 800) return `${value.slice(0, 800)}…`;
    return value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => sanitizeAuditPayload(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_SECRET_KEYS.has(k.toLowerCase())) continue;
      out[k] = sanitizeAuditPayload(v, depth + 1);
    }
    return out;
  }
  return String(value);
}

export interface RecordAuditInput {
  actor: Actor;
  action: string;
  targetType: string;
  targetId?: string | number | null;
  projectId?: number | null;
  departmentId?: number | null;
  membershipId?: number | null;
  nasSpaceId?: number | null;
  before?: unknown;
  after?: unknown;
  detail: string;
  ctx?: AuditContext;
}

export interface ListAuditQuery {
  action?: string;
  actorUserId?: number;
  onlyAgent?: boolean;
  search?: string;
  fromTs?: number;
  toTs?: number;
  limit?: number;
  offset?: number;
}

interface AuditQueryRow {
  id: number;
  ts: number;
  actor_type: 'user' | 'agent' | 'legacy_token' | 'system';
  actor_user_id: number | null;
  actor_user_name: string | null;
  actor_agent_id: number | null;
  actor_agent_name: string | null;
  action: string;
  target_type: string;
  target_id: string | null;
  project_id: number | null;
  department_id: number | null;
  before_json: string | null;
  after_json: string | null;
  change_set_id: number | null;
  confirmed_by_user_id: number | null;
  confirmed_by_name: string | null;
  confirmed_at: number | null;
  confirm_method: 'web_direct' | 'confirm_link' | 'agent_direct' | null;
  detail: string;
}

const SYSADMIN_CONFIG_ACTIONS = [
  'dept.',
  'user.',
  'membership.',
  'scope.',
  'agent.',
  'token.',
  'guard.',
  'system.',
  'auth.',
  'project.create',
  'project.update',
  'project.archive',
  'project.restore',
  'grant.',
  'deny.',
  'changeset.',
  'codedeck.',
  'nas.mount.',
  'nas.space.',
  'nas.grant.',
  'nas.deny.',
];

export class AuditService {
  constructor(
    private readonly db: DB,
    private readonly clock: Clock,
    private readonly notifier: Notifier,
  ) {}

  /** 写入单条不可篡改审计记录（应在业务事务内调用以保证原子性） */
  record(input: RecordAuditInput): number {
    const ts = this.clock.now();
    let actorType: 'user' | 'agent' | 'legacy_token' | 'system';
    let actorUserId: number | null = null;
    let actorAgentId: number | null = input.ctx?.actingAgentId ?? null;

    if (input.actor.kind === 'user') {
      actorType = actorAgentId ? 'agent' : 'user';
      actorUserId = input.actor.userId;
    } else if (input.actor.kind === 'agent') {
      actorType = 'agent';
      actorUserId = input.actor.ownerUserId;
      actorAgentId = input.actor.agentId;
    } else if (input.actor.kind === 'legacy_token') {
      actorType = 'legacy_token';
    } else {
      actorType = 'system';
    }

    const beforeJson =
      input.before !== undefined ? JSON.stringify(sanitizeAuditPayload(input.before)) : null;
    const afterJson =
      input.after !== undefined ? JSON.stringify(sanitizeAuditPayload(input.after)) : null;

    const res = this.db
      .prepare(
        `INSERT INTO audit_log(
          ts, actor_type, actor_user_id, actor_agent_id, action,
          target_type, target_id, project_id, department_id, membership_id, nas_space_id,
          before_json, after_json, change_set_id, confirmed_by_user_id, confirmed_at, confirm_method, detail
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        ts,
        actorType,
        actorUserId,
        actorAgentId,
        input.action,
        input.targetType,
        input.targetId !== undefined && input.targetId !== null ? String(input.targetId) : null,
        input.projectId ?? null,
        input.departmentId ?? null,
        input.membershipId ?? null,
        input.nasSpaceId ?? null,
        beforeJson,
        afterJson,
        input.ctx?.changeSetId ?? null,
        input.ctx?.confirmedByUserId ?? null,
        input.ctx?.confirmedAt ?? null,
        input.ctx?.confirmMethod ?? null,
        input.detail,
      );
    return Number(res.lastInsertRowid);
  }

  /** 事务提交后广播审计刷新事件 */
  emitChanged(meta?: {
    projectId?: number | null;
    departmentId?: number | null;
    actorUserId?: number | null;
    nasSpaceId?: number | null;
  }): void {
    this.notifier.emit({
      type: 'audit',
      projectId: meta?.projectId ?? null,
      departmentId: meta?.departmentId ?? null,
      actorUserId: meta?.actorUserId ?? null,
      nasSpaceId: meta?.nasSpaceId ?? null,
    });
  }

  /** 按当前登录用户权限做 SQL 分页前行级过滤查询 */
  list(viewerUserId: number, policy: PolicyEngine, query: ListAuditQuery = {}): { items: AuditLogDto[]; total: number } {
    const user = policy.requireActiveUser(viewerUserId);
    const limit = Math.min(200, Math.max(1, query.limit ?? 50));
    const offset = Math.max(0, query.offset ?? 0);

    const where: string[] = [];
    const params: unknown[] = [];

    // 1. 按角色构造强制行级权限过滤条件
    if (user.role === 'boss') {
      // 老板可看全部操作记录
    } else if (user.role === 'sysadmin') {
      // 管理员仅看配置类记录 + 自己有老板显式授权的项目记录 + 自己发起的记录，且严禁暴露无权查看的敏感项目记录
      const accessibleProjectIds = policy.listReadableProjectIdsForUser(user.id);
      const sensitiveIds = policy.listSensitiveProjectIds();
      const hiddenSensitive = sensitiveIds.filter((id) => !accessibleProjectIds.includes(id));

      const actionPrefixes = SYSADMIN_CONFIG_ACTIONS.map(() => 'a.action LIKE ?').join(' OR ');
      const allowedBranch: string[] = [`(${actionPrefixes})`, 'a.actor_user_id = ?'];
      for (const p of SYSADMIN_CONFIG_ACTIONS) params.push(`${p}%`);
      params.push(user.id);

      if (accessibleProjectIds.length > 0) {
        allowedBranch.push(`a.project_id IN (${accessibleProjectIds.map(() => '?').join(',')})`);
        params.push(...accessibleProjectIds);
      }
      where.push(`(${allowedBranch.join(' OR ')})`);
      if (hiddenSensitive.length > 0) {
        where.push(`(a.project_id IS NULL OR a.project_id NOT IN (${hiddenSensitive.map(() => '?').join(',')}))`);
        params.push(...hiddenSensitive);
      }
      // P0-4：严格屏蔽无权敏感 NAS 空间的审计记录（含文件名与元数据）
      const hiddenSensitiveNas = policy.listHiddenSensitiveNasSpaceIdsForUser(user.id, this.clock.now());
      if (hiddenSensitiveNas.length > 0) {
        where.push(`(a.nas_space_id IS NULL OR a.nas_space_id NOT IN (${hiddenSensitiveNas.map(() => '?').join(',')}))`);
        params.push(...hiddenSensitiveNas);
      }
    } else {
      // 部门负责人 / 跨部门管理者 / 普通员工：仅看本人记录、所负责部门记录（排除无权敏感项目/空间）、及所管项目记录
      const headDeptIds = policy.listHeadDepartmentIds(user.id);
      const managedProjectIds = policy.listManagedProjectIdsForUser(user.id);
      const accessibleProjectIds = policy.listReadableProjectIdsForUser(user.id);
      const sensitiveIds = policy.listSensitiveProjectIds();
      const hiddenSensitive = sensitiveIds.filter((id) => !accessibleProjectIds.includes(id));
      const hiddenSensitiveNas = policy.listHiddenSensitiveNasSpaceIdsForUser(user.id, this.clock.now());

      const scopeBranches: string[] = ['a.actor_user_id = ?', 'a.confirmed_by_user_id = ?'];
      params.push(user.id, user.id);

      if (headDeptIds.length > 0) {
        scopeBranches.push(`(a.department_id IN (${headDeptIds.map(() => '?').join(',')}) AND (a.project_id IS NULL OR a.project_id IN (${accessibleProjectIds.length > 0 ? accessibleProjectIds.map(() => '?').join(',') : '-1'})))`);
        params.push(...headDeptIds);
        if (accessibleProjectIds.length > 0) params.push(...accessibleProjectIds);
      }
      if (managedProjectIds.length > 0) {
        scopeBranches.push(`a.project_id IN (${managedProjectIds.map(() => '?').join(',')})`);
        params.push(...managedProjectIds);
      }
      where.push(`(${scopeBranches.join(' OR ')})`);
      if (hiddenSensitive.length > 0) {
        where.push(`(a.project_id IS NULL OR a.project_id NOT IN (${hiddenSensitive.map(() => '?').join(',')}))`);
        params.push(...hiddenSensitive);
      }
      if (hiddenSensitiveNas.length > 0) {
        where.push(`(a.nas_space_id IS NULL OR a.nas_space_id NOT IN (${hiddenSensitiveNas.map(() => '?').join(',')}))`);
        params.push(...hiddenSensitiveNas);
      }
    }

    // 2. 用户查询过滤条件
    if (query.action) {
      where.push('a.action LIKE ?');
      params.push(`${query.action.trim()}%`);
    }
    if (query.actorUserId) {
      where.push('a.actor_user_id = ?');
      params.push(query.actorUserId);
    }
    if (query.onlyAgent) {
      where.push("a.actor_type = 'agent'");
    }
    if (query.fromTs) {
      where.push('a.ts >= ?');
      params.push(query.fromTs);
    }
    if (query.toTs) {
      where.push('a.ts <= ?');
      params.push(query.toTs);
    }
    if (query.search?.trim()) {
      const kw = `%${query.search.trim()}%`;
      where.push('(a.detail LIKE ? OR a.action LIKE ? OR a.target_type LIKE ? OR COALESCE(a.target_id, \'\') LIKE ?)');
      params.push(kw, kw, kw, kw);
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const totalRow = this.db
      .prepare(`SELECT COUNT(*) AS c FROM audit_log a ${whereSql}`)
      .get(...params) as { c: number };

    const rows = this.db
      .prepare(
        `SELECT a.*,
                u.display_name AS actor_user_name,
                ag.name AS actor_agent_name,
                cu.display_name AS confirmed_by_name
           FROM audit_log a
           LEFT JOIN users u ON u.id = a.actor_user_id
           LEFT JOIN agents ag ON ag.id = a.actor_agent_id
           LEFT JOIN users cu ON cu.id = a.confirmed_by_user_id
           ${whereSql}
          ORDER BY a.ts DESC, a.id DESC
          LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as AuditQueryRow[];

    return {
      total: totalRow.c,
      items: rows.map((r) => ({
        id: r.id,
        ts: r.ts,
        actorType: r.actor_type,
        actorUserId: r.actor_user_id,
        actorUserDisplayName: r.actor_user_name,
        actorAgentId: r.actor_agent_id,
        actorAgentName: r.actor_agent_name,
        action: r.action,
        targetType: r.target_type,
        targetId: r.target_id,
        projectId: r.project_id,
        departmentId: r.department_id,
        beforeJson: r.before_json,
        afterJson: r.after_json,
        changeSetId: r.change_set_id,
        confirmedByUserId: r.confirmed_by_user_id,
        confirmedByDisplayName: r.confirmed_by_name,
        confirmedAt: r.confirmed_at,
        confirmMethod: r.confirm_method,
        detail: r.detail,
      })),
    };
  }
}
