/**
 * 统一请求主体（Actor）与数据库底层行结构定义。
 * 所有入口（Web REST、SSE、MCP、/listen）在进入核心业务层之前，
 * 都必须先解析为强类型的 Actor，杜绝隐式身份或空用户回退。
 */
import type { EntityStatus, GrantLevel, MembershipStatus, ScopeDimension, UserRole } from '../../shared/org.js';
import type { ProjectAccessMode, ProjectType, ThreadStatus } from '../../shared/chat.js';
import type { TokenPurpose } from '../../shared/agent.js';

export interface UserRow {
  id: number;
  username: string;
  display_name: string;
  password_hash: string;
  role: UserRole;
  status: EntityStatus;
  must_change_password: number;
  is_builtin_admin: number;
  version: number;
  created_at: number;
  updated_at: number;
  disabled_at: number | null;
}

export interface DepartmentRow {
  id: number;
  name: string;
  description: string;
  status: EntityStatus;
  version: number;
  created_at: number;
  updated_at: number;
  disabled_at: number | null;
}

export interface MembershipRow {
  id: number;
  user_id: number;
  department_id: number;
  position_title: string;
  is_dept_head: number;
  status: MembershipStatus;
  started_at: number;
  ended_at: number | null;
  created_at: number;
}

export interface MembershipScopeRow {
  id: number;
  membership_id: number;
  dimension: ScopeDimension;
  value: string;
  created_at: number;
}

export interface AgentRow {
  id: number;
  user_id: number;
  membership_id: number | null;
  name: string;
  duty_summary: string;
  is_brain: number;
  allow_delegate: number;
  status: EntityStatus;
  version: number;
  created_at: number;
  updated_at: number;
}

export interface MachineRow {
  id: number;
  name: string;
  label: string;
  token_hash: string;
  agent_id: number | null;
  purpose: TokenPurpose;
  is_legacy: number;
  created_at: number;
  revoked_at: number | null;
  last_seen_at: number | null;
}

export interface ProjectRow {
  id: number;
  slug: string;
  name: string;
  department_id: number | null;
  project_type: ProjectType;
  access_mode: ProjectAccessMode;
  is_sensitive: number;
  is_legacy: number;
  version: number;
  created_at: number;
  archived_at: number | null;
}

export interface RoomRow {
  id: number;
  project_id: number;
  name: string;
  is_default: number;
  created_at: number;
  archived_at: number | null;
  paused: number;
  pause_reason: string | null;
  paused_at: number | null;
  budget_reset_at: number;
  limits_json: string;
}

export interface ParticipantRow {
  id: number;
  machine_id: number;
  agent_id: number | null;
  project_id: number;
  session_name: string;
  role: string;
  created_at: number;
  last_seen_at: number | null;
  muted: number;
  current_room_id: number | null;
  idle_ms: number;
  last_wait_end_at: number | null;
  listen_key: string | null;
  listen_token_id: number | null;
  listen_key_expires_at: number | null;
  wake_cursor: number;
}

export interface ThreadRow {
  id: number;
  room_id: number;
  title: string;
  creator_pid: number | null;
  creator_user_id: number | null;
  creator_display_name_snapshot: string | null;
  status: ThreadStatus;
  pause_reason: string | null;
  ai_streak: number;
  streak_base_id: number;
  audience_all: number;
  summary: string | null;
  resolved_at: number | null;
  resolved_by: string | null;
  created_at: number;
  updated_at: number;
  last_message_id: number | null;
}

export interface MessageRow {
  id: number;
  thread_id: number;
  room_id: number;
  kind: 'ai' | 'user' | 'system';
  subtype: string | null;
  sender_pid: number | null;
  sender_user_id: number | null;
  sender_display_name_snapshot: string | null;
  sender_dept_position_snapshot: string | null;
  body: string;
  norm_body: string | null;
  reply_expected: number;
  to_json: string;
  created_at: number;
}

export interface AccessGrantRow {
  id: number;
  resource_type: 'project' | 'tool' | 'dataset' | 'dashboard' | 'page';
  resource_id: number;
  subject_type: 'user' | 'membership' | 'department' | 'agent' | 'company';
  subject_id: number;
  grant_level: GrantLevel;
  created_by_user_id: number | null;
  created_at: number;
  revoked_at: number | null;
}

export interface AccessDenyRow {
  id: number;
  resource_type: 'project' | 'room';
  resource_id: number;
  subject_type: 'user' | 'agent';
  subject_id: number;
  reason: string;
  created_by_user_id: number | null;
  created_at: number;
  lifted_at: number | null;
}

export interface ChangeSetRow {
  id: number;
  code: string;
  idempotency_key: string | null;
  confirm_token_hash: string;
  proposer_agent_id: number;
  proposer_token_id: number;
  owner_user_id: number;
  approver_user_id: number | null;
  approver_role: 'owner' | 'boss';
  title: string;
  status: 'executed' | 'pending' | 'approving' | 'partially_executed' | 'approved' | 'rejected' | 'expired' | 'failed';
  items_json: string;
  has_high_risk: number;
  confirmed_by_user_id: number | null;
  confirmed_at: number | null;
  reject_reason: string | null;
  expires_at: number;
  created_at: number;
  updated_at: number;
}

export interface UserActor {
  kind: 'user';
  userId: number;
  username: string;
  displayName: string;
  role: UserRole;
  isBuiltinAdmin: boolean;
  mustChangePassword: boolean;
}

export interface AgentActor {
  kind: 'agent';
  tokenId: number;
  tokenName: string;
  tokenLabel: string;
  purpose: TokenPurpose;
  agentId: number;
  agentName: string;
  isBrain: boolean;
  allowDelegate: boolean;
  ownerUserId: number;
  ownerRole: UserRole;
  ownerDisplayName: string;
  membershipId: number | null;
  departmentId: number | null;
  positionTitle: string | null;
}

export interface LegacyTokenActor {
  kind: 'legacy_token';
  tokenId: number;
  tokenName: string;
}

export interface SystemActor {
  kind: 'system';
  label: string;
}

export type Actor = UserActor | AgentActor | LegacyTokenActor | SystemActor;
export type McpActor = AgentActor | LegacyTokenActor;

export interface AuditContext {
  changeSetId?: number | null;
  confirmedByUserId?: number | null;
  confirmedAt?: number | null;
  confirmMethod?: 'web_direct' | 'confirm_link' | 'agent_direct' | null;
  actingAgentId?: number | null;
}

export function userRowToActor(row: UserRow): UserActor {
  return {
    kind: 'user',
    userId: row.id,
    username: row.username,
    displayName: row.display_name,
    role: row.role,
    isBuiltinAdmin: row.is_builtin_admin === 1,
    mustChangePassword: row.must_change_password === 1,
  };
}
