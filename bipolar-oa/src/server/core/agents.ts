/**
 * M03 Agent 身份与令牌解耦服务（AgentService）。
 *
 * 严格落实 B1 / B2 / B6 / H3 / H5：
 * 1. Agent 身份（agents）与接入令牌（machines）彻底解耦：
 *    - 新令牌必须绑定有效 agent_id（禁止新增 agent_id IS NULL 令牌）；
 *    - machines.name 为不可复用的全局技术名（tok_a<id>_<hex>），machines.label 为可自由编辑的显示名；
 *    - 撤销某张令牌仅中断该令牌关联的等待者与监听密钥，不误杀同 Agent 的其他有效令牌；
 * 2. 基础职责说明（dutySummary ≤ 200 字）供组织查询与总大脑展示，第一版不做技能自动匹配；
 * 3. 总大脑唯一标记：仅活跃老板可指定或切换总大脑；切换时原总大脑令牌全部撤销、待批变更单全部作废；
 * 4. 允许代办开关（allowDelegate）与签发新令牌均为纯人工本人操作，禁止 AI 代办或管理员越权代开；
 * 5. 旧兼容令牌（is_legacy = 1）仅在内置 admin 活跃期间可用且仅限旧项目九工具。
 */
import type { DB } from '../db.js';
import type { Clock } from '../clock.js';
import type { Notifier } from './notifier.js';
import type { AuditService } from './audit.js';
import type { PolicyEngine } from './policy.js';
import type { AgentDto, AgentTokenDto, Presence, TokenCreatedDto, TokenPurpose } from '../../shared/agent.js';
import type {
  Actor,
  AgentActor,
  AgentRow,
  AuditContext,
  MachineRow,
  McpActor,
  MembershipRow,
  UserRow,
} from './context.js';
import { conflict, forbidden, invalid, notFound } from './errors.js';
import { generateTokenTechName, randomToken, sha256Hex } from '../crypto.js';

const ACTIVE_MS = 2 * 60 * 1000;
const IDLE_MS = 10 * 60 * 1000;

export class AgentService {
  constructor(
    private readonly db: DB,
    private readonly clock: Clock,
    private readonly notifier: Notifier,
    private readonly audit: AuditService,
    private readonly policy: PolicyEngine,
  ) {}

  private computeAgentPresence(agentId: number): { presence: Presence; lastSeenAt: number | null } {
    const parts = this.db
      .prepare('SELECT id, last_seen_at FROM participants WHERE agent_id = ?')
      .all(agentId) as { id: number; last_seen_at: number | null }[];
    let lastSeenAt: number | null = null;
    for (const p of parts) {
      if (this.notifier.isListening(p.id)) {
        const latest = Math.max(lastSeenAt ?? 0, p.last_seen_at ?? 0) || null;
        return { presence: 'listening', lastSeenAt: latest };
      }
      if (p.last_seen_at !== null && (lastSeenAt === null || p.last_seen_at > lastSeenAt)) {
        lastSeenAt = p.last_seen_at;
      }
    }
    const tokenLast = this.db
      .prepare('SELECT MAX(last_seen_at) AS ls FROM machines WHERE agent_id = ? AND revoked_at IS NULL')
      .get(agentId) as { ls: number | null } | undefined;
    if (tokenLast?.ls && (lastSeenAt === null || tokenLast.ls > lastSeenAt)) {
      lastSeenAt = tokenLast.ls;
    }
    if (this.notifier.isAgentListening(agentId)) {
      return { presence: 'listening', lastSeenAt };
    }
    if (lastSeenAt === null) return { presence: 'offline', lastSeenAt: null };
    const age = this.clock.now() - lastSeenAt;
    if (age < ACTIVE_MS) return { presence: 'active', lastSeenAt };
    if (age < IDLE_MS) return { presence: 'idle', lastSeenAt };
    return { presence: 'offline', lastSeenAt };
  }

  private hydrateToken(m: MachineRow): AgentTokenDto {
    const pCount = (
      this.db
        .prepare('SELECT COUNT(*) AS c FROM participants WHERE machine_id = ? OR listen_token_id = ?')
        .get(m.id, m.id) as { c: number }
    ).c;
    return {
      id: m.id,
      name: m.name,
      label: m.label || m.name,
      agentId: m.agent_id,
      purpose: m.purpose,
      isLegacy: m.is_legacy === 1,
      createdAt: m.created_at,
      revokedAt: m.revoked_at,
      lastSeenAt: m.last_seen_at,
      participantCount: pCount,
    };
  }

  hydrateAgent(row: AgentRow): AgentDto {
    const owner = this.policy.getUser(row.user_id);
    const membership = row.membership_id
      ? (this.db
          .prepare(
            `SELECT m.*, d.name AS department_name, d.status AS department_status
               FROM memberships m
               JOIN departments d ON d.id = m.department_id
              WHERE m.id = ?`,
          )
          .get(row.membership_id) as
          | (MembershipRow & { department_name: string; department_status: 'active' | 'disabled' })
          | undefined)
      : undefined;

    const tokens = (
      this.db
        .prepare('SELECT * FROM machines WHERE agent_id = ? ORDER BY revoked_at IS NOT NULL, id DESC')
        .all(row.id) as MachineRow[]
    ).map((t) => this.hydrateToken(t));

    const { presence, lastSeenAt } = this.computeAgentPresence(row.id);

    return {
      id: row.id,
      userId: row.user_id,
      ownerDisplayName: owner?.display_name ?? '未知员工',
      ownerUsername: owner?.username ?? '',
      ownerRole: owner?.role ?? 'employee',
      ownerStatus: owner?.status ?? 'disabled',
      membershipId: row.membership_id,
      departmentId: membership?.department_id ?? null,
      departmentName: membership?.department_name ?? null,
      departmentStatus: membership?.department_status ?? null,
      positionTitle: membership?.position_title ?? null,
      name: row.name,
      dutySummary: row.duty_summary,
      isBrain: row.is_brain === 1,
      allowDelegate: row.allow_delegate === 1,
      status: row.status,
      presence,
      activeTokenCount: tokens.filter((t) => t.revokedAt === null).length,
      lastSeenAt,
      tokens,
      version: row.version,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  /** P26：获取当前登录员工自己名下的全部 Agent */
  listMyAgents(userId: number): AgentDto[] {
    this.policy.requireActiveUser(userId);
    const rows = this.db
      .prepare('SELECT * FROM agents WHERE user_id = ? ORDER BY is_brain DESC, id ASC')
      .all(userId) as AgentRow[];
    return rows.map((r) => this.hydrateAgent(r));
  }

  /** P31：按角色范围获取 Agent 总览（老板/管理员看全公司，部门负责人仅看本部门） */
  listAgentsOverview(viewerUserId: number): { agents: AgentDto[]; legacyTokens: AgentTokenDto[] } {
    const viewer = this.policy.requireActiveUser(viewerUserId);
    let rows: AgentRow[];
    let legacyTokens: AgentTokenDto[] = [];

    if (viewer.role === 'boss' || viewer.role === 'sysadmin') {
      rows = this.db
        .prepare('SELECT * FROM agents ORDER BY is_brain DESC, status ASC, id ASC')
        .all() as AgentRow[];
      const legacyRows = this.db
        .prepare('SELECT * FROM machines WHERE is_legacy = 1 ORDER BY id ASC')
        .all() as MachineRow[];
      legacyTokens = legacyRows.map((m) => this.hydrateToken(m));
    } else {
      const headDeptIds = this.policy.listHeadDepartmentIds(viewer.id);
      if (headDeptIds.length === 0) {
        throw forbidden('仅老板、系统管理员或部门负责人可查看 Agent 总览。');
      }
      rows = this.db
        .prepare(
          `SELECT a.*
             FROM agents a
             JOIN memberships m ON m.id = a.membership_id
            WHERE m.department_id IN (${headDeptIds.map(() => '?').join(',')})
            ORDER BY a.status ASC, a.id ASC`,
        )
        .all(...headDeptIds) as AgentRow[];
    }
    return { agents: rows.map((r) => this.hydrateAgent(r)), legacyTokens };
  }

  /** 创建 Agent 身份（员工自助建本人岗位 Agent，或老板创建总大脑） */
  createAgent(
    actorUser: UserRow,
    input: {
      userId?: number;
      membershipId?: number | null;
      name: string;
      dutySummary?: string;
      isBrain?: boolean;
      allowDelegate?: boolean;
    },
  ): AgentDto {
    const ownerUserId = input.userId ?? actorUser.id;
    const owner = this.policy.getUser(ownerUserId);
    if (!owner || owner.status !== 'active') throw notFound('目标员工账号不存在或已停用。');

    if (ownerUserId !== actorUser.id) {
      if (actorUser.role === 'employee') {
        throw forbidden('普通员工仅能创建自己名下的岗位 Agent。');
      }
      if (actorUser.role === 'sysadmin' && (owner.role === 'boss' || owner.role === 'sysadmin')) {
        throw forbidden('系统管理员不能为老板或其他管理员创建 Agent。');
      }
    }

    const name = (input.name ?? '').trim();
    const dutySummary = (input.dutySummary ?? '').trim();
    if (!name || name.length > 60) throw invalid('Agent 名称不能为空且不超过 60 个字符。');
    if (dutySummary.length > 200) throw invalid('基础职责说明不能超过 200 个字符。');

    const isBrain = !!input.isBrain;
    let membershipId: number | null = input.membershipId ?? null;
    let departmentId: number | null = null;

    if (isBrain) {
      if (actorUser.role !== 'boss') throw forbidden('仅老板可创建或指定总大脑 Agent。');
      if (owner.role !== 'boss') throw invalid('总大脑身份只能归属老板角色账号。');
      const existingBrain = this.db
        .prepare("SELECT id FROM agents WHERE is_brain = 1 AND status = 'active' LIMIT 1")
        .get();
      if (existingBrain) {
        throw conflict('系统已存在活跃总大脑，如需更换请使用「切换总大脑」功能。', '先到 P31 Agent 总览切换总大脑。');
      }
      if (membershipId !== null) {
        const m = this.db
          .prepare("SELECT * FROM memberships WHERE id = ? AND user_id = ? AND status = 'active'")
          .get(membershipId, owner.id) as MembershipRow | undefined;
        if (!m) throw invalid('指定的任职不属于该老板或已结束。');
        departmentId = m.department_id;
      }
    } else {
      if (membershipId === null) {
        throw invalid('岗位 Agent 必须绑定一个在职岗位任职。');
      }
      const m = this.db
        .prepare("SELECT * FROM memberships WHERE id = ? AND user_id = ? AND status = 'active'")
        .get(membershipId, owner.id) as MembershipRow | undefined;
      if (!m) throw invalid('指定的任职不存在、已结束或不属于该员工。');
      const dept = this.policy.getDepartment(m.department_id);
      if (!dept || dept.status !== 'active') throw forbidden('所属部门分支已停用，无法新建岗位 Agent。');
      departmentId = m.department_id;
    }

    // 允许代办开关仅允许账号本人开启
    const allowDelegate = input.allowDelegate && ownerUserId === actorUser.id ? 1 : 0;
    const now = this.clock.now();
    let id = 0;

    try {
      const res = this.db
        .prepare(
          `INSERT INTO agents(user_id, membership_id, name, duty_summary, is_brain, allow_delegate, status, version, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'active', 1, ?, ?)`,
        )
        .run(owner.id, membershipId, name, dutySummary, isBrain ? 1 : 0, allowDelegate, now, now);
      id = Number(res.lastInsertRowid);
    } catch (e: unknown) {
      if (String(e).includes('UNIQUE')) {
        throw conflict(
          isBrain ? '系统已存在活跃总大脑。' : '该岗位任职下已存在一个活跃的岗位 Agent（每个任职最多一个）。',
          '请直接编辑已有 Agent 或先停用旧 Agent。',
        );
      }
      throw e;
    }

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
      action: 'agent.create',
      targetType: 'agent',
      targetId: id,
      departmentId,
      membershipId,
      after: { id, userId: owner.id, membershipId, name, dutySummary, isBrain, allowDelegate: allowDelegate === 1 },
      detail: `创建${isBrain ? '总大脑' : '岗位'} Agent「${name}」（归属：${owner.display_name}）`,
    });
    this.notifier.emit({ type: 'agents', userId: owner.id, departmentId });
    this.audit.emitChanged({ departmentId, actorUserId: actorUser.id });
    return this.hydrateAgent(this.policy.getAgent(id)!);
  }

  /** 更新 Agent 名称、基础职责说明或（本人专属）代办开关 */
  updateAgent(
    actorUser: UserRow,
    agentId: number,
    input: { name?: string; dutySummary?: string; allowDelegate?: boolean },
  ): AgentDto {
    const prev = this.policy.getAgent(agentId);
    if (!prev) throw notFound('Agent 不存在。');

    const isOwner = prev.user_id === actorUser.id;
    if (!isOwner) {
      const check = this.policy.canRevokeAgentOrToken(actorUser, prev);
      if (!check.allowed) throw forbidden(check.reason ?? '无权修改该 Agent。');
    }

    if (input.allowDelegate !== undefined && !isOwner) {
      throw forbidden('「允许代办管理操作」开关仅能由 Agent 所属员工本人切换。');
    }

    const name = input.name !== undefined ? input.name.trim() : prev.name;
    const dutySummary = input.dutySummary !== undefined ? input.dutySummary.trim() : prev.duty_summary;
    const allowDelegate = input.allowDelegate !== undefined ? (input.allowDelegate ? 1 : 0) : prev.allow_delegate;
    if (!name || name.length > 60) throw invalid('Agent 名称不能为空且不超过 60 个字符。');
    if (dutySummary.length > 200) throw invalid('基础职责说明不能超过 200 个字符。');

    const now = this.clock.now();
    this.db.transaction(() => {
      this.db
        .prepare(
          'UPDATE agents SET name = ?, duty_summary = ?, allow_delegate = ?, version = version + 1, updated_at = ? WHERE id = ?',
        )
        .run(name, dutySummary, allowDelegate, now, agentId);

      // 若关闭代办开关，同步作废该 Agent 名下尚未审批的待批变更单
      if (prev.allow_delegate === 1 && allowDelegate === 0) {
        this.db
          .prepare(
            `UPDATE change_sets
                SET status = 'rejected', reject_reason = '所属员工已关闭该 Agent 代办开关，待批变更单自动作废', updated_at = ?
              WHERE proposer_agent_id = ? AND status = 'pending'`,
          )
          .run(now, agentId);
      }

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
        action: 'agent.update',
        targetType: 'agent',
        targetId: agentId,
        membershipId: prev.membership_id,
        before: { name: prev.name, dutySummary: prev.duty_summary, allowDelegate: prev.allow_delegate === 1 },
        after: { name, dutySummary, allowDelegate: allowDelegate === 1 },
        detail: `更新 Agent「${name}」配置${prev.allow_delegate !== allowDelegate ? `（代办开关：${allowDelegate ? '开' : '关'}）` : ''}`,
      });
    })();

    const next = this.hydrateAgent(this.policy.getAgent(agentId)!);
    this.notifier.emit({ type: 'agents', userId: prev.user_id, departmentId: next.departmentId });
    this.audit.emitChanged({ departmentId: next.departmentId, actorUserId: actorUser.id });
    return next;
  }

  /**
   * 老板切换总大脑身份（纯人工操作，B6）：
   * - 原总大脑取消 is_brain（若无任职则同步停用），同事务撤销其所有令牌并作废待批变更单；
   * - 目标 Agent 必须归属活跃老板且处于启用状态。
   */
  switchBrain(bossUser: UserRow, targetAgentId: number): AgentDto {
    this.policy.requireBoss(bossUser, '指定或切换总大脑');
    const target = this.policy.getAgent(targetAgentId);
    if (!target || target.status !== 'active') throw notFound('目标 Agent 不存在或已停用。');
    const targetOwner = this.policy.getUser(target.user_id);
    if (!targetOwner || targetOwner.status !== 'active' || targetOwner.role !== 'boss') {
      throw forbidden('总大脑身份只能授予活跃老板名下的 Agent。');
    }
    if (target.is_brain === 1) return this.hydrateAgent(target);

    const now = this.clock.now();
    const oldBrainIds: number[] = [];

    this.db.transaction(() => {
      const oldBrains = this.db
        .prepare("SELECT * FROM agents WHERE is_brain = 1")
        .all() as AgentRow[];
      for (const old of oldBrains) {
        oldBrainIds.push(old.id);
        const nextStatus = old.membership_id === null ? 'disabled' : old.status;
        this.db
          .prepare('UPDATE agents SET is_brain = 0, status = ?, version = version + 1, updated_at = ? WHERE id = ?')
          .run(nextStatus, now, old.id);
        // B6：切换总大脑时立即撤销原总大脑全部令牌并作废待批变更单
        this.db.prepare('UPDATE machines SET revoked_at = ? WHERE agent_id = ? AND revoked_at IS NULL').run(now, old.id);
        this.db.prepare('UPDATE participants SET listen_key = NULL, listen_key_expires_at = NULL WHERE agent_id = ?').run(old.id);
        this.db.prepare('DELETE FROM agent_listeners WHERE agent_id = ?').run(old.id);
        this.db
          .prepare(
            `UPDATE change_sets
                SET status = 'rejected', reject_reason = '总大脑身份已切换，原总大脑待批变更单自动作废', updated_at = ?
              WHERE proposer_agent_id = ? AND status = 'pending'`,
          )
          .run(now, old.id);
      }

      this.db
        .prepare('UPDATE agents SET is_brain = 1, version = version + 1, updated_at = ? WHERE id = ?')
        .run(now, targetAgentId);

      this.audit.record({
        actor: {
          kind: 'user',
          userId: bossUser.id,
          username: bossUser.username,
          displayName: bossUser.display_name,
          role: bossUser.role,
          isBuiltinAdmin: bossUser.is_builtin_admin === 1,
          mustChangePassword: bossUser.must_change_password === 1,
        },
        action: 'agent.switch_brain',
        targetType: 'agent',
        targetId: targetAgentId,
        before: { oldBrainIds },
        after: { newBrainId: targetAgentId, ownerUserId: target.user_id },
        detail: `将总大脑身份切换为「${target.name}」，已撤销原总大脑全部令牌并作废其待批变更单`,
      });
    })();

    for (const oldId of oldBrainIds) this.notifier.wakeAgent(oldId);
    this.notifier.emit({ type: 'agents' });
    this.notifier.emit({ type: 'authz_changed' });
    this.audit.emitChanged({ actorUserId: bossUser.id });
    return this.hydrateAgent(this.policy.getAgent(targetAgentId)!);
  }

  /** 停用 Agent 身份：撤销其名下全部令牌、作废待批变更单并立即唤醒等待者 */
  disableAgent(actorUser: UserRow, agentId: number, auditActor?: Actor, ctx?: AuditContext): AgentDto {
    const prev = this.policy.getAgent(agentId);
    if (!prev) throw notFound('Agent 不存在。');
    const check = this.policy.canRevokeAgentOrToken(actorUser, prev);
    if (!check.allowed) throw forbidden(check.reason ?? '无权停用该 Agent。');
    if (prev.status === 'disabled') return this.hydrateAgent(prev);

    const now = this.clock.now();
    const runWork = () => {
      this.db
        .prepare("UPDATE agents SET status = 'disabled', allow_delegate = 0, version = version + 1, updated_at = ? WHERE id = ?")
        .run(now, agentId);
      this.db.prepare('UPDATE machines SET revoked_at = ? WHERE agent_id = ? AND revoked_at IS NULL').run(now, agentId);
      this.db.prepare('UPDATE participants SET listen_key = NULL, listen_key_expires_at = NULL WHERE agent_id = ?').run(agentId);
      this.db.prepare('DELETE FROM agent_listeners WHERE agent_id = ?').run(agentId);
      this.db
        .prepare(
          `UPDATE change_sets
              SET status = 'rejected', reject_reason = '发起 Agent 已停用，待批变更单自动作废', updated_at = ?
            WHERE proposer_agent_id = ? AND status = 'pending'`,
        )
        .run(now, agentId);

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
        action: 'agent.disable',
        targetType: 'agent',
        targetId: agentId,
        membershipId: prev.membership_id,
        before: { status: prev.status },
        after: { status: 'disabled' },
        detail: `停用 Agent「${prev.name}」并撤销其名下全部令牌`,
        ctx,
      });
    };

    if (ctx?.changeSetId) runWork();
    else this.db.transaction(runWork)();

    const next = this.hydrateAgent(this.policy.getAgent(agentId)!);
    if (!ctx?.changeSetId) {
      this.notifier.wakeAgent(agentId);
      this.notifier.emit({ type: 'agents', userId: prev.user_id, departmentId: next.departmentId });
      this.audit.emitChanged({ departmentId: next.departmentId, actorUserId: actorUser.id });
    }
    return next;
  }

  /** 重新启用 Agent 身份（不复活已撤销的旧令牌） */
  enableAgent(actorUser: UserRow, agentId: number, auditActor?: Actor, ctx?: AuditContext): AgentDto {
    const prev = this.policy.getAgent(agentId);
    if (!prev) throw notFound('Agent 不存在。');
    const check = this.policy.canRevokeAgentOrToken(actorUser, prev);
    if (!check.allowed) throw forbidden(check.reason ?? '无权启用该 Agent。');
    if (prev.status === 'active') return this.hydrateAgent(prev);

    const owner = this.policy.getUser(prev.user_id);
    if (!owner || owner.status !== 'active') throw invalid('所属员工已停用，无法启用 Agent。');

    if (prev.membership_id !== null) {
      const m = this.db.prepare('SELECT * FROM memberships WHERE id = ?').get(prev.membership_id) as
        | MembershipRow
        | undefined;
      if (!m || m.status !== 'active') throw invalid('该 Agent 绑定的岗位任职已结束，无法重新启用。');
      const dept = this.policy.getDepartment(m.department_id);
      if (!dept || dept.status !== 'active') throw forbidden('所属部门分支已停用，无法启用 Agent。');
    } else if (prev.is_brain !== 1 || owner.role !== 'boss') {
      throw invalid('无绑定任职的历史总大脑不可直接启用，请新建或切换总大脑。');
    }

    const now = this.clock.now();
    try {
      this.db
        .prepare("UPDATE agents SET status = 'active', version = version + 1, updated_at = ? WHERE id = ?")
        .run(now, agentId);
    } catch (e: unknown) {
      if (String(e).includes('UNIQUE')) {
        throw conflict('该岗位或总大脑位置已有其他活跃 Agent，无法重复启用。', '请先停用冲突的 Agent。');
      }
      throw e;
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
      action: 'agent.enable',
      targetType: 'agent',
      targetId: agentId,
      membershipId: prev.membership_id,
      before: { status: prev.status },
      after: { status: 'active' },
      detail: `重新启用 Agent「${prev.name}」（旧令牌保持撤销状态，需重新签发）`,
      ctx,
    });
    const next = this.hydrateAgent(this.policy.getAgent(agentId)!);
    if (!ctx?.changeSetId) {
      this.notifier.emit({ type: 'agents', userId: prev.user_id, departmentId: next.departmentId });
      this.audit.emitChanged({ departmentId: next.departmentId, actorUserId: actorUser.id });
    }
    return next;
  }

  /**
   * 签发新接入令牌（纯人工操作，B1 / H3）：
   * - 仅允许 Agent 所属员工本人或老板（给自己或代签发？严格 B3/H3：仅本人签发，防他人持有他人令牌！）
   * - 生成不可复用技术名 tok_a<id>_<hex> 与可编辑 label；
   * - 明文令牌仅本次响应返回一次，数据库仅存 SHA-256 哈希，审计零明文。
   */
  issueToken(
    actorUser: UserRow,
    agentId: number,
    input: { label?: string; purpose?: TokenPurpose },
  ): TokenCreatedDto {
    const agent = this.policy.getAgent(agentId);
    if (!agent || agent.status !== 'active') throw notFound('Agent 不存在或已停用。');
    if (agent.user_id !== actorUser.id) {
      throw forbidden('接入令牌仅能由 Agent 所属员工本人签发，严禁他人代签。');
    }
    if (actorUser.must_change_password === 1) {
      throw forbidden('请先完成密码修改后再签发 Agent 令牌。');
    }

    // 检查岗位任职与部门状态
    let departmentId: number | null = null;
    if (agent.membership_id !== null) {
      const m = this.db.prepare('SELECT * FROM memberships WHERE id = ?').get(agent.membership_id) as
        | MembershipRow
        | undefined;
      if (!m || m.status !== 'active') throw forbidden('Agent 绑定的岗位任职已结束，无法签发令牌。');
      const dept = this.policy.getDepartment(m.department_id);
      if (!dept || dept.status !== 'active') throw forbidden('所属部门分支已停用，无法签发令牌。');
      departmentId = m.department_id;
    }

    const label = (input.label ?? '').trim() || `${agent.name} 接入令牌`;
    if (label.length > 60) throw invalid('令牌显示名不能超过 60 个字符。');
    const purpose: TokenPurpose = input.purpose === 'duty' ? 'duty' : 'interactive';

    const techName = generateTokenTechName(agent.id);
    const rawToken = randomToken('oa_');
    const tokenHash = sha256Hex(rawToken);
    const now = this.clock.now();

    const res = this.db
      .prepare(
        `INSERT INTO machines(name, label, token_hash, agent_id, purpose, is_legacy, created_at)
         VALUES (?, ?, ?, ?, ?, 0, ?)`,
      )
      .run(techName, label, tokenHash, agent.id, purpose, now);
    const tokenId = Number(res.lastInsertRowid);
    const row = this.db.prepare('SELECT * FROM machines WHERE id = ?').get(tokenId) as MachineRow;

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
      action: 'token.issue',
      targetType: 'token',
      targetId: tokenId,
      departmentId,
      membershipId: agent.membership_id,
      after: { tokenId, agentId: agent.id, name: techName, label, purpose },
      detail: `为 Agent「${agent.name}」签发新接入令牌「${label}」`,
    });
    this.notifier.emit({ type: 'agents', userId: actorUser.id, departmentId });
    this.audit.emitChanged({ departmentId, actorUserId: actorUser.id });

    return { tokenRecord: this.hydrateToken(row), token: rawToken };
  }

  /**
   * 撤销单张令牌（B1 / H5）：
   * - 仅影响此令牌（清理 listen_token_id = tokenId 的监听密钥并仅唤醒 wakeToken(tokenId)）；
   * - 不误杀同 Agent 的其他有效令牌；
   * - 管理员无权撤销老板名下令牌或旧兼容令牌（旧兼容令牌仅老板可撤）。
   */
  revokeToken(actorUser: UserRow, tokenId: number, auditActor?: Actor, ctx?: AuditContext): AgentTokenDto {
    const token = this.db.prepare('SELECT * FROM machines WHERE id = ?').get(tokenId) as MachineRow | undefined;
    if (!token) throw notFound('令牌不存在。');

    let ownerUserId: number | undefined;
    let departmentId: number | null = null;
    if (token.is_legacy === 1 || token.agent_id === null) {
      this.policy.requireBoss(actorUser, '撤销旧兼容令牌');
    } else {
      const agent = this.policy.getAgent(token.agent_id);
      if (!agent) throw notFound('令牌关联的 Agent 不存在。');
      const check = this.policy.canRevokeAgentOrToken(actorUser, agent);
      if (!check.allowed) throw forbidden(check.reason ?? '无权撤销此令牌。');
      ownerUserId = agent.user_id;
      if (agent.membership_id !== null) {
        const m = this.db.prepare('SELECT department_id FROM memberships WHERE id = ?').get(agent.membership_id) as
          | { department_id: number }
          | undefined;
        departmentId = m?.department_id ?? null;
      }
    }

    if (token.revoked_at !== null) return this.hydrateToken(token);
    const now = this.clock.now();

    const runWork = () => {
      this.db.prepare('UPDATE machines SET revoked_at = ? WHERE id = ?').run(now, tokenId);
      // B1：仅清理绑定到本张令牌的监听密钥，不误杀同 Agent 其他令牌正在使用的监听
      this.db
        .prepare('UPDATE participants SET listen_key = NULL, listen_key_expires_at = NULL WHERE listen_token_id = ?')
        .run(tokenId);
      this.db.prepare('DELETE FROM agent_listeners WHERE token_id = ?').run(tokenId);
      // 若存在由此令牌提交的待批变更单，自动作废（B7 审批前复核也会再次阻断）
      this.db
        .prepare(
          `UPDATE change_sets
              SET status = 'rejected', reject_reason = '提交该变更单的 Agent 令牌已被撤销', updated_at = ?
            WHERE proposer_token_id = ? AND status = 'pending'`,
        )
        .run(now, tokenId);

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
        action: 'token.revoke',
        targetType: 'token',
        targetId: tokenId,
        departmentId,
        before: { revokedAt: null, label: token.label || token.name },
        after: { revokedAt: now },
        detail: `撤销接入令牌「${token.label || token.name}」`,
        ctx,
      });
    };

    if (ctx?.changeSetId) runWork();
    else this.db.transaction(runWork)();

    if (!ctx?.changeSetId) {
      this.notifier.wakeToken(tokenId);
      this.notifier.emit({ type: 'agents', userId: ownerUserId, departmentId });
      this.audit.emitChanged({ departmentId, actorUserId: actorUser.id });
    }
    return this.hydrateToken(this.db.prepare('SELECT * FROM machines WHERE id = ?').get(tokenId) as MachineRow);
  }

  /**
   * 校验 MCP Bearer 令牌并解析为强类型 McpActor（B1 / B2 / B4 / H2）：
   * - 实时复核令牌未撤销、Agent 活跃、所属员工活跃且已完成改密、任职与所属部门活跃；
   * - 旧兼容令牌（is_legacy=1）仅在内置 admin 活跃期间有效。
   */
  authenticateBearerToken(rawToken: string | undefined): { actor: McpActor | null; reason?: string } {
    if (!rawToken) return { actor: null, reason: '缺少 Bearer 令牌' };
    const hash = sha256Hex(rawToken);
    const machine = this.db.prepare('SELECT * FROM machines WHERE token_hash = ?').get(hash) as MachineRow | undefined;
    if (!machine) return { actor: null, reason: '令牌无效' };
    if (machine.revoked_at !== null) return { actor: null, reason: '令牌已撤销' };

    return this.resolveActorFromMachineRow(machine);
  }

  /** 按已查出的 machine 行实时复核（供 wait_for_messages / /listen 醒来后二次校验调用） */
  revalidateTokenById(tokenId: number): { actor: McpActor | null; reason?: string } {
    const machine = this.db.prepare('SELECT * FROM machines WHERE id = ?').get(tokenId) as MachineRow | undefined;
    if (!machine) return { actor: null, reason: '令牌不存在' };
    if (machine.revoked_at !== null) return { actor: null, reason: '令牌已撤销' };
    return this.resolveActorFromMachineRow(machine);
  }

  private resolveActorFromMachineRow(machine: MachineRow): { actor: McpActor | null; reason?: string } {
    const now = this.clock.now();

    // 旧兼容令牌路径（B2）
    if (machine.is_legacy === 1 || machine.agent_id === null) {
      if (machine.is_legacy !== 1) {
        return { actor: null, reason: '非兼容旧令牌缺少有效 Agent 绑定' };
      }
      if (!this.policy.isBuiltinAdminActive()) {
        return { actor: null, reason: '内置 admin 已停用，旧兼容令牌已永久失效' };
      }
      this.db.prepare('UPDATE machines SET last_seen_at = ? WHERE id = ?').run(now, machine.id);
      return {
        actor: {
          kind: 'legacy_token',
          tokenId: machine.id,
          tokenName: machine.name,
        },
      };
    }

    // 新体系 Agent 令牌路径
    const agent = this.policy.getAgent(machine.agent_id);
    if (!agent || agent.status !== 'active') {
      return { actor: null, reason: '该 Agent 身份已停用' };
    }
    const owner = this.policy.getUser(agent.user_id);
    if (!owner || owner.status !== 'active') {
      return { actor: null, reason: '所属员工账号已停用' };
    }
    if (owner.must_change_password === 1) {
      return { actor: null, reason: '所属员工尚未完成改密，Agent 访问已暂停' };
    }

    let departmentId: number | null = null;
    let positionTitle: string | null = null;

    if (agent.is_brain === 1) {
      if (owner.role !== 'boss') {
        return { actor: null, reason: '总大脑身份仅允许活跃老板持有' };
      }
    } else {
      if (agent.membership_id === null) {
        return { actor: null, reason: '岗位 Agent 缺少有效任职绑定' };
      }
      const m = this.db.prepare('SELECT * FROM memberships WHERE id = ?').get(agent.membership_id) as
        | MembershipRow
        | undefined;
      if (!m || m.status !== 'active' || m.user_id !== owner.id) {
        return { actor: null, reason: 'Agent 绑定的岗位任职已结束' };
      }
      const dept = this.policy.getDepartment(m.department_id);
      if (!dept || dept.status !== 'active') {
        return { actor: null, reason: 'Agent 所属部门分支已停用，全入口已封禁' };
      }
      departmentId = m.department_id;
      positionTitle = m.position_title;
    }

    this.db.prepare('UPDATE machines SET last_seen_at = ? WHERE id = ?').run(now, machine.id);
    const actor: AgentActor = {
      kind: 'agent',
      tokenId: machine.id,
      tokenName: machine.name,
      tokenLabel: machine.label || machine.name,
      purpose: machine.purpose,
      agentId: agent.id,
      agentName: agent.name,
      isBrain: agent.is_brain === 1,
      allowDelegate: agent.allow_delegate === 1,
      ownerUserId: owner.id,
      ownerRole: owner.role,
      ownerDisplayName: owner.display_name,
      membershipId: agent.membership_id,
      departmentId,
      positionTitle,
    };
    return { actor };
  }
}
