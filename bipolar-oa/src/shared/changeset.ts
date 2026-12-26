/**
 * M06 AI 代办与确认中心、M09 总大脑变更单共享类型定义。
 */

export type ChangeSetTier = 'direct' | 'confirm' | 'rejected';
export type ChangeSetStatus =
  | 'executed'
  | 'pending'
  | 'partially_executed'
  | 'approved'
  | 'rejected'
  | 'expired'
  | 'failed';

export type ChangeSetOp =
  | 'create_department'
  | 'update_department'
  | 'disable_department'
  | 'enable_department'
  | 'create_user'
  | 'update_user_profile'
  | 'update_user_role'
  | 'disable_user'
  | 'enable_user'
  | 'assign_membership'
  | 'update_membership_head'
  | 'end_membership'
  | 'set_membership_scopes'
  | 'create_project'
  | 'update_project'
  | 'create_room'
  | 'update_room'
  | 'grant_project_access'
  | 'revoke_project_access'
  | 'lift_access_deny'
  | 'remove_room_member'
  | 'mute_participant'
  | 'unmute_participant'
  | 'pause_room'
  | 'resume_room'
  | 'set_global_pause'
  | 'update_guard_limits'
  | 'revoke_token'
  | 'disable_agent'
  | 'enable_agent'
  | 'grant_nas_access'
  | 'revoke_nas_access';

export interface ChangeSetRef {
  $ref: {
    fromItem: string;
    output: 'departmentId' | 'userId' | 'membershipId' | 'projectId' | 'defaultRoomId' | 'roomId' | 'agentId';
  };
}

export interface ChangeSetItemInput {
  itemId: string;
  op: ChangeSetOp;
  params: Record<string, unknown>;
}

export interface ChangeSetItemDto {
  itemId: string;
  op: ChangeSetOp;
  tier: ChangeSetTier;
  highRisk: boolean;
  /** 由服务端独立生成的不可篡改中文变更说明 */
  serverSummary: string;
  paramsPreview: Record<string, unknown>;
  status: 'pending' | 'executed' | 'rejected' | 'failed';
  outputIds?: Record<string, number>;
  error?: string;
}

export interface ChangeSetDto {
  id: number;
  code: string;
  title: string;
  proposerAgentId: number;
  proposerAgentName: string;
  proposerIsBrain: boolean;
  ownerUserId: number;
  ownerDisplayName: string;
  approverUserId: number | null;
  approverRole: 'owner' | 'boss';
  status: ChangeSetStatus;
  hasHighRisk: boolean;
  items: ChangeSetItemDto[];
  confirmedByUserId: number | null;
  confirmedByDisplayName: string | null;
  confirmedAt: number | null;
  rejectReason: string | null;
  expiresAt: number;
  createdAt: number;
  updatedAt: number;
}

export interface CreatedUserSecretDto {
  userId: number;
  username: string;
  displayName: string;
  /** 仅本次响应展示一次的随机初始密码，绝不入库明文、绝不返回给 AI */
  initialPassword: string;
}

export interface ChangeSetApproveResultDto {
  changeSet: ChangeSetDto;
  /** 若包含建账号项，在批准成功的本次响应中一次性返回明文初始密码 */
  createdUserSecrets: CreatedUserSecretDto[];
}
