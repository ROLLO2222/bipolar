/**
 * M04 协作空间、M05 安全限制（Guard G1–G10）、/listen 脱敏监听与实时流转看板服务（ChatService）。
 *
 * 严格落实 Codex 评审 B1–B5 / H4 / H5 / M2：
 * 1. B1 身份解耦：新体系下同一 Agent 在同项目同会话名复用唯一 participant 行，归属校验比对 agent_id；
 * 2. B3 权限收口：所有项目/聊天室/话题/消息读写均穿透 PolicyEngine；sysadmin 读业务内容必有老板显式授权；
 * 3. B4 移出防自动恢复：removeMember 写入 access_denies 且置 removed_at；join 绝不清除 removed_at 或绕过 access_denies；
 * 4. B5 四入口防泄露：wait_for_messages 与 /listen 在每次 await 后、推进游标前完整重验原令牌/Agent/主人/任职/分支/空间权限；
 *    /listen/:key 严格绑定 (token_id, participant_id) 并设过期时间，仅返回最小脱敏信号（不泄露话题标题与数量）；
 * 5. H4 零全局枚举：错误提示绝不列出调用者无权访问的项目 slug 或全局机器名；Guard 流水按用户可读项目分页前行级裁剪；
 * 6. M2 实名快照：人类员工发言持久化保存当时的姓名与部门岗位快照；
 * 7. 实时流转看板（getFlowBoard）：完全基于第一版真实房间成员、在线态、消息收件关系与 Guard 额度实时聚合。
 */
import type { DB } from '../db.js';
import type { Clock } from '../clock.js';
import type { AgentWaiter, Notifier, Waiter } from './notifier.js';
import type { AuditService } from './audit.js';
import type { PolicyEngine } from './policy.js';
import type { AgentService } from './agents.js';
import {
  DEFAULT_LIMITS,
  ROOM_OVERRIDABLE,
  sanitizeLimits,
  sanitizeOverrides,
  validateLimitValue,
  type Limits,
  type RoomOverrideKey,
  type RoomOverrides,
} from './limits.js';
import {
  STOP_AND_TELL_USER,
  conflict,
  describeDuration,
  forbidden,
  guardError,
  invalid,
  notFound,
  unauthorized,
  type GuardRule,
} from './errors.js';
import type {
  Actor,
  AgentActor,
  AgentRow,
  AuditContext,
  MachineRow,
  McpActor,
  MessageRow,
  ParticipantRow,
  ProjectRow,
  RoomRow,
  ThreadRow,
  UserRow,
} from './context.js';
import type {
  EventDto,
  FlowBoardDto,
  FlowEdgeDto,
  FlowNodeDto,
  FlowNodeStatus,
  FlowTimelineItemDto,
  GlobalStateDto,
  GrantSubjectType,
  MemberDto,
  MessageDto,
  OverviewDto,
  ProjectAccessMode,
  ProjectDenyDto,
  ProjectDto,
  ProjectGrantDto,
  ProjectType,
  RecipientsDto,
  RoomDetailDto,
  RoomDto,
  StatsDto,
  ThreadDetailDto,
  ThreadState,
  ThreadSummaryDto,
} from '../../shared/chat.js';
import type { GrantLevel } from '../../shared/org.js';
import type { Presence } from '../../shared/agent.js';
import { randomToken } from '../crypto.js';

export class AbortedError extends Error {}

const ACTIVE_MS = 2 * 60 * 1000;
const IDLE_MS = 10 * 60 * 1000;
const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,48}$/;
const SESSION_RE = /^[\p{L}\p{N}_.-]{1,40}$/u;
const LISTEN_KEY_TTL_MS = 24 * 60 * 60 * 1000;

export interface ParsedTo {
  all: boolean;
  p: number[];
  m: number[];
  a: number[];
}

export interface MemberInfo {
  id: number;
  name: string;
  agentId: number | null;
  agentName: string | null;
  isBrain: boolean;
  ownerDisplayName: string | null;
  departmentName: string | null;
  positionTitle: string | null;
  dutySummary: string;
  machineId: number;
  machineName: string;
  sessionName: string;
  role: string;
  presence: Presence;
  lastSeenAt: number | null;
  joinedAt: number;
  muted: boolean;
  machineRevoked: boolean;
}

export interface ThreadInfo {
  row: ThreadRow;
  creatorName: string;
  streakLimit: number;
  perAiLimit: number;
  top: { count: number; name: string | null };
  waitingOn: string[] | null;
  state: ThreadState;
}

export interface AiMessage {
  row: MessageRow;
  senderName: string;
  senderRole: string | null;
  senderMachine: string | null;
  senderAgentId: number | null;
  senderIsBrain: boolean;
  needsYourReply: boolean;
}

export interface ListRoomsResult {
  projects: { project: ProjectRow; rooms: { room: RoomRow; members: number; openThreads: number }[] }[];
}

export interface JoinResult {
  created: boolean;
  participant: ParticipantRow;
  name: string;
  project: ProjectRow;
  room: RoomRow;
  globalPaused: boolean;
  roomPaused: boolean;
  members: MemberInfo[];
  pending: { thread: ThreadInfo; last: AiMessage | null }[];
  addressed: ThreadInfo[];
  unreadCount: number;
  listenKey: string;
}

export interface RoomStatusResult {
  project: ProjectRow;
  room: RoomRow;
  me: number;
  globalPaused: boolean;
  members: MemberInfo[];
  open: ThreadInfo[];
  recentResolved: ThreadInfo[];
}

export interface SendResult {
  thread: ThreadInfo;
  message: MessageRow;
  streak: number;
  streakLimit: number;
  myStreak: number;
  myStreakLimit: number;
  threadPausedNow: boolean;
  pausedBy: 'total' | 'perAi' | null;
  roomPausedNow: string | null;
  recipients: MemberInfo[];
  emptyTargets: string[];
  replyExpected: boolean;
  anyListening: boolean;
}

export interface InboxGroup {
  thread: ThreadInfo;
  messages: AiMessage[];
}

export interface InboxResult {
  count: number;
  groups: InboxGroup[];
  remaining: number;
  notes: string[];
}

export type WaitResult =
  | { kind: 'messages'; inbox: InboxResult }
  | { kind: 'timeout'; idleMs: number; capMs: number }
  | { kind: 'stop'; rule: GuardRule; reason: string; penaltySeconds: number; delayed: boolean };

/** B5：/listen 严格脱敏，唤醒时仅返回 participantId，绝不泄露话题标题与条数 */
export type ListenResult =
  | { kind: 'idle' }
  | { kind: 'wake'; participantId: number }
  | { kind: 'stop'; reason: string; advice: string };

export type AgentListenResult =
  | { kind: 'idle' }
  | { kind: 'wake' }
  | { kind: 'stop'; reason: string; advice: string };

export interface AgentListenerRow {
  token_id: number;
  agent_id: number;
  session_name: string;
  role: string;
  listen_key: string | null;
  listen_key_expires_at: number | null;
  wake_cursor: number;
  ack_cursor: number;
  created_at: number;
  updated_at: number;
}

export interface AgentProfileDto {
  id: number;
  name: string;
  dutySummary: string;
  isBrain: boolean;
  departmentName: string | null;
  positionTitle: string | null;
  ownerDisplayName: string;
}

export interface AgentAuthorizedProjectDto {
  slug: string;
  name: string;
  typeLabel: string;
}

export interface AgentProfileResult {
  agent: AgentProfileDto;
  defaultSessionName: string;
  authorizedProjects: AgentAuthorizedProjectDto[];
}

export interface AgentPendingTaskDto {
  projectSlug: string;
  projectName: string;
  roomId: number;
  roomName: string;
  participantId: string;
  threadId: string;
  threadTitle: string;
  latestMessageId: number;
}

export interface AgentConnectResult {
  agent: AgentProfileDto;
  sessionName: string;
  role: string;
  listenKey: string;
  listenUrl: string;
  globalPaused: boolean;
  authorizedProjectCount: number;
  pendingTasks: AgentPendingTaskDto[];
}

export interface AgentPendingResult {
  tasks: AgentPendingTaskDto[];
  authorizedProjectCount: number;
}

export interface ReadThreadResult {
  thread: ThreadInfo;
  audience: string[];
  messages: AiMessage[];
  omitted: number;
}

export function parseRef(raw: string, prefix: 'p' | 't' | 'r', field: string): number {
  const s = (raw ?? '').trim();
  const re = new RegExp(`^${prefix}?([1-9]\\d*)$`, 'i');
  const m = re.exec(s);
  if (!m) throw invalid(`${field} 格式不对（应为 ${prefix}加数字，如 ${prefix}1），收到：${raw}`);
  return Number(m[1]);
}

function normalizeBody(body: string): string {
  return body.trim().toLowerCase().replace(/\s+/g, ' ');
}

function parseToJson(raw: string): ParsedTo {
  try {
    const o = JSON.parse(raw) as Partial<ParsedTo>;
    return {
      all: !!o.all,
      p: Array.isArray(o.p) ? o.p.filter((x): x is number => typeof x === 'number') : [],
      m: Array.isArray(o.m) ? o.m.filter((x): x is number => typeof x === 'number') : [],
      a: Array.isArray(o.a) ? o.a.filter((x): x is number => typeof x === 'number') : [],
    };
  } catch {
    return { all: false, p: [], m: [], a: [] };
  }
}

export class ChatService {
  private readonly wakeTimestamps = new Map<number, number[]>();
  private readonly agentWakeTimestamps = new Map<number, number[]>();

  constructor(
    private readonly db: DB,
    private readonly clock: Clock,
    private readonly notifier: Notifier,
    private readonly audit: AuditService,
    private readonly policy: PolicyEngine,
    private readonly agents: AgentService,
    public readonly opts: { waitMaxSeconds: number },
  ) {}

  // ---------------------------------------------------------------------------
  // 全局 Guard 与限制配置（M05）
  // ---------------------------------------------------------------------------

  getGlobalLimits(): Limits {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = 'limits'").get() as
      | { value: string }
      | undefined;
    if (!row) return { ...DEFAULT_LIMITS };
    try {
      return sanitizeLimits(JSON.parse(row.value));
    } catch {
      return { ...DEFAULT_LIMITS };
    }
  }

  getRoomOverrides(room: RoomRow): RoomOverrides {
    try {
      return sanitizeOverrides(JSON.parse(room.limits_json));
    } catch {
      return {};
    }
  }

  getEffectiveLimits(room: RoomRow): Limits {
    return { ...this.getGlobalLimits(), ...this.getRoomOverrides(room) };
  }

  getGlobalState(): GlobalStateDto {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = 'global_pause'").get() as
      | { value: string }
      | undefined;
    if (!row) return { paused: false, reason: null, pausedAt: null };
    try {
      const o = JSON.parse(row.value) as Partial<GlobalStateDto>;
      return {
        paused: !!o.paused,
        reason: typeof o.reason === 'string' ? o.reason : null,
        pausedAt: typeof o.pausedAt === 'number' ? o.pausedAt : null,
      };
    } catch {
      return { paused: false, reason: null, pausedAt: null };
    }
  }

  setGlobalPause(
    actorUser: UserRow,
    paused: boolean,
    reason?: string,
    auditActor?: Actor,
    ctx?: AuditContext,
  ): GlobalStateDto {
    this.policy.requireAdminOrBoss(actorUser, paused ? '全局暂停 AI 发言' : '恢复全局 AI 发言');
    const prev = this.getGlobalState();
    const now = this.clock.now();
    const next: GlobalStateDto = paused
      ? { paused: true, reason: (reason ?? '').trim() || '管理员手动全局暂停', pausedAt: now }
      : { paused: false, reason: null, pausedAt: null };

    const runWork = () => {
      this.db
        .prepare("INSERT INTO settings(key, value) VALUES('global_pause', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .run(JSON.stringify(next));
      this.recordGuardEvent(
        'G9',
        paused ? 'global_pause' : 'global_resume',
        paused ? `全局暂停（${next.reason}）` : '恢复全局运行',
        { actorUserId: actorUser.id },
      );
      this.audit.record({
        actor: auditActor ?? this.userToActor(actorUser),
        action: paused ? 'guard.global_pause' : 'guard.global_resume',
        targetType: 'system',
        targetId: 'global_pause',
        before: prev,
        after: next,
        detail: paused ? `触发全局暂停（原因：${next.reason}）` : '恢复系统全局 AI 运行',
        ctx,
      });
    };

    if (ctx?.changeSetId) runWork();
    else this.db.transaction(runWork)();

    if (!ctx?.changeSetId) {
      if (paused) this.notifier.wakeAll();
      this.notifier.emit({ type: 'global' });
      this.notifier.emit({ type: 'events' });
      this.audit.emitChanged({ actorUserId: actorUser.id });
    }
    return next;
  }

  updateGlobalLimits(
    actorUser: UserRow,
    patch: Partial<Limits> | { reset: true },
    auditActor?: Actor,
    ctx?: AuditContext,
  ): Limits {
    this.policy.requireAdminOrBoss(actorUser, '修改全局安全限制');
    const prev = this.getGlobalLimits();
    const next: Limits = 'reset' in patch && patch.reset ? { ...DEFAULT_LIMITS } : { ...prev };

    if (!('reset' in patch && patch.reset)) {
      for (const [k, v] of Object.entries(patch)) {
        if (!(k in DEFAULT_LIMITS)) throw invalid(`未知的限制项：${k}`);
        try {
          next[k as keyof Limits] = validateLimitValue(k as keyof Limits, v);
        } catch (e) {
          throw invalid((e as Error).message);
        }
      }
    }

    const runWork = () => {
      this.db
        .prepare("INSERT INTO settings(key, value) VALUES('limits', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .run(JSON.stringify(next));
      this.audit.record({
        actor: auditActor ?? this.userToActor(actorUser),
        action: 'guard.update_limits',
        targetType: 'settings',
        targetId: 'limits',
        before: prev,
        after: next,
        detail: '更新全局 Guard G1–G10 安全限制参数',
        ctx,
      });
    };
    if (ctx?.changeSetId) runWork();
    else this.db.transaction(runWork)();

    if (!ctx?.changeSetId) {
      this.notifier.emit({ type: 'global' });
      this.audit.emitChanged({ actorUserId: actorUser.id });
    }
    return next;
  }

  updateRoomLimits(
    actorUser: UserRow,
    roomId: number,
    patch: Record<string, unknown>,
    auditActor?: Actor,
    ctx?: AuditContext,
  ): { effective: Limits; overrides: RoomOverrides; global: Limits } {
    const room = this.policy.getRoom(roomId);
    if (!room) throw notFound('聊天室不存在。');
    const proj = this.policy.getProject(room.project_id)!;
    if (!this.policy.canUserManageProject(actorUser, proj)) {
      throw forbidden('无权调整此聊天室的安全限制覆盖值。');
    }

    const prev = this.getRoomOverrides(room);
    const next: RoomOverrides = patch.reset === true ? {} : { ...prev };
    const overridable = new Set<string>(ROOM_OVERRIDABLE);

    for (const [k, v] of Object.entries(patch)) {
      if (k === 'reset') continue;
      if (!overridable.has(k)) throw invalid(`聊天室不支持覆盖限制项：${k}`);
      if (v === null || v === '' || v === undefined) {
        delete next[k as RoomOverrideKey];
      } else {
        try {
          next[k as RoomOverrideKey] = validateLimitValue(k as RoomOverrideKey, v);
        } catch (e) {
          throw invalid((e as Error).message);
        }
      }
    }

    const runWork = () => {
      this.db.prepare('UPDATE rooms SET limits_json = ? WHERE id = ?').run(JSON.stringify(next), roomId);
      this.audit.record({
        actor: auditActor ?? this.userToActor(actorUser),
        action: 'guard.update_room_limits',
        targetType: 'room',
        targetId: roomId,
        projectId: proj.id,
        departmentId: proj.department_id,
        before: prev,
        after: next,
        detail: `调整聊天室「${proj.name}/${room.name}」的 Guard 限制覆盖值`,
        ctx,
      });
    };
    if (ctx?.changeSetId) runWork();
    else this.db.transaction(runWork)();

    if (!ctx?.changeSetId) {
      this.notifier.emit({ type: 'room', roomId, projectId: proj.id });
      this.audit.emitChanged({ projectId: proj.id, departmentId: proj.department_id, actorUserId: actorUser.id });
    }
    const global = this.getGlobalLimits();
    return { effective: { ...global, ...next }, overrides: next, global };
  }

  private recordGuardEvent(
    rule: string,
    action: string,
    detail: string,
    refs: { participantId?: number | null; threadId?: number | null; roomId?: number | null; actorUserId?: number | null; projectId?: number | null; departmentId?: number | null } = {},
  ): void {
    this.db
      .prepare(
        `INSERT INTO events(ts, rule, action, detail, participant_id, thread_id, room_id, actor_user_id, project_id, department_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        this.clock.now(),
        rule,
        action,
        detail,
        refs.participantId ?? null,
        refs.threadId ?? null,
        refs.roomId ?? null,
        refs.actorUserId ?? null,
        refs.projectId ?? null,
        refs.departmentId ?? null,
      );
  }

  private userToActor(u: UserRow): Actor {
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

  // ---------------------------------------------------------------------------
  // 项目、授权（access_grants）、显式拒绝（access_denies）与聊天室管理（M02 / M04）
  // ---------------------------------------------------------------------------

  hydrateProject(row: ProjectRow, viewer: UserRow): ProjectDto {
    const dept = row.department_id ? this.policy.getDepartment(row.department_id) : undefined;
    const rooms = this.db
      .prepare('SELECT * FROM rooms WHERE project_id = ? ORDER BY is_default DESC, id ASC')
      .all(row.id) as RoomRow[];

    const visibleRooms = rooms.filter((r) => this.policy.canUserAccessRoom(viewer, r, row).allowed || this.policy.canUserManageProject(viewer, row));

    return {
      id: row.id,
      slug: row.slug,
      name: row.name,
      projectType: row.project_type,
      accessMode: row.access_mode,
      departmentId: row.department_id,
      departmentName: dept?.name ?? null,
      departmentStatus: dept?.status ?? null,
      isSensitive: row.is_sensitive === 1,
      isLegacy: row.is_legacy === 1,
      archived: row.archived_at !== null,
      canManage: this.policy.canUserManageProject(viewer, row),
      version: row.version,
      createdAt: row.created_at,
      rooms: visibleRooms.map((r) => this.hydrateRoom(r, row)),
    };
  }

  private hydrateRoom(r: RoomRow, p: ProjectRow): RoomDto {
    const needsHuman = (
      this.db.prepare("SELECT COUNT(*) AS c FROM threads WHERE room_id = ? AND status = 'paused'").get(r.id) as { c: number }
    ).c;
    const openThreads = (
      this.db.prepare("SELECT COUNT(*) AS c FROM threads WHERE room_id = ? AND status != 'resolved'").get(r.id) as { c: number }
    ).c;
    const memberCount = (
      this.db.prepare('SELECT COUNT(*) AS c FROM room_members WHERE room_id = ? AND removed_at IS NULL').get(r.id) as { c: number }
    ).c;

    return {
      id: r.id,
      projectId: r.project_id,
      projectSlug: p.slug,
      name: r.name,
      isDefault: r.is_default === 1,
      archived: r.archived_at !== null,
      paused: r.paused === 1,
      pauseReason: r.pause_reason,
      pausedAt: r.paused_at,
      needsHuman,
      openThreads,
      memberCount,
    };
  }

  /** P03 / P04：返回当前登录用户有权查看对话的项目概览 */
  getOverview(viewerUserId: number, opts?: { includeArchived?: boolean }): OverviewDto {
    const viewer = this.policy.requireActiveUser(viewerUserId);
    const rows = this.db
      .prepare(opts?.includeArchived ? 'SELECT * FROM projects ORDER BY id ASC' : 'SELECT * FROM projects WHERE archived_at IS NULL ORDER BY id ASC')
      .all() as ProjectRow[];

    const readable = rows.filter((p) => this.policy.evaluateUserProjectAccess(viewer, p).allowed);
    const projects = readable.map((p) => this.hydrateProject(p, viewer));
    let needsHumanTotal = 0;
    for (const p of projects) {
      for (const r of p.rooms) needsHumanTotal += r.needsHuman;
    }

    const pendingConfirmations = this.countPendingConfirmationsForUser(viewer);
    return {
      projects,
      global: this.getGlobalState(),
      needsHumanTotal,
      pendingConfirmations,
    };
  }

  /** P30：返回当前登录用户可管理/可见元数据的项目清单（无权查看的敏感项目一律隐藏） */
  listProjectsForAdmin(viewerUserId: number): ProjectDto[] {
    const viewer = this.policy.requireActiveUser(viewerUserId);
    const rows = this.db.prepare('SELECT * FROM projects ORDER BY archived_at IS NOT NULL, id DESC').all() as ProjectRow[];
    const visible = rows.filter((p) => this.policy.canUserSeeProjectMeta(viewer, p));
    return visible.map((p) => this.hydrateProject(p, viewer));
  }

  countPendingConfirmationsForUser(user: UserRow): number {
    const now = this.clock.now();
    if (user.role === 'boss') {
      const row = this.db
        .prepare(
          `SELECT COUNT(*) AS c FROM change_sets
            WHERE status = 'pending' AND expires_at > ?
              AND (approver_role = 'boss' OR approver_user_id = ?)`,
        )
        .get(now, user.id) as { c: number };
      return row.c;
    }
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS c FROM change_sets
          WHERE status = 'pending' AND expires_at > ?
            AND approver_role = 'owner' AND approver_user_id = ?`,
      )
      .get(now, user.id) as { c: number };
    return row.c;
  }

  /** 创建项目并自动创建默认聊天室（P07 / AI 代办） */
  createProject(
    actorUser: UserRow,
    input: {
      slug: string;
      name: string;
      projectType?: ProjectType;
      departmentId?: number | null;
      accessMode?: ProjectAccessMode;
      isSensitive?: boolean;
    },
    auditActor?: Actor,
    ctx?: AuditContext,
  ): { project: ProjectDto; defaultRoomId: number } {
    const slug = (input.slug ?? '').trim().toLowerCase();
    const name = (input.name ?? '').trim();
    const projectType: ProjectType = input.projectType ?? 'cross_department';
    const departmentId = input.departmentId ?? null;
    const isSensitive = !!input.isSensitive;
    let accessMode: ProjectAccessMode = input.accessMode ?? (projectType === 'department' ? 'department_default' : 'explicit_only');

    if (!SLUG_RE.test(slug)) throw invalid('项目标识（slug）仅支持小写字母、数字、下划线或连字符（1–49 位）。');
    if (!name || name.length > 80) throw invalid('项目名称不能为空且不超过 80 个字符。');
    if (!['department', 'cross_department', 'company'].includes(projectType)) {
      throw invalid(`无效的项目类型：${String(projectType)}`);
    }
    if (!['department_default', 'explicit_only'].includes(accessMode)) {
      throw invalid(`无效的准入模式：${String(accessMode)}`);
    }
    if (isSensitive) {
      if (actorUser.role !== 'boss') throw forbidden('仅老板可创建敏感项目。');
      if (projectType === 'company') throw invalid('敏感项目不能设为全公司公开类型。');
      accessMode = 'explicit_only';
    }

    // 权限校验：老板与管理员可建所有非敏感项目；部门负责人仅可建本部门非敏感项目
    if (actorUser.role === 'employee') {
      const headDeptIds = this.policy.listActiveHeadDepartmentIds(actorUser.id);
      if (projectType !== 'department' || !departmentId || !headDeptIds.includes(departmentId)) {
        throw forbidden('普通员工仅部门负责人可在所负责的活跃部门下新建部门项目。');
      }
    }

    if (projectType === 'department') {
      if (!departmentId) throw invalid('部门项目必须指定归属部门。');
      const dept = this.policy.getDepartment(departmentId);
      if (!dept) throw notFound('指定的归属部门不存在。');
    } else if (departmentId !== null) {
      const dept = this.policy.getDepartment(departmentId);
      if (!dept) throw notFound('指定的归属部门不存在。');
    }

    const now = this.clock.now();
    let projectId = 0;
    let defaultRoomId = 0;

    const runWork = () => {
      try {
        const res = this.db
          .prepare(
            `INSERT INTO projects(slug, name, department_id, project_type, access_mode, is_sensitive, is_legacy, version, created_at)
             VALUES (?, ?, ?, ?, ?, ?, 0, 1, ?)`,
          )
          .run(slug, name, departmentId, projectType, accessMode, isSensitive ? 1 : 0, now);
        projectId = Number(res.lastInsertRowid);
      } catch (e: unknown) {
        if (String(e).includes('UNIQUE')) throw conflict(`项目标识「${slug}」已存在。`, '请换一个项目标识。');
        throw e;
      }

      const rRes = this.db
        .prepare("INSERT INTO rooms(project_id, name, is_default, created_at) VALUES (?, '默认', 1, ?)")
        .run(projectId, now);
      defaultRoomId = Number(rRes.lastInsertRowid);

      this.audit.record({
        actor: auditActor ?? this.userToActor(actorUser),
        action: 'project.create',
        targetType: 'project',
        targetId: projectId,
        projectId,
        departmentId,
        after: { id: projectId, slug, name, projectType, departmentId, accessMode, isSensitive, defaultRoomId },
        detail: `新建${isSensitive ? '敏感' : ''}项目「${name}（${slug}）」，类型：${projectType}，并自动创建默认聊天室`,
        ctx,
      });
    };

    if (ctx?.changeSetId) runWork();
    else this.db.transaction(runWork)();

    if (!ctx?.changeSetId) {
      this.notifier.emit({ type: 'structure', projectId });
      this.audit.emitChanged({ projectId, departmentId, actorUserId: actorUser.id });
    }
    return { project: this.hydrateProject(this.policy.getProject(projectId)!, actorUser), defaultRoomId };
  }

  /** 修改项目属性（含归档/恢复、准入模式、敏感标记变更严格鉴权） */
  updateProject(
    actorUser: UserRow,
    projectId: number,
    input: {
      name?: string;
      projectType?: ProjectType;
      departmentId?: number | null;
      accessMode?: ProjectAccessMode;
      isSensitive?: boolean;
      archived?: boolean;
    },
    auditActor?: Actor,
    ctx?: AuditContext,
  ): ProjectDto {
    const prev = this.policy.getProject(projectId);
    if (!prev) throw notFound('项目不存在。');
    if (!this.policy.canUserManageProject(actorUser, prev)) {
      throw forbidden('无权管理此项目。');
    }

    const name = input.name !== undefined ? input.name.trim() : prev.name;
    const projectType = input.projectType ?? prev.project_type;
    const departmentId = input.departmentId !== undefined ? input.departmentId : prev.department_id;
    let accessMode = input.accessMode ?? prev.access_mode;
    const isSensitive = input.isSensitive !== undefined ? (input.isSensitive ? 1 : 0) : prev.is_sensitive;
    const archivedAt = input.archived !== undefined ? (input.archived ? this.clock.now() : null) : prev.archived_at;

    if (!name || name.length > 80) throw invalid('项目名称不能为空且不超过 80 个字符。');

    // 敏感标记仅老板可改
    if (isSensitive !== prev.is_sensitive && actorUser.role !== 'boss') {
      throw forbidden('仅老板可开启或取消项目的敏感标记。');
    }
    // 部门负责人/跨部门管理者不可变更项目类型、归属部门或转全公司
    if (actorUser.role === 'employee') {
      if (projectType !== prev.project_type || departmentId !== prev.department_id) {
        throw forbidden('仅老板或系统管理员可调整项目类型与归属部门。');
      }
    }
    if (isSensitive === 1) {
      if (projectType === 'company') throw invalid('敏感项目不能设为全公司公开类型。');
      accessMode = 'explicit_only';
    }
    if (projectType === 'department' && !departmentId) {
      throw invalid('部门项目必须指定归属部门。');
    }

    const runWork = () => {
      this.db
        .prepare(
          `UPDATE projects
              SET name = ?, project_type = ?, department_id = ?, access_mode = ?, is_sensitive = ?, archived_at = ?, version = version + 1
            WHERE id = ?`,
        )
        .run(name, projectType, departmentId, accessMode, isSensitive, archivedAt, projectId);

      const action =
        input.archived === true && prev.archived_at === null
          ? 'project.archive'
          : input.archived === false && prev.archived_at !== null
            ? 'project.restore'
            : 'project.update';

      this.audit.record({
        actor: auditActor ?? this.userToActor(actorUser),
        action,
        targetType: 'project',
        targetId: projectId,
        projectId,
        departmentId,
        before: {
          name: prev.name,
          projectType: prev.project_type,
          departmentId: prev.department_id,
          accessMode: prev.access_mode,
          isSensitive: prev.is_sensitive === 1,
          archived: prev.archived_at !== null,
        },
        after: {
          name,
          projectType,
          departmentId,
          accessMode,
          isSensitive: isSensitive === 1,
          archived: archivedAt !== null,
        },
        detail: `更新项目「${name}（${prev.slug}）」设置`,
        ctx,
      });
    };

    if (ctx?.changeSetId) runWork();
    else this.db.transaction(runWork)();

    if (!ctx?.changeSetId) {
      this.notifier.emit({ type: 'structure', projectId });
      this.notifier.emit({ type: 'authz_changed' });
      this.audit.emitChanged({ projectId, departmentId, actorUserId: actorUser.id });
    }
    return this.hydrateProject(this.policy.getProject(projectId)!, actorUser);
  }

  /** 创建项目下的附加聊天室 */
  createRoom(
    actorUser: UserRow,
    projectId: number,
    nameInput: string,
    auditActor?: Actor,
    ctx?: AuditContext,
  ): RoomDto {
    const proj = this.policy.getProject(projectId);
    if (!proj) throw notFound('项目不存在。');
    if (proj.archived_at !== null) throw invalid('已归档项目不可新建聊天室。');
    if (!this.policy.canUserManageProject(actorUser, proj)) {
      throw forbidden('无权在此项目下新建聊天室。');
    }
    const name = (nameInput ?? '').trim();
    if (!name || name.length > 50) throw invalid('聊天室名称不能为空且不超过 50 个字符。');

    const now = this.clock.now();
    let roomId = 0;
    try {
      const res = this.db
        .prepare('INSERT INTO rooms(project_id, name, is_default, created_at) VALUES (?, ?, 0, ?)')
        .run(projectId, name, now);
      roomId = Number(res.lastInsertRowid);
    } catch (e: unknown) {
      if (String(e).includes('UNIQUE')) throw conflict(`聊天室「${name}」已存在。`, '请换一个名称。');
      throw e;
    }

    this.audit.record({
      actor: auditActor ?? this.userToActor(actorUser),
      action: 'room.create',
      targetType: 'room',
      targetId: roomId,
      projectId,
      departmentId: proj.department_id,
      after: { id: roomId, projectId, name },
      detail: `在项目「${proj.name}」下新建聊天室「${name}」`,
      ctx,
    });
    if (!ctx?.changeSetId) {
      this.notifier.emit({ type: 'structure', projectId });
      this.audit.emitChanged({ projectId, departmentId: proj.department_id, actorUserId: actorUser.id });
    }
    return this.hydrateRoom(this.policy.getRoom(roomId)!, proj);
  }

  updateRoom(
    actorUser: UserRow,
    roomId: number,
    input: { name?: string; archived?: boolean },
    auditActor?: Actor,
    ctx?: AuditContext,
  ): RoomDto {
    const room = this.policy.getRoom(roomId);
    if (!room) throw notFound('聊天室不存在。');
    const proj = this.policy.getProject(room.project_id)!;
    if (!this.policy.canUserManageProject(actorUser, proj)) {
      throw forbidden('无权编辑此聊天室。');
    }
    const name = input.name !== undefined ? input.name.trim() : room.name;
    if (!name || name.length > 50) throw invalid('聊天室名称不能为空且不超过 50 个字符。');
    if (room.is_default === 1 && input.archived === true) {
      throw invalid('默认聊天室不可归档，如需归档请归档整个项目。');
    }
    const archivedAt = input.archived !== undefined ? (input.archived ? this.clock.now() : null) : room.archived_at;

    try {
      this.db.prepare('UPDATE rooms SET name = ?, archived_at = ? WHERE id = ?').run(name, archivedAt, roomId);
    } catch (e: unknown) {
      if (String(e).includes('UNIQUE')) throw conflict(`聊天室「${name}」已存在。`, '请换一个名称。');
      throw e;
    }

    this.audit.record({
      actor: auditActor ?? this.userToActor(actorUser),
      action: 'room.update',
      targetType: 'room',
      targetId: roomId,
      projectId: proj.id,
      departmentId: proj.department_id,
      before: { name: room.name, archived: room.archived_at !== null },
      after: { name, archived: archivedAt !== null },
      detail: `更新聊天室「${proj.name}/${name}」`,
      ctx,
    });
    if (!ctx?.changeSetId) {
      this.notifier.emit({ type: 'structure', projectId: proj.id });
      this.audit.emitChanged({ projectId: proj.id, departmentId: proj.department_id, actorUserId: actorUser.id });
    }
    return this.hydrateRoom(this.policy.getRoom(roomId)!, proj);
  }

  // ---------------------------------------------------------------------------
  // 项目授权（access_grants）与显式拒绝名单（access_denies）
  // ---------------------------------------------------------------------------

  listProjectGrantsAndDenies(viewerUserId: number, projectId: number): {
    grants: ProjectGrantDto[];
    denies: ProjectDenyDto[];
  } {
    const viewer = this.policy.requireActiveUser(viewerUserId);
    const proj = this.policy.getProject(projectId);
    if (!proj) throw notFound('项目不存在。');
    if (!this.policy.canUserManageProject(viewer, proj) && !this.policy.evaluateUserProjectAccess(viewer, proj).allowed) {
      throw notFound('项目不存在或无权查看。');
    }

    const grantRows = this.db
      .prepare(
        `SELECT g.*, u.display_name AS creator_name
           FROM access_grants g
           LEFT JOIN users u ON u.id = g.created_by_user_id
          WHERE g.resource_type = 'project' AND g.resource_id = ? AND g.revoked_at IS NULL
          ORDER BY g.id ASC`,
      )
      .all(projectId) as {
      id: number;
      resource_id: number;
      subject_type: GrantSubjectType;
      subject_id: number;
      grant_level: GrantLevel;
      creator_name: string | null;
      created_at: number;
    }[];

    const grants: ProjectGrantDto[] = grantRows.map((g) => ({
      id: g.id,
      projectId: g.resource_id,
      subjectType: g.subject_type,
      subjectId: g.subject_id,
      subjectLabel: this.describeSubject(g.subject_type, g.subject_id),
      grantLevel: g.grant_level,
      createdByDisplayName: g.creator_name,
      createdAt: g.created_at,
    }));

    const roomIds = (
      this.db.prepare('SELECT id FROM rooms WHERE project_id = ?').all(projectId) as { id: number }[]
    ).map((r) => r.id);

    const denyRows = this.db
      .prepare(
        `SELECT d.*, u.display_name AS creator_name
           FROM access_denies d
           LEFT JOIN users u ON u.id = d.created_by_user_id
          WHERE d.lifted_at IS NULL
            AND ((d.resource_type = 'project' AND d.resource_id = ?)
                 ${roomIds.length ? `OR (d.resource_type = 'room' AND d.resource_id IN (${roomIds.map(() => '?').join(',')}))` : ''})
          ORDER BY d.id DESC`,
      )
      .all(projectId, ...roomIds) as {
      id: number;
      resource_type: 'project' | 'room';
      resource_id: number;
      subject_type: 'user' | 'agent';
      subject_id: number;
      reason: string;
      creator_name: string | null;
      created_at: number;
    }[];

    const denies: ProjectDenyDto[] = denyRows.map((d) => ({
      id: d.id,
      resourceType: d.resource_type,
      resourceId: d.resource_id,
      subjectType: d.subject_type,
      subjectId: d.subject_id,
      subjectLabel: this.describeSubject(d.subject_type, d.subject_id),
      reason: d.reason,
      createdByDisplayName: d.creator_name,
      createdAt: d.created_at,
    }));

    return { grants, denies };
  }

  private describeSubject(type: GrantSubjectType, id: number): string {
    if (type === 'company') return '全公司';
    if (type === 'user') {
      const u = this.policy.getUser(id);
      return u ? `${u.display_name}（${u.username}）` : `员工 #${id}`;
    }
    if (type === 'department') {
      const d = this.policy.getDepartment(id);
      return d ? `部门：${d.name}` : `部门 #${id}`;
    }
    if (type === 'membership') {
      const row = this.db
        .prepare(
          `SELECT u.display_name, d.name AS dept_name, m.position_title
             FROM memberships m
             JOIN users u ON u.id = m.user_id
             JOIN departments d ON d.id = m.department_id
            WHERE m.id = ?`,
        )
        .get(id) as { display_name: string; dept_name: string; position_title: string } | undefined;
      return row ? `${row.display_name} · ${row.dept_name}/${row.position_title}` : `任职 #${id}`;
    }
    const a = this.policy.getAgent(id);
    if (a) {
      const owner = this.policy.getUser(a.user_id);
      return `${a.name}${a.is_brain ? '（总大脑）' : ''}${owner ? ` · ${owner.display_name}` : ''}`;
    }
    return `Agent #${id}`;
  }

  /**
   * 授予项目访问权限（B3 严格防自授与敏感双授权检查）。
   */
  grantProjectAccess(
    actorUser: UserRow,
    input: {
      projectId: number;
      subjectType: GrantSubjectType;
      subjectId: number;
      grantLevel?: GrantLevel;
    },
    auditActor?: Actor,
    ctx?: AuditContext,
  ): ProjectGrantDto {
    const proj = this.policy.getProject(input.projectId);
    if (!proj) throw notFound('项目不存在。');
    if (!this.policy.canUserManageProject(actorUser, proj)) {
      throw forbidden('无权配置该项目的访问权限。');
    }

    const subjectType = input.subjectType;
    const subjectId = subjectType === 'company' ? 0 : input.subjectId;
    const grantLevel: GrantLevel = input.grantLevel === 'manager' ? 'manager' : 'member';

    // B3：仅老板可操作敏感项目授权、授权总大脑、授权给 sysadmin
    if (proj.is_sensitive === 1 && actorUser.role !== 'boss') {
      throw forbidden('敏感项目的任何人员或 Agent 授权均必须由老板本人操作。');
    }
    if (proj.is_sensitive === 1 && (subjectType === 'department' || subjectType === 'company')) {
      throw invalid('敏感项目仅支持逐人（user）、逐岗位（membership）或逐 Agent 授权，禁止部门组/全公司授权。');
    }

    if (subjectType === 'user') {
      const targetUser = this.policy.getUser(subjectId);
      if (!targetUser) throw notFound('目标员工不存在。');
      if (targetUser.role === 'sysadmin' && actorUser.role !== 'boss') {
        throw forbidden('系统管理员不能为自己或其他系统管理员授予项目内容访问权限，须由老板显式授权。');
      }
      if (actorUser.role === 'sysadmin' && targetUser.id === actorUser.id) {
        throw forbidden('系统管理员禁止给自己授予项目权限。');
      }
    } else if (subjectType === 'agent') {
      const targetAgent = this.policy.getAgent(subjectId);
      if (!targetAgent) throw notFound('目标 Agent 不存在。');
      if (targetAgent.is_brain === 1 && actorUser.role !== 'boss') {
        throw forbidden('总大脑的项目专属授权仅老板可操作。');
      }
      const owner = this.policy.getUser(targetAgent.user_id);
      if (owner?.role === 'sysadmin' && actorUser.role !== 'boss') {
        throw forbidden('为系统管理员名下 Agent 授予项目访问权必须由老板操作。');
      }
    } else if (subjectType === 'department') {
      if (!this.policy.getDepartment(subjectId)) throw notFound('目标部门不存在。');
    } else if (subjectType === 'membership') {
      const m = this.db.prepare('SELECT id, user_id FROM memberships WHERE id = ?').get(subjectId) as
        | { id: number; user_id: number }
        | undefined;
      if (!m) throw notFound('目标任职不存在。');
      const u = this.policy.getUser(m.user_id);
      if (u?.role === 'sysadmin' && actorUser.role !== 'boss') {
        throw forbidden('涉及系统管理员的授权须由老板操作。');
      }
    } else if (subjectType !== 'company') {
      throw invalid(`无效的授权主体类型：${String(subjectType)}`);
    }

    const now = this.clock.now();
    let grantId = 0;

    const runWork = () => {
      const existing = this.db
        .prepare(
          `SELECT id, grant_level FROM access_grants
            WHERE resource_type = 'project' AND resource_id = ? AND subject_type = ? AND subject_id = ? AND revoked_at IS NULL`,
        )
        .get(proj.id, subjectType, subjectId) as { id: number; grant_level: GrantLevel } | undefined;

      if (existing) {
        if (existing.grant_level !== grantLevel) {
          this.db.prepare('UPDATE access_grants SET grant_level = ? WHERE id = ?').run(grantLevel, existing.id);
        }
        grantId = existing.id;
      } else {
        const res = this.db
          .prepare(
            `INSERT INTO access_grants(resource_type, resource_id, subject_type, subject_id, grant_level, created_by_user_id, created_at)
             VALUES ('project', ?, ?, ?, ?, ?, ?)`,
          )
          .run(proj.id, subjectType, subjectId, grantLevel, actorUser.id, now);
        grantId = Number(res.lastInsertRowid);
      }

      this.audit.record({
        actor: auditActor ?? this.userToActor(actorUser),
        action: 'grant.create',
        targetType: 'access_grant',
        targetId: grantId,
        projectId: proj.id,
        departmentId: proj.department_id,
        after: { projectId: proj.id, subjectType, subjectId, grantLevel, isSensitive: proj.is_sensitive === 1 },
        detail: `授予「${this.describeSubject(subjectType, subjectId)}」访问项目「${proj.name}」（级别：${grantLevel}）`,
        ctx,
      });
    };

    if (ctx?.changeSetId) runWork();
    else this.db.transaction(runWork)();

    if (!ctx?.changeSetId) {
      this.notifier.emit({ type: 'structure', projectId: proj.id });
      this.notifier.emit({ type: 'authz_changed' });
      this.audit.emitChanged({ projectId: proj.id, departmentId: proj.department_id, actorUserId: actorUser.id });
    }

    return {
      id: grantId,
      projectId: proj.id,
      subjectType,
      subjectId,
      subjectLabel: this.describeSubject(subjectType, subjectId),
      grantLevel,
      createdByDisplayName: actorUser.display_name,
      createdAt: now,
    };
  }

  /** 撤销单条项目授权，并在提交后唤醒受影响 Agent */
  revokeProjectAccess(actorUser: UserRow, grantId: number, auditActor?: Actor, ctx?: AuditContext): void {
    const grant = this.db
      .prepare("SELECT * FROM access_grants WHERE id = ? AND resource_type = 'project' AND revoked_at IS NULL")
      .get(grantId) as
      | {
          id: number;
          resource_id: number;
          subject_type: GrantSubjectType;
          subject_id: number;
          grant_level: GrantLevel;
        }
      | undefined;
    if (!grant) throw notFound('授权记录不存在或已撤销。');
    const proj = this.policy.getProject(grant.resource_id)!;
    if (!this.policy.canUserManageProject(actorUser, proj)) {
      throw forbidden('无权撤销此项目授权。');
    }
    if (proj.is_sensitive === 1 && actorUser.role !== 'boss') {
      throw forbidden('敏感项目授权仅老板可撤销。');
    }

    const now = this.clock.now();
    const roomIds = (
      this.db.prepare('SELECT id FROM rooms WHERE project_id = ?').all(proj.id) as { id: number }[]
    ).map((r) => r.id);

    const runWork = () => {
      this.db.prepare('UPDATE access_grants SET revoked_at = ? WHERE id = ?').run(now, grantId);
      this.audit.record({
        actor: auditActor ?? this.userToActor(actorUser),
        action: 'grant.revoke',
        targetType: 'access_grant',
        targetId: grantId,
        projectId: proj.id,
        departmentId: proj.department_id,
        before: {
          projectId: proj.id,
          subjectType: grant.subject_type,
          subjectId: grant.subject_id,
          grantLevel: grant.grant_level,
        },
        after: { revokedAt: now },
        detail: `撤销「${this.describeSubject(grant.subject_type, grant.subject_id)}」对项目「${proj.name}」的授权`,
        ctx,
      });
    };

    if (ctx?.changeSetId) runWork();
    else this.db.transaction(runWork)();

    if (!ctx?.changeSetId) {
      if (grant.subject_type === 'agent') this.notifier.wakeAgent(grant.subject_id);
      else this.notifier.wakeAllAgents();
      for (const rid of roomIds) this.notifier.wakeRoom(rid);
      this.notifier.emit({ type: 'structure', projectId: proj.id });
      this.notifier.emit({ type: 'authz_changed' });
      this.audit.emitChanged({ projectId: proj.id, departmentId: proj.department_id, actorUserId: actorUser.id });
    }
  }

  /** 添加显式拒绝记录（用于将特定员工或 Agent 强行排除出默认部门/全公司项目或聊天室） */
  addAccessDeny(
    actorUser: UserRow,
    input: {
      resourceType: 'project' | 'room';
      resourceId: number;
      subjectType: 'user' | 'agent';
      subjectId: number;
      reason?: string;
    },
    auditActor?: Actor,
    ctx?: AuditContext,
  ): ProjectDenyDto {
    let proj: ProjectRow | undefined;
    if (input.resourceType === 'project') {
      proj = this.policy.getProject(input.resourceId);
    } else {
      const room = this.policy.getRoom(input.resourceId);
      if (room) proj = this.policy.getProject(room.project_id);
    }
    if (!proj) throw notFound('目标项目或聊天室不存在。');
    if (!this.policy.canUserManageProject(actorUser, proj)) {
      throw forbidden('无权设置该空间的显式拒绝规则。');
    }

    const reason = (input.reason ?? '').trim() || '管理员移出';
    const now = this.clock.now();
    let denyId = 0;

    const runWork = () => {
      const existing = this.db
        .prepare(
          `SELECT id FROM access_denies
            WHERE resource_type = ? AND resource_id = ? AND subject_type = ? AND subject_id = ? AND lifted_at IS NULL`,
        )
        .get(input.resourceType, input.resourceId, input.subjectType, input.subjectId) as { id: number } | undefined;
      if (existing) {
        denyId = existing.id;
      } else {
        const res = this.db
          .prepare(
            `INSERT INTO access_denies(resource_type, resource_id, subject_type, subject_id, reason, created_by_user_id, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(input.resourceType, input.resourceId, input.subjectType, input.subjectId, reason, actorUser.id, now);
        denyId = Number(res.lastInsertRowid);
      }

      // 若是拒绝 Agent，同步将其在该空间下的 room_members 标记为 removed_at
      if (input.subjectType === 'agent') {
        if (input.resourceType === 'room') {
          this.db
            .prepare(
              `UPDATE room_members SET removed_at = ?
                WHERE room_id = ? AND removed_at IS NULL
                  AND participant_id IN (SELECT id FROM participants WHERE agent_id = ?)`,
            )
            .run(now, input.resourceId, input.subjectId);
        } else {
          this.db
            .prepare(
              `UPDATE room_members SET removed_at = ?
                WHERE room_id IN (SELECT id FROM rooms WHERE project_id = ?) AND removed_at IS NULL
                  AND participant_id IN (SELECT id FROM participants WHERE agent_id = ?)`,
            )
            .run(now, input.resourceId, input.subjectId);
        }
      }

      this.audit.record({
        actor: auditActor ?? this.userToActor(actorUser),
        action: 'deny.create',
        targetType: 'access_deny',
        targetId: denyId,
        projectId: proj!.id,
        departmentId: proj!.department_id,
        after: { ...input, reason },
        detail: `将「${this.describeSubject(input.subjectType, input.subjectId)}」移出/禁止访问（${reason}）`,
        ctx,
      });
    };

    if (ctx?.changeSetId) runWork();
    else this.db.transaction(runWork)();

    if (!ctx?.changeSetId) {
      if (input.subjectType === 'agent') {
        this.notifier.wakeAgent(input.subjectId);
      } else if (input.subjectType === 'user') {
        const userAgents = this.db
          .prepare('SELECT id FROM agents WHERE user_id = ?')
          .all(input.subjectId) as { id: number }[];
        for (const ua of userAgents) this.notifier.wakeAgent(ua.id);
      }
      if (input.resourceType === 'room') this.notifier.wakeRoom(input.resourceId);
      this.notifier.emit({ type: 'structure', projectId: proj.id });
      this.notifier.emit({ type: 'authz_changed' });
      this.audit.emitChanged({ projectId: proj.id, departmentId: proj.department_id, actorUserId: actorUser.id });
    }

    return {
      id: denyId,
      resourceType: input.resourceType,
      resourceId: input.resourceId,
      subjectType: input.subjectType,
      subjectId: input.subjectId,
      subjectLabel: this.describeSubject(input.subjectType, input.subjectId),
      reason,
      createdByDisplayName: actorUser.display_name,
      createdAt: now,
    };
  }

  /** B4：显式重新准入（解除 access_denies 并清理对应 room_members.removed_at） */
  liftAccessDeny(actorUser: UserRow, denyId: number, auditActor?: Actor, ctx?: AuditContext): void {
    const deny = this.db
      .prepare('SELECT * FROM access_denies WHERE id = ? AND lifted_at IS NULL')
      .get(denyId) as
      | {
          id: number;
          resource_type: 'project' | 'room';
          resource_id: number;
          subject_type: 'user' | 'agent';
          subject_id: number;
          reason: string;
        }
      | undefined;
    if (!deny) throw notFound('拒绝记录不存在或已解除。');

    const proj =
      deny.resource_type === 'project'
        ? this.policy.getProject(deny.resource_id)
        : this.policy.getProject(this.policy.getRoom(deny.resource_id)?.project_id ?? -1);
    if (!proj) throw notFound('关联项目不存在。');
    if (!this.policy.canUserManageProject(actorUser, proj)) {
      throw forbidden('无权解除该拒绝规则。');
    }

    const now = this.clock.now();
    const runWork = () => {
      this.db.prepare('UPDATE access_denies SET lifted_at = ? WHERE id = ?').run(now, denyId);
      if (deny.subject_type === 'agent') {
        if (deny.resource_type === 'room') {
          this.db
            .prepare(
              `UPDATE room_members SET removed_at = NULL
                WHERE room_id = ? AND participant_id IN (SELECT id FROM participants WHERE agent_id = ?)`,
            )
            .run(deny.resource_id, deny.subject_id);
        } else {
          this.db
            .prepare(
              `UPDATE room_members SET removed_at = NULL
                WHERE room_id IN (SELECT id FROM rooms WHERE project_id = ?)
                  AND participant_id IN (SELECT id FROM participants WHERE agent_id = ?)`,
            )
            .run(deny.resource_id, deny.subject_id);
        }
      }

      this.audit.record({
        actor: auditActor ?? this.userToActor(actorUser),
        action: 'deny.lift',
        targetType: 'access_deny',
        targetId: denyId,
        projectId: proj.id,
        departmentId: proj.department_id,
        before: { active: true, reason: deny.reason },
        after: { liftedAt: now },
        detail: `显式重新准入「${this.describeSubject(deny.subject_type, deny.subject_id)}」`,
        ctx,
      });
    };

    if (ctx?.changeSetId) runWork();
    else this.db.transaction(runWork)();

    if (!ctx?.changeSetId) {
      this.notifier.emit({ type: 'structure', projectId: proj.id });
      this.notifier.emit({ type: 'authz_changed' });
      this.audit.emitChanged({ projectId: proj.id, departmentId: proj.department_id, actorUserId: actorUser.id });
    }
  }

  // ---------------------------------------------------------------------------
  // 参与者、在线态与成员控制（含 B1 / B4）
  // ---------------------------------------------------------------------------

  private participantPresence(p: ParticipantRow): Presence {
    if (this.notifier.isListening(p.id)) return 'listening';
    if (p.agent_id !== null && this.notifier.isAgentListening(p.agent_id)) return 'listening';
    if (!p.last_seen_at) return 'offline';
    const age = this.clock.now() - p.last_seen_at;
    if (age < ACTIVE_MS) return 'active';
    if (age < IDLE_MS) return 'idle';
    return 'offline';
  }

  private participantDisplayName(p: ParticipantRow): string {
    if (p.agent_id !== null) {
      const a = this.policy.getAgent(p.agent_id);
      if (a) return p.session_name === 'default' || p.session_name === a.name ? a.name : `${a.name}/${p.session_name}`;
    }
    const m = this.db.prepare('SELECT name, label FROM machines WHERE id = ?').get(p.machine_id) as
      | { name: string; label: string }
      | undefined;
    const base = m?.label || m?.name || `m${p.machine_id}`;
    return `${base}/${p.session_name}`;
  }

  private buildMemberInfo(p: ParticipantRow, joinedAt: number): MemberInfo {
    const m = this.db.prepare('SELECT * FROM machines WHERE id = ?').get(p.machine_id) as MachineRow | undefined;
    const a = p.agent_id !== null ? this.policy.getAgent(p.agent_id) : undefined;
    const owner = a ? this.policy.getUser(a.user_id) : undefined;
    const mem = a?.membership_id
      ? (this.db
          .prepare(
            `SELECT m.position_title, d.name AS department_name
               FROM memberships m JOIN departments d ON d.id = m.department_id
              WHERE m.id = ?`,
          )
          .get(a.membership_id) as { position_title: string; department_name: string } | undefined)
      : undefined;

    // 新体系下判断是否被撤销：检查该 Agent 是否已无任何活跃令牌或已停用（不误把历史首次签发 machine_id 撤销当成整体失效）
    let revoked = false;
    if (p.agent_id !== null) {
      const activeTok = this.db
        .prepare('SELECT 1 FROM machines WHERE agent_id = ? AND revoked_at IS NULL LIMIT 1')
        .get(p.agent_id);
      revoked = !activeTok || !a || a.status !== 'active';
    } else {
      revoked = !m || m.revoked_at !== null;
    }

    return {
      id: p.id,
      name: this.participantDisplayName(p),
      agentId: p.agent_id,
      agentName: a?.name ?? null,
      isBrain: a?.is_brain === 1,
      ownerDisplayName: owner?.display_name ?? null,
      departmentName: mem?.department_name ?? (a?.is_brain === 1 ? '总大脑 · 经营决策' : null),
      positionTitle: mem?.position_title ?? (a?.is_brain === 1 ? '老板总大脑' : null),
      dutySummary: a?.duty_summary ?? '',
      machineId: p.machine_id,
      machineName: m?.label || m?.name || `m${p.machine_id}`,
      sessionName: p.session_name,
      role: p.role || a?.duty_summary || '',
      presence: this.participantPresence(p),
      lastSeenAt: p.last_seen_at,
      joinedAt,
      muted: p.muted === 1,
      machineRevoked: revoked,
    };
  }

  private getRoomMembers(roomId: number): MemberInfo[] {
    const rows = this.db
      .prepare(
        `SELECT p.*, rm.joined_at
           FROM room_members rm
           JOIN participants p ON p.id = rm.participant_id
          WHERE rm.room_id = ? AND rm.removed_at IS NULL
          ORDER BY rm.joined_at ASC, p.id ASC`,
      )
      .all(roomId) as (ParticipantRow & { joined_at: number })[];
    return rows.map((r) => this.buildMemberInfo(r, r.joined_at));
  }

  /** B4：从聊天室移出成员，写入 access_denies 防止通过 join 或换 session_name 自行恢复 */
  removeRoomMember(
    actorUser: UserRow,
    roomId: number,
    participantId: number,
    reason?: string,
    auditActor?: Actor,
    ctx?: AuditContext,
  ): void {
    const room = this.policy.getRoom(roomId);
    if (!room) throw notFound('聊天室不存在。');
    const proj = this.policy.getProject(room.project_id)!;
    if (!this.policy.canUserManageProject(actorUser, proj)) {
      throw forbidden('无权移出此聊天室成员。');
    }
    const p = this.db.prepare('SELECT * FROM participants WHERE id = ?').get(participantId) as ParticipantRow | undefined;
    if (!p) throw notFound('参与者不存在。');

    const now = this.clock.now();
    const cleanReason = (reason ?? '').trim() || '管理员移出聊天室';

    const runWork = () => {
      this.db
        .prepare('UPDATE room_members SET removed_at = ? WHERE room_id = ? AND participant_id = ?')
        .run(now, roomId, participantId);

      // B4 关键：按稳定 Agent ID 写入 room 级 access_denies，确保换 session_name 也不能重新加入
      if (p.agent_id !== null) {
        const exists = this.db
          .prepare(
            "SELECT id FROM access_denies WHERE resource_type = 'room' AND resource_id = ? AND subject_type = 'agent' AND subject_id = ? AND lifted_at IS NULL",
          )
          .get(roomId, p.agent_id);
        if (!exists) {
          this.db
            .prepare(
              `INSERT INTO access_denies(resource_type, resource_id, subject_type, subject_id, reason, created_by_user_id, created_at)
               VALUES ('room', ?, 'agent', ?, ?, ?, ?)`,
            )
            .run(roomId, p.agent_id, cleanReason, actorUser.id, now);
        }
        // 同时将同一 Agent 在本聊天室的其他历史 participant 行也标记移出
        this.db
          .prepare(
            `UPDATE room_members SET removed_at = ?
              WHERE room_id = ? AND removed_at IS NULL
                AND participant_id IN (SELECT id FROM participants WHERE agent_id = ?)`,
          )
          .run(now, roomId, p.agent_id);
      }

      this.db
        .prepare('UPDATE participants SET listen_key = NULL, listen_key_expires_at = NULL WHERE id = ?')
        .run(participantId);

      this.recordGuardEvent('G9', 'member_removed', `${this.participantDisplayName(p)} 被移出聊天室（${cleanReason}）`, {
        participantId,
        roomId,
        actorUserId: actorUser.id,
        projectId: proj.id,
        departmentId: proj.department_id,
      });

      this.audit.record({
        actor: auditActor ?? this.userToActor(actorUser),
        action: 'room.remove_member',
        targetType: 'participant',
        targetId: participantId,
        projectId: proj.id,
        departmentId: proj.department_id,
        after: { roomId, participantId, agentId: p.agent_id, reason: cleanReason },
        detail: `将「${this.participantDisplayName(p)}」移出聊天室「${proj.name}/${room.name}」并写入拒绝名单`,
        ctx,
      });
    };

    if (ctx?.changeSetId) runWork();
    else this.db.transaction(runWork)();

    if (!ctx?.changeSetId) {
      if (p.agent_id !== null) this.notifier.wakeAgent(p.agent_id);
      else this.notifier.wakeParticipant(participantId);
      this.notifier.emit({ type: 'room', roomId, projectId: proj.id });
      this.notifier.emit({ type: 'events', projectId: proj.id, roomId });
      this.audit.emitChanged({ projectId: proj.id, departmentId: proj.department_id, actorUserId: actorUser.id });
    }
  }

  /** 禁言或解除禁言参与者（H5） */
  setParticipantMuted(
    actorUser: UserRow,
    participantId: number,
    muted: boolean,
    auditActor?: Actor,
    ctx?: AuditContext,
  ): void {
    const p = this.db.prepare('SELECT * FROM participants WHERE id = ?').get(participantId) as ParticipantRow | undefined;
    if (!p) throw notFound('参与者不存在。');
    const proj = this.policy.getProject(p.project_id)!;
    if (!this.policy.canUserManageProject(actorUser, proj)) {
      throw forbidden('无权禁言或解除禁言该成员。');
    }

    const runWork = () => {
      this.db.prepare('UPDATE participants SET muted = ? WHERE id = ?').run(muted ? 1 : 0, participantId);
      this.recordGuardEvent('G9', muted ? 'participant_mute' : 'participant_unmute', `${this.participantDisplayName(p)} ${muted ? '已禁言' : '已解除禁言'}`, {
        participantId,
        roomId: p.current_room_id,
        actorUserId: actorUser.id,
        projectId: proj.id,
        departmentId: proj.department_id,
      });
      this.audit.record({
        actor: auditActor ?? this.userToActor(actorUser),
        action: muted ? 'participant.mute' : 'participant.unmute',
        targetType: 'participant',
        targetId: participantId,
        projectId: proj.id,
        departmentId: proj.department_id,
        before: { muted: p.muted === 1 },
        after: { muted },
        detail: `${muted ? '禁言' : '解除禁言'}成员「${this.participantDisplayName(p)}」`,
        ctx,
      });
    };

    if (ctx?.changeSetId) runWork();
    else this.db.transaction(runWork)();

    if (!ctx?.changeSetId) {
      if (muted) {
        this.notifier.wakeParticipant(participantId);
        if (p.agent_id !== null) this.notifier.wakeAgent(p.agent_id);
      } else if (p.agent_id !== null) {
        this.notifier.wakeAgent(p.agent_id);
      }
      if (p.current_room_id) this.notifier.emit({ type: 'room', roomId: p.current_room_id, projectId: proj.id });
      this.audit.emitChanged({ projectId: proj.id, departmentId: proj.department_id, actorUserId: actorUser.id });
    }
  }

  /** 暂停或恢复单个聊天室 */
  setRoomPaused(
    actorUser: UserRow,
    roomId: number,
    paused: boolean,
    reason?: string,
    auditActor?: Actor,
    ctx?: AuditContext,
  ): RoomDto {
    const room = this.policy.getRoom(roomId);
    if (!room) throw notFound('聊天室不存在。');
    const proj = this.policy.getProject(room.project_id)!;
    if (!this.policy.canUserManageProject(actorUser, proj)) {
      throw forbidden('无权暂停或恢复此聊天室。');
    }

    const now = this.clock.now();
    const cleanReason = paused ? (reason ?? '').trim() || '管理员手动暂停' : null;

    const runWork = () => {
      if (paused) {
        this.db
          .prepare('UPDATE rooms SET paused = 1, pause_reason = ?, paused_at = ? WHERE id = ?')
          .run(cleanReason, now, roomId);
      } else {
        // 恢复时重置房间配额窗口起算时间
        this.db
          .prepare('UPDATE rooms SET paused = 0, pause_reason = NULL, paused_at = NULL, budget_reset_at = ? WHERE id = ?')
          .run(now, roomId);
      }
      this.recordGuardEvent(
        'G9',
        paused ? 'room_pause' : 'room_resume',
        paused ? `聊天室「${room.name}」已暂停（${cleanReason}）` : `聊天室「${room.name}」已恢复`,
        {
          roomId,
          actorUserId: actorUser.id,
          projectId: proj.id,
          departmentId: proj.department_id,
        },
      );
      this.audit.record({
        actor: auditActor ?? this.userToActor(actorUser),
        action: paused ? 'room.pause' : 'room.resume',
        targetType: 'room',
        targetId: roomId,
        projectId: proj.id,
        departmentId: proj.department_id,
        before: { paused: room.paused === 1, pauseReason: room.pause_reason },
        after: { paused, pauseReason: cleanReason },
        detail: `${paused ? '暂停' : '恢复'}聊天室「${proj.name}/${room.name}」`,
        ctx,
      });
    };

    if (ctx?.changeSetId) runWork();
    else this.db.transaction(runWork)();

    if (!ctx?.changeSetId) {
      if (paused) this.notifier.wakeRoom(roomId);
      this.notifier.emit({ type: 'room', roomId, projectId: proj.id });
      this.notifier.emit({ type: 'events', projectId: proj.id, roomId });
      this.audit.emitChanged({ projectId: proj.id, departmentId: proj.department_id, actorUserId: actorUser.id });
    }
    return this.hydrateRoom(this.policy.getRoom(roomId)!, proj);
  }

  // ---------------------------------------------------------------------------
  // 话题计算辅助与人类实名快照构建
  // ---------------------------------------------------------------------------

  private buildHumanRoleSnapshot(user: UserRow, project: ProjectRow): string {
    const memberships = this.policy.listActiveMemberships(user.id);
    if (project.department_id !== null) {
      const matched = memberships.find((m) => m.department_id === project.department_id);
      if (matched) return `${matched.department_name} · ${matched.position_title}`;
    }
    if (memberships.length > 0) {
      const m = memberships[0];
      return `${m.department_name} · ${m.position_title}`;
    }
    if (user.role === 'boss') return '老板';
    if (user.role === 'sysadmin') return '系统管理员';
    return '员工';
  }

  private getThreadTopPerAi(thread: ThreadRow): { count: number; name: string | null } {
    const row = this.db
      .prepare(
        `SELECT sender_pid, COUNT(*) AS c
           FROM messages
          WHERE thread_id = ? AND kind = 'ai' AND id > ? AND sender_pid IS NOT NULL
          GROUP BY sender_pid
          ORDER BY c DESC
          LIMIT 1`,
      )
      .get(thread.id, thread.streak_base_id) as { sender_pid: number; c: number } | undefined;
    if (!row) return { count: 0, name: null };
    const p = this.db.prepare('SELECT * FROM participants WHERE id = ?').get(row.sender_pid) as ParticipantRow | undefined;
    return { count: row.c, name: p ? this.participantDisplayName(p) : `p${row.sender_pid}` };
  }

  private getThreadCreatorName(t: ThreadRow): string {
    if (t.creator_display_name_snapshot) return t.creator_display_name_snapshot;
    if (t.creator_user_id) {
      const u = this.policy.getUser(t.creator_user_id);
      if (u) return u.display_name;
    }
    if (t.creator_pid) {
      const p = this.db.prepare('SELECT * FROM participants WHERE id = ?').get(t.creator_pid) as ParticipantRow | undefined;
      if (p) return this.participantDisplayName(p);
    }
    return '员工';
  }

  private isAddressedToParticipant(to: ParsedTo, p: ParticipantRow, senderPid: number | null): boolean {
    if (senderPid !== null && senderPid === p.id) return false;
    if (to.all) return true;
    if (to.p.includes(p.id)) return true;
    if (p.agent_id !== null && to.a.includes(p.agent_id)) return true;
    if (p.agent_id === null && to.m.includes(p.machine_id)) return true;
    return false;
  }

  private describeParsedTo(to: ParsedTo): RecipientsDto {
    const participants: { id: number; name: string }[] = [];
    const machines: { id: number; name: string }[] = [];
    for (const pid of to.p) {
      const p = this.db.prepare('SELECT * FROM participants WHERE id = ?').get(pid) as ParticipantRow | undefined;
      participants.push({ id: pid, name: p ? this.participantDisplayName(p) : `p${pid}` });
    }
    for (const aid of to.a) {
      const a = this.policy.getAgent(aid);
      machines.push({ id: aid, name: a ? `@${a.name}` : `@a${aid}` });
    }
    for (const mid of to.m) {
      const m = this.db.prepare('SELECT name, label FROM machines WHERE id = ?').get(mid) as
        | { name: string; label: string }
        | undefined;
      machines.push({ id: mid, name: `@${m?.label || m?.name || `m${mid}`}` });
    }
    return { all: to.all, participants, machines };
  }

  private computeThreadWaitingOn(t: ThreadRow): string[] | null {
    if (t.status !== 'open' || !t.last_message_id) return null;
    const last = this.db.prepare('SELECT * FROM messages WHERE id = ?').get(t.last_message_id) as MessageRow | undefined;
    if (!last || last.reply_expected !== 1) return null;
    const to = parseToJson(last.to_json);
    if (to.all) return ['全体成员'];
    const names: string[] = [];
    const dto = this.describeParsedTo(to);
    for (const x of dto.participants) names.push(x.name);
    for (const x of dto.machines) names.push(x.name);
    return names.length ? names : null;
  }

  private buildThreadInfo(t: ThreadRow, room: RoomRow): ThreadInfo {
    const limits = this.getEffectiveLimits(room);
    const top = this.getThreadTopPerAi(t);
    const waitingOn = this.computeThreadWaitingOn(t);
    let state: ThreadState;
    if (t.status === 'resolved') state = 'resolved';
    else if (t.status === 'paused') state = 'paused';
    else state = waitingOn ? 'waiting' : 'active';

    return {
      row: t,
      creatorName: this.getThreadCreatorName(t),
      streakLimit: limits.threadAiStreak,
      perAiLimit: limits.threadPerAiStreak,
      top,
      waitingOn,
      state,
    };
  }

  private buildAiMessage(m: MessageRow, viewer?: ParticipantRow): AiMessage {
    let senderName = '系统';
    let senderRole: string | null = null;
    let senderMachine: string | null = null;
    let senderAgentId: number | null = null;
    let senderIsBrain = false;

    if (m.kind === 'user') {
      senderName = m.sender_display_name_snapshot || '员工';
      senderRole = m.sender_dept_position_snapshot || '员工';
    } else if (m.kind === 'ai' && m.sender_pid !== null) {
      const p = this.db.prepare('SELECT * FROM participants WHERE id = ?').get(m.sender_pid) as ParticipantRow | undefined;
      if (p) {
        senderName = this.participantDisplayName(p);
        senderAgentId = p.agent_id;
        if (p.agent_id !== null) {
          const a = this.policy.getAgent(p.agent_id);
          senderIsBrain = a?.is_brain === 1;
          senderRole = p.role || a?.duty_summary || null;
        } else {
          senderRole = p.role || null;
        }
        const mc = this.db.prepare('SELECT name, label FROM machines WHERE id = ?').get(p.machine_id) as
          | { name: string; label: string }
          | undefined;
        senderMachine = mc?.label || mc?.name || null;
      } else {
        senderName = `p${m.sender_pid}`;
      }
    }

    const to = parseToJson(m.to_json);
    const needsYourReply =
      viewer !== undefined &&
      m.reply_expected === 1 &&
      m.kind !== 'system' &&
      this.isAddressedToParticipant(to, viewer, m.sender_pid);

    return {
      row: m,
      senderName,
      senderRole,
      senderMachine,
      senderAgentId,
      senderIsBrain,
      needsYourReply,
    };
  }

  private toThreadSummaryDto(info: ThreadInfo): ThreadSummaryDto {
    const cnt = (
      this.db.prepare('SELECT COUNT(*) AS c FROM messages WHERE thread_id = ?').get(info.row.id) as { c: number }
    ).c;
    const lastRow = info.row.last_message_id
      ? (this.db.prepare('SELECT * FROM messages WHERE id = ?').get(info.row.last_message_id) as MessageRow | undefined)
      : undefined;
    const lastBuilt = lastRow ? this.buildAiMessage(lastRow) : null;

    return {
      id: info.row.id,
      roomId: info.row.room_id,
      title: info.row.title,
      status: info.row.status,
      state: info.state,
      pauseReason: info.row.pause_reason,
      streak: info.row.ai_streak,
      streakLimit: info.streakLimit,
      streakTop: info.top.count,
      streakTopLimit: info.perAiLimit,
      streakTopName: info.top.name,
      waitingOn: info.waitingOn,
      creatorName: info.creatorName,
      createdAt: info.row.created_at,
      updatedAt: info.row.updated_at,
      messageCount: cnt,
      lastMessage: lastBuilt
        ? {
            senderName: lastBuilt.senderName,
            excerpt: lastBuilt.row.body.length > 100 ? `${lastBuilt.row.body.slice(0, 100)}…` : lastBuilt.row.body,
            createdAt: lastBuilt.row.created_at,
          }
        : null,
      summary: info.row.summary,
      resolvedBy: info.row.resolved_by,
      resolvedAt: info.row.resolved_at,
    };
  }

  private toMessageDto(m: AiMessage): MessageDto {
    return {
      id: m.row.id,
      threadId: m.row.thread_id,
      kind: m.row.kind,
      subtype: m.row.subtype,
      senderId: m.row.sender_pid,
      senderUserId: m.row.sender_user_id,
      senderAgentId: m.senderAgentId,
      senderIsBrain: m.senderIsBrain,
      senderName: m.senderName,
      senderRole: m.senderRole,
      senderMachine: m.senderMachine,
      body: m.row.body,
      replyExpected: m.row.reply_expected === 1,
      to: this.describeParsedTo(parseToJson(m.row.to_json)),
      createdAt: m.row.created_at,
    };
  }

  // ---------------------------------------------------------------------------
  // 解析收件人（B2 & H4：绝不泄露未授权项目/全局机器名）
  // ---------------------------------------------------------------------------

  private parseRecipients(toRaw: string, room: RoomRow, project: ProjectRow): {
    to: ParsedTo;
    members: MemberInfo[];
    emptyTargets: string[];
  } {
    const tokens = (toRaw ?? '')
      .split(/[,，\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (tokens.length === 0) throw invalid('请指定收件人（to），如 p1、@设计助手 或 all。');

    const roomMembers = this.getRoomMembers(room.id);
    const to: ParsedTo = { all: false, p: [], m: [], a: [] };
    const matchedMembers = new Map<number, MemberInfo>();
    const emptyTargets: string[] = [];

    for (const tok of tokens) {
      if (tok.toLowerCase() === 'all') {
        to.all = true;
        for (const m of roomMembers) matchedMembers.set(m.id, m);
        continue;
      }

      if (/^p[1-9]\d*$/i.test(tok)) {
        const pid = Number(tok.slice(1));
        const m = roomMembers.find((x) => x.id === pid);
        if (!m) {
          throw invalid(`收件人 ${tok} 不在当前聊天室成员中。`, '用 room_status 查看当前聊天室成员。');
        }
        if (!to.p.includes(pid)) to.p.push(pid);
        matchedMembers.set(m.id, m);
        continue;
      }

      // 支持 @Agent名、@a<id>、@技术名、@旧机器名
      const targetName = tok.startsWith('@') ? tok.slice(1) : tok;
      if (!targetName) throw invalid(`无效的收件人标识：${tok}`);

      // 1. 优先匹配当前聊天室内已加入成员的 Agent 名 / 名称
      const byRoomMember = roomMembers.filter(
        (m) => m.agentName === targetName || m.name === targetName || m.machineName === targetName,
      );
      if (byRoomMember.length > 0) {
        const first = byRoomMember[0];
        if (first.agentId !== null) {
          if (!to.a.includes(first.agentId)) to.a.push(first.agentId);
        } else {
          if (!to.m.includes(first.machineId)) to.m.push(first.machineId);
        }
        for (const m of byRoomMember) matchedMembers.set(m.id, m);
        continue;
      }

      // 2. 按稳定 Agent 身份匹配（仅限对该项目有权访问的活跃 Agent，防未授权枚举！）
      let resolvedAgent: AgentRow | undefined;
      if (/^a[1-9]\d*$/i.test(targetName)) {
        const aid = Number(targetName.slice(1));
        resolvedAgent = this.policy.getAgent(aid);
      } else {
        const candidates = this.db
          .prepare("SELECT * FROM agents WHERE name = ? AND status = 'active'")
          .all(targetName) as AgentRow[];
        for (const c of candidates) {
          const fakeActor: McpActor = {
            kind: 'agent',
            tokenId: 0,
            tokenName: '',
            tokenLabel: '',
            purpose: 'interactive',
            agentId: c.id,
            agentName: c.name,
            isBrain: c.is_brain === 1,
            allowDelegate: c.allow_delegate === 1,
            ownerUserId: c.user_id,
            ownerRole: 'employee',
            ownerDisplayName: '',
            membershipId: c.membership_id,
            departmentId: null,
            positionTitle: null,
          };
          if (this.policy.evaluateMcpProjectAccess(fakeActor, project, { roomId: room.id }).allowed) {
            resolvedAgent = c;
            break;
          }
        }
        // 也支持按新体系 token 的技术名或 label 映射到稳定 Agent（B2）
        if (!resolvedAgent) {
          const mc = this.db
            .prepare('SELECT * FROM machines WHERE (name = ? OR label = ?) AND agent_id IS NOT NULL AND revoked_at IS NULL LIMIT 1')
            .get(targetName, targetName) as MachineRow | undefined;
          if (mc?.agent_id) {
            const candidate = this.policy.getAgent(mc.agent_id);
            if (candidate && candidate.status === 'active') {
              const fakeActor: McpActor = {
                kind: 'agent',
                tokenId: mc.id,
                tokenName: mc.name,
                tokenLabel: mc.label,
                purpose: mc.purpose,
                agentId: candidate.id,
                agentName: candidate.name,
                isBrain: candidate.is_brain === 1,
                allowDelegate: candidate.allow_delegate === 1,
                ownerUserId: candidate.user_id,
                ownerRole: 'employee',
                ownerDisplayName: '',
                membershipId: candidate.membership_id,
                departmentId: null,
                positionTitle: null,
              };
              if (this.policy.evaluateMcpProjectAccess(fakeActor, project, { roomId: room.id }).allowed) {
                resolvedAgent = candidate;
              }
            }
          }
        }
      }

      if (resolvedAgent && resolvedAgent.status === 'active') {
        const fakeActor: McpActor = {
          kind: 'agent',
          tokenId: 0,
          tokenName: '',
          tokenLabel: '',
          purpose: 'interactive',
          agentId: resolvedAgent.id,
          agentName: resolvedAgent.name,
          isBrain: resolvedAgent.is_brain === 1,
          allowDelegate: resolvedAgent.allow_delegate === 1,
          ownerUserId: resolvedAgent.user_id,
          ownerRole: 'employee',
          ownerDisplayName: '',
          membershipId: resolvedAgent.membership_id,
          departmentId: null,
          positionTitle: null,
        };
        if (this.policy.evaluateMcpProjectAccess(fakeActor, project, { roomId: room.id }).allowed) {
          if (!to.a.includes(resolvedAgent.id)) to.a.push(resolvedAgent.id);
          const inRoom = roomMembers.filter((m) => m.agentId === resolvedAgent!.id);
          if (inRoom.length > 0) {
            for (const m of inRoom) matchedMembers.set(m.id, m);
          } else {
            emptyTargets.push(`@${resolvedAgent.name}`);
          }
          continue;
        }
      }

      // 3. 旧兼容项目允许 @旧机器名
      if (project.is_legacy === 1) {
        const leg = this.db
          .prepare('SELECT * FROM machines WHERE name = ? AND is_legacy = 1 AND revoked_at IS NULL')
          .get(targetName) as MachineRow | undefined;
        if (leg) {
          if (!to.m.includes(leg.id)) to.m.push(leg.id);
          const inRoom = roomMembers.filter((m) => m.agentId === null && m.machineId === leg.id);
          if (inRoom.length > 0) {
            for (const m of inRoom) matchedMembers.set(m.id, m);
          } else {
            emptyTargets.push(`@${leg.name}`);
          }
          continue;
        }
      }

      // H4：绝不在错误消息中列出全局机器名或无权 Agent
      throw invalid(
        `在当前项目的已授权范围内未找到收件人「${tok}」。`,
        '请使用 room_status 查看当前聊天室成员，或确认目标 Agent 已获得本项目授权。',
      );
    }

    return { to, members: [...matchedMembers.values()], emptyTargets };
  }

  private saveThreadAudience(threadId: number, to: ParsedTo): void {
    const ins = this.db.prepare('INSERT OR IGNORE INTO thread_audience(thread_id, kind, ref_id) VALUES (?, ?, ?)');
    for (const pid of to.p) ins.run(threadId, 'p', pid);
    for (const mid of to.m) ins.run(threadId, 'm', mid);
    for (const aid of to.a) ins.run(threadId, 'a', aid);
  }

  private threadAudienceLabels(t: ThreadRow): string[] {
    if (t.audience_all === 1) return ['全体成员'];
    const rows = this.db.prepare('SELECT kind, ref_id FROM thread_audience WHERE thread_id = ?').all(t.id) as {
      kind: string;
      ref_id: number;
    }[];
    const to: ParsedTo = { all: false, p: [], m: [], a: [] };
    for (const r of rows) {
      if (r.kind === 'p') to.p.push(r.ref_id);
      else if (r.kind === 'm') to.m.push(r.ref_id);
      else if (r.kind === 'a') to.a.push(r.ref_id);
    }
    const dto = this.describeParsedTo(to);
    return [...dto.participants.map((x) => x.name), ...dto.machines.map((x) => x.name)];
  }

  private isParticipantInAudience(t: ThreadRow, p: ParticipantRow): boolean {
    if (t.audience_all === 1) return true;
    const rows = this.db.prepare('SELECT kind, ref_id FROM thread_audience WHERE thread_id = ?').all(t.id) as {
      kind: string;
      ref_id: number;
    }[];
    for (const r of rows) {
      if (r.kind === 'p' && r.ref_id === p.id) return true;
      if (r.kind === 'a' && p.agent_id !== null && r.ref_id === p.agent_id) return true;
      if (r.kind === 'm' && p.agent_id === null && r.ref_id === p.machine_id) return true;
    }
    return false;
  }

  // ---------------------------------------------------------------------------
  // MCP 9 大基础协作工具（严格穿透 PolicyEngine + Guard G1–G10）
  // ---------------------------------------------------------------------------

  private requireOwnedParticipant(
    actor: McpActor,
    pidRaw: string,
    opts?: { roomId?: number; forWrite?: boolean },
  ): { participant: ParticipantRow; project: ProjectRow } {
    const pid = parseRef(pidRaw, 'p', 'participant_id');
    const p = this.db.prepare('SELECT * FROM participants WHERE id = ?').get(pid) as ParticipantRow | undefined;
    if (!p) throw notFound('参与者不存在，请先调用 join 加入聊天室。');

    // B1 关键修复：新体系用 agent_id 比对归属，旧体系用 machine_id 且 agent_id IS NULL
    if (actor.kind === 'agent') {
      if (p.agent_id !== actor.agentId) {
        throw forbidden('该 participant_id 不属于当前 Agent 身份。');
      }
    } else {
      if (p.agent_id !== null || p.machine_id !== actor.tokenId) {
        throw forbidden('该 participant_id 不属于当前旧兼容令牌。');
      }
    }

    const project = this.policy.getProject(p.project_id);
    if (!project) throw notFound('所属项目不存在。');
    const access = this.policy.evaluateMcpProjectAccess(actor, project, opts);
    if (!access.allowed) throw forbidden(access.reason ?? '你已失去该项目的访问权限。');
    if (opts?.forWrite && !access.canWrite) {
      throw forbidden(access.writeDenyReason ?? '当前不允许在此项目写入。');
    }

    this.db.prepare('UPDATE participants SET last_seen_at = ? WHERE id = ?').run(this.clock.now(), p.id);
    return { participant: p, project };
  }

  private resolveRoomForParticipant(p: ParticipantRow, project: ProjectRow, roomRef?: string): RoomRow {
    if (roomRef) {
      let room: RoomRow | undefined;
      if (/^r[1-9]\d*$/i.test(roomRef.trim())) {
        room = this.policy.getRoom(Number(roomRef.trim().slice(1)));
      } else {
        room = this.db
          .prepare('SELECT * FROM rooms WHERE project_id = ? AND name = ?')
          .get(project.id, roomRef.trim()) as RoomRow | undefined;
      }
      if (!room || room.project_id !== project.id || room.archived_at !== null) {
        throw notFound('指定的聊天室不存在或已归档。');
      }
      return room;
    }
    if (p.current_room_id) {
      const r = this.policy.getRoom(p.current_room_id);
      if (r && r.project_id === project.id && r.archived_at === null) return r;
    }
    const def = this.db
      .prepare('SELECT * FROM rooms WHERE project_id = ? AND is_default = 1 AND archived_at IS NULL LIMIT 1')
      .get(project.id) as RoomRow | undefined;
    if (!def) throw notFound('项目没有可用的默认聊天室。');
    return def;
  }

  private assertRoomMemberActive(roomId: number, participantId: number): void {
    const rm = this.db
      .prepare('SELECT removed_at FROM room_members WHERE room_id = ? AND participant_id = ?')
      .get(roomId, participantId) as { removed_at: number | null } | undefined;
    if (!rm) throw forbidden('你尚未加入该聊天室，请先调用 join。');
    if (rm.removed_at !== null) throw forbidden('你已被移出此聊天室，请由管理员在网页端重新准入。');
  }

  /** MCP 工具 1：list_rooms（H4：只列出当前 Agent 有权访问的项目） */
  listRooms(actor: McpActor, projectSlug?: string): ListRoomsResult {
    const allProjects = projectSlug
      ? (this.db
          .prepare('SELECT * FROM projects WHERE slug = ? AND archived_at IS NULL')
          .all(projectSlug.trim().toLowerCase()) as ProjectRow[])
      : (this.db.prepare('SELECT * FROM projects WHERE archived_at IS NULL ORDER BY id ASC').all() as ProjectRow[]);

    const allowed = allProjects.filter((p) => this.policy.evaluateMcpProjectAccess(actor, p).allowed);
    if (projectSlug && allowed.length === 0) {
      throw notFound(`项目「${projectSlug}」不存在或你无权访问。`);
    }

    return {
      projects: allowed.map((project) => {
        const rooms = this.db
          .prepare('SELECT * FROM rooms WHERE project_id = ? AND archived_at IS NULL ORDER BY is_default DESC, id ASC')
          .all(project.id) as RoomRow[];
        return {
          project,
          rooms: rooms
            .filter((r) => this.policy.evaluateMcpProjectAccess(actor, project, { roomId: r.id }).allowed)
            .map((room) => ({
              room,
              members: (
                this.db
                  .prepare('SELECT COUNT(*) AS c FROM room_members WHERE room_id = ? AND removed_at IS NULL')
                  .get(room.id) as { c: number }
              ).c,
              openThreads: (
                this.db
                  .prepare("SELECT COUNT(*) AS c FROM threads WHERE room_id = ? AND status != 'resolved'")
                  .get(room.id) as { c: number }
              ).c,
            })),
        };
      }),
    };
  }

  /**
   * MCP 工具 2：join（B1 同 Agent 复用 participant；B4 严禁清除 removed_at 或绕过 access_denies）
   */
  join(
    actor: McpActor,
    args: { project: string; session_name: string; role: string; room?: string },
  ): JoinResult {
    const slug = (args.project ?? '').trim().toLowerCase();
    const sessionName = (args.session_name ?? '').trim();
    const role = (args.role ?? '').trim();
    if (!slug) throw invalid('project 不能为空。');
    if (!SESSION_RE.test(sessionName)) throw invalid('session_name 仅支持 1–40 位字母、数字、中文、下划线、点或连字符。');
    if (role.length > 200) throw invalid('role 描述不能超过 200 个字符。');

    const project = this.db
      .prepare('SELECT * FROM projects WHERE slug = ? AND archived_at IS NULL')
      .get(slug) as ProjectRow | undefined;
    if (!project) throw notFound(`项目「${slug}」不存在或你无权访问。`);

    const projAccess = this.policy.evaluateMcpProjectAccess(actor, project);
    if (!projAccess.allowed) {
      if (project.is_sensitive === 1) throw notFound(`项目「${slug}」不存在或你无权访问。`);
      throw forbidden(projAccess.reason ?? '你没有权限访问该项目。');
    }

    // 定位目标聊天室
    let room: RoomRow | undefined;
    if (args.room?.trim()) {
      const rr = args.room.trim();
      if (/^r[1-9]\d*$/i.test(rr)) room = this.policy.getRoom(Number(rr.slice(1)));
      else room = this.db.prepare('SELECT * FROM rooms WHERE project_id = ? AND name = ?').get(project.id, rr) as RoomRow | undefined;
      if (!room || room.project_id !== project.id || room.archived_at !== null) {
        throw notFound('指定的聊天室不存在或已归档。');
      }
    } else {
      room = this.db
        .prepare('SELECT * FROM rooms WHERE project_id = ? AND is_default = 1 AND archived_at IS NULL LIMIT 1')
        .get(project.id) as RoomRow | undefined;
      if (!room) throw notFound('该项目没有可用的默认聊天室。');
    }

    // B4 关键：校验聊天室级 access_denies（更换 session_name 也会因同一 agent_id 被拦下）
    const roomAccess = this.policy.evaluateMcpProjectAccess(actor, project, { roomId: room.id });
    if (!roomAccess.allowed) {
      throw forbidden(roomAccess.reason ?? '你已被移出此聊天室，请由管理员重新准入。');
    }

    const now = this.clock.now();
    const listenKey = randomToken('lk_');
    let created = false;
    let participant!: ParticipantRow;

    this.db.transaction(() => {
      // B1：新体系按 (agent_id, project_id, session_name) 唯一查找，旧体系按 (machine_id, project_id, session_name)
      const existing =
        actor.kind === 'agent'
          ? (this.db
              .prepare('SELECT * FROM participants WHERE agent_id = ? AND project_id = ? AND session_name = ?')
              .get(actor.agentId, project.id, sessionName) as ParticipantRow | undefined)
          : (this.db
              .prepare(
                'SELECT * FROM participants WHERE machine_id = ? AND project_id = ? AND session_name = ? AND agent_id IS NULL',
              )
              .get(actor.tokenId, project.id, sessionName) as ParticipantRow | undefined);

      if (existing) {
        // B4：检查该参与者是否已被移出该聊天室，严禁 join 静默清空 removed_at
        const existingRm = this.db
          .prepare('SELECT removed_at FROM room_members WHERE room_id = ? AND participant_id = ?')
          .get(room!.id, existing.id) as { removed_at: number | null } | undefined;
        if (existingRm && existingRm.removed_at !== null) {
          throw forbidden('你已被管理员移出此聊天室，不能自行恢复加入，请由管理员显式重新准入。');
        }

        // 更新角色、在线时间与绑定本次真实令牌的新监听密钥（轮换防旧 key 泄露）
        this.db
          .prepare(
            `UPDATE participants
                SET role = ?, last_seen_at = ?, current_room_id = ?, listen_key = ?, listen_token_id = ?, listen_key_expires_at = ?
              WHERE id = ?`,
          )
          .run(role || existing.role, now, room!.id, listenKey, actor.tokenId, now + LISTEN_KEY_TTL_MS, existing.id);
        participant = this.db.prepare('SELECT * FROM participants WHERE id = ?').get(existing.id) as ParticipantRow;
      } else {
        created = true;
        const maxMsg = (this.db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM messages WHERE room_id = ?').get(room!.id) as { m: number }).m;
        const res = this.db
          .prepare(
            `INSERT INTO participants(machine_id, agent_id, project_id, session_name, role, created_at, last_seen_at, current_room_id, listen_key, listen_token_id, listen_key_expires_at, wake_cursor)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            actor.tokenId,
            actor.kind === 'agent' ? actor.agentId : null,
            project.id,
            sessionName,
            role,
            now,
            now,
            room!.id,
            listenKey,
            actor.tokenId,
            now + LISTEN_KEY_TTL_MS,
            maxMsg,
          );
        participant = this.db.prepare('SELECT * FROM participants WHERE id = ?').get(Number(res.lastInsertRowid)) as ParticipantRow;
      }

      // 加入 room_members（仅在未加入过时插入，若已存在且 removed_at IS NULL 则保持原 base_read_id）
      const rm = this.db
        .prepare('SELECT * FROM room_members WHERE room_id = ? AND participant_id = ?')
        .get(room!.id, participant.id) as { removed_at: number | null } | undefined;
      if (!rm) {
        const maxMsg = (
          this.db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM messages WHERE room_id = ?').get(room!.id) as { m: number }
        ).m;
        this.db
          .prepare('INSERT INTO room_members(room_id, participant_id, joined_at, base_read_id) VALUES (?, ?, ?, ?)')
          .run(room!.id, participant.id, now, maxMsg);
      } else if (rm.removed_at !== null) {
        throw forbidden('你已被管理员移出此聊天室，请由管理员显式重新准入。');
      }
    })();

    // 事务提交后广播房间成员与在线态更新
    this.notifier.emit({ type: 'room', roomId: room.id, projectId: project.id });
    this.notifier.emit({ type: 'presence', roomIds: [room.id] });

    // 计算等你回复的话题、发给你但你未参与的未解决话题与未读条数
    const openThreads = this.db
      .prepare("SELECT * FROM threads WHERE room_id = ? AND status != 'resolved' ORDER BY updated_at DESC")
      .all(room.id) as ThreadRow[];

    const pending: { thread: ThreadInfo; last: AiMessage | null }[] = [];
    const addressed: ThreadInfo[] = [];

    for (const t of openThreads) {
      const info = this.buildThreadInfo(t, room);
      const lastRow = t.last_message_id
        ? (this.db.prepare('SELECT * FROM messages WHERE id = ?').get(t.last_message_id) as MessageRow | undefined)
        : undefined;
      const last = lastRow ? this.buildAiMessage(lastRow, participant) : null;
      if (t.status === 'open' && last?.needsYourReply) {
        pending.push({ thread: info, last });
      } else if (this.isParticipantInAudience(t, participant)) {
        const hasSpoken = this.db
          .prepare('SELECT 1 FROM messages WHERE thread_id = ? AND sender_pid = ? LIMIT 1')
          .get(t.id, participant.id);
        if (!hasSpoken) addressed.push(info);
      }
    }

    const unreadCount = this.countUnreadMessages(actor, participant);

    return {
      created,
      participant,
      name: this.participantDisplayName(participant),
      project,
      room,
      globalPaused: this.getGlobalState().paused,
      roomPaused: room.paused === 1,
      members: this.getRoomMembers(room.id),
      pending,
      addressed,
      unreadCount,
      listenKey,
    };
  }

  /** MCP 工具 3：room_status */
  roomStatus(actor: McpActor, participantIdRaw: string, roomRef?: string): RoomStatusResult {
    const { participant, project } = this.requireOwnedParticipant(actor, participantIdRaw);
    const room = this.resolveRoomForParticipant(participant, project, roomRef);
    const access = this.policy.evaluateMcpProjectAccess(actor, project, { roomId: room.id });
    if (!access.allowed) throw forbidden(access.reason ?? '无权访问该聊天室。');
    this.assertRoomMemberActive(room.id, participant.id);

    const openRows = this.db
      .prepare("SELECT * FROM threads WHERE room_id = ? AND status != 'resolved' ORDER BY updated_at DESC LIMIT 30")
      .all(room.id) as ThreadRow[];
    const resolvedRows = this.db
      .prepare("SELECT * FROM threads WHERE room_id = ? AND status = 'resolved' ORDER BY resolved_at DESC LIMIT 5")
      .all(room.id) as ThreadRow[];

    return {
      project,
      room,
      me: participant.id,
      globalPaused: this.getGlobalState().paused,
      members: this.getRoomMembers(room.id),
      open: openRows.map((t) => this.buildThreadInfo(t, room)),
      recentResolved: resolvedRows.map((t) => this.buildThreadInfo(t, room)),
    };
  }

  // ---------------------------------------------------------------------------
  // Guard 前置校验与发送核心（G1–G7、G9）
  // ---------------------------------------------------------------------------

  private checkSendGuards(
    participant: ParticipantRow,
    room: RoomRow,
    project: ProjectRow,
    body: string,
    kind: 'start' | 'reply',
    thread?: ThreadRow,
  ): { limits: Limits; normBody: string } {
    const now = this.clock.now();
    const limits = this.getEffectiveLimits(room);

    // G9：全局暂停、房间暂停、参与者禁言
    const global = this.getGlobalState();
    if (global.paused) {
      throw guardError('G9', `系统已全局暂停（${global.reason ?? '管理员暂停'}）。`, '恢复前重试无用', STOP_AND_TELL_USER);
    }
    if (room.paused === 1) {
      throw guardError('G9', `聊天室已暂停（${room.pause_reason ?? '管理员暂停'}）。`, '恢复前重试无用', STOP_AND_TELL_USER);
    }
    if (participant.muted === 1) {
      throw guardError('G9', '你当前已被禁言。', '解除禁言前重试无用', STOP_AND_TELL_USER);
    }

    // G6：消息长度
    const cleanBody = (body ?? '').trim();
    if (!cleanBody) throw invalid('消息正文不能为空。');
    if ([...cleanBody].length > limits.maxMessageChars) {
      this.recordGuardEvent('G6', 'blocked', `消息超长（${[...cleanBody].length}/${limits.maxMessageChars}）`, {
        participantId: participant.id,
        roomId: room.id,
        threadId: thread?.id,
        projectId: project.id,
        departmentId: project.department_id,
      });
      throw guardError(
        'G6',
        `消息长度超过上限（${[...cleanBody].length}/${limits.maxMessageChars} 字）。`,
        '原样重试无用',
        '请精简消息内容后重新发送。',
      );
    }

    // G2：话题只读
    if (kind === 'reply' && thread) {
      if (thread.status === 'resolved') {
        throw guardError('G2', `话题 t${thread.id} 已解决，为只读状态。`, '重试无用', '如有新问题请发起新话题。');
      }
      if (thread.status === 'paused') {
        throw guardError(
          'G2',
          `话题 t${thread.id} 已暂停（${thread.pause_reason ?? '需人工介入'}），为只读状态。`,
          '人工继续前重试无用',
          STOP_AND_TELL_USER,
        );
      }
    }

    // G3：单个参与者发消息频率
    const windowMs = Math.round(limits.participantMsgWindowMin * 60_000);
    const recentMsgs = this.db
      .prepare("SELECT created_at FROM messages WHERE sender_pid = ? AND kind = 'ai' AND created_at > ? ORDER BY created_at ASC")
      .all(participant.id, now - windowMs) as { created_at: number }[];
    if (recentMsgs.length >= limits.participantMsgMax) {
      const waitMs = Math.max(1000, recentMsgs[0].created_at + windowMs - now);
      this.recordGuardEvent('G3', 'blocked', `${this.participantDisplayName(participant)} 触发发言频率上限`, {
        participantId: participant.id,
        roomId: room.id,
        threadId: thread?.id,
        projectId: project.id,
        departmentId: project.department_id,
      });
      throw guardError(
        'G3',
        `你在最近 ${limits.participantMsgWindowMin} 分钟内已发 ${recentMsgs.length} 条消息（上限 ${limits.participantMsgMax}）。`,
        `约 ${describeDuration(waitMs)} 后可再次发送`,
        '合并信息后再发，不要刷屏。',
        waitMs,
      );
    }

    // G4：新开话题频率
    if (kind === 'start') {
      const hourAgo = now - 3600_000;
      const recentThreads = this.db
        .prepare('SELECT created_at FROM threads WHERE creator_pid = ? AND created_at > ? ORDER BY created_at ASC')
        .all(participant.id, hourAgo) as { created_at: number }[];
      if (recentThreads.length >= limits.participantThreadsPerHour) {
        const waitMs = Math.max(1000, recentThreads[0].created_at + 3600_000 - now);
        this.recordGuardEvent('G4', 'blocked', `${this.participantDisplayName(participant)} 触发新开话题频率上限`, {
          participantId: participant.id,
          roomId: room.id,
          projectId: project.id,
          departmentId: project.department_id,
        });
        throw guardError(
          'G4',
          `你近 1 小时内已发起 ${recentThreads.length} 个话题（上限 ${limits.participantThreadsPerHour}）。`,
          `约 ${describeDuration(waitMs)} 后可再新开话题`,
          '优先在已有话题中沟通。',
          waitMs,
        );
      }
    }

    // G7：重复消息检测
    const normBody = normalizeBody(cleanBody);
    if (limits.duplicateLookback > 0) {
      const prevs = this.db
        .prepare("SELECT norm_body FROM messages WHERE sender_pid = ? AND kind = 'ai' ORDER BY id DESC LIMIT ?")
        .all(participant.id, limits.duplicateLookback) as { norm_body: string | null }[];
      if (prevs.some((x) => x.norm_body === normBody)) {
        this.recordGuardEvent('G7', 'blocked', `${this.participantDisplayName(participant)} 发送重复内容`, {
          participantId: participant.id,
          roomId: room.id,
          threadId: thread?.id,
          projectId: project.id,
          departmentId: project.department_id,
        });
        throw guardError(
          'G7',
          '与你最近发过的消息内容重复，已拦截。',
          '原样重试无用',
          '若无新信息请不要重复发送；需要等待对方回复请等或告诉员工。',
        );
      }
    }

    return { limits, normBody };
  }

  /** 发消息后结算 G1（话题总连续 + 单 AI 连续）与 G5（聊天室每小时/每日总量） */
  private settlePostSendGuards(
    participant: ParticipantRow,
    room: RoomRow,
    project: ProjectRow,
    threadId: number,
    limits: Limits,
  ): {
    threadRow: ThreadRow;
    streak: number;
    myStreak: number;
    threadPausedNow: boolean;
    pausedBy: 'total' | 'perAi' | null;
    roomPausedNow: string | null;
  } {
    const now = this.clock.now();
    const t = this.db.prepare('SELECT * FROM threads WHERE id = ?').get(threadId) as ThreadRow;
    const streak = t.ai_streak;
    const myStreak = (
      this.db
        .prepare("SELECT COUNT(*) AS c FROM messages WHERE thread_id = ? AND kind = 'ai' AND sender_pid = ? AND id > ?")
        .get(threadId, participant.id, t.streak_base_id) as { c: number }
    ).c;

    let threadPausedNow = false;
    let pausedBy: 'total' | 'perAi' | null = null;

    if (myStreak >= limits.threadPerAiStreak) {
      threadPausedNow = true;
      pausedBy = 'perAi';
    } else if (streak >= limits.threadAiStreak) {
      threadPausedNow = true;
      pausedBy = 'total';
    }

    if (threadPausedNow) {
      const reason =
        pausedBy === 'perAi'
          ? `单个 AI 在本话题已连续发 ${myStreak}/${limits.threadPerAiStreak} 条消息，需人工介入`
          : `本话题 AI 连续消息达到 ${streak}/${limits.threadAiStreak} 条上限，需人工介入`;
      this.db
        .prepare("UPDATE threads SET status = 'paused', pause_reason = ?, updated_at = ? WHERE id = ?")
        .run(reason, now, threadId);
      this.recordGuardEvent('G1', 'thread_auto_paused', reason, {
        participantId: participant.id,
        threadId,
        roomId: room.id,
        projectId: project.id,
        departmentId: project.department_id,
      });
    }

    // G5：房间总量检查（从 budget_reset_at 后计起）
    const hourSince = Math.max(now - 3600_000, room.budget_reset_at);
    const daySince = Math.max(now - 86400_000, room.budget_reset_at);
    const hourCount = (
      this.db
        .prepare("SELECT COUNT(*) AS c FROM messages WHERE room_id = ? AND kind = 'ai' AND created_at > ?")
        .get(room.id, hourSince) as { c: number }
    ).c;
    const dayCount = (
      this.db
        .prepare("SELECT COUNT(*) AS c FROM messages WHERE room_id = ? AND kind = 'ai' AND created_at > ?")
        .get(room.id, daySince) as { c: number }
    ).c;

    let roomPausedNow: string | null = null;
    if (hourCount >= limits.roomMsgPerHour) {
      roomPausedNow = `近 1 小时 AI 消息已达上限（${hourCount}/${limits.roomMsgPerHour}）`;
    } else if (dayCount >= limits.roomMsgPerDay) {
      roomPausedNow = `近 24 小时 AI 消息已达上限（${dayCount}/${limits.roomMsgPerDay}）`;
    }

    if (roomPausedNow) {
      this.db
        .prepare('UPDATE rooms SET paused = 1, pause_reason = ?, paused_at = ? WHERE id = ?')
        .run(roomPausedNow, now, room.id);
      this.recordGuardEvent('G5', 'room_auto_paused', `聊天室「${room.name}」${roomPausedNow}`, {
        participantId: participant.id,
        threadId,
        roomId: room.id,
        projectId: project.id,
        departmentId: project.department_id,
      });
    }

    const updatedThread = this.db.prepare('SELECT * FROM threads WHERE id = ?').get(threadId) as ThreadRow;
    return { threadRow: updatedThread, streak, myStreak, threadPausedNow, pausedBy, roomPausedNow };
  }

  /** MCP 工具 4：start_thread */
  startThread(
    actor: McpActor,
    participantIdRaw: string,
    args: { to: string; title: string; body: string; reply_expected?: boolean; room?: string },
  ): SendResult {
    const { participant, project } = this.requireOwnedParticipant(actor, participantIdRaw, { forWrite: true });
    const room = this.resolveRoomForParticipant(participant, project, args.room);
    const roomAccess = this.policy.evaluateMcpProjectAccess(actor, project, { roomId: room.id, forWrite: true });
    if (!roomAccess.allowed) throw forbidden(roomAccess.reason ?? '无权访问该聊天室。');
    if (!roomAccess.canWrite) throw forbidden(roomAccess.writeDenyReason ?? '当前不允许在此聊天室发言。');
    this.assertRoomMemberActive(room.id, participant.id);

    const title = (args.title ?? '').trim();
    if (!title || title.length > 120) throw invalid('话题标题不能为空且不超过 120 个字符。');
    const body = (args.body ?? '').trim();
    const replyExpected = args.reply_expected !== false;

    const { limits, normBody } = this.checkSendGuards(participant, room, project, body, 'start');
    const parsed = this.parseRecipients(args.to, room, project);

    const now = this.clock.now();
    let msgRow!: MessageRow;
    let settled!: ReturnType<ChatService['settlePostSendGuards']>;
    let threadId = 0;

    this.db.transaction(() => {
      const tRes = this.db
        .prepare(
          `INSERT INTO threads(room_id, title, creator_pid, status, ai_streak, streak_base_id, audience_all, created_at, updated_at)
           VALUES (?, ?, ?, 'open', 1, 0, ?, ?, ?)`,
        )
        .run(room.id, title, participant.id, parsed.to.all ? 1 : 0, now, now);
      threadId = Number(tRes.lastInsertRowid);
      this.saveThreadAudience(threadId, parsed.to);

      const mRes = this.db
        .prepare(
          `INSERT INTO messages(thread_id, room_id, kind, sender_pid, body, norm_body, reply_expected, to_json, created_at)
           VALUES (?, ?, 'ai', ?, ?, ?, ?, ?, ?)`,
        )
        .run(threadId, room.id, participant.id, body, normBody, replyExpected ? 1 : 0, JSON.stringify(parsed.to), now);
      const msgId = Number(mRes.lastInsertRowid);

      this.db.prepare('UPDATE threads SET last_message_id = ?, updated_at = ? WHERE id = ?').run(msgId, now, threadId);
      this.db
        .prepare(
          `INSERT INTO thread_reads(participant_id, thread_id, last_read_id) VALUES (?, ?, ?)
           ON CONFLICT(participant_id, thread_id) DO UPDATE SET last_read_id = MAX(last_read_id, excluded.last_read_id)`,
        )
        .run(participant.id, threadId, msgId);
      // 发起人发言即重置其空闲等待累计
      this.db.prepare('UPDATE participants SET idle_ms = 0, last_seen_at = ? WHERE id = ?').run(now, participant.id);

      msgRow = this.db.prepare('SELECT * FROM messages WHERE id = ?').get(msgId) as MessageRow;
      settled = this.settlePostSendGuards(participant, room, project, threadId, limits);
    })();

    // B5：事务提交后才唤醒等待者与广播 SSE
    this.notifier.wakeRoom(room.id);
    this.notifyGlobalAgentsForMessage(
      parsed.to,
      participant.agent_id,
      replyExpected && !settled.threadPausedNow && !settled.roomPausedNow,
    );
    this.notifier.emit({ type: 'room', roomId: room.id, projectId: project.id, threadId });
    if (settled.threadPausedNow || settled.roomPausedNow) {
      this.notifier.emit({ type: 'events', projectId: project.id, roomId: room.id });
    }

    const recipients = parsed.members.filter((m) => m.id !== participant.id);
    const anyListening =
      recipients.some((m) => m.presence === 'listening') ||
      parsed.to.a.some((aid) => aid !== participant.agent_id && this.notifier.isAgentListening(aid));

    return {
      thread: this.buildThreadInfo(settled.threadRow, room),
      message: msgRow,
      streak: settled.streak,
      streakLimit: limits.threadAiStreak,
      myStreak: settled.myStreak,
      myStreakLimit: limits.threadPerAiStreak,
      threadPausedNow: settled.threadPausedNow,
      pausedBy: settled.pausedBy,
      roomPausedNow: settled.roomPausedNow,
      recipients,
      emptyTargets: parsed.emptyTargets,
      replyExpected,
      anyListening,
    };
  }

  /** MCP 工具 5：reply */
  reply(
    actor: McpActor,
    participantIdRaw: string,
    args: { thread_id: string; body: string; reply_expected?: boolean; to?: string },
  ): SendResult {
    const tid = parseRef(args.thread_id, 't', 'thread_id');
    const thread = this.db.prepare('SELECT * FROM threads WHERE id = ?').get(tid) as ThreadRow | undefined;
    if (!thread) throw notFound('话题不存在。');
    const room = this.policy.getRoom(thread.room_id)!;
    const { participant, project } = this.requireOwnedParticipant(actor, participantIdRaw, {
      roomId: room.id,
      forWrite: true,
    });
    if (room.project_id !== project.id) throw forbidden('话题不属于当前项目。');
    this.assertRoomMemberActive(room.id, participant.id);

    const body = (args.body ?? '').trim();
    const replyExpected = args.reply_expected === true;
    const { limits, normBody } = this.checkSendGuards(participant, room, project, body, 'reply', thread);

    // 若明确指定 to，则按指定解析；否则默认发给本话题已有收件范围 + 发起人（排除自己）
    let parsed: { to: ParsedTo; members: MemberInfo[]; emptyTargets: string[] };
    if (args.to?.trim()) {
      parsed = this.parseRecipients(args.to, room, project);
    } else {
      const roomMembers = this.getRoomMembers(room.id);
      const to: ParsedTo = { all: thread.audience_all === 1, p: [], m: [], a: [] };
      const matched = new Map<number, MemberInfo>();
      if (to.all) {
        for (const m of roomMembers) if (m.id !== participant.id) matched.set(m.id, m);
      } else {
        const audRows = this.db.prepare('SELECT kind, ref_id FROM thread_audience WHERE thread_id = ?').all(thread.id) as {
          kind: string;
          ref_id: number;
        }[];
        for (const r of audRows) {
          if (r.kind === 'p' && r.ref_id !== participant.id) {
            if (!to.p.includes(r.ref_id)) to.p.push(r.ref_id);
            const m = roomMembers.find((x) => x.id === r.ref_id);
            if (m) matched.set(m.id, m);
          } else if (r.kind === 'a' && r.ref_id !== participant.agent_id) {
            if (!to.a.includes(r.ref_id)) to.a.push(r.ref_id);
            for (const m of roomMembers.filter((x) => x.agentId === r.ref_id)) matched.set(m.id, m);
          } else if (r.kind === 'm' && (participant.agent_id !== null || r.ref_id !== participant.machine_id)) {
            if (!to.m.includes(r.ref_id)) to.m.push(r.ref_id);
            for (const m of roomMembers.filter((x) => x.agentId === null && x.machineId === r.ref_id)) matched.set(m.id, m);
          }
        }
        if (thread.creator_pid && thread.creator_pid !== participant.id && !to.p.includes(thread.creator_pid)) {
          to.p.push(thread.creator_pid);
          const cm = roomMembers.find((x) => x.id === thread.creator_pid);
          if (cm) matched.set(cm.id, cm);
        }
      }
      parsed = { to, members: [...matched.values()], emptyTargets: [] };
    }

    const now = this.clock.now();
    let msgRow!: MessageRow;
    let settled!: ReturnType<ChatService['settlePostSendGuards']>;

    this.db.transaction(() => {
      if (args.to?.trim()) {
        if (parsed.to.all) this.db.prepare('UPDATE threads SET audience_all = 1 WHERE id = ?').run(thread.id);
        this.saveThreadAudience(thread.id, parsed.to);
      }

      const mRes = this.db
        .prepare(
          `INSERT INTO messages(thread_id, room_id, kind, sender_pid, body, norm_body, reply_expected, to_json, created_at)
           VALUES (?, ?, 'ai', ?, ?, ?, ?, ?, ?)`,
        )
        .run(thread.id, room.id, participant.id, body, normBody, replyExpected ? 1 : 0, JSON.stringify(parsed.to), now);
      const msgId = Number(mRes.lastInsertRowid);

      this.db
        .prepare('UPDATE threads SET ai_streak = ai_streak + 1, last_message_id = ?, updated_at = ? WHERE id = ?')
        .run(msgId, now, thread.id);
      this.db
        .prepare(
          `INSERT INTO thread_reads(participant_id, thread_id, last_read_id) VALUES (?, ?, ?)
           ON CONFLICT(participant_id, thread_id) DO UPDATE SET last_read_id = MAX(last_read_id, excluded.last_read_id)`,
        )
        .run(participant.id, thread.id, msgId);
      this.db.prepare('UPDATE participants SET idle_ms = 0, last_seen_at = ? WHERE id = ?').run(now, participant.id);

      msgRow = this.db.prepare('SELECT * FROM messages WHERE id = ?').get(msgId) as MessageRow;
      settled = this.settlePostSendGuards(participant, room, project, thread.id, limits);
    })();

    this.notifier.wakeRoom(room.id);
    this.notifyGlobalAgentsForMessage(
      parsed.to,
      participant.agent_id,
      replyExpected && !settled.threadPausedNow && !settled.roomPausedNow,
    );
    this.notifier.emit({ type: 'room', roomId: room.id, projectId: project.id, threadId: thread.id });
    if (settled.threadPausedNow || settled.roomPausedNow) {
      this.notifier.emit({ type: 'events', projectId: project.id, roomId: room.id });
    }

    const recipients = parsed.members.filter((m) => m.id !== participant.id);
    const anyListening =
      recipients.some((m) => m.presence === 'listening') ||
      parsed.to.a.some((aid) => aid !== participant.agent_id && this.notifier.isAgentListening(aid));

    return {
      thread: this.buildThreadInfo(settled.threadRow, room),
      message: msgRow,
      streak: settled.streak,
      streakLimit: limits.threadAiStreak,
      myStreak: settled.myStreak,
      myStreakLimit: limits.threadPerAiStreak,
      threadPausedNow: settled.threadPausedNow,
      pausedBy: settled.pausedBy,
      roomPausedNow: settled.roomPausedNow,
      recipients,
      emptyTargets: parsed.emptyTargets,
      replyExpected,
      anyListening,
    };
  }

  /** MCP 工具 6：resolve_thread */
  resolveThread(
    actor: McpActor,
    participantIdRaw: string,
    args: { thread_id: string; summary: string },
  ): ThreadInfo {
    const tid = parseRef(args.thread_id, 't', 'thread_id');
    const thread = this.db.prepare('SELECT * FROM threads WHERE id = ?').get(tid) as ThreadRow | undefined;
    if (!thread) throw notFound('话题不存在。');
    const room = this.policy.getRoom(thread.room_id)!;
    const { participant, project } = this.requireOwnedParticipant(actor, participantIdRaw, {
      roomId: room.id,
      forWrite: true,
    });
    if (room.project_id !== project.id) throw forbidden('话题不属于当前项目。');
    this.assertRoomMemberActive(room.id, participant.id);

    const summary = (args.summary ?? '').trim();
    if (!summary || summary.length > 500) throw invalid('结论 summary 不能为空且不超过 500 个字符。');
    if (thread.status === 'resolved') return this.buildThreadInfo(thread, room);

    const now = this.clock.now();
    const who = this.participantDisplayName(participant);

    this.db.transaction(() => {
      this.db
        .prepare("UPDATE threads SET status = 'resolved', summary = ?, resolved_at = ?, resolved_by = ?, updated_at = ? WHERE id = ?")
        .run(summary, now, who, now, thread.id);
      const mRes = this.db
        .prepare(
          `INSERT INTO messages(thread_id, room_id, kind, subtype, body, reply_expected, to_json, created_at)
           VALUES (?, ?, 'system', 'resolved', ?, 0, '{"all":false,"p":[],"m":[],"a":[]}', ?)`,
        )
        .run(thread.id, room.id, `${who} 将话题标记为已解决，结论：${summary}`, now);
      this.db.prepare('UPDATE threads SET last_message_id = ? WHERE id = ?').run(Number(mRes.lastInsertRowid), thread.id);
    })();

    this.notifier.wakeRoom(room.id);
    this.notifier.emit({ type: 'room', roomId: room.id, projectId: project.id, threadId: thread.id });
    return this.buildThreadInfo(this.db.prepare('SELECT * FROM threads WHERE id = ?').get(thread.id) as ThreadRow, room);
  }

  // ---------------------------------------------------------------------------
  // 未读消息、check_inbox、wait_for_messages（G8/G9 + B5 醒来后全重验）与 /listen
  // ---------------------------------------------------------------------------

  /** 仅查询当前参与者所有仍具访问权的聊天室内的未读消息（绝不跨无权房间泄露） */
  private getUnreadMessages(actor: McpActor, p: ParticipantRow, onlyThreadId?: number): {
    room: RoomRow;
    thread: ThreadRow;
    message: MessageRow;
  }[] {
    const memberships = this.db
      .prepare(
        `SELECT rm.room_id, rm.base_read_id, r.*
           FROM room_members rm
           JOIN rooms r ON r.id = rm.room_id
          WHERE rm.participant_id = ? AND rm.removed_at IS NULL AND r.archived_at IS NULL`,
      )
      .all(p.id) as (RoomRow & { room_id: number; base_read_id: number })[];

    const project = this.policy.getProject(p.project_id);
    if (!project) return [];

    const out: { room: RoomRow; thread: ThreadRow; message: MessageRow }[] = [];

    for (const rm of memberships) {
      // B5 关键：逐房间重验访问权，防止保留历史 room_members 泄露已失权房间消息
      const access = this.policy.evaluateMcpProjectAccess(actor, project, { roomId: rm.id });
      if (!access.allowed) continue;

      const threads = (
        onlyThreadId !== undefined
          ? this.db.prepare('SELECT * FROM threads WHERE id = ? AND room_id = ?').all(onlyThreadId, rm.id)
          : this.db.prepare('SELECT * FROM threads WHERE room_id = ? ORDER BY updated_at ASC').all(rm.id)
      ) as ThreadRow[];

      for (const t of threads) {
        const readRow = this.db
          .prepare('SELECT last_read_id FROM thread_reads WHERE participant_id = ? AND thread_id = ?')
          .get(p.id, t.id) as { last_read_id: number } | undefined;
        const sinceId = readRow ? readRow.last_read_id : rm.base_read_id;

        const msgs = this.db
          .prepare('SELECT * FROM messages WHERE thread_id = ? AND id > ? ORDER BY id ASC')
          .all(t.id, sinceId) as MessageRow[];

        for (const m of msgs) {
          if (m.sender_pid === p.id) continue;
          const to = parseToJson(m.to_json);
          const relevant =
            m.kind === 'system'
              ? this.isParticipantInAudience(t, p) || t.creator_pid === p.id
              : this.isAddressedToParticipant(to, p, m.sender_pid) || this.isParticipantInAudience(t, p) || t.creator_pid === p.id;
          if (relevant) {
            out.push({ room: rm, thread: t, message: m });
          }
        }
      }
    }

    out.sort((a, b) => a.message.id - b.message.id);
    return out;
  }

  private countUnreadMessages(actor: McpActor, p: ParticipantRow): number {
    return this.getUnreadMessages(actor, p).length;
  }

  /** 拉取最多 30 条未读并推进 thread_reads 与 wake_cursor */
  private consumeInbox(actor: McpActor, p: ParticipantRow, onlyThreadId?: number): InboxResult {
    const all = this.getUnreadMessages(actor, p, onlyThreadId);
    const MAX_BATCH = 30;
    const batch = all.slice(0, MAX_BATCH);
    const remaining = Math.max(0, all.length - batch.length);
    const notes: string[] = [];

    if (batch.length > 0) {
      const maxPerThread = new Map<number, number>();
      let maxMsgId = p.wake_cursor;
      for (const item of batch) {
        const cur = maxPerThread.get(item.thread.id) ?? 0;
        if (item.message.id > cur) maxPerThread.set(item.thread.id, item.message.id);
        if (item.message.id > maxMsgId) maxMsgId = item.message.id;
      }

      this.db.transaction(() => {
        const upsert = this.db.prepare(
          `INSERT INTO thread_reads(participant_id, thread_id, last_read_id) VALUES (?, ?, ?)
           ON CONFLICT(participant_id, thread_id) DO UPDATE SET last_read_id = MAX(last_read_id, excluded.last_read_id)`,
        );
        for (const [tid, mid] of maxPerThread) upsert.run(p.id, tid, mid);
        this.db
          .prepare('UPDATE participants SET wake_cursor = MAX(wake_cursor, ?), idle_ms = 0, last_seen_at = ? WHERE id = ?')
          .run(maxMsgId, this.clock.now(), p.id);
      })();
    }

    const groupMap = new Map<number, { room: RoomRow; thread: ThreadRow; messages: AiMessage[] }>();
    for (const item of batch) {
      let g = groupMap.get(item.thread.id);
      if (!g) {
        g = { room: item.room, thread: item.thread, messages: [] };
        groupMap.set(item.thread.id, g);
      }
      g.messages.push(this.buildAiMessage(item.message, p));
    }

    const global = this.getGlobalState();
    if (global.paused) notes.push(`注意：系统已全局暂停（${global.reason ?? '管理员暂停'}）。`);

    return {
      count: batch.length,
      groups: [...groupMap.values()].map((g) => ({
        thread: this.buildThreadInfo(g.thread, g.room),
        messages: g.messages,
      })),
      remaining,
      notes,
    };
  }

  /** MCP 工具 7：check_inbox */
  checkInbox(actor: McpActor, participantIdRaw: string): InboxResult {
    const { participant } = this.requireOwnedParticipant(actor, participantIdRaw);
    return this.consumeInbox(actor, participant);
  }

  /** MCP 工具 9：read_thread */
  readThread(
    actor: McpActor,
    participantIdRaw: string,
    args: { thread_id: string; limit?: number },
  ): ReadThreadResult {
    const tid = parseRef(args.thread_id, 't', 'thread_id');
    const thread = this.db.prepare('SELECT * FROM threads WHERE id = ?').get(tid) as ThreadRow | undefined;
    if (!thread) throw notFound('话题不存在。');
    const room = this.policy.getRoom(thread.room_id)!;
    const { participant, project } = this.requireOwnedParticipant(actor, participantIdRaw, { roomId: room.id });
    if (room.project_id !== project.id) throw forbidden('话题不属于当前项目。');
    this.assertRoomMemberActive(room.id, participant.id);

    const limit = Math.min(200, Math.max(1, args.limit ?? 30));
    const total = (this.db.prepare('SELECT COUNT(*) AS c FROM messages WHERE thread_id = ?').get(thread.id) as { c: number }).c;
    const rows = (
      this.db
        .prepare('SELECT * FROM messages WHERE thread_id = ? ORDER BY id DESC LIMIT ?')
        .all(thread.id, limit) as MessageRow[]
    ).reverse();

    if (rows.length > 0) {
      const lastId = rows[rows.length - 1].id;
      this.db
        .prepare(
          `INSERT INTO thread_reads(participant_id, thread_id, last_read_id) VALUES (?, ?, ?)
           ON CONFLICT(participant_id, thread_id) DO UPDATE SET last_read_id = MAX(last_read_id, excluded.last_read_id)`,
        )
        .run(participant.id, thread.id, lastId);
    }

    return {
      thread: this.buildThreadInfo(thread, room),
      audience: this.threadAudienceLabels(thread),
      messages: rows.map((m) => this.buildAiMessage(m, participant)),
      omitted: Math.max(0, total - rows.length),
    };
  }

  private sleepCancellable(ms: number, signal?: AbortSignal): Promise<void> {
    if (ms <= 0) return Promise.resolve();
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new AbortedError('aborted'));
        return;
      }
      const onAbort = () => {
        this.clock.clearTimeout(timer);
        reject(new AbortedError('aborted'));
      };
      const timer = this.clock.setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  /**
   * MCP 工具 8：wait_for_messages
   * B5 关键防泄露：在进入等待前、惩罚休眠后、正常唤醒后，每次都重新校验原始令牌/Agent/主人/分支/目标权限，
   * 失权后立即抛出 unauthorized/forbidden，绝不返回未读消息也不推进已读游标！
   */
  async waitForMessages(
    initialActor: McpActor,
    participantIdRaw: string,
    args: { thread_id?: string; timeout_seconds?: number; max_idle_minutes?: number },
    signal?: AbortSignal,
  ): Promise<WaitResult> {
    const onlyThreadId = args.thread_id ? parseRef(args.thread_id, 't', 'thread_id') : undefined;

    const revalidateAll = (): { actor: McpActor; participant: ParticipantRow; project: ProjectRow; roomIds: number[] } => {
      const auth = this.agents.revalidateTokenById(initialActor.tokenId);
      if (!auth.actor) throw unauthorized(auth.reason ?? '接入令牌已失效或已撤销。');
      const actor = auth.actor;
      const { participant, project } = this.requireOwnedParticipant(actor, participantIdRaw);

      if (onlyThreadId !== undefined) {
        const th = this.db.prepare('SELECT * FROM threads WHERE id = ?').get(onlyThreadId) as ThreadRow | undefined;
        if (!th) throw notFound('指定等待的话题不存在。');
        const rm = this.policy.getRoom(th.room_id);
        if (!rm || rm.project_id !== project.id) throw forbidden('无权等待此话题。');
        const ra = this.policy.evaluateMcpProjectAccess(actor, project, { roomId: rm.id });
        if (!ra.allowed) throw forbidden(ra.reason ?? '你已失去此聊天室访问权限。');
        this.assertRoomMemberActive(rm.id, participant.id);
      }

      const activeRooms = this.db
        .prepare(
          `SELECT rm.room_id FROM room_members rm JOIN rooms r ON r.id = rm.room_id
            WHERE rm.participant_id = ? AND rm.removed_at IS NULL AND r.archived_at IS NULL`,
        )
        .all(participant.id) as { room_id: number }[];
      const roomIds = activeRooms
        .map((r) => r.room_id)
        .filter((rid) => this.policy.evaluateMcpProjectAccess(actor, project, { roomId: rid }).allowed);

      if (roomIds.length === 0) throw forbidden('你当前没有任何有效授权的聊天室成员身份。');
      return { actor, participant, project, roomIds };
    };

    const init = revalidateAll();
    const limits = this.getGlobalLimits();
    const capMinutes = Math.min(limits.idleWaitMaxMinutes, Math.max(0.05, args.max_idle_minutes ?? limits.idleWaitMinutes));
    const capMs = Math.round(capMinutes * 60_000);
    const penaltyMs = Math.round(limits.penaltyDelaySeconds * 1000);

    // 检查是否需要按 G9 停止（全局暂停、禁言、所有房间暂停或指定话题已只读）
    const checkStopReason = (st: ReturnType<typeof revalidateAll>): { rule: GuardRule; reason: string } | null => {
      const global = this.getGlobalState();
      if (global.paused) return { rule: 'G9', reason: `系统已全局暂停（${global.reason ?? '管理员暂停'}）` };
      if (st.participant.muted === 1) return { rule: 'G9', reason: '你已被禁言' };
      if (onlyThreadId !== undefined) {
        const th = this.db.prepare('SELECT status, pause_reason FROM threads WHERE id = ?').get(onlyThreadId) as
          | { status: string; pause_reason: string | null }
          | undefined;
        if (th && th.status !== 'open') {
          return { rule: 'G2', reason: th.status === 'resolved' ? '话题已解决' : `话题已暂停（${th.pause_reason ?? '需人工介入'}）` };
        }
      }
      const anyUnpaused = st.roomIds.some((rid) => this.policy.getRoom(rid)?.paused === 0);
      if (!anyUnpaused) return { rule: 'G9', reason: '所在聊天室均已暂停' };
      return null;
    };

    // 重置长时间未调用后的空闲累计
    const now = this.clock.now();
    let idleMs = init.participant.idle_ms;
    if (
      init.participant.last_wait_end_at !== null &&
      now - init.participant.last_wait_end_at > limits.idleResetMinutes * 60_000
    ) {
      idleMs = 0;
      this.db.prepare('UPDATE participants SET idle_ms = 0 WHERE id = ?').run(init.participant.id);
    }

    // 如果有未读立即返回（仍先检查是否应停止）
    const stopNow = checkStopReason(init);
    if (stopNow) {
      await this.sleepCancellable(penaltyMs, signal);
      // 惩罚休眠结束后再次重验令牌/权限，防失权泄露
      revalidateAll();
      return { kind: 'stop', rule: stopNow.rule, reason: stopNow.reason, penaltySeconds: limits.penaltyDelaySeconds, delayed: penaltyMs > 0 };
    }

    const immediate = this.consumeInbox(init.actor, init.participant, onlyThreadId);
    if (immediate.count > 0) return { kind: 'messages', inbox: immediate };

    // G8：检查累计空等上限
    if (idleMs >= capMs) {
      this.recordGuardEvent('G8', 'idle_cap', `${this.participantDisplayName(init.participant)} 达到累计空等上限`, {
        participantId: init.participant.id,
        roomId: init.roomIds[0],
        projectId: init.project.id,
        departmentId: init.project.department_id,
      });
      await this.sleepCancellable(penaltyMs, signal);
      revalidateAll();
      return {
        kind: 'stop',
        rule: 'G8',
        reason: `连续空等已达上限（${capMinutes} 分钟）`,
        penaltySeconds: limits.penaltyDelaySeconds,
        delayed: penaltyMs > 0,
      };
    }

    const requestedSec = Math.min(this.opts.waitMaxSeconds, Math.max(1, args.timeout_seconds ?? this.opts.waitMaxSeconds));
    const waitMs = Math.min(requestedSec * 1000, Math.max(100, capMs - idleMs));
    const startTs = this.clock.now();

    await new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new AbortedError('aborted'));
        return;
      }
      let settled = false;
      const done = (err?: Error) => {
        if (settled) return;
        settled = true;
        this.clock.clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        this.notifier.removeWaiter(waiter);
        if (err) reject(err);
        else resolve();
      };
      const onAbort = () => done(new AbortedError('aborted'));
      const waiter: Waiter = {
        participantId: init.participant.id,
        tokenId: init.actor.tokenId,
        agentId: init.actor.kind === 'agent' ? init.actor.agentId : null,
        roomIds: new Set(init.roomIds),
        wake: () => done(),
      };
      this.notifier.addWaiter(waiter);
      const timer = this.clock.setTimeout(() => done(), waitMs);
      signal?.addEventListener('abort', onAbort, { once: true });
    });

    // B5：醒来后第一时间完整重验原令牌、Agent、主人、分支、房间与目标权限
    const after = revalidateAll();
    const stopAfter = checkStopReason(after);
    if (stopAfter) {
      return { kind: 'stop', rule: stopAfter.rule, reason: stopAfter.reason, penaltySeconds: limits.penaltyDelaySeconds, delayed: false };
    }

    const inbox = this.consumeInbox(after.actor, after.participant, onlyThreadId);
    if (inbox.count > 0) return { kind: 'messages', inbox };

    const elapsed = Math.max(0, this.clock.now() - startTs);
    const nextIdle = idleMs + elapsed;
    this.db
      .prepare('UPDATE participants SET idle_ms = ?, last_wait_end_at = ?, last_seen_at = ? WHERE id = ?')
      .run(nextIdle, this.clock.now(), this.clock.now(), after.participant.id);

    return { kind: 'timeout', idleMs: nextIdle, capMs };
  }

  /**
   * 后台监听端点 /listen/:key（B5 全面加固）：
   * - 校验 key 存在、未过期、绑定 listen_token_id；
   * - 挂起前与醒来后都完整重验令牌、Agent、主人、任职、分支、房间权限；
   * - 仅返回最小脱敏信号（idle / WAKE p<id> / STOP），绝不返回话题标题或条数；
   * - 受 G10（每小时自动唤醒上限）约束。
   */
  async listen(key: string, signal?: AbortSignal): Promise<ListenResult> {
    const resolveValid = (): { actor: McpActor; p: ParticipantRow; project: ProjectRow; roomIds: number[] } | { stop: string } => {
      const p = this.db.prepare('SELECT * FROM participants WHERE listen_key = ?').get(key) as ParticipantRow | undefined;
      if (!p || !p.listen_token_id) return { stop: '监听凭证无效或已轮换。' };
      if (p.listen_key_expires_at !== null && p.listen_key_expires_at <= this.clock.now()) {
        return { stop: '监听凭证已过期，请重新调用 join 获取新命令。' };
      }

      const auth = this.agents.revalidateTokenById(p.listen_token_id);
      if (!auth.actor) return { stop: auth.reason ?? '接入令牌已撤销或失效。' };
      const actor = auth.actor;

      // 校验参与者与令牌身份一致
      if (actor.kind === 'agent' && p.agent_id !== actor.agentId) return { stop: '监听身份归属不匹配。' };
      if (actor.kind === 'legacy_token' && (p.agent_id !== null || p.machine_id !== actor.tokenId)) {
        return { stop: '旧兼容监听身份归属不匹配。' };
      }

      const project = this.policy.getProject(p.project_id);
      if (!project) return { stop: '所属项目不存在。' };
      const pAccess = this.policy.evaluateMcpProjectAccess(actor, project);
      if (!pAccess.allowed) return { stop: pAccess.reason ?? '你已失去该项目访问权限。' };

      const activeRooms = this.db
        .prepare(
          `SELECT rm.room_id FROM room_members rm JOIN rooms r ON r.id = rm.room_id
            WHERE rm.participant_id = ? AND rm.removed_at IS NULL AND r.archived_at IS NULL`,
        )
        .all(p.id) as { room_id: number }[];
      const roomIds = activeRooms
        .map((r) => r.room_id)
        .filter((rid) => this.policy.evaluateMcpProjectAccess(actor, project, { roomId: rid }).allowed);

      if (roomIds.length === 0) return { stop: '你已被移出全部聊天室。' };
      if (this.getGlobalState().paused) return { stop: '系统已全局暂停。' };
      if (p.muted === 1) return { stop: '你已被禁言。' };

      return { actor, p, project, roomIds };
    };

    const hasPendingWake = (actor: McpActor, p: ParticipantRow): number | null => {
      const unread = this.getUnreadMessages(actor, p);
      let maxNeedId: number | null = null;
      for (const item of unread) {
        if (item.message.id <= p.wake_cursor) continue;
        if (item.thread.status !== 'open') continue;
        const to = parseToJson(item.message.to_json);
        if (item.message.reply_expected === 1 && this.isAddressedToParticipant(to, p, item.message.sender_pid)) {
          if (maxNeedId === null || item.message.id > maxNeedId) maxNeedId = item.message.id;
        }
      }
      return maxNeedId;
    };

    const checkAndRecordWake = (p: ParticipantRow, project: ProjectRow, maxMsgId: number): ListenResult => {
      const now = this.clock.now();
      const limits = this.getGlobalLimits();
      const cutoff = now - 3600_000;
      const list = (this.wakeTimestamps.get(p.id) ?? []).filter((ts) => ts > cutoff);
      if (list.length >= limits.wakePerHour) {
        this.recordGuardEvent('G10', 'wake_cap', `${this.participantDisplayName(p)} 触发每小时自动唤醒上限`, {
          participantId: p.id,
          roomId: p.current_room_id,
          projectId: project.id,
          departmentId: project.department_id,
        });
        return { kind: 'stop', reason: `1 小时内自动唤醒已达上限（${limits.wakePerHour} 次）。`, advice: STOP_AND_TELL_USER };
      }
      list.push(now);
      this.wakeTimestamps.set(p.id, list);
      this.db
        .prepare('UPDATE participants SET wake_cursor = MAX(wake_cursor, ?), last_seen_at = ? WHERE id = ?')
        .run(maxMsgId, now, p.id);
      return { kind: 'wake', participantId: p.id };
    };

    const st0 = resolveValid();
    if ('stop' in st0) return { kind: 'stop', reason: st0.stop, advice: STOP_AND_TELL_USER };

    const imm = hasPendingWake(st0.actor, st0.p);
    if (imm !== null) return checkAndRecordWake(st0.p, st0.project, imm);

    const holdMs = this.opts.waitMaxSeconds * 1000;
    await new Promise<void>((resolve) => {
      if (signal?.aborted) {
        resolve();
        return;
      }
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        this.clock.clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        this.notifier.removeWaiter(waiter);
        resolve();
      };
      const waiter: Waiter = {
        participantId: st0.p.id,
        tokenId: st0.actor.tokenId,
        agentId: st0.actor.kind === 'agent' ? st0.actor.agentId : null,
        roomIds: new Set(st0.roomIds),
        wake: done,
      };
      this.notifier.addWaiter(waiter);
      const timer = this.clock.setTimeout(done, holdMs);
      signal?.addEventListener('abort', done, { once: true });
    });

    if (signal?.aborted) return { kind: 'idle' };

    // B5：醒来后完整重验原令牌与目标权限，再决定是否推进游标
    const st1 = resolveValid();
    if ('stop' in st1) return { kind: 'stop', reason: st1.stop, advice: STOP_AND_TELL_USER };

    const woken = hasPendingWake(st1.actor, st1.p);
    if (woken !== null) return checkAndRecordWake(st1.p, st1.project, woken);

    this.db.prepare('UPDATE participants SET last_seen_at = ? WHERE id = ?').run(this.clock.now(), st1.p.id);
    return { kind: 'idle' };
  }

  // ---------------------------------------------------------------------------
  // Agent 级全局监听与跨项目待办（方案 B：1 Agent = 1 全局长连接，零延迟覆盖新项目）
  // ---------------------------------------------------------------------------

  /** 仅当消息需要回复且话题/房间未当场暂停时，精准唤醒对应的全局 Agent 监听等待者 */
  private notifyGlobalAgentsForMessage(to: ParsedTo, senderAgentId: number | null, shouldWake: boolean): void {
    if (!shouldWake) return;
    if (to.all) {
      this.notifier.wakeAllAgents();
      return;
    }
    const targetAgents = new Set<number>();
    for (const aid of to.a) {
      if (aid !== senderAgentId) targetAgents.add(aid);
    }
    for (const pid of to.p) {
      const row = this.db.prepare('SELECT agent_id FROM participants WHERE id = ?').get(pid) as
        | { agent_id: number | null }
        | undefined;
      if (row?.agent_id && row.agent_id !== senderAgentId) {
        targetAgents.add(row.agent_id);
      }
    }
    for (const aid of targetAgents) {
      this.notifier.wakeAgent(aid);
    }
  }

  private buildAgentProfileDto(actor: AgentActor): AgentProfileDto {
    const agent = this.policy.getAgent(actor.agentId);
    const owner = this.policy.getUser(actor.ownerUserId);
    let departmentName: string | null = null;
    let positionTitle: string | null = null;
    if (agent?.membership_id) {
      const mem = this.db
        .prepare(
          `SELECT m.position_title, d.name AS department_name
             FROM memberships m JOIN departments d ON d.id = m.department_id
            WHERE m.id = ?`,
        )
        .get(agent.membership_id) as { position_title: string; department_name: string } | undefined;
      departmentName = mem?.department_name ?? null;
      positionTitle = mem?.position_title ?? null;
    } else if (actor.isBrain) {
      departmentName = '总大脑 · 经营决策';
      positionTitle = '老板总大脑';
    }
    return {
      id: actor.agentId,
      name: agent?.name ?? actor.agentName,
      dutySummary: agent?.duty_summary ?? '',
      isBrain: actor.isBrain,
      departmentName,
      positionTitle,
      ownerDisplayName: owner?.display_name ?? actor.ownerDisplayName,
    };
  }

  private defaultAgentSessionName(actor: AgentActor): string {
    return actor.isBrain ? 'brain' : `worker-${actor.agentId}`;
  }

  private normalizeAgentSessionName(actor: AgentActor, raw?: string): string {
    const cleaned = String(raw ?? '').trim() || this.defaultAgentSessionName(actor);
    if (!SESSION_RE.test(cleaned)) {
      throw invalid('sessionName 仅支持 1–40 位字母、数字、中文、下划线、点或连字符。');
    }
    return cleaned;
  }

  private projectTypeLabel(project: ProjectRow): string {
    if (project.is_sensitive === 1) return '敏感项目';
    if (project.project_type === 'department') return '部门项目';
    if (project.project_type === 'company') return '全公司';
    return '跨部门';
  }

  /**
   * 统一可写空间过滤（P0-2 / P1-3）：
   * - 强制要求 forWrite: true（allowed && canWrite），跳过只读停用部门项目、暂停房间、禁言参与者、被移出房间（B4）；
   * - 按房间维度返回 (project, room, participant, roomMember)，天然支持同项目多个附加聊天室。
   */
  private listWritableRoomsForAgent(
    actor: AgentActor,
    sessionName: string,
    projectSlugFilter?: string,
  ): {
    project: ProjectRow;
    room: RoomRow;
    participant: ParticipantRow | null;
    roomMember: { base_read_id: number; removed_at: number | null } | null;
    authorizedProjectCount: number;
  }[] {
    const slugFilter = String(projectSlugFilter ?? '').trim().toLowerCase();
    const allProjects = this.db
      .prepare('SELECT * FROM projects WHERE archived_at IS NULL ORDER BY id ASC')
      .all() as ProjectRow[];

    const authorizedProjects = allProjects.filter((p) => this.policy.evaluateMcpProjectAccess(actor, p).allowed);
    const authorizedProjectCount = authorizedProjects.length;
    const targetProjects = slugFilter ? authorizedProjects.filter((p) => p.slug === slugFilter) : authorizedProjects;

    const results: {
      project: ProjectRow;
      room: RoomRow;
      participant: ParticipantRow | null;
      roomMember: { base_read_id: number; removed_at: number | null } | null;
      authorizedProjectCount: number;
    }[] = [];

    for (const project of targetProjects) {
      const projWrite = this.policy.evaluateMcpProjectAccess(actor, project, { forWrite: true });
      if (!projWrite.allowed || !projWrite.canWrite) continue;

      const participant =
        (this.db
          .prepare('SELECT * FROM participants WHERE agent_id = ? AND project_id = ? AND session_name = ?')
          .get(actor.agentId, project.id, sessionName) as ParticipantRow | undefined) ?? null;

      // 已被单项目禁言的参与者静默跳过，避免唤醒后 reply 报错打崩全局队列
      if (participant && participant.muted === 1) continue;

      const rooms = this.db
        .prepare('SELECT * FROM rooms WHERE project_id = ? AND archived_at IS NULL AND paused = 0 ORDER BY is_default DESC, id ASC')
        .all(project.id) as RoomRow[];

      for (const room of rooms) {
        const roomAccess = this.policy.evaluateMcpProjectAccess(actor, project, { roomId: room.id, forWrite: true });
        if (!roomAccess.allowed || !roomAccess.canWrite) continue;

        let roomMember: { base_read_id: number; removed_at: number | null } | null = null;
        if (participant) {
          roomMember =
            (this.db
              .prepare('SELECT base_read_id, removed_at FROM room_members WHERE room_id = ? AND participant_id = ?')
              .get(room.id, participant.id) as { base_read_id: number; removed_at: number | null } | undefined) ?? null;
          // B4：被移出的房间静默跳过，严禁自行恢复
          if (roomMember && roomMember.removed_at !== null) continue;
        }

        results.push({ project, room, participant, roomMember, authorizedProjectCount });
      }
    }
    return results;
  }

  private isMessageAddressedToAgent(
    to: ParsedTo,
    actor: AgentActor,
    participant: ParticipantRow | null,
    senderPid: number | null,
  ): boolean {
    if (participant && senderPid === participant.id) return false;
    if (senderPid !== null) {
      const sender = this.db.prepare('SELECT agent_id FROM participants WHERE id = ?').get(senderPid) as
        | { agent_id: number | null }
        | undefined;
      if (sender?.agent_id === actor.agentId) return false;
    }
    if (to.all) return true;
    if (to.a.includes(actor.agentId)) return true;
    if (participant && to.p.includes(participant.id)) return true;
    return false;
  }

  private hasAgentRepliedAfter(threadId: number, afterMsgId: number, agentId: number): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 FROM messages m
           JOIN participants p ON p.id = m.sender_pid
          WHERE m.thread_id = ? AND m.id > ? AND p.agent_id = ?
          LIMIT 1`,
      )
      .get(threadId, afterMsgId, agentId);
    return !!row;
  }

  /**
   * 扫描 Agent 当前全部可写空间内待处理话题候选（P0-1 双游标 + P1-3 逐房间判定）：
   * - cursorMode = 'wake'：供 /listen-agent/:key 判定新唤醒，推进 wake_cursor；
   * - cursorMode = 'ack'：供 connect / pending 交付任务，基于 ack_cursor / thread_reads 严防漏任务与弃稿诈尸。
   */
  private findAgentPendingCandidates(
    actor: AgentActor,
    listener: AgentListenerRow,
    opts: { projectSlug?: string; includeOpenPending?: boolean; cursorMode: 'wake' | 'ack' },
  ): {
    candidates: {
      project: ProjectRow;
      room: RoomRow;
      participant: ParticipantRow | null;
      thread: ThreadRow;
      latestMessageId: number;
    }[];
    authorizedProjectCount: number;
  } {
    const writable = this.listWritableRoomsForAgent(actor, listener.session_name, opts.projectSlug);
    const authorizedProjectCount =
      writable.length > 0
        ? writable[0].authorizedProjectCount
        : (this.db.prepare('SELECT * FROM projects WHERE archived_at IS NULL').all() as ProjectRow[]).filter(
            (p) => this.policy.evaluateMcpProjectAccess(actor, p).allowed,
          ).length;

    const candidates: {
      project: ProjectRow;
      room: RoomRow;
      participant: ParticipantRow | null;
      thread: ThreadRow;
      latestMessageId: number;
    }[] = [];

    for (const item of writable) {
      const openThreads = this.db
        .prepare("SELECT * FROM threads WHERE room_id = ? AND status = 'open' ORDER BY updated_at ASC")
        .all(item.room.id) as ThreadRow[];

      for (const thread of openThreads) {
        let sinceId: number;
        if (item.participant && item.roomMember) {
          const readRow = this.db
            .prepare('SELECT last_read_id FROM thread_reads WHERE participant_id = ? AND thread_id = ?')
            .get(item.participant.id, thread.id) as { last_read_id: number } | undefined;
          const memberRead = readRow ? readRow.last_read_id : item.roomMember.base_read_id;
          sinceId =
            opts.cursorMode === 'wake'
              ? Math.max(listener.wake_cursor, item.participant.wake_cursor, memberRead)
              : memberRead;
        } else {
          sinceId = opts.cursorMode === 'wake' ? listener.wake_cursor : listener.ack_cursor;
        }

        const msgs = this.db
          .prepare('SELECT * FROM messages WHERE thread_id = ? AND id > ? ORDER BY id ASC')
          .all(thread.id, sinceId) as MessageRow[];

        let matchedMsgId = 0;
        for (const m of msgs) {
          if (m.reply_expected !== 1) continue;
          const to = parseToJson(m.to_json);
          if (!this.isMessageAddressedToAgent(to, actor, item.participant, m.sender_pid)) continue;
          if (this.hasAgentRepliedAfter(thread.id, m.id, actor.agentId)) continue;
          if (m.id > matchedMsgId) matchedMsgId = m.id;
        }

        // 离线兜底：仅在 connect 启动/休眠重连或显式 includeOpenPending=true 时触发，绝不导致运行期弃稿诈尸
        if (matchedMsgId === 0 && opts.includeOpenPending && thread.last_message_id) {
          const lastMsg = this.db
            .prepare('SELECT * FROM messages WHERE id = ?')
            .get(thread.last_message_id) as MessageRow | undefined;
          if (lastMsg && lastMsg.reply_expected === 1) {
            const to = parseToJson(lastMsg.to_json);
            const addressed =
              item.participant && item.roomMember
                ? this.isMessageAddressedToAgent(to, actor, item.participant, lastMsg.sender_pid)
                : to.a.includes(actor.agentId) && this.isMessageAddressedToAgent(to, actor, null, lastMsg.sender_pid);
            if (addressed && !this.hasAgentRepliedAfter(thread.id, lastMsg.id, actor.agentId)) {
              matchedMsgId = lastMsg.id;
            }
          }
        }

        if (matchedMsgId > 0) {
          candidates.push({
            project: item.project,
            room: item.room,
            participant: item.participant,
            thread,
            latestMessageId: matchedMsgId,
          });
        }
      }
    }

    candidates.sort((a, b) => a.latestMessageId - b.latestMessageId);
    return { candidates, authorizedProjectCount };
  }

  /**
   * 内部按需加入精确目标聊天室（P1-3 / B4）：
   * - 绝不轮换既有 participants.listen_key（不影响并存单项目监听）；
   * - 绝不清除 room_members.removed_at；
   * - 仅在首次创建或首次入房时返回 changed=true，由调用方在事务提交后发 SSE。
   */
  private ensureParticipantInRoom(
    actor: AgentActor,
    project: ProjectRow,
    room: RoomRow,
    sessionName: string,
    role: string,
    baseReadId: number,
  ): { participant: ParticipantRow; changed: boolean } {
    const now = this.clock.now();
    let changed = false;

    let participant = this.db
      .prepare('SELECT * FROM participants WHERE agent_id = ? AND project_id = ? AND session_name = ?')
      .get(actor.agentId, project.id, sessionName) as ParticipantRow | undefined;

    if (!participant) {
      changed = true;
      const res = this.db
        .prepare(
          `INSERT INTO participants(machine_id, agent_id, project_id, session_name, role, created_at, last_seen_at, current_room_id, wake_cursor)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(actor.tokenId, actor.agentId, project.id, sessionName, role, now, now, room.id, baseReadId);
      participant = this.db.prepare('SELECT * FROM participants WHERE id = ?').get(Number(res.lastInsertRowid)) as ParticipantRow;
    } else {
      this.db
        .prepare(
          "UPDATE participants SET role = CASE WHEN ? != '' THEN ? ELSE role END, last_seen_at = ?, current_room_id = ? WHERE id = ?",
        )
        .run(role, role, now, room.id, participant.id);
      participant = this.db.prepare('SELECT * FROM participants WHERE id = ?').get(participant.id) as ParticipantRow;
    }

    const rm = this.db
      .prepare('SELECT removed_at FROM room_members WHERE room_id = ? AND participant_id = ?')
      .get(room.id, participant.id) as { removed_at: number | null } | undefined;
    if (!rm) {
      changed = true;
      this.db
        .prepare('INSERT INTO room_members(room_id, participant_id, joined_at, base_read_id) VALUES (?, ?, ?, ?)')
        .run(room.id, participant.id, now, baseReadId);
    } else if (rm.removed_at !== null) {
      throw forbidden('你已被管理员移出此聊天室，不能自行恢复加入。');
    }

    return { participant, changed };
  }

  private collectAndAckAgentPendingTasks(
    actor: AgentActor,
    listener: AgentListenerRow,
    opts: { projectSlug?: string; includeOpenPending?: boolean },
  ): AgentPendingResult {
    const { candidates, authorizedProjectCount } = this.findAgentPendingCandidates(actor, listener, {
      projectSlug: opts.projectSlug,
      includeOpenPending: opts.includeOpenPending,
      cursorMode: 'ack',
    });

    const tasks: AgentPendingTaskDto[] = [];
    const emittedRooms: { roomId: number; projectId: number }[] = [];
    const now = this.clock.now();

    if (candidates.length > 0) {
      this.db.transaction(() => {
        let maxAckId = listener.ack_cursor;
        const upsertRead = this.db.prepare(
          `INSERT INTO thread_reads(participant_id, thread_id, last_read_id) VALUES (?, ?, ?)
           ON CONFLICT(participant_id, thread_id) DO UPDATE SET last_read_id = MAX(last_read_id, excluded.last_read_id)`,
        );

        for (const c of candidates) {
          const roomMax = (
            this.db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM messages WHERE room_id = ?').get(c.room.id) as { m: number }
          ).m;
          const safeBaseReadId = Math.min(roomMax, listener.ack_cursor);
          const { participant, changed } = this.ensureParticipantInRoom(
            actor,
            c.project,
            c.room,
            listener.session_name,
            listener.role,
            safeBaseReadId,
          );
          if (changed) emittedRooms.push({ roomId: c.room.id, projectId: c.project.id });

          const threadMax = (
            this.db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM messages WHERE thread_id = ?').get(c.thread.id) as { m: number }
          ).m;
          const readMark = Math.max(c.latestMessageId, threadMax);
          upsertRead.run(participant.id, c.thread.id, readMark);
          this.db
            .prepare('UPDATE participants SET wake_cursor = MAX(wake_cursor, ?), last_seen_at = ? WHERE id = ?')
            .run(readMark, now, participant.id);

          if (readMark > maxAckId) maxAckId = readMark;

          tasks.push({
            projectSlug: c.project.slug,
            projectName: c.project.name,
            roomId: c.room.id,
            roomName: c.room.name,
            participantId: `p${participant.id}`,
            threadId: `t${c.thread.id}`,
            threadTitle: c.thread.title,
            latestMessageId: c.latestMessageId,
          });
        }

        // P1-1：仅在全项目无过滤扫描时推进全局 ack_cursor / wake_cursor，防止单项目过滤拉取跳过其他未入房授权项目的待办消息
        const isScopedSingleProject = Boolean(String(opts.projectSlug ?? '').trim());
        if (isScopedSingleProject) {
          this.db.prepare('UPDATE agent_listeners SET updated_at = ? WHERE token_id = ?').run(now, listener.token_id);
        } else {
          this.db
            .prepare(
              `UPDATE agent_listeners
                  SET ack_cursor = MAX(ack_cursor, ?),
                      wake_cursor = MAX(wake_cursor, ?),
                      updated_at = ?
                WHERE token_id = ?`,
            )
            .run(maxAckId, maxAckId, now, listener.token_id);
        }
        this.db.prepare('UPDATE machines SET last_seen_at = ? WHERE id = ?').run(now, actor.tokenId);
      })();

      for (const r of emittedRooms) {
        this.notifier.emit({ type: 'room', roomId: r.roomId, projectId: r.projectId });
        this.notifier.emit({ type: 'presence', roomIds: [r.roomId] });
      }
    } else {
      this.db.prepare('UPDATE machines SET last_seen_at = ? WHERE id = ?').run(now, actor.tokenId);
    }

    return { tasks, authorizedProjectCount };
  }

  /** GET /api/agent/profile：返回当前令牌绑定的岗位 Agent 身份与授权项目列表 */
  getAgentProfile(actor: McpActor): AgentProfileResult {
    if (actor.kind !== 'agent') {
      throw forbidden('旧兼容令牌不支持岗位身份自动识别与全局监听，请在桌面端高级选项中切换为单项目模式。');
    }
    const roomsRes = this.listRooms(actor);
    return {
      agent: this.buildAgentProfileDto(actor),
      defaultSessionName: this.defaultAgentSessionName(actor),
      authorizedProjects: roomsRes.projects.map(({ project }) => ({
        slug: project.slug,
        name: project.name,
        typeLabel: this.projectTypeLabel(project),
      })),
    };
  }

  /** POST /api/agent/connect：注册/续期 Agent 级全局监听凭证（alk_）并一次性补拉离线待回复任务 */
  connectAgentListener(
    actor: McpActor,
    baseUrl: string,
    args: { sessionName?: string; role?: string; projectSlug?: string } = {},
  ): AgentConnectResult {
    if (actor.kind !== 'agent') {
      throw forbidden('旧兼容令牌不支持全项目全局监听，请在桌面端高级选项中切换为单项目模式。');
    }
    const profile = this.buildAgentProfileDto(actor);
    const sessionName = this.normalizeAgentSessionName(actor, args.sessionName);
    const role = (String(args.role ?? '').trim() || profile.dutySummary || profile.positionTitle || profile.name).slice(0, 200);
    const now = this.clock.now();
    const listenKey = randomToken('alk_');

    let listener!: AgentListenerRow;
    let rotatedExistingKey = false;
    this.db.transaction(() => {
      const existing = this.db
        .prepare('SELECT * FROM agent_listeners WHERE token_id = ?')
        .get(actor.tokenId) as AgentListenerRow | undefined;
      if (existing) {
        rotatedExistingKey = Boolean(existing.listen_key);
        this.db
          .prepare(
            `UPDATE agent_listeners
                SET agent_id = ?, session_name = ?, role = ?, listen_key = ?, listen_key_expires_at = ?, updated_at = ?
              WHERE token_id = ?`,
          )
          .run(actor.agentId, sessionName, role, listenKey, now + LISTEN_KEY_TTL_MS, now, actor.tokenId);
      } else {
        const currentMaxMsg = (
          this.db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM messages').get() as { m: number }
        ).m;
        this.db
          .prepare(
            `INSERT INTO agent_listeners(token_id, agent_id, session_name, role, listen_key, listen_key_expires_at, wake_cursor, ack_cursor, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            actor.tokenId,
            actor.agentId,
            sessionName,
            role,
            listenKey,
            now + LISTEN_KEY_TTL_MS,
            currentMaxMsg,
            currentMaxMsg,
            now,
            now,
          );
      }
      this.db.prepare('UPDATE machines SET last_seen_at = ? WHERE id = ?').run(now, actor.tokenId);
      listener = this.db.prepare('SELECT * FROM agent_listeners WHERE token_id = ?').get(actor.tokenId) as AgentListenerRow;
    })();

    // P1-2：若轮换了既有活跃 listen_key，立即唤醒旧挂起连接使其 0 延迟收到 STOP（避免空挂到超时）
    if (rotatedExistingKey) {
      this.notifier.wakeToken(actor.tokenId);
    }

    const pendingRes = this.collectAndAckAgentPendingTasks(actor, listener, {
      projectSlug: args.projectSlug,
      includeOpenPending: true,
    });

    return {
      agent: profile,
      sessionName,
      role,
      listenKey,
      listenUrl: baseUrl ? `${baseUrl.replace(/\/+$/, '')}/listen-agent/${listenKey}` : `/listen-agent/${listenKey}`,
      globalPaused: this.getGlobalState().paused,
      authorizedProjectCount: pendingRes.authorizedProjectCount,
      pendingTasks: pendingRes.tasks,
    };
  }

  /** POST /api/agent/pending：收到 WAKE 或手动触发时拉取全授权项目待回复任务并按需安全加入目标房间 */
  getAgentPendingTasks(
    actor: McpActor,
    args: { sessionName?: string; role?: string; projectSlug?: string; includeOpenPending?: boolean } = {},
  ): AgentPendingResult {
    if (actor.kind !== 'agent') {
      throw forbidden('旧兼容令牌不支持全局待办拉取，请切换为单项目模式。');
    }
    const profile = this.buildAgentProfileDto(actor);
    const sessionName = this.normalizeAgentSessionName(actor, args.sessionName);
    const role = (String(args.role ?? '').trim() || profile.dutySummary || profile.positionTitle || profile.name).slice(0, 200);
    const now = this.clock.now();

    let listener = this.db
      .prepare('SELECT * FROM agent_listeners WHERE token_id = ?')
      .get(actor.tokenId) as AgentListenerRow | undefined;

    if (!listener) {
      const currentMaxMsg = (this.db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM messages').get() as { m: number }).m;
      this.db
        .prepare(
          `INSERT INTO agent_listeners(token_id, agent_id, session_name, role, wake_cursor, ack_cursor, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(actor.tokenId, actor.agentId, sessionName, role, currentMaxMsg, currentMaxMsg, now, now);
      listener = this.db.prepare('SELECT * FROM agent_listeners WHERE token_id = ?').get(actor.tokenId) as AgentListenerRow;
    } else if (listener.session_name !== sessionName || listener.role !== role) {
      this.db
        .prepare('UPDATE agent_listeners SET session_name = ?, role = ?, updated_at = ? WHERE token_id = ?')
        .run(sessionName, role, now, actor.tokenId);
      listener = this.db.prepare('SELECT * FROM agent_listeners WHERE token_id = ?').get(actor.tokenId) as AgentListenerRow;
    }

    return this.collectAndAckAgentPendingTasks(actor, listener, {
      projectSlug: args.projectSlug,
      includeOpenPending: !!args.includeOpenPending,
    });
  }

  /**
   * GET /listen-agent/:key：Agent 级脱敏全局长轮询（B5 + G9 + G10）：
   * - 1 条长连接覆盖全部已授权项目及未来新授权项目；
   * - 0 授权项目时保持正常挂起返回 idle（不误返回 STOP）；
   * - 基于 deadline 的同步重入等待循环，杜绝 @all 误醒后的忙等与漏唤醒；
   * - 绝不泄露任何项目名、话题标题或数量。
   */
  async listenAgent(key: string, signal?: AbortSignal): Promise<AgentListenResult> {
    const resolveValid = (): { actor: AgentActor; listener: AgentListenerRow } | { stop: string } => {
      const row = this.db
        .prepare('SELECT * FROM agent_listeners WHERE listen_key = ?')
        .get(key) as AgentListenerRow | undefined;
      if (!row || !row.listen_key) return { stop: '监听凭证无效或已轮换。' };
      if (row.listen_key_expires_at !== null && row.listen_key_expires_at <= this.clock.now()) {
        return { stop: '监听凭证已过期，请重新连接获取新凭证。' };
      }
      const auth = this.agents.revalidateTokenById(row.token_id);
      if (!auth.actor) return { stop: auth.reason ?? '接入令牌已撤销或失效。' };
      if (auth.actor.kind !== 'agent' || auth.actor.agentId !== row.agent_id) {
        return { stop: '监听身份归属不匹配。' };
      }
      if (this.getGlobalState().paused) return { stop: '系统已全局暂停。' };
      return { actor: auth.actor, listener: row };
    };

    const checkAndRecordWake = (actor: AgentActor, listener: AgentListenerRow, maxMsgId: number): AgentListenResult => {
      const now = this.clock.now();
      const limits = this.getGlobalLimits();
      const cutoff = now - 3600_000;
      const list = (this.agentWakeTimestamps.get(actor.agentId) ?? []).filter((ts) => ts > cutoff);
      if (list.length >= limits.wakePerHour) {
        this.recordGuardEvent('G10', 'wake_cap', `Agent「${actor.agentName}」触发每小时自动唤醒上限`, {
          departmentId: actor.departmentId,
        });
        return { kind: 'stop', reason: `1 小时内自动唤醒已达上限（${limits.wakePerHour} 次）。`, advice: STOP_AND_TELL_USER };
      }
      list.push(now);
      this.agentWakeTimestamps.set(actor.agentId, list);
      this.db
        .prepare('UPDATE agent_listeners SET wake_cursor = MAX(wake_cursor, ?), updated_at = ? WHERE token_id = ?')
        .run(maxMsgId, now, listener.token_id);
      this.db.prepare('UPDATE machines SET last_seen_at = ? WHERE id = ?').run(now, actor.tokenId);
      return { kind: 'wake' };
    };

    const holdMs = this.opts.waitMaxSeconds * 1000;
    const deadline = this.clock.now() + holdMs;

    while (!signal?.aborted) {
      const st = resolveValid();
      if ('stop' in st) return { kind: 'stop', reason: st.stop, advice: STOP_AND_TELL_USER };

      const { candidates } = this.findAgentPendingCandidates(st.actor, st.listener, { cursorMode: 'wake' });
      if (candidates.length > 0) {
        const maxMsgId = candidates[candidates.length - 1].latestMessageId;
        return checkAndRecordWake(st.actor, st.listener, maxMsgId);
      }

      const remainingMs = deadline - this.clock.now();
      if (remainingMs <= 0) {
        this.db.prepare('UPDATE machines SET last_seen_at = ? WHERE id = ?').run(this.clock.now(), st.actor.tokenId);
        return { kind: 'idle' };
      }

      const joinedRoomIds = (
        this.db
          .prepare(
            `SELECT DISTINCT rm.room_id FROM room_members rm
               JOIN participants p ON p.id = rm.participant_id
              WHERE p.agent_id = ? AND rm.removed_at IS NULL`,
          )
          .all(st.actor.agentId) as { room_id: number }[]
      ).map((r) => r.room_id);

      await new Promise<void>((resolve) => {
        if (signal?.aborted) {
          resolve();
          return;
        }
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          this.clock.clearTimeout(timer);
          signal?.removeEventListener('abort', done);
          this.notifier.removeAgentWaiter(waiter);
          resolve();
        };
        const waiter: AgentWaiter = {
          agentId: st.actor.agentId,
          tokenId: st.actor.tokenId,
          userId: st.actor.ownerUserId,
          departmentId: st.actor.departmentId,
          roomIds: new Set(joinedRoomIds),
          wake: done,
        };
        this.notifier.addAgentWaiter(waiter);
        const timer = this.clock.setTimeout(done, remainingMs);
        signal?.addEventListener('abort', done, { once: true });
      });
    }

    return { kind: 'idle' };
  }

  // ---------------------------------------------------------------------------
  // 人类网页端聊天室读写、话题控制与实名发言（P04 / P05 / P06）
  // ---------------------------------------------------------------------------

  getRoomDetail(viewerUserId: number, roomId: number): RoomDetailDto {
    const viewer = this.policy.requireActiveUser(viewerUserId);
    const room = this.policy.getRoom(roomId);
    if (!room) throw notFound('聊天室不存在。');
    const project = this.policy.getProject(room.project_id)!;
    const access = this.policy.canUserAccessRoom(viewer, room, project);
    if (!access.allowed) {
      if (project.is_sensitive === 1) throw notFound('聊天室不存在或无权访问。');
      throw forbidden(access.reason ?? '你没有权限访问该聊天室。');
    }

    const members = this.getRoomMembers(roomId);
    const memberDtos: MemberDto[] = members.map((m) => ({
      ...m,
      ref: `p${m.id}`,
    }));

    const availableTargets: RoomDetailDto['availableTargets'] = [];
    const seenAgent = new Set<number>();
    for (const m of members) {
      availableTargets.push({ ref: `p${m.id}`, label: `${m.name}${m.departmentName ? ` · ${m.departmentName}` : ''}`, kind: 'participant' });
      if (m.agentId !== null) seenAgent.add(m.agentId);
    }

    // 也将已获授权但尚未 join 的活跃 Agent 列入可点名收件人
    const allActiveAgents = this.db.prepare("SELECT * FROM agents WHERE status = 'active'").all() as AgentRow[];
    for (const a of allActiveAgents) {
      if (seenAgent.has(a.id)) continue;
      const fakeActor: McpActor = {
        kind: 'agent',
        tokenId: 0,
        tokenName: '',
        tokenLabel: '',
        purpose: 'interactive',
        agentId: a.id,
        agentName: a.name,
        isBrain: a.is_brain === 1,
        allowDelegate: a.allow_delegate === 1,
        ownerUserId: a.user_id,
        ownerRole: 'employee',
        ownerDisplayName: '',
        membershipId: a.membership_id,
        departmentId: null,
        positionTitle: null,
      };
      if (this.policy.evaluateMcpProjectAccess(fakeActor, project, { roomId }).allowed) {
        const listeningHint = this.notifier.isAgentListening(a.id) ? '（全局监听中，@即自动加入）' : '（未加入，加入后可见）';
        availableTargets.push({ ref: `@${a.name}`, label: `@${a.name}${listeningHint}`, kind: 'agent' });
      }
    }

    const global = this.getGlobalLimits();
    const overrides = this.getRoomOverrides(room);

    return {
      room: this.hydrateRoom(room, project),
      project: this.hydrateProject(project, viewer),
      canManage: this.policy.canUserManageProject(viewer, project),
      members: memberDtos,
      limits: { effective: { ...global, ...overrides }, overrides, global },
      availableTargets,
    };
  }

  listThreads(viewerUserId: number, roomId: number): ThreadSummaryDto[] {
    const viewer = this.policy.requireActiveUser(viewerUserId);
    const room = this.policy.getRoom(roomId);
    if (!room) throw notFound('聊天室不存在。');
    const project = this.policy.getProject(room.project_id)!;
    const access = this.policy.canUserAccessRoom(viewer, room, project);
    if (!access.allowed) {
      if (project.is_sensitive === 1) throw notFound('聊天室不存在或无权访问。');
      throw forbidden(access.reason ?? '你没有权限访问该聊天室。');
    }

    const rows = this.db
      .prepare(
        `SELECT * FROM threads
          WHERE room_id = ?
          ORDER BY CASE status WHEN 'paused' THEN 0 WHEN 'open' THEN 1 ELSE 2 END, updated_at DESC`,
      )
      .all(roomId) as ThreadRow[];

    return rows.map((t) => this.toThreadSummaryDto(this.buildThreadInfo(t, room)));
  }

  getThreadDetail(viewerUserId: number, threadId: number): ThreadDetailDto {
    const viewer = this.policy.requireActiveUser(viewerUserId);
    const thread = this.db.prepare('SELECT * FROM threads WHERE id = ?').get(threadId) as ThreadRow | undefined;
    if (!thread) throw notFound('话题不存在。');
    const room = this.policy.getRoom(thread.room_id)!;
    const project = this.policy.getProject(room.project_id)!;
    const access = this.policy.canUserAccessRoom(viewer, room, project);
    if (!access.allowed) {
      if (project.is_sensitive === 1) throw notFound('话题不存在或无权访问。');
      throw forbidden(access.reason ?? '你没有权限查看该话题。');
    }

    const msgs = this.db.prepare('SELECT * FROM messages WHERE thread_id = ? ORDER BY id ASC').all(threadId) as MessageRow[];
    const audRows = this.db.prepare('SELECT kind, ref_id FROM thread_audience WHERE thread_id = ?').all(threadId) as {
      kind: string;
      ref_id: number;
    }[];
    const audTo: ParsedTo = { all: thread.audience_all === 1, p: [], m: [], a: [] };
    for (const r of audRows) {
      if (r.kind === 'p') audTo.p.push(r.ref_id);
      else if (r.kind === 'm') audTo.m.push(r.ref_id);
      else if (r.kind === 'a') audTo.a.push(r.ref_id);
    }

    return {
      thread: this.toThreadSummaryDto(this.buildThreadInfo(thread, room)),
      audience: this.describeParsedTo(audTo),
      messages: msgs.map((m) => this.toMessageDto(this.buildAiMessage(m))),
      roomPaused: room.paused === 1,
      canManage: this.policy.canUserManageProject(viewer, project),
    };
  }

  /** P06：员工实名发起话题（写入当时姓名与部门岗位快照） */
  userStartThread(
    actorUser: UserRow,
    roomId: number,
    input: { title: string; body: string; to: string; replyExpected?: boolean },
  ): ThreadDetailDto {
    const room = this.policy.getRoom(roomId);
    if (!room || room.archived_at !== null) throw notFound('聊天室不存在或已归档。');
    const project = this.policy.getProject(room.project_id)!;
    const access = this.policy.canUserAccessRoom(actorUser, room, project);
    if (!access.allowed) throw forbidden(access.reason ?? '你没有权限在该聊天室发起话题。');

    const title = (input.title ?? '').trim();
    const body = (input.body ?? '').trim();
    if (!title || title.length > 120) throw invalid('话题标题不能为空且不超过 120 个字符。');
    if (!body || body.length > 20_000) throw invalid('正文不能为空且不超过 20,000 个字符。');
    const replyExpected = input.replyExpected !== false;
    const parsed = this.parseRecipients(input.to || 'all', room, project);

    const now = this.clock.now();
    const roleSnap = this.buildHumanRoleSnapshot(actorUser, project);
    let threadId = 0;

    this.db.transaction(() => {
      const tRes = this.db
        .prepare(
          `INSERT INTO threads(room_id, title, creator_user_id, creator_display_name_snapshot, status, ai_streak, streak_base_id, audience_all, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'open', 0, 0, ?, ?, ?)`,
        )
        .run(roomId, title, actorUser.id, actorUser.display_name, parsed.to.all ? 1 : 0, now, now);
      threadId = Number(tRes.lastInsertRowid);
      this.saveThreadAudience(threadId, parsed.to);

      const mRes = this.db
        .prepare(
          `INSERT INTO messages(thread_id, room_id, kind, sender_user_id, sender_display_name_snapshot, sender_dept_position_snapshot, body, reply_expected, to_json, created_at)
           VALUES (?, ?, 'user', ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          threadId,
          roomId,
          actorUser.id,
          actorUser.display_name,
          roleSnap,
          body,
          replyExpected ? 1 : 0,
          JSON.stringify(parsed.to),
          now,
        );
      const msgId = Number(mRes.lastInsertRowid);
      this.db
        .prepare('UPDATE threads SET last_message_id = ?, streak_base_id = ?, updated_at = ? WHERE id = ?')
        .run(msgId, msgId, now, threadId);

      this.audit.record({
        actor: this.userToActor(actorUser),
        action: 'thread.start',
        targetType: 'thread',
        targetId: threadId,
        projectId: project.id,
        departmentId: project.department_id,
        after: { threadId, roomId, title },
        detail: `实名发起话题「${title}」（${actorUser.display_name} · ${roleSnap}）`,
      });
    })();

    this.notifier.wakeRoom(roomId);
    this.notifyGlobalAgentsForMessage(parsed.to, null, replyExpected && room.paused === 0);
    this.notifier.emit({ type: 'room', roomId, projectId: project.id, threadId });
    return this.getThreadDetail(actorUser.id, threadId);
  }

  /** P05：员工实名发言（自动清零 AI 连续额度，若话题因 G1 暂停则自动恢复为进行中） */
  userPostMessage(
    actorUser: UserRow,
    threadId: number,
    input: { body: string; to?: string; replyExpected?: boolean },
  ): ThreadDetailDto {
    const thread = this.db.prepare('SELECT * FROM threads WHERE id = ?').get(threadId) as ThreadRow | undefined;
    if (!thread) throw notFound('话题不存在。');
    const room = this.policy.getRoom(thread.room_id)!;
    const project = this.policy.getProject(room.project_id)!;
    const access = this.policy.canUserAccessRoom(actorUser, room, project);
    if (!access.allowed) throw forbidden(access.reason ?? '你没有权限在此话题发言。');
    if (thread.status === 'resolved') throw invalid('已解决的话题不能继续发言，请先重新打开。');

    const body = (input.body ?? '').trim();
    if (!body || body.length > 20_000) throw invalid('发言内容不能为空且不超过 20,000 个字符。');
    const replyExpected = input.replyExpected !== false;

    const parsed = input.to?.trim()
      ? this.parseRecipients(input.to, room, project)
      : { to: { all: true, p: [], m: [], a: [] } as ParsedTo, members: [], emptyTargets: [] };

    const now = this.clock.now();
    const roleSnap = this.buildHumanRoleSnapshot(actorUser, project);

    this.db.transaction(() => {
      if (input.to?.trim()) {
        if (parsed.to.all) this.db.prepare('UPDATE threads SET audience_all = 1 WHERE id = ?').run(threadId);
        this.saveThreadAudience(threadId, parsed.to);
      }

      const mRes = this.db
        .prepare(
          `INSERT INTO messages(thread_id, room_id, kind, sender_user_id, sender_display_name_snapshot, sender_dept_position_snapshot, body, reply_expected, to_json, created_at)
           VALUES (?, ?, 'user', ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          threadId,
          room.id,
          actorUser.id,
          actorUser.display_name,
          roleSnap,
          body,
          replyExpected ? 1 : 0,
          JSON.stringify(parsed.to),
          now,
        );
      const msgId = Number(mRes.lastInsertRowid);

      // 人类实名插话即清零 AI 连续发言计数，并自动恢复因 G1 暂停的话题
      this.db
        .prepare(
          `UPDATE threads
              SET ai_streak = 0, streak_base_id = ?, status = 'open', pause_reason = NULL, last_message_id = ?, updated_at = ?
            WHERE id = ?`,
        )
        .run(msgId, msgId, now, threadId);

      this.audit.record({
        actor: this.userToActor(actorUser),
        action: 'thread.human_message',
        targetType: 'thread',
        targetId: threadId,
        projectId: project.id,
        departmentId: project.department_id,
        after: { messageId: msgId, replyExpected },
        detail: `员工「${actorUser.display_name}（${roleSnap}）」在话题 t${threadId} 实名发言`,
      });
    })();

    this.notifier.wakeRoom(room.id);
    this.notifyGlobalAgentsForMessage(parsed.to, null, replyExpected && room.paused === 0);
    this.notifier.emit({ type: 'room', roomId: room.id, projectId: project.id, threadId });
    return this.getThreadDetail(actorUser.id, threadId);
  }

  /** P05：人类对话题执行继续（清零连续额度）、暂停、解决或重新打开 */
  userControlThread(
    actorUser: UserRow,
    threadId: number,
    action: 'continue' | 'pause' | 'resolve' | 'reopen',
    opts?: { reason?: string; summary?: string },
  ): ThreadDetailDto {
    const thread = this.db.prepare('SELECT * FROM threads WHERE id = ?').get(threadId) as ThreadRow | undefined;
    if (!thread) throw notFound('话题不存在。');
    const room = this.policy.getRoom(thread.room_id)!;
    const project = this.policy.getProject(room.project_id)!;
    const access = this.policy.canUserAccessRoom(actorUser, room, project);
    if (!access.allowed) throw forbidden(access.reason ?? '你没有权限操作此话题。');

    const now = this.clock.now();
    this.db.transaction(() => {
      let sysBody = '';
      if (action === 'continue') {
        const lastId = thread.last_message_id ?? 0;
        this.db
          .prepare("UPDATE threads SET status = 'open', pause_reason = NULL, ai_streak = 0, streak_base_id = ?, updated_at = ? WHERE id = ?")
          .run(lastId, now, threadId);
        sysBody = `${actorUser.display_name} 已放行继续对话，AI 连续发言额度已清零。`;
      } else if (action === 'pause') {
        const reason = (opts?.reason ?? '').trim() || `${actorUser.display_name} 手动暂停`;
        this.db
          .prepare("UPDATE threads SET status = 'paused', pause_reason = ?, updated_at = ? WHERE id = ?")
          .run(reason, now, threadId);
        sysBody = `${actorUser.display_name} 暂停了话题（${reason}）。`;
      } else if (action === 'resolve') {
        const summary = (opts?.summary ?? '').trim() || '由员工手动结项';
        this.db
          .prepare("UPDATE threads SET status = 'resolved', summary = ?, resolved_at = ?, resolved_by = ?, updated_at = ? WHERE id = ?")
          .run(summary, now, actorUser.display_name, now, threadId);
        sysBody = `${actorUser.display_name} 将话题标记为已解决，结论：${summary}`;
      } else {
        const lastId = thread.last_message_id ?? 0;
        this.db
          .prepare("UPDATE threads SET status = 'open', pause_reason = NULL, summary = NULL, resolved_at = NULL, resolved_by = NULL, ai_streak = 0, streak_base_id = ?, updated_at = ? WHERE id = ?")
          .run(lastId, now, threadId);
        sysBody = `${actorUser.display_name} 重新打开了话题。`;
      }

      const mRes = this.db
        .prepare(
          `INSERT INTO messages(thread_id, room_id, kind, subtype, body, reply_expected, to_json, created_at)
           VALUES (?, ?, 'system', ?, ?, 0, '{"all":false,"p":[],"m":[],"a":[]}', ?)`,
        )
        .run(threadId, room.id, action, sysBody, now);
      this.db
        .prepare('UPDATE threads SET last_message_id = ?, streak_base_id = CASE WHEN ? IN (\'continue\', \'reopen\') THEN ? ELSE streak_base_id END WHERE id = ?')
        .run(Number(mRes.lastInsertRowid), action, Number(mRes.lastInsertRowid), threadId);

      this.audit.record({
        actor: this.userToActor(actorUser),
        action: `thread.${action}`,
        targetType: 'thread',
        targetId: threadId,
        projectId: project.id,
        departmentId: project.department_id,
        detail: sysBody,
      });
    })();

    this.notifier.wakeRoom(room.id);
    if (action === 'continue' || action === 'reopen') {
      this.notifier.wakeAllAgents();
    }
    this.notifier.emit({ type: 'room', roomId: room.id, projectId: project.id, threadId });
    return this.getThreadDetail(actorUser.id, threadId);
  }

  // ---------------------------------------------------------------------------
  // 统计与 Guard 事件流水（H4 严格按权限裁剪）
  // ---------------------------------------------------------------------------

  getStats(viewerUserId: number): StatsDto {
    const viewer = this.policy.requireActiveUser(viewerUserId);
    const readableIds = this.policy.listReadableProjectIdsForUser(viewer.id);
    // Codex #17：按本地自然日零点统计「今日」，避免午夜后仍计入前一日晚间消息
    const dayDate = new Date(this.clock.now());
    dayDate.setHours(0, 0, 0, 0);
    const dayStart = dayDate.getTime();

    if (readableIds.length === 0) {
      return { aiMessagesToday: 0, userMessagesToday: 0, guardEventsToday: 0, listening: 0, wakesToday: 0 };
    }
    const ph = readableIds.map(() => '?').join(',');
    const aiMessagesToday = (
      this.db
        .prepare(
          `SELECT COUNT(*) AS c FROM messages m JOIN rooms r ON r.id = m.room_id
            WHERE m.kind = 'ai' AND m.created_at >= ? AND r.project_id IN (${ph})`,
        )
        .get(dayStart, ...readableIds) as { c: number }
    ).c;
    const userMessagesToday = (
      this.db
        .prepare(
          `SELECT COUNT(*) AS c FROM messages m JOIN rooms r ON r.id = m.room_id
            WHERE m.kind = 'user' AND m.created_at >= ? AND r.project_id IN (${ph})`,
        )
        .get(dayStart, ...readableIds) as { c: number }
    ).c;
    const guardEventsToday = (
      this.db
        .prepare(
          `SELECT COUNT(*) AS c FROM events
            WHERE ts >= ? AND (project_id IN (${ph}) ${viewer.role === 'boss' ? 'OR project_id IS NULL' : ''})`,
        )
        .get(dayStart, ...readableIds) as { c: number }
    ).c;

    const listeningIds = this.notifier.listeningIds();
    const countedAgentIds = new Set<number>();
    let listening = 0;
    if (listeningIds.length > 0) {
      const lph = listeningIds.map(() => '?').join(',');
      const rows = this.db
        .prepare(`SELECT id, agent_id FROM participants WHERE id IN (${lph}) AND project_id IN (${ph})`)
        .all(...listeningIds, ...readableIds) as { id: number; agent_id: number | null }[];
      listening = rows.length;
      for (const r of rows) {
        if (r.agent_id !== null) countedAgentIds.add(r.agent_id);
      }
    }
    const globalListeningAgents = this.notifier.listeningAgentIds();
    if (globalListeningAgents.length > 0) {
      const readableProjects = this.db
        .prepare(`SELECT * FROM projects WHERE id IN (${ph}) AND archived_at IS NULL`)
        .all(...readableIds) as ProjectRow[];
      for (const aid of globalListeningAgents) {
        if (countedAgentIds.has(aid)) continue;
        const ag = this.policy.getAgent(aid);
        if (!ag || ag.status !== 'active') continue;
        const fakeActor: McpActor = {
          kind: 'agent',
          tokenId: 0,
          tokenName: '',
          tokenLabel: '',
          purpose: 'interactive',
          agentId: ag.id,
          agentName: ag.name,
          isBrain: ag.is_brain === 1,
          allowDelegate: ag.allow_delegate === 1,
          ownerUserId: ag.user_id,
          ownerRole: 'employee',
          ownerDisplayName: '',
          membershipId: ag.membership_id,
          departmentId: null,
          positionTitle: null,
        };
        if (readableProjects.some((p) => this.policy.evaluateMcpProjectAccess(fakeActor, p).allowed)) {
          listening += 1;
          countedAgentIds.add(aid);
        }
      }
    }

    let wakesToday = 0;
    for (const [pid, list] of this.wakeTimestamps) {
      const p = this.db.prepare('SELECT project_id FROM participants WHERE id = ?').get(pid) as
        | { project_id: number }
        | undefined;
      if (p && readableIds.includes(p.project_id)) {
        wakesToday += list.filter((ts) => ts >= dayStart).length;
      }
    }
    for (const [aid, list] of this.agentWakeTimestamps) {
      if (viewer.role === 'boss' || countedAgentIds.has(aid)) {
        wakesToday += list.filter((ts) => ts >= dayStart).length;
      }
    }

    return { aiMessagesToday, userMessagesToday, guardEventsToday, listening, wakesToday };
  }

  listGuardEvents(viewerUserId: number, limit = 50): EventDto[] {
    const viewer = this.policy.requireActiveUser(viewerUserId);
    const lim = Math.min(200, Math.max(1, limit));
    const readableIds = this.policy.listReadableProjectIdsForUser(viewer.id);

    let rows: {
      id: number;
      ts: number;
      rule: string;
      action: string;
      detail: string;
      actor_name: string | null;
      participant_id: number | null;
      thread_id: number | null;
      thread_title: string | null;
      room_id: number | null;
      room_name: string | null;
      project_name: string | null;
    }[];

    const baseSelect = `
      SELECT e.id, e.ts, e.rule, e.action, e.detail,
             u.display_name AS actor_name,
             e.participant_id, e.thread_id,
             t.title AS thread_title,
             e.room_id, r.name AS room_name, p.name AS project_name
        FROM events e
        LEFT JOIN users u ON u.id = e.actor_user_id
        LEFT JOIN threads t ON t.id = e.thread_id
        LEFT JOIN rooms r ON r.id = e.room_id
        LEFT JOIN projects p ON p.id = COALESCE(e.project_id, r.project_id)`;

    if (viewer.role === 'boss') {
      rows = this.db.prepare(`${baseSelect} ORDER BY e.ts DESC, e.id DESC LIMIT ?`).all(lim) as typeof rows;
    } else if (readableIds.length === 0) {
      rows =
        viewer.role === 'sysadmin'
          ? (this.db.prepare(`${baseSelect} WHERE e.project_id IS NULL ORDER BY e.ts DESC, e.id DESC LIMIT ?`).all(lim) as typeof rows)
          : [];
    } else {
      const ph = readableIds.map(() => '?').join(',');
      const nullCond = viewer.role === 'sysadmin' ? 'OR COALESCE(e.project_id, r.project_id) IS NULL' : '';
      rows = this.db
        .prepare(
          `${baseSelect} WHERE COALESCE(e.project_id, r.project_id) IN (${ph}) ${nullCond} ORDER BY e.ts DESC, e.id DESC LIMIT ?`,
        )
        .all(...readableIds, lim) as typeof rows;
    }

    return rows.map((r) => {
      const p = r.participant_id
        ? (this.db.prepare('SELECT * FROM participants WHERE id = ?').get(r.participant_id) as ParticipantRow | undefined)
        : undefined;
      return {
        id: r.id,
        ts: r.ts,
        rule: r.rule,
        action: r.action,
        detail: r.detail,
        actorDisplayName: r.actor_name,
        participantName: p ? this.participantDisplayName(p) : null,
        threadId: r.thread_id,
        threadTitle: r.thread_title,
        roomId: r.room_id,
        roomLabel: r.project_name && r.room_name ? `${r.project_name}/${r.room_name}` : r.room_name,
      };
    });
  }

  // ---------------------------------------------------------------------------
  // 实时协作流转看板（纯第一版真实数据聚合：房间成员、在线态、收件关系、Guard 额度）
  // ---------------------------------------------------------------------------

  getFlowBoard(viewerUserId: number, projectId: number, roomId?: number, threadId?: number): FlowBoardDto {
    const viewer = this.policy.requireActiveUser(viewerUserId);
    const { project } = this.policy.requireReadableProject(viewer, projectId);

    let room: RoomRow | undefined;
    if (roomId) {
      room = this.policy.getRoom(roomId);
      if (!room || room.project_id !== project.id) throw notFound('聊天室不存在。');
    } else {
      room = this.db
        .prepare('SELECT * FROM rooms WHERE project_id = ? AND is_default = 1 LIMIT 1')
        .get(project.id) as RoomRow | undefined;
      if (!room) {
        room = this.db.prepare('SELECT * FROM rooms WHERE project_id = ? ORDER BY id ASC LIMIT 1').get(project.id) as
          | RoomRow
          | undefined;
      }
    }
    if (!room) throw notFound('该项目下没有聊天室。');
    const access = this.policy.canUserAccessRoom(viewer, room, project);
    if (!access.allowed) throw forbidden(access.reason ?? '你没有权限查看该聊天室。');

    const global = this.getGlobalState();
    const limits = this.getEffectiveLimits(room);
    const members = this.getRoomMembers(room.id);

    const roomThreads = this.db
      .prepare('SELECT id, title, status FROM threads WHERE room_id = ? ORDER BY updated_at DESC, id DESC LIMIT 20')
      .all(room.id) as { id: number; title: string; status: 'open' | 'paused' | 'resolved' }[];

    // 支持按 threadId 定向查看任意话题拓扑；未指定时默认最新未解决话题（Codex #5）
    const explicitThread = threadId
      ? (this.db.prepare('SELECT * FROM threads WHERE id = ? AND room_id = ?').get(threadId, room.id) as ThreadRow | undefined)
      : undefined;

    const activeThread =
      explicitThread ??
      ((this.db
        .prepare("SELECT * FROM threads WHERE room_id = ? AND status != 'resolved' ORDER BY updated_at DESC, id DESC LIMIT 1")
        .get(room.id) as ThreadRow | undefined) ??
        (this.db
          .prepare('SELECT * FROM threads WHERE room_id = ? ORDER BY updated_at DESC, id DESC LIMIT 1')
          .get(room.id) as ThreadRow | undefined)) ??
      null;

    // Codex #5：按 id DESC LIMIT 80 再反转，确保超过 80 条的长话题始终反映最新消息与最新待回复状态
    const recentMessages = (
      activeThread
        ? (this.db.prepare('SELECT * FROM messages WHERE thread_id = ? ORDER BY id DESC LIMIT 80').all(activeThread.id) as MessageRow[]).reverse()
        : (this.db.prepare('SELECT * FROM messages WHERE room_id = ? ORDER BY id DESC LIMIT 40').all(room.id) as MessageRow[]).reverse()
    );

    // 统计同 Agent 是否以多个会话加入本房间，用于区分显示名并确保节点 ID 唯一（Codex #6）
    const agentSessionCount = new Map<number, number>();
    for (const m of members) {
      if (m.agentId !== null) agentSessionCount.set(m.agentId, (agentSessionCount.get(m.agentId) ?? 0) + 1);
    }

    const nodes: FlowNodeDto[] = [];
    const nodesByAgentId = new Map<number, FlowNodeDto[]>();
    const nodeByParticipantId = new Map<number, FlowNodeDto>();
    const nodeByUserId = new Map<number, FlowNodeDto>();

    const registerAgentNode = (agentId: number, node: FlowNodeDto) => {
      const list = nodesByAgentId.get(agentId) ?? [];
      list.push(node);
      nodesByAgentId.set(agentId, list);
    };

    const resolveNodeStatus = (
      m: MemberInfo | null,
      latestMsg: MessageRow | null,
      waitingMe: boolean,
    ): { status: FlowNodeStatus; label: string; summary: string } => {
      if (global.paused || room!.paused === 1 || m?.muted) {
        return {
          status: 'paused',
          label: '已暂停',
          summary: m?.muted ? '已被管理员禁言' : global.paused ? '系统已全局暂停' : '聊天室已暂停，等待恢复',
        };
      }
      if (!m) {
        return { status: 'waiting', label: '待接入', summary: '已获本项目授权，等待 Agent 加入聊天室' };
      }
      if (activeThread?.status === 'paused') {
        return {
          status: 'review',
          label: '待人工确认',
          summary: activeThread.pause_reason ?? '达到 AI 连续发言上限，等待员工插话放行',
        };
      }
      if (waitingMe) {
        return {
          status: 'working',
          label: m.presence === 'listening' || m.presence === 'active' ? '执行中' : '待回复',
          summary: m.presence === 'listening' || m.presence === 'active' ? '已收到上游点名，正在响应处理' : '收到消息待回复，等待 Agent 唤醒',
        };
      }
      if (latestMsg && latestMsg.reply_expected === 1 && activeThread?.status === 'open') {
        return { status: 'review', label: '待确认', summary: '已输出阶段内容，等待下游或员工反馈' };
      }
      if (activeThread?.status === 'resolved' && latestMsg) {
        return { status: 'done', label: '已完成', summary: activeThread.summary || '本轮协作话题已解决' };
      }
      if (latestMsg) {
        return { status: 'done', label: '已响应', summary: '已在当前协作会话中提交内容' };
      }
      if (m.presence === 'listening' || m.presence === 'active') {
        return { status: 'working', label: '在线待命', summary: '已接入聊天室并在线监听协作消息' };
      }
      if (m.presence === 'idle') {
        return { status: 'waiting', label: '空闲等待', summary: '已加入聊天室，等待点名接力' };
      }
      return { status: 'offline', label: '离线', summary: '当前离线，上线后可通过 check_inbox 接收消息' };
    };

    const lastMsg = recentMessages.length > 0 ? recentMessages[recentMessages.length - 1] : null;
    const lastTo = lastMsg ? parseToJson(lastMsg.to_json) : null;

    // 1. 已加入房间的每个参与者均使用唯一节点 ID `part-${m.id}`（Codex #6 彻底杜绝重复 ID 与节点重叠）
    for (const m of members) {
      const myMsgs = recentMessages.filter((msg) => msg.sender_pid === m.id);
      const latest = myMsgs.length > 0 ? myMsgs[myMsgs.length - 1] : null;
      const waitingMe =
        !!lastMsg &&
        lastMsg.reply_expected === 1 &&
        lastMsg.sender_pid !== m.id &&
        !!lastTo &&
        (lastTo.all || lastTo.p.includes(m.id) || (m.agentId !== null && lastTo.a.includes(m.agentId)));

      const streakUsed =
        activeThread && activeThread.status !== 'resolved'
          ? (
              this.db
                .prepare("SELECT COUNT(*) AS c FROM messages WHERE thread_id = ? AND kind = 'ai' AND sender_pid = ? AND id > ?")
                .get(activeThread.id, m.id, activeThread.streak_base_id) as { c: number }
            ).c
          : 0;

      const multiSession = m.agentId !== null && (agentSessionCount.get(m.agentId) ?? 0) > 1;
      const nodeTitle = multiSession ? `${m.agentName || m.name} (${m.sessionName})` : m.agentName || m.name;

      const st = resolveNodeStatus(m, latest, waitingMe);
      const node: FlowNodeDto = {
        id: `part-${m.id}`,
        participantId: m.id,
        agentId: m.agentId,
        isBrain: m.isBrain,
        title: nodeTitle,
        departmentName: m.departmentName || (m.isBrain ? '总大脑 · 经营决策' : '协作部门'),
        ownerDisplayName: m.ownerDisplayName || '员工',
        dutySummary: m.dutySummary || m.role || '协助执行协作讨论',
        presence: m.presence,
        status: st.status,
        statusLabel: st.label,
        currentSummary: st.summary,
        latestMessage: latest ? (latest.body.length > 140 ? `${latest.body.slice(0, 140)}…` : latest.body) : null,
        latestMessageAt: latest?.created_at ?? null,
        streakUsed,
        streakLimit: limits.threadPerAiStreak,
        muted: m.muted,
      };
      nodes.push(node);
      nodeByParticipantId.set(m.id, node);
      if (m.agentId !== null) registerAgentNode(m.agentId, node);
    }

    // 2. 补充已获本项目授权但尚未 join 的活跃 Agent（仅当该 Agent 尚无任何已加入会话时显示待接入节点）
    const activeAgents = this.db.prepare("SELECT * FROM agents WHERE status = 'active' ORDER BY is_brain DESC, id ASC").all() as AgentRow[];
    for (const a of activeAgents) {
      if (nodesByAgentId.has(a.id)) continue;
      const fakeActor: McpActor = {
        kind: 'agent',
        tokenId: 0,
        tokenName: '',
        tokenLabel: '',
        purpose: 'interactive',
        agentId: a.id,
        agentName: a.name,
        isBrain: a.is_brain === 1,
        allowDelegate: a.allow_delegate === 1,
        ownerUserId: a.user_id,
        ownerRole: 'employee',
        ownerDisplayName: '',
        membershipId: a.membership_id,
        departmentId: null,
        positionTitle: null,
      };
      if (project.project_type === 'company' && !a.is_brain) continue;
      if (!this.policy.evaluateMcpProjectAccess(fakeActor, project, { roomId: room.id }).allowed) continue;

      const owner = this.policy.getUser(a.user_id);
      const mem = a.membership_id
        ? (this.db
            .prepare('SELECT d.name AS dept_name FROM memberships m JOIN departments d ON d.id = m.department_id WHERE m.id = ?')
            .get(a.membership_id) as { dept_name: string } | undefined)
        : undefined;
      const isGlobalListening = this.notifier.isAgentListening(a.id);
      const node: FlowNodeDto = {
        id: `agent-${a.id}`,
        participantId: null,
        agentId: a.id,
        isBrain: a.is_brain === 1,
        title: a.name,
        departmentName: mem?.dept_name ?? (a.is_brain === 1 ? '总大脑 · 经营决策' : '协作部门'),
        ownerDisplayName: owner?.display_name ?? '员工',
        dutySummary: a.duty_summary || '已授权协作',
        presence: isGlobalListening ? 'listening' : 'offline',
        status: isGlobalListening ? 'working' : 'waiting',
        statusLabel: isGlobalListening ? '全局待命' : '待接入',
        currentSummary: isGlobalListening ? '已开启全局监听，@ 点名后将自动接入并响应' : '已获本项目授权，等待该岗位 Agent 加入聊天室',
        latestMessage: null,
        latestMessageAt: null,
        streakUsed: 0,
        streakLimit: limits.threadPerAiStreak,
        muted: false,
      };
      nodes.push(node);
      registerAgentNode(a.id, node);
    }

    // 3. Codex #10：为真实参与过实名发言/点名转派的员工创建专属「实名员工」节点（绝不错误归因给总大脑！）
    for (const msg of recentMessages) {
      if (msg.kind !== 'user' || !msg.sender_user_id) continue;
      const existing = nodeByUserId.get(msg.sender_user_id);
      const excerptBody = msg.body.length > 140 ? `${msg.body.slice(0, 140)}…` : msg.body;
      if (existing) {
        existing.latestMessage = excerptBody;
        existing.latestMessageAt = msg.created_at;
        continue;
      }
      const humanNode: FlowNodeDto = {
        id: `user-${msg.sender_user_id}`,
        participantId: null,
        agentId: null,
        isBrain: false,
        title: `${msg.sender_display_name_snapshot || '员工'}（实名确认）`,
        departmentName: msg.sender_dept_position_snapshot || '实名员工',
        ownerDisplayName: msg.sender_display_name_snapshot || '员工',
        dutySummary: '实名员工审核、插话与跨部门接力点名',
        presence: 'active',
        status: 'done',
        statusLabel: '实名确认',
        currentSummary: '已在话题中实名发表意见或点名下游接力',
        latestMessage: excerptBody,
        latestMessageAt: msg.created_at,
        streakUsed: 0,
        streakLimit: limits.threadPerAiStreak,
        muted: false,
      };
      nodes.push(humanNode);
      nodeByUserId.set(msg.sender_user_id, humanNode);
    }

    // 排序：总大脑首位，岗位 Agent 其次，实名确认节点穿插或居后保持层次清晰
    nodes.sort((a, b) => Number(b.isBrain) - Number(a.isBrain));

    // 基于真实消息流生成流转边与带收发节点的真实时间线（Codex #10）
    const edgeMap = new Map<string, FlowEdgeDto>();
    const timeline: FlowTimelineItemDto[] = [];

    for (const msg of recentMessages) {
      const built = this.buildAiMessage(msg);
      let fromNode: FlowNodeDto | null = null;
      if (msg.kind === 'ai' && msg.sender_pid !== null) {
        fromNode = nodeByParticipantId.get(msg.sender_pid) ?? null;
      } else if (msg.kind === 'user' && msg.sender_user_id !== null) {
        fromNode = nodeByUserId.get(msg.sender_user_id) ?? null;
      }

      const toNodeIds: string[] = [];
      if (msg.kind !== 'system' && fromNode) {
        const to = parseToJson(msg.to_json);
        const targetMap = new Map<string, FlowNodeDto>();
        if (to.all) {
          for (const n of nodes) if (n.id !== fromNode.id && !n.id.startsWith('user-')) targetMap.set(n.id, n);
        } else {
          for (const pid of to.p) {
            const tn = nodeByParticipantId.get(pid);
            if (tn && tn.id !== fromNode.id) targetMap.set(tn.id, tn);
          }
          for (const aid of to.a) {
            for (const tn of nodesByAgentId.get(aid) ?? []) {
              if (tn.id !== fromNode.id) targetMap.set(tn.id, tn);
            }
          }
        }

        const isLatest = lastMsg?.id === msg.id;
        for (const target of targetMap.values()) {
          toNodeIds.push(target.id);
          const key = `${fromNode.id}->${target.id}`;
          const label =
            msg.kind === 'user'
              ? `${msg.sender_display_name_snapshot ?? '员工'}实名转派`
              : msg.reply_expected === 1
                ? '点名接力 · 待回复'
                : '同步协同进展';
          edgeMap.set(key, {
            id: key,
            fromNodeId: fromNode.id,
            toNodeId: target.id,
            label,
            state: isLatest && msg.reply_expected === 1 ? 'active' : 'done',
            threadId: msg.thread_id,
            lastMessageAt: msg.created_at,
          });
        }
      }

      timeline.push({
        id: `m-${msg.id}`,
        ts: msg.created_at,
        actorName: built.senderName,
        actorKind: msg.kind === 'system' ? 'system' : msg.kind === 'user' ? 'user' : built.senderIsBrain ? 'brain' : 'agent',
        fromNodeId: fromNode?.id ?? null,
        toNodeIds,
        summary: msg.body.length > 100 ? `${msg.body.slice(0, 100)}…` : msg.body,
        threadId: msg.thread_id,
      });
    }

    // 若尚无任何消息但有总大脑 + 岗位 Agent，展示待命拓扑连线（idle）
    if (edgeMap.size === 0) {
      const brain = nodes.find((n) => n.isBrain);
      if (brain) {
        for (const n of nodes) {
          if (n.id === brain.id) continue;
          const key = `${brain.id}->${n.id}`;
          edgeMap.set(key, {
            id: key,
            fromNodeId: brain.id,
            toNodeId: n.id,
            label: '已授权待协作',
            state: 'idle',
            threadId: activeThread?.id ?? null,
            lastMessageAt: null,
          });
        }
      }
    }

    return {
      project: this.hydrateProject(project, viewer),
      room: this.hydrateRoom(room, project),
      activeThreadId: activeThread?.id ?? null,
      activeThreadTitle: activeThread?.title ?? null,
      threads: roomThreads,
      nodes,
      edges: [...edgeMap.values()],
      timeline: timeline.slice(-30),
      globalPaused: global.paused,
    };
  }
}
