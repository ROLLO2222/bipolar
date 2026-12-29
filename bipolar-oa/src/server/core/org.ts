/**
 * M01 账号与组织服务（OrgService）及 M15 系统品牌/运维状态服务。
 *
 * 安全不变量（B2 / B3 / B4 / H2 / H3）：
 * 1. 永远至少保留一名活跃且已完成改密（must_change_password = 0）的老板账号；
 * 2. 停用内置 admin 仅老板可执行，且同事务永久撤销全部 is_legacy = 1 的旧兼容令牌；
 * 3. 停用账号立刻销毁全部会话、断开 SSE、永久撤销其所有 Agent 令牌、作废待批变更单；恢复账号不复活旧令牌；
 * 4. 结束任职（调岗）同事务停用该任职绑定的岗位 Agent、撤销其令牌并作废待批变更单；
 * 5. 停用部门分支立刻阻断该部门全部 Agent（全入口）并唤醒所有等待者，恢复分支仅限老板；
 * 6. 初始密码与重置密码仅由服务端随机生成并在成功响应中返回一次，绝不落入审计日志。
 */
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import type { DB } from '../db.js';
import { CURRENT_SCHEMA_VERSION } from '../db.js';
import type { Clock } from '../clock.js';
import type { Config } from '../config.js';
import type { Notifier } from './notifier.js';
import type { AuditService } from './audit.js';
import type { PolicyEngine } from './policy.js';
import type {
  DepartmentDto,
  MembershipDto,
  MembershipScopeDto,
  ScopeDimension,
  UserDto,
  UserRole,
} from '../../shared/org.js';
import type { BrandConfigDto, SystemHealthDto } from '../../shared/audit.js';
import type {
  Actor,
  AuditContext,
  DepartmentRow,
  MembershipRow,
  MembershipScopeRow,
  UserRow,
} from './context.js';
import { conflict, forbidden, invalid, notFound } from './errors.js';
import { generateInitialPassword, hashPassword, hashPasswordSync, verifyPassword } from '../crypto.js';

const USERNAME_RE = /^[a-zA-Z0-9._-]{2,40}$/;
const VALID_ROLES = new Set<UserRole>(['boss', 'sysadmin', 'employee']);
const VALID_SCOPE_DIMS = new Set<ScopeDimension>(['brand', 'region', 'store', 'shop', 'factory', 'entity']);

export interface CodeDeckRevocationHooks {
  revokeUsers: (userIds: number[], reason: string) => void;
  revokeDepartmentMembers: (departmentId: number, reason: string) => void;
}

export class OrgService {
  private readonly startedAt: number;
  private codeDeckRevocationHooks: CodeDeckRevocationHooks | null = null;

  constructor(
    private readonly db: DB,
    private readonly clock: Clock,
    private readonly config: Config,
    private readonly notifier: Notifier,
    private readonly audit: AuditService,
    private readonly policy: PolicyEngine,
    private readonly appVersion: string,
  ) {
    this.startedAt = clock.now();
  }

  /** 注册 CodeDeck 云端工作台实时撤销回调（在组织/账号变更提交后触发远端会话回收） */
  setCodeDeckRevocationHooks(hooks: CodeDeckRevocationHooks): void {
    this.codeDeckRevocationHooks = hooks;
  }

  /** 统计活跃且已完成改密的老板数量（可排除指定用户 ID） */
  countActiveLoginableBosses(excludeUserId?: number): number {
    const row = (
      excludeUserId !== undefined
        ? this.db
            .prepare(
              "SELECT COUNT(*) AS c FROM users WHERE role = 'boss' AND status = 'active' AND must_change_password = 0 AND id != ?",
            )
            .get(excludeUserId)
        : this.db
            .prepare(
              "SELECT COUNT(*) AS c FROM users WHERE role = 'boss' AND status = 'active' AND must_change_password = 0",
            )
            .get()
    ) as { c: number };
    return row.c;
  }

  private assertNotSysadminTouchingPrivileged(actor: UserRow, target: UserRow, actionLabel: string): void {
    if (actor.role !== 'sysadmin') return;
    if (target.id === actor.id) {
      throw forbidden(`系统管理员不能对自身账号执行「${actionLabel}」，以防越权自授或自锁。`);
    }
    if (target.role === 'boss' || target.role === 'sysadmin' || target.is_builtin_admin === 1) {
      throw forbidden(`系统管理员无权对老板、其他系统管理员或内置账号执行「${actionLabel}」。`);
    }
  }

  // ---------------------------------------------------------------------------
  // 部门与分支总闸（M01）
  // ---------------------------------------------------------------------------

  private hydrateDepartment(row: DepartmentRow): DepartmentDto {
    const memberCount = (
      this.db
        .prepare("SELECT COUNT(DISTINCT user_id) AS c FROM memberships WHERE department_id = ? AND status = 'active'")
        .get(row.id) as { c: number }
    ).c;
    const agentCount = (
      this.db
        .prepare(
          `SELECT COUNT(*) AS c
             FROM agents a
             JOIN memberships m ON m.id = a.membership_id
            WHERE m.department_id = ? AND a.status = 'active' AND m.status = 'active'`,
        )
        .get(row.id) as { c: number }
    ).c;
    const activeTokenCount = (
      this.db
        .prepare(
          `SELECT COUNT(*) AS c
             FROM machines mc
             JOIN agents a ON a.id = mc.agent_id
             JOIN memberships m ON m.id = a.membership_id
            WHERE m.department_id = ? AND mc.revoked_at IS NULL AND a.status = 'active'`,
        )
        .get(row.id) as { c: number }
    ).c;
    const projectCount = (
      this.db
        .prepare('SELECT COUNT(*) AS c FROM projects WHERE department_id = ? AND archived_at IS NULL')
        .get(row.id) as { c: number }
    ).c;

    return {
      id: row.id,
      name: row.name,
      description: row.description,
      status: row.status,
      version: row.version,
      memberCount,
      agentCount,
      activeTokenCount,
      projectCount,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      disabledAt: row.disabled_at,
    };
  }

  listDepartments(viewerUserId: number): DepartmentDto[] {
    const viewer = this.policy.requireActiveUser(viewerUserId);
    let rows: DepartmentRow[];
    if (viewer.role === 'boss' || viewer.role === 'sysadmin') {
      rows = this.db.prepare('SELECT * FROM departments ORDER BY id ASC').all() as DepartmentRow[];
    } else {
      // 普通员工与部门负责人：仅看所有活跃部门及自己曾任职部门的基本结构
      rows = this.db
        .prepare(
          `SELECT DISTINCT d.*
             FROM departments d
             LEFT JOIN memberships m ON m.department_id = d.id AND m.user_id = ?
            WHERE d.status = 'active' OR m.id IS NOT NULL
            ORDER BY d.id ASC`,
        )
        .all(viewer.id) as DepartmentRow[];
    }
    return rows.map((r) => this.hydrateDepartment(r));
  }

  createDepartment(
    actorUser: UserRow,
    input: { name: string; description?: string },
    auditActor: Actor = {
      kind: 'user',
      userId: actorUser.id,
      username: actorUser.username,
      displayName: actorUser.display_name,
      role: actorUser.role,
      isBuiltinAdmin: actorUser.is_builtin_admin === 1,
      mustChangePassword: actorUser.must_change_password === 1,
    },
    ctx?: AuditContext,
  ): DepartmentDto {
    this.policy.requireAdminOrBoss(actorUser, '新建部门');
    const name = (input.name ?? '').trim();
    const description = (input.description ?? '').trim();
    if (!name || name.length > 60) throw invalid('部门名称不能为空且不超过 60 个字符。');
    if (description.length > 300) throw invalid('部门简介不能超过 300 个字符。');

    const now = this.clock.now();
    let id = 0;
    try {
      const res = this.db
        .prepare(
          `INSERT INTO departments(name, description, status, version, created_at, updated_at)
           VALUES (?, ?, 'active', 1, ?, ?)`,
        )
        .run(name, description, now, now);
      id = Number(res.lastInsertRowid);
    } catch (e: unknown) {
      if (String(e).includes('UNIQUE')) throw conflict(`部门「${name}」已存在。`, '请更换部门名称。');
      throw e;
    }

    const row = this.policy.getDepartment(id)!;
    this.audit.record({
      actor: auditActor,
      action: 'dept.create',
      targetType: 'department',
      targetId: id,
      departmentId: id,
      after: { id, name, description, status: 'active' },
      detail: `新建部门「${name}」`,
      ctx,
    });
    if (!ctx?.changeSetId) {
      this.notifier.emit({ type: 'org' });
      this.audit.emitChanged({ departmentId: id, actorUserId: actorUser.id });
    }
    return this.hydrateDepartment(row);
  }

  updateDepartment(
    actorUser: UserRow,
    deptId: number,
    input: { name?: string; description?: string },
    auditActor?: Actor,
    ctx?: AuditContext,
  ): DepartmentDto {
    this.policy.requireAdminOrBoss(actorUser, '编辑部门');
    const prev = this.policy.getDepartment(deptId);
    if (!prev) throw notFound('部门不存在。');

    const name = input.name !== undefined ? input.name.trim() : prev.name;
    const description = input.description !== undefined ? input.description.trim() : prev.description;
    if (!name || name.length > 60) throw invalid('部门名称不能为空且不超过 60 个字符。');
    if (description.length > 300) throw invalid('部门简介不能超过 300 个字符。');

    const now = this.clock.now();
    try {
      this.db
        .prepare('UPDATE departments SET name = ?, description = ?, version = version + 1, updated_at = ? WHERE id = ?')
        .run(name, description, now, deptId);
    } catch (e: unknown) {
      if (String(e).includes('UNIQUE')) throw conflict(`部门「${name}」已存在。`, '请更换部门名称。');
      throw e;
    }

    const next = this.policy.getDepartment(deptId)!;
    this.audit.record({
      actor: auditActor ?? {
        kind: 'user',
        userId: actorUser.id,
        username: actorUser.username,
        displayName: actorUser.display_name,
        role: actorUser.role,
        isBuiltinAdmin: actorUser.is_builtin_admin === 1,
        mustChangePassword: actorUser.must_change_password === 1,
      },
      action: 'dept.update',
      targetType: 'department',
      targetId: deptId,
      departmentId: deptId,
      before: { name: prev.name, description: prev.description },
      after: { name: next.name, description: next.description },
      detail: `修改部门「${next.name}」信息`,
      ctx,
    });
    if (!ctx?.changeSetId) {
      this.notifier.emit({ type: 'org' });
      this.audit.emitChanged({ departmentId: deptId, actorUserId: actorUser.id });
    }
    return this.hydrateDepartment(next);
  }

  /**
   * 停用部门分支（B4 分支总闸）：
   * - 立即封禁该部门全部绑定 Agent 的全入口（MCP / /listen / 代办）；
   * - 同时阻断其他 Agent（含总大脑）在该部门归属项目中的写入（人类保留查看）；
   * - 事务提交后立刻唤醒所有受影响等待者，让挂起中的 wait_for_messages / /listen 立即终止。
   */
  disableDepartment(actorUser: UserRow, deptId: number, auditActor?: Actor, ctx?: AuditContext): DepartmentDto {
    this.policy.requireAdminOrBoss(actorUser, '停用部门分支');
    const prev = this.policy.getDepartment(deptId);
    if (!prev) throw notFound('部门不存在。');
    if (prev.status === 'disabled') return this.hydrateDepartment(prev);

    const now = this.clock.now();
    const affectedAgentIds: number[] = [];
    const affectedRoomIds: number[] = [];

    const runWork = () => {
      this.db
        .prepare("UPDATE departments SET status = 'disabled', disabled_at = ?, version = version + 1, updated_at = ? WHERE id = ?")
        .run(now, now, deptId);

      const agents = this.db
        .prepare(
          `SELECT a.id FROM agents a
             JOIN memberships m ON m.id = a.membership_id
            WHERE m.department_id = ?`,
        )
        .all(deptId) as { id: number }[];
      for (const a of agents) affectedAgentIds.push(a.id);

      // 清理该部门 Agent 的活跃监听密钥，迫使其立即失效（恢复后必须重用 Bearer 鉴权）
      if (affectedAgentIds.length > 0) {
        const placeholders = affectedAgentIds.map(() => '?').join(',');
        this.db
          .prepare(
            `UPDATE participants SET listen_key = NULL, listen_key_expires_at = NULL
              WHERE agent_id IN (${placeholders})`,
          )
          .run(...affectedAgentIds);
        this.db
          .prepare(
            `UPDATE agent_listeners SET listen_key = NULL, listen_key_expires_at = NULL
              WHERE agent_id IN (${placeholders})`,
          )
          .run(...affectedAgentIds);
      }

      const rooms = this.db
        .prepare(
          `SELECT r.id FROM rooms r
             JOIN projects p ON p.id = r.project_id
            WHERE p.department_id = ?`,
        )
        .all(deptId) as { id: number }[];
      for (const r of rooms) affectedRoomIds.push(r.id);

      this.audit.record({
        actor: auditActor ?? {
          kind: 'user',
          userId: actorUser.id,
          username: actorUser.username,
          displayName: actorUser.display_name,
          role: actorUser.role,
          isBuiltinAdmin: actorUser.is_builtin_admin === 1,
          mustChangePassword: actorUser.must_change_password === 1,
        },
        action: 'dept.disable',
        targetType: 'department',
        targetId: deptId,
        departmentId: deptId,
        before: { status: prev.status },
        after: { status: 'disabled', blockedAgents: affectedAgentIds.length },
        detail: `停用部门分支「${prev.name}」，封禁该分支 ${affectedAgentIds.length} 个 Agent 全入口并禁止其他 Agent 在该部门项目写入`,
        ctx,
      });
    };

    if (ctx?.changeSetId) runWork();
    else this.db.transaction(runWork)();

    const postCommit = () => {
      for (const aid of affectedAgentIds) this.notifier.wakeAgent(aid);
      for (const rid of affectedRoomIds) this.notifier.wakeRoom(rid);
      this.notifier.emit({ type: 'org' });
      this.notifier.emit({ type: 'agents', departmentId: deptId });
      this.notifier.emit({ type: 'authz_changed' });
      this.audit.emitChanged({ departmentId: deptId, actorUserId: actorUser.id });
      this.codeDeckRevocationHooks?.revokeDepartmentMembers(deptId, 'department_disabled');
    };
    if (!ctx?.changeSetId) postCommit();

    return this.hydrateDepartment(this.policy.getDepartment(deptId)!);
  }

  /** 恢复部门分支（H1/B4：仅老板可执行） */
  enableDepartment(actorUser: UserRow, deptId: number, auditActor?: Actor, ctx?: AuditContext): DepartmentDto {
    this.policy.requireBoss(actorUser, '恢复部门分支');
    const prev = this.policy.getDepartment(deptId);
    if (!prev) throw notFound('部门不存在。');
    if (prev.status === 'active') return this.hydrateDepartment(prev);

    const now = this.clock.now();
    this.db
      .prepare("UPDATE departments SET status = 'active', disabled_at = NULL, version = version + 1, updated_at = ? WHERE id = ?")
      .run(now, deptId);

    this.audit.record({
      actor: auditActor ?? {
        kind: 'user',
        userId: actorUser.id,
        username: actorUser.username,
        displayName: actorUser.display_name,
        role: actorUser.role,
        isBuiltinAdmin: actorUser.is_builtin_admin === 1,
        mustChangePassword: actorUser.must_change_password === 1,
      },
      action: 'dept.enable',
      targetType: 'department',
      targetId: deptId,
      departmentId: deptId,
      before: { status: prev.status },
      after: { status: 'active' },
      detail: `恢复部门分支「${prev.name}」`,
      ctx,
    });
    if (!ctx?.changeSetId) {
      this.notifier.emit({ type: 'org' });
      this.notifier.emit({ type: 'agents', departmentId: deptId });
      this.notifier.emit({ type: 'authz_changed' });
      this.audit.emitChanged({ departmentId: deptId, actorUserId: actorUser.id });
    }
    return this.hydrateDepartment(this.policy.getDepartment(deptId)!);
  }

  // ---------------------------------------------------------------------------
  // 任职与业务范围（M01）
  // ---------------------------------------------------------------------------

  hydrateMembershipsForUsers(userIds: number[]): Map<number, MembershipDto[]> {
    const map = new Map<number, MembershipDto[]>();
    if (userIds.length === 0) return map;

    const rows = this.db
      .prepare(
        `SELECT m.*,
                u.display_name AS user_display_name,
                u.username AS username,
                d.name AS department_name,
                d.status AS department_status
           FROM memberships m
           JOIN users u ON u.id = m.user_id
           JOIN departments d ON d.id = m.department_id
          WHERE m.user_id IN (${userIds.map(() => '?').join(',')})
          ORDER BY CASE WHEN m.status = 'active' THEN 0 ELSE 1 END, m.id ASC`,
      )
      .all(...userIds) as (MembershipRow & {
      user_display_name: string;
      username: string;
      department_name: string;
      department_status: 'active' | 'disabled';
    })[];

    const mIds = rows.map((r) => r.id);
    const scopeMap = new Map<number, MembershipScopeDto[]>();
    if (mIds.length > 0) {
      const scopeRows = this.db
        .prepare(`SELECT * FROM membership_scopes WHERE membership_id IN (${mIds.map(() => '?').join(',')}) ORDER BY id ASC`)
        .all(...mIds) as MembershipScopeRow[];
      for (const s of scopeRows) {
        const list = scopeMap.get(s.membership_id) ?? [];
        list.push({
          id: s.id,
          membershipId: s.membership_id,
          dimension: s.dimension,
          value: s.value,
          createdAt: s.created_at,
        });
        scopeMap.set(s.membership_id, list);
      }
    }

    for (const r of rows) {
      const list = map.get(r.user_id) ?? [];
      list.push({
        id: r.id,
        userId: r.user_id,
        userDisplayName: r.user_display_name,
        username: r.username,
        departmentId: r.department_id,
        departmentName: r.department_name,
        departmentStatus: r.department_status,
        positionTitle: r.position_title,
        isDeptHead: r.is_dept_head === 1,
        status: r.status,
        scopes: scopeMap.get(r.id) ?? [],
        startedAt: r.started_at,
        endedAt: r.ended_at,
      });
      map.set(r.user_id, list);
    }
    return map;
  }

  hydrateUser(row: UserRow): UserDto {
    const memberships = this.hydrateMembershipsForUsers([row.id]).get(row.id) ?? [];
    return {
      id: row.id,
      username: row.username,
      displayName: row.display_name,
      role: row.role,
      status: row.status,
      mustChangePassword: row.must_change_password === 1,
      isBuiltinAdmin: row.is_builtin_admin === 1,
      version: row.version,
      memberships,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      disabledAt: row.disabled_at,
    };
  }

  listUsers(viewerUserId: number): UserDto[] {
    const viewer = this.policy.requireActiveUser(viewerUserId);
    let rows: UserRow[];
    if (viewer.role === 'boss' || viewer.role === 'sysadmin') {
      rows = this.db.prepare('SELECT * FROM users ORDER BY id ASC').all() as UserRow[];
    } else {
      // 部门负责人看本部门成员 + 本人；普通员工仅看本人
      const headDeptIds = this.policy.listHeadDepartmentIds(viewer.id);
      if (headDeptIds.length > 0) {
        rows = this.db
          .prepare(
            `SELECT DISTINCT u.*
               FROM users u
               LEFT JOIN memberships m ON m.user_id = u.id AND m.status = 'active'
              WHERE u.id = ? OR m.department_id IN (${headDeptIds.map(() => '?').join(',')})
              ORDER BY u.id ASC`,
          )
          .all(viewer.id, ...headDeptIds) as UserRow[];
      } else {
        rows = [viewer];
      }
    }
    const mMap = this.hydrateMembershipsForUsers(rows.map((r) => r.id));
    return rows.map((row) => ({
      id: row.id,
      username: row.username,
      displayName: row.display_name,
      role: row.role,
      status: row.status,
      mustChangePassword: row.must_change_password === 1,
      isBuiltinAdmin: row.is_builtin_admin === 1,
      version: row.version,
      memberships: mMap.get(row.id) ?? [],
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      disabledAt: row.disabled_at,
    }));
  }

  /** 创建员工账号，强制服务端随机生成初始密码并仅返回一次（H3） */
  createUser(
    actorUser: UserRow,
    input: { username: string; displayName: string; role?: UserRole },
    auditActor?: Actor,
    ctx?: AuditContext,
  ): { user: UserDto; initialPassword: string } {
    this.policy.requireAdminOrBoss(actorUser, '新建员工账号');
    const username = (input.username ?? '').trim();
    const displayName = (input.displayName ?? '').trim();
    const role: UserRole = input.role ?? 'employee';

    if (!USERNAME_RE.test(username)) {
      throw invalid('登录名仅支持 2–40 位字母、数字、点、下划线或连字符。');
    }
    if (!displayName || displayName.length > 60) {
      throw invalid('员工姓名不能为空且不超过 60 个字符。');
    }
    if (!VALID_ROLES.has(role)) {
      throw invalid(`无效的系统角色：${String(role)}`);
    }
    // B3：sysadmin 不可创建 boss 或 sysadmin 账号
    if (actorUser.role === 'sysadmin' && role !== 'employee') {
      throw forbidden('系统管理员仅可创建普通员工账号，老板或管理员账号须由老板创建。');
    }

    const initialPassword = generateInitialPassword();
    const passwordHash = hashPasswordSync(initialPassword);
    const now = this.clock.now();
    let id = 0;

    try {
      const res = this.db
        .prepare(
          `INSERT INTO users(username, display_name, password_hash, role, status, must_change_password, is_builtin_admin, version, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'active', 1, 0, 1, ?, ?)`,
        )
        .run(username, displayName, passwordHash, role, now, now);
      id = Number(res.lastInsertRowid);
    } catch (e: unknown) {
      if (String(e).includes('UNIQUE')) throw conflict(`登录名「${username}」已被占用。`, '请更换登录名。');
      throw e;
    }

    const row = this.policy.getUser(id)!;
    this.audit.record({
      actor: auditActor ?? {
        kind: 'user',
        userId: actorUser.id,
        username: actorUser.username,
        displayName: actorUser.display_name,
        role: actorUser.role,
        isBuiltinAdmin: actorUser.is_builtin_admin === 1,
        mustChangePassword: actorUser.must_change_password === 1,
      },
      action: 'user.create',
      targetType: 'user',
      targetId: id,
      after: { id, username, displayName, role, status: 'active', mustChangePassword: true },
      detail: `新建账号「${displayName}（${username}）」，角色：${role}`,
      ctx,
    });
    if (!ctx?.changeSetId) {
      this.notifier.emit({ type: 'org' });
      this.audit.emitChanged({ actorUserId: actorUser.id });
    }
    return { user: this.hydrateUser(row), initialPassword };
  }

  /**
   * 原子更新员工资料与/或角色（Codex #13）：
   * 先完整校验目标存在性、空补丁与所有字段权限，再在单事务内一次性落库，杜绝部分提交或不存在 ID 回退。
   */
  updateUserAtomic(
    actorUser: UserRow,
    userId: number,
    input: { displayName?: string; role?: UserRole },
  ): UserDto {
    if (input.displayName === undefined && input.role === undefined) {
      throw invalid('请至少提供一项待修改字段（displayName 或 role）。');
    }
    const target = this.policy.getUser(userId);
    if (!target) throw notFound('员工账号不存在。');

    if (input.displayName !== undefined) {
      this.policy.requireAdminOrBoss(actorUser, '修改员工资料');
      this.assertNotSysadminTouchingPrivileged(actorUser, target, '修改员工资料');
      const cleanName = input.displayName.trim();
      if (!cleanName || cleanName.length > 60) throw invalid('员工姓名不能为空且不超过 60 个字符。');
    }
    if (input.role !== undefined) {
      this.policy.requireBoss(actorUser, '修改系统角色');
      if (!VALID_ROLES.has(input.role)) throw invalid(`无效的系统角色：${String(input.role)}`);
      if (target.is_builtin_admin === 1 && input.role !== 'boss') {
        throw forbidden('内置管理员账号不能降级，若不再使用请直接安全停用内置管理员。');
      }
      if (target.role === 'boss' && input.role !== 'boss' && this.countActiveLoginableBosses(target.id) < 1) {
        throw conflict('必须至少保留一名活跃且已完成改密的老板账号，拒绝降级。', '请先创建并启用另一名老板账号且完成改密。');
      }
    }

    const revokedAgentIds: number[] = [];
    this.db.transaction(() => {
      if (input.displayName !== undefined) {
        const cleanName = input.displayName.trim();
        const now = this.clock.now();
        this.db
          .prepare('UPDATE users SET display_name = ?, version = version + 1, updated_at = ? WHERE id = ?')
          .run(cleanName, now, userId);
        this.audit.record({
          actor: {
            kind: 'user',
            userId: actorUser.id,
            username: actorUser.username,
            displayName: actorUser.display_name,
            role: actorUser.role,
            isBuiltinAdmin: actorUser.is_builtin_admin === 1,
            mustChangePassword: actorUser.must_change_password === 1,
          },
          action: 'user.update_profile',
          targetType: 'user',
          targetId: userId,
          before: { displayName: target.display_name },
          after: { displayName: cleanName },
          detail: `修改员工「${target.username}」姓名为「${cleanName}」`,
        });
      }
      if (input.role !== undefined && input.role !== target.role) {
        const now = this.clock.now();
        if (target.role === 'boss' && input.role !== 'boss') {
          const brains = this.db.prepare('SELECT id FROM agents WHERE user_id = ? AND is_brain = 1').all(userId) as { id: number }[];
          for (const b of brains) {
            revokedAgentIds.push(b.id);
            this.db
              .prepare("UPDATE agents SET is_brain = 0, status = 'disabled', version = version + 1, updated_at = ? WHERE id = ?")
              .run(now, b.id);
            this.db.prepare('UPDATE machines SET revoked_at = ? WHERE agent_id = ? AND revoked_at IS NULL').run(now, b.id);
            this.db.prepare('UPDATE participants SET listen_key = NULL, listen_key_expires_at = NULL WHERE agent_id = ?').run(b.id);
            this.db.prepare('DELETE FROM agent_listeners WHERE agent_id = ?').run(b.id);
          }
        }
        this.db
          .prepare('UPDATE users SET role = ?, version = version + 1, updated_at = ? WHERE id = ?')
          .run(input.role, now, userId);
        this.audit.record({
          actor: {
            kind: 'user',
            userId: actorUser.id,
            username: actorUser.username,
            displayName: actorUser.display_name,
            role: actorUser.role,
            isBuiltinAdmin: actorUser.is_builtin_admin === 1,
            mustChangePassword: actorUser.must_change_password === 1,
          },
          action: 'user.update_role',
          targetType: 'user',
          targetId: userId,
          before: { role: target.role },
          after: { role: input.role },
          detail: `将员工「${target.username}」角色从 ${target.role} 调整为 ${input.role}`,
        });
      }
    })();

    for (const aid of revokedAgentIds) this.notifier.wakeAgent(aid);
    this.notifier.emit({ type: 'org' });
    if (input.role !== undefined) {
      this.notifier.emit({ type: 'authz_changed', userIds: [userId] });
      if (input.role !== target.role) {
        this.codeDeckRevocationHooks?.revokeUsers([userId], 'user_role_changed');
      }
    }
    this.audit.emitChanged({ actorUserId: actorUser.id });
    return this.hydrateUser(this.policy.getUser(userId)!);
  }

  updateUserProfile(
    actorUser: UserRow,
    userId: number,
    input: { displayName: string },
    auditActor?: Actor,
    ctx?: AuditContext,
  ): UserDto {
    this.policy.requireAdminOrBoss(actorUser, '修改员工资料');
    const target = this.policy.getUser(userId);
    if (!target) throw notFound('员工账号不存在。');
    this.assertNotSysadminTouchingPrivileged(actorUser, target, '修改员工资料');

    const displayName = (input.displayName ?? '').trim();
    if (!displayName || displayName.length > 60) throw invalid('员工姓名不能为空且不超过 60 个字符。');

    const now = this.clock.now();
    this.db
      .prepare('UPDATE users SET display_name = ?, version = version + 1, updated_at = ? WHERE id = ?')
      .run(displayName, now, userId);

    this.audit.record({
      actor: auditActor ?? {
        kind: 'user',
        userId: actorUser.id,
        username: actorUser.username,
        displayName: actorUser.display_name,
        role: actorUser.role,
        isBuiltinAdmin: actorUser.is_builtin_admin === 1,
        mustChangePassword: actorUser.must_change_password === 1,
      },
      action: 'user.update_profile',
      targetType: 'user',
      targetId: userId,
      before: { displayName: target.display_name },
      after: { displayName },
      detail: `修改员工「${target.username}」姓名为「${displayName}」`,
      ctx,
    });
    if (!ctx?.changeSetId) {
      this.notifier.emit({ type: 'org' });
      this.audit.emitChanged({ actorUserId: actorUser.id });
    }
    return this.hydrateUser(this.policy.getUser(userId)!);
  }

  /** 修改员工系统角色（仅老板可操作，受最后活跃老板不变量保护） */
  updateUserRole(
    actorUser: UserRow,
    userId: number,
    newRole: UserRole,
    auditActor?: Actor,
    ctx?: AuditContext,
  ): UserDto {
    this.policy.requireBoss(actorUser, '修改系统角色');
    if (!VALID_ROLES.has(newRole)) throw invalid(`无效的系统角色：${String(newRole)}`);
    const target = this.policy.getUser(userId);
    if (!target) throw notFound('员工账号不存在。');
    if (target.is_builtin_admin === 1 && newRole !== 'boss') {
      throw forbidden('内置管理员账号不能降级，若不再使用请直接安全停用内置管理员。');
    }
    if (target.role === newRole) return this.hydrateUser(target);

    // H2：保护最后一个活跃且已完成改密的老板账号
    if (target.role === 'boss' && newRole !== 'boss') {
      if (this.countActiveLoginableBosses(target.id) < 1) {
        throw conflict('必须至少保留一名活跃且已完成改密的老板账号，拒绝降级。', '请先创建并启用另一名老板账号且完成改密。');
      }
    }

    const now = this.clock.now();
    const revokedAgentIds: number[] = [];

    const runWork = () => {
      // 若原老板降级为非老板，先将其名下总大脑身份停用并撤销令牌（避免违反数据库触发器）
      if (target.role === 'boss' && newRole !== 'boss') {
        const brains = this.db
          .prepare('SELECT id FROM agents WHERE user_id = ? AND is_brain = 1')
          .all(userId) as { id: number }[];
        for (const b of brains) {
          revokedAgentIds.push(b.id);
          this.db
            .prepare("UPDATE agents SET is_brain = 0, status = 'disabled', version = version + 1, updated_at = ? WHERE id = ?")
            .run(now, b.id);
          this.db
            .prepare('UPDATE machines SET revoked_at = ? WHERE agent_id = ? AND revoked_at IS NULL')
            .run(now, b.id);
          this.db
            .prepare('UPDATE participants SET listen_key = NULL, listen_key_expires_at = NULL WHERE agent_id = ?')
            .run(b.id);
          this.db.prepare('DELETE FROM agent_listeners WHERE agent_id = ?').run(b.id);
        }
      }

      this.db
        .prepare('UPDATE users SET role = ?, version = version + 1, updated_at = ? WHERE id = ?')
        .run(newRole, now, userId);

      this.audit.record({
        actor: auditActor ?? {
          kind: 'user',
          userId: actorUser.id,
          username: actorUser.username,
          displayName: actorUser.display_name,
          role: actorUser.role,
          isBuiltinAdmin: actorUser.is_builtin_admin === 1,
          mustChangePassword: actorUser.must_change_password === 1,
        },
        action: 'user.update_role',
        targetType: 'user',
        targetId: userId,
        before: { role: target.role },
        after: { role: newRole },
        detail: `将员工「${target.display_name}（${target.username}）」角色从 ${target.role} 调整为 ${newRole}`,
        ctx,
      });
    };

    if (ctx?.changeSetId) runWork();
    else this.db.transaction(runWork)();

    if (!ctx?.changeSetId) {
      for (const aid of revokedAgentIds) this.notifier.wakeAgent(aid);
      this.notifier.emit({ type: 'org' });
      this.notifier.emit({ type: 'authz_changed', userIds: [userId] });
      this.audit.emitChanged({ actorUserId: actorUser.id });
      this.codeDeckRevocationHooks?.revokeUsers([userId], 'user_role_changed');
    }
    return this.hydrateUser(this.policy.getUser(userId)!);
  }

  /**
   * 停用员工账号（含安全停用内置 admin）：
   * - 禁止停用自己；保护最后活跃可登录老板；
   * - 同事务销毁全部会话、永久撤销该账号所有 Agent 令牌、作废其待批变更单；
   * - 若停用内置 admin，同事务永久撤销全部旧兼容令牌（is_legacy = 1）。
   */
  disableUser(actorUser: UserRow, userId: number, auditActor?: Actor, ctx?: AuditContext): UserDto {
    this.policy.requireAdminOrBoss(actorUser, '停用员工账号');
    const target = this.policy.getUser(userId);
    if (!target) throw notFound('员工账号不存在。');
    if (target.id === actorUser.id) throw forbidden('不能停用当前正在使用的自身账号。');
    this.assertNotSysadminTouchingPrivileged(actorUser, target, '停用账号');

    if (target.is_builtin_admin === 1 && actorUser.role !== 'boss') {
      throw forbidden('仅老板可安全停用内置管理员账号。');
    }
    if (target.status === 'disabled') return this.hydrateUser(target);

    if (target.role === 'boss') {
      if (this.countActiveLoginableBosses(target.id) < 1) {
        throw conflict(
          '必须至少保留一名活跃且已完成改密的老板账号，拒绝停用。',
          '请先新建另一名老板账号并完成首次改密登录。',
        );
      }
    }

    const now = this.clock.now();
    const revokedAgentIds: number[] = [];
    const revokedLegacyTokenIds: number[] = [];

    const runWork = () => {
      this.db
        .prepare("UPDATE users SET status = 'disabled', disabled_at = ?, version = version + 1, updated_at = ? WHERE id = ?")
        .run(now, now, userId);

      // 销毁该账号所有 Web 会话
      this.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);

      // 永久撤销该账号下所有 Agent 的全部令牌，并清理监听密钥
      const agents = this.db.prepare('SELECT id FROM agents WHERE user_id = ?').all(userId) as { id: number }[];
      for (const a of agents) {
        revokedAgentIds.push(a.id);
        this.db.prepare('UPDATE machines SET revoked_at = ? WHERE agent_id = ? AND revoked_at IS NULL').run(now, a.id);
        this.db.prepare('UPDATE participants SET listen_key = NULL, listen_key_expires_at = NULL WHERE agent_id = ?').run(a.id);
        this.db.prepare('DELETE FROM agent_listeners WHERE agent_id = ?').run(a.id);
      }

      // 若为内置 admin，永久撤销全部 is_legacy = 1 旧令牌（B2）
      if (target.is_builtin_admin === 1) {
        const legacyTokens = this.db
          .prepare('SELECT id FROM machines WHERE is_legacy = 1 AND revoked_at IS NULL')
          .all() as { id: number }[];
        for (const t of legacyTokens) revokedLegacyTokenIds.push(t.id);
        this.db.prepare('UPDATE machines SET revoked_at = ? WHERE is_legacy = 1 AND revoked_at IS NULL').run(now);
        this.db
          .prepare(
            `UPDATE participants SET listen_key = NULL, listen_key_expires_at = NULL
              WHERE agent_id IS NULL OR listen_token_id IN (SELECT id FROM machines WHERE is_legacy = 1)`,
          )
          .run();
      }

      // 作废该账号名下待批变更单
      this.db
        .prepare(
          `UPDATE change_sets
              SET status = 'rejected', reject_reason = '所属账号已停用，变更单自动作废', updated_at = ?
            WHERE owner_user_id = ? AND status = 'pending'`,
        )
        .run(now, userId);

      this.audit.record({
        actor: auditActor ?? {
          kind: 'user',
          userId: actorUser.id,
          username: actorUser.username,
          displayName: actorUser.display_name,
          role: actorUser.role,
          isBuiltinAdmin: actorUser.is_builtin_admin === 1,
          mustChangePassword: actorUser.must_change_password === 1,
        },
        action: target.is_builtin_admin === 1 ? 'system.disable_builtin_admin' : 'user.disable',
        targetType: 'user',
        targetId: userId,
        before: { status: target.status },
        after: {
          status: 'disabled',
          revokedAgents: revokedAgentIds.length,
          revokedLegacyTokens: revokedLegacyTokenIds.length,
        },
        detail:
          target.is_builtin_admin === 1
            ? `安全停用内置 admin，并永久撤销 ${revokedLegacyTokenIds.length} 个旧兼容令牌`
            : `停用账号「${target.display_name}（${target.username}）」，撤销其全部会话与 Agent 令牌`,
        ctx,
      });
    };

    if (ctx?.changeSetId) runWork();
    else this.db.transaction(runWork)();

    if (!ctx?.changeSetId) {
      for (const aid of revokedAgentIds) this.notifier.wakeAgent(aid);
      for (const tid of revokedLegacyTokenIds) this.notifier.wakeToken(tid);
      this.notifier.disconnectUser(userId);
      this.notifier.emit({ type: 'org' });
      this.notifier.emit({ type: 'agents', userId });
      this.notifier.emit({ type: 'authz_changed', userIds: [userId] });
      this.audit.emitChanged({ actorUserId: actorUser.id });
      this.codeDeckRevocationHooks?.revokeUsers([userId], 'user_disabled');
    }
    return this.hydrateUser(this.policy.getUser(userId)!);
  }

  /** 恢复已停用员工账号（B4：绝不复活已撤销的旧令牌或旧会话） */
  enableUser(actorUser: UserRow, userId: number, auditActor?: Actor, ctx?: AuditContext): UserDto {
    this.policy.requireAdminOrBoss(actorUser, '恢复员工账号');
    const target = this.policy.getUser(userId);
    if (!target) throw notFound('员工账号不存在。');
    this.assertNotSysadminTouchingPrivileged(actorUser, target, '恢复账号');
    if (target.is_builtin_admin === 1) {
      throw forbidden('内置管理员账号停用后不允许恢复，请使用正式老板账号管理。');
    }
    if (target.status === 'active') return this.hydrateUser(target);

    const now = this.clock.now();
    this.db
      .prepare("UPDATE users SET status = 'active', disabled_at = NULL, version = version + 1, updated_at = ? WHERE id = ?")
      .run(now, userId);

    this.audit.record({
      actor: auditActor ?? {
        kind: 'user',
        userId: actorUser.id,
        username: actorUser.username,
        displayName: actorUser.display_name,
        role: actorUser.role,
        isBuiltinAdmin: actorUser.is_builtin_admin === 1,
        mustChangePassword: actorUser.must_change_password === 1,
      },
      action: 'user.enable',
      targetType: 'user',
      targetId: userId,
      before: { status: target.status },
      after: { status: 'active' },
      detail: `恢复员工账号「${target.display_name}（${target.username}）」（旧令牌保持永久撤销，需重新签发）`,
      ctx,
    });
    if (!ctx?.changeSetId) {
      this.notifier.emit({ type: 'org' });
      this.notifier.emit({ type: 'authz_changed', userIds: [userId] });
      this.audit.emitChanged({ actorUserId: actorUser.id });
    }
    return this.hydrateUser(this.policy.getUser(userId)!);
  }

  /**
   * 分级重置密码（纯人工操作，禁止 AI 代办）：
   * - 管理员禁止重置自己、老板、其他管理员及敏感项目成员密码；
   * - 重置后立即置 must_change_password = 1、销毁全部会话、断开 SSE、作废待批变更单并唤醒阻断其既有 Agent。
   */
  async resetUserPassword(actorUser: UserRow, userId: number): Promise<{ user: UserDto; initialPassword: string }> {
    const target = this.policy.getUser(userId);
    if (!target) throw notFound('员工账号不存在。');
    const check = this.policy.canResetPassword(actorUser, target);
    if (!check.allowed) throw forbidden(check.reason ?? '无权重置该员工密码。');

    const initialPassword = generateInitialPassword();
    const passwordHash = await hashPassword(initialPassword);
    const now = this.clock.now();
    const agentIds = (
      this.db.prepare('SELECT id FROM agents WHERE user_id = ?').all(userId) as { id: number }[]
    ).map((r) => r.id);

    this.db.transaction(() => {
      this.db
        .prepare(
          'UPDATE users SET password_hash = ?, must_change_password = 1, version = version + 1, updated_at = ? WHERE id = ?',
        )
        .run(passwordHash, now, userId);
      this.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
      // 重置密码后废除该员工全部 Agent 现有监听密钥，防止改密恢复后旧监听密钥复活
      if (agentIds.length > 0) {
        const placeholders = agentIds.map(() => '?').join(',');
        this.db
          .prepare(`UPDATE participants SET listen_key = NULL, listen_key_expires_at = NULL WHERE agent_id IN (${placeholders})`)
          .run(...agentIds);
        this.db
          .prepare(`UPDATE agent_listeners SET listen_key = NULL, listen_key_expires_at = NULL WHERE agent_id IN (${placeholders})`)
          .run(...agentIds);
      }
      this.db
        .prepare(
          `UPDATE change_sets
              SET status = 'rejected', reject_reason = '所属员工密码已被重置，待批变更单自动作废', updated_at = ?
            WHERE owner_user_id = ? AND status = 'pending'`,
        )
        .run(now, userId);

      this.audit.record({
        actor: {
          kind: 'user',
          userId: actorUser.id,
          username: actorUser.username,
          displayName: actorUser.display_name,
          role: actorUser.role,
          isBuiltinAdmin: actorUser.is_builtin_admin === 1,
          mustChangePassword: actorUser.must_change_password === 1,
        },
        action: 'user.reset_password',
        targetType: 'user',
        targetId: userId,
        after: { mustChangePassword: true },
        detail: `重置员工「${target.display_name}（${target.username}）」密码，已踢出旧会话并暂停其 Agent 访问直至本人完成改密`,
      });
    })();

    for (const aid of agentIds) this.notifier.wakeAgent(aid);
    this.notifier.disconnectUser(userId);
    this.notifier.emit({ type: 'org' });
    this.notifier.emit({ type: 'authz_changed', userIds: [userId] });
    this.audit.emitChanged({ actorUserId: actorUser.id });
    this.codeDeckRevocationHooks?.revokeUsers([userId], 'password_reset');

    return { user: this.hydrateUser(this.policy.getUser(userId)!), initialPassword };
  }

  /** 员工自助修改密码（H2：校验原密码、更新哈希、清 must_change_password、清空全部旧会话并轮换新会话） */
  async changeOwnPassword(
    userId: number,
    oldPassword: string,
    newPassword: string,
  ): Promise<{ user: UserDto }> {
    const user = this.policy.requireActiveUser(userId);
    if (!oldPassword || !newPassword) throw invalid('原密码与新密码不能为空。');
    if (newPassword.length < 8 || newPassword.length > 128) {
      throw invalid('新密码长度须在 8–128 个字符之间。');
    }
    if (oldPassword === newPassword) {
      throw invalid('新密码不能与原密码相同。');
    }
    const ok = await verifyPassword(oldPassword, user.password_hash);
    if (!ok) throw invalid('原密码不正确。');

    const newHash = await hashPassword(newPassword);
    const now = this.clock.now();
    this.db.transaction(() => {
      this.db
        .prepare(
          'UPDATE users SET password_hash = ?, must_change_password = 0, version = version + 1, updated_at = ? WHERE id = ?',
        )
        .run(newHash, now, userId);
      // 清除所有历史会话，调用方随后签发新会话并下发新 Cookie
      this.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
      this.audit.record({
        actor: {
          kind: 'user',
          userId: user.id,
          username: user.username,
          displayName: user.display_name,
          role: user.role,
          isBuiltinAdmin: user.is_builtin_admin === 1,
          mustChangePassword: false,
        },
        action: 'auth.password_changed',
        targetType: 'user',
        targetId: userId,
        after: { mustChangePassword: false },
        detail: `员工「${user.display_name}（${user.username}）」完成个人密码修改，旧设备会话已全部失效`,
      });
    })();

    this.notifier.disconnectUser(userId);
    this.audit.emitChanged({ actorUserId: userId });
    this.codeDeckRevocationHooks?.revokeUsers([userId], 'password_changed');
    return { user: this.hydrateUser(this.policy.getUser(userId)!) };
  }

  // ---------------------------------------------------------------------------
  // 任职分配、负责人标记、结束任职（调岗）与业务范围
  // ---------------------------------------------------------------------------

  assignMembership(
    actorUser: UserRow,
    input: { userId: number; departmentId: number; positionTitle: string; isDeptHead?: boolean },
    auditActor?: Actor,
    ctx?: AuditContext,
  ): MembershipDto {
    this.policy.requireAdminOrBoss(actorUser, '分配岗位任职');
    const target = this.policy.getUser(input.userId);
    if (!target) throw notFound('员工账号不存在。');
    this.assertNotSysadminTouchingPrivileged(actorUser, target, '分配岗位任职');

    const dept = this.policy.getDepartment(input.departmentId);
    if (!dept) throw notFound('目标部门不存在。');

    const positionTitle = (input.positionTitle ?? '').trim();
    if (!positionTitle || positionTitle.length > 60) throw invalid('岗位名称不能为空且不超过 60 个字符。');
    const isDeptHead = input.isDeptHead ? 1 : 0;

    // 检查是否已有相同部门+岗位的在职任职
    const dup = this.db
      .prepare(
        "SELECT id FROM memberships WHERE user_id = ? AND department_id = ? AND position_title = ? AND status = 'active'",
      )
      .get(target.id, dept.id, positionTitle);
    if (dup) throw conflict('该员工在此部门已持有相同的在职岗位任职。', '可直接修改已有任职或结束旧任职。');

    const now = this.clock.now();
    const res = this.db
      .prepare(
        `INSERT INTO memberships(user_id, department_id, position_title, is_dept_head, status, started_at, created_at)
         VALUES (?, ?, ?, ?, 'active', ?, ?)`,
      )
      .run(target.id, dept.id, positionTitle, isDeptHead, now, now);
    const id = Number(res.lastInsertRowid);

    this.audit.record({
      actor: auditActor ?? {
        kind: 'user',
        userId: actorUser.id,
        username: actorUser.username,
        displayName: actorUser.display_name,
        role: actorUser.role,
        isBuiltinAdmin: actorUser.is_builtin_admin === 1,
        mustChangePassword: actorUser.must_change_password === 1,
      },
      action: 'membership.assign',
      targetType: 'membership',
      targetId: id,
      departmentId: dept.id,
      membershipId: id,
      after: { id, userId: target.id, departmentId: dept.id, positionTitle, isDeptHead: isDeptHead === 1 },
      detail: `为员工「${target.display_name}」分配任职：${dept.name} · ${positionTitle}${isDeptHead ? '（部门负责人）' : ''}`,
      ctx,
    });
    if (!ctx?.changeSetId) {
      this.notifier.emit({ type: 'org' });
      this.notifier.emit({ type: 'authz_changed', userIds: [target.id] });
      this.audit.emitChanged({ departmentId: dept.id, actorUserId: actorUser.id });
    }
    return this.hydrateMembershipsForUsers([target.id]).get(target.id)!.find((m) => m.id === id)!;
  }

  updateMembershipHead(
    actorUser: UserRow,
    membershipId: number,
    isDeptHead: boolean,
    auditActor?: Actor,
    ctx?: AuditContext,
  ): MembershipDto {
    this.policy.requireAdminOrBoss(actorUser, '调整部门负责人');
    const row = this.db.prepare('SELECT * FROM memberships WHERE id = ?').get(membershipId) as MembershipRow | undefined;
    if (!row) throw notFound('任职记录不存在。');
    if (row.status !== 'active') throw invalid('已结束的任职不可再调整负责人标记。');
    const target = this.policy.getUser(row.user_id)!;
    this.assertNotSysadminTouchingPrivileged(actorUser, target, '调整部门负责人');

    const nextFlag = isDeptHead ? 1 : 0;
    this.db.prepare('UPDATE memberships SET is_dept_head = ? WHERE id = ?').run(nextFlag, membershipId);

    this.audit.record({
      actor: auditActor ?? {
        kind: 'user',
        userId: actorUser.id,
        username: actorUser.username,
        displayName: actorUser.display_name,
        role: actorUser.role,
        isBuiltinAdmin: actorUser.is_builtin_admin === 1,
        mustChangePassword: actorUser.must_change_password === 1,
      },
      action: 'membership.update_head',
      targetType: 'membership',
      targetId: membershipId,
      departmentId: row.department_id,
      membershipId,
      before: { isDeptHead: row.is_dept_head === 1 },
      after: { isDeptHead },
      detail: `${isDeptHead ? '设为' : '取消'}「${target.display_name}」的部门负责人身份`,
      ctx,
    });
    if (!ctx?.changeSetId) {
      this.notifier.emit({ type: 'org' });
      this.notifier.emit({ type: 'authz_changed', userIds: [target.id] });
      this.audit.emitChanged({ departmentId: row.department_id, actorUserId: actorUser.id });
    }
    return this.hydrateMembershipsForUsers([target.id]).get(target.id)!.find((m) => m.id === membershipId)!;
  }

  /**
   * 结束任职（调岗，B4）：
   * - 结束该任职；
   * - 同事务停用绑定在该任职上的岗位 Agent、永久撤销其所有令牌、清理监听密钥、作废其待批变更单。
   */
  endMembership(actorUser: UserRow, membershipId: number, auditActor?: Actor, ctx?: AuditContext): MembershipDto {
    this.policy.requireAdminOrBoss(actorUser, '结束岗位任职');
    const row = this.db.prepare('SELECT * FROM memberships WHERE id = ?').get(membershipId) as MembershipRow | undefined;
    if (!row) throw notFound('任职记录不存在。');
    const target = this.policy.getUser(row.user_id)!;
    this.assertNotSysadminTouchingPrivileged(actorUser, target, '结束岗位任职');
    if (row.status === 'ended') {
      return this.hydrateMembershipsForUsers([target.id]).get(target.id)!.find((m) => m.id === membershipId)!;
    }

    const now = this.clock.now();
    const affectedAgentIds: number[] = [];

    const runWork = () => {
      this.db
        .prepare("UPDATE memberships SET status = 'ended', ended_at = ?, is_dept_head = 0 WHERE id = ?")
        .run(now, membershipId);

      // 撤销直接指向该任职的项目授权
      this.db
        .prepare("UPDATE access_grants SET revoked_at = ? WHERE subject_type = 'membership' AND subject_id = ? AND revoked_at IS NULL")
        .run(now, membershipId);

      const agents = this.db
        .prepare('SELECT id FROM agents WHERE membership_id = ?')
        .all(membershipId) as { id: number }[];
      for (const a of agents) {
        affectedAgentIds.push(a.id);
        this.db
          .prepare("UPDATE agents SET status = 'disabled', allow_delegate = 0, version = version + 1, updated_at = ? WHERE id = ?")
          .run(now, a.id);
        this.db
          .prepare('UPDATE machines SET revoked_at = ? WHERE agent_id = ? AND revoked_at IS NULL')
          .run(now, a.id);
        this.db
          .prepare('UPDATE participants SET listen_key = NULL, listen_key_expires_at = NULL WHERE agent_id = ?')
          .run(a.id);
        this.db.prepare('DELETE FROM agent_listeners WHERE agent_id = ?').run(a.id);
        this.db
          .prepare(
            `UPDATE change_sets
                SET status = 'rejected', reject_reason = '岗位任职已结束，原岗位 Agent 待批变更单自动作废', updated_at = ?
              WHERE proposer_agent_id = ? AND status = 'pending'`,
          )
          .run(now, a.id);
      }

      this.audit.record({
        actor: auditActor ?? {
          kind: 'user',
          userId: actorUser.id,
          username: actorUser.username,
          displayName: actorUser.display_name,
          role: actorUser.role,
          isBuiltinAdmin: actorUser.is_builtin_admin === 1,
          mustChangePassword: actorUser.must_change_password === 1,
        },
        action: 'membership.end',
        targetType: 'membership',
        targetId: membershipId,
        departmentId: row.department_id,
        membershipId,
        before: { status: row.status, positionTitle: row.position_title },
        after: { status: 'ended', disabledAgents: affectedAgentIds.length },
        detail: `结束「${target.display_name}」的岗位任职「${row.position_title}」，并停用绑定 Agent 与撤销旧令牌`,
        ctx,
      });
    };

    if (ctx?.changeSetId) runWork();
    else this.db.transaction(runWork)();

    if (!ctx?.changeSetId) {
      for (const aid of affectedAgentIds) this.notifier.wakeAgent(aid);
      this.notifier.emit({ type: 'org' });
      this.notifier.emit({ type: 'agents', userId: target.id, departmentId: row.department_id });
      this.notifier.emit({ type: 'authz_changed', userIds: [target.id] });
      this.audit.emitChanged({ departmentId: row.department_id, actorUserId: actorUser.id });
      this.codeDeckRevocationHooks?.revokeUsers([target.id], 'membership_ended');
    }
    return this.hydrateMembershipsForUsers([target.id]).get(target.id)!.find((m) => m.id === membershipId)!;
  }

  setMembershipScopes(
    actorUser: UserRow,
    membershipId: number,
    scopes: { dimension: ScopeDimension; value: string }[],
    auditActor?: Actor,
    ctx?: AuditContext,
  ): MembershipDto {
    this.policy.requireAdminOrBoss(actorUser, '设置岗位业务范围');
    const row = this.db.prepare('SELECT * FROM memberships WHERE id = ?').get(membershipId) as MembershipRow | undefined;
    if (!row) throw notFound('任职记录不存在。');
    const target = this.policy.getUser(row.user_id)!;
    this.assertNotSysadminTouchingPrivileged(actorUser, target, '设置岗位业务范围');

    if (!Array.isArray(scopes) || scopes.length > 50) throw invalid('业务范围条目不能超过 50 项。');
    const dedup = new Map<string, { dimension: ScopeDimension; value: string }>();
    for (const s of scopes) {
      if (!VALID_SCOPE_DIMS.has(s.dimension)) throw invalid(`不支持的业务范围维度：${String(s.dimension)}`);
      const val = (s.value ?? '').trim();
      if (!val || val.length > 80) throw invalid('业务范围值不能为空且不超过 80 个字符。');
      dedup.set(`${s.dimension}:${val}`, { dimension: s.dimension, value: val });
    }

    const prevScopes = this.db
      .prepare('SELECT dimension, value FROM membership_scopes WHERE membership_id = ?')
      .all(membershipId) as { dimension: ScopeDimension; value: string }[];

    const now = this.clock.now();
    const normalized = [...dedup.values()];

    const runWork = () => {
      this.db.prepare('DELETE FROM membership_scopes WHERE membership_id = ?').run(membershipId);
      const ins = this.db.prepare(
        'INSERT INTO membership_scopes(membership_id, dimension, value, created_at) VALUES (?, ?, ?, ?)',
      );
      for (const s of normalized) ins.run(membershipId, s.dimension, s.value, now);

      this.audit.record({
        actor: auditActor ?? {
          kind: 'user',
          userId: actorUser.id,
          username: actorUser.username,
          displayName: actorUser.display_name,
          role: actorUser.role,
          isBuiltinAdmin: actorUser.is_builtin_admin === 1,
          mustChangePassword: actorUser.must_change_password === 1,
        },
        action: 'scope.set',
        targetType: 'membership',
        targetId: membershipId,
        departmentId: row.department_id,
        membershipId,
        before: { scopes: prevScopes },
        after: { scopes: normalized },
        detail: `更新「${target.display_name}（${row.position_title}）」的业务范围标签（共 ${normalized.length} 项）`,
        ctx,
      });
    };

    if (ctx?.changeSetId) runWork();
    else this.db.transaction(runWork)();

    if (!ctx?.changeSetId) {
      this.notifier.emit({ type: 'org' });
      this.audit.emitChanged({ departmentId: row.department_id, actorUserId: actorUser.id });
    }
    return this.hydrateMembershipsForUsers([target.id]).get(target.id)!.find((m) => m.id === membershipId)!;
  }

  // ---------------------------------------------------------------------------
  // M15 系统品牌配置、健康检查与在线备份
  // ---------------------------------------------------------------------------

  getBrandConfig(): BrandConfigDto {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = 'brand_config'").get() as
      | { value: string }
      | undefined;
    if (row) {
      try {
        const parsed = JSON.parse(row.value) as Partial<BrandConfigDto>;
        if (parsed.name && parsed.subtitle) {
          return { name: parsed.name, subtitle: parsed.subtitle };
        }
      } catch {
        /* ignore */
      }
    }
    return { name: this.config.brandName, subtitle: this.config.brandSubtitle };
  }

  updateBrandConfig(actorUser: UserRow, input: { name: string; subtitle: string }): BrandConfigDto {
    this.policy.requireAdminOrBoss(actorUser, '修改系统品牌配置');
    const name = (input.name ?? '').trim();
    const subtitle = (input.subtitle ?? '').trim();
    if (!name || name.length > 40) throw invalid('系统品牌名不能为空且不超过 40 个字符。');
    if (!subtitle || subtitle.length > 40) throw invalid('副标题不能为空且不超过 40 个字符。');

    const prev = this.getBrandConfig();
    const next: BrandConfigDto = { name, subtitle };
    this.db.transaction(() => {
      this.db
        .prepare("INSERT INTO settings(key, value) VALUES('brand_config', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .run(JSON.stringify(next));
      this.audit.record({
        actor: {
          kind: 'user',
          userId: actorUser.id,
          username: actorUser.username,
          displayName: actorUser.display_name,
          role: actorUser.role,
          isBuiltinAdmin: actorUser.is_builtin_admin === 1,
          mustChangePassword: actorUser.must_change_password === 1,
        },
        action: 'system.brand_update',
        targetType: 'settings',
        targetId: 'brand_config',
        before: prev,
        after: next,
        detail: `更新系统品牌配置为「${name} · ${subtitle}」`,
      });
    })();
    this.notifier.emit({ type: 'global' });
    this.audit.emitChanged({ actorUserId: actorUser.id });
    return next;
  }

  getSystemHealth(viewerUserId?: number): SystemHealthDto {
    if (viewerUserId !== undefined) {
      const u = this.policy.requireActiveUser(viewerUserId);
      this.policy.requireAdminOrBoss(u, '查看系统配置');
    }
    const builtinAdmin = this.db
      .prepare("SELECT id, status FROM users WHERE is_builtin_admin = 1 LIMIT 1")
      .get() as { id: number; status: string } | undefined;
    const builtinAdminActive = builtinAdmin?.status === 'active';
    const activeBossCount = this.countActiveLoginableBosses();
    const otherActiveBossCount = builtinAdmin ? this.countActiveLoginableBosses(builtinAdmin.id) : activeBossCount;

    const backupRow = this.db.prepare("SELECT value FROM settings WHERE key = 'last_backup'").get() as
      | { value: string }
      | undefined;
    let lastBackupAt: number | null = null;
    let lastBackupPath: string | null = null;
    let lastBackupSource: string | null = null;
    // Codex #16：仅采信经完整性校验后写入 settings.last_backup 的记录（网页手动 source='manual' / backup.sh 校验通过 source='scheduled'），绝不按目录 mtime 误判或采信未校验文件
    if (backupRow) {
      try {
        const parsed = JSON.parse(backupRow.value) as { ts?: number; path?: string; source?: string };
        lastBackupAt = typeof parsed.ts === 'number' ? parsed.ts : null;
        lastBackupPath = typeof parsed.path === 'string' ? parsed.path : null;
        lastBackupSource = typeof parsed.source === 'string' ? parsed.source : null;
      } catch {
        /* ignore */
      }
    }

    return {
      ok: true,
      version: this.appVersion,
      uptimeSec: Math.max(0, Math.floor((this.clock.now() - this.startedAt) / 1000)),
      schemaVersion: CURRENT_SCHEMA_VERSION,
      publicUrl: this.config.publicUrl,
      httpsReady: this.config.publicUrl.startsWith('https://'),
      trustProxy: this.config.trustProxy,
      waitMaxSeconds: this.config.waitMaxSeconds,
      builtinAdminActive,
      activeBossCount,
      canDisableBuiltinAdmin: builtinAdminActive && otherActiveBossCount >= 1,
      brand: this.getBrandConfig(),
      backupHint: `建议每日定时运行 scripts/backup.sh 执行 SQLite 在线快照并同步至公司 NAS（保留 30 天），同时妥善备份凭据加密密钥文件 data/.codedeck-seal.key 或 OA_SECRET_ENCRYPTION_KEY${lastBackupSource ? ` · 最近来源：${lastBackupSource === 'scheduled' ? '定时脚本' : '网页手动'}` : ''}。`,
      lastBackupAt,
      lastBackupPath,
    };
  }

  /** 在网页 P37 触发一次 SQLite 在线热备份并记录审计 */
  async runOnlineBackup(actorUser: UserRow): Promise<{ backupPath: string; ts: number }> {
    this.policy.requireAdminOrBoss(actorUser, '触发系统数据备份');
    const backupDir = path.join(this.config.dataDir, 'backups');
    fs.mkdirSync(backupDir, { recursive: true });
    const ts = this.clock.now();
    const stamp = new Date(ts).toISOString().replace(/[:.]/g, '-');
    const dest = path.join(backupDir, `bipolar-oa-${stamp}.db`);
    await this.db.backup(dest);
    // 立即只读打开备份文件做 PRAGMA integrity_check，校验不通过立即删除并不登记
    const verifyDb = new Database(dest, { readonly: true });
    let integrityOk = false;
    try {
      const check = verifyDb.pragma('integrity_check', { simple: true }) as string;
      integrityOk = check === 'ok';
    } finally {
      verifyDb.close();
    }
    if (!integrityOk) {
      try {
        fs.unlinkSync(dest);
      } catch {
        /* ignore */
      }
      throw new Error('备份文件完整性校验未通过，已放弃登记。');
    }

    const recordedTs = this.clock.now();
    this.db.transaction(() => {
      this.db
        .prepare("INSERT INTO settings(key, value) VALUES('last_backup', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .run(JSON.stringify({ ts: recordedTs, path: dest, source: 'manual' }));
      this.audit.record({
        actor: {
          kind: 'user',
          userId: actorUser.id,
          username: actorUser.username,
          displayName: actorUser.display_name,
          role: actorUser.role,
          isBuiltinAdmin: actorUser.is_builtin_admin === 1,
          mustChangePassword: actorUser.must_change_password === 1,
        },
        action: 'system.backup',
        targetType: 'backup',
        targetId: path.basename(dest),
        after: { file: path.basename(dest), ts: recordedTs, source: 'manual' },
        detail: `手动执行 SQLite 在线备份并校验通过：${path.basename(dest)}`,
      });
    })();
    this.audit.emitChanged({ actorUserId: actorUser.id });
    return { backupPath: dest, ts: recordedTs };
  }
}
