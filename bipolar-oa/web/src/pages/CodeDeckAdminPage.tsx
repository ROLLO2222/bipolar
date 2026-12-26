/**
 * 云端工作区治理后台（老板 / 系统管理员 / 活跃部门负责人）。
 *
 * 权限分级：
 * - boss：员工工作区 + 部门共享目录 + 平台与 VPS 连接（含 OAuth 绑定、直连 VPS、沙箱策略、解绑与撤销队列补偿）
 * - sysadmin：员工工作区（自动过滤老板/其他管理员/内置 admin/本人）+ 部门共享目录 + 顶部只读实例概览
 * - 活跃部门负责人：仅可见「部门共享目录」，且仅可管理本人活跃负责的部门，严禁手输任意原始路径
 */
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Cloud,
  ExternalLink,
  Folder,
  FolderGit2,
  FolderLock,
  FolderPlus,
  KeyRound,
  Link2,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Server,
  ShieldAlert,
  ShieldCheck,
  Unlink,
  Users,
  X,
} from 'lucide-react';
import type {
  CodeDeckConnectionDto,
  CodeDeckDeptSharedDirDto,
  CodeDeckInstanceDto,
  CodeDeckOAuthStartResponseDto,
  CodeDeckProviderId,
  CodeDeckRemoteDirectoryDto,
  CodeDeckSandboxMode,
  CodeDeckSharedAccessMode,
  CodeDeckUserWorkspaceDto,
  DepartmentDto,
  UserDto,
} from '../../../src/shared/api.js';
import { api, ApiError } from '../api.js';
import {
  Button,
  Chip,
  ConfirmModal,
  Drawer,
  EmptyState,
  ErrorBanner,
  Field,
  Modal,
  SegmentedControl,
  Switch,
  useToast,
} from '../components/ui/index.js';
import { formatTime } from '../util.js';

export interface CodeDeckOAuthCallbackResult {
  status: 'ok' | 'error';
  connectionId?: number;
  reason?: string;
}

type AdminTab = 'user-workspaces' | 'dept-shared' | 'connections';

// P0-4: 仅开放已落实完整 workspaceScope 运行时沙箱隔离的供应商（cursor / opencode 暂不支持隔离）
const PROVIDER_OPTIONS: { id: CodeDeckProviderId; label: string }[] = [
  { id: 'claude', label: 'Claude' },
  { id: 'codex', label: 'Codex' },
  { id: 'antigravity', label: 'Antigravity' },
];

const SANDBOX_MODE_META: Record<CodeDeckSandboxMode, { label: string; desc: string }> = {
  auto: { label: '自动启用', desc: '检测到 bwrap 可用时自动启用内核隔离，不可用时降级运行。' },
  strict: { label: '严格模式', desc: '强制要求 bwrap 内核隔离，不可用时拒绝启动以防越界访问。' },
  off: { label: '关闭', desc: '关闭 bwrap 内核隔离（仅限受信任演示或排障使用）。' },
};

function providerLabel(id: CodeDeckProviderId): string {
  return PROVIDER_OPTIONS.find((p) => p.id === id)?.label ?? id;
}

/** 远端 VPS 目录选择器（含历史会话数、占用徽章、搜索、内嵌新建目录） */
function RemoteDirectoryPicker({
  instanceId,
  value,
  onChange,
  defaultParentSubdir,
  allowManualPath,
  currentTargetLabel,
}: {
  instanceId: number | null;
  value: string;
  onChange: (path: string) => void;
  defaultParentSubdir: 'workspaces' | 'shared';
  allowManualPath: boolean;
  currentTargetLabel?: string;
}) {
  const { showToast } = useToast();
  const [directories, setDirectories] = useState<CodeDeckRemoteDirectoryDto[]>([]);
  const [workspacesRoot, setWorkspacesRoot] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');

  const [createOpen, setCreateOpen] = useState(false);
  const [folderName, setFolderName] = useState('');
  const [parentSubdir, setParentSubdir] = useState<'' | 'workspaces' | 'shared'>(defaultParentSubdir);
  const [newLabel, setNewLabel] = useState('');
  const [creating, setCreating] = useState(false);

  const [manualOpen, setManualOpen] = useState(false);

  const fetchDirs = useCallback(async () => {
    if (!instanceId) {
      setDirectories([]);
      setWorkspacesRoot(null);
      setError('');
      return;
    }
    setLoading(true);
    setError('');
    try {
      const res = await api.codeDeckListRemoteDirectories(instanceId);
      setWorkspacesRoot(res.workspacesRoot);
      setDirectories(res.directories);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '读取远端 VPS 目录失败。');
    } finally {
      setLoading(false);
    }
  }, [instanceId]);

  useEffect(() => {
    void fetchDirs();
  }, [fetchDirs]);

  const filteredDirs = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return directories;
    return directories.filter(
      (d) =>
        d.name.toLowerCase().includes(q) ||
        (d.customName && d.customName.toLowerCase().includes(q)) ||
        d.path.toLowerCase().includes(q) ||
        (d.assignedTo?.label && d.assignedTo.label.toLowerCase().includes(q)),
    );
  }, [directories, search]);

  const handleCreateDir = async () => {
    if (!instanceId) return;
    const trimmed = folderName.trim();
    if (!trimmed) {
      showToast('请输入新目录名称');
      return;
    }
    setCreating(true);
    try {
      const res = await api.codeDeckCreateRemoteDirectory(instanceId, {
        folderName: trimmed,
        parentSubdir,
        label: newLabel.trim() || trimmed,
      });
      showToast(`已在 VPS 创建目录「${res.directory.name}」`);
      setFolderName('');
      setNewLabel('');
      setCreateOpen(false);
      await fetchDirs();
      onChange(res.directory.path);
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '创建远端目录失败');
    } finally {
      setCreating(false);
    }
  };

  if (!instanceId) {
    return (
      <div className="rounded-[12px] p-3 text-[12.5px]" style={{ background: 'var(--oa-surface-soft)', color: 'var(--oa-text-3)' }}>
        请先选择目标 CodeDeck 实例，系统将自动读取该 VPS 上的已有工作目录。
      </div>
    );
  }

  return (
    <div className="space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="text-[12.5px] font-semibold" style={{ color: 'var(--oa-text)' }}>
            远端 VPS 工作目录
          </div>
          {workspacesRoot ? (
            <div className="oa-mono text-[11px] truncate" style={{ color: 'var(--oa-text-3)' }} title={workspacesRoot}>
              根目录：{workspacesRoot}
            </div>
          ) : null}
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <Button variant="ghost" size="sm" onClick={() => void fetchDirs()} disabled={loading}>
            <RefreshCw size={12.5} strokeWidth={1.9} className={loading ? 'animate-spin' : ''} />
            <span>刷新</span>
          </Button>
          <Button variant="tonal" size="sm" onClick={() => setCreateOpen((v) => !v)}>
            <FolderPlus size={12.5} strokeWidth={1.9} />
            <span>新建目录</span>
          </Button>
        </div>
      </div>

      {/* 内嵌「在 VPS 新建目录」折叠区 */}
      {createOpen ? (
        <div
          className="rounded-[13px] p-3 space-y-2.5"
          style={{ background: 'var(--oa-surface-soft)', border: '1px solid var(--oa-hairline)' }}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[12px] font-semibold" style={{ color: 'var(--oa-text)' }}>
              在 VPS 新建目录
            </span>
            <button
              type="button"
              className="oa-icon-btn !w-6 !h-6"
              aria-label="收起新建目录"
              onClick={() => setCreateOpen(false)}
            >
              <X size={13} strokeWidth={2} />
            </button>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <Field label="目录名" hint="不含斜杠">
              <input
                className="oa-input !h-[34px] !text-[12.5px]"
                placeholder={defaultParentSubdir === 'shared' ? '如：设计部资料库' : '如：张三的工作区'}
                value={folderName}
                onChange={(e) => setFolderName(e.target.value)}
              />
            </Field>
            <Field label="父目录位置">
              <select
                className="oa-select !h-[34px] !text-[12.5px]"
                value={parentSubdir}
                onChange={(e) => setParentSubdir(e.target.value as '' | 'workspaces' | 'shared')}
              >
                <option value="workspaces">workspaces/</option>
                <option value="shared">shared/</option>
                <option value="">根目录</option>
              </select>
            </Field>
          </div>
          <Field label="目录别名（可选）">
            <input
              className="oa-input !h-[34px] !text-[12.5px]"
              placeholder="默认与目录名一致"
              value={newLabel}
              onChange={(e) => setNewLabel(e.target.value)}
            />
          </Field>
          <div className="flex justify-end gap-1.5">
            <Button variant="glass" size="sm" onClick={() => setCreateOpen(false)} disabled={creating}>
              取消
            </Button>
            <Button variant="primary" size="sm" onClick={() => void handleCreateDir()} disabled={creating || !folderName.trim()}>
              {creating ? <Loader2 size={12.5} className="animate-spin" /> : <Plus size={12.5} strokeWidth={2} />}
              <span>创建并选中</span>
            </Button>
          </div>
        </div>
      ) : null}

      {/* 搜索框 */}
      <div className="relative">
        <Search
          size={13.5}
          strokeWidth={1.9}
          className="absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
          style={{ color: 'var(--oa-text-3)' }}
        />
        <input
          className="oa-input !h-[34px] !pl-8 !text-[12.5px]"
          placeholder="搜索目录名称、路径或占用人…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      </div>

      {error ? <ErrorBanner message={error} onRetry={fetchDirs} /> : null}

      {loading ? (
        <div
          className="rounded-[12px] py-6 flex items-center justify-center gap-2 text-[12.5px]"
          style={{ background: 'var(--oa-surface-soft)', color: 'var(--oa-text-3)' }}
        >
          <Loader2 size={14} className="animate-spin" />
          <span>正在扫描远端 VPS 目录…</span>
        </div>
      ) : filteredDirs.length === 0 ? (
        <div
          className="rounded-[12px] py-5 px-3 text-center text-[12.5px]"
          style={{ background: 'var(--oa-surface-soft)', color: 'var(--oa-text-3)' }}
        >
          {directories.length === 0 ? 'VPS 上暂无可选目录，请点击右上角「新建目录」。' : '未匹配到符合搜索条件的目录。'}
        </div>
      ) : (
        <div className="max-h-[240px] overflow-y-auto space-y-1.5 pr-0.5">
          {filteredDirs.map((dir) => {
            const selected = value === dir.path;
            const isAssigned = !!dir.assignedTo;
            const assignedToSelf = isAssigned && currentTargetLabel && dir.assignedTo?.label.includes(currentTargetLabel);
            return (
              <button
                key={dir.path}
                type="button"
                className={`oa-list-row clickable w-full text-left !p-2.5 flex items-start justify-between gap-2 ${
                  selected ? 'selected' : ''
                }`}
                onClick={() => onChange(dir.path)}
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <Folder
                      size={13.5}
                      strokeWidth={1.8}
                      className="shrink-0"
                      style={{ color: selected ? 'var(--oa-brand)' : 'var(--oa-text-3)' }}
                    />
                    <span className="font-semibold text-[12.5px] truncate" style={{ color: 'var(--oa-text)' }}>
                      {dir.customName || dir.name}
                    </span>
                    {dir.isArchived ? <Chip tone="neutral">已归档</Chip> : null}
                  </div>
                  <div className="oa-mono text-[11px] truncate" style={{ color: 'var(--oa-text-3)' }} title={dir.path}>
                    {dir.path}
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                    <span className="text-[11px] tabular-nums" style={{ color: 'var(--oa-text-3)' }}>
                      {dir.sessionCount} 个历史会话
                    </span>
                    {isAssigned ? (
                      <Chip tone={assignedToSelf ? 'brand' : 'warn'}>
                        {assignedToSelf ? '当前已绑定' : `已被 ${dir.assignedTo?.label} 占用`}
                      </Chip>
                    ) : null}
                  </div>
                </div>
                {selected ? (
                  <span
                    className="w-5 h-5 rounded-full grid place-items-center shrink-0 mt-0.5"
                    style={{ background: 'var(--oa-brand)', color: '#fff' }}
                  >
                    <Check size={12} strokeWidth={2.5} />
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
      )}

      {/* 当前已选路径回显 */}
      {value ? (
        <div
          className="rounded-[10px] px-3 py-2 flex items-center justify-between gap-2 text-[11.5px]"
          style={{ background: 'var(--oa-brand-soft)', color: 'var(--oa-brand)' }}
        >
          <span className="oa-mono truncate font-semibold" title={value}>
            已选：{value}
          </span>
        </div>
      ) : null}

      {/* 安全约束：仅老板或系统管理员可展开手动路径输入，部门负责人严格禁止手输原始路径 */}
      {allowManualPath ? (
        <div className="pt-0.5">
          <button
            type="button"
            className="text-[11.5px] border-none bg-transparent cursor-pointer underline p-0"
            style={{ color: 'var(--oa-text-3)' }}
            onClick={() => setManualOpen((v) => !v)}
          >
            {manualOpen ? '收起手动路径输入' : '高级：手动输入远端路径'}
          </button>
          {manualOpen ? (
            <div className="mt-1.5">
              <input
                className="oa-input oa-mono !h-[34px] !text-[12px]"
                placeholder="/root/workspaces/xxx"
                value={value}
                onChange={(e) => onChange(e.target.value)}
              />
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function CodeDeckAdminPage({
  user,
  refreshTick,
  oauthResult,
  onClearOAuthResult,
}: {
  user: UserDto;
  refreshTick: number;
  oauthResult: CodeDeckOAuthCallbackResult | null;
  onClearOAuthResult: () => void;
}) {
  const { showToast } = useToast();
  const isBoss = user.role === 'boss';
  const isSysadmin = user.role === 'sysadmin';
  const isBossOrAdmin = isBoss || isSysadmin;

  const activeHeadDeptIds = useMemo(
    () =>
      user.memberships
        .filter((m) => m.status === 'active' && m.isDeptHead && m.departmentStatus === 'active')
        .map((m) => m.departmentId),
    [user.memberships],
  );

  const tabOptions = useMemo(() => {
    const opts: { value: AdminTab; label: string; count?: number }[] = [];
    if (isBossOrAdmin) {
      opts.push({ value: 'user-workspaces', label: '员工工作区' });
    }
    opts.push({ value: 'dept-shared', label: '部门共享目录' });
    if (isBoss) {
      opts.push({ value: 'connections', label: '平台与 VPS 连接' });
    }
    return opts;
  }, [isBoss, isBossOrAdmin]);

  const [tab, setTab] = useState<AdminTab>(() => (isBossOrAdmin ? 'user-workspaces' : 'dept-shared'));

  // 保障角色变化时 tab 仍合法
  useEffect(() => {
    if (!tabOptions.some((o) => o.value === tab)) {
      setTab(tabOptions[0].value);
    }
  }, [tab, tabOptions]);

  const [connections, setConnections] = useState<CodeDeckConnectionDto[]>([]);
  const [instances, setInstances] = useState<CodeDeckInstanceDto[]>([]);
  const [userWorkspaces, setUserWorkspaces] = useState<CodeDeckUserWorkspaceDto[]>([]);
  const [deptSharedDirs, setDeptSharedDirs] = useState<CodeDeckDeptSharedDirDto[]>([]);
  const [users, setUsers] = useState<UserDto[]>([]);
  const [departments, setDepartments] = useState<DepartmentDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const [showRevokedUsers, setShowRevokedUsers] = useState(false);
  const [showRevokedDepts, setShowRevokedDepts] = useState(false);
  const [oauthBanner, setOauthBanner] = useState<CodeDeckOAuthCallbackResult | null>(null);

  // 连接管理弹框状态
  const [platformModalOpen, setPlatformModalOpen] = useState(false);
  const [platformName, setPlatformName] = useState('CodeDeck 官方平台');
  const [platformUrl, setPlatformUrl] = useState('https://www.codedeck.top');
  const [platformManualMode, setPlatformManualMode] = useState(false);
  const [oauthSession, setOauthSession] = useState<CodeDeckOAuthStartResponseDto | null>(null);
  const [manualAuthCode, setManualAuthCode] = useState('');
  const [platformBusy, setPlatformBusy] = useState(false);

  const [directModalOpen, setDirectModalOpen] = useState(false);
  const [directName, setDirectName] = useState('');
  const [directUrl, setDirectUrl] = useState('');
  const [directSecret, setDirectSecret] = useState('');
  const [directSandbox, setDirectSandbox] = useState<CodeDeckSandboxMode>('auto');
  const [directBusy, setDirectBusy] = useState(false);

  const [syncingConnId, setSyncingConnId] = useState<number | null>(null);
  const [flushingQueue, setFlushingQueue] = useState(false);
  const [deleteConnTarget, setDeleteConnTarget] = useState<CodeDeckConnectionDto | null>(null);
  const [sandboxChangeTarget, setSandboxChangeTarget] = useState<{
    instance: CodeDeckInstanceDto;
    nextMode: CodeDeckSandboxMode;
  } | null>(null);

  // 员工工作区 Drawer 状态
  const [wsDrawerOpen, setWsDrawerOpen] = useState(false);
  const [editingWs, setEditingWs] = useState<CodeDeckUserWorkspaceDto | null>(null);
  const [wsUserId, setWsUserId] = useState<number>(0);
  const [wsInstanceId, setWsInstanceId] = useState<number>(0);
  const [wsDirPath, setWsDirPath] = useState('');
  const [wsLabel, setWsLabel] = useState('');
  const [wsProviders, setWsProviders] = useState<CodeDeckProviderId[]>(['claude', 'codex', 'antigravity']);
  const [wsAllowTerminal, setWsAllowTerminal] = useState(true);
  const [wsAllowCreateProject, setWsAllowCreateProject] = useState(false);
  const [wsBusy, setWsBusy] = useState(false);
  const [revokeWsTarget, setRevokeWsTarget] = useState<CodeDeckUserWorkspaceDto | null>(null);

  // 部门共享目录 Drawer 状态
  const [sdDrawerOpen, setSdDrawerOpen] = useState(false);
  const [editingSd, setEditingSd] = useState<CodeDeckDeptSharedDirDto | null>(null);
  const [sdDeptId, setSdDeptId] = useState<number>(0);
  const [sdInstanceId, setSdInstanceId] = useState<number>(0);
  const [sdDirPath, setSdDirPath] = useState('');
  const [sdLabel, setSdLabel] = useState('');
  const [sdAccessMode, setSdAccessMode] = useState<CodeDeckSharedAccessMode>('ro');
  const [sdBusy, setSdBusy] = useState(false);
  const [revokeSdTarget, setRevokeSdTarget] = useState<CodeDeckDeptSharedDirDto | null>(null);

  const loadAll = useCallback(async () => {
    setError('');
    try {
      const tasks: Promise<unknown>[] = [
        api.codeDeckInstances().then((r) => setInstances(r.instances)),
        api.codeDeckDeptSharedDirs({ includeRevoked: showRevokedDepts }).then((r) => setDeptSharedDirs(r.sharedDirs)),
        api.departments().then((r) => setDepartments(r.departments)),
      ];
      if (isBossOrAdmin) {
        tasks.push(
          api.codeDeckUserWorkspaces({ includeRevoked: showRevokedUsers }).then((r) => setUserWorkspaces(r.workspaces)),
        );
        tasks.push(api.users().then((r) => setUsers(r.users)));
      }
      if (isBoss) {
        tasks.push(api.codeDeckConnections().then((r) => setConnections(r.connections)));
      }
      await Promise.all(tasks);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '加载云端工作区治理数据失败。');
    } finally {
      setLoading(false);
    }
  }, [isBoss, isBossOrAdmin, showRevokedDepts, showRevokedUsers]);

  useEffect(() => {
    void loadAll();
  }, [loadAll, refreshTick]);

  // 处理来自 OAuth 浏览器回调的 hash 查询参数
  useEffect(() => {
    if (!oauthResult) return;
    setOauthBanner(oauthResult);
    if (isBoss) {
      setTab('connections');
    }
    if (oauthResult.status === 'ok') {
      showToast('CodeDeck 平台账号授权绑定成功');
    } else {
      showToast(oauthResult.reason || 'CodeDeck 平台授权未完成');
    }
    void loadAll();
    onClearOAuthResult();
  }, [oauthResult, isBoss, loadAll, onClearOAuthResult, showToast]);

  // 可分配员工列表（sysadmin 自动过滤 boss、其他 sysadmin、内置 admin、本人及已停用账号）
  const assignableUsers = useMemo(() => {
    return users.filter((u) => {
      if (u.status !== 'active') return false;
      if (isSysadmin) {
        if (u.id === user.id) return false;
        if (u.role === 'boss' || u.role === 'sysadmin' || u.isBuiltinAdmin) return false;
      }
      return true;
    });
  }, [users, isSysadmin, user.id]);

  // 可配置共享目录的部门列表（部门负责人仅限自己活跃负责的部门）
  const manageableDepartments = useMemo(() => {
    return departments.filter((d) => {
      if (d.status !== 'active') return false;
      if (isBossOrAdmin) return true;
      return activeHeadDeptIds.includes(d.id);
    });
  }, [departments, isBossOrAdmin, activeHeadDeptIds]);

  const supportedInstances = useMemo(() => instances.filter((i) => i.workspaceScopeSupported), [instances]);

  // 打开新建/编辑员工工作区 Drawer
  const openCreateWs = () => {
    setEditingWs(null);
    setWsUserId(assignableUsers[0]?.id ?? 0);
    setWsInstanceId(supportedInstances[0]?.id ?? 0);
    setWsDirPath('');
    setWsLabel('');
    setWsProviders(['claude', 'codex', 'antigravity']);
    setWsAllowTerminal(true);
    setWsAllowCreateProject(false);
    setWsDrawerOpen(true);
  };

  const openEditWs = (ws: CodeDeckUserWorkspaceDto) => {
    setEditingWs(ws);
    setWsUserId(ws.userId);
    setWsInstanceId(ws.instanceId);
    setWsDirPath(ws.directoryPath);
    setWsLabel(ws.label);
    setWsProviders([...ws.allowedProviders]);
    setWsAllowTerminal(ws.allowTerminal);
    setWsAllowCreateProject(ws.allowCreateProject);
    setWsDrawerOpen(true);
  };

  const toggleProvider = (pid: CodeDeckProviderId) => {
    setWsProviders((prev) => {
      if (prev.includes(pid)) {
        if (prev.length <= 1) {
          showToast('至少保留一个允许使用的 AI 供应商');
          return prev;
        }
        return prev.filter((p) => p !== pid);
      }
      return [...prev, pid];
    });
  };

  const handleSaveWs = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!wsDirPath.trim()) {
      showToast('请选择或新建一个远端 VPS 目录');
      return;
    }
    setWsBusy(true);
    try {
      if (editingWs) {
        await api.codeDeckUpdateUserWorkspace(editingWs.id, {
          directoryPath: wsDirPath.trim(),
          label: wsLabel.trim() || undefined,
          allowedProviders: wsProviders,
          allowTerminal: wsAllowTerminal,
          allowCreateProject: wsAllowCreateProject,
        });
        showToast('员工工作区配置已更新');
      } else {
        if (!wsUserId || !wsInstanceId) {
          showToast('请选择目标员工与实例');
          return;
        }
        await api.codeDeckAssignUserWorkspace({
          userId: wsUserId,
          instanceId: wsInstanceId,
          directoryPath: wsDirPath.trim(),
          label: wsLabel.trim() || undefined,
          allowedProviders: wsProviders,
          allowTerminal: wsAllowTerminal,
          allowCreateProject: wsAllowCreateProject,
        });
        showToast('已分配员工个人云端工作区');
      }
      setWsDrawerOpen(false);
      await loadAll();
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '保存工作区失败');
    } finally {
      setWsBusy(false);
    }
  };

  // 打开新建/编辑部门共享目录 Drawer
  const openCreateSd = () => {
    setEditingSd(null);
    setSdDeptId(manageableDepartments[0]?.id ?? 0);
    setSdInstanceId(supportedInstances[0]?.id ?? 0);
    setSdDirPath('');
    setSdLabel('');
    setSdAccessMode('ro');
    setSdDrawerOpen(true);
  };

  const openEditSd = (sd: CodeDeckDeptSharedDirDto) => {
    setEditingSd(sd);
    setSdDeptId(sd.departmentId);
    setSdInstanceId(sd.instanceId);
    setSdDirPath(sd.directoryPath);
    setSdLabel(sd.label);
    setSdAccessMode(sd.accessMode);
    setSdDrawerOpen(true);
  };

  const handleSaveSd = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!sdDirPath.trim()) {
      showToast('请从远端目录列表中点选或新建一个共享目录');
      return;
    }
    setSdBusy(true);
    try {
      if (editingSd) {
        await api.codeDeckUpdateDeptSharedDir(editingSd.id, {
          directoryPath: sdDirPath.trim(),
          label: sdLabel.trim() || undefined,
          accessMode: sdAccessMode,
        });
        showToast('部门共享目录配置已更新');
      } else {
        if (!sdDeptId || !sdInstanceId) {
          showToast('请选择部门与目标实例');
          return;
        }
        await api.codeDeckCreateDeptSharedDir({
          departmentId: sdDeptId,
          instanceId: sdInstanceId,
          directoryPath: sdDirPath.trim(),
          label: sdLabel.trim() || undefined,
          accessMode: sdAccessMode,
        });
        showToast('已配置部门共享目录');
      }
      setSdDrawerOpen(false);
      await loadAll();
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '保存共享目录失败');
    } finally {
      setSdBusy(false);
    }
  };

  // OAuth 平台绑定流程
  const openPlatformModal = () => {
    setPlatformName('CodeDeck 官方平台');
    setPlatformUrl('https://www.codedeck.top');
    setPlatformManualMode(false);
    setOauthSession(null);
    setManualAuthCode('');
    setPlatformModalOpen(true);
  };

  const handleStartOAuth = async (e: React.FormEvent) => {
    e.preventDefault();
    setPlatformBusy(true);
    try {
      const res = await api.codeDeckStartPlatformOAuth({
        name: platformName.trim(),
        portalBaseUrl: platformUrl.trim(),
        manualMode: platformManualMode,
      });
      setOauthSession(res);
      showToast('已生成安全配对确认码，请前往平台完成授权');
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '发起 OAuth 授权失败');
    } finally {
      setPlatformBusy(false);
    }
  };

  const handleCompleteOAuth = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!oauthSession || !manualAuthCode.trim()) return;
    setPlatformBusy(true);
    try {
      const res = await api.codeDeckCompletePlatformOAuth({
        state: oauthSession.state,
        code: manualAuthCode.trim(),
      });
      showToast(`已绑定平台连接「${res.connection.name}」，同步 ${res.instances.length} 台实例`);
      setPlatformModalOpen(false);
      setOauthSession(null);
      setManualAuthCode('');
      await loadAll();
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '完成授权绑定失败');
    } finally {
      setPlatformBusy(false);
    }
  };

  // 添加直连 VPS
  const handleCreateDirect = async (e: React.FormEvent) => {
    e.preventDefault();
    setDirectBusy(true);
    try {
      const res = await api.codeDeckCreateDirectConnection({
        name: directName.trim(),
        instanceUrl: directUrl.trim(),
        bridgeSecret: directSecret,
        sandboxMode: directSandbox,
      });
      showToast(`已添加直连 VPS 实例「${res.instance.name}」`);
      setDirectModalOpen(false);
      setDirectName('');
      setDirectUrl('');
      setDirectSecret('');
      setDirectSandbox('auto');
      await loadAll();
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '添加直连 VPS 失败');
    } finally {
      setDirectBusy(false);
    }
  };

  const handleSyncConnection = async (conn: CodeDeckConnectionDto) => {
    setSyncingConnId(conn.id);
    try {
      const res = await api.codeDeckSyncConnection(conn.id);
      showToast(`同步完成：${res.instances.length} 台实例已更新`);
      await loadAll();
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '同步实例失败');
    } finally {
      setSyncingConnId(null);
    }
  };

  const handleFlushRevocations = async () => {
    setFlushingQueue(true);
    try {
      const res = await api.codeDeckFlushRevocations();
      showToast(
        res.attempted === 0
          ? '当前没有待重试的撤销任务'
          : `撤销队列刷新完成：尝试 ${res.attempted} 条，成功 ${res.succeeded} 条`,
      );
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '刷新撤销队列失败');
    } finally {
      setFlushingQueue(false);
    }
  };

  const canManageSdRow = (sd: CodeDeckDeptSharedDirDto) =>
    isBossOrAdmin || activeHeadDeptIds.includes(sd.departmentId);

  return (
    <div className="space-y-4">
      {/* OAuth 回调结果横幅 */}
      {oauthBanner ? (
        <div
          className="flex items-center justify-between gap-3 rounded-[13px] px-4 py-2.5 text-[13px]"
          style={{
            background: oauthBanner.status === 'ok' ? 'var(--oa-ok-soft)' : 'var(--oa-danger-soft)',
            color: oauthBanner.status === 'ok' ? 'var(--oa-ok)' : 'var(--oa-danger)',
          }}
        >
          <span>
            {oauthBanner.status === 'ok'
              ? `CodeDeck 平台账号授权绑定成功（连接 #${oauthBanner.connectionId ?? '—'}），实例列表已自动同步。`
              : `CodeDeck 平台授权未完成：${oauthBanner.reason || '未知原因'}`}
          </span>
          <button
            type="button"
            className="oa-icon-btn !w-6 !h-6 text-inherit"
            aria-label="关闭提示"
            onClick={() => setOauthBanner(null)}
          >
            <X size={14} strokeWidth={2} />
          </button>
        </div>
      ) : null}

      {/* 系统管理员顶部只读实例概览 */}
      {isSysadmin && instances.length > 0 ? (
        <div className="oa-sub-panel px-4 py-3 flex flex-wrap items-center gap-2.5">
          <div className="flex items-center gap-1.5 text-[12px] font-semibold mr-1" style={{ color: 'var(--oa-text-2)' }}>
            <Server size={14} strokeWidth={1.8} />
            <span>可用实例（只读）</span>
          </div>
          {instances.map((inst) => (
            <div key={inst.id} className="oa-metric-pill">
              <span
                className="w-1.5 h-1.5 rounded-full"
                style={{ background: inst.online ? 'var(--oa-ok)' : 'var(--oa-text-3)' }}
              />
              <span className="font-semibold" style={{ color: 'var(--oa-text)' }}>
                {inst.name}
              </span>
              {!inst.workspaceScopeSupported ? (
                <Chip tone="danger">需升级</Chip>
              ) : inst.bwrapAvailable ? (
                <span className="text-[11px]" style={{ color: 'var(--oa-text-3)' }}>
                  bwrap 可用
                </span>
              ) : (
                <span className="text-[11px]" style={{ color: 'var(--oa-warn)' }}>
                  无 bwrap
                </span>
              )}
              <span className="text-[11px] tabular-nums" style={{ color: 'var(--oa-text-3)' }}>
                {inst.assignedUserCount} 人 / {inst.sharedDirCount} 共享
              </span>
            </div>
          ))}
        </div>
      ) : null}

      {/* 顶部分段导航 + 快捷操作 */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <SegmentedControl options={tabOptions} value={tab} onChange={setTab} />

        <div className="flex flex-wrap items-center gap-2">
          {tab === 'user-workspaces' && isBossOrAdmin ? (
            <>
              <label className="flex items-center gap-1.5 text-[12px] cursor-pointer" style={{ color: 'var(--oa-text-2)' }}>
                <Switch checked={showRevokedUsers} onChange={setShowRevokedUsers} label="显示已撤销员工工作区" />
                <span>显示已撤销</span>
              </label>
              <Button variant="primary" pill onClick={openCreateWs} disabled={supportedInstances.length === 0}>
                <Plus size={14} strokeWidth={2.2} />
                <span>分配员工工作区</span>
              </Button>
            </>
          ) : null}

          {tab === 'dept-shared' ? (
            <>
              <label className="flex items-center gap-1.5 text-[12px] cursor-pointer" style={{ color: 'var(--oa-text-2)' }}>
                <Switch checked={showRevokedDepts} onChange={setShowRevokedDepts} label="显示已撤销部门共享目录" />
                <span>显示已撤销</span>
              </label>
              <Button
                variant="primary"
                pill
                onClick={openCreateSd}
                disabled={supportedInstances.length === 0 || manageableDepartments.length === 0}
              >
                <Plus size={14} strokeWidth={2.2} />
                <span>配置部门共享目录</span>
              </Button>
            </>
          ) : null}

          {tab === 'connections' && isBoss ? (
            <>
              <Button variant="glass" size="sm" pill onClick={() => void handleFlushRevocations()} disabled={flushingQueue}>
                <RefreshCw size={13} strokeWidth={1.9} className={flushingQueue ? 'animate-spin' : ''} />
                <span>刷新待重试撤销队列</span>
              </Button>
              <Button variant="tonal" size="sm" pill onClick={openPlatformModal}>
                <Link2 size={13.5} strokeWidth={1.9} />
                <span>绑定 CodeDeck 平台账号</span>
              </Button>
              <Button variant="primary" size="sm" pill onClick={() => setDirectModalOpen(true)}>
                <Plus size={14} strokeWidth={2.2} />
                <span>添加直连 VPS</span>
              </Button>
            </>
          ) : null}
        </div>
      </div>

      {error ? <ErrorBanner message={error} onRetry={loadAll} /> : null}

      {loading ? (
        <div className="py-12 flex items-center justify-center gap-2 text-[13px]" style={{ color: 'var(--oa-text-3)' }}>
          <Loader2 size={16} className="animate-spin" style={{ color: 'var(--oa-brand)' }} />
          <span>正在加载云端工作区配置…</span>
        </div>
      ) : null}

      {/* 子视图 1：员工工作区分配 */}
      {!loading && tab === 'user-workspaces' && isBossOrAdmin ? (
        <div className="space-y-3">
          {supportedInstances.length === 0 ? (
            <div
              className="rounded-[13px] px-4 py-3 flex items-center gap-2.5 text-[12.5px]"
              style={{ background: 'var(--oa-warn-soft)', color: 'var(--oa-warn)' }}
            >
              <AlertTriangle size={16} strokeWidth={2} className="shrink-0" />
              <span>
                当前没有支持隔离协议（workspaceScopeV1）的可用 CodeDeck 实例。
                {isBoss ? '请先在「平台与 VPS 连接」中绑定平台账号或添加直连 VPS。' : '请联系老板在「平台与 VPS 连接」中添加或升级实例。'}
              </span>
            </div>
          ) : null}

          {userWorkspaces.length === 0 ? (
            <EmptyState
              title="尚未分配任何员工云端工作区"
              description="绑定 VPS 上已有的个人目录（如历史项目目录）或新建目录，实现每位员工数据隔离并保留全部历史对话。"
              action={
                supportedInstances.length > 0 ? (
                  <Button variant="primary" pill onClick={openCreateWs}>
                    <Plus size={14} strokeWidth={2.2} />
                    <span>分配首个员工工作区</span>
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <div className="oa-table-wrap">
              <table className="oa-table">
                <thead>
                  <tr>
                    <th>员工</th>
                    <th>实例 / VPS 目录</th>
                    <th>展示名称</th>
                    <th>允许模型供应商</th>
                    <th>能力与状态</th>
                    <th className="text-right">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {userWorkspaces.map((ws) => (
                    <tr
                      key={ws.id}
                      onClick={() => {
                        if (ws.status === 'active') openEditWs(ws);
                      }}
                    >
                      <td>
                        <div className="font-semibold text-[13.5px]">{ws.userDisplayName}</div>
                        <div className="text-[11.5px] oa-mono" style={{ color: 'var(--oa-text-3)' }}>
                          {ws.username}
                          {ws.userStatus === 'disabled' ? ' · 账号已停用' : ''}
                        </div>
                      </td>
                      <td>
                        <div className="flex items-center gap-1.5 text-[12.5px] font-medium">
                          <Server size={12.5} strokeWidth={1.8} style={{ color: 'var(--oa-text-3)' }} />
                          <span>{ws.instanceName}</span>
                          {!ws.workspaceScopeSupported ? <Chip tone="danger">需升级</Chip> : null}
                        </div>
                        <div className="oa-mono text-[11px] truncate max-w-[260px]" style={{ color: 'var(--oa-text-3)' }} title={ws.directoryPath}>
                          {ws.directoryPath}
                        </div>
                      </td>
                      <td className="font-medium">{ws.label}</td>
                      <td>
                        <div className="flex flex-wrap gap-1 max-w-[240px]">
                          {ws.allowedProviders.map((pid) => (
                            <Chip key={pid} tone="neutral">
                              {providerLabel(pid)}
                            </Chip>
                          ))}
                        </div>
                      </td>
                      <td>
                        <div className="flex flex-wrap items-center gap-1.5 text-[11.5px]">
                          {ws.status === 'revoked' ? (
                            <Chip tone="danger">已撤销</Chip>
                          ) : (
                            <>
                              <span style={{ color: ws.allowTerminal ? 'var(--oa-text-2)' : 'var(--oa-text-3)' }}>
                                终端{ws.allowTerminal ? '开' : '关'}
                              </span>
                              <span style={{ color: 'var(--oa-text-3)' }}>·</span>
                              <span style={{ color: ws.allowCreateProject ? 'var(--oa-text-2)' : 'var(--oa-text-3)' }}>
                                新建项目{ws.allowCreateProject ? '开' : '关'}
                              </span>
                            </>
                          )}
                        </div>
                      </td>
                      <td className="text-right" onClick={(e) => e.stopPropagation()}>
                        {ws.status === 'active' ? (
                          <div className="inline-flex items-center gap-1.5">
                            <Button variant="glass" size="sm" onClick={() => openEditWs(ws)}>
                              <Pencil size={12.5} strokeWidth={1.9} />
                              <span>编辑</span>
                            </Button>
                            <Button variant="danger-glass" size="sm" onClick={() => setRevokeWsTarget(ws)}>
                              <span>撤销</span>
                            </Button>
                          </div>
                        ) : (
                          <span className="text-[11.5px] tabular-nums" style={{ color: 'var(--oa-text-3)' }}>
                            {formatTime(ws.revokedAt)}
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      ) : null}

      {/* 子视图 2：部门共享目录 */}
      {!loading && tab === 'dept-shared' ? (
        <div className="space-y-3">
          {deptSharedDirs.length === 0 ? (
            <EmptyState
              title="尚未配置任何部门共享目录"
              description="为部门挂载只读或读写共享资料库后，该部门在职成员打开 AI 工作台时将自动可见。"
              action={
                supportedInstances.length > 0 && manageableDepartments.length > 0 ? (
                  <Button variant="primary" pill onClick={openCreateSd}>
                    <Plus size={14} strokeWidth={2.2} />
                    <span>配置部门共享目录</span>
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <div className="oa-table-wrap">
              <table className="oa-table">
                <thead>
                  <tr>
                    <th>部门</th>
                    <th>实例 / VPS 目录</th>
                    <th>展示名称</th>
                    <th>访问模式</th>
                    <th>状态</th>
                    <th className="text-right">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {deptSharedDirs.map((sd) => {
                    const editable = sd.status === 'active' && canManageSdRow(sd);
                    return (
                      <tr
                        key={sd.id}
                        onClick={() => {
                          if (editable) openEditSd(sd);
                        }}
                      >
                        <td>
                          <div className="font-semibold text-[13.5px]">{sd.departmentName}</div>
                          {sd.departmentStatus === 'disabled' ? (
                            <Chip tone="danger">分支已停用</Chip>
                          ) : null}
                        </td>
                        <td>
                          <div className="flex items-center gap-1.5 text-[12.5px] font-medium">
                            <Server size={12.5} strokeWidth={1.8} style={{ color: 'var(--oa-text-3)' }} />
                            <span>{sd.instanceName}</span>
                          </div>
                          <div className="oa-mono text-[11px] truncate max-w-[280px]" style={{ color: 'var(--oa-text-3)' }} title={sd.directoryPath}>
                            {sd.directoryPath}
                          </div>
                        </td>
                        <td className="font-medium">{sd.label}</td>
                        <td>
                          {sd.accessMode === 'rw' ? (
                            <Chip tone="agent">
                              <FolderGit2 size={12} strokeWidth={1.8} />
                              <span>读写 (rw)</span>
                            </Chip>
                          ) : (
                            <Chip tone="neutral">
                              <FolderLock size={12} strokeWidth={1.8} />
                              <span>只读 (ro)</span>
                            </Chip>
                          )}
                        </td>
                        <td>
                          {sd.status === 'active' ? (
                            <span className="text-[12.5px]" style={{ color: 'var(--oa-text-2)' }}>
                              生效中
                            </span>
                          ) : (
                            <Chip tone="danger">已撤销</Chip>
                          )}
                        </td>
                        <td className="text-right" onClick={(e) => e.stopPropagation()}>
                          {editable ? (
                            <div className="inline-flex items-center gap-1.5">
                              <Button variant="glass" size="sm" onClick={() => openEditSd(sd)}>
                                <Pencil size={12.5} strokeWidth={1.9} />
                                <span>编辑</span>
                              </Button>
                              <Button variant="danger-glass" size="sm" onClick={() => setRevokeSdTarget(sd)}>
                                <span>撤销</span>
                              </Button>
                            </div>
                          ) : (
                            <span className="text-[11.5px] tabular-nums" style={{ color: 'var(--oa-text-3)' }}>
                              {sd.status === 'revoked' ? formatTime(sd.revokedAt) : '只读'}
                            </span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      ) : null}

      {/* 子视图 3：平台与 VPS 连接（仅老板可写） */}
      {!loading && tab === 'connections' && isBoss ? (
        <div className="space-y-5">
          {/* 连接列表 */}
          <section className="space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Cloud size={15} strokeWidth={1.9} style={{ color: 'var(--oa-brand)' }} />
                <h2 className="m-0 text-[14.5px] font-bold">已绑定的连接</h2>
                <span className="text-[12px] tabular-nums" style={{ color: 'var(--oa-text-3)' }}>
                  ({connections.length})
                </span>
              </div>
            </div>

            {connections.length === 0 ? (
              <EmptyState
                title="尚未绑定任何 CodeDeck 连接"
                description="您可以通过 OAuth 绑定 CodeDeck 平台账号自动同步名下所有 VPS 实例，或直接添加带桥接密钥的直连 VPS。"
                action={
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    <Button variant="tonal" pill onClick={openPlatformModal}>
                      <Link2 size={14} strokeWidth={1.9} />
                      <span>绑定 CodeDeck 平台账号</span>
                    </Button>
                    <Button variant="primary" pill onClick={() => setDirectModalOpen(true)}>
                      <Plus size={14} strokeWidth={2.2} />
                      <span>添加直连 VPS</span>
                    </Button>
                  </div>
                }
              />
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {connections.map((conn) => (
                  <div key={conn.id} className="oa-list-row space-y-2.5">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-bold text-[14px] truncate">{conn.name}</span>
                          <Chip tone={conn.mode === 'platform' ? 'brand' : 'agent'}>
                            {conn.mode === 'platform' ? 'CodeDeck 平台' : '直连 VPS'}
                          </Chip>
                          <Chip
                            tone={
                              conn.status === 'active'
                                ? 'neutral'
                                : conn.status === 'error'
                                  ? 'danger'
                                  : 'warn'
                            }
                          >
                            {conn.status === 'active' ? '已连接' : conn.status === 'error' ? '异常' : '已断开'}
                          </Chip>
                        </div>
                        <div className="oa-mono text-[11.5px] truncate" style={{ color: 'var(--oa-text-3)' }}>
                          {conn.mode === 'platform'
                            ? conn.accountEmail
                              ? `${conn.accountEmail} · ${conn.portalBaseUrl ?? ''}`
                              : conn.portalBaseUrl
                            : conn.directInstanceUrl}
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <Button
                          variant="glass"
                          size="sm"
                          onClick={() => void handleSyncConnection(conn)}
                          disabled={syncingConnId === conn.id}
                        >
                          <RefreshCw size={12.5} strokeWidth={1.9} className={syncingConnId === conn.id ? 'animate-spin' : ''} />
                          <span>同步实例</span>
                        </Button>
                        <Button variant="danger-glass" size="sm" onClick={() => setDeleteConnTarget(conn)}>
                          <Unlink size={12.5} strokeWidth={1.9} />
                          <span>解绑</span>
                        </Button>
                      </div>
                    </div>

                    {conn.lastError ? (
                      <div
                        className="rounded-[9px] px-2.5 py-1.5 text-[11.5px]"
                        style={{ background: 'var(--oa-danger-soft)', color: 'var(--oa-danger)' }}
                      >
                        {conn.lastError}
                      </div>
                    ) : null}

                    <div className="flex items-center gap-4 text-[11.5px] tabular-nums" style={{ color: 'var(--oa-text-3)' }}>
                      <span>实例数：{conn.instanceCount}</span>
                      <span>最近同步：{formatTime(conn.lastSyncedAt)}</span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* 实例列表与沙箱策略 */}
          <section className="space-y-2.5">
            <div className="flex items-center gap-2">
              <Server size={15} strokeWidth={1.9} style={{ color: 'var(--oa-brain)' }} />
              <h2 className="m-0 text-[14.5px] font-bold">VPS 实例与内核隔离策略</h2>
              <span className="text-[12px] tabular-nums" style={{ color: 'var(--oa-text-3)' }}>
                ({instances.length})
              </span>
            </div>

            {instances.length === 0 ? (
              <div
                className="rounded-[14px] p-5 text-center text-[13px]"
                style={{ background: 'var(--oa-surface-soft)', color: 'var(--oa-text-3)' }}
              >
                暂无实例数据。绑定连接后请点击「同步实例」。
              </div>
            ) : (
              <div className="oa-table-wrap">
                <table className="oa-table">
                  <thead>
                    <tr>
                      <th>实例名称与地址</th>
                      <th>在线态 / 协议</th>
                      <th>内核沙箱 (bwrap)</th>
                      <th>根目录与绑定统计</th>
                      <th>沙箱策略</th>
                    </tr>
                  </thead>
                  <tbody>
                    {instances.map((inst) => (
                      <tr key={inst.id} style={{ cursor: 'default' }}>
                        <td>
                          <div className="font-semibold text-[13.5px]">{inst.name}</div>
                          <div className="oa-mono text-[11px] truncate max-w-[240px]" style={{ color: 'var(--oa-text-3)' }} title={inst.baseUrl}>
                            {inst.baseUrl}
                          </div>
                          <div className="text-[11px]" style={{ color: 'var(--oa-text-3)' }}>
                            来源：{inst.connectionName}
                            {inst.version ? ` · v${inst.version}` : ''}
                          </div>
                        </td>
                        <td>
                          <div className="flex flex-col items-start gap-1">
                            <span className="inline-flex items-center gap-1.5 text-[12px]" style={{ color: 'var(--oa-text-2)' }}>
                              <span
                                className="w-1.5 h-1.5 rounded-full"
                                style={{ background: inst.online ? 'var(--oa-ok)' : 'var(--oa-text-3)' }}
                              />
                              <span>{inst.online ? '在线' : '离线'}</span>
                            </span>
                            {inst.workspaceScopeSupported ? (
                              <Chip tone="neutral">workspaceScopeV1 已就绪</Chip>
                            ) : (
                              <Chip tone="danger">需先升级 VPS 上的 CodeDeck</Chip>
                            )}
                          </div>
                        </td>
                        <td>
                          {inst.bwrapAvailable ? (
                            <span className="inline-flex items-center gap-1 text-[12px]" style={{ color: 'var(--oa-ok)' }}>
                              <ShieldCheck size={14} strokeWidth={2} />
                              <span>可用</span>
                            </span>
                          ) : (
                            <span
                              className="inline-flex items-center gap-1 text-[12px]"
                              style={{ color: 'var(--oa-warn)' }}
                              title={inst.bwrapReason || '未检测到 bwrap 可用'}
                            >
                              <ShieldAlert size={14} strokeWidth={2} />
                              <span>不可用</span>
                            </span>
                          )}
                        </td>
                        <td>
                          <div className="oa-mono text-[11px] truncate max-w-[220px]" style={{ color: 'var(--oa-text-3)' }} title={inst.workspacesRoot ?? ''}>
                            {inst.workspacesRoot || '未获取根目录'}
                          </div>
                          <div className="flex items-center gap-2.5 text-[11.5px] tabular-nums mt-0.5" style={{ color: 'var(--oa-text-2)' }}>
                            <span className="inline-flex items-center gap-1">
                              <Users size={11.5} strokeWidth={1.8} />
                              {inst.assignedUserCount} 员工
                            </span>
                            <span>{inst.sharedDirCount} 共享目录</span>
                          </div>
                        </td>
                        <td>
                          <select
                            aria-label={`调整 ${inst.name} 沙箱策略`}
                            className="oa-select !h-[32px] !py-0 !text-[12px] !w-[132px]"
                            value={inst.sandboxMode}
                            onChange={(e) => {
                              const nextMode = e.target.value as CodeDeckSandboxMode;
                              if (nextMode !== inst.sandboxMode) {
                                setSandboxChangeTarget({ instance: inst, nextMode });
                              }
                            }}
                          >
                            <option value="auto">自动启用</option>
                            <option value="strict">严格模式</option>
                            <option value="off">关闭</option>
                          </select>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </div>
      ) : null}

      {/* 弹框：绑定 CodeDeck 平台账号 */}
      <Modal
        open={platformModalOpen}
        onClose={() => setPlatformModalOpen(false)}
        title="绑定 CodeDeck 平台账号"
        subtitle="通过 OAuth 安全授权自动同步该账号下的所有 VPS 实例"
        wide
      >
        {!oauthSession ? (
          <form onSubmit={handleStartOAuth} className="space-y-3.5">
            <Field label="连接名称">
              <input
                className="oa-input"
                placeholder="如：公司 CodeDeck 主账号"
                value={platformName}
                onChange={(e) => setPlatformName(e.target.value)}
                required
              />
            </Field>
            <Field label="CodeDeck 平台地址">
              <input
                className="oa-input oa-mono"
                placeholder="https://www.codedeck.top"
                value={platformUrl}
                onChange={(e) => setPlatformUrl(e.target.value)}
                required
              />
            </Field>
            <div className="flex items-center justify-between gap-3 rounded-[12px] p-3" style={{ background: 'var(--oa-surface-soft)' }}>
              <div className="min-w-0">
                <div className="text-[12.5px] font-semibold">内网手动复制授权码模式（可选）</div>
                <div className="text-[11.5px]" style={{ color: 'var(--oa-text-3)' }}>
                  若本 OA 部署在纯内网无法接收平台公网回调，请开启此选项手动粘贴授权码。
                </div>
              </div>
              <Switch checked={platformManualMode} onChange={setPlatformManualMode} label="内网手动复制授权码模式" />
            </div>
            <div className="flex justify-end gap-2 pt-1">
              <Button variant="glass" onClick={() => setPlatformModalOpen(false)} disabled={platformBusy}>
                取消
              </Button>
              <Button variant="primary" type="submit" disabled={platformBusy}>
                {platformBusy ? <Loader2 size={14} className="animate-spin" /> : <Link2 size={14} strokeWidth={1.9} />}
                <span>生成授权链接</span>
              </Button>
            </div>
          </form>
        ) : (
          <div className="space-y-4">
            {/* 4 位防钓鱼配对确认码（高对比等宽保险卡） */}
            <div className="oa-secret-card space-y-2.5">
              <div className="flex items-center gap-2 font-bold text-[13.5px]">
                <KeyRound size={15} strokeWidth={2} />
                <span>防钓鱼安全配对确认码</span>
              </div>
              <div className="text-[12px] opacity-90">
                打开授权页面时，请核对页面显示的 4 位配对码与下方完全一致后再点击同意授权：
              </div>
              <div
                className="rounded-[12px] px-4 py-3 text-center oa-mono text-[28px] font-extrabold tracking-[0.35em] select-all"
                style={{
                  background: 'var(--oa-terminal-bg)',
                  color: 'var(--oa-terminal-text)',
                  border: '1px solid var(--oa-terminal-border)',
                }}
              >
                {oauthSession.pairCode}
              </div>
              <div className="flex items-center justify-between gap-2 pt-1">
                <span className="text-[11.5px] opacity-80 tabular-nums">
                  有效期至：{formatTime(oauthSession.expiresAt)}
                </span>
                <Button
                  variant="primary"
                  size="sm"
                  pill
                  onClick={() => window.open(oauthSession.authorizeUrl, '_blank', 'noopener,noreferrer')}
                >
                  <ExternalLink size={13} strokeWidth={2} />
                  <span>前往 CodeDeck 平台授权</span>
                </Button>
              </div>
            </div>

            {/* 手动粘贴授权码完成绑定 */}
            <form onSubmit={handleCompleteOAuth} className="space-y-3 pt-1" style={{ borderTop: '1px solid var(--oa-hairline)' }}>
              <Field
                label="手动完成授权（可选）"
                hint="内网或无法自动跳回时粘贴授权码"
              >
                <input
                  className="oa-input oa-mono"
                  placeholder="粘贴 CodeDeck 平台返回的授权码…"
                  value={manualAuthCode}
                  onChange={(e) => setManualAuthCode(e.target.value)}
                />
              </Field>
              <div className="flex justify-end gap-2">
                <Button variant="glass" onClick={() => setPlatformModalOpen(false)} disabled={platformBusy}>
                  关闭（等待回调）
                </Button>
                <Button variant="primary" type="submit" disabled={platformBusy || !manualAuthCode.trim()}>
                  {platformBusy ? <Loader2 size={14} className="animate-spin" /> : null}
                  <span>完成授权绑定</span>
                </Button>
              </div>
            </form>
          </div>
        )}
      </Modal>

      {/* 弹框：添加直连 VPS */}
      <Modal
        open={directModalOpen}
        onClose={() => setDirectModalOpen(false)}
        title="添加直连 VPS 实例"
        subtitle="直接通过桥接密钥连接私有部署的 CodeDeck 实例"
      >
        <form onSubmit={handleCreateDirect} className="space-y-3.5">
          <Field label="实例名称">
            <input
              className="oa-input"
              placeholder="如：公司研发主 VPS"
              value={directName}
              onChange={(e) => setDirectName(e.target.value)}
              required
            />
          </Field>
          <Field label="VPS 实例地址">
            <input
              className="oa-input oa-mono"
              placeholder="https://vps.example.com"
              value={directUrl}
              onChange={(e) => setDirectUrl(e.target.value)}
              required
            />
          </Field>
          <Field label="桥接密钥" hint="对应 VPS 环境变量 CODEDECK_OA_BRIDGE_SECRET">
            <input
              type="password"
              className="oa-input oa-mono"
              placeholder="输入强随机桥接密钥"
              value={directSecret}
              onChange={(e) => setDirectSecret(e.target.value)}
              required
            />
          </Field>
          <Field label="沙箱隔离策略">
            <select
              className="oa-select"
              value={directSandbox}
              onChange={(e) => setDirectSandbox(e.target.value as CodeDeckSandboxMode)}
            >
              <option value="auto">自动启用（推荐）</option>
              <option value="strict">严格模式（强制 bwrap）</option>
              <option value="off">关闭</option>
            </select>
          </Field>
          <div className="flex justify-end gap-2 pt-1">
            <Button variant="glass" onClick={() => setDirectModalOpen(false)} disabled={directBusy}>
              取消
            </Button>
            <Button variant="primary" type="submit" disabled={directBusy}>
              {directBusy ? <Loader2 size={14} className="animate-spin" /> : null}
              <span>测试并添加实例</span>
            </Button>
          </div>
        </form>
      </Modal>

      {/* Drawer：分配/编辑员工工作区 */}
      <Drawer
        open={wsDrawerOpen}
        onClose={() => setWsDrawerOpen(false)}
        title={editingWs ? `编辑工作区 · ${editingWs.userDisplayName}` : '分配员工云端工作区'}
        subtitle={editingWs ? `${editingWs.instanceName} · ${editingWs.username}` : '为员工绑定专属 VPS 目录与 AI 权限'}
        footer={
          <>
            <Button variant="glass" onClick={() => setWsDrawerOpen(false)} disabled={wsBusy}>
              取消
            </Button>
            <Button variant="primary" type="submit" form="ws-assign-form" disabled={wsBusy}>
              {wsBusy ? <Loader2 size={14} className="animate-spin" /> : null}
              <span>{editingWs ? '保存修改' : '确认分配'}</span>
            </Button>
          </>
        }
      >
        <form id="ws-assign-form" onSubmit={handleSaveWs} className="space-y-4">
          {!editingWs ? (
            <>
              <Field label="目标员工" hint={isSysadmin ? '已自动过滤特权账号与本人' : undefined}>
                <select
                  className="oa-select"
                  value={wsUserId}
                  onChange={(e) => setWsUserId(Number(e.target.value))}
                  required
                >
                  <option value={0} disabled>
                    请选择员工…
                  </option>
                  {assignableUsers.map((u) => (
                    <option key={u.id} value={u.id}>
                      {u.displayName}（{u.username}）
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="目标 CodeDeck 实例">
                <select
                  className="oa-select"
                  value={wsInstanceId}
                  onChange={(e) => {
                    setWsInstanceId(Number(e.target.value));
                    setWsDirPath('');
                  }}
                  required
                >
                  <option value={0} disabled>
                    请选择实例…
                  </option>
                  {instances.map((inst) => (
                    <option key={inst.id} value={inst.id} disabled={!inst.workspaceScopeSupported}>
                      {inst.name}
                      {!inst.workspaceScopeSupported ? '（需先升级）' : !inst.online ? '（离线）' : ''}
                    </option>
                  ))}
                </select>
              </Field>
            </>
          ) : null}

          <RemoteDirectoryPicker
            instanceId={wsInstanceId || null}
            value={wsDirPath}
            onChange={setWsDirPath}
            defaultParentSubdir="workspaces"
            allowManualPath={isBossOrAdmin}
            currentTargetLabel={editingWs?.username}
          />

          <Field label="工作区展示名称" hint="可选，默认取目录名">
            <input
              className="oa-input"
              placeholder="如：我的研发工作区"
              value={wsLabel}
              onChange={(e) => setWsLabel(e.target.value)}
            />
          </Field>

          <div className="space-y-1.5">
            <div className="text-[12.5px] font-semibold" style={{ color: 'var(--oa-text)' }}>
              允许使用的 AI 供应商
            </div>
            <div className="flex flex-wrap gap-1.5">
              {PROVIDER_OPTIONS.map((p) => {
                const active = wsProviders.includes(p.id);
                return (
                  <button
                    key={p.id}
                    type="button"
                    className={`oa-chip cursor-pointer border transition-colors ${
                      active ? 'oa-chip-brand' : 'oa-chip-neutral'
                    }`}
                    style={{
                      borderColor: active ? 'var(--oa-brand)' : 'var(--oa-hairline)',
                    }}
                    onClick={() => toggleProvider(p.id)}
                  >
                    {active ? <Check size={11.5} strokeWidth={2.4} /> : null}
                    <span>{p.label}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="space-y-2.5 pt-1" style={{ borderTop: '1px solid var(--oa-hairline)' }}>
            <div className="flex items-center justify-between gap-3">
              <div>
                <div className="text-[13px] font-semibold">允许使用终端</div>
                <div className="text-[11.5px]" style={{ color: 'var(--oa-text-3)' }}>
                  控制员工是否可在隔离工作台打开 Shell 终端
                </div>
              </div>
              <Switch checked={wsAllowTerminal} onChange={setWsAllowTerminal} label="允许使用终端" />
            </div>
            <div className="flex items-center justify-between gap-3">
              <div>
                <div className="text-[13px] font-semibold">允许新建子项目</div>
                <div className="text-[11.5px]" style={{ color: 'var(--oa-text-3)' }}>
                  仅允许在个人根目录下创建子项目目录
                </div>
              </div>
              <Switch checked={wsAllowCreateProject} onChange={setWsAllowCreateProject} label="允许新建子项目" />
            </div>
          </div>
        </form>
      </Drawer>

      {/* Drawer：配置/编辑部门共享目录 */}
      <Drawer
        open={sdDrawerOpen}
        onClose={() => setSdDrawerOpen(false)}
        title={editingSd ? `编辑共享目录 · ${editingSd.departmentName}` : '配置部门共享目录'}
        subtitle={
          isBossOrAdmin
            ? '部门在职成员打开工作台时自动挂载'
            : '仅可管理本人负责的部门，且仅限从远端目录列表选择或新建'
        }
        footer={
          <>
            <Button variant="glass" onClick={() => setSdDrawerOpen(false)} disabled={sdBusy}>
              取消
            </Button>
            <Button variant="primary" type="submit" form="sd-assign-form" disabled={sdBusy}>
              {sdBusy ? <Loader2 size={14} className="animate-spin" /> : null}
              <span>{editingSd ? '保存修改' : '确认配置'}</span>
            </Button>
          </>
        }
      >
        <form id="sd-assign-form" onSubmit={handleSaveSd} className="space-y-4">
          {!editingSd ? (
            <>
              <Field label="归属部门">
                <select
                  className="oa-select"
                  value={sdDeptId}
                  onChange={(e) => setSdDeptId(Number(e.target.value))}
                  required
                >
                  <option value={0} disabled>
                    请选择部门…
                  </option>
                  {manageableDepartments.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.name}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="目标 CodeDeck 实例">
                <select
                  className="oa-select"
                  value={sdInstanceId}
                  onChange={(e) => {
                    setSdInstanceId(Number(e.target.value));
                    setSdDirPath('');
                  }}
                  required
                >
                  <option value={0} disabled>
                    请选择实例…
                  </option>
                  {instances.map((inst) => (
                    <option key={inst.id} value={inst.id} disabled={!inst.workspaceScopeSupported}>
                      {inst.name}
                      {!inst.workspaceScopeSupported ? '（需先升级）' : !inst.online ? '（离线）' : ''}
                    </option>
                  ))}
                </select>
              </Field>
            </>
          ) : null}

          <RemoteDirectoryPicker
            instanceId={sdInstanceId || null}
            value={sdDirPath}
            onChange={setSdDirPath}
            defaultParentSubdir="shared"
            allowManualPath={isBossOrAdmin}
            currentTargetLabel={editingSd ? `${editingSd.departmentName}共享目录` : undefined}
          />

          <div className="space-y-1.5">
            <div className="text-[12.5px] font-semibold" style={{ color: 'var(--oa-text)' }}>
              访问模式
            </div>
            <div className="grid grid-cols-1 gap-2">
              <button
                type="button"
                className={`oa-list-row clickable text-left !p-2.5 ${sdAccessMode === 'ro' ? 'selected' : ''}`}
                onClick={() => setSdAccessMode('ro')}
              >
                <div className="flex items-center gap-1.5 font-semibold text-[12.5px]">
                  <FolderLock size={13.5} strokeWidth={1.9} />
                  <span>只读（推荐，可看文件与让 AI 查阅资料）</span>
                </div>
              </button>
              <button
                type="button"
                className={`oa-list-row clickable text-left !p-2.5 ${sdAccessMode === 'rw' ? 'selected' : ''}`}
                onClick={() => setSdAccessMode('rw')}
              >
                <div className="flex items-center gap-1.5 font-semibold text-[12.5px]">
                  <FolderGit2 size={13.5} strokeWidth={1.9} />
                  <span>读写（部门协同编辑）</span>
                </div>
              </button>
            </div>
          </div>

          <Field label="共享目录展示名" hint="可选，默认「部门名共享资料」">
            <input
              className="oa-input"
              placeholder="如：设计规范与素材库"
              value={sdLabel}
              onChange={(e) => setSdLabel(e.target.value)}
            />
          </Field>
        </form>
      </Drawer>

      {/* 高危确认弹框：解绑连接 */}
      <ConfirmModal
        open={!!deleteConnTarget}
        onClose={() => setDeleteConnTarget(null)}
        title={`解绑连接「${deleteConnTarget?.name ?? ''}」`}
        impact={`将断开该连接并移除其下 ${deleteConnTarget?.instanceCount ?? 0} 台关联实例的授权，依赖这些实例的员工将立即无法启动 AI 工作台（VPS 磁盘上的历史文件不会被删除）。`}
        confirmLabel="解绑此连接"
        onConfirm={async () => {
          if (!deleteConnTarget) return;
          try {
            await api.codeDeckDeleteConnection(deleteConnTarget.id);
            showToast(`已解绑连接「${deleteConnTarget.name}」`);
            setDeleteConnTarget(null);
            await loadAll();
          } catch (err) {
            showToast(err instanceof ApiError ? err.message : '解绑失败');
          }
        }}
      />

      {/* 高危确认弹框：变更实例沙箱策略 */}
      <ConfirmModal
        open={!!sandboxChangeTarget}
        onClose={() => setSandboxChangeTarget(null)}
        title={`调整「${sandboxChangeTarget?.instance.name ?? ''}」沙箱策略`}
        impact={
          sandboxChangeTarget
            ? `将沙箱模式从「${SANDBOX_MODE_META[sandboxChangeTarget.instance.sandboxMode].label}」切换为「${SANDBOX_MODE_META[sandboxChangeTarget.nextMode].label}」。${SANDBOX_MODE_META[sandboxChangeTarget.nextMode].desc}${
                sandboxChangeTarget.nextMode === 'off' ? ' 关闭隔离可能增加跨目录误操作风险。' : ''
              }`
            : ''
        }
        confirmLabel={sandboxChangeTarget ? `切换为${SANDBOX_MODE_META[sandboxChangeTarget.nextMode].label}` : '确认切换'}
        danger={sandboxChangeTarget?.nextMode === 'off'}
        onConfirm={async () => {
          if (!sandboxChangeTarget) return;
          try {
            await api.codeDeckUpdateInstanceSandbox(sandboxChangeTarget.instance.id, sandboxChangeTarget.nextMode);
            showToast(`已将「${sandboxChangeTarget.instance.name}」沙箱策略更新为${SANDBOX_MODE_META[sandboxChangeTarget.nextMode].label}`);
            setSandboxChangeTarget(null);
            await loadAll();
          } catch (err) {
            showToast(err instanceof ApiError ? err.message : '调整沙箱策略失败');
          }
        }}
      />

      {/* 高危确认弹框：撤销员工工作区 */}
      <ConfirmModal
        open={!!revokeWsTarget}
        onClose={() => setRevokeWsTarget(null)}
        title={`撤销「${revokeWsTarget?.userDisplayName ?? ''}」的个人工作区`}
        impact={`将立即吊销该员工在「${revokeWsTarget?.instanceName ?? ''}」的在线会话，并使其无法再打开目录「${revokeWsTarget?.directoryPath ?? ''}」（VPS 磁盘文件保留不删）。`}
        confirmLabel="撤销该工作区"
        onConfirm={async () => {
          if (!revokeWsTarget) return;
          try {
            await api.codeDeckRevokeUserWorkspace(revokeWsTarget.id);
            showToast(`已撤销「${revokeWsTarget.userDisplayName}」的云端工作区`);
            setRevokeWsTarget(null);
            await loadAll();
          } catch (err) {
            showToast(err instanceof ApiError ? err.message : '撤销工作区失败');
          }
        }}
      />

      {/* 高危确认弹框：撤销部门共享目录 */}
      <ConfirmModal
        open={!!revokeSdTarget}
        onClose={() => setRevokeSdTarget(null)}
        title={`撤销「${revokeSdTarget?.departmentName ?? ''}」共享目录`}
        impact={`将立即取消该部门成员对「${revokeSdTarget?.directoryPath ?? ''}」的共享挂载，并通知相关在线工作台重新同步权限（VPS 磁盘文件保留不删）。`}
        confirmLabel="撤销共享目录"
        onConfirm={async () => {
          if (!revokeSdTarget) return;
          try {
            await api.codeDeckRevokeDeptSharedDir(revokeSdTarget.id);
            showToast(`已撤销「${revokeSdTarget.departmentName}」共享目录`);
            setRevokeSdTarget(null);
            await loadAll();
          } catch (err) {
            showToast(err instanceof ApiError ? err.message : '撤销共享目录失败');
          }
        }}
      />
    </div>
  );
}
