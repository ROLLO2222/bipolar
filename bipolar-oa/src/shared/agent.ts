/**
 * M03 Agent 身份与令牌共享类型定义。
 */
import type { EntityStatus } from './org.js';

export type Presence = 'listening' | 'active' | 'idle' | 'offline';
export type TokenPurpose = 'interactive' | 'duty';

export const PRESENCE_LABEL: Record<Presence, string> = {
  listening: '监听中',
  active: '活跃',
  idle: '空闲',
  offline: '离线',
};

export interface AgentTokenDto {
  id: number;
  /** 全局不可复用技术名 */
  name: string;
  /** 可自由编辑的显示名（如“林知夏的 MacBook”） */
  label: string;
  agentId: number | null;
  purpose: TokenPurpose;
  isLegacy: boolean;
  createdAt: number;
  revokedAt: number | null;
  lastSeenAt: number | null;
  participantCount: number;
}

export interface AgentDto {
  id: number;
  userId: number;
  ownerDisplayName: string;
  ownerUsername: string;
  ownerRole: 'boss' | 'sysadmin' | 'employee';
  ownerStatus: EntityStatus;
  membershipId: number | null;
  departmentId: number | null;
  departmentName: string | null;
  departmentStatus: EntityStatus | null;
  positionTitle: string | null;
  name: string;
  /** 第一版基础职责说明（最多 200 字） */
  dutySummary: string;
  isBrain: boolean;
  allowDelegate: boolean;
  status: EntityStatus;
  presence: Presence;
  activeTokenCount: number;
  lastSeenAt: number | null;
  tokens: AgentTokenDto[];
  version: number;
  createdAt: number;
  updatedAt: number;
}

export interface TokenCreatedDto {
  tokenRecord: AgentTokenDto;
  /** 仅在本次响应返回一次的明文 Bearer 令牌 */
  token: string;
}
