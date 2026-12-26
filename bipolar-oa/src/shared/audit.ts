/**
 * M14 操作审计与 M15 系统设置共享类型定义。
 */
import type { UserDto } from './org.js';

export interface AuditLogDto {
  id: number;
  ts: number;
  actorType: 'user' | 'agent' | 'legacy_token' | 'system';
  actorUserId: number | null;
  actorUserDisplayName: string | null;
  actorAgentId: number | null;
  actorAgentName: string | null;
  action: string;
  targetType: string;
  targetId: string | null;
  projectId: number | null;
  departmentId: number | null;
  beforeJson: string | null;
  afterJson: string | null;
  changeSetId: number | null;
  confirmedByUserId: number | null;
  confirmedByDisplayName: string | null;
  confirmedAt: number | null;
  confirmMethod: 'web_direct' | 'confirm_link' | 'agent_direct' | null;
  detail: string;
}

export interface BrandConfigDto {
  name: string;
  subtitle: string;
}

export interface SystemHealthDto {
  ok: boolean;
  version: string;
  uptimeSec: number;
  schemaVersion: number;
  publicUrl: string;
  httpsReady: boolean;
  trustProxy: boolean;
  waitMaxSeconds: number;
  builtinAdminActive: boolean;
  activeBossCount: number;
  canDisableBuiltinAdmin: boolean;
  brand: BrandConfigDto;
  backupHint: string;
  lastBackupAt: number | null;
  lastBackupPath: string | null;
}

export interface SessionInfo {
  loggedIn: boolean;
  user: UserDto | null;
  publicUrl: string;
  waitMaxSeconds: number;
  roomOverridable: string[];
  brand: BrandConfigDto;
  /** 当前后端 CSP frame-src 已放行的 CodeDeck 实例 Origin 列表（供前端检测是否需刷新文档生效新 CSP） */
  allowedFrameOrigins?: string[];
}
