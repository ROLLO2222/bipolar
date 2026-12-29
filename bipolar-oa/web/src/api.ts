/**
 * 前端 API 统一封装与 SSE 实时事件流连接器。
 * 绝不在 localStorage 存任何明文密码或令牌。
 */
import type {
  AgentDto,
  AgentTokenDto,
  AuditLogDto,
  BrandConfigDto,
  ChangeEventDto,
  ChangeSetApproveResultDto,
  ChangeSetDto,
  CodeDeckConnectionDto,
  CodeDeckDeptSharedDirDto,
  CodeDeckInstanceDto,
  CodeDeckLaunchResponseDto,
  CodeDeckOAuthStartResponseDto,
  CodeDeckProviderId,
  CodeDeckRemoteDirectoryDto,
  CodeDeckSandboxMode,
  CodeDeckSharedAccessMode,
  CodeDeckUserWorkspaceDto,
  DepartmentDto,
  DownloadsCatalogDto,
  EffectiveProjectPermissionDto,
  EventDto,
  FlowBoardDto,
  GlobalStateDto,
  GrantLevel,
  GrantSubjectType,
  LimitsDto,
  MembershipDto,
  MyCodeDeckWorkspaceDto,
  NasAccessDenyDto,
  NasAccessGrantDto,
  NasAccessLevel,
  NasBatchMountItemInput,
  NasBatchMountsResponseDto,
  NasBatchSpaceItemInput,
  NasBatchSpacesResponseDto,
  NasDenySubjectType,
  NasDirListingDto,
  NasDiscoverMountsResponseDto,
  NasDocxPreviewDto,
  NasEffectivePermissionDto,
  NasGrantSubjectType,
  NasMountBrowseDto,
  NasMountDto,
  NasProtocol,
  NasSpaceDto,
  NasSpaceType,
  NasStatusDto,
  NasTextPreviewDto,
  NasUploadChunkResponseDto,
  NasUploadCompleteResponseDto,
  NasUploadInitResponseDto,
  NasXlsxPreviewDto,
  OverviewDto,
  ProjectAccessMode,
  ProjectDenyDto,
  ProjectDto,
  ProjectGrantDto,
  ProjectType,
  RoomDetailDto,
  RoomDto,
  ScopeDimension,
  SessionInfo,
  StatsDto,
  SystemHealthDto,
  ThreadDetailDto,
  ThreadSummaryDto,
  TokenCreatedDto,
  TokenPurpose,
  UserDto,
  UserRole,
} from '../../src/shared/api.js';

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly code?: string,
    public readonly advice?: string,
  ) {
    super(message);
  }
}

export interface NasUploadProgress {
  loadedBytes: number;
  totalBytes: number;
  percent: number;
  speedBytesPerSec: number;
  resumed: boolean;
  chunked: boolean;
}

export interface NasUploadOptions {
  onProgress?: (p: NasUploadProgress) => void;
  signal?: AbortSignal;
  chunkThresholdBytes?: number;
  chunkSizeBytes?: number;
  /** 主动 signal.abort() 时是否通知服务端清理 .part 临时分片（默认 true；网络故障不会触发清理） */
  abortOnCancel?: boolean;
  /** 取消时动态判定是否请求服务端清理 .part（优先级高于 abortOnCancel，可用于区分主动取消与切页卸载） */
  shouldAbortServer?: () => boolean;
}

const DEFAULT_CHUNK_THRESHOLD_BYTES = 16 * 1024 * 1024;
const DEFAULT_CHUNK_SIZE_BYTES = 32 * 1024 * 1024;
const CHUNK_RETRY_DELAYS_MS = [800, 1600, 3200] as const;

function createUploadAbortedError(): ApiError {
  const err = new ApiError(0, '已取消上传', 'ABORTED');
  err.name = 'AbortError';
  return err;
}

export function isUploadAbortedError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err.name === 'AbortError') return true;
  return err instanceof ApiError && err.code === 'ABORTED';
}

function parseJsonSafe(text: string): any {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(createUploadAbortedError());
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      window.clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      reject(createUploadAbortedError());
    };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

function isRetryableChunkError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted || isUploadAbortedError(err)) return false;
  if (!(err instanceof ApiError)) return false;
  // 仅对网络中断（status 0）或服务端 5xx 临时错误进行自动重试
  return err.status === 0 || (err.status >= 500 && err.status < 600);
}

function xhrSendBinary<T>(opts: {
  method: 'POST' | 'PUT';
  url: string;
  body: Blob;
  signal?: AbortSignal;
  onUploadProgress?: (loaded: number, total: number) => void;
  fallbackError?: (status: number) => string;
}): Promise<T> {
  if (opts.signal?.aborted) {
    return Promise.reject(createUploadAbortedError());
  }
  return new Promise<T>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let settled = false;

    const cleanup = () => {
      if (opts.signal) {
        opts.signal.removeEventListener('abort', onAbort);
      }
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onAbort = () => {
      xhr.abort();
      fail(createUploadAbortedError());
    };

    xhr.open(opts.method, opts.url, true);
    xhr.withCredentials = true;
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');

    if (opts.onUploadProgress) {
      xhr.upload.onprogress = (ev) => {
        const total = ev.lengthComputable && ev.total > 0 ? ev.total : opts.body.size;
        opts.onUploadProgress?.(ev.loaded, total);
      };
    }

    xhr.onload = () => {
      if (settled) return;
      settled = true;
      cleanup();
      const parsed = parseJsonSafe(xhr.responseText);
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(parsed as T);
        return;
      }
      const fallback = opts.fallbackError
        ? opts.fallbackError(xhr.status)
        : xhr.status === 413
          ? '文件体积超出服务端允许的单文件上传上限（413）。'
          : `上传失败（HTTP ${xhr.status}）`;
      reject(new ApiError(xhr.status, parsed?.error || fallback, parsed?.code, parsed?.advice));
    };

    xhr.onerror = () => {
      fail(new ApiError(0, '网络连接中断，上传未完成。', 'NETWORK_ERROR'));
    };

    xhr.onabort = () => {
      fail(createUploadAbortedError());
    };

    if (opts.signal) {
      opts.signal.addEventListener('abort', onAbort, { once: true });
    }
    xhr.send(opts.body);
  });
}

/** 创建上传速率平滑采样器（仅基于本次会话实际新传字节计算，避免断点续传虚高） */
function createSpeedTracker(initialLoadedBytes: number) {
  const startTime = performance.now();
  let lastTime = startTime;
  let lastLoaded = initialLoadedBytes;
  let smoothedSpeed = 0;

  return (currentLoadedBytes: number): number => {
    const now = performance.now();
    const dtSec = (now - lastTime) / 1000;
    const deltaBytes = Math.max(0, currentLoadedBytes - lastLoaded);
    if (dtSec >= 0.2 && deltaBytes > 0) {
      const instant = deltaBytes / dtSec;
      smoothedSpeed = smoothedSpeed > 0 ? smoothedSpeed * 0.65 + instant * 0.35 : instant;
      lastTime = now;
      lastLoaded = currentLoadedBytes;
    } else if (smoothedSpeed <= 0) {
      const totalElapsedSec = (now - startTime) / 1000;
      const totalNewBytes = Math.max(0, currentLoadedBytes - initialLoadedBytes);
      if (totalElapsedSec > 0.1 && totalNewBytes > 0) {
        smoothedSpeed = totalNewBytes / totalElapsedSec;
      }
    }
    return smoothedSpeed;
  };
}

function calcPercent(loaded: number, total: number): number {
  if (total <= 0) return 100;
  return Math.max(0, Math.min(100, Math.round((loaded / total) * 1000) / 10));
}

async function request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const res = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal,
  });
  const text = await res.text();
  const parsed = parseJsonSafe(text);
  if (!res.ok) {
    throw new ApiError(res.status, parsed?.error || `请求失败（HTTP ${res.status}）`, parsed?.code, parsed?.advice);
  }
  return parsed as T;
}

export const api = {
  // P01 / P02
  session: () => request<SessionInfo>('GET', '/api/session'),
  login: (username: string, password: string) =>
    request<{ user: UserDto; mustChangePassword: boolean }>('POST', '/api/login', { username, password }),
  logout: () => request<{ ok: boolean }>('POST', '/api/logout'),
  changePassword: (oldPassword: string, newPassword: string) =>
    request<{ user: UserDto }>('POST', '/api/me/password', { oldPassword, newPassword }),
  myPermissions: () =>
    request<{
      user: UserDto;
      permissions: EffectiveProjectPermissionDto[];
      nasPermissions?: NasEffectivePermissionDto[];
    }>('GET', '/api/me/permissions'),

  // P03 / P04 / P05 / P06 / P07 + 流转看板
  overview: (includeArchived = false) =>
    request<OverviewDto>('GET', `/api/overview${includeArchived ? '?archived=1' : ''}`),
  stats: () => request<StatsDto>('GET', '/api/stats'),
  listProjects: () => request<{ projects: ProjectDto[] }>('GET', '/api/projects'),
  createProject: (body: {
    slug: string;
    name: string;
    projectType?: ProjectType;
    departmentId?: number | null;
    accessMode?: ProjectAccessMode;
    isSensitive?: boolean;
  }) => request<{ project: ProjectDto; defaultRoomId: number }>('POST', '/api/projects', body),
  updateProject: (
    id: number,
    body: {
      name?: string;
      projectType?: ProjectType;
      departmentId?: number | null;
      accessMode?: ProjectAccessMode;
      isSensitive?: boolean;
      archived?: boolean;
    },
  ) => request<{ project: ProjectDto }>('PATCH', `/api/projects/${id}`, body),
  projectGrants: (id: number) =>
    request<{ grants: ProjectGrantDto[]; denies: ProjectDenyDto[] }>('GET', `/api/projects/${id}/grants`),
  grantProjectAccess: (
    projectId: number,
    body: { subjectType: GrantSubjectType; subjectId: number; grantLevel?: GrantLevel },
  ) => request<{ grant: ProjectGrantDto }>('POST', `/api/projects/${projectId}/grants`, body),
  revokeGrant: (grantId: number) => request<{ ok: boolean }>('DELETE', `/api/grants/${grantId}`),
  addDeny: (body: {
    resourceType: 'project' | 'room';
    resourceId: number;
    subjectType: 'user' | 'agent';
    subjectId: number;
    reason?: string;
  }) => request<{ deny: ProjectDenyDto }>('POST', '/api/denies', body),
  liftDeny: (denyId: number) => request<{ ok: boolean }>('POST', `/api/denies/${denyId}/lift`),
  flowBoard: (projectId: number, roomId?: number, threadId?: number) => {
    const qs = new URLSearchParams();
    if (roomId) qs.set('roomId', String(roomId));
    if (threadId) qs.set('threadId', String(threadId));
    const q = qs.toString();
    return request<FlowBoardDto>('GET', `/api/projects/${projectId}/flow-board${q ? `?${q}` : ''}`);
  },

  createRoom: (projectId: number, name: string) =>
    request<{ room: RoomDto }>('POST', `/api/projects/${projectId}/rooms`, { name }),
  roomDetail: (roomId: number) => request<RoomDetailDto>('GET', `/api/rooms/${roomId}`),
  updateRoom: (roomId: number, body: { name?: string; archived?: boolean }) =>
    request<{ room: RoomDto }>('PATCH', `/api/rooms/${roomId}`, body),
  pauseRoom: (roomId: number, reason?: string) =>
    request<{ room: RoomDto }>('POST', `/api/rooms/${roomId}/pause`, { reason }),
  resumeRoom: (roomId: number) => request<{ room: RoomDto }>('POST', `/api/rooms/${roomId}/resume`),
  updateRoomLimits: (roomId: number, patch: Record<string, unknown>) =>
    request<{ effective: LimitsDto; overrides: Partial<LimitsDto>; global: LimitsDto }>(
      'PATCH',
      `/api/rooms/${roomId}/limits`,
      patch,
    ),
  removeRoomMember: (roomId: number, participantId: number, reason?: string) =>
    request<{ ok: boolean }>('DELETE', `/api/rooms/${roomId}/members/${participantId}`, { reason }),
  muteParticipant: (participantId: number, muted: boolean) =>
    request<{ ok: boolean }>('POST', `/api/participants/${participantId}/mute`, { muted }),
  roomThreads: (roomId: number) => request<{ threads: ThreadSummaryDto[] }>('GET', `/api/rooms/${roomId}/threads`),
  startThread: (roomId: number, body: { title: string; body: string; to: string; replyExpected?: boolean }) =>
    request<ThreadDetailDto>('POST', `/api/rooms/${roomId}/threads`, body),
  threadDetail: (threadId: number) => request<ThreadDetailDto>('GET', `/api/threads/${threadId}`),
  postMessage: (threadId: number, body: { body: string; to?: string; replyExpected?: boolean }) =>
    request<ThreadDetailDto>('POST', `/api/threads/${threadId}/messages`, body),
  continueThread: (threadId: number) => request<ThreadDetailDto>('POST', `/api/threads/${threadId}/continue`),
  pauseThread: (threadId: number, reason?: string) =>
    request<ThreadDetailDto>('POST', `/api/threads/${threadId}/pause`, { reason }),
  resolveThread: (threadId: number, summary?: string) =>
    request<ThreadDetailDto>('POST', `/api/threads/${threadId}/resolve`, { summary }),
  reopenThread: (threadId: number) => request<ThreadDetailDto>('POST', `/api/threads/${threadId}/reopen`),

  // P24 / P25
  listChangeSets: (status?: 'pending' | 'submitted' | 'history') =>
    request<{ changeSets: ChangeSetDto[] }>('GET', `/api/change-sets${status ? `?status=${status}` : ''}`),
  changeSetById: (id: number) => request<{ changeSet: ChangeSetDto }>('GET', `/api/change-sets/${id}`),
  changeSetByToken: (token: string) =>
    request<{ changeSet: ChangeSetDto }>('GET', `/api/change-sets/by-token/${encodeURIComponent(token)}`),
  approveChangeSet: (id: number, method: 'web_direct' | 'confirm_link' = 'web_direct') =>
    request<ChangeSetApproveResultDto>('POST', `/api/change-sets/${id}/approve`, { method }),
  rejectChangeSet: (id: number, reason?: string) =>
    request<{ changeSet: ChangeSetDto }>('POST', `/api/change-sets/${id}/reject`, { reason }),

  // P26 / P31
  myAgents: () => request<{ agents: AgentDto[] }>('GET', '/api/my/agents'),
  agentsOverview: () => request<{ agents: AgentDto[]; legacyTokens: AgentTokenDto[] }>('GET', '/api/agents'),
  createAgent: (body: {
    userId?: number;
    membershipId?: number | null;
    name: string;
    dutySummary?: string;
    isBrain?: boolean;
    allowDelegate?: boolean;
  }) => request<{ agent: AgentDto }>('POST', '/api/agents', body),
  updateAgent: (id: number, body: { name?: string; dutySummary?: string; allowDelegate?: boolean }) =>
    request<{ agent: AgentDto }>('PATCH', `/api/agents/${id}`, body),
  switchBrain: (id: number) => request<{ agent: AgentDto }>('POST', `/api/agents/${id}/switch-brain`),
  disableAgent: (id: number) => request<{ agent: AgentDto }>('POST', `/api/agents/${id}/disable`),
  enableAgent: (id: number) => request<{ agent: AgentDto }>('POST', `/api/agents/${id}/enable`),
  issueToken: (agentId: number, body: { label?: string; purpose?: TokenPurpose }) =>
    request<TokenCreatedDto>('POST', `/api/agents/${agentId}/tokens`, body),
  revokeToken: (tokenId: number) => request<{ tokenRecord: AgentTokenDto }>('POST', `/api/tokens/${tokenId}/revoke`),

  // P27 / P28 / P29
  departments: () => request<{ departments: DepartmentDto[] }>('GET', '/api/departments'),
  createDepartment: (body: { name: string; description?: string }) =>
    request<{ department: DepartmentDto }>('POST', '/api/departments', body),
  updateDepartment: (id: number, body: { name?: string; description?: string }) =>
    request<{ department: DepartmentDto }>('PATCH', `/api/departments/${id}`, body),
  disableDepartment: (id: number) => request<{ department: DepartmentDto }>('POST', `/api/departments/${id}/disable`),
  enableDepartment: (id: number) => request<{ department: DepartmentDto }>('POST', `/api/departments/${id}/enable`),

  users: () => request<{ users: UserDto[] }>('GET', '/api/users'),
  createUser: (body: { username: string; displayName: string; role?: UserRole }) =>
    request<{ user: UserDto; initialPassword: string }>('POST', '/api/users', body),
  updateUser: (id: number, body: { displayName?: string; role?: UserRole }) =>
    request<{ user: UserDto }>('PATCH', `/api/users/${id}`, body),
  disableUser: (id: number) => request<{ user: UserDto }>('POST', `/api/users/${id}/disable`),
  enableUser: (id: number) => request<{ user: UserDto }>('POST', `/api/users/${id}/enable`),
  resetUserPassword: (id: number) =>
    request<{ user: UserDto; initialPassword: string }>('POST', `/api/users/${id}/reset-password`),
  userPermissions: (id: number) =>
    request<{
      user: UserDto;
      permissions: EffectiveProjectPermissionDto[];
      nasPermissions?: NasEffectivePermissionDto[];
    }>('GET', `/api/users/${id}/permissions`),

  assignMembership: (body: { userId: number; departmentId: number; positionTitle: string; isDeptHead?: boolean }) =>
    request<{ membership: MembershipDto }>('POST', '/api/memberships', body),
  updateMembershipHead: (id: number, isDeptHead: boolean) =>
    request<{ membership: MembershipDto }>('PATCH', `/api/memberships/${id}/head`, { isDeptHead }),
  endMembership: (id: number) => request<{ membership: MembershipDto }>('POST', `/api/memberships/${id}/end`),
  setMembershipScopes: (id: number, scopes: { dimension: ScopeDimension; value: string }[]) =>
    request<{ membership: MembershipDto }>('PUT', `/api/memberships/${id}/scopes`, { scopes }),

  // P35 / P36 / P37
  limits: () => request<{ limits: LimitsDto; global: GlobalStateDto }>('GET', '/api/limits'),
  updateLimits: (patch: Partial<LimitsDto> | { reset: true }) =>
    request<{ limits: LimitsDto }>('PATCH', '/api/limits', patch),
  globalPause: (reason?: string) => request<{ global: GlobalStateDto }>('POST', '/api/global/pause', { reason }),
  globalResume: () => request<{ global: GlobalStateDto }>('POST', '/api/global/resume'),
  events: (limit = 60) => request<{ events: EventDto[] }>('GET', `/api/events?limit=${limit}`),
  audit: (
    params: {
      action?: string;
      actorUserId?: number;
      fromTs?: number;
      toTs?: number;
      search?: string;
      onlyAgent?: boolean;
      limit?: number;
      offset?: number;
    } = {},
  ) => {
    const sp = new URLSearchParams();
    if (params.action) sp.set('action', params.action);
    if (params.actorUserId) sp.set('actorUserId', String(params.actorUserId));
    if (params.fromTs) sp.set('fromTs', String(params.fromTs));
    if (params.toTs) sp.set('toTs', String(params.toTs));
    if (params.search) sp.set('search', params.search);
    if (params.onlyAgent) sp.set('onlyAgent', '1');
    if (params.limit) sp.set('limit', String(params.limit));
    if (params.offset) sp.set('offset', String(params.offset));
    return request<{ items: AuditLogDto[]; total: number }>('GET', `/api/audit?${sp.toString()}`);
  },
  systemHealth: () => request<SystemHealthDto>('GET', '/api/system/health'),
  updateBrand: (body: BrandConfigDto) => request<{ brand: BrandConfigDto }>('PATCH', '/api/system/brand', body),
  runBackup: () => request<{ backupPath: string; ts: number }>('POST', '/api/system/backup'),
  disableBuiltinAdmin: () => request<{ user: UserDto }>('POST', '/api/system/disable-builtin-admin'),
  downloads: () => request<DownloadsCatalogDto>('GET', '/api/downloads'),

  // CodeDeck 云端工作台对接（员工 AI 工作台 + 老板/管理员/部门负责人治理）
  codeDeckMyWorkspaces: () => request<{ workspaces: MyCodeDeckWorkspaceDto[] }>('GET', '/api/codedeck/my/workspaces'),
  codeDeckLaunchWorkspace: (id: number) =>
    request<CodeDeckLaunchResponseDto>('POST', `/api/codedeck/my/workspaces/${id}/launch`),
  codeDeckConnections: () => request<{ connections: CodeDeckConnectionDto[] }>('GET', '/api/codedeck/connections'),
  codeDeckStartPlatformOAuth: (body: { name: string; portalBaseUrl: string; manualMode?: boolean }) =>
    request<CodeDeckOAuthStartResponseDto>('POST', '/api/codedeck/connections/platform/start', body),
  codeDeckCompletePlatformOAuth: (body: { state: string; code: string }) =>
    request<{ connection: CodeDeckConnectionDto; instances: CodeDeckInstanceDto[] }>(
      'POST',
      '/api/codedeck/connections/platform/complete',
      body,
    ),
  codeDeckCreateDirectConnection: (body: {
    name: string;
    instanceUrl: string;
    bridgeSecret: string;
    sandboxMode?: CodeDeckSandboxMode;
  }) =>
    request<{ connection: CodeDeckConnectionDto; instance: CodeDeckInstanceDto }>(
      'POST',
      '/api/codedeck/connections/direct',
      body,
    ),
  codeDeckSyncConnection: (id: number) =>
    request<{ connection: CodeDeckConnectionDto; instances: CodeDeckInstanceDto[] }>(
      'POST',
      `/api/codedeck/connections/${id}/sync`,
    ),
  codeDeckDeleteConnection: (id: number) => request<{ ok: true }>('DELETE', `/api/codedeck/connections/${id}`),
  codeDeckInstances: () => request<{ instances: CodeDeckInstanceDto[] }>('GET', '/api/codedeck/instances'),
  codeDeckUpdateInstanceSandbox: (id: number, sandboxMode: CodeDeckSandboxMode) =>
    request<{ instance: CodeDeckInstanceDto }>('PATCH', `/api/codedeck/instances/${id}/sandbox`, { sandboxMode }),
  codeDeckListRemoteDirectories: (instanceId: number) =>
    request<{ workspacesRoot: string | null; directories: CodeDeckRemoteDirectoryDto[] }>(
      'GET',
      `/api/codedeck/instances/${instanceId}/directories`,
    ),
  codeDeckCreateRemoteDirectory: (
    instanceId: number,
    body: { folderName: string; parentSubdir?: '' | 'workspaces' | 'shared'; label?: string },
  ) => request<{ directory: CodeDeckRemoteDirectoryDto }>('POST', `/api/codedeck/instances/${instanceId}/directories`, body),
  codeDeckUserWorkspaces: (params?: { instanceId?: number; includeRevoked?: boolean }) => {
    const sp = new URLSearchParams();
    if (params?.instanceId) sp.set('instanceId', String(params.instanceId));
    if (params?.includeRevoked) sp.set('includeRevoked', '1');
    const q = sp.toString();
    return request<{ workspaces: CodeDeckUserWorkspaceDto[] }>('GET', `/api/codedeck/user-workspaces${q ? `?${q}` : ''}`);
  },
  codeDeckAssignUserWorkspace: (body: {
    userId: number;
    instanceId: number;
    directoryPath: string;
    label?: string;
    allowedProviders?: CodeDeckProviderId[];
    allowTerminal?: boolean;
    allowCreateProject?: boolean;
  }) => request<{ workspace: CodeDeckUserWorkspaceDto }>('POST', '/api/codedeck/user-workspaces', body),
  codeDeckUpdateUserWorkspace: (
    id: number,
    body: {
      directoryPath?: string;
      label?: string;
      allowedProviders?: CodeDeckProviderId[];
      allowTerminal?: boolean;
      allowCreateProject?: boolean;
    },
  ) => request<{ workspace: CodeDeckUserWorkspaceDto }>('PATCH', `/api/codedeck/user-workspaces/${id}`, body),
  codeDeckRevokeUserWorkspace: (id: number) => request<{ ok: true }>('DELETE', `/api/codedeck/user-workspaces/${id}`),
  codeDeckDeptSharedDirs: (params?: { departmentId?: number; instanceId?: number; includeRevoked?: boolean }) => {
    const sp = new URLSearchParams();
    if (params?.departmentId) sp.set('departmentId', String(params.departmentId));
    if (params?.instanceId) sp.set('instanceId', String(params.instanceId));
    if (params?.includeRevoked) sp.set('includeRevoked', '1');
    const q = sp.toString();
    return request<{ sharedDirs: CodeDeckDeptSharedDirDto[] }>('GET', `/api/codedeck/dept-shared-dirs${q ? `?${q}` : ''}`);
  },
  codeDeckCreateDeptSharedDir: (body: {
    departmentId: number;
    instanceId: number;
    directoryPath: string;
    label?: string;
    accessMode?: CodeDeckSharedAccessMode;
  }) => request<{ sharedDir: CodeDeckDeptSharedDirDto }>('POST', '/api/codedeck/dept-shared-dirs', body),
  codeDeckUpdateDeptSharedDir: (
    id: number,
    body: { directoryPath?: string; label?: string; accessMode?: CodeDeckSharedAccessMode },
  ) => request<{ sharedDir: CodeDeckDeptSharedDirDto }>('PATCH', `/api/codedeck/dept-shared-dirs/${id}`, body),
  codeDeckRevokeDeptSharedDir: (id: number) => request<{ ok: true }>('DELETE', `/api/codedeck/dept-shared-dirs/${id}`),
  codeDeckFlushRevocations: () =>
    request<{ attempted: number; succeeded: number }>('POST', '/api/codedeck/revocations/flush'),

  // NAS 文件权限网关（挂载卷 / 动态目录空间 / 授权与拒绝 / 文件浏览预览上传下载）
  nasStatus: () => request<NasStatusDto>('GET', '/api/nas/status'),
  nasListMounts: () => request<{ mounts: NasMountDto[] }>('GET', '/api/nas/mounts'),
  nasDiscoverMounts: () => request<NasDiscoverMountsResponseDto>('GET', '/api/nas/mounts/discover'),
  nasBatchCreateMounts: (items: NasBatchMountItemInput[]) =>
    request<NasBatchMountsResponseDto>('POST', '/api/nas/mounts/batch', { items }),
  nasCreateMount: (input: {
    name: string;
    rootPath: string;
    protocol?: NasProtocol;
    nasHost?: string;
    shareName?: string;
  }) => request<{ mount: NasMountDto }>('POST', '/api/nas/mounts', input),
  nasUpdateMount: (
    id: number,
    patch: {
      name?: string;
      status?: 'active' | 'disabled';
      nasHost?: string;
      shareName?: string;
    },
  ) => request<{ mount: NasMountDto }>('PATCH', `/api/nas/mounts/${id}`, patch),
  nasBrowseMount: (mountId: number, relPath = '') => {
    const q = relPath ? `?path=${encodeURIComponent(relPath)}` : '';
    return request<NasMountBrowseDto>('GET', `/api/nas/mounts/${mountId}/browse${q}`);
  },
  nasListSpaces: (mode: 'accessible' | 'manage' = 'accessible') =>
    request<{ spaces: NasSpaceDto[] }>('GET', `/api/nas/spaces?mode=${mode}`),
  nasBatchCreateSpaces: (items: NasBatchSpaceItemInput[]) =>
    request<NasBatchSpacesResponseDto>('POST', '/api/nas/spaces/batch', { items }),
  nasCreateSpace: (input: {
    mountId: number;
    slug: string;
    name: string;
    relativePath: string;
    spaceType: NasSpaceType;
    departmentId?: number | null;
    defaultAccess?: NasAccessLevel;
    isSensitive?: boolean;
    autoApproveRoByBrain?: boolean;
    description?: string;
    createDirIfMissing?: boolean;
  }) => request<{ space: NasSpaceDto }>('POST', '/api/nas/spaces', input),
  nasUpdateSpace: (
    id: number,
    patch: {
      name?: string;
      spaceType?: NasSpaceType;
      departmentId?: number | null;
      defaultAccess?: NasAccessLevel;
      isSensitive?: boolean;
      autoApproveRoByBrain?: boolean;
      description?: string;
      status?: 'active' | 'archived';
    },
  ) => request<{ space: NasSpaceDto }>('PATCH', `/api/nas/spaces/${id}`, patch),
  nasListGrants: (spaceId: number) =>
    request<{ grants: NasAccessGrantDto[] }>('GET', `/api/nas/spaces/${spaceId}/grants`),
  nasCreateGrant: (
    spaceId: number,
    input: {
      subjectType: NasGrantSubjectType;
      subjectId: number;
      accessLevel?: NasAccessLevel;
      expiresAt?: number | null;
      reason?: string;
    },
  ) => request<{ grant: NasAccessGrantDto }>('POST', `/api/nas/spaces/${spaceId}/grants`, input),
  nasRevokeGrant: (grantId: number) => request<{ ok: true }>('POST', `/api/nas/grants/${grantId}/revoke`),
  nasListDenies: (spaceId: number) =>
    request<{ denies: NasAccessDenyDto[] }>('GET', `/api/nas/spaces/${spaceId}/denies`),
  nasCreateDeny: (
    spaceId: number,
    input: {
      subjectType: NasDenySubjectType;
      subjectId: number;
      reason?: string;
    },
  ) => request<{ deny: NasAccessDenyDto }>('POST', `/api/nas/spaces/${spaceId}/denies`, input),
  nasLiftDeny: (denyId: number) => request<{ ok: true }>('POST', `/api/nas/denies/${denyId}/lift`),
  nasListFiles: (spaceId: number, relPath = '') => {
    const q = relPath ? `?path=${encodeURIComponent(relPath)}` : '';
    return request<NasDirListingDto>('GET', `/api/nas/spaces/${spaceId}/files${q}`);
  },
  nasPreviewText: (spaceId: number, relPath: string) =>
    request<
      | { mode: 'text'; preview: NasTextPreviewDto }
      | { mode: 'docx'; preview: NasDocxPreviewDto }
      | { mode: 'xlsx'; preview: NasXlsxPreviewDto }
      | { mode: 'binary'; name: string; relativePath: string; sizeBytes: number; extension: string }
    >('GET', `/api/nas/spaces/${spaceId}/preview?path=${encodeURIComponent(relPath)}`),
  nasInitUpload: (
    spaceId: number,
    input: { dir: string; name: string; totalSize: number; lastModified: number | null; chunkSize?: number },
    signal?: AbortSignal,
  ) => request<NasUploadInitResponseDto>('POST', `/api/nas/spaces/${spaceId}/uploads/init`, input, signal),
  nasCompleteUpload: (spaceId: number, uploadId: string, signal?: AbortSignal) =>
    request<NasUploadCompleteResponseDto>(
      'POST',
      `/api/nas/spaces/${spaceId}/uploads/${encodeURIComponent(uploadId)}/complete`,
      {},
      signal,
    ),
  nasAbortUpload: (spaceId: number, uploadId: string) =>
    request<{ ok: true }>('DELETE', `/api/nas/spaces/${spaceId}/uploads/${encodeURIComponent(uploadId)}`),
  nasUploadFile: async (
    spaceId: number,
    dir: string,
    file: File,
    opts?: NasUploadOptions,
  ): Promise<NasUploadCompleteResponseDto> => {
    const signal = opts?.signal;
    const onProgress = opts?.onProgress;
    const threshold = opts?.chunkThresholdBytes ?? DEFAULT_CHUNK_THRESHOLD_BYTES;
    const abortOnCancel = opts?.abortOnCancel ?? true;

    if (signal?.aborted) {
      throw createUploadAbortedError();
    }

    // 小文件直传：使用 XHR 支持真实上传进度与取消
    if (file.size <= threshold) {
      const url = `/api/nas/spaces/${spaceId}/upload?dir=${encodeURIComponent(dir)}&name=${encodeURIComponent(file.name)}`;
      const sampleSpeed = createSpeedTracker(0);
      const result = await xhrSendBinary<NasUploadCompleteResponseDto>({
        method: 'POST',
        url,
        body: file,
        signal,
        onUploadProgress: (loaded, total) => {
          const safeTotal = file.size > 0 ? file.size : total;
          const safeLoaded = Math.min(loaded, safeTotal);
          onProgress?.({
            loadedBytes: safeLoaded,
            totalBytes: safeTotal,
            percent: calcPercent(safeLoaded, safeTotal),
            speedBytesPerSec: sampleSpeed(safeLoaded),
            resumed: false,
            chunked: false,
          });
        },
      });
      onProgress?.({
        loadedBytes: file.size,
        totalBytes: file.size,
        percent: 100,
        speedBytesPerSec: sampleSpeed(file.size),
        resumed: false,
        chunked: false,
      });
      return result;
    }

    // 大文件自动分片 + 断点续传 + 单片指数退避重试
    const requestedChunkSize = opts?.chunkSizeBytes ?? DEFAULT_CHUNK_SIZE_BYTES;
    const init = await api.nasInitUpload(
      spaceId,
      {
        dir,
        name: file.name,
        totalSize: file.size,
        lastModified: file.lastModified,
        chunkSize: requestedChunkSize,
      },
      signal,
    );

    const { uploadId, chunkSize, resumed } = init;
    let offset = init.uploadedBytes;
    const sampleSpeed = createSpeedTracker(offset);

    const cleanupOnAbort = async () => {
      const shouldAbort = opts?.shouldAbortServer ? opts.shouldAbortServer() : abortOnCancel;
      if (shouldAbort) {
        await api.nasAbortUpload(spaceId, uploadId).catch(() => {});
      }
    };

    try {
      if (signal?.aborted) {
        await cleanupOnAbort();
        throw createUploadAbortedError();
      }

      onProgress?.({
        loadedBytes: offset,
        totalBytes: file.size,
        percent: calcPercent(offset, file.size),
        speedBytesPerSec: 0,
        resumed,
        chunked: true,
      });

      while (offset < file.size) {
        if (signal?.aborted) {
          throw createUploadAbortedError();
        }
        const end = Math.min(offset + chunkSize, file.size);
        const chunkBlob = file.slice(offset, end);
        const chunkUrl = `/api/nas/spaces/${spaceId}/uploads/${encodeURIComponent(uploadId)}/chunk?offset=${offset}`;
        const chunkStartOffset = offset;

        let chunkRes: NasUploadChunkResponseDto | null = null;
        let lastErr: unknown = null;

        for (let attempt = 0; attempt <= CHUNK_RETRY_DELAYS_MS.length; attempt += 1) {
          try {
            chunkRes = await xhrSendBinary<NasUploadChunkResponseDto>({
              method: 'PUT',
              url: chunkUrl,
              body: chunkBlob,
              signal,
              onUploadProgress: (loaded) => {
                const overall = Math.min(chunkStartOffset + loaded, file.size);
                onProgress?.({
                  loadedBytes: overall,
                  totalBytes: file.size,
                  percent: calcPercent(overall, file.size),
                  speedBytesPerSec: sampleSpeed(overall),
                  resumed,
                  chunked: true,
                });
              },
              fallbackError: (status) =>
                status === 413
                  ? '文件分片或总体积超出服务端允许上限（413）。'
                  : `分片上传失败（HTTP ${status}）`,
            });
            break;
          } catch (err) {
            lastErr = err;
            if (!isRetryableChunkError(err, signal) || attempt >= CHUNK_RETRY_DELAYS_MS.length) {
              throw err;
            }
            // 回退到该片已确认的起始进度，短暂退避后自动重试
            onProgress?.({
              loadedBytes: chunkStartOffset,
              totalBytes: file.size,
              percent: calcPercent(chunkStartOffset, file.size),
              speedBytesPerSec: 0,
              resumed,
              chunked: true,
            });
            await sleepWithAbort(CHUNK_RETRY_DELAYS_MS[attempt], signal);
          }
        }

        if (!chunkRes) {
          throw lastErr instanceof Error ? lastErr : new ApiError(0, '分片上传失败', 'NETWORK_ERROR');
        }
        if (
          typeof chunkRes?.uploadedBytes !== 'number' ||
          !Number.isFinite(chunkRes.uploadedBytes) ||
          chunkRes.uploadedBytes <= chunkStartOffset ||
          chunkRes.uploadedBytes > file.size
        ) {
          throw new ApiError(500, '服务端返回了异常的分片上传进度，已中止本次上传。');
        }
        offset = chunkRes.uploadedBytes;
        onProgress?.({
          loadedBytes: offset,
          totalBytes: file.size,
          percent: calcPercent(offset, file.size),
          speedBytesPerSec: sampleSpeed(offset),
          resumed,
          chunked: true,
        });
      }

      if (signal?.aborted) {
        throw createUploadAbortedError();
      }
      const completed = await api.nasCompleteUpload(spaceId, uploadId, signal);
      onProgress?.({
        loadedBytes: file.size,
        totalBytes: file.size,
        percent: 100,
        speedBytesPerSec: sampleSpeed(file.size),
        resumed,
        chunked: true,
      });
      return completed;
    } catch (err) {
      // 仅在用户主动取消时清理服务端 .part；网络异常保留 .part 以便重新选择同一文件自动续传
      if (signal?.aborted || isUploadAbortedError(err)) {
        await cleanupOnAbort();
        throw createUploadAbortedError();
      }
      throw err;
    }
  },
  nasMkdir: (spaceId: number, dir: string, name: string) =>
    request<{ relativePath: string }>('POST', `/api/nas/spaces/${spaceId}/mkdir`, { dir, name }),
  nasRename: (spaceId: number, path: string, newName: string) =>
    request<{ relativePath: string }>('POST', `/api/nas/spaces/${spaceId}/rename`, { path, newName }),
  nasDeleteEntry: (spaceId: number, path: string) =>
    request<{ ok: true }>('DELETE', `/api/nas/spaces/${spaceId}/entry?path=${encodeURIComponent(path)}`),
};

export function subscribeStream(
  onEvent: (ev: ChangeEventDto) => void,
  onStatus?: (connected: boolean) => void,
): () => void {
  const es = new EventSource('/api/stream');
  es.onopen = () => onStatus?.(true);
  es.onerror = () => onStatus?.(false);
  es.onmessage = (msg) => {
    try {
      const parsed = JSON.parse(msg.data) as ChangeEventDto;
      onEvent(parsed);
    } catch {
      /* ignore */
    }
  };
  return () => {
    es.close();
    onStatus?.(false);
  };
}
