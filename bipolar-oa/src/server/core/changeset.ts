/**
 * M06 AI 代办变更单与确认中心、M09 总大脑基础服务（ChangeSetService）。
 *
 * 严格落实 Codex 评审 B6 / B7 / H1 / H3 / H5：
 * 1. 按实际生效差异动态分档（字段白名单 + 放宽 Guard / 放宽项目类型 / 恢复操作升档并标高危）；
 * 2. 总大脑及老板名下全部管理变更单强制老板确认（零自动写入），日常聊天走九工具豁免；
 * 3. 纯人工禁止代办操作：切换总大脑、修改代办开关、停用内置 admin、重置密码、签发令牌、AI 自定口令；
 * 4. 同单显式 itemId + 类型化前序 $ref 有向无环图校验（禁前向/循环/跨单/类型错配），依赖链遇确认整组待批；
 * 5. 审批人拆单约束（例如管理员代办的恢复部门分支须由老板独立审批，禁止混绑其他项）；
 * 6. 批准在 SQLite BEGIN IMMEDIATE 事务内执行条件单次消费、二次全重验（令牌/代办开关/主人/任职/审批人/版本）、
 *    防前项自提权、业务+审计+单据同事务原子落库，提交后才发 SSE 与唤醒；
 * 7. 批准建账号时仅在本次 HTTP no-store 成功响应中一次性返回明文初始密码，绝不入库明文或返回给 AI。
 */
import type { DB } from '../db.js';
import type { Clock } from '../clock.js';
import type { Notifier } from './notifier.js';
import type { AuditService } from './audit.js';
import type { PolicyEngine } from './policy.js';
import type { CodeDeckRevocationHooks, OrgService } from './org.js';
import type { AgentService } from './agents.js';
import type { ChatService } from './chat.js';
import type { NasService } from './nas.js';
import type { NasAccessLevel, NasGrantSubjectType } from '../../shared/nas.js';
import { DEFAULT_LIMITS, isLimitRelaxed, validateLimitValue, type Limits } from './limits.js';
import type {
  ChangeSetApproveResultDto,
  ChangeSetDto,
  ChangeSetItemDto,
  ChangeSetItemInput,
  ChangeSetOp,
  ChangeSetRef,
  ChangeSetTier,
  CreatedUserSecretDto,
} from '../../shared/changeset.js';
import type { GrantLevel, ScopeDimension, UserRole } from '../../shared/org.js';
import type { GrantSubjectType, ProjectAccessMode, ProjectType } from '../../shared/chat.js';
import type {
  AgentActor,
  AgentRow,
  AuditContext,
  ChangeSetRow,
  DepartmentRow,
  McpActor,
  ProjectRow,
  UserRow,
} from './context.js';
import { conflict, forbidden, invalid, notFound } from './errors.js';
import { randomToken, sha256Hex } from '../crypto.js';

const ITEM_ID_RE = /^[a-zA-Z0-9_-]{1,32}$/;
const MAX_ITEMS_PER_SET = 20;
const MAX_SETS_PER_HOUR = 10;
const MAX_ITEMS_PER_HOUR = 60;
const CHANGESET_TTL_MS = 24 * 60 * 60 * 1000;

type RefOutputKey = 'departmentId' | 'userId' | 'membershipId' | 'projectId' | 'defaultRoomId' | 'roomId' | 'agentId';

const OP_OUTPUTS: Partial<Record<ChangeSetOp, RefOutputKey[]>> = {
  create_department: ['departmentId'],
  create_user: ['userId'],
  assign_membership: ['membershipId'],
  create_project: ['projectId', 'defaultRoomId'],
  create_room: ['roomId'],
};

const VALID_OPS = new Set<ChangeSetOp>([
  'create_department',
  'update_department',
  'disable_department',
  'enable_department',
  'create_user',
  'update_user_profile',
  'update_user_role',
  'disable_user',
  'enable_user',
  'assign_membership',
  'update_membership_head',
  'end_membership',
  'set_membership_scopes',
  'create_project',
  'update_project',
  'create_room',
  'update_room',
  'grant_project_access',
  'revoke_project_access',
  'lift_access_deny',
  'remove_room_member',
  'mute_participant',
  'unmute_participant',
  'pause_room',
  'resume_room',
  'set_global_pause',
  'update_guard_limits',
  'revoke_token',
  'disable_agent',
  'enable_agent',
  'grant_nas_access',
  'revoke_nas_access',
]);

const ALLOWED_VERSION_TABLES = new Set([
  'departments',
  'users',
  'projects',
  'agents',
  'nas_spaces',
  'nas_mounts',
]);

interface StoredChangeSetItem {
  itemId: string;
  op: ChangeSetOp;
  tier: ChangeSetTier;
  highRisk: boolean;
  approverRole: 'owner' | 'boss';
  serverSummary: string;
  params: Record<string, unknown>;
  /** 冻结的关键目标版本号，用于批准前 TOCTOU 乐观锁校验 */
  expectedVersions: {
    table: 'departments' | 'users' | 'projects' | 'agents' | 'nas_spaces' | 'nas_mounts';
    id: number;
    version: number;
  }[];
  status: 'pending' | 'executed' | 'rejected' | 'failed';
  outputIds?: Record<string, number>;
  error?: string;
}

export interface SubmitChangeSetResult {
  changeSet: ChangeSetDto;
  confirmUrl: string | null;
  deduplicated: boolean;
}

export interface QueryOrgResult {
  scopeNote: string;
  departments: { id: number; name: string; status: string; description: string }[];
  members: {
    userId: number;
    displayName: string;
    username: string;
    role: string;
    status: string;
    memberships: {
      membershipId: number;
      departmentId: number;
      departmentName: string;
      positionTitle: string;
      isDeptHead: boolean;
      scopes: string[];
    }[];
    agents: {
      agentId: number;
      name: string;
      isBrain: boolean;
      membershipId: number | null;
      dutySummary: string;
      status: string;
    }[];
  }[];
  projects: {
    id: number;
    slug: string;
    name: string;
    projectType: string;
    departmentId: number | null;
    isSensitive: boolean;
    accessMode: string;
  }[];
  nasSpaces?: {
    id: number;
    slug: string;
    name: string;
    spaceType: string;
    departmentId: number | null;
    isSensitive: boolean;
    accessLevel: NasAccessLevel;
  }[];
}

function isRefObj(v: unknown): v is ChangeSetRef {
  return (
    typeof v === 'object' &&
    v !== null &&
    '$ref' in v &&
    typeof (v as { $ref: unknown }).$ref === 'object' &&
    (v as { $ref: unknown }).$ref !== null
  );
}

export class ChangeSetService {
  private codeDeckRevocationHooks: CodeDeckRevocationHooks | null = null;

  constructor(
    private readonly db: DB,
    private readonly clock: Clock,
    private readonly notifier: Notifier,
    private readonly audit: AuditService,
    private readonly policy: PolicyEngine,
    private readonly org: OrgService,
    private readonly agents: AgentService,
    private readonly chat: ChatService,
    private readonly nas?: NasService,
  ) {}

  setCodeDeckRevocationHooks(hooks: CodeDeckRevocationHooks): void {
    this.codeDeckRevocationHooks = hooks;
  }

  // ---------------------------------------------------------------------------
  // MCP 代办工具 1：query_org_and_permissions（按当前 Agent 范围裁剪，绝不暴露无权敏感项目）
  // ---------------------------------------------------------------------------

  queryOrgAndPermissions(
    actor: McpActor,
    args?: { department_id?: number; search?: string },
  ): QueryOrgResult {
    const check = this.policy.canAgentUseDelegation(actor);
    if (!check.allowed || !check.owner || !check.agent || actor.kind !== 'agent') {
      throw forbidden(check.reason ?? '当前 Agent 未获得代办查询权限。');
    }
    const owner = check.owner;
    const agent = check.agent;

    // 确定查询边界：总大脑/老板/管理员可见全公司组织与基础职责；岗位 Agent 仅见所属部门与同部门成员
    const fullOrgVisible = agent.is_brain === 1 || owner.role === 'boss' || owner.role === 'sysadmin';
    let allowedDeptIds: number[] | null = null;
    if (!fullOrgVisible) {
      if (actor.departmentId === null) throw forbidden('岗位 Agent 未绑定有效部门。');
      allowedDeptIds = [actor.departmentId];
    }
    if (args?.department_id !== undefined) {
      if (allowedDeptIds && !allowedDeptIds.includes(args.department_id)) {
        throw forbidden('你只能查询所属部门的组织信息。');
      }
      allowedDeptIds = [args.department_id];
    }

    const deptRows = (
      allowedDeptIds
        ? this.db
            .prepare(`SELECT * FROM departments WHERE id IN (${allowedDeptIds.map(() => '?').join(',')}) ORDER BY id ASC`)
            .all(...allowedDeptIds)
        : this.db.prepare('SELECT * FROM departments ORDER BY id ASC').all()
    ) as DepartmentRow[];

    const deptNameMap = new Map(deptRows.map((d) => [d.id, d.name]));

    let userRows: UserRow[];
    if (allowedDeptIds) {
      userRows = this.db
        .prepare(
          `SELECT DISTINCT u.* FROM users u
             JOIN memberships m ON m.user_id = u.id AND m.status = 'active'
            WHERE m.department_id IN (${allowedDeptIds.map(() => '?').join(',')})
            ORDER BY u.id ASC`,
        )
        .all(...allowedDeptIds) as UserRow[];
    } else {
      userRows = this.db.prepare("SELECT * FROM users WHERE status = 'active' ORDER BY id ASC").all() as UserRow[];
    }

    const kw = (args?.search ?? '').trim().toLowerCase();
    const members: QueryOrgResult['members'] = [];
    for (const u of userRows) {
      const mRows = this.db
        .prepare(
          `SELECT m.*, d.name AS dept_name FROM memberships m
             JOIN departments d ON d.id = m.department_id
            WHERE m.user_id = ? AND m.status = 'active'
            ORDER BY m.id ASC`,
        )
        .all(u.id) as {
        id: number;
        department_id: number;
        dept_name: string;
        position_title: string;
        is_dept_head: number;
      }[];

      const filteredM = allowedDeptIds ? mRows.filter((m) => allowedDeptIds!.includes(m.department_id)) : mRows;
      const mIds = new Set(filteredM.map((m) => m.id));

      const aRows = this.db
        .prepare("SELECT * FROM agents WHERE user_id = ? AND status = 'active' ORDER BY is_brain DESC, id ASC")
        .all(u.id) as AgentRow[];
      const filteredA = allowedDeptIds
        ? aRows.filter((a) => a.membership_id !== null && mIds.has(a.membership_id))
        : aRows;

      const scopesFor = (mid: number) => {
        const sc = this.db
          .prepare('SELECT dimension, value FROM membership_scopes WHERE membership_id = ?')
          .all(mid) as { dimension: string; value: string }[];
        return sc.map((s) => `${s.dimension}:${s.value}`);
      };

      const entry = {
        userId: u.id,
        displayName: u.display_name,
        username: u.username,
        role: u.role,
        status: u.status,
        memberships: filteredM.map((m) => ({
          membershipId: m.id,
          departmentId: m.department_id,
          departmentName: deptNameMap.get(m.department_id) ?? m.dept_name,
          positionTitle: m.position_title,
          isDeptHead: m.is_dept_head === 1,
          scopes: scopesFor(m.id),
        })),
        agents: filteredA.map((a) => ({
          agentId: a.id,
          name: a.name,
          isBrain: a.is_brain === 1,
          membershipId: a.membership_id,
          dutySummary: a.duty_summary,
          status: a.status,
        })),
      };

      if (kw) {
        const hay = [
          entry.displayName,
          entry.username,
          ...entry.memberships.map((m) => `${m.departmentName} ${m.positionTitle}`),
          ...entry.agents.map((a) => `${a.name} ${a.dutySummary}`),
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(kw)) continue;
      }
      members.push(entry);
    }

    // 项目列表严格按当前 Agent 实际访问权限过滤（绝不暴露未授权敏感项目与旧项目）
    const allProjects = this.db
      .prepare('SELECT * FROM projects WHERE archived_at IS NULL ORDER BY id ASC')
      .all() as ProjectRow[];
    const visibleProjects = allProjects
      .filter((p) => this.policy.evaluateMcpProjectAccess(actor, p).allowed)
      .map((p) => ({
        id: p.id,
        slug: p.slug,
        name: p.name,
        projectType: p.project_type,
        departmentId: p.department_id,
        isSensitive: p.is_sensitive === 1,
        accessMode: p.access_mode,
      }));

    // 若已启用 NAS 权限网关，同时按当前 Agent 四维权限返回有权访问的 NAS 空间摘要
    let nasSpaces: QueryOrgResult['nasSpaces'];
    if (this.nas?.isEnabled()) {
      const spaceRows = this.db
        .prepare("SELECT * FROM nas_spaces WHERE status = 'active' ORDER BY id ASC")
        .all() as import('./nas.js').NasSpaceRow[];
      nasSpaces = [];
      for (const s of spaceRows) {
        const dec = this.nas.evaluateAgentNasAccess(actor, s);
        if (dec.allowed && dec.level) {
          nasSpaces.push({
            id: s.id,
            slug: s.slug,
            name: s.name,
            spaceType: s.space_type,
            departmentId: s.department_id,
            isSensitive: s.is_sensitive === 1,
            accessLevel: dec.level,
          });
        }
      }
    }

    return {
      scopeNote: fullOrgVisible
        ? '已返回公司活跃组织架构、基础岗位职责及当前 Agent 有权访问的协作空间（无权敏感项目已隐藏）。'
        : '已返回本部门组织信息、岗位 Agent 职责及当前 Agent 有权访问的协作空间。',
      departments: deptRows.map((d) => ({
        id: d.id,
        name: d.name,
        status: d.status,
        description: d.description,
      })),
      members,
      projects: visibleProjects,
      nasSpaces,
    };
  }

  // ---------------------------------------------------------------------------
  // DTO 水合与变更单查询（P24 / P25 / MCP get_change_set_status）
  // ---------------------------------------------------------------------------

  private hydrateChangeSet(row: ChangeSetRow): ChangeSetDto {
    const proposer = this.policy.getAgent(row.proposer_agent_id);
    const owner = this.policy.getUser(row.owner_user_id);
    const confirmer = row.confirmed_by_user_id ? this.policy.getUser(row.confirmed_by_user_id) : undefined;
    let items: StoredChangeSetItem[] = [];
    try {
      items = JSON.parse(row.items_json) as StoredChangeSetItem[];
    } catch {
      items = [];
    }

    // 若已过期则在展示态体现 expired
    const effectiveStatus =
      row.status === 'pending' && row.expires_at <= this.clock.now()
        ? 'expired'
        : row.status === 'approving'
          ? 'pending'
          : row.status;

    const itemDtos: ChangeSetItemDto[] = items.map((it) => ({
      itemId: it.itemId,
      op: it.op,
      tier: it.tier,
      highRisk: it.highRisk,
      serverSummary: it.serverSummary,
      paramsPreview: it.params,
      status: it.status,
      outputIds: it.outputIds,
      error: it.error,
    }));

    return {
      id: row.id,
      code: row.code,
      title: row.title,
      proposerAgentId: row.proposer_agent_id,
      proposerAgentName: proposer?.name ?? `Agent #${row.proposer_agent_id}`,
      proposerIsBrain: proposer?.is_brain === 1,
      ownerUserId: row.owner_user_id,
      ownerDisplayName: owner?.display_name ?? '未知员工',
      approverUserId: row.approver_user_id,
      approverRole: row.approver_role,
      status: effectiveStatus,
      hasHighRisk: row.has_high_risk === 1,
      items: itemDtos,
      confirmedByUserId: row.confirmed_by_user_id,
      confirmedByDisplayName: confirmer?.display_name ?? null,
      confirmedAt: row.confirmed_at,
      rejectReason: row.reject_reason,
      expiresAt: row.expires_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  /** P24：列出当前登录用户可查看/审批的变更单（SQL 层先过滤状态与审批口径再分页，避免被待办截断历史） */
  listChangeSetsForUser(viewerUserId: number, status?: 'pending' | 'submitted' | 'history'): ChangeSetDto[] {
    const viewer = this.policy.requireActiveUser(viewerUserId);
    this.expireStalePending();
    const now = this.clock.now();

    let rows: ChangeSetRow[];
    if (status === 'pending') {
      // 严格与顶部未审批角标同口径：仅返回「当前用户本人可拍板」的待确认单
      rows = (
        viewer.role === 'boss'
          ? this.db
              .prepare(
                `SELECT * FROM change_sets
                  WHERE status = 'pending' AND expires_at > ?
                    AND (approver_role = 'boss' OR approver_user_id = ?)
                  ORDER BY created_at DESC LIMIT 100`,
              )
              .all(now, viewer.id)
          : this.db
              .prepare(
                `SELECT * FROM change_sets
                  WHERE status = 'pending' AND expires_at > ?
                    AND approver_role = 'owner' AND approver_user_id = ?
                  ORDER BY created_at DESC LIMIT 100`,
              )
              .all(now, viewer.id)
      ) as ChangeSetRow[];
    } else if (status === 'submitted') {
      // 本人名下 Agent 发起、正等待他人（如老板）审批的单
      rows = this.db
        .prepare(
          `SELECT * FROM change_sets
            WHERE status = 'pending' AND expires_at > ?
              AND owner_user_id = ?
              AND NOT (approver_role = 'owner' AND approver_user_id = ?)
            ORDER BY created_at DESC LIMIT 100`,
        )
        .all(now, viewer.id, viewer.id) as ChangeSetRow[];
    } else if (status === 'history') {
      rows = (
        viewer.role === 'boss'
          ? this.db
              .prepare(
                `SELECT * FROM change_sets
                  WHERE (status != 'pending' OR expires_at <= ?)
                    AND (approver_role = 'boss' OR approver_user_id = ? OR owner_user_id = ?)
                  ORDER BY updated_at DESC, id DESC LIMIT 100`,
              )
              .all(now, viewer.id, viewer.id)
          : this.db
              .prepare(
                `SELECT * FROM change_sets
                  WHERE (status != 'pending' OR expires_at <= ?)
                    AND (approver_user_id = ? OR owner_user_id = ?)
                  ORDER BY updated_at DESC, id DESC LIMIT 100`,
              )
              .all(now, viewer.id, viewer.id)
      ) as ChangeSetRow[];
    } else {
      rows = (
        viewer.role === 'boss'
          ? this.db
              .prepare(
                `SELECT * FROM change_sets
                  WHERE approver_role = 'boss' OR approver_user_id = ? OR owner_user_id = ?
                  ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END, created_at DESC LIMIT 100`,
              )
              .all(viewer.id, viewer.id)
          : this.db
              .prepare(
                `SELECT * FROM change_sets
                  WHERE approver_user_id = ? OR owner_user_id = ?
                  ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END, created_at DESC LIMIT 100`,
              )
              .all(viewer.id, viewer.id)
      ) as ChangeSetRow[];
    }

    return rows.map((r) => this.hydrateChangeSet(r));
  }

  /** P25：按变更单 ID 查看详情（仅合法审批人或发起人所属员工可查看） */
  getChangeSetByIdForUser(viewerUserId: number, changeSetId: number): ChangeSetDto {
    const viewer = this.policy.requireActiveUser(viewerUserId);
    this.expireStalePending();
    const row = this.db.prepare('SELECT * FROM change_sets WHERE id = ?').get(changeSetId) as ChangeSetRow | undefined;
    if (!row) throw notFound('变更单不存在。');
    if (!this.canUserViewChangeSet(viewer, row)) {
      throw forbidden('你无权查看或审批此变更单。');
    }
    return this.hydrateChangeSet(row);
  }

  /** P25：按确认链接 token 定位变更单（H1：链接只做定位，GET 无副作用，仍须校验已登录合法审批人） */
  getChangeSetByConfirmToken(viewerUserId: number, rawToken: string): ChangeSetDto {
    const viewer = this.policy.requireActiveUser(viewerUserId);
    this.expireStalePending();
    const hash = sha256Hex((rawToken ?? '').trim());
    const row = this.db.prepare('SELECT * FROM change_sets WHERE confirm_token_hash = ?').get(hash) as
      | ChangeSetRow
      | undefined;
    if (!row) throw notFound('确认链接无效或对应的变更单不存在。');
    if (!this.canUserViewChangeSet(viewer, row)) {
      throw forbidden('当前登录账号不是该变更单的合法审批人。');
    }
    return this.hydrateChangeSet(row);
  }

  /** MCP 代办工具 3：get_change_set_status（只允许原发起 Agent 查询自身提交的变更单，绝不返回初始密码） */
  getChangeSetStatusForAgent(actor: McpActor, changeSetIdOrCode: string | number): ChangeSetDto {
    const check = this.policy.canAgentUseDelegation(actor);
    if (!check.allowed || actor.kind !== 'agent') {
      throw forbidden(check.reason ?? '当前 Agent 无权查询变更单状态。');
    }
    this.expireStalePending();

    let row: ChangeSetRow | undefined;
    if (typeof changeSetIdOrCode === 'number' || /^\d+$/.test(String(changeSetIdOrCode).trim())) {
      row = this.db.prepare('SELECT * FROM change_sets WHERE id = ?').get(Number(changeSetIdOrCode)) as
        | ChangeSetRow
        | undefined;
    } else {
      row = this.db
        .prepare('SELECT * FROM change_sets WHERE code = ?')
        .get(String(changeSetIdOrCode).trim()) as ChangeSetRow | undefined;
    }
    if (!row || row.proposer_agent_id !== actor.agentId) {
      throw notFound('变更单不存在或不属于当前 Agent。');
    }
    return this.hydrateChangeSet(row);
  }

  private canUserViewChangeSet(user: UserRow, row: ChangeSetRow): boolean {
    if (row.approver_role === 'boss' && user.role === 'boss') return true;
    if (row.approver_user_id === user.id || row.owner_user_id === user.id) return true;
    return false;
  }

  private canUserApproveChangeSet(user: UserRow, row: ChangeSetRow): boolean {
    if (user.status !== 'active' || user.must_change_password === 1) return false;
    if (row.approver_role === 'boss') return user.role === 'boss';
    return row.approver_user_id === user.id;
  }

  private expireStalePending(): void {
    const now = this.clock.now();
    this.db
      .prepare("UPDATE change_sets SET status = 'expired', updated_at = ? WHERE status = 'pending' AND expires_at <= ?")
      .run(now, now);
  }

  // ---------------------------------------------------------------------------
  // MCP 代办工具 2：submit_change_set（静态校验、动态分档、同单 $ref DAG、审批人拆单）
  // ---------------------------------------------------------------------------

  submitChangeSet(
    actor: McpActor,
    input: { title: string; items: ChangeSetItemInput[]; idempotencyKey?: string },
    baseUrl: string,
  ): SubmitChangeSetResult {
    const check = this.policy.canAgentUseDelegation(actor);
    if (!check.allowed || !check.owner || !check.agent || actor.kind !== 'agent') {
      throw forbidden(check.reason ?? '当前 Agent 未开启或无权使用 AI 代办工具。');
    }
    const owner = check.owner;
    const agent = check.agent;

    const title = (input.title ?? '').trim();
    if (!title || title.length > 120) throw invalid('变更单标题不能为空且不超过 120 个字符。');
    if (!Array.isArray(input.items) || input.items.length === 0) {
      throw invalid('变更单至少需要包含 1 条操作项（items）。');
    }
    if (input.items.length > MAX_ITEMS_PER_SET) {
      throw invalid(`单张变更单最多包含 ${MAX_ITEMS_PER_SET} 条操作项。`);
    }

    // 幂等键检查（同一 Agent 相同 idempotencyKey 直接返回原单，不重复执行）
    const idempotencyKey = input.idempotencyKey?.trim() || null;
    if (idempotencyKey) {
      if (idempotencyKey.length > 80) throw invalid('idempotencyKey 不能超过 80 个字符。');
      const dup = this.db
        .prepare('SELECT * FROM change_sets WHERE proposer_agent_id = ? AND idempotency_key = ?')
        .get(agent.id, idempotencyKey) as ChangeSetRow | undefined;
      if (dup) {
        return { changeSet: this.hydrateChangeSet(dup), confirmUrl: null, deduplicated: true };
      }
    }

    // H5：按提交 Agent 限制每小时提交单数与总项数
    const hourAgo = this.clock.now() - 3600_000;
    const recentSets = this.db
      .prepare('SELECT items_json FROM change_sets WHERE proposer_agent_id = ? AND created_at > ?')
      .all(agent.id, hourAgo) as { items_json: string }[];
    if (recentSets.length >= MAX_SETS_PER_HOUR) {
      throw conflict(`该 Agent 近 1 小时提交变更单数已达上限（${MAX_SETS_PER_HOUR} 单）。`, '请稍后再提交或合并合理项。');
    }
    let recentItems = 0;
    for (const s of recentSets) {
      try {
        recentItems += (JSON.parse(s.items_json) as unknown[]).length;
      } catch {
        /* ignore */
      }
    }
    if (recentItems + input.items.length > MAX_ITEMS_PER_HOUR) {
      throw conflict(`该 Agent 近 1 小时累计变更项已达上限（${MAX_ITEMS_PER_HOUR} 项）。`, '请稍后再提交。');
    }

    // B6：总大脑或老板名下所有管理变更单强制老板确认
    const forceBossConfirm = agent.is_brain === 1 || owner.role === 'boss';

    // 第一遍：校验 itemId 唯一性、op 合法性、$ref 前序 DAG 类型契约、白名单参数与有效差异分档
    const seenIds = new Map<string, { index: number; op: ChangeSetOp; tier: ChangeSetTier }>();
    const prepared: StoredChangeSetItem[] = [];

    for (let idx = 0; idx < input.items.length; idx++) {
      const raw = input.items[idx];
      const itemId = typeof raw.itemId === 'string' && raw.itemId.trim() ? raw.itemId.trim() : `i${idx + 1}`;
      if (!ITEM_ID_RE.test(itemId)) {
        throw invalid(`第 ${idx + 1} 项 itemId 格式无效（仅支持字母/数字/下划线/连字符，最多 32 位）。`);
      }
      if (seenIds.has(itemId)) {
        throw invalid(`变更单中存在重复的 itemId：${itemId}`);
      }
      if (!VALID_OPS.has(raw.op)) {
        throw invalid(`不支持或禁止 AI 代办的操作类型：${String(raw.op)}（切总大脑/代办开关/重设密码/签发令牌为纯人工操作）。`);
      }
      if (!raw.params || typeof raw.params !== 'object' || Array.isArray(raw.params)) {
        throw invalid(`项 ${itemId} 缺少合法的参数对象 params。`);
      }

      const analyzed = this.analyzeAndNormalizeItem(
        itemId,
        raw.op,
        raw.params,
        owner,
        seenIds,
        forceBossConfirm,
      );
      prepared.push(analyzed);
      seenIds.set(itemId, { index: idx, op: raw.op, tier: analyzed.tier });
    }

    // 隐式对象冲突收口（Codex Blocking #1）：
    // 若单内存在任意 confirm 项，所有写入同一资源（table:id）的 direct 项必须一并延迟到审批事务执行，
    // 防止前项直执自增 version 导致同单后项审批时误报 TOCTOU 版本冲突，同时杜绝未批先落库。
    const confirmTargetKeys = new Set<string>();
    for (const it of prepared) {
      if (it.tier === 'confirm') {
        for (const ev of it.expectedVersions) confirmTargetKeys.add(`${ev.table}:${ev.id}`);
      }
    }
    if (confirmTargetKeys.size > 0) {
      let changed = true;
      while (changed) {
        changed = false;
        for (const it of prepared) {
          if (it.tier !== 'direct') continue;
          const touchesConfirmResource = it.expectedVersions.some((ev) => confirmTargetKeys.has(`${ev.table}:${ev.id}`));
          if (touchesConfirmResource) {
            it.tier = 'confirm';
            for (const ev of it.expectedVersions) confirmTargetKeys.add(`${ev.table}:${ev.id}`);
            changed = true;
          }
        }
      }
    }

    // H1：审批人拆单检查（禁止将需要老板独立审批的项与其他 owner 项混在同一单）
    const confirmItems = prepared.filter((x) => x.tier === 'confirm');
    let approverRole: 'owner' | 'boss' = forceBossConfirm ? 'boss' : 'owner';
    let approverUserId: number | null = forceBossConfirm ? owner.id : owner.id;

    if (confirmItems.length > 0) {
      const hasBossOnly = confirmItems.some((x) => x.approverRole === 'boss');
      const hasOwnerOnly = confirmItems.some((x) => x.approverRole === 'owner');
      if (hasBossOnly && hasOwnerOnly && owner.role !== 'boss') {
        throw invalid(
          '变更单同时包含「需老板审批」和「需本人审批」的操作项，请按审批人拆分为两张独立变更单。',
          '请将需要老板审批的项（如恢复部门分支）单独提交一张变更单。',
        );
      }
      if (hasBossOnly) {
        approverRole = 'boss';
        approverUserId = owner.role === 'boss' ? owner.id : null;
        // H1：非老板发起恢复部门分支时，禁止夹带其他项顺带通过
        if (owner.role !== 'boss' && prepared.some((x) => x.op === 'enable_department') && prepared.length > 1) {
          throw invalid('恢复部门分支属于高危老板审批项，必须单独成单，禁止混入其他操作。');
        }
      }
    }

    const now = this.clock.now();
    const code = this.generateChangeSetCode(now);
    const rawConfirmToken = randomToken('cs_');
    const confirmTokenHash = sha256Hex(rawConfirmToken);
    const hasHighRisk = prepared.some((x) => x.highRisk) ? 1 : 0;
    const allDirect = confirmItems.length === 0;

    let changeSetId = 0;
    const directEffects = this.createPostCommitBag();

    const runSubmit = this.db.transaction(() => {
      const initStatus = allDirect ? 'executed' : 'pending';
      const res = this.db
        .prepare(
          `INSERT INTO change_sets(
            code, idempotency_key, confirm_token_hash, proposer_agent_id, proposer_token_id,
            owner_user_id, approver_user_id, approver_role, title, status, items_json,
            has_high_risk, expires_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          code,
          idempotencyKey,
          confirmTokenHash,
          agent.id,
          actor.tokenId,
          owner.id,
          approverUserId,
          approverRole,
          title,
          initStatus,
          JSON.stringify(prepared),
          hasHighRisk,
          now + CHANGESET_TTL_MS,
          now,
          now,
        );
      changeSetId = Number(res.lastInsertRowid);

      const resolvedOutputs = new Map<string, Record<string, number>>();
      const directCtx: AuditContext = {
        changeSetId,
        confirmMethod: 'agent_direct',
        actingAgentId: agent.id,
      };

      // 执行无需审批且不与待批项共享资源的独立 direct 项
      let executedAny = false;
      for (const item of prepared) {
        if (item.tier !== 'direct') continue;
        const out = this.executeSingleItem(item, owner, actor, resolvedOutputs, directCtx);
        item.status = 'executed';
        item.outputIds = out.outputIds;
        resolvedOutputs.set(item.itemId, out.outputIds);
        this.mergePostCommit(directEffects, out);
        executedAny = true;
      }

      const finalStatus = allDirect ? 'executed' : 'pending';
      this.db
        .prepare('UPDATE change_sets SET status = ?, items_json = ?, updated_at = ? WHERE id = ?')
        .run(finalStatus, JSON.stringify(prepared), now, changeSetId);

      this.audit.record({
        actor,
        action: allDirect ? 'changeset.direct_execute' : 'changeset.submit',
        targetType: 'change_set',
        targetId: changeSetId,
        after: {
          code,
          title,
          itemCount: prepared.length,
          pendingCount: confirmItems.length,
          executedDirect: executedAny,
          hasHighRisk: hasHighRisk === 1,
          approverRole,
        },
        detail: allDirect
          ? `Agent「${agent.name}」直执低风险变更单 ${code}「${title}」（共 ${prepared.length} 项）`
          : `Agent「${agent.name}」提交待确认变更单 ${code}「${title}」（共 ${prepared.length} 项，待确认 ${confirmItems.length} 项）`,
        ctx: { changeSetId, actingAgentId: agent.id },
      });
    });

    runSubmit.immediate();

    // Codex High #3：直执项提交成功后同样派发所有房间/成员/全局唤醒与断连
    this.flushPostCommit(directEffects);

    const row = this.db.prepare('SELECT * FROM change_sets WHERE id = ?').get(changeSetId) as ChangeSetRow;
    const dto = this.hydrateChangeSet(row);

    // 事务提交后广播 SSE
    this.notifier.emit({
      type: 'changeset',
      changeSetId,
      ownerUserId: owner.id,
      approverUserId,
      approverRole,
    });
    if (allDirect || directEffects.anyExecuted) {
      this.notifier.emit({ type: 'org' });
      this.notifier.emit({ type: 'structure' });
      this.notifier.emit({ type: 'global' });
      // P1-7: 直执变更（如 sysadmin Agent 停用部门分支）涉及权限收缩时必须广播 authz_changed 销毁在线保活 iframe
      if (
        directEffects.revokeCodeDeckDepartmentIds.size > 0 ||
        directEffects.revokeCodeDeckUserIds.size > 0 ||
        directEffects.disconnectUserIds.size > 0
      ) {
        this.notifier.emit({ type: 'authz_changed' });
      }
    }
    this.audit.emitChanged({ actorUserId: owner.id });

    const confirmUrl = !allDirect && baseUrl ? `${baseUrl.replace(/\/+$/, '')}/#/confirm/${rawConfirmToken}` : null;
    return { changeSet: dto, confirmUrl, deduplicated: false };
  }

  // ---------------------------------------------------------------------------
  // 批准与拒绝（B7 BEGIN IMMEDIATE 原子单次消费 + 二次全重验 + 初始密码一次性闭环）
  // ---------------------------------------------------------------------------

  approveChangeSet(
    approverUser: UserRow,
    changeSetId: number,
    method: 'web_direct' | 'confirm_link' = 'web_direct',
  ): ChangeSetApproveResultDto {
    const now = this.clock.now();
    const createdUserSecrets: CreatedUserSecretDto[] = [];
    const postCommit = this.createPostCommitBag();

    const runApprove = this.db.transaction(() => {
      // 1. 原子条件单次消费，彻底杜绝并发双批准（B7）
      const consumed = this.db
        .prepare(
          "UPDATE change_sets SET status = 'approving', updated_at = ? WHERE id = ? AND status = 'pending' AND expires_at > ?",
        )
        .run(now, changeSetId, now);

      const row = this.db.prepare('SELECT * FROM change_sets WHERE id = ?').get(changeSetId) as ChangeSetRow | undefined;
      if (!row) throw notFound('变更单不存在。');

      if (consumed.changes !== 1) {
        if (row.status === 'pending' && row.expires_at <= now) {
          this.db.prepare("UPDATE change_sets SET status = 'expired', updated_at = ? WHERE id = ?").run(now, changeSetId);
          throw conflict('该变更单已过期，无法批准。', '请让 Agent 重新发起新的变更单。');
        }
        throw conflict(`该变更单当前状态为「${row.status}」，不可重复批准。`, '请刷新确认中心查看最新状态。');
      }

      // 2. 二次校验审批人身份
      const freshApprover = this.policy.requireActiveUser(approverUser.id);
      if (!this.canUserApproveChangeSet(freshApprover, row)) {
        throw forbidden('当前账号不是该变更单的合法审批人，或账号状态不允许审批。');
      }

      // 3. 二次校验原提交令牌、Agent、代办开关、主人、任职与部门状态（B7）
      const tokenCheck = this.agents.revalidateTokenById(row.proposer_token_id);
      if (!tokenCheck.actor || tokenCheck.actor.kind !== 'agent') {
        throw conflict(`提交变更单的 Agent 令牌已失效（${tokenCheck.reason ?? '已撤销'}），拒绝执行。`, '请先排查 Agent 凭证。');
      }
      const delCheck = this.policy.canAgentUseDelegation(tokenCheck.actor);
      if (!delCheck.allowed || !delCheck.owner || !delCheck.agent || delCheck.agent.id !== row.proposer_agent_id) {
        throw conflict(`发起 Agent 已不具备代办资格（${delCheck.reason ?? '已关闭代办'}），拒绝执行。`, '请确认后重新提交。');
      }

      const items = JSON.parse(row.items_json) as StoredChangeSetItem[];

      // 4. TOCTOU 乐观锁版本校验：若关键目标在提交后已被外部修改，拒绝旧快照执行（B7 + P1-2 表名白名单）
      for (const item of items) {
        if (item.status !== 'pending') continue;
        for (const ev of item.expectedVersions) {
          if (!ALLOWED_VERSION_TABLES.has(ev.table)) {
            throw invalid(`非法的乐观锁目标表：${String(ev.table)}`);
          }
          const cur = this.db.prepare(`SELECT version FROM ${ev.table} WHERE id = ?`).get(ev.id) as
            | { version: number }
            | undefined;
          if (!cur || cur.version !== ev.version) {
            throw conflict(
              `项 ${item.itemId} 涉及的对象（${ev.table} #${ev.id}）在提交后已发生变化，为防误操作已中止执行。`,
              '请让 Agent 重新查询最新状态后提交新变更单。',
            );
          }
        }
      }

      // 5. 按序执行全部待批项（使用冻结执行人上下文防前项自提权 B7）
      const frozenExecUser: UserRow =
        row.approver_role === 'boss' && freshApprover.role === 'boss' ? { ...freshApprover } : { ...delCheck.owner };

      const resolvedOutputs = new Map<string, Record<string, number>>();
      for (const it of items) {
        if (it.status === 'executed' && it.outputIds) {
          resolvedOutputs.set(it.itemId, it.outputIds);
        }
      }

      const approveCtx: AuditContext = {
        changeSetId,
        confirmedByUserId: freshApprover.id,
        confirmedAt: now,
        confirmMethod: method,
        actingAgentId: delCheck.agent.id,
      };

      for (const item of items) {
        if (item.status !== 'pending') continue;
        const exec = this.executeSingleItem(item, frozenExecUser, tokenCheck.actor, resolvedOutputs, approveCtx);
        item.status = 'executed';
        item.outputIds = exec.outputIds;
        resolvedOutputs.set(item.itemId, exec.outputIds);
        if (exec.createdUserSecret) createdUserSecrets.push(exec.createdUserSecret);
        this.mergePostCommit(postCommit, exec);
      }

      this.db
        .prepare(
          `UPDATE change_sets
              SET status = 'approved', items_json = ?, confirmed_by_user_id = ?, confirmed_at = ?, updated_at = ?
            WHERE id = ?`,
        )
        .run(JSON.stringify(items), freshApprover.id, now, now, changeSetId);

      this.audit.record({
        actor: {
          kind: 'user',
          userId: freshApprover.id,
          username: freshApprover.username,
          displayName: freshApprover.display_name,
          role: freshApprover.role,
          isBuiltinAdmin: freshApprover.is_builtin_admin === 1,
          mustChangePassword: freshApprover.must_change_password === 1,
        },
        action: 'changeset.approve',
        targetType: 'change_set',
        targetId: changeSetId,
        after: {
          code: row.code,
          status: 'approved',
          executedItems: items.length,
          createdUsersCount: createdUserSecrets.length,
        },
        detail: `${freshApprover.display_name} 批准并原子执行变更单 ${row.code}「${row.title}」（共 ${items.length} 项）`,
        ctx: approveCtx,
      });
    });

    runApprove.immediate();

    // 6. 仅在事务成功提交后派发全部唤醒与断连（含房间暂停、全局暂停、禁言、移出、撤权）
    this.flushPostCommit(postCommit);

    const updated = this.db.prepare('SELECT * FROM change_sets WHERE id = ?').get(changeSetId) as ChangeSetRow;
    this.notifier.emit({
      type: 'changeset',
      changeSetId,
      ownerUserId: updated.owner_user_id,
      approverUserId: updated.approver_user_id,
      approverRole: updated.approver_role,
    });
    this.notifier.emit({ type: 'org' });
    this.notifier.emit({ type: 'structure' });
    this.notifier.emit({ type: 'agents' });
    this.notifier.emit({ type: 'global' });
    this.notifier.emit({ type: 'authz_changed' });
    this.notifier.emit({ type: 'nas' });
    this.audit.emitChanged({ actorUserId: approverUser.id });

    return {
      changeSet: this.hydrateChangeSet(updated),
      createdUserSecrets,
    };
  }

  rejectChangeSet(approverUser: UserRow, changeSetId: number, reasonInput?: string): ChangeSetDto {
    const freshApprover = this.policy.requireActiveUser(approverUser.id);
    const now = this.clock.now();
    const reason = (reasonInput ?? '').trim() || '审批人拒绝执行';
    if (reason.length > 300) throw invalid('拒绝原因不能超过 300 个字符。');

    const runReject = this.db.transaction(() => {
      const row = this.db.prepare('SELECT * FROM change_sets WHERE id = ?').get(changeSetId) as ChangeSetRow | undefined;
      if (!row) throw notFound('变更单不存在。');
      if (!this.canUserApproveChangeSet(freshApprover, row)) {
        throw forbidden('当前账号不是该变更单的合法审批人。');
      }
      if (row.status !== 'pending') {
        throw conflict(`该变更单当前状态为「${row.status}」，不可拒绝。`, '请刷新查看最新状态。');
      }

      const items = JSON.parse(row.items_json) as StoredChangeSetItem[];
      for (const it of items) {
        if (it.status === 'pending') it.status = 'rejected';
      }

      this.db
        .prepare(
          `UPDATE change_sets
              SET status = 'rejected', items_json = ?, reject_reason = ?, confirmed_by_user_id = ?, confirmed_at = ?, updated_at = ?
            WHERE id = ? AND status = 'pending'`,
        )
        .run(JSON.stringify(items), reason, freshApprover.id, now, now, changeSetId);

      this.audit.record({
        actor: {
          kind: 'user',
          userId: freshApprover.id,
          username: freshApprover.username,
          displayName: freshApprover.display_name,
          role: freshApprover.role,
          isBuiltinAdmin: freshApprover.is_builtin_admin === 1,
          mustChangePassword: freshApprover.must_change_password === 1,
        },
        action: 'changeset.reject',
        targetType: 'change_set',
        targetId: changeSetId,
        after: { code: row.code, status: 'rejected', reason },
        detail: `${freshApprover.display_name} 拒绝了变更单 ${row.code}「${row.title}」（理由：${reason}）`,
        ctx: { changeSetId, confirmedByUserId: freshApprover.id, confirmedAt: now, confirmMethod: 'web_direct' },
      });
    });

    runReject.immediate();

    const updated = this.db.prepare('SELECT * FROM change_sets WHERE id = ?').get(changeSetId) as ChangeSetRow;
    this.notifier.emit({
      type: 'changeset',
      changeSetId,
      ownerUserId: updated.owner_user_id,
      approverUserId: updated.approver_user_id,
      approverRole: updated.approver_role,
    });
    this.audit.emitChanged({ actorUserId: freshApprover.id });
    return this.hydrateChangeSet(updated);
  }

  // ---------------------------------------------------------------------------
  // 内部参数白名单校验、$ref DAG 校验、动态分档与服务端中文摘要生成
  // ---------------------------------------------------------------------------

  private validateIdOrRef(
    val: unknown,
    expectedOutput: RefOutputKey,
    fieldName: string,
    seenIds: Map<string, { index: number; op: ChangeSetOp; tier: ChangeSetTier }>,
  ): { value: number | ChangeSetRef; dependsOnConfirm: boolean; refLabel?: string } {
    if (isRefObj(val)) {
      const fromItem = String(val.$ref.fromItem ?? '').trim();
      const output = String(val.$ref.output ?? '').trim() as RefOutputKey;
      const prev = seenIds.get(fromItem);
      if (!prev) {
        throw invalid(`字段 ${fieldName} 引用了不存在或未在前序出现的项「${fromItem}」（严禁前向、循环或跨单引用）。`);
      }
      const produced = OP_OUTPUTS[prev.op] ?? [];
      if (!produced.includes(output)) {
        throw invalid(`字段 ${fieldName} 引用的前序项「${fromItem}（${prev.op}）」不产出 ${output}。`);
      }
      if (output !== expectedOutput) {
        throw invalid(`字段 ${fieldName} 期望类型 ${expectedOutput}，但引用了 ${output}。`);
      }
      return {
        value: { $ref: { fromItem, output } },
        dependsOnConfirm: prev.tier === 'confirm',
        refLabel: `同单项[${fromItem}].${output}`,
      };
    }
    const n = Number(val);
    if (!Number.isInteger(n) || n <= 0) {
      throw invalid(`字段 ${fieldName} 必须是正整数 ID 或合法的前序 $ref 引用。`);
    }
    return { value: n, dependsOnConfirm: false };
  }

  private resolveId(val: unknown, outputs: Map<string, Record<string, number>>): number {
    if (isRefObj(val)) {
      const rec = outputs.get(val.$ref.fromItem);
      const id = rec?.[val.$ref.output];
      if (!id) throw invalid(`无法解析前序引用 ${val.$ref.fromItem}.${val.$ref.output}。`);
      return id;
    }
    return Number(val);
  }

  private analyzeAndNormalizeItem(
    itemId: string,
    op: ChangeSetOp,
    raw: Record<string, unknown>,
    owner: UserRow,
    seenIds: Map<string, { index: number; op: ChangeSetOp; tier: ChangeSetTier }>,
    forceBossConfirm: boolean,
  ): StoredChangeSetItem {
    let tier: ChangeSetTier = 'confirm';
    let highRisk = false;
    let approverRole: 'owner' | 'boss' = forceBossConfirm ? 'boss' : 'owner';
    let serverSummary = '';
    const params: Record<string, unknown> = {};
    const expectedVersions: StoredChangeSetItem['expectedVersions'] = [];
    let dependsOnConfirm = false;

    const trackDep = (dep: boolean) => {
      if (dep) dependsOnConfirm = true;
    };

    const assertSysadminTargetBoundary = (targetUser: UserRow) => {
      if (owner.role === 'sysadmin') {
        if (targetUser.id === owner.id) {
          throw forbidden(`${itemId}: 管理员不可通过代办调整本人账号或任职。`);
        }
        if (targetUser.role !== 'employee' || targetUser.is_builtin_admin === 1) {
          throw forbidden(`${itemId}: 管理员无权对老板、其他管理员或内置账号发起该操作。`);
        }
      }
    };

    switch (op) {
      case 'create_department': {
        this.policy.requireAdminOrBoss(owner, '新建部门');
        const name = String(raw.name ?? '').trim();
        const description = String(raw.description ?? '').trim();
        if (!name || name.length > 60) throw invalid(`${itemId}: 部门名称不能为空且不超过 60 字符。`);
        params.name = name;
        params.description = description;
        tier = 'confirm';
        serverSummary = `新建部门「${name}」${description ? `（简介：${description}）` : ''}`;
        break;
      }
      case 'update_department': {
        this.policy.requireAdminOrBoss(owner, '编辑部门');
        const d = this.validateIdOrRef(raw.departmentId, 'departmentId', 'departmentId', seenIds);
        trackDep(d.dependsOnConfirm);
        params.departmentId = d.value;
        if (raw.name !== undefined) params.name = String(raw.name).trim();
        if (raw.description !== undefined) params.description = String(raw.description).trim();
        let oldName = d.refLabel ?? `#${String(d.value)}`;
        const diffs: string[] = [];
        if (typeof d.value === 'number') {
          const row = this.policy.getDepartment(d.value);
          if (!row) throw notFound(`${itemId}: 部门 #${d.value} 不存在。`);
          expectedVersions.push({ table: 'departments', id: row.id, version: row.version });
          oldName = `${row.name} (#${row.id})`;
          if (params.name !== undefined && params.name !== row.name) diffs.push(`名称「${row.name}」→「${params.name}」`);
          if (params.description !== undefined && params.description !== row.description) {
            diffs.push(`简介「${row.description || '空'}」→「${params.description || '空'}」`);
          }
        } else {
          if (params.name !== undefined) diffs.push(`新名称「${params.name}」`);
          if (params.description !== undefined) diffs.push(`新简介「${params.description}」`);
        }
        tier = forceBossConfirm || dependsOnConfirm ? 'confirm' : 'direct';
        serverSummary = `修改部门「${oldName}」：${diffs.join('，') || '无字段变化'}`;
        break;
      }
      case 'disable_department': {
        this.policy.requireAdminOrBoss(owner, '停用部门分支');
        const d = this.validateIdOrRef(raw.departmentId, 'departmentId', 'departmentId', seenIds);
        trackDep(d.dependsOnConfirm);
        params.departmentId = d.value;
        let label = d.refLabel ?? `#${String(d.value)}`;
        if (typeof d.value === 'number') {
          const row = this.policy.getDepartment(d.value);
          if (!row) throw notFound(`${itemId}: 部门 #${d.value} 不存在。`);
          expectedVersions.push({ table: 'departments', id: row.id, version: row.version });
          label = `${row.name} (#${row.id})`;
        }
        tier = forceBossConfirm || dependsOnConfirm ? 'confirm' : 'direct';
        highRisk = true;
        serverSummary = `停用部门分支「${label}」（立刻封禁该部门全部 Agent 全入口并禁止其他 Agent 在该部门项目写入）`;
        break;
      }
      case 'enable_department': {
        this.policy.requireAdminOrBoss(owner, '申请恢复部门分支');
        const d = this.validateIdOrRef(raw.departmentId, 'departmentId', 'departmentId', seenIds);
        trackDep(d.dependsOnConfirm);
        params.departmentId = d.value;
        let label = d.refLabel ?? `#${String(d.value)}`;
        if (typeof d.value === 'number') {
          const row = this.policy.getDepartment(d.value);
          if (!row) throw notFound(`${itemId}: 部门 #${d.value} 不存在。`);
          expectedVersions.push({ table: 'departments', id: row.id, version: row.version });
          label = `${row.name} (#${row.id})`;
        }
        tier = 'confirm';
        highRisk = true;
        approverRole = 'boss';
        serverSummary = `恢复已停用的部门分支「${label}」（需老板审批）`;
        break;
      }
      case 'create_user': {
        this.policy.requireAdminOrBoss(owner, '新建员工账号');
        // H3：严禁 AI 指定密码
        if ('password' in raw || 'initialPassword' in raw) {
          throw invalid(`${itemId}: 禁止 AI 指定员工口令，初始密码将由系统在人工批准后自动随机生成并一次性展示。`);
        }
        const username = String(raw.username ?? '').trim();
        const displayName = String(raw.displayName ?? '').trim();
        const role = (raw.role ? String(raw.role) : 'employee') as UserRole;
        if (!username || !displayName) throw invalid(`${itemId}: 缺少 username 或 displayName。`);
        if (owner.role === 'sysadmin' && role !== 'employee') {
          throw forbidden(`${itemId}: 管理员代办仅可申请创建普通员工账号。`);
        }
        params.username = username;
        params.displayName = displayName;
        params.role = role;
        tier = 'confirm';
        highRisk = role !== 'employee';
        if (role !== 'employee') approverRole = 'boss';
        serverSummary = `新建员工账号「${displayName}（${username}）」，角色：${role}（批准后一次性生成初始密码）`;
        break;
      }
      case 'update_user_profile': {
        this.policy.requireAdminOrBoss(owner, '修改员工资料');
        const u = this.validateIdOrRef(raw.userId, 'userId', 'userId', seenIds);
        trackDep(u.dependsOnConfirm);
        const displayName = String(raw.displayName ?? '').trim();
        if (!displayName) throw invalid(`${itemId}: displayName 不能为空。`);
        params.userId = u.value;
        params.displayName = displayName;
        let summaryTarget = u.refLabel ?? `#${String(u.value)}`;
        if (typeof u.value === 'number') {
          const row = this.policy.getUser(u.value);
          if (!row) throw notFound(`${itemId}: 员工 #${u.value} 不存在。`);
          assertSysadminTargetBoundary(row);
          expectedVersions.push({ table: 'users', id: row.id, version: row.version });
          summaryTarget = `员工 #${row.id}（${row.username}）：「${row.display_name}」→「${displayName}」`;
        } else {
          summaryTarget = `员工「${summaryTarget}」→「${displayName}」`;
        }
        tier = forceBossConfirm || dependsOnConfirm ? 'confirm' : 'direct';
        serverSummary = `修改姓名：${summaryTarget}`;
        break;
      }
      case 'update_user_role': {
        this.policy.requireBoss(owner, '变更账号系统角色');
        const u = this.validateIdOrRef(raw.userId, 'userId', 'userId', seenIds);
        trackDep(u.dependsOnConfirm);
        const role = String(raw.role ?? '') as UserRole;
        if (!['boss', 'sysadmin', 'employee'].includes(role)) throw invalid(`${itemId}: 无效角色 ${role}`);
        params.userId = u.value;
        params.role = role;
        let label = u.refLabel ?? `#${String(u.value)}`;
        if (typeof u.value === 'number') {
          const row = this.policy.getUser(u.value);
          if (!row) throw notFound(`${itemId}: 员工 #${u.value} 不存在。`);
          expectedVersions.push({ table: 'users', id: row.id, version: row.version });
          label = `${row.display_name}（当前 ${row.role} → ${role}）`;
        }
        tier = 'confirm';
        highRisk = true;
        approverRole = 'boss';
        serverSummary = `变更账号系统角色：${label}（高危权限变更）`;
        break;
      }
      case 'disable_user':
      case 'enable_user': {
        this.policy.requireAdminOrBoss(owner, op === 'disable_user' ? '停用员工账号' : '恢复员工账号');
        const u = this.validateIdOrRef(raw.userId, 'userId', 'userId', seenIds);
        trackDep(u.dependsOnConfirm);
        params.userId = u.value;
        let label = u.refLabel ?? `#${String(u.value)}`;
        if (typeof u.value === 'number') {
          const row = this.policy.getUser(u.value);
          if (!row) throw notFound(`${itemId}: 员工 #${u.value} 不存在。`);
          if (row.is_builtin_admin === 1) {
            throw forbidden(`${itemId}: 内置 admin 账号停用/恢复属于纯人工操作，禁止 AI 代办。`);
          }
          assertSysadminTargetBoundary(row);
          expectedVersions.push({ table: 'users', id: row.id, version: row.version });
          label = `${row.display_name}（${row.username}）`;
        }
        tier = 'confirm';
        highRisk = op === 'disable_user';
        serverSummary =
          op === 'disable_user'
            ? `停用员工账号「${label}」（立即踢出全部会话并永久撤销其 Agent 令牌）`
            : `恢复员工账号「${label}」（旧令牌保持撤销）`;
        break;
      }
      case 'assign_membership': {
        this.policy.requireAdminOrBoss(owner, '分配岗位任职');
        const u = this.validateIdOrRef(raw.userId, 'userId', 'userId', seenIds);
        const d = this.validateIdOrRef(raw.departmentId, 'departmentId', 'departmentId', seenIds);
        trackDep(u.dependsOnConfirm || d.dependsOnConfirm);
        const positionTitle = String(raw.positionTitle ?? '').trim();
        const isDeptHead = !!raw.isDeptHead;
        if (!positionTitle) throw invalid(`${itemId}: positionTitle 不能为空。`);
        params.userId = u.value;
        params.departmentId = d.value;
        params.positionTitle = positionTitle;
        params.isDeptHead = isDeptHead;
        let uLabel = u.refLabel ?? `#${String(u.value)}`;
        if (typeof u.value === 'number') {
          const uRow = this.policy.getUser(u.value);
          if (!uRow) throw notFound(`${itemId}: 员工 #${u.value} 不存在。`);
          assertSysadminTargetBoundary(uRow);
          uLabel = uRow.display_name;
        }
        const dLabel =
          typeof d.value === 'number' ? this.policy.getDepartment(d.value)?.name ?? `#${d.value}` : d.refLabel;
        tier = 'confirm';
        highRisk = isDeptHead;
        serverSummary = `为「${uLabel}」分配任职：${dLabel} · ${positionTitle}${isDeptHead ? '（设为部门负责人）' : ''}`;
        break;
      }
      case 'update_membership_head': {
        this.policy.requireAdminOrBoss(owner, '调整部门负责人');
        const m = this.validateIdOrRef(raw.membershipId, 'membershipId', 'membershipId', seenIds);
        trackDep(m.dependsOnConfirm);
        const isDeptHead = !!raw.isDeptHead;
        params.membershipId = m.value;
        params.isDeptHead = isDeptHead;
        tier = 'confirm';
        highRisk = isDeptHead;
        let memLabel = `#${String(m.refLabel ?? m.value)}`;
        let oldHeadLabel = '未知';
        if (typeof m.value === 'number') {
          const row = this.db
            .prepare(
              `SELECT m.user_id, m.is_dept_head, m.position_title, u.display_name AS user_name, d.name AS dept_name
               FROM memberships m JOIN users u ON u.id = m.user_id JOIN departments d ON d.id = m.department_id
               WHERE m.id = ?`,
            )
            .get(m.value) as
            | { user_id: number; is_dept_head: number; position_title: string; user_name: string; dept_name: string }
            | undefined;
          if (!row) throw notFound(`${itemId}: 任职 #${m.value} 不存在。`);
          const targetUser = this.policy.getUser(row.user_id);
          if (targetUser) assertSysadminTargetBoundary(targetUser);
          memLabel = `「${row.user_name}（${row.dept_name}·${row.position_title}，#${m.value}）」`;
          oldHeadLabel = row.is_dept_head === 1 ? '是' : '否';
        }
        serverSummary = `调整任职 ${memLabel} 部门负责人身份：${oldHeadLabel} → ${isDeptHead ? '是' : '否'}`;
        break;
      }
      case 'end_membership': {
        this.policy.requireAdminOrBoss(owner, '结束岗位任职');
        const m = this.validateIdOrRef(raw.membershipId, 'membershipId', 'membershipId', seenIds);
        trackDep(m.dependsOnConfirm);
        params.membershipId = m.value;
        tier = 'confirm';
        highRisk = true;
        let memLabel = `#${String(m.refLabel ?? m.value)}`;
        if (typeof m.value === 'number') {
          const row = this.db
            .prepare(
              `SELECT m.user_id, m.status, m.position_title, u.display_name AS user_name, d.name AS dept_name
               FROM memberships m JOIN users u ON u.id = m.user_id JOIN departments d ON d.id = m.department_id
               WHERE m.id = ?`,
            )
            .get(m.value) as
            | { user_id: number; status: string; position_title: string; user_name: string; dept_name: string }
            | undefined;
          if (!row) throw notFound(`${itemId}: 任职 #${m.value} 不存在。`);
          const targetUser = this.policy.getUser(row.user_id);
          if (targetUser) assertSysadminTargetBoundary(targetUser);
          memLabel = `「${row.user_name}（${row.dept_name}·${row.position_title}，#${m.value}）」状态 ${row.status} → ended`;
        }
        serverSummary = `结束岗位任职 ${memLabel}（同步停用绑定 Agent 并撤销令牌）`;
        break;
      }
      case 'set_membership_scopes': {
        this.policy.requireAdminOrBoss(owner, '设置岗位业务范围');
        const m = this.validateIdOrRef(raw.membershipId, 'membershipId', 'membershipId', seenIds);
        trackDep(m.dependsOnConfirm);
        if (!Array.isArray(raw.scopes)) throw invalid(`${itemId}: scopes 必须是数组。`);
        params.membershipId = m.value;
        const normalizedScopes = raw.scopes.map((s: Record<string, unknown>) => ({
          dimension: String(s.dimension ?? '') as ScopeDimension,
          value: String(s.value ?? '').trim(),
        }));
        params.scopes = normalizedScopes;
        const newScopeText =
          normalizedScopes.length > 0 ? normalizedScopes.map((s) => `${s.dimension}=${s.value}`).join('、') : '无';
        let memLabel = `#${String(m.refLabel ?? m.value)}`;
        let oldScopeText = '新建任职（无旧值）';
        if (typeof m.value === 'number') {
          const row = this.db
            .prepare(
              `SELECT m.user_id, m.position_title, u.display_name AS user_name, d.name AS dept_name
               FROM memberships m JOIN users u ON u.id = m.user_id JOIN departments d ON d.id = m.department_id
               WHERE m.id = ?`,
            )
            .get(m.value) as
            | { user_id: number; position_title: string; user_name: string; dept_name: string }
            | undefined;
          if (!row) throw notFound(`${itemId}: 任职 #${m.value} 不存在。`);
          const targetUser = this.policy.getUser(row.user_id);
          if (targetUser) assertSysadminTargetBoundary(targetUser);
          memLabel = `「${row.user_name}（${row.dept_name}·${row.position_title}，#${m.value}）」`;
          const oldRows = this.db
            .prepare('SELECT dimension, value FROM membership_scopes WHERE membership_id = ? ORDER BY id ASC')
            .all(m.value) as { dimension: string; value: string }[];
          oldScopeText = oldRows.length > 0 ? oldRows.map((s) => `${s.dimension}=${s.value}`).join('、') : '无';
        }
        tier = forceBossConfirm || dependsOnConfirm ? 'confirm' : 'direct';
        serverSummary = `更新任职 ${memLabel} 业务范围标签：旧值 [${oldScopeText}] → 新值 [${newScopeText}]`;
        break;
      }
      case 'create_project': {
        const slug = String(raw.slug ?? '').trim().toLowerCase();
        const name = String(raw.name ?? '').trim();
        const projectType = (raw.projectType ? String(raw.projectType) : 'cross_department') as ProjectType;
        const accessMode = (raw.accessMode
          ? String(raw.accessMode)
          : projectType === 'department'
            ? 'department_default'
            : 'explicit_only') as ProjectAccessMode;
        const isSensitive = !!raw.isSensitive;
        if (!slug || !name) throw invalid(`${itemId}: create_project 缺少 slug 或 name。`);
        if (isSensitive) {
          this.policy.requireBoss(owner, '新建敏感项目');
        }
        params.slug = slug;
        params.name = name;
        params.projectType = projectType;
        params.accessMode = accessMode;
        params.isSensitive = isSensitive;
        if (raw.departmentId !== undefined && raw.departmentId !== null) {
          const d = this.validateIdOrRef(raw.departmentId, 'departmentId', 'departmentId', seenIds);
          trackDep(d.dependsOnConfirm);
          params.departmentId = d.value;
        } else {
          params.departmentId = null;
        }
        if (owner.role === 'employee') {
          const headDepts = this.policy.listActiveHeadDepartmentIds(owner.id);
          if (
            projectType !== 'department' ||
            typeof params.departmentId !== 'number' ||
            !headDepts.includes(params.departmentId)
          ) {
            throw forbidden(`${itemId}: 仅老板、管理员或对应活跃部门负责人可创建该项目。`);
          }
        }
        tier = 'confirm';
        highRisk = isSensitive || projectType === 'company';
        if (isSensitive) approverRole = 'boss';
        serverSummary = `新建${isSensitive ? '【敏感】' : ''}协作项目「${name}（${slug}）」，类型：${projectType}，准入：${accessMode}（自动建默认聊天室）`;
        break;
      }
      case 'update_project': {
        const p = this.validateIdOrRef(raw.projectId, 'projectId', 'projectId', seenIds);
        trackDep(p.dependsOnConfirm);
        params.projectId = p.value;
        let prev: ProjectRow | undefined;
        if (typeof p.value === 'number') {
          prev = this.policy.getProject(p.value);
          if (!prev || !this.policy.canUserManageProject(owner, prev)) {
            throw forbidden(`${itemId}: 当前所属员工无权管理目标项目。`);
          }
          expectedVersions.push({ table: 'projects', id: prev.id, version: prev.version });
        }
        if (raw.isSensitive !== undefined && (!prev || (!!raw.isSensitive ? 1 : 0) !== prev.is_sensitive)) {
          this.policy.requireBoss(owner, '修改项目敏感保护标记');
        }
        if (owner.role === 'employee' && (raw.projectType !== undefined || raw.departmentId !== undefined)) {
          throw forbidden(`${itemId}: 普通员工或部门负责人无权变更项目类型或归属部门。`);
        }

        // B6 & Codex #12：严格字段白名单，按实际生效差异动态分档，并在摘要列明旧值 → 新值
        const diffNotes: string[] = [];
        let requiresConfirm = false;
        if (raw.name !== undefined) {
          params.name = String(raw.name).trim();
          diffNotes.push(prev ? `名称「${prev.name}」→「${params.name}」` : `名称设为「${params.name}」`);
        }
        if (raw.archived !== undefined) {
          params.archived = !!raw.archived;
          const oldArch = prev ? (prev.archived_at !== null ? '已归档' : '活跃') : '未知';
          const newArch = params.archived ? '已归档' : '活跃';
          if (!raw.archived && prev?.archived_at !== null) {
            requiresConfirm = true;
            diffNotes.push(`归档状态：${oldArch} → ${newArch}（恢复已归档项目）`);
          } else if (raw.archived) {
            diffNotes.push(`归档状态：${oldArch} → ${newArch}`);
          }
        }
        if (raw.projectType !== undefined) {
          params.projectType = String(raw.projectType) as ProjectType;
          if (!prev || params.projectType !== prev.project_type) {
            requiresConfirm = true;
            if (params.projectType === 'company') highRisk = true;
            diffNotes.push(`类型：${prev ? prev.project_type : '新建'} → ${params.projectType}`);
          }
        }
        if (raw.departmentId !== undefined) {
          let newDeptLabel = '无';
          if (raw.departmentId === null) {
            params.departmentId = null;
          } else {
            const d = this.validateIdOrRef(raw.departmentId, 'departmentId', 'departmentId', seenIds);
            trackDep(d.dependsOnConfirm);
            params.departmentId = d.value;
            newDeptLabel =
              typeof d.value === 'number'
                ? this.policy.getDepartment(d.value)?.name ?? `部门#${d.value}`
                : (d.refLabel ?? String(d.value));
          }
          const oldDeptLabel =
            prev?.department_id !== null && prev?.department_id !== undefined
              ? this.policy.getDepartment(prev.department_id)?.name ?? `部门#${prev.department_id}`
              : '无';
          requiresConfirm = true;
          diffNotes.push(`归属部门：「${oldDeptLabel}」→「${newDeptLabel}」`);
        }
        if (raw.accessMode !== undefined) {
          params.accessMode = String(raw.accessMode) as ProjectAccessMode;
          if (!prev || params.accessMode !== prev.access_mode) {
            requiresConfirm = true;
            if (params.accessMode === 'department_default') highRisk = true;
            diffNotes.push(`准入模式：${prev ? prev.access_mode : '新建'} → ${params.accessMode}`);
          }
        }
        if (raw.isSensitive !== undefined) {
          params.isSensitive = !!raw.isSensitive;
          if (!prev || (params.isSensitive ? 1 : 0) !== prev.is_sensitive) {
            requiresConfirm = true;
            highRisk = true;
            approverRole = 'boss';
            const oldSens = prev ? (prev.is_sensitive === 1 ? '开启' : '关闭') : '未知';
            const newSens = params.isSensitive ? '开启' : '关闭';
            diffNotes.push(`敏感保护：${oldSens} → ${newSens}${!params.isSensitive ? '（高危）' : ''}`);
          }
        }
        tier = forceBossConfirm || dependsOnConfirm || requiresConfirm ? 'confirm' : 'direct';
        serverSummary = `更新项目「${prev ? `${prev.name} (#${prev.id})` : p.refLabel}」：${diffNotes.join('，') || '基础信息'}`;
        break;
      }
      case 'create_room': {
        const p = this.validateIdOrRef(raw.projectId, 'projectId', 'projectId', seenIds);
        trackDep(p.dependsOnConfirm);
        const name = String(raw.name ?? '').trim();
        if (!name) throw invalid(`${itemId}: 聊天室名称不能为空。`);
        if (typeof p.value === 'number') {
          const proj = this.policy.getProject(p.value);
          if (!proj || !this.policy.canUserManageProject(owner, proj)) {
            throw forbidden(`${itemId}: 当前所属员工无权在该项目下新建聊天室。`);
          }
        }
        params.projectId = p.value;
        params.name = name;
        tier = forceBossConfirm || dependsOnConfirm ? 'confirm' : 'direct';
        serverSummary = `在项目 ${p.refLabel ?? `#${String(p.value)}`} 下新建聊天室「${name}」`;
        break;
      }
      case 'update_room': {
        const r = this.validateIdOrRef(raw.roomId, 'roomId', 'roomId', seenIds);
        trackDep(r.dependsOnConfirm);
        params.roomId = r.value;
        const diffs: string[] = [];
        let roomLabel = r.refLabel ?? `#${String(r.value)}`;
        if (typeof r.value === 'number') {
          const roomRow = this.policy.getRoom(r.value);
          if (!roomRow) throw notFound(`${itemId}: 聊天室 #${r.value} 不存在。`);
          const projRow = this.policy.getProject(roomRow.project_id);
          if (!projRow || !this.policy.canUserManageProject(owner, projRow)) {
            throw forbidden(`${itemId}: 当前所属员工无权管理目标聊天室所属项目。`);
          }
          roomLabel = `${projRow.name}/${roomRow.name} (#${roomRow.id})`;
          if (raw.name !== undefined && String(raw.name).trim() !== roomRow.name) {
            diffs.push(`名称「${roomRow.name}」→「${String(raw.name).trim()}」`);
          }
          if (raw.archived !== undefined) {
            diffs.push(raw.archived ? '归档聊天室' : '恢复已归档聊天室');
          }
        }
        if (raw.name !== undefined) params.name = String(raw.name).trim();
        let unarchive = false;
        if (raw.archived !== undefined) {
          params.archived = !!raw.archived;
          if (!raw.archived) unarchive = true;
        }
        tier = forceBossConfirm || dependsOnConfirm || unarchive ? 'confirm' : 'direct';
        serverSummary = `更新聊天室「${roomLabel}」：${diffs.join('，') || '基础设置'}`;
        break;
      }
      case 'grant_project_access': {
        const p = this.validateIdOrRef(raw.projectId, 'projectId', 'projectId', seenIds);
        trackDep(p.dependsOnConfirm);
        const subjectType = String(raw.subjectType ?? '') as GrantSubjectType;
        const grantLevel = (raw.grantLevel === 'manager' ? 'manager' : 'member') as GrantLevel;
        params.projectId = p.value;
        params.subjectType = subjectType;
        params.grantLevel = grantLevel;

        let subjectLabel = '全公司';
        if (subjectType === 'company') {
          params.subjectId = 0;
          highRisk = true;
        } else {
          const expectedOut: RefOutputKey =
            subjectType === 'user'
              ? 'userId'
              : subjectType === 'department'
                ? 'departmentId'
                : subjectType === 'membership'
                  ? 'membershipId'
                  : 'agentId';
          const s = this.validateIdOrRef(raw.subjectId, expectedOut, 'subjectId', seenIds);
          trackDep(s.dependsOnConfirm);
          params.subjectId = s.value;
          subjectLabel = s.refLabel ?? `${subjectType}#${String(s.value)}`;
          if (typeof s.value === 'number') {
            if (subjectType === 'user') subjectLabel = this.policy.getUser(s.value)?.display_name ?? subjectLabel;
            else if (subjectType === 'department') subjectLabel = this.policy.getDepartment(s.value)?.name ?? subjectLabel;
            else if (subjectType === 'agent') {
              const ag = this.policy.getAgent(s.value);
              subjectLabel = ag ? `${ag.name}${ag.is_brain ? '（总大脑）' : ''}` : subjectLabel;
              if (ag?.is_brain === 1) {
                highRisk = true;
                approverRole = 'boss';
              }
            }
          }
        }

        let projLabel = p.refLabel ?? `#${String(p.value)}`;
        if (typeof p.value === 'number') {
          const proj = this.policy.getProject(p.value);
          if (!proj || !this.policy.canUserManageProject(owner, proj)) {
            throw forbidden(`${itemId}: 当前所属员工无权管理该项目或目标项目不可见。`);
          }
          if (proj.is_sensitive === 1 && owner.role !== 'boss') {
            throw forbidden(`${itemId}: 敏感项目仅允许老板管理授权。`);
          }
          expectedVersions.push({ table: 'projects', id: proj.id, version: proj.version });
          projLabel = `${proj.name} (#${proj.id})`;
          if (proj.is_sensitive === 1) {
            highRisk = true;
            approverRole = 'boss';
          }
        }
        if (grantLevel === 'manager') highRisk = true;

        tier = 'confirm';
        serverSummary = `授予「${subjectLabel}」访问项目「${projLabel}」（级别：${grantLevel === 'manager' ? '项目管理者' : '成员'}）`;
        break;
      }
      case 'revoke_project_access': {
        const grantId = Number(raw.grantId);
        if (!Number.isInteger(grantId) || grantId <= 0) throw invalid(`${itemId}: 无效的 grantId。`);
        params.grantId = grantId;
        tier = forceBossConfirm ? 'confirm' : 'direct';
        const gRow = this.db
          .prepare('SELECT resource_id, subject_type, subject_id, grant_level FROM access_grants WHERE id = ?')
          .get(grantId) as
          | { resource_id: number; subject_type: string; subject_id: number; grant_level: string }
          | undefined;
        if (!gRow) throw notFound(`${itemId}: 项目授权记录 #${grantId} 不存在。`);
        const gProj = this.policy.getProject(gRow.resource_id);
        if (!gProj || !this.policy.canUserManageProject(owner, gProj) || (gProj.is_sensitive === 1 && owner.role !== 'boss')) {
          throw forbidden(`${itemId}: 当前所属员工无权撤销该项目的授权记录。`);
        }
        {
          const projName = `${gProj.name} (${gProj.slug})`;
          let subjDesc = `${gRow.subject_type} #${gRow.subject_id}`;
          if (gRow.subject_type === 'user') {
            const u = this.policy.getUser(gRow.subject_id);
            if (u) subjDesc = `员工「${u.display_name}」(${u.username})`;
          } else if (gRow.subject_type === 'department') {
            const d = this.policy.getDepartment(gRow.subject_id);
            if (d) subjDesc = `部门「${d.name}」`;
          } else if (gRow.subject_type === 'agent') {
            const ag = this.policy.getAgent(gRow.subject_id);
            if (ag) subjDesc = `Agent「${ag.name}」(#${ag.id})`;
          } else if (gRow.subject_type === 'company') {
            subjDesc = '全公司成员';
          }
          const levelText = gRow.grant_level === 'manager' ? '项目管理者' : '成员';
          serverSummary = `撤销项目「${projName}」对${subjDesc}的${levelText}授权（记录 #${grantId}）`;
        }
        break;
      }
      case 'lift_access_deny': {
        const denyId = Number(raw.denyId);
        if (!Number.isInteger(denyId) || denyId <= 0) throw invalid(`${itemId}: 无效的 denyId。`);
        params.denyId = denyId;
        tier = 'confirm';
        highRisk = true;
        const dRow = this.db
          .prepare('SELECT resource_type, resource_id, subject_type, subject_id FROM access_denies WHERE id = ?')
          .get(denyId) as
          | { resource_type: string; resource_id: number; subject_type: string; subject_id: number }
          | undefined;
        if (!dRow) throw notFound(`${itemId}: 拒绝记录 #${denyId} 不存在。`);
        let denyProj = dRow.resource_type === 'project' ? this.policy.getProject(dRow.resource_id) : undefined;
        let denyRoomName = '';
        if (dRow.resource_type === 'room') {
          const rm = this.policy.getRoom(dRow.resource_id);
          if (rm) {
            denyRoomName = rm.name;
            denyProj = this.policy.getProject(rm.project_id);
          }
        }
        if (!denyProj || !this.policy.canUserManageProject(owner, denyProj) || (denyProj.is_sensitive === 1 && owner.role !== 'boss')) {
          throw forbidden(`${itemId}: 当前所属员工无权解除该目标的拒绝记录。`);
        }
        {
          const resDesc =
            dRow.resource_type === 'room' && denyRoomName
              ? `项目「${denyProj.name}」聊天室「${denyRoomName}」`
              : `项目「${denyProj.name}」(${denyProj.slug})`;
          let subjDesc = `${dRow.subject_type} #${dRow.subject_id}`;
          if (dRow.subject_type === 'user') {
            const u = this.policy.getUser(dRow.subject_id);
            if (u) subjDesc = `员工「${u.display_name}」`;
          } else if (dRow.subject_type === 'agent') {
            const ag = this.policy.getAgent(dRow.subject_id);
            if (ag) subjDesc = `Agent「${ag.name}」`;
          }
          serverSummary = `解除${resDesc}对${subjDesc}的拒绝记录（#${denyId}）并重新准入`;
        }
        break;
      }
      case 'remove_room_member': {
        const r = this.validateIdOrRef(raw.roomId, 'roomId', 'roomId', seenIds);
        trackDep(r.dependsOnConfirm);
        const participantId = Number(raw.participantId);
        if (!Number.isInteger(participantId) || participantId <= 0) throw invalid(`${itemId}: 无效的 participantId。`);
        params.roomId = r.value;
        params.participantId = participantId;
        params.reason = String(raw.reason ?? '').trim();
        tier = forceBossConfirm || dependsOnConfirm ? 'confirm' : 'direct';
        if (typeof r.value === 'number') {
          const rm = this.policy.getRoom(r.value);
          const proj = rm ? this.policy.getProject(rm.project_id) : undefined;
          if (!proj || !this.policy.canUserManageProject(owner, proj)) {
            throw forbidden(`${itemId}: 当前所属员工无权管理该聊天室成员。`);
          }
        }
        const pInfo = this.db
          .prepare('SELECT p.project_id, p.session_name, a.name AS agent_name FROM participants p LEFT JOIN agents a ON a.id = p.agent_id WHERE p.id = ?')
          .get(participantId) as { project_id: number; session_name: string; agent_name: string | null } | undefined;
        if (pInfo) {
          const pProj = this.policy.getProject(pInfo.project_id);
          if (!pProj || !this.policy.canUserManageProject(owner, pProj)) {
            throw forbidden(`${itemId}: 当前所属员工无权操作该成员。`);
          }
        }
        const pDesc = pInfo ? `${pInfo.agent_name ?? pInfo.session_name} (p${participantId})` : `p${participantId}`;
        serverSummary = `将成员「${pDesc}」移出聊天室 ${r.refLabel ?? `r${String(r.value)}`}（写入拒绝名单）`;
        break;
      }
      case 'mute_participant':
      case 'unmute_participant': {
        const participantId = Number(raw.participantId);
        if (!Number.isInteger(participantId) || participantId <= 0) throw invalid(`${itemId}: 无效的 participantId。`);
        params.participantId = participantId;
        tier = forceBossConfirm || op === 'unmute_participant' ? 'confirm' : 'direct';
        const pRow = this.db
          .prepare(
            `SELECT p.project_id, p.session_name, p.muted, a.name AS agent_name, pr.name AS proj_name, r.name AS room_name
             FROM participants p
             LEFT JOIN agents a ON a.id = p.agent_id
             LEFT JOIN projects pr ON pr.id = p.project_id
             LEFT JOIN rooms r ON r.id = p.current_room_id
             WHERE p.id = ?`,
          )
          .get(participantId) as
          | { project_id: number; session_name: string; muted: number; agent_name: string | null; proj_name: string | null; room_name: string | null }
          | undefined;
        if (!pRow) throw notFound(`${itemId}: 参与者 p${participantId} 不存在。`);
        const pProj = this.policy.getProject(pRow.project_id);
        if (!pProj || !this.policy.canUserManageProject(owner, pProj)) {
          throw forbidden(`${itemId}: 当前所属员工无权禁言或解禁该参与者。`);
        }
        {
          const who = pRow.agent_name ? `${pRow.agent_name}/${pRow.session_name}` : pRow.session_name;
          const loc = [pRow.proj_name ? `项目「${pRow.proj_name}」` : '', pRow.room_name ? `聊天室「${pRow.room_name}」` : '']
            .filter(Boolean)
            .join('');
          const prevStatus = pRow.muted ? '已禁言' : '正常发言';
          const nextStatus = op === 'mute_participant' ? '已禁言' : '正常发言';
          serverSummary = `${op === 'mute_participant' ? '禁言' : '解除禁言'}${loc}成员「${who}」(p${participantId})（状态：${prevStatus} → ${nextStatus}）`;
        }
        break;
      }
      case 'pause_room':
      case 'resume_room': {
        const r = this.validateIdOrRef(raw.roomId, 'roomId', 'roomId', seenIds);
        trackDep(r.dependsOnConfirm);
        if (typeof r.value === 'number') {
          const rm = this.policy.getRoom(r.value);
          const proj = rm ? this.policy.getProject(rm.project_id) : undefined;
          if (!proj || !this.policy.canUserManageProject(owner, proj)) {
            throw forbidden(`${itemId}: 当前所属员工无权暂停或恢复该聊天室。`);
          }
        }
        params.roomId = r.value;
        if (raw.reason !== undefined) params.reason = String(raw.reason).trim();
        tier = forceBossConfirm || dependsOnConfirm || op === 'resume_room' ? 'confirm' : 'direct';
        serverSummary = `${op === 'pause_room' ? '暂停' : '恢复'}聊天室 ${r.refLabel ?? `r${String(r.value)}`}`;
        break;
      }
      case 'set_global_pause': {
        const paused = !!raw.paused;
        this.policy.requireAdminOrBoss(owner, paused ? '触发全公司 AI 全局暂停' : '恢复全公司 AI 全局运行');
        params.paused = paused;
        params.reason = String(raw.reason ?? '').trim();
        // 紧急全局暂停可直执（非总大脑），恢复运行必须人工确认（B6/H5）
        tier = forceBossConfirm || !paused ? 'confirm' : 'direct';
        highRisk = !paused;
        serverSummary = paused ? `触发全公司 AI 全局暂停（原因：${params.reason || '代办暂停'}）` : '恢复全公司 AI 全局运行';
        break;
      }
      case 'update_guard_limits': {
        const scope = raw.roomId !== undefined ? 'room' : 'global';
        if (scope === 'room') {
          const r = this.validateIdOrRef(raw.roomId, 'roomId', 'roomId', seenIds);
          trackDep(r.dependsOnConfirm);
          if (typeof r.value === 'number') {
            const rm = this.policy.getRoom(r.value);
            const proj = rm ? this.policy.getProject(rm.project_id) : undefined;
            if (!proj || !this.policy.canUserManageProject(owner, proj)) {
              throw forbidden(`${itemId}: 当前所属员工无权修改该聊天室的安全限制。`);
            }
          }
          params.roomId = r.value;
        } else {
          this.policy.requireAdminOrBoss(owner, '调整全局安全限制');
        }
        const patch = raw.limits as Record<string, unknown> | undefined;
        if (!patch || typeof patch !== 'object') throw invalid(`${itemId}: 缺少 limits 参数对象。`);
        const current = this.chat.getGlobalLimits();
        const normalizedPatch: Record<string, number> = {};
        let relaxed = false;
        const changes: string[] = [];
        for (const [k, v] of Object.entries(patch)) {
          if (!(k in DEFAULT_LIMITS)) throw invalid(`${itemId}: 未知限制项 ${k}`);
          const num = validateLimitValue(k as keyof Limits, v);
          normalizedPatch[k] = num;
          const prevVal = current[k as keyof Limits];
          if (isLimitRelaxed(k as keyof Limits, prevVal, num)) relaxed = true;
          changes.push(`${k}: ${prevVal}→${num}`);
        }
        params.limits = normalizedPatch;
        // B6：放宽任意 Guard 限制必须确认且标高危
        tier = forceBossConfirm || dependsOnConfirm || relaxed ? 'confirm' : 'direct';
        highRisk = relaxed;
        serverSummary = `${relaxed ? '【放宽安全限制】' : '收紧安全限制'}调整${scope === 'room' ? '聊天室' : '全局'} Guard 参数：${changes.join('，')}`;
        break;
      }
      case 'revoke_token': {
        const tokenId = Number(raw.tokenId);
        if (!Number.isInteger(tokenId) || tokenId <= 0) throw invalid(`${itemId}: 无效的 tokenId。`);
        params.tokenId = tokenId;
        tier = forceBossConfirm ? 'confirm' : 'direct';
        const tRow = this.db
          .prepare(
            `SELECT m.name, m.label, m.agent_id, a.name AS agent_name, u.display_name AS owner_name
             FROM machines m
             LEFT JOIN agents a ON a.id = m.agent_id
             LEFT JOIN users u ON u.id = a.user_id
             WHERE m.id = ?`,
          )
          .get(tokenId) as
          | { name: string; label: string | null; agent_id: number | null; agent_name: string | null; owner_name: string | null }
          | undefined;
        if (!tRow) throw notFound(`${itemId}: 令牌 #${tokenId} 不存在。`);
        if (tRow.agent_id) {
          const targetAgent = this.policy.getAgent(tRow.agent_id);
          if (!targetAgent) throw forbidden(`${itemId}: 当前所属员工无权撤销该令牌。`);
          const perm = this.policy.canRevokeAgentOrToken(owner, targetAgent);
          if (!perm.allowed) throw forbidden(`${itemId}: ${perm.reason ?? '当前所属员工无权撤销该令牌。'}`);
        } else {
          this.policy.requireBoss(owner, '撤销旧兼容令牌');
        }
        {
          const agentPart = tRow.agent_name
            ? `Agent「${tRow.agent_name}」${tRow.owner_name ? `（归属 ${tRow.owner_name}）` : ''}`
            : '旧兼容令牌';
          const tokPart = tRow.label ? `「${tRow.label}」(${tRow.name})` : tRow.name;
          serverSummary = `撤销 ${agentPart} 的接入令牌 ${tokPart}（#${tokenId}）`;
        }
        break;
      }
      case 'disable_agent':
      case 'enable_agent': {
        const a = this.validateIdOrRef(raw.agentId, 'agentId', 'agentId', seenIds);
        trackDep(a.dependsOnConfirm);
        params.agentId = a.value;
        let label = a.refLabel ?? `#${String(a.value)}`;
        if (typeof a.value === 'number') {
          const ag = this.policy.getAgent(a.value);
          if (!ag) throw forbidden(`${itemId}: 当前所属员工无权停用或启用该 Agent。`);
          const perm = this.policy.canRevokeAgentOrToken(owner, ag);
          if (!perm.allowed) throw forbidden(`${itemId}: ${perm.reason ?? '当前所属员工无权停用或启用该 Agent。'}`);
          expectedVersions.push({ table: 'agents', id: ag.id, version: ag.version });
          label = `${ag.name} (#${ag.id})`;
        }
        tier = forceBossConfirm || dependsOnConfirm || op === 'enable_agent' ? 'confirm' : 'direct';
        serverSummary = `${op === 'disable_agent' ? '停用' : '重新启用'} Agent「${label}」`;
        break;
      }
      case 'grant_nas_access': {
        if (!this.nas || !this.nas.isEnabled()) {
          throw forbidden(`${itemId}: NAS 文件权限网关尚未启用，无法提交 NAS 授权申请。`);
        }
        const rawSpace = raw.spaceId ?? raw.space;
        if (rawSpace === undefined || rawSpace === null || String(rawSpace).trim() === '') {
          throw invalid(`${itemId}: 缺少目标 NAS 空间 spaceId 或 slug。`);
        }
        const space = this.nas.resolveSpaceByIdOrSlug(
          typeof rawSpace === 'number' ? rawSpace : String(rawSpace),
        );
        // P0-4：敏感空间或不存在空间对非老板跨部申请抛同形 notFound 防存在性枚举
        if (!space || space.status !== 'active') {
          throw notFound(`${itemId}: 目标 NAS 空间不存在或不可申请。`);
        }
        const canManage = this.nas.canUserManageSpace(owner, space);
        if (!canManage && space.is_sensitive === 1) {
          throw notFound(`${itemId}: 目标 NAS 空间不存在或不可申请。`);
        }

        const subjectType = String(raw.subjectType ?? '').trim() as NasGrantSubjectType;
        if (!['user', 'department', 'agent', 'company'].includes(subjectType)) {
          throw invalid(`${itemId}: 无效的 NAS 授权主体类型。`);
        }
        const accessLevel: NasAccessLevel = raw.accessLevel === 'rw' ? 'rw' : 'ro';
        const now = this.clock.now();
        let expiresAt: number | null = null;
        if (raw.expiresAt !== undefined && raw.expiresAt !== null) {
          expiresAt = Number(raw.expiresAt);
        } else if (raw.durationHours !== undefined && raw.durationHours !== null) {
          const hrs = Number(raw.durationHours);
          if (!Number.isFinite(hrs) || hrs <= 0 || hrs > 24 * 365) {
            throw invalid(`${itemId}: durationHours 必须在 1 到 8760 小时之间。`);
          }
          expiresAt = now + Math.round(hrs * 3600 * 1000);
        }
        if (expiresAt !== null && (!Number.isFinite(expiresAt) || expiresAt <= now)) {
          throw invalid(`${itemId}: NAS 授权过期时间必须晚于当前时间。`);
        }

        let subjectId = 0;
        let subjectLabel = '全公司成员';
        if (subjectType !== 'company') {
          const expectedOut: RefOutputKey =
            subjectType === 'user' ? 'userId' : subjectType === 'department' ? 'departmentId' : 'agentId';
          const s = this.validateIdOrRef(raw.subjectId, expectedOut, 'subjectId', seenIds);
          trackDep(s.dependsOnConfirm);
          if (typeof s.value !== 'number') {
            throw invalid(`${itemId}: NAS 授权主体暂不支持未落库的前序 $ref，请先确认主体存在。`);
          }
          subjectId = s.value;
          if (subjectType === 'user') {
            const u = this.policy.getUser(subjectId);
            if (!u) throw notFound(`${itemId}: 目标员工不存在。`);
            if (owner.role === 'sysadmin' && (u.id === owner.id || u.role === 'sysadmin')) {
              throw forbidden(`${itemId}: 管理员不可给自己或其他管理员申请 NAS 业务内容权限。`);
            }
            subjectLabel = `员工「${u.display_name}」(${u.username})`;
          } else if (subjectType === 'department') {
            const d = this.policy.getDepartment(subjectId);
            if (!d) throw notFound(`${itemId}: 目标部门不存在。`);
            subjectLabel = `部门「${d.name}」`;
          } else if (subjectType === 'agent') {
            const ag = this.policy.getAgent(subjectId);
            if (!ag) throw notFound(`${itemId}: 目标 Agent 不存在。`);
            if (ag.is_brain === 1) {
              highRisk = true;
              approverRole = 'boss';
            }
            const agOwner = this.policy.getUser(ag.user_id);
            if (owner.role === 'sysadmin' && agOwner && (agOwner.id === owner.id || agOwner.role === 'sysadmin')) {
              throw forbidden(`${itemId}: 管理员不可给本人或其他管理员名下 Agent 申请 NAS 权限。`);
            }
            subjectLabel = `Agent「${ag.name}」${ag.is_brain ? '（总大脑）' : ''}`;
          }
        }

        if (!canManage) {
          // 跨部门非管理申请人：仅允许替自己、自己的 Agent 或本人担任活跃负责人的部门申请，并强制由老板审批
          let selfScoped = false;
          if (subjectType === 'user' && subjectId === owner.id) selfScoped = true;
          if (subjectType === 'agent') {
            const ag = this.policy.getAgent(subjectId);
            if (ag && ag.user_id === owner.id) selfScoped = true;
          }
          if (subjectType === 'department' && this.policy.listActiveHeadDepartmentIds(owner.id).includes(subjectId)) {
            selfScoped = true;
          }
          if (!selfScoped) {
            throw forbidden(`${itemId}: 跨部门申请 NAS 权限时，仅允许为本人、本人名下 Agent 或本人负责的部门提交申请。`);
          }
          approverRole = 'boss';
        }

        if (space.is_sensitive === 1) {
          if (owner.role !== 'boss') throw notFound(`${itemId}: 目标 NAS 空间不存在或不可申请。`);
          if (subjectType !== 'user' && subjectType !== 'agent') {
            throw forbidden(`${itemId}: 敏感 NAS 空间禁止按部门或全公司批量授权。`);
          }
          highRisk = true;
          approverRole = 'boss';
        }
        if (accessLevel === 'rw') highRisk = true;

        const reason = String(raw.reason ?? '').trim().slice(0, 240);
        params.spaceId = space.id;
        params.subjectType = subjectType;
        params.subjectId = subjectId;
        params.accessLevel = accessLevel;
        params.expiresAt = expiresAt;
        params.reason = reason;
        expectedVersions.push({ table: 'nas_spaces', id: space.id, version: space.version });
        tier = 'confirm';
        const expText = expiresAt ? `，有效期至 ${new Date(expiresAt).toLocaleString('zh-CN')}` : '，长期有效';
        serverSummary = `授予${subjectLabel}访问 NAS 空间「${space.name}」(${space.slug})（权限：${accessLevel === 'rw' ? '读写 rw' : '只读 ro'}${expText}${reason ? `；事由：${reason}` : ''}）`;
        break;
      }
      case 'revoke_nas_access': {
        if (!this.nas || !this.nas.isEnabled()) {
          throw forbidden(`${itemId}: NAS 文件权限网关尚未启用。`);
        }
        const grantId = Number(raw.grantId);
        if (!Number.isInteger(grantId) || grantId <= 0) throw invalid(`${itemId}: 无效的 NAS 授权记录 grantId。`);
        const gRow = this.db
          .prepare('SELECT id, space_id, subject_type, subject_id, access_level FROM nas_access_grants WHERE id = ?')
          .get(grantId) as
          | { id: number; space_id: number; subject_type: string; subject_id: number; access_level: string }
          | undefined;
        if (!gRow) throw notFound(`${itemId}: NAS 授权记录 #${grantId} 不存在。`);
        const space = this.nas.getSpace(gRow.space_id);
        if (!space) throw notFound(`${itemId}: 所属 NAS 空间不存在。`);
        if (!this.nas.canUserManageSpace(owner, space)) {
          if (space.is_sensitive === 1) throw notFound(`${itemId}: NAS 授权记录不存在或无权操作。`);
          throw forbidden(`${itemId}: 当前所属员工无权撤销该 NAS 空间的授权记录。`);
        }
        if (space.is_sensitive === 1) approverRole = 'boss';
        params.grantId = grantId;
        expectedVersions.push({ table: 'nas_spaces', id: space.id, version: space.version });
        tier = forceBossConfirm ? 'confirm' : 'direct';
        serverSummary = `撤销 NAS 空间「${space.name}」(${space.slug}) 的授权记录 #${grantId}（${gRow.subject_type} #${gRow.subject_id} · ${gRow.access_level}）`;
        break;
      }
    }

    return {
      itemId,
      op,
      tier,
      highRisk,
      approverRole,
      serverSummary,
      params,
      expectedVersions,
      status: 'pending',
    };
  }

  private createPostCommitBag() {
    return {
      anyExecuted: false,
      wakeAll: false,
      wakeAgentIds: new Set<number>(),
      wakeTokenIds: new Set<number>(),
      wakeRoomIds: new Set<number>(),
      wakeParticipantIds: new Set<number>(),
      disconnectUserIds: new Set<number>(),
      revokeCodeDeckUserIds: new Set<number>(),
      revokeCodeDeckDepartmentIds: new Set<number>(),
    };
  }

  private mergePostCommit(
    bag: ReturnType<ChangeSetService['createPostCommitBag']>,
    exec: {
      wakeAll?: boolean;
      wakeAgentIds?: number[];
      wakeTokenIds?: number[];
      wakeRoomIds?: number[];
      wakeParticipantIds?: number[];
      disconnectUserIds?: number[];
      revokeCodeDeckUserIds?: number[];
      revokeCodeDeckDepartmentIds?: number[];
    },
  ): void {
    bag.anyExecuted = true;
    if (exec.wakeAll) bag.wakeAll = true;
    for (const id of exec.wakeAgentIds ?? []) bag.wakeAgentIds.add(id);
    for (const id of exec.wakeTokenIds ?? []) bag.wakeTokenIds.add(id);
    for (const id of exec.wakeRoomIds ?? []) bag.wakeRoomIds.add(id);
    for (const id of exec.wakeParticipantIds ?? []) bag.wakeParticipantIds.add(id);
    for (const id of exec.disconnectUserIds ?? []) bag.disconnectUserIds.add(id);
    for (const id of exec.revokeCodeDeckUserIds ?? []) bag.revokeCodeDeckUserIds.add(id);
    for (const id of exec.revokeCodeDeckDepartmentIds ?? []) bag.revokeCodeDeckDepartmentIds.add(id);
  }

  private flushPostCommit(bag: ReturnType<ChangeSetService['createPostCommitBag']>): void {
    if (bag.wakeAll) this.notifier.wakeAll();
    for (const aid of bag.wakeAgentIds) this.notifier.wakeAgent(aid);
    for (const tid of bag.wakeTokenIds) this.notifier.wakeToken(tid);
    for (const rid of bag.wakeRoomIds) this.notifier.wakeRoom(rid);
    for (const pid of bag.wakeParticipantIds) this.notifier.wakeParticipant(pid);
    for (const uid of bag.disconnectUserIds) this.notifier.disconnectUser(uid);
    if (bag.revokeCodeDeckUserIds.size > 0) {
      this.codeDeckRevocationHooks?.revokeUsers([...bag.revokeCodeDeckUserIds], 'changeset_executed');
    }
    for (const deptId of bag.revokeCodeDeckDepartmentIds) {
      this.codeDeckRevocationHooks?.revokeDepartmentMembers(deptId, 'changeset_department_disabled');
    }
  }

  /** 在当前事务内执行单条变更项，返回产出 ID、一次性初始密码及提交后唤醒清单 */
  private executeSingleItem(
    item: StoredChangeSetItem,
    execUser: UserRow,
    agentActor: AgentActor,
    resolvedOutputs: Map<string, Record<string, number>>,
    ctx: AuditContext,
  ): {
    outputIds: Record<string, number>;
    createdUserSecret?: CreatedUserSecretDto;
    wakeAll?: boolean;
    wakeAgentIds?: number[];
    wakeTokenIds?: number[];
    wakeRoomIds?: number[];
    wakeParticipantIds?: number[];
    disconnectUserIds?: number[];
    revokeCodeDeckUserIds?: number[];
    revokeCodeDeckDepartmentIds?: number[];
  } {
    const p = item.params;
    switch (item.op) {
      case 'create_department': {
        const d = this.org.createDepartment(
          execUser,
          { name: String(p.name), description: String(p.description ?? '') },
          agentActor,
          ctx,
        );
        return { outputIds: { departmentId: d.id } };
      }
      case 'update_department': {
        const deptId = this.resolveId(p.departmentId, resolvedOutputs);
        this.org.updateDepartment(
          execUser,
          deptId,
          {
            name: p.name !== undefined ? String(p.name) : undefined,
            description: p.description !== undefined ? String(p.description) : undefined,
          },
          agentActor,
          ctx,
        );
        return { outputIds: { departmentId: deptId } };
      }
      case 'disable_department': {
        const deptId = this.resolveId(p.departmentId, resolvedOutputs);
        this.org.disableDepartment(execUser, deptId, agentActor, ctx);
        const agentRows = this.db
          .prepare('SELECT a.id FROM agents a JOIN memberships m ON m.id = a.membership_id WHERE m.department_id = ?')
          .all(deptId) as { id: number }[];
        const roomRows = this.db
          .prepare('SELECT r.id FROM rooms r JOIN projects p ON p.id = r.project_id WHERE p.department_id = ?')
          .all(deptId) as { id: number }[];
        return {
          outputIds: { departmentId: deptId },
          wakeAgentIds: agentRows.map((x) => x.id),
          wakeRoomIds: roomRows.map((x) => x.id),
          revokeCodeDeckDepartmentIds: [deptId],
        };
      }
      case 'enable_department': {
        const deptId = this.resolveId(p.departmentId, resolvedOutputs);
        this.org.enableDepartment(execUser, deptId, agentActor, ctx);
        return { outputIds: { departmentId: deptId } };
      }
      case 'create_user': {
        const { user, initialPassword } = this.org.createUser(
          execUser,
          { username: String(p.username), displayName: String(p.displayName), role: p.role as UserRole },
          agentActor,
          ctx,
        );
        return {
          outputIds: { userId: user.id },
          createdUserSecret: {
            userId: user.id,
            username: user.username,
            displayName: user.displayName,
            initialPassword,
          },
        };
      }
      case 'update_user_profile': {
        const userId = this.resolveId(p.userId, resolvedOutputs);
        this.org.updateUserProfile(execUser, userId, { displayName: String(p.displayName) }, agentActor, ctx);
        return { outputIds: { userId } };
      }
      case 'update_user_role': {
        const userId = this.resolveId(p.userId, resolvedOutputs);
        this.org.updateUserRole(execUser, userId, p.role as UserRole, agentActor, ctx);
        return { outputIds: { userId }, revokeCodeDeckUserIds: [userId] };
      }
      case 'disable_user': {
        const userId = this.resolveId(p.userId, resolvedOutputs);
        const agents = this.db.prepare('SELECT id FROM agents WHERE user_id = ?').all(userId) as { id: number }[];
        this.org.disableUser(execUser, userId, agentActor, ctx);
        return {
          outputIds: { userId },
          wakeAgentIds: agents.map((a) => a.id),
          disconnectUserIds: [userId],
          revokeCodeDeckUserIds: [userId],
        };
      }
      case 'enable_user': {
        const userId = this.resolveId(p.userId, resolvedOutputs);
        this.org.enableUser(execUser, userId, agentActor, ctx);
        return { outputIds: { userId } };
      }
      case 'assign_membership': {
        const userId = this.resolveId(p.userId, resolvedOutputs);
        const departmentId = this.resolveId(p.departmentId, resolvedOutputs);
        const m = this.org.assignMembership(
          execUser,
          { userId, departmentId, positionTitle: String(p.positionTitle), isDeptHead: !!p.isDeptHead },
          agentActor,
          ctx,
        );
        return { outputIds: { membershipId: m.id } };
      }
      case 'update_membership_head': {
        const membershipId = this.resolveId(p.membershipId, resolvedOutputs);
        this.org.updateMembershipHead(execUser, membershipId, !!p.isDeptHead, agentActor, ctx);
        return { outputIds: { membershipId } };
      }
      case 'end_membership': {
        const membershipId = this.resolveId(p.membershipId, resolvedOutputs);
        const mRow = this.db.prepare('SELECT user_id FROM memberships WHERE id = ?').get(membershipId) as
          | { user_id: number }
          | undefined;
        const agents = this.db.prepare('SELECT id FROM agents WHERE membership_id = ?').all(membershipId) as { id: number }[];
        this.org.endMembership(execUser, membershipId, agentActor, ctx);
        return {
          outputIds: { membershipId },
          wakeAgentIds: agents.map((a) => a.id),
          revokeCodeDeckUserIds: mRow ? [mRow.user_id] : [],
        };
      }
      case 'set_membership_scopes': {
        const membershipId = this.resolveId(p.membershipId, resolvedOutputs);
        this.org.setMembershipScopes(
          execUser,
          membershipId,
          p.scopes as { dimension: ScopeDimension; value: string }[],
          agentActor,
          ctx,
        );
        return { outputIds: { membershipId } };
      }
      case 'create_project': {
        const departmentId =
          p.departmentId !== null && p.departmentId !== undefined ? this.resolveId(p.departmentId, resolvedOutputs) : null;
        const created = this.chat.createProject(
          execUser,
          {
            slug: String(p.slug),
            name: String(p.name),
            projectType: p.projectType as ProjectType,
            departmentId,
            accessMode: p.accessMode as ProjectAccessMode,
            isSensitive: !!p.isSensitive,
          },
          agentActor,
          ctx,
        );
        return { outputIds: { projectId: created.project.id, defaultRoomId: created.defaultRoomId } };
      }
      case 'update_project': {
        const projectId = this.resolveId(p.projectId, resolvedOutputs);
        const departmentId =
          p.departmentId === undefined
            ? undefined
            : p.departmentId === null
              ? null
              : this.resolveId(p.departmentId, resolvedOutputs);
        this.chat.updateProject(
          execUser,
          projectId,
          {
            name: p.name !== undefined ? String(p.name) : undefined,
            projectType: p.projectType as ProjectType | undefined,
            departmentId,
            accessMode: p.accessMode as ProjectAccessMode | undefined,
            isSensitive: p.isSensitive !== undefined ? !!p.isSensitive : undefined,
            archived: p.archived !== undefined ? !!p.archived : undefined,
          },
          agentActor,
          ctx,
        );
        return { outputIds: { projectId } };
      }
      case 'create_room': {
        const projectId = this.resolveId(p.projectId, resolvedOutputs);
        const room = this.chat.createRoom(execUser, projectId, String(p.name), agentActor, ctx);
        return { outputIds: { roomId: room.id } };
      }
      case 'update_room': {
        const roomId = this.resolveId(p.roomId, resolvedOutputs);
        this.chat.updateRoom(
          execUser,
          roomId,
          {
            name: p.name !== undefined ? String(p.name) : undefined,
            archived: p.archived !== undefined ? !!p.archived : undefined,
          },
          agentActor,
          ctx,
        );
        return { outputIds: { roomId } };
      }
      case 'grant_project_access': {
        const projectId = this.resolveId(p.projectId, resolvedOutputs);
        const subjectType = p.subjectType as GrantSubjectType;
        const subjectId = subjectType === 'company' ? 0 : this.resolveId(p.subjectId, resolvedOutputs);
        const g = this.chat.grantProjectAccess(
          execUser,
          { projectId, subjectType, subjectId, grantLevel: p.grantLevel as GrantLevel },
          agentActor,
          ctx,
        );
        return { outputIds: { grantId: g.id } };
      }
      case 'revoke_project_access': {
        const grantId = Number(p.grantId);
        const grantRow = this.db
          .prepare("SELECT resource_id, subject_type, subject_id FROM access_grants WHERE id = ? AND resource_type = 'project'")
          .get(grantId) as { resource_id: number; subject_type: string; subject_id: number } | undefined;
        this.chat.revokeProjectAccess(execUser, grantId, agentActor, ctx);
        const roomIds = grantRow
          ? (this.db.prepare('SELECT id FROM rooms WHERE project_id = ?').all(grantRow.resource_id) as { id: number }[]).map((r) => r.id)
          : [];
        return {
          outputIds: { grantId },
          wakeAgentIds: grantRow?.subject_type === 'agent' ? [grantRow.subject_id] : [],
          wakeRoomIds: roomIds,
        };
      }
      case 'lift_access_deny': {
        const denyId = Number(p.denyId);
        this.chat.liftAccessDeny(execUser, denyId, agentActor, ctx);
        return { outputIds: { denyId } };
      }
      case 'remove_room_member': {
        const roomId = this.resolveId(p.roomId, resolvedOutputs);
        const participantId = Number(p.participantId);
        const part = this.db.prepare('SELECT agent_id FROM participants WHERE id = ?').get(participantId) as
          | { agent_id: number | null }
          | undefined;
        this.chat.removeRoomMember(execUser, roomId, participantId, String(p.reason ?? ''), agentActor, ctx);
        return {
          outputIds: { participantId },
          wakeParticipantIds: [participantId],
          wakeAgentIds: part?.agent_id ? [part.agent_id] : [],
        };
      }
      case 'mute_participant':
      case 'unmute_participant': {
        const participantId = Number(p.participantId);
        this.chat.setParticipantMuted(execUser, participantId, item.op === 'mute_participant', agentActor, ctx);
        return {
          outputIds: { participantId },
          wakeParticipantIds: item.op === 'mute_participant' ? [participantId] : [],
        };
      }
      case 'pause_room':
      case 'resume_room': {
        const roomId = this.resolveId(p.roomId, resolvedOutputs);
        this.chat.setRoomPaused(execUser, roomId, item.op === 'pause_room', String(p.reason ?? ''), agentActor, ctx);
        return {
          outputIds: { roomId },
          wakeRoomIds: item.op === 'pause_room' ? [roomId] : [],
        };
      }
      case 'set_global_pause': {
        this.chat.setGlobalPause(execUser, !!p.paused, String(p.reason ?? ''), agentActor, ctx);
        return { outputIds: {}, wakeAll: !!p.paused };
      }
      case 'update_guard_limits': {
        if (p.roomId !== undefined) {
          const roomId = this.resolveId(p.roomId, resolvedOutputs);
          this.chat.updateRoomLimits(execUser, roomId, p.limits as Record<string, unknown>, agentActor, ctx);
          return { outputIds: { roomId } };
        }
        this.chat.updateGlobalLimits(execUser, p.limits as Partial<Limits>, agentActor, ctx);
        return { outputIds: {} };
      }
      case 'revoke_token': {
        const tokenId = Number(p.tokenId);
        this.agents.revokeToken(execUser, tokenId, agentActor, ctx);
        return { outputIds: { tokenId }, wakeTokenIds: [tokenId] };
      }
      case 'disable_agent': {
        const agentId = this.resolveId(p.agentId, resolvedOutputs);
        this.agents.disableAgent(execUser, agentId, agentActor, ctx);
        return { outputIds: { agentId }, wakeAgentIds: [agentId] };
      }
      case 'enable_agent': {
        const agentId = this.resolveId(p.agentId, resolvedOutputs);
        this.agents.enableAgent(execUser, agentId, agentActor, ctx);
        return { outputIds: { agentId } };
      }
      case 'grant_nas_access': {
        if (!this.nas) throw forbidden('NAS 文件权限网关未初始化。');
        const g = this.nas.grantAccess(
          execUser,
          {
            spaceId: Number(p.spaceId),
            subjectType: p.subjectType as NasGrantSubjectType,
            subjectId: Number(p.subjectId),
            accessLevel: p.accessLevel as NasAccessLevel,
            expiresAt: (p.expiresAt as number | null) ?? null,
            reason: String(p.reason ?? ''),
          },
          ctx,
          { skipEmit: true },
        );
        return { outputIds: { grantId: g.id } };
      }
      case 'revoke_nas_access': {
        if (!this.nas) throw forbidden('NAS 文件权限网关未初始化。');
        const grantId = Number(p.grantId);
        this.nas.revokeGrant(execUser, grantId, ctx, { skipEmit: true });
        return { outputIds: { grantId } };
      }
    }
  }

  private generateChangeSetCode(now: number): string {
    const d = new Date(now);
    const ym = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    const count = (this.db.prepare('SELECT COUNT(*) AS c FROM change_sets').get() as { c: number }).c + 1;
    const rand = randomToken('').slice(0, 4).toUpperCase().replace(/[^A-Z0-9]/g, 'X');
    return `CS-${ym}-${String(count).padStart(3, '0')}${rand}`;
  }
}
