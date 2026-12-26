/**
 * NAS 资料库（全员可见 · 受控 NAS 文件门户）。
 *
 * 安全与交互准则：
 * 1. 所有图片预览严格走同源 URL `<img src="/api/nas/spaces/:id/preview?path=..." />`，
 *    严禁 URL.createObjectURL / blob:，以 100% 兼容生产 CSP `img-src 'self' data:`；
 * 2. 所有文本预览严格在 `<pre>` 纯文本渲染，严禁 dangerouslySetInnerHTML；
 * 3. 收到 SSE `authz_changed`（authzEpoch 递增）时，立即关闭打开中的预览/操作弹窗并重拉列表，
 *    防止撤权后页面残留旧内容；
 * 4. 空间/目录/预览请求全部使用递增序号 ref 丢弃过期异步响应，杜绝竞态串台。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowUp,
  ChevronRight,
  Clock,
  Download,
  ExternalLink,
  Eye,
  File as FileIcon,
  FileImage,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  HardDrive,
  Loader2,
  Lock,
  Pencil,
  RefreshCw,
  Search,
  Server,
  Trash2,
  Upload,
  WifiOff,
  X,
} from 'lucide-react';
import type {
  NasFileEntryDto,
  NasSpaceDto,
  NasSpaceType,
  NasStatusDto,
  NasTextPreviewDto,
  UserDto,
} from '../../../src/shared/api.js';
import { api, ApiError, isUploadAbortedError, type NasUploadProgress } from '../api.js';
import { formatTime, isDeptHead } from '../util.js';
import {
  Button,
  Chip,
  ConfirmModal,
  Drawer,
  EmptyState,
  ErrorBanner,
  Field,
  Modal,
  useToast,
  type NavRoute,
} from '../components/ui/index.js';

function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes === 0) return '0 B';
  if (bytes >= 1024 * 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024 / 1024 / 1024).toFixed(2)} TB`;
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function formatSpeed(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return '测速中…';
  return `${formatBytes(bytesPerSec)}/s`;
}

function formatEta(remainingBytes: number, speedBytesPerSec: number): string {
  if (remainingBytes <= 0) return '即将完成';
  if (!Number.isFinite(speedBytesPerSec) || speedBytesPerSec <= 0) return '预计时间计算中…';
  const secs = Math.max(1, Math.ceil(remainingBytes / speedBytesPerSec));
  if (secs < 60) return `剩余约 ${secs} 秒`;
  const mins = Math.floor(secs / 60);
  const remSecs = secs % 60;
  if (mins < 60) return remSecs > 0 ? `剩余约 ${mins} 分 ${remSecs} 秒` : `剩余约 ${mins} 分钟`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `剩余约 ${hours} 小时 ${remMins} 分钟` : `剩余约 ${hours} 小时`;
}

interface UploadUiState extends NasUploadProgress {
  fileIndex: number;
  totalFiles: number;
  fileName: string;
}

const UPLOAD_CHUNK_THRESHOLD_BYTES = 16 * 1024 * 1024;

function spaceTypeLabel(t: NasSpaceType): string {
  if (t === 'department') return '部门';
  if (t === 'company') return '全公司';
  return '专项';
}

function formatExpiryCountdown(expiresAt: number | null, nowMs: number): string | null {
  if (!expiresAt) return null;
  const diff = expiresAt - nowMs;
  if (diff <= 0) return '已过期';
  const totalMin = Math.floor(diff / 60000);
  const days = Math.floor(totalMin / (60 * 24));
  const hours = Math.floor((totalMin % (60 * 24)) / 60);
  const mins = totalMin % 60;
  if (days > 0) return `剩余 ${days} 天${hours > 0 ? ` ${hours} 小时` : ''}`;
  if (hours > 0) return `剩余 ${hours} 小时${mins > 0 ? ` ${mins} 分钟` : ''}`;
  if (mins > 0) return `剩余 ${mins} 分钟`;
  return '即将过期';
}

function renderEntryIcon(entry: NasFileEntryDto) {
  if (entry.kind === 'dir') {
    return <Folder size={17} strokeWidth={1.75} style={{ color: 'var(--oa-brand)' }} className="shrink-0" />;
  }
  if (entry.previewKind === 'image') {
    return <FileImage size={17} strokeWidth={1.75} style={{ color: 'var(--oa-agent)' }} className="shrink-0" />;
  }
  if (entry.previewKind === 'text') {
    return <FileText size={17} strokeWidth={1.75} style={{ color: 'var(--oa-text-2)' }} className="shrink-0" />;
  }
  return <FileIcon size={17} strokeWidth={1.75} style={{ color: 'var(--oa-text-3)' }} className="shrink-0" />;
}

export function NasFilesPage({
  user,
  refreshTick,
  authzEpoch,
  onNavigate,
}: {
  user: UserDto;
  refreshTick: number;
  authzEpoch: number;
  onNavigate: (r: NavRoute) => void;
}) {
  const { showToast } = useToast();
  const isBossOrAdmin = user.role === 'boss' || user.role === 'sysadmin';
  const canOpenAdmin = isBossOrAdmin || isDeptHead(user);

  const [status, setStatus] = useState<NasStatusDto | null>(null);
  const [spaces, setSpaces] = useState<NasSpaceDto[]>([]);
  const [selectedSpaceId, setSelectedSpaceId] = useState<number | null>(null);
  const [currentPath, setCurrentPath] = useState('');
  const [entries, setEntries] = useState<NasFileEntryDto[]>([]);
  const [maxUploadBytes, setMaxUploadBytes] = useState<number>(100 * 1024 * 1024);

  const [loadingInit, setLoadingInit] = useState(true);
  const [loadingFiles, setLoadingFiles] = useState(false);
  const [initError, setInitError] = useState('');
  const [filesError, setFilesError] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [nowMs, setNowMs] = useState(() => Date.now());

  // 上传状态
  const uploadInputRef = useRef<HTMLInputElement>(null);
  const uploadAbortRef = useRef<AbortController | null>(null);
  const uploadAbortReasonRef = useRef<'user' | 'authz' | 'unmount' | null>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadState, setUploadState] = useState<UploadUiState | null>(null);

  // 预览抽屉状态
  const [previewEntry, setPreviewEntry] = useState<NasFileEntryDto | null>(null);
  const [previewSpaceId, setPreviewSpaceId] = useState<number | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState('');
  const [previewTextData, setPreviewTextData] = useState<NasTextPreviewDto | null>(null);
  const [previewBinaryFallback, setPreviewBinaryFallback] = useState(false);
  const [previewImgFailed, setPreviewImgFailed] = useState(false);

  // 写操作弹框状态
  const [mkdirOpen, setMkdirOpen] = useState(false);
  const [mkdirName, setMkdirName] = useState('');
  const [mkdirBusy, setMkdirBusy] = useState(false);

  const [renameTarget, setRenameTarget] = useState<NasFileEntryDto | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [renameBusy, setRenameBusy] = useState(false);

  const [deleteTarget, setDeleteTarget] = useState<NasFileEntryDto | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);

  // 防竞态请求序号与当前浏览位置快照
  const spacesReqSeqRef = useRef(0);
  const filesReqSeqRef = useRef(0);
  const previewReqSeqRef = useRef(0);
  const prevAuthzEpochRef = useRef(authzEpoch);
  const selectedSpaceIdRef = useRef<number | null>(selectedSpaceId);
  const currentPathRef = useRef<string>(currentPath);

  useEffect(() => {
    selectedSpaceIdRef.current = selectedSpaceId;
  }, [selectedSpaceId]);

  useEffect(() => {
    currentPathRef.current = currentPath;
  }, [currentPath]);

  // 每分钟更新一次倒计时基准时间
  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);

  const closePreview = useCallback(() => {
    previewReqSeqRef.current += 1;
    setPreviewEntry(null);
    setPreviewSpaceId(null);
    setPreviewLoading(false);
    setPreviewError('');
    setPreviewTextData(null);
    setPreviewBinaryFallback(false);
    setPreviewImgFailed(false);
  }, []);

  const loadSpaces = useCallback(async () => {
    const seq = ++spacesReqSeqRef.current;
    setInitError('');
    try {
      const [st, spRes] = await Promise.all([api.nasStatus(), api.nasListSpaces('accessible')]);
      if (seq !== spacesReqSeqRef.current) return;
      setStatus(st);
      setMaxUploadBytes(st.maxUploadBytes);
      setSpaces(spRes.spaces);
      setSelectedSpaceId((prev) => {
        if (prev && spRes.spaces.some((s) => s.id === prev)) return prev;
        const nextId = spRes.spaces[0]?.id ?? null;
        if (nextId !== prev) {
          setCurrentPath('');
          setSearchQuery('');
        }
        return nextId;
      });
    } catch (e) {
      if (seq !== spacesReqSeqRef.current) return;
      setInitError(e instanceof ApiError ? e.message : '加载 NAS 资料空间失败。');
    } finally {
      if (seq === spacesReqSeqRef.current) {
        setLoadingInit(false);
      }
    }
  }, []);

  const activeSpace = useMemo(
    () => spaces.find((s) => s.id === selectedSpaceId) ?? null,
    [spaces, selectedSpaceId],
  );

  const loadFiles = useCallback(async (spaceId: number, relPath: string, opts?: { silent?: boolean }) => {
    const seq = ++filesReqSeqRef.current;
    if (!opts?.silent) setLoadingFiles(true);
    setFilesError('');
    try {
      const res = await api.nasListFiles(spaceId, relPath);
      if (seq !== filesReqSeqRef.current) return;
      if (selectedSpaceIdRef.current !== spaceId || currentPathRef.current !== relPath) return;
      setEntries(res.entries);
      setMaxUploadBytes(res.maxUploadBytes);
      // 同步最新的空间权限/在线状态
      setSpaces((prev) => prev.map((s) => (s.id === res.space.id ? res.space : s)));
    } catch (e) {
      if (seq !== filesReqSeqRef.current) return;
      if (selectedSpaceIdRef.current !== spaceId || currentPathRef.current !== relPath) return;
      setEntries([]);
      setFilesError(e instanceof ApiError ? e.message : '读取目录内容失败。');
    } finally {
      if (seq === filesReqSeqRef.current) {
        setLoadingFiles(false);
      }
    }
  }, []);

  // 初次加载与 SSE 刷新（尽量保留当前浏览上下文，不打断输入弹窗）
  useEffect(() => {
    void loadSpaces();
  }, [loadSpaces, refreshTick]);

  // authz_changed 安全回收：立即中止上传、关闭预览与所有操作弹框并清空旧缓存
  useEffect(() => {
    if (authzEpoch === prevAuthzEpochRef.current) return;
    prevAuthzEpochRef.current = authzEpoch;
    if (uploadAbortRef.current) {
      uploadAbortReasonRef.current = 'authz';
      uploadAbortRef.current.abort();
    }
    closePreview();
    setMkdirOpen(false);
    setMkdirName('');
    setRenameTarget(null);
    setRenameValue('');
    setDeleteTarget(null);
    filesReqSeqRef.current += 1;
    setEntries([]);
    setFilesError('');
    void loadSpaces();
  }, [authzEpoch, closePreview, loadSpaces]);

  // 组件卸载时中止进行中的上传请求
  useEffect(() => {
    return () => {
      if (uploadAbortRef.current) {
        uploadAbortReasonRef.current = 'unmount';
        uploadAbortRef.current.abort();
      }
    };
  }, []);

  // 选中空间或目录变更时加载文件列表
  useEffect(() => {
    if (!status?.enabled || !selectedSpaceId) {
      filesReqSeqRef.current += 1;
      setEntries([]);
      setFilesError('');
      return;
    }
    const targetSpace = spaces.find((s) => s.id === selectedSpaceId);
    if (targetSpace && !targetSpace.mountOnline) {
      filesReqSeqRef.current += 1;
      setEntries([]);
      setFilesError('该空间所属 NAS 挂载卷当前处于离线状态，暂时无法读取目录内容。');
      return;
    }
    void loadFiles(selectedSpaceId, currentPath);
    // 刻意仅在空间 ID、路径或权限变更时重拉，避免 SSE 刷新 spaces 对象引用造成重复闪烁
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status?.enabled, selectedSpaceId, currentPath, authzEpoch]);

  // 切换空间时重置路径与搜索
  const handleSelectSpace = (space: NasSpaceDto) => {
    if (space.id === selectedSpaceId) return;
    closePreview();
    setSelectedSpaceId(space.id);
    setCurrentPath('');
    setSearchQuery('');
    setFilesError('');
  };

  const breadcrumbs = useMemo(() => {
    if (!currentPath) return [];
    const parts = currentPath.split('/').filter(Boolean);
    return parts.map((label, idx) => ({
      label,
      path: parts.slice(0, idx + 1).join('/'),
    }));
  }, [currentPath]);

  const filteredEntries = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const sorted = [...entries].sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
      return a.name.localeCompare(b.name, 'zh-CN');
    });
    if (!q) return sorted;
    return sorted.filter((e) => e.name.toLowerCase().includes(q));
  }, [entries, searchQuery]);

  const canWrite = !!activeSpace && activeSpace.myAccess === 'rw' && activeSpace.mountOnline && activeSpace.status === 'active';

  const openPreview = async (entry: NasFileEntryDto) => {
    if (!activeSpace || entry.kind !== 'file') return;
    const seq = ++previewReqSeqRef.current;
    setPreviewEntry(entry);
    setPreviewSpaceId(activeSpace.id);
    setPreviewError('');
    setPreviewTextData(null);
    setPreviewBinaryFallback(false);
    setPreviewImgFailed(false);

    if (entry.previewKind === 'image') {
      setPreviewLoading(false);
      return;
    }
    if (entry.previewKind === 'none') {
      setPreviewLoading(false);
      setPreviewBinaryFallback(true);
      return;
    }
    setPreviewLoading(true);
    try {
      const res = await api.nasPreviewText(activeSpace.id, entry.relativePath);
      if (seq !== previewReqSeqRef.current) return;
      if (res.mode === 'text') {
        setPreviewTextData(res.preview);
      } else {
        setPreviewBinaryFallback(true);
      }
    } catch (e) {
      if (seq !== previewReqSeqRef.current) return;
      setPreviewError(e instanceof ApiError ? e.message : '加载文件预览失败。');
    } finally {
      if (seq === previewReqSeqRef.current) {
        setPreviewLoading(false);
      }
    }
  };

  const handleCancelUpload = () => {
    if (!uploadAbortRef.current) return;
    uploadAbortReasonRef.current = 'user';
    uploadAbortRef.current.abort();
  };

  const handleFilesSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const fileList = e.target.files;
    if (!fileList || fileList.length === 0 || !activeSpace) return;
    // 防重入：已有上传任务进行中时忽略重复触发
    if (uploadAbortRef.current) {
      e.target.value = '';
      return;
    }
    const files = Array.from(fileList);
    // 重置 input，以便下次可重复选择同名文件
    e.target.value = '';

    const oversized: string[] = [];
    const validFiles: File[] = [];
    for (const f of files) {
      if (f.size > maxUploadBytes) {
        oversized.push(`${f.name}（${formatBytes(f.size)}）`);
      } else {
        validFiles.push(f);
      }
    }

    if (oversized.length > 0) {
      showToast(`已跳过超限文件（上限 ${formatBytes(maxUploadBytes)}）：${oversized.join('、')}`);
    }
    if (validFiles.length === 0) return;

    const targetSpaceId = activeSpace.id;
    const targetDir = currentPath;
    const controller = new AbortController();
    uploadAbortRef.current = controller;
    uploadAbortReasonRef.current = null;
    setUploading(true);
    let okCount = 0;
    let cancelled = false;
    try {
      for (let i = 0; i < validFiles.length; i += 1) {
        if (controller.signal.aborted) {
          cancelled = true;
          break;
        }
        const f = validFiles[i];
        const isChunked = f.size > UPLOAD_CHUNK_THRESHOLD_BYTES;
        setUploadState({
          fileIndex: i + 1,
          totalFiles: validFiles.length,
          fileName: f.name,
          loadedBytes: 0,
          totalBytes: f.size,
          percent: 0,
          speedBytesPerSec: 0,
          resumed: false,
          chunked: isChunked,
        });
        try {
          await api.nasUploadFile(targetSpaceId, targetDir, f, {
            signal: controller.signal,
            abortOnCancel: true,
            // 仅在用户主动取消或权限变更时通知服务端清理 .part；切页卸载保留 .part 支持重选续传
            shouldAbortServer: () => uploadAbortReasonRef.current !== 'unmount',
            chunkThresholdBytes: UPLOAD_CHUNK_THRESHOLD_BYTES,
            onProgress: (p) => {
              if (controller.signal.aborted) return;
              setUploadState({
                fileIndex: i + 1,
                totalFiles: validFiles.length,
                fileName: f.name,
                ...p,
              });
            },
          });
          okCount += 1;
        } catch (err) {
          if (controller.signal.aborted || isUploadAbortedError(err)) {
            cancelled = true;
            break;
          }
          const detail = err instanceof ApiError ? err.message : '网络异常，上传中断';
          const tip = isChunked ? '（可重新选择同一文件自动续传）' : '';
          showToast(`${f.name}：${detail}${tip}`);
        }
      }

      const reason = uploadAbortReasonRef.current;
      if (reason === 'unmount') return;

      if (cancelled) {
        if (reason === 'authz') {
          showToast('权限已变更，已自动中止当前上传。');
        } else {
          showToast(
            okCount > 0
              ? `已取消上传并清理未完成分片（已完成 ${okCount}/${validFiles.length} 个文件）`
              : '已取消上传并清理临时分片',
          );
        }
      } else if (okCount > 0) {
        showToast(okCount === validFiles.length ? `已成功上传 ${okCount} 个文件` : `成功上传 ${okCount}/${validFiles.length} 个文件`);
      }

      if (
        okCount > 0 &&
        reason !== 'authz' &&
        selectedSpaceIdRef.current === targetSpaceId &&
        currentPathRef.current === targetDir
      ) {
        await loadFiles(targetSpaceId, targetDir, { silent: true });
      }
    } finally {
      if (uploadAbortRef.current === controller) {
        uploadAbortRef.current = null;
      }
      uploadAbortReasonRef.current = null;
      if (uploadAbortRef.current === null) {
        setUploading(false);
        setUploadState(null);
      }
    }
  };

  const handleMkdirSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeSpace || !mkdirName.trim()) return;
    setMkdirBusy(true);
    try {
      await api.nasMkdir(activeSpace.id, currentPath, mkdirName.trim());
      showToast(`已新建文件夹「${mkdirName.trim()}」`);
      setMkdirOpen(false);
      setMkdirName('');
      await loadFiles(activeSpace.id, currentPath, { silent: true });
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '新建文件夹失败');
    } finally {
      setMkdirBusy(false);
    }
  };

  const handleRenameSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeSpace || !renameTarget || !renameValue.trim()) return;
    if (renameValue.trim() === renameTarget.name) {
      setRenameTarget(null);
      return;
    }
    setRenameBusy(true);
    try {
      await api.nasRename(activeSpace.id, renameTarget.relativePath, renameValue.trim());
      showToast(`已重命名为「${renameValue.trim()}」`);
      if (previewEntry?.relativePath === renameTarget.relativePath) {
        closePreview();
      }
      setRenameTarget(null);
      await loadFiles(activeSpace.id, currentPath, { silent: true });
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '重命名失败');
    } finally {
      setRenameBusy(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!activeSpace || !deleteTarget) return;
    setDeleteBusy(true);
    try {
      await api.nasDeleteEntry(activeSpace.id, deleteTarget.relativePath);
      showToast(`已删除「${deleteTarget.name}」`);
      if (previewEntry?.relativePath === deleteTarget.relativePath) {
        closePreview();
      }
      setDeleteTarget(null);
      await loadFiles(activeSpace.id, currentPath, { silent: true });
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '删除失败');
    } finally {
      setDeleteBusy(false);
    }
  };

  if (loadingInit) {
    return (
      <div className="h-full flex items-center justify-center gap-2 text-[13.5px]" style={{ color: 'var(--oa-text-2)' }}>
        <Loader2 size={16} className="animate-spin" />
        <span>正在连接受控 NAS 文件网关…</span>
      </div>
    );
  }

  if (initError) {
    return <ErrorBanner message={initError} onRetry={() => void loadSpaces()} />;
  }

  // 未启用 NAS_ALLOWED_ROOTS 时的配置指引空态
  if (status && !status.enabled) {
    return (
      <div className="max-w-[680px] mx-auto py-8 space-y-4">
        <section className="oa-sub-panel p-6 sm:p-8 text-center space-y-4">
          <div
            className="w-12 h-12 rounded-[14px] mx-auto grid place-items-center"
            style={{ background: 'var(--oa-brand-soft)', color: 'var(--oa-brand)' }}
          >
            <Server size={24} strokeWidth={1.7} />
          </div>
          <div className="space-y-1.5">
            <h2 className="m-0 text-[17px] font-bold" style={{ color: 'var(--oa-text)' }}>
              NAS 文件权限网关尚未启用
            </h2>
            <p className="m-0 text-[13px] leading-relaxed" style={{ color: 'var(--oa-text-2)' }}>
              服务端尚未配置允许挂载的白名单根路径（<code className="oa-mono">NAS_ALLOWED_ROOTS</code>）。
              请由管理员在宿主机完成群晖 NAS 共享目录挂载（SMB3 / NFS），并在环境变量中声明白名单路径后重启服务。
            </p>
          </div>
          <div
            className="text-left rounded-[14px] p-4 space-y-2 text-[12.5px]"
            style={{ background: 'var(--oa-surface-soft)', border: '1px solid var(--oa-hairline)' }}
          >
            <div className="font-semibold" style={{ color: 'var(--oa-text)' }}>
              快速启用步骤（运维参考）
            </div>
            <ol className="m-0 pl-5 space-y-1.5" style={{ color: 'var(--oa-text-2)' }}>
              <li>在 OA 宿主机挂载群晖 DS1019+ 共享目录至例如 <code className="oa-mono">/mnt/nas</code>；</li>
              <li>在 <code className="oa-mono">.env</code> 配置 <code className="oa-mono">NAS_ALLOWED_ROOTS=/mnt/nas</code>；</li>
              <li>重启 Bipolar OA 服务，并在「NAS 权限管理」中登记挂载卷与绑定部门目录空间。</li>
            </ol>
          </div>
          <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
            <Button variant="glass" onClick={() => void loadSpaces()}>
              <RefreshCw size={14} strokeWidth={1.8} />
              <span>重新检测</span>
            </Button>
            {canOpenAdmin ? (
              <Button variant="primary" onClick={() => onNavigate('nas-admin')}>
                <ExternalLink size={14} strokeWidth={1.8} />
                <span>前往 NAS 权限管理</span>
              </Button>
            ) : null}
          </div>
        </section>
      </div>
    );
  }

  return (
    <div className="h-full flex flex-col gap-3 min-h-0">
      <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* 左侧：已授权 NAS 资料空间切换列表 */}
        <aside className="lg:col-span-4 xl:col-span-3 flex flex-col min-h-0 gap-2.5">
          <div className="flex items-center justify-between gap-2 px-0.5">
            <div className="text-[12.5px] font-bold flex items-center gap-1.5" style={{ color: 'var(--oa-text)' }}>
              <HardDrive size={15} strokeWidth={1.8} style={{ color: 'var(--oa-brand)' }} />
              <span>我的资料空间</span>
              <span className="tabular-nums text-[11.5px] font-semibold" style={{ color: 'var(--oa-text-3)' }}>
                ({spaces.length})
              </span>
            </div>
            {canOpenAdmin ? (
              <Button variant="ghost" size="sm" onClick={() => onNavigate('nas-admin')}>
                权限管理
              </Button>
            ) : null}
          </div>

          {spaces.length === 0 ? (
            <section className="oa-sub-panel p-4">
              <EmptyState
                title="暂无可访问的资料空间"
                description="请联系部门负责人或老板在「NAS 权限管理」中为您分配部门或专项资料目录权限。"
                action={
                  canOpenAdmin ? (
                    <Button variant="tonal" size="sm" onClick={() => onNavigate('nas-admin')}>
                      前往配置空间
                    </Button>
                  ) : undefined
                }
              />
            </section>
          ) : (
            <div className="overflow-y-auto space-y-2 pr-0.5 max-h-[260px] lg:max-h-none lg:flex-1">
              {spaces.map((sp) => {
                const selected = sp.id === selectedSpaceId;
                const expiryText = formatExpiryCountdown(sp.myExpiresAt, nowMs);
                const isExpired = expiryText === '已过期';
                return (
                  <button
                    key={sp.id}
                    type="button"
                    className={`oa-list-row clickable w-full text-left space-y-2 ${selected ? 'selected' : ''}`}
                    onClick={() => handleSelectSpace(sp)}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 min-w-0">
                          {sp.isSensitive ? (
                            <Lock
                              size={13.5}
                              strokeWidth={2}
                              className="shrink-0"
                              style={{ color: 'var(--oa-danger)' }}
                              aria-label="敏感空间"
                            />
                          ) : (
                            <FolderOpen
                              size={14}
                              strokeWidth={1.8}
                              className="shrink-0"
                              style={{ color: selected ? 'var(--oa-brand)' : 'var(--oa-text-3)' }}
                            />
                          )}
                          <span className="font-semibold text-[13.5px] truncate" style={{ color: 'var(--oa-text)' }}>
                            {sp.name}
                          </span>
                        </div>
                        <div className="text-[11.5px] truncate mt-0.5" style={{ color: 'var(--oa-text-3)' }}>
                          {sp.mountName}
                          {sp.departmentName ? ` · ${sp.departmentName}` : ''}
                        </div>
                      </div>
                      <Chip tone={sp.myAccess === 'rw' ? 'brand' : 'neutral'}>
                        {sp.myAccess === 'rw' ? '读写 rw' : '只读 ro'}
                      </Chip>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      <Chip tone={sp.isSensitive ? 'danger' : 'neutral'}>{spaceTypeLabel(sp.spaceType)}</Chip>
                      {!sp.mountOnline ? (
                        <Chip tone="danger">
                          <WifiOff size={11} strokeWidth={2} />
                          <span>卷离线</span>
                        </Chip>
                      ) : (
                        <span className="text-[11px]" style={{ color: 'var(--oa-text-3)' }}>
                          在线
                        </span>
                      )}
                      {expiryText ? (
                        <Chip tone={isExpired ? 'danger' : 'warn'} className="tabular-nums">
                          <Clock size={11} strokeWidth={2} />
                          <span>{expiryText}</span>
                        </Chip>
                      ) : null}
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </aside>

        {/* 右侧：目录面包屑与文件列表区 */}
        <section className="lg:col-span-8 xl:col-span-9 oa-sub-panel flex flex-col min-h-[360px] overflow-hidden">
          {!activeSpace ? (
            <EmptyState
              title="请在左侧选择一个 NAS 资料空间"
              description="通过 Bipolar OA 网关受控浏览、预览、下载与上传公司共享资料。"
            />
          ) : (
            <>
              {/* 空间头部与工具栏 */}
              <div
                className="px-4 py-3 space-y-2.5 shrink-0"
                style={{ borderBottom: '1px solid var(--oa-hairline)' }}
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex items-center gap-2 flex-wrap">
                      {activeSpace.isSensitive ? (
                        <Lock size={15} strokeWidth={2} style={{ color: 'var(--oa-danger)' }} aria-label="敏感空间" />
                      ) : null}
                      <h2 className="m-0 text-[15.5px] font-bold" style={{ color: 'var(--oa-text)' }}>
                        {activeSpace.name}
                      </h2>
                      <Chip tone={activeSpace.myAccess === 'rw' ? 'brand' : 'neutral'}>
                        {activeSpace.myAccess === 'rw' ? '读写 rw' : '只读 ro'}
                      </Chip>
                      {!activeSpace.mountOnline ? (
                        <Chip tone="danger">
                          <WifiOff size={11.5} strokeWidth={2} />
                          <span>挂载卷离线</span>
                        </Chip>
                      ) : null}
                    </div>
                    <div className="text-[12px] flex flex-wrap items-center gap-x-2 gap-y-0.5" style={{ color: 'var(--oa-text-3)' }}>
                      <span className="oa-mono">{activeSpace.slug}</span>
                      {activeSpace.myAccessReason ? <span>· 权限来源：{activeSpace.myAccessReason}</span> : null}
                      {activeSpace.myExpiresAt ? (
                        <span className="tabular-nums" style={{ color: 'var(--oa-warn)' }}>
                          · {formatExpiryCountdown(activeSpace.myExpiresAt, nowMs)}
                        </span>
                      ) : null}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                    {canWrite ? (
                      <>
                        <input
                          ref={uploadInputRef}
                          type="file"
                          multiple
                          disabled={uploading}
                          className="hidden"
                          onChange={(e) => void handleFilesSelected(e)}
                        />
                        <Button
                          variant="primary"
                          size="sm"
                          disabled={uploading}
                          onClick={() => uploadInputRef.current?.click()}
                        >
                          {uploading ? <Loader2 size={13.5} className="animate-spin" /> : <Upload size={13.5} strokeWidth={1.9} />}
                          <span>{uploading ? '上传中…' : '上传文件'}</span>
                        </Button>
                        <Button
                          variant="glass"
                          size="sm"
                          disabled={uploading}
                          onClick={() => {
                            setMkdirName('');
                            setMkdirOpen(true);
                          }}
                        >
                          <FolderPlus size={13.5} strokeWidth={1.85} />
                          <span>新建文件夹</span>
                        </Button>
                      </>
                    ) : null}
                    <Button
                      variant="glass"
                      size="sm"
                      disabled={loadingFiles}
                      onClick={() => void loadFiles(activeSpace.id, currentPath)}
                      title="刷新目录"
                    >
                      <RefreshCw size={13.5} strokeWidth={1.85} className={loadingFiles ? 'animate-spin' : ''} />
                      <span>刷新</span>
                    </Button>
                  </div>
                </div>

                {/* 面包屑 + 搜索过滤 */}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1 min-w-0 flex-wrap text-[12.5px]">
                    {currentPath ? (
                      <button
                        type="button"
                        className="oa-icon-btn !w-7 !h-7 mr-0.5"
                        title="返回上级目录"
                        aria-label="返回上级目录"
                        onClick={() => {
                          const idx = currentPath.lastIndexOf('/');
                          setCurrentPath(idx >= 0 ? currentPath.slice(0, idx) : '');
                        }}
                      >
                        <ArrowUp size={14} strokeWidth={1.9} />
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="border-none bg-transparent cursor-pointer px-1.5 py-0.5 rounded-[7px] font-semibold hover:underline"
                      style={{ color: currentPath ? 'var(--oa-text-2)' : 'var(--oa-brand)' }}
                      onClick={() => setCurrentPath('')}
                    >
                      根目录
                    </button>
                    {breadcrumbs.map((bc, idx) => {
                      const isLast = idx === breadcrumbs.length - 1;
                      return (
                        <React.Fragment key={bc.path}>
                          <ChevronRight size={13} strokeWidth={1.8} style={{ color: 'var(--oa-text-3)' }} className="shrink-0" />
                          <button
                            type="button"
                            className="border-none bg-transparent cursor-pointer px-1.5 py-0.5 rounded-[7px] max-w-[180px] truncate hover:underline"
                            style={{
                              color: isLast ? 'var(--oa-brand)' : 'var(--oa-text-2)',
                              fontWeight: isLast ? 600 : 500,
                            }}
                            title={bc.label}
                            onClick={() => setCurrentPath(bc.path)}
                          >
                            {bc.label}
                          </button>
                        </React.Fragment>
                      );
                    })}
                  </div>

                  <div className="relative w-full sm:w-[220px]">
                    <Search
                      size={13.5}
                      strokeWidth={1.85}
                      className="absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
                      style={{ color: 'var(--oa-text-3)' }}
                    />
                    <input
                      className="oa-input !h-[32px] !pl-8 !text-[12.5px]"
                      placeholder="过滤当前目录文件名…"
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                    />
                  </div>
                </div>

                {uploading && uploadState ? (
                  <div
                    className="rounded-[12px] px-3.5 py-2.5 space-y-2"
                    style={{
                      background: 'var(--oa-brand-soft)',
                      border: '1px solid var(--oa-hairline)',
                    }}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0 flex-1 flex-wrap">
                        <Loader2
                          size={13.5}
                          className="animate-spin shrink-0"
                          style={{ color: 'var(--oa-brand)' }}
                        />
                        <span
                          className="text-[12.5px] font-semibold truncate max-w-[320px]"
                          style={{ color: 'var(--oa-text)' }}
                          title={uploadState.fileName}
                        >
                          正在上传 {uploadState.fileIndex}/{uploadState.totalFiles}：{uploadState.fileName}
                        </span>
                        {uploadState.chunked ? <Chip tone="brand">分片传输</Chip> : null}
                        {uploadState.resumed ? <Chip tone="ok">断点续传</Chip> : null}
                      </div>

                      <div className="flex items-center gap-2.5 shrink-0">
                        <span
                          className="text-[12.5px] font-bold tabular-nums"
                          style={{ color: 'var(--oa-brand)' }}
                        >
                          {Math.min(100, Math.max(0, uploadState.percent)).toFixed(
                            uploadState.percent > 0 && uploadState.percent < 100 ? 1 : 0,
                          )}
                          %
                        </span>
                        <Button
                          variant="danger-glass"
                          size="sm"
                          onClick={handleCancelUpload}
                          title="中止上传并清理未完成的临时分片"
                        >
                          <X size={13} strokeWidth={2} />
                          <span>取消</span>
                        </Button>
                      </div>
                    </div>

                    <div
                      className="h-1.5 w-full rounded-full overflow-hidden"
                      style={{ background: 'rgba(120, 120, 128, 0.16)' }}
                      role="progressbar"
                      aria-valuenow={Math.round(uploadState.percent)}
                      aria-valuemin={0}
                      aria-valuemax={100}
                    >
                      <div
                        className="h-full rounded-full transition-all duration-150 ease-out"
                        style={{
                          width: `${Math.min(100, Math.max(0, uploadState.percent))}%`,
                          background: 'var(--oa-brand)',
                        }}
                      />
                    </div>

                    <div
                      className="flex flex-wrap items-center justify-between gap-2 text-[11.5px] tabular-nums"
                      style={{ color: 'var(--oa-text-2)' }}
                    >
                      <span>
                        {formatBytes(uploadState.loadedBytes)} / {formatBytes(uploadState.totalBytes)}
                      </span>
                      <span>
                        {formatSpeed(uploadState.speedBytesPerSec)} ·{' '}
                        {formatEta(
                          Math.max(0, uploadState.totalBytes - uploadState.loadedBytes),
                          uploadState.speedBytesPerSec,
                        )}
                      </span>
                    </div>
                  </div>
                ) : null}
              </div>

              {/* 文件列表主体 */}
              <div className="flex-1 overflow-y-auto p-3 sm:p-4">
                {filesError ? (
                  <ErrorBanner message={filesError} onRetry={() => void loadFiles(activeSpace.id, currentPath)} />
                ) : loadingFiles && entries.length === 0 ? (
                  <div className="py-12 flex items-center justify-center gap-2 text-[13px]" style={{ color: 'var(--oa-text-3)' }}>
                    <Loader2 size={15} className="animate-spin" />
                    <span>正在读取 NAS 目录…</span>
                  </div>
                ) : filteredEntries.length === 0 ? (
                  <EmptyState
                    title={searchQuery.trim() ? '未匹配到符合条件的文件' : '当前目录为空'}
                    description={
                      canWrite
                        ? `可点击右上角「上传文件」（单文件上限 ${formatBytes(maxUploadBytes)}）或「新建文件夹」。`
                        : '当前空间为您提供了只读浏览与下载权限。'
                    }
                  />
                ) : (
                  <div className="space-y-1.5">
                    {filteredEntries.map((entry) => {
                      const downloadUrl = `/api/nas/spaces/${activeSpace.id}/download?path=${encodeURIComponent(entry.relativePath)}`;
                      return (
                        <div
                          key={entry.relativePath}
                          className="oa-list-row !py-2.5 !px-3.5 flex flex-wrap sm:flex-nowrap items-center justify-between gap-2.5"
                        >
                          <button
                            type="button"
                            className="flex items-center gap-2.5 min-w-0 flex-1 border-none bg-transparent p-0 text-left cursor-pointer"
                            onClick={() => {
                              if (entry.kind === 'dir') {
                                setCurrentPath(entry.relativePath);
                                setSearchQuery('');
                              } else {
                                void openPreview(entry);
                              }
                            }}
                          >
                            {renderEntryIcon(entry)}
                            <div className="min-w-0 flex-1">
                              <div className="text-[13.5px] font-semibold truncate hover:underline" style={{ color: 'var(--oa-text)' }}>
                                {entry.name}
                              </div>
                              <div className="text-[11.5px] flex items-center gap-2 tabular-nums" style={{ color: 'var(--oa-text-3)' }}>
                                <span>{entry.kind === 'dir' ? '文件夹' : formatBytes(entry.sizeBytes)}</span>
                                <span>·</span>
                                <span>{formatTime(entry.mtimeMs)}</span>
                              </div>
                            </div>
                          </button>

                          <div className="flex items-center gap-1 shrink-0 ml-auto">
                            {entry.kind === 'file' ? (
                              <>
                                <Button variant="ghost" size="sm" onClick={() => void openPreview(entry)}>
                                  <Eye size={13.5} strokeWidth={1.85} />
                                  <span className="hidden sm:inline">预览</span>
                                </Button>
                                <a
                                  href={downloadUrl}
                                  download={entry.name}
                                  className="oa-btn oa-btn-ghost oa-btn-sm no-underline"
                                  title="下载文件"
                                >
                                  <Download size={13.5} strokeWidth={1.85} />
                                  <span className="hidden sm:inline">下载</span>
                                </a>
                              </>
                            ) : null}
                            {canWrite ? (
                              <>
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  title="重命名"
                                  onClick={() => {
                                    setRenameTarget(entry);
                                    setRenameValue(entry.name);
                                  }}
                                >
                                  <Pencil size={13.5} strokeWidth={1.85} />
                                  <span className="hidden md:inline">重命名</span>
                                </Button>
                                <Button
                                  variant="danger-glass"
                                  size="sm"
                                  title={entry.kind === 'dir' ? '删除空文件夹' : '删除文件'}
                                  onClick={() => setDeleteTarget(entry)}
                                >
                                  <Trash2 size={13.5} strokeWidth={1.85} />
                                  <span className="hidden md:inline">删除</span>
                                </Button>
                              </>
                            ) : null}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* 底部状态提示栏 */}
              <div
                className="px-4 py-2 text-[11.5px] flex flex-wrap items-center justify-between gap-2 shrink-0 tabular-nums"
                style={{ borderTop: '1px solid var(--oa-hairline)', color: 'var(--oa-text-3)' }}
              >
                <span>共 {filteredEntries.length} 项{searchQuery.trim() ? `（已筛选，原始 ${entries.length} 项）` : ''}</span>
                <span>单文件上传上限：{formatBytes(maxUploadBytes)} · 全程经 OA 权限网关校验与审计</span>
              </div>
            </>
          )}
        </section>
      </div>

      {/* 右侧文件预览抽屉（严禁 blob: / URL.createObjectURL / dangerouslySetInnerHTML） */}
      <Drawer
        open={!!previewEntry && previewSpaceId !== null}
        onClose={closePreview}
        title={previewEntry?.name ?? ''}
        subtitle={
          previewEntry
            ? `${formatBytes(previewEntry.sizeBytes)} · 修改于 ${formatTime(previewEntry.mtimeMs)}`
            : undefined
        }
        footer={
          previewEntry && previewSpaceId !== null ? (
            <div className="w-full flex items-center justify-between gap-2">
              <Button variant="glass" size="sm" onClick={closePreview}>
                关闭
              </Button>
              <a
                href={`/api/nas/spaces/${previewSpaceId}/download?path=${encodeURIComponent(previewEntry.relativePath)}`}
                download={previewEntry.name}
                className="oa-btn oa-btn-primary oa-btn-sm no-underline"
              >
                <Download size={13.5} strokeWidth={1.9} />
                <span>下载原文件</span>
              </a>
            </div>
          ) : undefined
        }
      >
        {previewEntry && previewSpaceId !== null ? (
          <div className="space-y-3">
            {previewLoading ? (
              <div className="py-10 flex items-center justify-center gap-2 text-[13px]" style={{ color: 'var(--oa-text-3)' }}>
                <Loader2 size={15} className="animate-spin" />
                <span>正在加载安全预览…</span>
              </div>
            ) : previewError ? (
              <ErrorBanner message={previewError} />
            ) : previewEntry.previewKind === 'image' ? (
              previewImgFailed ? (
                <div
                  className="rounded-[14px] p-5 text-center space-y-2 text-[13px]"
                  style={{ background: 'var(--oa-surface-soft)', color: 'var(--oa-text-2)' }}
                >
                  <AlertCircle size={20} className="mx-auto" style={{ color: 'var(--oa-warn)' }} />
                  <div>图片预览加载失败，可能是文件已移动、格式不支持或权限已变更。</div>
                </div>
              ) : (
                <div
                  className="rounded-[14px] p-2 overflow-hidden flex items-center justify-center"
                  style={{ background: 'var(--oa-surface-soft)', border: '1px solid var(--oa-hairline)' }}
                >
                  <img
                    src={`/api/nas/spaces/${previewSpaceId}/preview?path=${encodeURIComponent(previewEntry.relativePath)}&v=${previewEntry.mtimeMs}`}
                    alt={previewEntry.name}
                    className="max-w-full max-h-[65vh] object-contain rounded-[10px]"
                    onError={() => setPreviewImgFailed(true)}
                  />
                </div>
              )
            ) : previewTextData ? (
              <div className="space-y-2">
                {previewTextData.truncated ? (
                  <div
                    className="rounded-[10px] px-3 py-2 text-[12px]"
                    style={{ background: 'var(--oa-warn-soft)', color: 'var(--oa-warn)' }}
                  >
                    文件内容较长，预览已自动截断，请下载原文件查看完整内容。
                  </div>
                ) : null}
                <pre className="oa-terminal whitespace-pre-wrap break-words m-0 max-h-[65vh] overflow-y-auto">
                  {previewTextData.content}
                </pre>
              </div>
            ) : previewBinaryFallback ? (
              <div
                className="rounded-[14px] p-6 text-center space-y-2"
                style={{ background: 'var(--oa-surface-soft)', border: '1px solid var(--oa-hairline)' }}
              >
                <FileIcon size={28} strokeWidth={1.6} className="mx-auto" style={{ color: 'var(--oa-text-3)' }} />
                <div className="text-[13.5px] font-semibold" style={{ color: 'var(--oa-text)' }}>
                  暂不支持在线预览此文件格式
                </div>
                <div className="text-[12px]" style={{ color: 'var(--oa-text-3)' }}>
                  支持在线安全预览常见光栅图片（PNG / JPG / WEBP / GIF）与纯文本文件，其他格式请点击下方「下载原文件」。
                </div>
              </div>
            ) : null}
          </div>
        ) : null}
      </Drawer>

      {/* 新建文件夹弹窗 */}
      <Modal
        open={mkdirOpen}
        onClose={() => setMkdirOpen(false)}
        title="新建文件夹"
        subtitle={currentPath ? `当前位置：/${currentPath}` : '当前位置：根目录'}
      >
        <form onSubmit={(e) => void handleMkdirSubmit(e)} className="space-y-4">
          <Field label="文件夹名称" hint="不可包含 / 或 ..">
            <input
              className="oa-input"
              placeholder="如：2026秋季新款打样"
              value={mkdirName}
              onChange={(e) => setMkdirName(e.target.value)}
              required
            />
          </Field>
          <div className="flex justify-end gap-2">
            <Button variant="glass" onClick={() => setMkdirOpen(false)} disabled={mkdirBusy}>
              取消
            </Button>
            <Button variant="primary" type="submit" disabled={mkdirBusy || !mkdirName.trim()}>
              {mkdirBusy ? '创建中…' : '创建文件夹'}
            </Button>
          </div>
        </form>
      </Modal>

      {/* 重命名弹窗 */}
      <Modal
        open={!!renameTarget}
        onClose={() => setRenameTarget(null)}
        title={`重命名${renameTarget?.kind === 'dir' ? '文件夹' : '文件'}`}
        subtitle={renameTarget ? `原名称：${renameTarget.name}` : undefined}
      >
        <form onSubmit={(e) => void handleRenameSubmit(e)} className="space-y-4">
          <Field label="新名称" hint="不可包含 / 或 ..">
            <input
              className="oa-input"
              value={renameValue}
              onChange={(e) => setRenameValue(e.target.value)}
              required
            />
          </Field>
          <div className="flex justify-end gap-2">
            <Button variant="glass" onClick={() => setRenameTarget(null)} disabled={renameBusy}>
              取消
            </Button>
            <Button variant="primary" type="submit" disabled={renameBusy || !renameValue.trim()}>
              {renameBusy ? '保存中…' : '保存新名称'}
            </Button>
          </div>
        </form>
      </Modal>

      {/* 删除确认弹窗 */}
      <ConfirmModal
        open={!!deleteTarget}
        onClose={() => setDeleteTarget(null)}
        onConfirm={() => void handleConfirmDelete()}
        title={`删除${deleteTarget?.kind === 'dir' ? '空文件夹' : '文件'}「${deleteTarget?.name ?? ''}」`}
        impact={
          deleteTarget?.kind === 'dir'
            ? '为防止误删整批企业资料，系统仅允许删除空文件夹。若目录内仍有文件，请先清理后再删除。此操作将写入安全审计日志且不可恢复。'
            : '删除后该文件将直接从 NAS 存储中移除，操作将写入安全审计日志且不可恢复，请确认无误后再继续。'
        }
        confirmLabel={deleteTarget?.kind === 'dir' ? '确认删除空文件夹' : '确认删除文件'}
        busy={deleteBusy}
      />
    </div>
  );
}
