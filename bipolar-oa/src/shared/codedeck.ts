/**
 * Bipolar OA ↔ CodeDeck 云端工作台对接前后端共享类型契约。
 */

export type CodeDeckConnectionMode = 'platform' | 'direct';
export type CodeDeckConnectionStatus = 'active' | 'disconnected' | 'error';
export type CodeDeckSandboxMode = 'auto' | 'strict' | 'off';
export type CodeDeckProviderId = 'claude' | 'codex' | 'cursor' | 'opencode' | 'antigravity';
export type CodeDeckSharedAccessMode = 'ro' | 'rw';

export interface CodeDeckConnectionDto {
  id: number;
  name: string;
  mode: CodeDeckConnectionMode;
  portalBaseUrl: string | null;
  directInstanceUrl: string | null;
  accountEmail: string | null;
  status: CodeDeckConnectionStatus;
  lastError: string | null;
  lastSyncedAt: number | null;
  instanceCount: number;
  createdByUserId: number;
  createdAt: number;
  updatedAt: number;
}

export interface CodeDeckInstanceDto {
  id: number;
  connectionId: number;
  connectionName: string;
  connectionMode: CodeDeckConnectionMode;
  remoteInstanceId: string;
  name: string;
  baseUrl: string;
  online: boolean;
  version: string | null;
  workspaceScopeSupported: boolean;
  bwrapAvailable: boolean;
  bwrapReason: string | null;
  workspacesRoot: string | null;
  sandboxMode: CodeDeckSandboxMode;
  lastSyncedAt: number | null;
  assignedUserCount: number;
  sharedDirCount: number;
}

export interface CodeDeckRemoteDirectoryDto {
  path: string;
  name: string;
  projectId: string | null;
  customName: string | null;
  isArchived: boolean;
  sessionCount: number;
  /** 若已被本 OA 分配给某员工或部门共享，标记占用信息，防止误重分配 */
  assignedTo?: {
    kind: 'user' | 'department';
    label: string;
  } | null;
}

export interface CodeDeckUserWorkspaceDto {
  id: number;
  userId: number;
  username: string;
  userDisplayName: string;
  userStatus: 'active' | 'disabled';
  instanceId: number;
  instanceName: string;
  instanceBaseUrl: string;
  instanceOnline: boolean;
  workspaceScopeSupported: boolean;
  bwrapAvailable: boolean;
  directoryPath: string;
  label: string;
  allowedProviders: CodeDeckProviderId[];
  allowTerminal: boolean;
  allowCreateProject: boolean;
  status: 'active' | 'revoked';
  createdAt: number;
  updatedAt: number;
  revokedAt: number | null;
}

export interface CodeDeckDeptSharedDirDto {
  id: number;
  departmentId: number;
  departmentName: string;
  departmentStatus: 'active' | 'disabled';
  instanceId: number;
  instanceName: string;
  directoryPath: string;
  label: string;
  accessMode: CodeDeckSharedAccessMode;
  status: 'active' | 'revoked';
  createdAt: number;
  updatedAt: number;
  revokedAt: number | null;
}

export interface MyCodeDeckWorkspaceRootDto {
  path: string;
  label: string;
  kind: 'personal' | 'department_shared';
  mode: 'ro' | 'rw';
  departmentId?: number | null;
  departmentName?: string | null;
}

export interface MyCodeDeckWorkspaceDto {
  id: number;
  instanceId: number;
  instanceName: string;
  instanceBaseUrl: string;
  instanceOnline: boolean;
  workspaceScopeSupported: boolean;
  bwrapAvailable: boolean;
  bwrapReason: string | null;
  sandboxMode: CodeDeckSandboxMode;
  directoryPath: string;
  label: string;
  allowedProviders: CodeDeckProviderId[];
  allowTerminal: boolean;
  allowCreateProject: boolean;
  sharedDirs: MyCodeDeckWorkspaceRootDto[];
}

export interface CodeDeckLaunchResponseDto {
  workspaceId: number;
  launchUrl: string;
  expectedMemberHash: string;
  instanceOrigin: string;
  instanceName: string;
  bwrapAvailable: boolean;
  bwrapReason: string | null;
  roots: MyCodeDeckWorkspaceRootDto[];
}

export interface CodeDeckOAuthStartResponseDto {
  authorizeUrl: string;
  pairCode: string;
  state: string;
  expiresAt: number;
}
