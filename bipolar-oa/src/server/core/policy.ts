/**
 * M02 四维统一权限与即时回收判定引擎（PolicyEngine）。
 *
 * 严格落实 Codex 评审 B1–B5 与 H1–H5 的全部不变量：
 * 1. sysadmin 管理与内容分权：管理员永不因全公司/部门默认/部门负责人/任职身份自动获得项目对话查看权，
 *    读取任何项目内容必须持有由老板签发的显式 user 级授权；
 * 2. 兼岗严格求交：岗位 Agent 仅继承绑定 membership_id（及其部门）对应的授权，绝不串联主人在其他部门的任职权限；
 * 3. 敏感项目双授权：敏感项目对普通人需显式授权；对任何 Agent（含总大脑）均须“主人有访问权 + 老板显式签发该 Agent 的 agent 级授权”；
 * 4. 显式拒绝优先（access_denies）：被移出聊天室或拒绝访问后，任何默认规则、跨组授权或更换 session_name 均不能绕过；
 * 5. 分支停用双阻断：部门停用后，该部门绑定的 Agent 全入口立刻封禁；其他 Agent（含总大脑）亦禁止在该停用部门归属项目内写入（人类保留查看）；
 * 6. 旧兼容令牌隔离：is_legacy=1 令牌仅在内置 admin 活跃期间允许访问 is_legacy=1 且非敏感的旧项目；
 * 7. SSE 逐事件与 presence.roomIds 逐项裁剪，零越权泄露。
 */
import type { DB } from '../db.js';
import type { Clock } from '../clock.js';
import type { ChangeEventDto } from '../../shared/api.js';
import type { EffectiveProjectPermissionDto, GrantLevel } from '../../shared/org.js';
import type {
  AccessGrantRow,
  AgentActor,
  AgentRow,
  DepartmentRow,
  LegacyTokenActor,
  MembershipRow,
  McpActor,
  ProjectRow,
  RoomRow,
  UserRow,
} from './context.js';
import type { InternalEvent } from './notifier.js';
import { forbidden, notFound, unauthorized } from './errors.js';

export interface AccessDecision {
  allowed: boolean;
  level: GrantLevel | null;
  sources: string[];
  reason?: string;
}

export class PolicyEngine {
  constructor(
    private readonly db: DB,
    private readonly clock?: Clock,
  ) {}

  private now(): number {
    return this.clock ? this.clock.now() : Date.now();
  }

  getUser(userId: number): UserRow | undefined {
    return this.db.prepare('SELECT * FROM users WHERE id = ?').get(userId) as UserRow | undefined;
  }

  requireActiveUser(userId: number): UserRow {
    const u = this.getUser(userId);
    if (!u || u.status !== 'active') {
      throw unauthorized('当前账号已停用或不存在，请重新登录。');
    }
    return u;
  }

  getDepartment(deptId: number): DepartmentRow | undefined {
    return this.db.prepare('SELECT * FROM departments WHERE id = ?').get(deptId) as DepartmentRow | undefined;
  }

  getProject(projectId: number): ProjectRow | undefined {
    return this.db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId) as ProjectRow | undefined;
  }

  getRoom(roomId: number): RoomRow | undefined {
    return this.db.prepare('SELECT * FROM rooms WHERE id = ?').get(roomId) as RoomRow | undefined;
  }

  getAgent(agentId: number): AgentRow | undefined {
    return this.db.prepare('SELECT * FROM agents WHERE id = ?').get(agentId) as AgentRow | undefined;
  }

  isBuiltinAdminActive(): boolean {
    const row = this.db
      .prepare("SELECT 1 FROM users WHERE is_builtin_admin = 1 AND status = 'active' LIMIT 1")
      .get();
    return !!row;
  }

  /** 获取用户当前全部在职任职（含对应部门状态） */
  listActiveMemberships(userId: number): (MembershipRow & { department_name: string; department_status: 'active' | 'disabled' })[] {
    return this.db
      .prepare(
        `SELECT m.*, d.name AS department_name, d.status AS department_status
           FROM memberships m
           JOIN departments d ON d.id = m.department_id
          WHERE m.user_id = ? AND m.status = 'active'`,
      )
      .all(userId) as (MembershipRow & { department_name: string; department_status: 'active' | 'disabled' })[];
  }

  listHeadDepartmentIds(userId: number): number[] {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT m.department_id
           FROM memberships m
           JOIN departments d ON d.id = m.department_id
          WHERE m.user_id = ? AND m.status = 'active' AND m.is_dept_head = 1`,
      )
      .all(userId) as { department_id: number }[];
    return rows.map((r) => r.department_id);
  }

  listActiveHeadDepartmentIds(userId: number): number[] {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT m.department_id
           FROM memberships m
           JOIN departments d ON d.id = m.department_id
          WHERE m.user_id = ? AND m.status = 'active' AND m.is_dept_head = 1 AND d.status = 'active'`,
      )
      .all(userId) as { department_id: number }[];
    return rows.map((r) => r.department_id);
  }

  listSensitiveProjectIds(): number[] {
    const rows = this.db.prepare('SELECT id FROM projects WHERE is_sensitive = 1').all() as { id: number }[];
    return rows.map((r) => r.id);
  }

  /** P0-4：返回对指定用户不可见的敏感 NAS 空间 ID（仅老板或持有老板有效显式 user 授权且未被拒绝者可见） */
  listHiddenSensitiveNasSpaceIdsForUser(userId: number, nowTs = this.now()): number[] {
    const user = this.getUser(userId);
    if (!user || user.role === 'boss') return [];
    const sensitiveSpaces = this.db
      .prepare('SELECT id FROM nas_spaces WHERE is_sensitive = 1')
      .all() as { id: number }[];
    if (sensitiveSpaces.length === 0) return [];
    const allowedRows = this.db
      .prepare(
        `SELECT g.space_id
           FROM nas_access_grants g
           JOIN users creator ON creator.id = g.created_by_user_id
          WHERE g.subject_type = 'user'
            AND g.subject_id = ?
            AND g.revoked_at IS NULL
            AND (g.expires_at IS NULL OR g.expires_at > ?)
            AND creator.role = 'boss'
            AND NOT EXISTS (
              SELECT 1 FROM nas_access_denies d
               WHERE d.space_id = g.space_id
                 AND d.subject_type = 'user'
                 AND d.subject_id = ?
                 AND d.lifted_at IS NULL
            )`,
      )
      .all(userId, nowTs, userId) as { space_id: number }[];
    const allowedSet = new Set(allowedRows.map((r) => r.space_id));
    return sensitiveSpaces.map((s) => s.id).filter((id) => !allowedSet.has(id));
  }

  hasActiveDeny(resourceType: 'project' | 'room', resourceId: number, subjectType: 'user' | 'agent', subjectId: number): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 FROM access_denies
          WHERE resource_type = ? AND resource_id = ? AND subject_type = ? AND subject_id = ? AND lifted_at IS NULL
          LIMIT 1`,
      )
      .get(resourceType, resourceId, subjectType, subjectId);
    return !!row;
  }

  private getActiveProjectGrants(projectId: number): (AccessGrantRow & { creator_role: string | null })[] {
    return this.db
      .prepare(
        `SELECT g.*, u.role AS creator_role
           FROM access_grants g
           LEFT JOIN users u ON u.id = g.created_by_user_id
          WHERE g.resource_type = 'project' AND g.resource_id = ? AND g.revoked_at IS NULL`,
      )
      .all(projectId) as (AccessGrantRow & { creator_role: string | null })[];
  }

  /**
   * 评估人类用户对指定项目的内容访问权限及授权来源。
   * 关键规则（B3）：
   * - boss：可访问全部项目（旧项目若未归属特殊限制也归老板可见）；
   * - sysadmin：绝不通过全公司/部门默认/任职/部门授权自动获得项目内容读取权，
   *   必须拥有由 boss 显式签发的 subject_type='user' 授权；
   * - employee：先检 access_denies；敏感项目只认显式 user/membership 授权；
   *   非敏感项目按 project_type + access_mode + 活跃 grants 计算，同时聚合来源清单。
   */
  evaluateUserProjectAccess(user: UserRow, project: ProjectRow): AccessDecision {
    if (user.status !== 'active') {
      return { allowed: false, level: null, sources: [], reason: '账号已停用' };
    }
    if (user.role === 'boss') {
      return { allowed: true, level: 'manager', sources: ['系统角色：老板'] };
    }

    // 显式拒绝优先（除老板外任何人被拒均生效）
    if (this.hasActiveDeny('project', project.id, 'user', user.id)) {
      return { allowed: false, level: null, sources: [], reason: '已被移出或禁止访问此项目' };
    }

    const grants = this.getActiveProjectGrants(project.id);

    // B3 铁律：sysadmin 读取项目内容必须持有老板显式签发的 user 授权，严禁经由全公司/部门/任职间接自授
    if (user.role === 'sysadmin') {
      const bossUserGrant = grants.find(
        (g) => g.subject_type === 'user' && g.subject_id === user.id && g.creator_role === 'boss',
      );
      if (!bossUserGrant) {
        return {
          allowed: false,
          level: null,
          sources: [],
          reason: '系统管理员需由老板显式授权后方可查看项目业务对话',
        };
      }
      return {
        allowed: true,
        level: bossUserGrant.grant_level,
        sources: [bossUserGrant.grant_level === 'manager' ? '老板显式授权（项目管理者）' : '老板显式授权（成员）'],
      };
    }

    // 普通员工 / 部门负责人 / 跨部门管理者
    const sources: string[] = [];
    let level: GrantLevel | null = null;
    const upgradeLevel = (lv: GrantLevel) => {
      if (lv === 'manager' || level === null) level = lv;
    };

    const memberships = this.listActiveMemberships(user.id);
    const membershipIds = new Set(memberships.map((m) => m.id));
    const deptIds = new Set(memberships.map((m) => m.department_id));

    // 旧项目：普通员工仅在有显式授权时可见
    if (project.is_legacy === 1) {
      for (const g of grants) {
        if (g.subject_type === 'user' && g.subject_id === user.id) {
          upgradeLevel(g.grant_level);
          sources.push(`旧项目显式授权（${g.grant_level === 'manager' ? '管理者' : '成员'}）`);
        } else if (g.subject_type === 'membership' && membershipIds.has(g.subject_id)) {
          upgradeLevel(g.grant_level);
          sources.push(`旧项目任职授权（${g.grant_level === 'manager' ? '管理者' : '成员'}）`);
        }
      }
      return { allowed: sources.length > 0, level, sources };
    }

    // 敏感项目：只认显式 user 或 membership 授权（不走全公司/部门默认/部门组授权）
    if (project.is_sensitive === 1) {
      for (const g of grants) {
        if (g.subject_type === 'user' && g.subject_id === user.id) {
          upgradeLevel(g.grant_level);
          sources.push(`敏感项目显式授权（${g.grant_level === 'manager' ? '管理者' : '成员'}）`);
        } else if (g.subject_type === 'membership' && membershipIds.has(g.subject_id)) {
          const m = memberships.find((x) => x.id === g.subject_id);
          upgradeLevel(g.grant_level);
          sources.push(`敏感项目岗位授权（${m ? `${m.department_name}·${m.position_title}` : `#${g.subject_id}`}）`);
        }
      }
      return {
        allowed: sources.length > 0,
        level,
        sources,
        reason: sources.length > 0 ? undefined : '敏感项目需显式授权',
      };
    }

    // 非敏感常规项目：
    // 1. 全公司项目默认全员可见
    if (project.project_type === 'company') {
      upgradeLevel('member');
      sources.push('全公司项目默认准入');
    }

    // 2. 部门项目默认规则
    if (project.project_type === 'department' && project.department_id !== null) {
      const deptMemberships = memberships.filter((m) => m.department_id === project.department_id);
      if (deptMemberships.length > 0) {
        const isHead = deptMemberships.some((m) => m.is_dept_head === 1);
        if (project.access_mode === 'department_default') {
          upgradeLevel(isHead ? 'manager' : 'member');
          sources.push(isHead ? `本部门负责人（${deptMemberships[0].department_name}）` : `本部门默认准入（${deptMemberships[0].department_name}）`);
        } else if (isHead) {
          // 部门指定成员模式下，本部门负责人依然具备管理视角
          upgradeLevel('manager');
          sources.push(`本部门负责人（${deptMemberships[0].department_name}）`);
        }
      }
    }

    // 3. 显式授权表（user / membership / department / company）
    for (const g of grants) {
      if (g.subject_type === 'user' && g.subject_id === user.id) {
        upgradeLevel(g.grant_level);
        sources.push(`个人显式授权（${g.grant_level === 'manager' ? '项目管理者' : '成员'}）`);
      } else if (g.subject_type === 'membership' && membershipIds.has(g.subject_id)) {
        const m = memberships.find((x) => x.id === g.subject_id);
        upgradeLevel(g.grant_level);
        sources.push(`岗位任职授权（${m ? `${m.department_name}·${m.position_title}` : `#${g.subject_id}`}）`);
      } else if (g.subject_type === 'department' && deptIds.has(g.subject_id)) {
        const m = memberships.find((x) => x.department_id === g.subject_id);
        upgradeLevel(g.grant_level);
        sources.push(`部门组授权（${m ? m.department_name : `#${g.subject_id}`}）`);
      } else if (g.subject_type === 'company') {
        upgradeLevel(g.grant_level);
        sources.push('全公司显式授权');
      }
    }

    return {
      allowed: sources.length > 0,
      level,
      sources,
      reason: sources.length > 0 ? undefined : '你未被授权访问此项目',
    };
  }

  /** 判断人类用户是否有权在 P30 管理此项目（含成员/授权/归档管理） */
  canUserManageProject(user: UserRow, project: ProjectRow): boolean {
    if (user.status !== 'active') return false;
    if (user.role === 'boss') return true;
    if (user.role === 'sysadmin') {
      // 管理员可管理非敏感项目元数据，但敏感项目必须先获得老板显式授权（防止未授权查看敏感项目存在与名单）
      if (project.is_sensitive === 1) {
        const access = this.evaluateUserProjectAccess(user, project);
        return access.allowed && access.level === 'manager';
      }
      return true;
    }
    // 普通员工 / 部门负责人 / 跨部门项目管理者：需具备 manager 级权限（部门负责人对停用分支不允许修改，只读查看）
    if (project.project_type === 'department' && project.department_id !== null) {
      const dept = this.getDepartment(project.department_id);
      if (dept && dept.status !== 'active') return false;
    }
    const access = this.evaluateUserProjectAccess(user, project);
    return access.allowed && access.level === 'manager';
  }

  /** 判断人类用户能否查看某聊天室（同时检查项目权与聊天室级 access_denies） */
  canUserAccessRoom(user: UserRow, room: RoomRow, project?: ProjectRow): AccessDecision {
    const proj = project ?? this.getProject(room.project_id);
    if (!proj) return { allowed: false, level: null, sources: [], reason: '项目不存在' };
    if (user.role !== 'boss' && this.hasActiveDeny('room', room.id, 'user', user.id)) {
      return { allowed: false, level: null, sources: [], reason: '你已被移出此聊天室' };
    }
    return this.evaluateUserProjectAccess(user, proj);
  }

  /** 判断用户能否查看项目元数据（用于 P30 列表，敏感项目无权者一律隐藏） */
  canUserSeeProjectMeta(user: UserRow, project: ProjectRow): boolean {
    if (user.role === 'boss') return true;
    if (user.role === 'sysadmin') {
      if (project.is_sensitive === 1) return this.evaluateUserProjectAccess(user, project).allowed;
      return true;
    }
    return this.evaluateUserProjectAccess(user, project).allowed;
  }

  listReadableProjectIdsForUser(userId: number): number[] {
    const user = this.getUser(userId);
    if (!user || user.status !== 'active') return [];
    const projects = this.db.prepare('SELECT * FROM projects').all() as ProjectRow[];
    return projects.filter((p) => this.evaluateUserProjectAccess(user, p).allowed).map((p) => p.id);
  }

  listManagedProjectIdsForUser(userId: number): number[] {
    const user = this.getUser(userId);
    if (!user || user.status !== 'active') return [];
    const projects = this.db.prepare('SELECT * FROM projects').all() as ProjectRow[];
    return projects.filter((p) => this.canUserManageProject(user, p)).map((p) => p.id);
  }

  /** 返回某用户的全部有效项目权限及来源（供 P02 / P29 展示） */
  listEffectivePermissionsForUser(userId: number): EffectiveProjectPermissionDto[] {
    const user = this.getUser(userId);
    if (!user || user.status !== 'active') return [];
    const projects = this.db.prepare('SELECT * FROM projects WHERE archived_at IS NULL ORDER BY id ASC').all() as ProjectRow[];
    const out: EffectiveProjectPermissionDto[] = [];
    for (const p of projects) {
      const dec = this.evaluateUserProjectAccess(user, p);
      if (dec.allowed && dec.level) {
        out.push({
          projectId: p.id,
          projectSlug: p.slug,
          projectName: p.name,
          projectType: p.project_type,
          isSensitive: p.is_sensitive === 1,
          level: dec.level,
          sources: dec.sources,
        });
      }
    }
    return out;
  }

  /**
   * 评估 Agent（或旧兼容令牌）对指定项目的实时访问权与写入权。
   * 关键规则（B1/B2/B3/B4/H2）：
   * - 实时复核数据库当前状态：Agent 必须 active，主人必须 active 且已完成改密（must_change_password=0）；
   * - 岗位 Agent 绑定任职必须 active 且对应部门必须 active（分支停用即全入口立刻封禁）；
   * - 兼岗严格求交：岗位 Agent 仅认与自身绑定 membership_id / department_id 匹配的授权，不继承主人其他部门的权限；
   * - 敏感项目：任何 Agent（含总大脑）必须同时满足“主人有权 + 老板显式签发该 Agent 的 agent 授权”；
   * - 旧项目（is_legacy=1）：总大脑不会自动进入旧项目，除非显式签发 agent 授权；
   * - 停用分支归属的项目：任何 Agent（含总大脑与其他部门 Agent）禁止在其中写入。
   */
  evaluateMcpProjectAccess(
    actor: McpActor,
    project: ProjectRow,
    opts?: { roomId?: number; forWrite?: boolean },
  ): { allowed: boolean; reason?: string; canWrite: boolean; writeDenyReason?: string } {
    if (project.archived_at !== null) {
      return { allowed: false, canWrite: false, reason: '该项目已归档' };
    }

    // 1. 旧兼容令牌隔离（B2）
    if (actor.kind === 'legacy_token') {
      if (!this.isBuiltinAdminActive()) {
        return { allowed: false, canWrite: false, reason: '内置 admin 已停用，旧兼容令牌已失效' };
      }
      if (project.is_legacy !== 1 || project.is_sensitive === 1) {
        return { allowed: false, canWrite: false, reason: '旧兼容令牌仅允许访问升级前的非敏感存量项目' };
      }
      return { allowed: true, canWrite: true };
    }

    // 2. 新体系 Agent 实时身份复核
    const agent = this.getAgent(actor.agentId);
    if (!agent || agent.status !== 'active') {
      return { allowed: false, canWrite: false, reason: '该 Agent 身份已停用' };
    }
    const owner = this.getUser(agent.user_id);
    if (!owner || owner.status !== 'active') {
      return { allowed: false, canWrite: false, reason: 'Agent 所属员工账号已停用' };
    }
    if (owner.must_change_password === 1) {
      return { allowed: false, canWrite: false, reason: 'Agent 所属员工尚未完成密码修改，已暂停 Agent 访问' };
    }

    // 显式拒绝优先（项目级与聊天室级，主人或 Agent 任一被拒均拦截）
    if (
      this.hasActiveDeny('project', project.id, 'agent', agent.id) ||
      (owner.role !== 'boss' && this.hasActiveDeny('project', project.id, 'user', owner.id))
    ) {
      return { allowed: false, canWrite: false, reason: '该 Agent 或所属员工已被移出此项目' };
    }
    if (opts?.roomId !== undefined) {
      if (
        this.hasActiveDeny('room', opts.roomId, 'agent', agent.id) ||
        (owner.role !== 'boss' && this.hasActiveDeny('room', opts.roomId, 'user', owner.id))
      ) {
        return { allowed: false, canWrite: false, reason: '该 Agent 已被移出此聊天室，需管理员显式重新准入' };
      }
    }

    // 检查目标项目归属部门是否处于停用分支（B4：其他 Agent 禁止在该停用部门项目写入）
    let targetDeptDisabled = false;
    if (project.department_id !== null) {
      const targetDept = this.getDepartment(project.department_id);
      if (targetDept && targetDept.status !== 'active') {
        targetDeptDisabled = true;
      }
    }

    const grants = this.getActiveProjectGrants(project.id);
    const hasExplicitAgentGrant = grants.some((g) => g.subject_type === 'agent' && g.subject_id === agent.id);
    const hasBossAgentGrant = grants.some(
      (g) => g.subject_type === 'agent' && g.subject_id === agent.id && g.creator_role === 'boss',
    );

    // 3. 总大脑（is_brain = 1）判定
    if (agent.is_brain === 1) {
      if (owner.role !== 'boss') {
        return { allowed: false, canWrite: false, reason: '总大脑身份仅允许活跃老板持有' };
      }
      // B2：旧项目总大脑不自动进入，除非显式授予该总大脑 agent 授权
      if (project.is_legacy === 1 && !hasExplicitAgentGrant) {
        return { allowed: false, canWrite: false, reason: '总大脑不会自动访问旧迁移项目，需显式授权' };
      }
      // B3：敏感项目总大脑必须由老板显式授予 agent 授权
      if (project.is_sensitive === 1 && !hasBossAgentGrant) {
        return { allowed: false, canWrite: false, reason: '敏感项目需由老板单独授权总大脑后方可进入' };
      }
      const canWrite = !targetDeptDisabled;
      if (opts?.forWrite && !canWrite) {
        return {
          allowed: true,
          canWrite: false,
          reason: '目标项目归属部门已停用，禁止任何 Agent 写入',
          writeDenyReason: '目标项目归属部门已停用，禁止任何 Agent 写入',
        };
      }
      return { allowed: true, canWrite };
    }

    // 4. 岗位 Agent（必须绑定活跃任职且所属部门活跃）
    if (agent.membership_id === null) {
      return { allowed: false, canWrite: false, reason: '岗位 Agent 未绑定有效任职' };
    }
    const membership = this.db
      .prepare('SELECT * FROM memberships WHERE id = ?')
      .get(agent.membership_id) as MembershipRow | undefined;
    if (!membership || membership.status !== 'active' || membership.user_id !== owner.id) {
      return { allowed: false, canWrite: false, reason: 'Agent 绑定的任职已结束或失效' };
    }
    const agentDept = this.getDepartment(membership.department_id);
    if (!agentDept || agentDept.status !== 'active') {
      return { allowed: false, canWrite: false, reason: 'Agent 所属部门分支已停用，全入口已封禁' };
    }

    // 先验证主人本身对该项目有访问权（Agent 专属授权绝不能替代主人准入）
    const ownerDecision = this.evaluateUserProjectAccess(owner, project);
    if (!ownerDecision.allowed) {
      return { allowed: false, canWrite: false, reason: ownerDecision.reason ?? '所属员工无权访问此项目' };
    }

    // B3 兼岗求交：判断项目权限是否能覆盖“当前绑定任职（membership_id / department_id）”
    let scopedAllowed = false;
    if (owner.role === 'boss') {
      scopedAllowed = project.is_legacy === 0 || hasExplicitAgentGrant;
    } else if (owner.role === 'sysadmin') {
      // 管理员必须持有老板签发的 user 授权，且已通过上面 ownerDecision
      scopedAllowed = true;
    } else if (project.is_sensitive === 1) {
      // 敏感项目：主人须通过 user 授权或本 membership 授权进入
      scopedAllowed = grants.some(
        (g) =>
          (g.subject_type === 'user' && g.subject_id === owner.id) ||
          (g.subject_type === 'membership' && g.subject_id === membership.id),
      );
    } else {
      // 非敏感项目：按本任职来源求交
      if (project.project_type === 'company') {
        scopedAllowed = true;
      } else if (project.project_type === 'department') {
        if (project.department_id === membership.department_id) {
          scopedAllowed =
            project.access_mode === 'department_default' ||
            membership.is_dept_head === 1 ||
            grants.some(
              (g) =>
                (g.subject_type === 'user' && g.subject_id === owner.id) ||
                (g.subject_type === 'membership' && g.subject_id === membership.id) ||
                (g.subject_type === 'department' && g.subject_id === membership.department_id),
            );
        } else {
          // 跨去访问别的部门项目：必须有明确指派给本岗位/本部门/本人的授权（不借用主人在目标部门的另一任职！）
          scopedAllowed = grants.some(
            (g) =>
              (g.subject_type === 'membership' && g.subject_id === membership.id) ||
              (g.subject_type === 'department' && g.subject_id === membership.department_id) ||
              (g.subject_type === 'user' && g.subject_id === owner.id && hasExplicitAgentGrant),
          );
        }
      } else {
        // cross_department：要求授权指向本人、本任职、本部门或全公司（若授权仅指向主人的另一任职，则本岗位 Agent 不可用）
        scopedAllowed = grants.some(
          (g) =>
            (g.subject_type === 'user' && g.subject_id === owner.id) ||
            (g.subject_type === 'membership' && g.subject_id === membership.id) ||
            (g.subject_type === 'department' && g.subject_id === membership.department_id) ||
            g.subject_type === 'company',
        );
      }
    }

    if (!scopedAllowed) {
      return { allowed: false, canWrite: false, reason: '该岗位 Agent 绑定任职未被授权访问此项目（兼岗隔离）' };
    }

    // 敏感项目双授权硬约束：除了主人有权外，还必须有显式 agent 级授权
    if (project.is_sensitive === 1 && !hasExplicitAgentGrant) {
      return { allowed: false, canWrite: false, reason: '敏感项目需同时单独授权该岗位 Agent 方可进入' };
    }

    const canWrite = !targetDeptDisabled;
    if (opts?.forWrite && !canWrite) {
      return {
        allowed: true,
        canWrite: false,
        reason: '目标项目归属部门已停用，禁止任何 Agent 写入',
        writeDenyReason: '目标项目归属部门已停用，禁止任何 Agent 写入',
      };
    }
    return { allowed: true, canWrite };
  }

  /** 实时复核某 Agent 令牌当前是否仍具备 AI 代办资格（用于 MCP 工具注册、调用与审批前二次复核） */
  canAgentUseDelegation(actor: McpActor): { allowed: boolean; reason?: string; owner?: UserRow; agent?: AgentRow } {
    if (actor.kind === 'legacy_token') {
      return { allowed: false, reason: '旧兼容令牌不允许调用 AI 代办工具' };
    }
    if (actor.purpose !== 'interactive') {
      return { allowed: false, reason: '仅交互令牌允许调用 AI 代办工具' };
    }
    const token = this.db
      .prepare('SELECT id, agent_id, revoked_at, is_legacy, purpose FROM machines WHERE id = ?')
      .get(actor.tokenId) as
      | { id: number; agent_id: number | null; revoked_at: number | null; is_legacy: number; purpose: string }
      | undefined;
    if (!token || token.revoked_at !== null || token.is_legacy === 1 || token.agent_id !== actor.agentId) {
      return { allowed: false, reason: '令牌已撤销或归属失效' };
    }

    const agent = this.getAgent(actor.agentId);
    if (!agent || agent.status !== 'active') {
      return { allowed: false, reason: 'Agent 身份已停用' };
    }
    if (agent.allow_delegate !== 1) {
      return { allowed: false, reason: '所属员工未开启该 Agent 的「允许代办管理操作」开关' };
    }

    const owner = this.getUser(agent.user_id);
    if (!owner || owner.status !== 'active') {
      return { allowed: false, reason: '所属员工账号已停用' };
    }
    if (owner.must_change_password === 1) {
      return { allowed: false, reason: '所属员工需先完成改密后方可恢复代办能力' };
    }

    if (agent.is_brain === 1) {
      if (owner.role !== 'boss') {
        return { allowed: false, reason: '总大脑身份仅限活跃老板持有' };
      }
      return { allowed: true, owner, agent };
    }

    if (agent.membership_id === null) {
      return { allowed: false, reason: 'Agent 未绑定有效任职' };
    }
    const m = this.db.prepare('SELECT * FROM memberships WHERE id = ?').get(agent.membership_id) as
      | MembershipRow
      | undefined;
    if (!m || m.status !== 'active' || m.user_id !== owner.id) {
      return { allowed: false, reason: 'Agent 绑定任职已结束' };
    }
    const dept = this.getDepartment(m.department_id);
    if (!dept || dept.status !== 'active') {
      return { allowed: false, reason: 'Agent 所属部门分支已停用' };
    }
    return { allowed: true, owner, agent };
  }

  /** 判断某用户是否可重置目标用户的密码（B3：管理员禁止重置自己、老板、其他管理员及敏感项目成员密码） */
  canResetPassword(actor: UserRow, target: UserRow): { allowed: boolean; reason?: string } {
    if (actor.status !== 'active') return { allowed: false, reason: '当前账号不可用' };
    if (actor.id === target.id) return { allowed: false, reason: '请使用「修改个人密码」功能修改自己的密码' };
    if (actor.role === 'boss') return { allowed: true };
    if (actor.role !== 'sysadmin') return { allowed: false, reason: '仅老板或系统管理员可重置他人密码' };

    if (target.role === 'boss' || target.role === 'sysadmin') {
      return { allowed: false, reason: '系统管理员不能重置老板或其他系统管理员的密码' };
    }
    // B3：目标员工若持有任何敏感项目的有效授权，管理员不可重置其密码（防间接接管敏感身份）
    const sensitiveGrant = this.db
      .prepare(
        `SELECT 1
           FROM access_grants g
           JOIN projects p ON p.id = g.resource_id AND g.resource_type = 'project'
          WHERE p.is_sensitive = 1
            AND g.revoked_at IS NULL
            AND (
              (g.subject_type = 'user' AND g.subject_id = ?)
              OR (g.subject_type = 'membership' AND g.subject_id IN (SELECT id FROM memberships WHERE user_id = ? AND status = 'active'))
            )
          LIMIT 1`,
      )
      .get(target.id, target.id);
    if (sensitiveGrant) {
      return { allowed: false, reason: '该员工持有敏感项目授权，密码重置须由老板操作' };
    }
    // P0-2：目标员工若持有任何敏感 NAS 空间的有效未过期授权，同样禁止管理员重置密码（防间接接管）
    const sensitiveNasGrant = this.db
      .prepare(
        `SELECT 1
           FROM nas_access_grants g
           JOIN nas_spaces s ON s.id = g.space_id
          WHERE s.is_sensitive = 1
            AND s.status = 'active'
            AND g.revoked_at IS NULL
            AND (g.expires_at IS NULL OR g.expires_at > ?)
            AND g.subject_type = 'user'
            AND g.subject_id = ?
          LIMIT 1`,
      )
      .get(this.now(), target.id);
    if (sensitiveNasGrant) {
      return { allowed: false, reason: '该员工持有敏感 NAS 资料空间授权，密码重置须由老板操作' };
    }
    return { allowed: true };
  }

  /** 判断某用户能否撤销指定 Agent 或令牌（H5：管理员禁止撤销老板名下令牌；部门负责人仅限本部门非老板 Agent） */
  canRevokeAgentOrToken(actor: UserRow, targetAgent: AgentRow): { allowed: boolean; reason?: string } {
    if (actor.status !== 'active') return { allowed: false, reason: '账号已停用' };
    if (targetAgent.user_id === actor.id) return { allowed: true };
    if (actor.role === 'boss') return { allowed: true };

    const targetOwner = this.getUser(targetAgent.user_id);
    if (!targetOwner) return { allowed: false, reason: '目标 Agent 所属员工不存在' };

    if (actor.role === 'sysadmin') {
      if (targetOwner.role === 'boss' || targetAgent.is_brain === 1) {
        return { allowed: false, reason: '系统管理员无权操作老板名下或总大脑 Agent 令牌' };
      }
      return { allowed: true };
    }

    // 部门负责人仅可管理本部门岗位 Agent（且目标非老板/管理员）
    if (targetAgent.membership_id !== null && targetOwner.role === 'employee') {
      const m = this.db.prepare('SELECT department_id FROM memberships WHERE id = ?').get(targetAgent.membership_id) as
        | { department_id: number }
        | undefined;
      if (m && this.listActiveHeadDepartmentIds(actor.id).includes(m.department_id)) {
        return { allowed: true };
      }
    }
    return { allowed: false, reason: '无权管理此 Agent 或令牌' };
  }

  /** 要求用户为老板或系统管理员 */
  requireAdminOrBoss(user: UserRow, actionLabel: string): void {
    if (user.role !== 'boss' && user.role !== 'sysadmin') {
      throw forbidden(`无权执行「${actionLabel}」，需要老板或系统管理员权限。`);
    }
  }

  /** 要求用户为老板 */
  requireBoss(user: UserRow, actionLabel: string): void {
    if (user.role !== 'boss') {
      throw forbidden(`无权执行「${actionLabel}」，仅老板可执行此操作。`);
    }
  }

  /** 要求项目存在且当前用户有权读取内容（无权时对敏感项目统一返回 notFound 防止存在性枚举） */
  requireReadableProject(user: UserRow, projectId: number): { project: ProjectRow; decision: AccessDecision } {
    const project = this.getProject(projectId);
    if (!project) throw notFound('项目不存在或无权访问。');
    const decision = this.evaluateUserProjectAccess(user, project);
    if (!decision.allowed) {
      if (project.is_sensitive === 1) throw notFound('项目不存在或无权访问。');
      throw forbidden(decision.reason ?? '你没有权限访问此项目。');
    }
    return { project, decision };
  }

  /**
   * B5：逐用户、逐字段裁剪 SSE 内部事件。
   * 返回 null 表示不推送给该用户；对 presence 事件逐项过滤 roomIds。
   */
  filterSseEventForUser(userId: number, ev: InternalEvent): ChangeEventDto | null {
    const user = this.getUser(userId);
    if (!user || user.status !== 'active' || user.must_change_password === 1) return null;

    switch (ev.type) {
      case 'global':
        return { type: 'global' };
      case 'org':
        return { type: 'org' };
      case 'authz_changed':
        if (ev.userIds && !ev.userIds.includes(user.id)) return null;
        return { type: 'authz_changed' };
      case 'structure': {
        if (ev.projectId !== undefined) {
          const p = this.getProject(ev.projectId);
          if (p && !this.canUserSeeProjectMeta(user, p)) return null;
        }
        return { type: 'structure' };
      }
      case 'room': {
        const room = this.getRoom(ev.roomId);
        if (!room) return null;
        const dec = this.canUserAccessRoom(user, room);
        if (!dec.allowed) return null;
        return { type: 'room', roomId: ev.roomId, threadId: ev.threadId };
      }
      case 'presence': {
        const allowedRoomIds: number[] = [];
        for (const roomId of ev.roomIds) {
          const room = this.getRoom(roomId);
          if (room && this.canUserAccessRoom(user, room).allowed) {
            allowedRoomIds.push(roomId);
          }
        }
        if (allowedRoomIds.length === 0) return null;
        return { type: 'presence', roomIds: allowedRoomIds };
      }
      case 'agents': {
        if (user.role === 'boss' || user.role === 'sysadmin') return { type: 'agents' };
        if (ev.userId === user.id) return { type: 'agents' };
        if (ev.departmentId && this.listHeadDepartmentIds(user.id).includes(ev.departmentId)) {
          return { type: 'agents' };
        }
        return null;
      }
      case 'changeset': {
        if (ev.approverRole === 'boss' && user.role === 'boss') {
          return { type: 'changeset', changeSetId: ev.changeSetId };
        }
        if (ev.approverUserId === user.id || ev.ownerUserId === user.id) {
          return { type: 'changeset', changeSetId: ev.changeSetId };
        }
        return null;
      }
      case 'events': {
        if (user.role === 'boss') return { type: 'events' };
        if (ev.projectId) {
          const p = this.getProject(ev.projectId);
          if (p && this.evaluateUserProjectAccess(user, p).allowed) return { type: 'events' };
        }
        return null;
      }
      case 'audit': {
        if (user.role === 'boss') return { type: 'audit' };
        if (ev.nasSpaceId && this.listHiddenSensitiveNasSpaceIdsForUser(user.id).includes(ev.nasSpaceId)) {
          return null;
        }
        if (ev.actorUserId === user.id) return { type: 'audit' };
        if (user.role === 'sysadmin') {
          if (ev.projectId) {
            const p = this.getProject(ev.projectId);
            if (p && p.is_sensitive === 1 && !this.evaluateUserProjectAccess(user, p).allowed) return null;
          }
          return { type: 'audit' };
        }
        if (ev.projectId) {
          const p = this.getProject(ev.projectId);
          if (p && this.canUserManageProject(user, p)) return { type: 'audit' };
        }
        if (ev.departmentId && this.listHeadDepartmentIds(user.id).includes(ev.departmentId)) {
          return { type: 'audit' };
        }
        return null;
      }
      case 'nas': {
        if (ev.spaceId && this.listHiddenSensitiveNasSpaceIdsForUser(user.id).includes(ev.spaceId)) {
          return null;
        }
        return { type: 'nas' };
      }
    }
  }
}
