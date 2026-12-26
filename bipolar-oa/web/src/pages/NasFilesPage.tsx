/**
 * NAS 资料库（全员可见 · 受控 NAS 文件门户）。
 *
 * 安全与交互准则：
 * 1. 所有图片、PDF、视频与音频预览严格走同源 URL `/api/nas/spaces/:id/preview?path=...&v=...`，
 *    严禁 URL.createObjectURL / blob:，以 100% 兼容生产 CSP `img-src 'self' data:`；
 * 2. 所有文本、DOCX（Word）与 XLSX（Excel）预览严格使用纯 React 结构化安全渲染，严禁 dangerouslySetInnerHTML；
 * 3. 收到 SSE `authz_changed`（authzEpoch 递增）时，立即关闭打开中的预览/操作弹窗并重拉列表，
 *    防止撤权后页面残留旧内容；
 * 4. 空间/目录/预览请求全部使用递增序号 ref 丢弃过期异步响应，杜绝竞态串台。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  ChevronLeft,
  ChevronRight,
  Clock,
  Download,
  ExternalLink,
  Eye,
  File as FileIcon,
  FileSpreadsheet,
  FileText,
  FolderOpen,
  FolderPlus,
  HardDrive,
  LayoutGrid,
  List,
  Loader2,
  Lock,
  Maximize2,
  Minimize2,
  Music,
  Pencil,
  RefreshCw,
  Rows3,
  Search,
  Server,
  Trash2,
  Upload,
  WifiOff,
  X,
} from 'lucide-react';
import type {
  NasDocxPreviewDto,
  NasFileEntryDto,
  NasSpaceDto,
  NasSpaceType,
  NasStatusDto,
  NasTextPreviewDto,
  NasXlsxPreviewDto,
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

import { NasFileIcon, getFileKindLabel } from '../components/NasFileIcon.js';

type NasViewMode = 'grid' | 'list' | 'card';
type NasSortKey = 'name' | 'mtimeMs' | 'sizeBytes' | 'kind';
type NasSortDir = 'asc' | 'desc';

const VIEW_MODE_STORAGE_KEY = 'bipolar.nas.viewMode';

function readStoredViewMode(): NasViewMode {
  try {
    const raw = window.localStorage.getItem(VIEW_MODE_STORAGE_KEY);
    if (raw === 'grid' || raw === 'list' || raw === 'card') return raw;
  } catch {
    // localStorage 不可用时安全回退默认图标网格视图
  }
  return 'grid';
}

function writeStoredViewMode(mode: NasViewMode): void {
  try {
    window.localStorage.setItem(VIEW_MODE_STORAGE_KEY, mode);
  } catch {
    // 忽略隐私模式或配额限制异常
  }
}

function hasDraggedFiles(dt: DataTransfer | null): boolean {
  if (!dt) return false;
  return Array.from(dt.types || []).includes('Files');
}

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

/** 将 0-based 列序号转换为 Excel 列标（A, B, ..., Z, AA, ...） */
function formatXlsxColLabel(index: number): string {
  let n = index;
  let label = '';
  while (n >= 0) {
    label = String.fromCharCode((n % 26) + 65) + label;
    n = Math.floor(n / 26) - 1;
  }
  return label;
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

  // Finder 视图模式、排序、选中态与目录历史栈
  const [viewMode, setViewMode] = useState<NasViewMode>(() => readStoredViewMode());
  const [sortKey, setSortKey] = useState<NasSortKey>('name');
  const [sortDir, setSortDir] = useState<NasSortDir>('asc');
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [navHistory, setNavHistory] = useState<{ stack: string[]; index: number }>({
    stack: [''],
    index: 0,
  });

  // 拖拽上传状态
  const dragDepthRef = useRef(0);
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);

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
  const [previewDocxData, setPreviewDocxData] = useState<NasDocxPreviewDto | null>(null);
  const [previewXlsxData, setPreviewXlsxData] = useState<NasXlsxPreviewDto | null>(null);
  const [previewActiveSheetIdx, setPreviewActiveSheetIdx] = useState(0);
  const [previewBinaryFallback, setPreviewBinaryFallback] = useState(false);
  const [previewImgFailed, setPreviewImgFailed] = useState(false);
  const [previewMediaFailed, setPreviewMediaFailed] = useState(false);
  const [previewExpanded, setPreviewExpanded] = useState(false);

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
    setPreviewDocxData(null);
    setPreviewXlsxData(null);
    setPreviewActiveSheetIdx(0);
    setPreviewBinaryFallback(false);
    setPreviewImgFailed(false);
    setPreviewMediaFailed(false);
    setPreviewExpanded(false);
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
          setNavHistory({ stack: [''], index: 0 });
          setSelectedPath(null);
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
    setSelectedPath(null);
    dragDepthRef.current = 0;
    setIsDraggingFiles(false);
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

  // 切换视图模式并持久化
  const handleChangeViewMode = (mode: NasViewMode) => {
    setViewMode(mode);
    writeStoredViewMode(mode);
  };

  // 目录导航（维护后退/前进历史栈）
  const navigateToPath = useCallback((nextPath: string) => {
    setSelectedPath(null);
    setSearchQuery('');
    setNavHistory((prev) => {
      if (prev.stack[prev.index] === nextPath) return prev;
      const nextStack = prev.stack.slice(0, prev.index + 1);
      nextStack.push(nextPath);
      return { stack: nextStack, index: nextStack.length - 1 };
    });
    setCurrentPath(nextPath);
  }, []);

  const canGoBack = navHistory.index > 0;
  const canGoForward = navHistory.index < navHistory.stack.length - 1;

  const handleGoBack = () => {
    if (!canGoBack) return;
    const nextIndex = navHistory.index - 1;
    const nextPath = navHistory.stack[nextIndex] ?? '';
    setSelectedPath(null);
    setSearchQuery('');
    setNavHistory((prev) => ({ ...prev, index: nextIndex }));
    setCurrentPath(nextPath);
  };

  const handleGoForward = () => {
    if (!canGoForward) return;
    const nextIndex = navHistory.index + 1;
    const nextPath = navHistory.stack[nextIndex] ?? '';
    setSelectedPath(null);
    setSearchQuery('');
    setNavHistory((prev) => ({ ...prev, index: nextIndex }));
    setCurrentPath(nextPath);
  };

  // 切换空间时重置路径、历史栈、选中态与搜索
  const handleSelectSpace = (space: NasSpaceDto) => {
    if (space.id === selectedSpaceId) return;
    closePreview();
    dragDepthRef.current = 0;
    setIsDraggingFiles(false);
    setSelectedSpaceId(space.id);
    setCurrentPath('');
    setNavHistory({ stack: [''], index: 0 });
    setSelectedPath(null);
    setSearchQuery('');
    setFilesError('');
  };

  const handleToggleSort = (key: NasSortKey) => {
    if (sortKey === key) {
      setSortDir((prev) => (prev === 'asc' ? 'desc' : 'asc'));
      return;
    }
    setSortKey(key);
    setSortDir(key === 'mtimeMs' || key === 'sizeBytes' ? 'desc' : 'asc');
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
      // 文件夹默认优先置顶
      if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
      let cmp = 0;
      if (sortKey === 'name') {
        cmp = a.name.localeCompare(b.name, 'zh-CN');
      } else if (sortKey === 'mtimeMs') {
        cmp = a.mtimeMs - b.mtimeMs;
      } else if (sortKey === 'sizeBytes') {
        cmp = a.sizeBytes - b.sizeBytes;
      } else {
        cmp = getFileKindLabel(a).localeCompare(getFileKindLabel(b), 'zh-CN');
        if (cmp === 0) cmp = a.name.localeCompare(b.name, 'zh-CN');
      }
      return sortDir === 'asc' ? cmp : -cmp;
    });
    if (!q) return sorted;
    return sorted.filter((e) => e.name.toLowerCase().includes(q));
  }, [entries, searchQuery, sortKey, sortDir]);

  const selectedEntry = useMemo(
    () => (selectedPath ? filteredEntries.find((e) => e.relativePath === selectedPath) ?? null : null),
    [filteredEntries, selectedPath],
  );

  // 若选中条目已因删除、重命名或筛选消失，自动清空选中状态
  useEffect(() => {
    if (selectedPath && !filteredEntries.some((e) => e.relativePath === selectedPath)) {
      setSelectedPath(null);
    }
  }, [filteredEntries, selectedPath]);

  const canWrite = !!activeSpace && activeSpace.myAccess === 'rw' && activeSpace.mountOnline && activeSpace.status === 'active';

  // 上传开始或失去写权限时自动复位拖拽叠加层
  useEffect(() => {
    if (uploading || !canWrite) {
      dragDepthRef.current = 0;
      setIsDraggingFiles(false);
    }
  }, [uploading, canWrite]);

  const openPreview = async (entry: NasFileEntryDto) => {
    if (!activeSpace || entry.kind !== 'file') return;
    const seq = ++previewReqSeqRef.current;
    setPreviewEntry(entry);
    setPreviewSpaceId(activeSpace.id);
    setPreviewError('');
    setPreviewTextData(null);
    setPreviewDocxData(null);
    setPreviewXlsxData(null);
    setPreviewActiveSheetIdx(0);
    setPreviewBinaryFallback(false);
    setPreviewImgFailed(false);
    setPreviewMediaFailed(false);

    if (
      entry.previewKind === 'image' ||
      entry.previewKind === 'pdf' ||
      entry.previewKind === 'video' ||
      entry.previewKind === 'audio'
    ) {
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
      } else if (res.mode === 'docx') {
        setPreviewDocxData(res.preview);
      } else if (res.mode === 'xlsx') {
        setPreviewXlsxData(res.preview);
        setPreviewActiveSheetIdx(0);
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

  const uploadFiles = async (files: File[]) => {
    if (files.length === 0 || !activeSpace) return;
    // 防重入：已有上传任务进行中时忽略重复触发
    if (uploadAbortRef.current) return;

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

  const handleFilesSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const fileList = e.target.files;
    if (!fileList || fileList.length === 0) return;
    const files = Array.from(fileList);
    // 重置 input，以便下次可重复选择同名文件
    e.target.value = '';
    await uploadFiles(files);
  };

  // 文件区域拖拽上传事件（复用 uploadFiles，支持多文件直接拖入当前目录）
  const handleDragEnter = (e: React.DragEvent<HTMLDivElement>) => {
    if (!canWrite || uploading || !hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current += 1;
    setIsDraggingFiles(true);
  };

  const handleDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    if (!canWrite || uploading || !hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'copy';
  };

  const handleDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    if (!canWrite || uploading || !hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsDraggingFiles(false);
    }
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = 0;
    setIsDraggingFiles(false);
    if (!canWrite || uploading) return;
    const dropped = Array.from(e.dataTransfer.files || []);
    if (dropped.length > 0) {
      void uploadFiles(dropped);
    }
  };

  const openEntry = (entry: NasFileEntryDto) => {
    if (entry.kind === 'dir') {
      navigateToPath(entry.relativePath);
    } else {
      void openPreview(entry);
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

  const previewUrl =
    previewEntry && previewSpaceId !== null
      ? `/api/nas/spaces/${previewSpaceId}/preview?path=${encodeURIComponent(previewEntry.relativePath)}&v=${previewEntry.mtimeMs}`
      : '';
  const isWidePreviewKind =
    !!previewEntry &&
    (previewEntry.previewKind === 'pdf' ||
      previewEntry.previewKind === 'docx' ||
      previewEntry.previewKind === 'xlsx' ||
      previewEntry.previewKind === 'video' ||
      previewEntry.previewKind === 'image');
  const canOpenPreviewInNewTab =
    !!previewEntry &&
    previewSpaceId !== null &&
    (previewEntry.previewKind === 'pdf' || previewEntry.previewKind === 'image');
  const safeActiveSheetIdx = previewXlsxData
    ? Math.min(previewActiveSheetIdx, Math.max(0, previewXlsxData.sheets.length - 1))
    : 0;
  const activeXlsxSheet = previewXlsxData?.sheets[safeActiveSheetIdx] ?? null;
  const activeXlsxColCount = activeXlsxSheet
    ? activeXlsxSheet.rows.reduce((max, row) => Math.max(max, row.length), 0)
    : 0;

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
      <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-12 gap-3.5">
        {/* 左侧：macOS Finder 风格资料空间侧栏 */}
        <aside
          className="lg:col-span-4 xl:col-span-3 flex flex-col min-h-0 rounded-[16px] p-2.5 gap-2"
          style={{
            background: 'var(--oa-surface-soft)',
            border: '1px solid var(--oa-hairline)',
          }}
        >
          <div className="flex items-center justify-between gap-2 px-1.5 pt-0.5">
            <div className="text-[11.5px] font-bold tracking-[0.02em] flex items-center gap-1.5" style={{ color: 'var(--oa-text-2)' }}>
              <HardDrive size={13.5} strokeWidth={1.9} style={{ color: 'var(--oa-brand)' }} />
              <span>我的资料空间</span>
              <span className="tabular-nums text-[11px] font-semibold" style={{ color: 'var(--oa-text-3)' }}>
                {spaces.length}
              </span>
            </div>
            {canOpenAdmin ? (
              <Button variant="ghost" size="sm" className="!h-[26px] !px-2 !text-[11.5px]" onClick={() => onNavigate('nas-admin')}>
                权限管理
              </Button>
            ) : null}
          </div>

          {spaces.length === 0 ? (
            <div
              className="rounded-[12px] p-3"
              style={{ background: 'var(--oa-glass-card)', border: '1px solid var(--oa-hairline)' }}
            >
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
            </div>
          ) : (
            <div className="overflow-y-auto space-y-1 pr-0.5 max-h-[240px] lg:max-h-none lg:flex-1">
              {spaces.map((sp) => {
                const selected = sp.id === selectedSpaceId;
                const expiryText = formatExpiryCountdown(sp.myExpiresAt, nowMs);
                const isExpired = expiryText === '已过期';
                return (
                  <button
                    key={sp.id}
                    type="button"
                    className="w-full text-left rounded-[10px] px-2.5 py-2 space-y-1.5 cursor-pointer transition-all duration-150"
                    style={{
                      border: selected ? '1px solid rgba(37, 99, 235, 0.22)' : '1px solid transparent',
                      background: selected ? 'var(--oa-glass-card)' : 'transparent',
                      boxShadow: selected ? 'var(--oa-shadow-active)' : 'none',
                    }}
                    onClick={() => handleSelectSpace(sp)}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="min-w-0 flex-1 flex items-center gap-2">
                        <span
                          className="w-6 h-6 rounded-[7px] grid place-items-center shrink-0"
                          style={{
                            background: sp.isSensitive
                              ? 'var(--oa-danger-soft)'
                              : selected
                                ? 'var(--oa-brand-soft)'
                                : 'rgba(120, 120, 128, 0.10)',
                          }}
                        >
                          {sp.isSensitive ? (
                            <Lock
                              size={12.5}
                              strokeWidth={2.1}
                              style={{ color: 'var(--oa-danger)' }}
                              aria-label="敏感空间"
                            />
                          ) : (
                            <FolderOpen
                              size={13}
                              strokeWidth={1.9}
                              style={{ color: selected ? 'var(--oa-brand)' : 'var(--oa-text-2)' }}
                            />
                          )}
                        </span>
                        <div className="min-w-0 flex-1">
                          <div
                            className="font-semibold text-[13px] leading-tight truncate"
                            style={{ color: selected ? 'var(--oa-text)' : 'var(--oa-text)' }}
                          >
                            {sp.name}
                          </div>
                          <div className="text-[11px] truncate mt-0.5" style={{ color: 'var(--oa-text-3)' }}>
                            {sp.mountName}
                            {sp.departmentName ? ` · ${sp.departmentName}` : ''}
                          </div>
                        </div>
                      </div>
                      <Chip tone={sp.myAccess === 'rw' ? 'brand' : 'neutral'} className="!text-[10.5px] !px-2 !py-0.5">
                        {sp.myAccess === 'rw' ? '读写 rw' : '只读 ro'}
                      </Chip>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5 pl-8">
                      <Chip tone={sp.isSensitive ? 'danger' : 'neutral'} className="!text-[10.5px] !px-1.5 !py-0">
                        {spaceTypeLabel(sp.spaceType)}
                      </Chip>
                      {!sp.mountOnline ? (
                        <Chip tone="danger" className="!text-[10.5px] !px-1.5 !py-0">
                          <WifiOff size={10.5} strokeWidth={2} />
                          <span>卷离线</span>
                        </Chip>
                      ) : (
                        <span
                          className="inline-flex items-center gap-1 text-[10.5px]"
                          style={{ color: 'var(--oa-text-3)' }}
                        >
                          <span
                            className="w-1.5 h-1.5 rounded-full inline-block"
                            style={{ background: 'var(--oa-ok)' }}
                            aria-hidden="true"
                          />
                          在线
                        </span>
                      )}
                      {expiryText ? (
                        <Chip
                          tone={isExpired ? 'danger' : 'warn'}
                          className="tabular-nums !text-[10.5px] !px-1.5 !py-0"
                        >
                          <Clock size={10.5} strokeWidth={2} />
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

        {/* 右侧：macOS Finder 风格工具栏、面包屑与三视图文件区 */}
        <section
          className="lg:col-span-8 xl:col-span-9 oa-sub-panel flex flex-col min-h-[380px] overflow-hidden relative"
          onDragEnter={handleDragEnter}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
        >
          {!activeSpace ? (
            <EmptyState
              title="请在左侧选择一个 NAS 资料空间"
              description="通过 Bipolar OA 网关受控浏览、预览、下载与上传公司共享资料。"
            />
          ) : (
            <>
              {/* 空间头部与 Finder 工具栏 */}
              <div
                className="px-3.5 sm:px-4 py-2.5 space-y-2.5 shrink-0"
                style={{ borderBottom: '1px solid var(--oa-hairline)' }}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0 flex items-center gap-2">
                    {/* 后退 / 前进历史按钮组 */}
                    <div
                      className="inline-flex items-center rounded-[9px] p-0.5 shrink-0"
                      style={{
                        background: 'var(--oa-surface-soft)',
                        border: '1px solid var(--oa-hairline)',
                      }}
                    >
                      <button
                        type="button"
                        className="w-6 h-6 rounded-[6px] grid place-items-center border-none bg-transparent transition-colors"
                        style={{
                          color: canGoBack ? 'var(--oa-text)' : 'var(--oa-text-3)',
                          opacity: canGoBack ? 1 : 0.4,
                          cursor: canGoBack ? 'pointer' : 'default',
                        }}
                        disabled={!canGoBack}
                        onClick={handleGoBack}
                        title="后退"
                        aria-label="后退"
                      >
                        <ChevronLeft size={14.5} strokeWidth={2} />
                      </button>
                      <button
                        type="button"
                        className="w-6 h-6 rounded-[6px] grid place-items-center border-none bg-transparent transition-colors"
                        style={{
                          color: canGoForward ? 'var(--oa-text)' : 'var(--oa-text-3)',
                          opacity: canGoForward ? 1 : 0.4,
                          cursor: canGoForward ? 'pointer' : 'default',
                        }}
                        disabled={!canGoForward}
                        onClick={handleGoForward}
                        title="前进"
                        aria-label="前进"
                      >
                        <ChevronRight size={14.5} strokeWidth={2} />
                      </button>
                    </div>

                    <div className="min-w-0 space-y-0.5">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        {activeSpace.isSensitive ? (
                          <Lock size={14} strokeWidth={2.1} style={{ color: 'var(--oa-danger)' }} aria-label="敏感空间" />
                        ) : null}
                        <h2 className="m-0 text-[15px] font-bold truncate" style={{ color: 'var(--oa-text)' }}>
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
                      <div className="text-[11.5px] flex flex-wrap items-center gap-x-2 gap-y-0.5" style={{ color: 'var(--oa-text-3)' }}>
                        <span className="oa-mono">{activeSpace.slug}</span>
                        {activeSpace.myAccessReason ? <span>· 权限来源：{activeSpace.myAccessReason}</span> : null}
                        {activeSpace.myExpiresAt ? (
                          <span className="tabular-nums" style={{ color: 'var(--oa-warn)' }}>
                            · {formatExpiryCountdown(activeSpace.myExpiresAt, nowMs)}
                          </span>
                        ) : null}
                      </div>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                    {/* macOS Finder 分段视图切换器 */}
                    <div
                      className="inline-flex items-center gap-0.5 p-[3px] rounded-[10px]"
                      style={{
                        background: 'var(--oa-surface-soft)',
                        border: '1px solid var(--oa-hairline)',
                      }}
                      role="group"
                      aria-label="切换文件视图"
                    >
                      {(
                        [
                          { id: 'grid' as const, label: '图标网格视图', icon: LayoutGrid },
                          { id: 'list' as const, label: '详细列表视图', icon: List },
                          { id: 'card' as const, label: '卡片视图', icon: Rows3 },
                        ] as const
                      ).map((opt) => {
                        const Icon = opt.icon;
                        const active = viewMode === opt.id;
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            title={opt.label}
                            aria-label={opt.label}
                            aria-pressed={active}
                            onClick={() => handleChangeViewMode(opt.id)}
                            className="w-[29px] h-[25px] rounded-[7px] grid place-items-center border-none cursor-pointer transition-all duration-150"
                            style={{
                              background: active ? 'var(--oa-glass-card)' : 'transparent',
                              color: active ? 'var(--oa-brand)' : 'var(--oa-text-2)',
                              boxShadow: active ? 'var(--oa-shadow-active)' : 'none',
                            }}
                          >
                            <Icon size={14} strokeWidth={active ? 2.1 : 1.8} />
                          </button>
                        );
                      })}
                    </div>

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
                          <span className="hidden sm:inline">新建文件夹</span>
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
                      <span className="hidden sm:inline">刷新</span>
                    </Button>
                  </div>
                </div>

                {/* 面包屑路径条 + 搜索过滤 */}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div
                    className="flex items-center gap-0.5 min-w-0 flex-1 flex-wrap text-[12px] px-2 py-1 rounded-[9px]"
                    style={{
                      background: 'var(--oa-surface-soft)',
                      border: '1px solid var(--oa-hairline)',
                    }}
                  >
                    {currentPath ? (
                      <button
                        type="button"
                        className="oa-icon-btn !w-6 !h-6 mr-0.5"
                        title="返回上级目录"
                        aria-label="返回上级目录"
                        onClick={() => {
                          const idx = currentPath.lastIndexOf('/');
                          navigateToPath(idx >= 0 ? currentPath.slice(0, idx) : '');
                        }}
                      >
                        <ArrowUp size={13} strokeWidth={2} />
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="border-none bg-transparent cursor-pointer px-1.5 py-0.5 rounded-[6px] font-semibold transition-colors hover:underline"
                      style={{ color: currentPath ? 'var(--oa-text-2)' : 'var(--oa-brand)' }}
                      onClick={() => navigateToPath('')}
                    >
                      根目录
                    </button>
                    {breadcrumbs.map((bc, idx) => {
                      const isLast = idx === breadcrumbs.length - 1;
                      return (
                        <React.Fragment key={bc.path}>
                          <ChevronRight size={12.5} strokeWidth={1.8} style={{ color: 'var(--oa-text-3)' }} className="shrink-0" />
                          <button
                            type="button"
                            className="border-none bg-transparent cursor-pointer px-1.5 py-0.5 rounded-[6px] max-w-[180px] truncate transition-colors hover:underline"
                            style={{
                              color: isLast ? 'var(--oa-brand)' : 'var(--oa-text-2)',
                              fontWeight: isLast ? 600 : 500,
                            }}
                            title={bc.label}
                            onClick={() => navigateToPath(bc.path)}
                          >
                            {bc.label}
                          </button>
                        </React.Fragment>
                      );
                    })}
                  </div>

                  <div className="relative w-full sm:w-[216px] shrink-0">
                    <Search
                      size={13.5}
                      strokeWidth={1.85}
                      className="absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
                      style={{ color: 'var(--oa-text-3)' }}
                    />
                    <input
                      className="oa-input !h-[31px] !pl-8 !text-[12.5px]"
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

              {/* 文件列表主体（支持图标网格 / 详细列表 / 原有卡片三视图 + 拖拽上传） */}
              <div
                className={`flex-1 overflow-y-auto relative outline-none ${viewMode === 'list' ? 'p-0' : 'p-3 sm:p-4'}`}
                tabIndex={-1}
                onClick={(e) => {
                  if (e.target === e.currentTarget) {
                    setSelectedPath(null);
                  }
                }}
                onKeyDown={(e) => {
                  const tag = (e.target as HTMLElement)?.tagName;
                  if (tag === 'INPUT' || tag === 'TEXTAREA') return;
                  if (e.key === 'Escape' && selectedPath) {
                    setSelectedPath(null);
                  } else if (e.key === 'Enter' && selectedEntry) {
                    e.preventDefault();
                    openEntry(selectedEntry);
                  }
                }}
              >
                {filesError ? (
                  <div className={viewMode === 'list' ? 'p-4' : ''}>
                    <ErrorBanner message={filesError} onRetry={() => void loadFiles(activeSpace.id, currentPath)} />
                  </div>
                ) : loadingFiles && entries.length === 0 ? (
                  <div className="py-12 flex items-center justify-center gap-2 text-[13px]" style={{ color: 'var(--oa-text-3)' }}>
                    <Loader2 size={15} className="animate-spin" />
                    <span>正在读取 NAS 目录…</span>
                  </div>
                ) : filteredEntries.length === 0 ? (
                  <div className={viewMode === 'list' ? 'p-4' : ''}>
                    <EmptyState
                      title={searchQuery.trim() ? '未匹配到符合条件的文件' : '当前目录为空'}
                      description={
                        canWrite
                          ? `可将本地文件拖拽至此，或点击右上角「上传文件」（单文件上限 ${formatBytes(maxUploadBytes)}）。`
                          : '当前空间为您提供了只读浏览与下载权限。'
                      }
                    />
                  </div>
                ) : viewMode === 'grid' ? (
                  /* 视图 1：macOS Finder 图标网格视图 */
                  <div
                    className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-4 xl:grid-cols-5 2xl:grid-cols-6 gap-2.5"
                    role="listbox"
                    aria-label="文件图标网格"
                    onClick={(e) => {
                      if (e.target === e.currentTarget) setSelectedPath(null);
                    }}
                  >
                    {filteredEntries.map((entry) => {
                      const isSelected = selectedPath === entry.relativePath;
                      const downloadUrl = `/api/nas/spaces/${activeSpace.id}/download?path=${encodeURIComponent(entry.relativePath)}`;
                      return (
                        <div
                          key={entry.relativePath}
                          role="option"
                          aria-selected={isSelected}
                          tabIndex={0}
                          title={`${entry.name}（${entry.kind === 'dir' ? '文件夹，双击进入' : `${formatBytes(entry.sizeBytes)}，双击预览`}）`}
                          onClick={(e) => {
                            e.stopPropagation();
                            setSelectedPath(entry.relativePath);
                          }}
                          onDoubleClick={(e) => {
                            e.stopPropagation();
                            openEntry(entry);
                          }}
                          className="group relative flex flex-col items-center pt-3 pb-2.5 px-2 rounded-[14px] cursor-pointer select-none outline-none transition-colors duration-100"
                          style={{
                            background: isSelected ? 'rgba(37, 99, 235, 0.06)' : 'transparent',
                          }}
                        >
                          {/* 悬停/选中右上角快捷操作浮条 */}
                          <div
                            className={`absolute top-1.5 right-1.5 z-10 flex items-center gap-0.5 rounded-[8px] p-0.5 transition-opacity duration-150 ${
                              isSelected ? 'opacity-100 pointer-events-auto' : 'opacity-0 pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto focus-within:opacity-100 focus-within:pointer-events-auto'
                            }`}
                            style={{
                              background: 'var(--oa-glass-modal)',
                              border: '1px solid var(--oa-stroke)',
                              boxShadow: 'var(--oa-shadow-active)',
                            }}
                            onClick={(e) => e.stopPropagation()}
                            onDoubleClick={(e) => e.stopPropagation()}
                          >
                            {entry.kind === 'dir' ? (
                              <button
                                type="button"
                                className="w-[22px] h-[22px] rounded-[6px] grid place-items-center border-none bg-transparent cursor-pointer hover:bg-[var(--oa-surface-hover)]"
                                style={{ color: 'var(--oa-text-2)' }}
                                title="打开文件夹"
                                aria-label={`打开文件夹 ${entry.name}`}
                                onClick={() => navigateToPath(entry.relativePath)}
                              >
                                <FolderOpen size={12.5} strokeWidth={1.9} />
                              </button>
                            ) : (
                              <>
                                <button
                                  type="button"
                                  className="w-[22px] h-[22px] rounded-[6px] grid place-items-center border-none bg-transparent cursor-pointer hover:bg-[var(--oa-surface-hover)]"
                                  style={{ color: 'var(--oa-text-2)' }}
                                  title="预览文件"
                                  aria-label={`预览 ${entry.name}`}
                                  onClick={() => void openPreview(entry)}
                                >
                                  <Eye size={12.5} strokeWidth={1.9} />
                                </button>
                                <a
                                  href={downloadUrl}
                                  download={entry.name}
                                  className="w-[22px] h-[22px] rounded-[6px] grid place-items-center no-underline hover:bg-[var(--oa-surface-hover)]"
                                  style={{ color: 'var(--oa-text-2)' }}
                                  title="下载文件"
                                  aria-label={`下载 ${entry.name}`}
                                >
                                  <Download size={12.5} strokeWidth={1.9} />
                                </a>
                              </>
                            )}
                            {canWrite ? (
                              <>
                                <button
                                  type="button"
                                  className="w-[22px] h-[22px] rounded-[6px] grid place-items-center border-none bg-transparent cursor-pointer hover:bg-[var(--oa-surface-hover)]"
                                  style={{ color: 'var(--oa-text-2)' }}
                                  title="重命名"
                                  aria-label={`重命名 ${entry.name}`}
                                  onClick={() => {
                                    setRenameTarget(entry);
                                    setRenameValue(entry.name);
                                  }}
                                >
                                  <Pencil size={12} strokeWidth={1.9} />
                                </button>
                                <button
                                  type="button"
                                  className="w-[22px] h-[22px] rounded-[6px] grid place-items-center border-none bg-transparent cursor-pointer hover:bg-red-500/10"
                                  style={{ color: 'var(--oa-danger)' }}
                                  title={entry.kind === 'dir' ? '删除空文件夹' : '删除文件'}
                                  aria-label={`删除 ${entry.name}`}
                                  onClick={() => setDeleteTarget(entry)}
                                >
                                  <Trash2 size={12} strokeWidth={1.9} />
                                </button>
                              </>
                            ) : null}
                          </div>

                          {/* 居中大图标容器 */}
                          <div
                            className="w-[84px] h-[76px] rounded-[12px] grid place-items-center mb-1.5 transition-colors duration-100"
                            style={{
                              background: isSelected ? 'rgba(100, 116, 139, 0.14)' : 'transparent',
                            }}
                          >
                            <NasFileIcon entry={entry} size="lg" spaceId={activeSpace.id} />
                          </div>

                          {/* 居中最多 2 行截断文件名（选中为 macOS 标志性蓝色胶囊） */}
                          <div
                            className="max-w-full px-2 py-[2px] rounded-[6px] text-[12.5px] leading-[1.35] text-center break-all line-clamp-2 transition-colors duration-100"
                            style={{
                              background: isSelected
                                ? 'linear-gradient(180deg, #3B82F6 0%, #2563EB 100%)'
                                : 'transparent',
                              color: isSelected ? '#FFFFFF' : 'var(--oa-text)',
                              fontWeight: isSelected ? 600 : 500,
                              boxShadow: isSelected ? '0 1px 3px rgba(37, 99, 235, 0.32)' : 'none',
                            }}
                          >
                            {entry.name}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ) : viewMode === 'list' ? (
                  /* 视图 2：macOS Finder 详细列表视图（粘性排序表头 + 紧凑斑马纹） */
                  <table className="w-full border-collapse table-fixed text-[12.5px]">
                    <thead>
                      <tr
                        className="sticky top-0 z-10 text-left text-[11.5px] font-semibold"
                        style={{
                          background: 'var(--oa-glass-sub)',
                          borderBottom: '1px solid var(--oa-hairline)',
                          color: 'var(--oa-text-3)',
                        }}
                      >
                        {(
                          [
                            { key: 'name' as const, label: '名称', className: 'w-auto pl-4 pr-2' },
                            { key: 'mtimeMs' as const, label: '修改日期', className: 'hidden md:table-cell w-[158px] px-2.5' },
                            { key: 'sizeBytes' as const, label: '大小', className: 'hidden sm:table-cell w-[96px] px-2.5 text-right' },
                            { key: 'kind' as const, label: '种类', className: 'hidden lg:table-cell w-[132px] px-2.5 pr-4' },
                          ] as const
                        ).map((col) => {
                          const isActive = sortKey === col.key;
                          const isRight = col.key === 'sizeBytes';
                          return (
                            <th key={col.key} className={`py-2 font-semibold whitespace-nowrap ${col.className}`}>
                              <button
                                type="button"
                                onClick={() => handleToggleSort(col.key)}
                                className={`inline-flex items-center gap-1 border-none bg-transparent p-0 cursor-pointer text-[11.5px] font-semibold ${
                                  isRight ? 'flex-row-reverse' : ''
                                }`}
                                style={{ color: isActive ? 'var(--oa-text)' : 'var(--oa-text-3)' }}
                              >
                                <span>{col.label}</span>
                                {isActive ? (
                                  sortDir === 'asc' ? (
                                    <ArrowUp size={11.5} strokeWidth={2.2} style={{ color: 'var(--oa-brand)' }} />
                                  ) : (
                                    <ArrowDown size={11.5} strokeWidth={2.2} style={{ color: 'var(--oa-brand)' }} />
                                  )
                                ) : null}
                              </button>
                            </th>
                          );
                        })}
                        <th className="w-[116px] pr-3 py-2 text-right font-semibold whitespace-nowrap">
                          操作
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredEntries.map((entry, idx) => {
                        const isSelected = selectedPath === entry.relativePath;
                        const isStripe = idx % 2 === 1;
                        const downloadUrl = `/api/nas/spaces/${activeSpace.id}/download?path=${encodeURIComponent(entry.relativePath)}`;
                        return (
                          <tr
                            key={entry.relativePath}
                            aria-selected={isSelected}
                            onClick={(e) => {
                              e.stopPropagation();
                              setSelectedPath(entry.relativePath);
                            }}
                            onDoubleClick={(e) => {
                              e.stopPropagation();
                              openEntry(entry);
                            }}
                            className="group h-[36px] cursor-pointer select-none transition-colors duration-100"
                            style={{
                              background: isSelected
                                ? 'var(--oa-brand-soft)'
                                : isStripe
                                  ? 'rgba(120, 120, 128, 0.045)'
                                  : 'transparent',
                              boxShadow: isSelected ? 'inset 0 0 0 1px rgba(37, 99, 235, 0.22)' : 'none',
                            }}
                          >
                            <td className="pl-4 pr-2 py-0">
                              <div className="flex items-center gap-2.5 min-w-0">
                                <NasFileIcon entry={entry} size="sm" />
                                <span
                                  className="truncate text-[13px]"
                                  style={{
                                    color: 'var(--oa-text)',
                                    fontWeight: isSelected ? 600 : 500,
                                  }}
                                  title={entry.name}
                                >
                                  {entry.name}
                                </span>
                              </div>
                            </td>
                            <td
                              className="hidden md:table-cell px-2.5 py-0 text-[12px] tabular-nums whitespace-nowrap"
                              style={{ color: 'var(--oa-text-2)' }}
                            >
                              {formatTime(entry.mtimeMs)}
                            </td>
                            <td
                              className="hidden sm:table-cell px-2.5 py-0 text-[12px] tabular-nums text-right whitespace-nowrap"
                              style={{ color: 'var(--oa-text-2)' }}
                            >
                              {entry.kind === 'dir' ? '--' : formatBytes(entry.sizeBytes)}
                            </td>
                            <td
                              className="hidden lg:table-cell px-2.5 pr-4 py-0 text-[12px] truncate"
                              style={{ color: 'var(--oa-text-3)' }}
                              title={getFileKindLabel(entry)}
                            >
                              {getFileKindLabel(entry)}
                            </td>
                            <td
                              className="pr-2.5 py-0 text-right whitespace-nowrap"
                              onClick={(e) => e.stopPropagation()}
                              onDoubleClick={(e) => e.stopPropagation()}
                            >
                              <div
                                className={`inline-flex items-center justify-end gap-0.5 transition-opacity duration-100 ${
                                  isSelected ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 focus-within:opacity-100'
                                }`}
                              >
                                {entry.kind === 'file' ? (
                                  <>
                                    <button
                                      type="button"
                                      className="oa-icon-btn !w-6 !h-6"
                                      title="预览"
                                      aria-label={`预览 ${entry.name}`}
                                      onClick={() => void openPreview(entry)}
                                    >
                                      <Eye size={13} strokeWidth={1.85} />
                                    </button>
                                    <a
                                      href={downloadUrl}
                                      download={entry.name}
                                      className="oa-icon-btn !w-6 !h-6 no-underline"
                                      title="下载文件"
                                      aria-label={`下载 ${entry.name}`}
                                    >
                                      <Download size={13} strokeWidth={1.85} />
                                    </a>
                                  </>
                                ) : (
                                  <button
                                    type="button"
                                    className="oa-icon-btn !w-6 !h-6"
                                    title="打开文件夹"
                                    aria-label={`打开文件夹 ${entry.name}`}
                                    onClick={() => navigateToPath(entry.relativePath)}
                                  >
                                    <FolderOpen size={13} strokeWidth={1.85} />
                                  </button>
                                )}
                                {canWrite ? (
                                  <>
                                    <button
                                      type="button"
                                      className="oa-icon-btn !w-6 !h-6"
                                      title="重命名"
                                      aria-label={`重命名 ${entry.name}`}
                                      onClick={() => {
                                        setRenameTarget(entry);
                                        setRenameValue(entry.name);
                                      }}
                                    >
                                      <Pencil size={12.5} strokeWidth={1.85} />
                                    </button>
                                    <button
                                      type="button"
                                      className="oa-icon-btn !w-6 !h-6"
                                      style={{ color: 'var(--oa-danger)' }}
                                      title={entry.kind === 'dir' ? '删除空文件夹' : '删除文件'}
                                      aria-label={`删除 ${entry.name}`}
                                      onClick={() => setDeleteTarget(entry)}
                                    >
                                      <Trash2 size={12.5} strokeWidth={1.85} />
                                    </button>
                                  </>
                                ) : null}
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                ) : (
                  /* 视图 3：原有行卡片视图 */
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
                            onClick={() => openEntry(entry)}
                          >
                            <NasFileIcon entry={entry} size="sm" />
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

              {/* 拖拽上传柔和叠加引导层 */}
              {isDraggingFiles && canWrite && !uploading ? (
                <div
                  className="absolute inset-2 z-20 rounded-[14px] flex flex-col items-center justify-center gap-2 pointer-events-none"
                  style={{
                    background: 'var(--oa-brand-soft)',
                    border: '2px dashed var(--oa-brand)',
                  }}
                >
                  <div
                    className="w-12 h-12 rounded-[14px] grid place-items-center"
                    style={{ background: 'var(--oa-glass-card)', color: 'var(--oa-brand)', boxShadow: 'var(--oa-shadow-active)' }}
                  >
                    <Upload size={22} strokeWidth={2} />
                  </div>
                  <div className="text-[14px] font-bold" style={{ color: 'var(--oa-brand)' }}>
                    松开鼠标上传至当前目录
                  </div>
                  <div className="text-[12px]" style={{ color: 'var(--oa-text-2)' }}>
                    {currentPath ? `目标位置：/${currentPath}` : '目标位置：根目录'} · 单文件上限 {formatBytes(maxUploadBytes)}
                  </div>
                </div>
              ) : null}

              {/* 底部状态栏（选中条目时展示详情与一键快捷操作） */}
              <div
                className="px-4 py-2 text-[11.5px] flex flex-wrap items-center justify-between gap-2 shrink-0 tabular-nums min-h-[38px]"
                style={{
                  borderTop: '1px solid var(--oa-hairline)',
                  background: 'var(--oa-surface-soft)',
                  color: 'var(--oa-text-3)',
                }}
              >
                {selectedEntry ? (
                  <>
                    <div className="flex items-center gap-2 min-w-0 flex-1">
                      <NasFileIcon entry={selectedEntry} size="sm" />
                      <span className="font-semibold truncate max-w-[260px]" style={{ color: 'var(--oa-text)' }} title={selectedEntry.name}>
                        {selectedEntry.name}
                      </span>
                      <span className="hidden sm:inline shrink-0">{getFileKindLabel(selectedEntry)}</span>
                      <span className="hidden sm:inline shrink-0">·</span>
                      <span className="shrink-0">
                        {selectedEntry.kind === 'dir' ? '文件夹' : formatBytes(selectedEntry.sizeBytes)}
                      </span>
                      <span className="hidden md:inline shrink-0">· 修改于 {formatTime(selectedEntry.mtimeMs)}</span>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      {selectedEntry.kind === 'dir' ? (
                        <Button variant="tonal" size="sm" className="!h-[25px] !px-2.5 !text-[11.5px]" onClick={() => navigateToPath(selectedEntry.relativePath)}>
                          <FolderOpen size={12.5} strokeWidth={1.9} />
                          <span>打开</span>
                        </Button>
                      ) : (
                        <>
                          <Button variant="tonal" size="sm" className="!h-[25px] !px-2.5 !text-[11.5px]" onClick={() => void openPreview(selectedEntry)}>
                            <Eye size={12.5} strokeWidth={1.9} />
                            <span>预览</span>
                          </Button>
                          <a
                            href={`/api/nas/spaces/${activeSpace.id}/download?path=${encodeURIComponent(selectedEntry.relativePath)}`}
                            download={selectedEntry.name}
                            className="oa-btn oa-btn-glass oa-btn-sm !h-[25px] !px-2.5 !text-[11.5px] no-underline"
                          >
                            <Download size={12.5} strokeWidth={1.9} />
                            <span>下载</span>
                          </a>
                        </>
                      )}
                      {canWrite ? (
                        <>
                          <Button
                            variant="ghost"
                            size="sm"
                            className="!h-[25px] !px-2 !text-[11.5px]"
                            onClick={() => {
                              setRenameTarget(selectedEntry);
                              setRenameValue(selectedEntry.name);
                            }}
                          >
                            <Pencil size={12} strokeWidth={1.9} />
                            <span className="hidden sm:inline">重命名</span>
                          </Button>
                          <Button
                            variant="danger-glass"
                            size="sm"
                            className="!h-[25px] !px-2 !text-[11.5px]"
                            onClick={() => setDeleteTarget(selectedEntry)}
                          >
                            <Trash2 size={12} strokeWidth={1.9} />
                            <span className="hidden sm:inline">删除</span>
                          </Button>
                        </>
                      ) : null}
                    </div>
                  </>
                ) : (
                  <>
                    <span>共 {filteredEntries.length} 项{searchQuery.trim() ? `（已筛选，原始 ${entries.length} 项）` : ''}</span>
                    <span>单文件上传上限：{formatBytes(maxUploadBytes)} · 全程经 OA 权限网关校验与审计</span>
                  </>
                )}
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
        size={isWidePreviewKind ? (previewExpanded ? 'xl' : 'wide') : 'default'}
        headerActions={
          previewEntry && previewSpaceId !== null ? (
            <>
              {canOpenPreviewInNewTab ? (
                <a
                  href={previewUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="oa-icon-btn shrink-0 no-underline"
                  title="在新标签页打开"
                  aria-label="在新标签页打开"
                >
                  <ExternalLink size={14.5} strokeWidth={1.85} />
                </a>
              ) : null}
              {isWidePreviewKind ? (
                <button
                  type="button"
                  className="oa-icon-btn shrink-0"
                  onClick={() => setPreviewExpanded((prev) => !prev)}
                  title={previewExpanded ? '还原默认宽幅' : '放大预览'}
                  aria-label={previewExpanded ? '还原默认宽幅' : '放大预览'}
                >
                  {previewExpanded ? (
                    <Minimize2 size={14.5} strokeWidth={1.85} />
                  ) : (
                    <Maximize2 size={14.5} strokeWidth={1.85} />
                  )}
                </button>
              ) : null}
            </>
          ) : undefined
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
                  className="rounded-[14px] p-2.5 overflow-hidden flex items-center justify-center"
                  style={{ background: 'var(--oa-surface-soft)', border: '1px solid var(--oa-hairline)' }}
                >
                  <img
                    key={previewUrl}
                    src={previewUrl}
                    alt={previewEntry.name}
                    className={`max-w-full ${previewExpanded ? 'max-h-[78vh]' : 'max-h-[68vh]'} object-contain rounded-[10px]`}
                    onError={() => setPreviewImgFailed(true)}
                  />
                </div>
              )
            ) : previewEntry.previewKind === 'pdf' ? (
              <div
                className="rounded-[14px] overflow-hidden"
                style={{ background: 'var(--oa-surface-soft)', border: '1px solid var(--oa-hairline)' }}
              >
                <div
                  className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2 text-[12px]"
                  style={{ borderBottom: '1px solid var(--oa-hairline)', color: 'var(--oa-text-2)' }}
                >
                  <span>若浏览器插件未自动渲染，可点击右上角新标签页打开或下载原文件。</span>
                  <a
                    href={previewUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 font-medium no-underline hover:underline shrink-0"
                    style={{ color: 'var(--oa-brand)' }}
                  >
                    <ExternalLink size={12.5} strokeWidth={1.9} />
                    <span>新标签页打开</span>
                  </a>
                </div>
                <div className="p-2">
                  <iframe
                    key={previewUrl}
                    src={previewUrl}
                    title={previewEntry.name}
                    className="w-full h-[74vh] rounded-[12px] border-0 bg-white"
                  />
                </div>
              </div>
            ) : previewEntry.previewKind === 'video' ? (
              previewMediaFailed ? (
                <div
                  className="rounded-[14px] p-6 text-center space-y-2 text-[13px]"
                  style={{ background: 'var(--oa-surface-soft)', border: '1px solid var(--oa-hairline)', color: 'var(--oa-text-2)' }}
                >
                  <AlertCircle size={22} className="mx-auto" style={{ color: 'var(--oa-warn)' }} />
                  <div className="font-semibold" style={{ color: 'var(--oa-text)' }}>
                    当前浏览器无法直接播放此视频
                  </div>
                  <div className="text-[12px]" style={{ color: 'var(--oa-text-3)' }}>
                    可能是视频编码暂不被浏览器支持（如部分 HEVC / MKV / AVI 格式），或文件已移动、权限已变更。请点击下方「下载原文件」使用本地播放器打开。
                  </div>
                </div>
              ) : (
                <div
                  className="rounded-[14px] p-2 overflow-hidden"
                  style={{ background: 'var(--oa-surface-soft)', border: '1px solid var(--oa-hairline)' }}
                >
                  <video
                    key={previewUrl}
                    controls
                    playsInline
                    preload="metadata"
                    src={previewUrl}
                    className="w-full max-h-[72vh] rounded-[12px] bg-black"
                    onError={() => setPreviewMediaFailed(true)}
                  />
                </div>
              )
            ) : previewEntry.previewKind === 'audio' ? (
              previewMediaFailed ? (
                <div
                  className="rounded-[14px] p-6 text-center space-y-2 text-[13px]"
                  style={{ background: 'var(--oa-surface-soft)', border: '1px solid var(--oa-hairline)', color: 'var(--oa-text-2)' }}
                >
                  <AlertCircle size={22} className="mx-auto" style={{ color: 'var(--oa-warn)' }} />
                  <div className="font-semibold" style={{ color: 'var(--oa-text)' }}>
                    当前浏览器无法直接播放此音频
                  </div>
                  <div className="text-[12px]" style={{ color: 'var(--oa-text-3)' }}>
                    可能是音频编码不受支持，或文件已移动、权限已变更。请点击下方「下载原文件」收听。
                  </div>
                </div>
              ) : (
                <div
                  className="rounded-[16px] p-5 space-y-4"
                  style={{
                    background: 'var(--oa-glass-card)',
                    border: '1px solid var(--oa-hairline)',
                    boxShadow: '0 2px 12px rgba(15, 23, 42, 0.05)',
                  }}
                >
                  <div className="flex items-center gap-3.5 min-w-0">
                    <div
                      className="w-12 h-12 rounded-[14px] grid place-items-center shrink-0"
                      style={{ background: 'var(--oa-brand-soft)', color: 'var(--oa-brand)' }}
                    >
                      <Music size={22} strokeWidth={1.9} />
                    </div>
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="text-[14px] font-semibold truncate" style={{ color: 'var(--oa-text)' }} title={previewEntry.name}>
                        {previewEntry.name}
                      </div>
                      <div className="flex items-center gap-2 text-[12px] tabular-nums" style={{ color: 'var(--oa-text-3)' }}>
                        <span>{formatBytes(previewEntry.sizeBytes)}</span>
                        {previewEntry.extension ? (
                          <Chip tone="neutral" className="!text-[10.5px] !px-1.5 !py-0 uppercase">
                            {previewEntry.extension.replace(/^\./, '')}
                          </Chip>
                        ) : null}
                      </div>
                    </div>
                  </div>
                  <audio
                    key={previewUrl}
                    controls
                    preload="metadata"
                    src={previewUrl}
                    className="w-full"
                    onError={() => setPreviewMediaFailed(true)}
                  />
                </div>
              )
            ) : previewDocxData ? (
              <div className="space-y-2.5">
                {previewDocxData.truncated ? (
                  <div
                    className="rounded-[10px] px-3 py-2 text-[12px]"
                    style={{ background: 'var(--oa-warn-soft)', color: 'var(--oa-warn)' }}
                  >
                    文档内容较长，预览已自动截断，请下载原文件查看完整内容。
                  </div>
                ) : null}
                <div
                  className="rounded-[14px] px-5 py-6 sm:px-9 sm:py-8 space-y-3.5"
                  style={{
                    background: 'var(--oa-glass-card)',
                    border: '1px solid var(--oa-hairline)',
                    boxShadow: '0 2px 12px rgba(15, 23, 42, 0.05)',
                  }}
                >
                  {previewDocxData.blocks.length === 0 ? (
                    <div className="py-10 text-center space-y-2">
                      <FileText size={26} strokeWidth={1.6} className="mx-auto" style={{ color: 'var(--oa-text-3)' }} />
                      <div className="text-[13px]" style={{ color: 'var(--oa-text-3)' }}>
                        该 Word 文档暂无可显示的文本或表格内容。
                      </div>
                    </div>
                  ) : (
                    previewDocxData.blocks.map((block, bIdx) => {
                      if (block.type === 'heading') {
                        if (block.level === 1) {
                          return (
                            <h2
                              key={bIdx}
                              className="m-0 pt-2 pb-1.5 text-[20px] font-bold leading-snug break-words"
                              style={{ color: 'var(--oa-text)', borderBottom: '1px solid var(--oa-hairline)' }}
                            >
                              {block.text}
                            </h2>
                          );
                        }
                        if (block.level === 2) {
                          return (
                            <h3
                              key={bIdx}
                              className="m-0 pt-2 text-[16.5px] font-bold leading-snug break-words"
                              style={{ color: 'var(--oa-text)' }}
                            >
                              {block.text}
                            </h3>
                          );
                        }
                        return (
                          <h4
                            key={bIdx}
                            className="m-0 pt-1 text-[14.5px] font-semibold leading-snug break-words"
                            style={{ color: 'var(--oa-text)' }}
                          >
                            {block.text}
                          </h4>
                        );
                      }
                      if (block.type === 'paragraph') {
                        return (
                          <p
                            key={bIdx}
                            className="m-0 text-[13.5px] leading-[1.75] whitespace-pre-wrap break-words"
                            style={{
                              color: 'var(--oa-text)',
                              fontWeight: block.bold ? 600 : 400,
                            }}
                          >
                            {block.text}
                          </p>
                        );
                      }
                      const colCount = block.rows.reduce((max, row) => Math.max(max, row.length), 0);
                      return (
                        <div
                          key={bIdx}
                          className="overflow-x-auto rounded-[10px]"
                          style={{ border: '1px solid var(--oa-hairline)' }}
                        >
                          <table className="w-full border-collapse text-[12.5px]">
                            <tbody>
                              {block.rows.map((row, rIdx) => {
                                const isHeaderRow = rIdx === 0;
                                return (
                                  <tr
                                    key={rIdx}
                                    style={{
                                      background: isHeaderRow ? 'var(--oa-surface-soft)' : 'transparent',
                                    }}
                                  >
                                    {Array.from({ length: Math.max(colCount, row.length) }).map((_, cIdx) => (
                                      <td
                                        key={cIdx}
                                        className={`px-3 py-2 align-top whitespace-pre-wrap break-words min-w-[80px] ${
                                          isHeaderRow ? 'font-semibold' : ''
                                        }`}
                                        style={{
                                          color: 'var(--oa-text)',
                                          borderRight:
                                            cIdx < Math.max(colCount, row.length) - 1
                                              ? '1px solid var(--oa-hairline)'
                                              : 'none',
                                          borderBottom:
                                            rIdx < block.rows.length - 1
                                              ? '1px solid var(--oa-hairline)'
                                              : 'none',
                                        }}
                                      >
                                        {row[cIdx] ?? ''}
                                      </td>
                                    ))}
                                  </tr>
                                );
                              })}
                            </tbody>
                          </table>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            ) : previewXlsxData ? (
              <div className="space-y-2.5">
                {previewXlsxData.truncated || activeXlsxSheet?.truncated ? (
                  <div
                    className="rounded-[10px] px-3 py-2 text-[12px]"
                    style={{ background: 'var(--oa-warn-soft)', color: 'var(--oa-warn)' }}
                  >
                    表格内容较大，当前仅预览部分工作表或行列，请下载原文件查看完整数据。
                  </div>
                ) : null}

                {previewXlsxData.sheets.length === 0 ? (
                  <div
                    className="rounded-[14px] p-8 text-center space-y-2"
                    style={{ background: 'var(--oa-surface-soft)', border: '1px solid var(--oa-hairline)' }}
                  >
                    <FileSpreadsheet size={26} strokeWidth={1.6} className="mx-auto" style={{ color: 'var(--oa-text-3)' }} />
                    <div className="text-[13px]" style={{ color: 'var(--oa-text-3)' }}>
                      该 Excel 工作簿暂无可显示的工作表。
                    </div>
                  </div>
                ) : (
                  <>
                    {/* Sheet 切换标签栏 */}
                    <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5" role="tablist" aria-label="工作表切换">
                      {previewXlsxData.sheets.map((sheet, sIdx) => {
                        const isActive = sIdx === safeActiveSheetIdx;
                        return (
                          <button
                            key={`${sheet.name}-${sIdx}`}
                            type="button"
                            role="tab"
                            aria-selected={isActive}
                            onClick={() => setPreviewActiveSheetIdx(sIdx)}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[9px] text-[12px] whitespace-nowrap shrink-0 cursor-pointer transition-all duration-150"
                            style={{
                              background: isActive ? 'var(--oa-glass-card)' : 'var(--oa-surface-soft)',
                              color: isActive ? 'var(--oa-brand)' : 'var(--oa-text-2)',
                              fontWeight: isActive ? 600 : 500,
                              border: isActive ? '1px solid rgba(37, 99, 235, 0.25)' : '1px solid var(--oa-hairline)',
                              boxShadow: isActive ? 'var(--oa-shadow-active)' : 'none',
                            }}
                          >
                            <FileSpreadsheet size={12.5} strokeWidth={1.9} />
                            <span>{sheet.name || `工作表 ${sIdx + 1}`}</span>
                          </button>
                        );
                      })}
                    </div>

                    {!activeXlsxSheet || activeXlsxSheet.rows.length === 0 ? (
                      <div
                        className="rounded-[12px] p-8 text-center text-[13px]"
                        style={{ background: 'var(--oa-surface-soft)', border: '1px solid var(--oa-hairline)', color: 'var(--oa-text-3)' }}
                      >
                        当前工作表暂无数据。
                      </div>
                    ) : (
                      <div
                        className="overflow-auto rounded-[12px] max-h-[66vh]"
                        style={{ background: 'var(--oa-glass-card)', border: '1px solid var(--oa-hairline)' }}
                      >
                        <table className="border-collapse text-[12px] w-max min-w-full">
                          <thead>
                            <tr>
                              <th
                                className="sticky top-0 left-0 z-20 w-[44px] min-w-[44px] px-2 py-1.5 text-center font-semibold tabular-nums select-none"
                                style={{
                                  background: 'var(--oa-surface-soft)',
                                  color: 'var(--oa-text-3)',
                                  borderRight: '1px solid var(--oa-hairline)',
                                  borderBottom: '1px solid var(--oa-hairline)',
                                }}
                              >
                                #
                              </th>
                              {Array.from({ length: activeXlsxColCount }).map((_, cIdx) => (
                                <th
                                  key={cIdx}
                                  className="sticky top-0 z-10 px-3 py-1.5 text-center font-semibold min-w-[96px] whitespace-nowrap select-none"
                                  style={{
                                    background: 'var(--oa-surface-soft)',
                                    color: 'var(--oa-text-3)',
                                    borderRight: cIdx < activeXlsxColCount - 1 ? '1px solid var(--oa-hairline)' : 'none',
                                    borderBottom: '1px solid var(--oa-hairline)',
                                  }}
                                >
                                  {formatXlsxColLabel(cIdx)}
                                </th>
                              ))}
                            </tr>
                          </thead>
                          <tbody>
                            {activeXlsxSheet.rows.map((row, rIdx) => {
                              const isStripe = rIdx % 2 === 1;
                              return (
                                <tr
                                  key={rIdx}
                                  style={{
                                    background: isStripe ? 'rgba(120, 120, 128, 0.045)' : 'transparent',
                                  }}
                                >
                                  <td
                                    className="sticky left-0 z-10 px-2 py-1.5 text-center tabular-nums font-medium select-none"
                                    style={{
                                      background: 'var(--oa-surface-soft)',
                                      color: 'var(--oa-text-3)',
                                      borderRight: '1px solid var(--oa-hairline)',
                                      borderBottom: rIdx < activeXlsxSheet.rows.length - 1 ? '1px solid var(--oa-hairline)' : 'none',
                                    }}
                                  >
                                    {rIdx + 1}
                                  </td>
                                  {Array.from({ length: activeXlsxColCount }).map((_, cIdx) => (
                                    <td
                                      key={cIdx}
                                      className="px-3 py-1.5 align-top whitespace-pre-wrap break-words max-w-[320px]"
                                      style={{
                                        color: 'var(--oa-text)',
                                        fontWeight: rIdx === 0 ? 600 : 400,
                                        borderRight: cIdx < activeXlsxColCount - 1 ? '1px solid var(--oa-hairline)' : 'none',
                                        borderBottom: rIdx < activeXlsxSheet.rows.length - 1 ? '1px solid var(--oa-hairline)' : 'none',
                                      }}
                                    >
                                      {row[cIdx] ?? ''}
                                    </td>
                                  ))}
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </>
                )}
              </div>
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
                <pre className="oa-terminal whitespace-pre-wrap break-words m-0 max-h-[68vh] overflow-y-auto">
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
                <div className="text-[12px] leading-relaxed" style={{ color: 'var(--oa-text-3)' }}>
                  支持在线安全预览：图片（PNG / JPG / WEBP / GIF / BMP / AVIF / ICO）、PDF、Word（DOCX）、Excel（XLSX）、视频、音频与纯文本文件，其他格式请点击下方「下载原文件」。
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
