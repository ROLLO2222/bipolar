/**
 * NAS 权限管理台（老板 / 系统管理员 / 活跃部门负责人）。
 *
 * 权限分级与安全准则：
 * - boss：挂载卷登记/编辑/启停、目录空间创建（含敏感双授权空间）/编辑/归档、全量授权与拒绝名单治理；
 * - sysadmin：挂载卷管理、非敏感目录空间创建与编辑、非敏感空间授权（不可自授或授总大脑）；
 * - 活跃部门负责人：直接聚焦「目录空间与权限」，仅管理本部门授权空间与跨部门授权/拒绝名单。
 *
 * 防覆盖原则：收到 SSE refreshTick 时仅静默更新后台数据，绝不清空正在打开的 Modal / 表单草稿。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUp,
  Ban,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Folder,
  FolderLock,
  FolderOpen,
  FolderPlus,
  HardDrive,
  ListPlus,
  Loader2,
  Lock,
  Pencil,
  Plus,
  RefreshCw,
  ScanSearch,
  Server,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  Wifi,
  WifiOff,
} from 'lucide-react';
import type {
  AgentDto,
  DepartmentDto,
  NasAccessDenyDto,
  NasAccessGrantDto,
  NasAccessLevel,
  NasBatchMountItemInput,
  NasBatchMountsResponseDto,
  NasBatchSpaceItemInput,
  NasBatchSpacesResponseDto,
  NasDenySubjectType,
  NasDiscoverCandidateDto,
  NasGrantSubjectType,
  NasMountBrowseDto,
  NasMountDto,
  NasProtocol,
  NasSpaceDto,
  NasSpaceType,
  NasStatusDto,
  UserDto,
} from '../../../src/shared/api.js';
import { api, ApiError } from '../api.js';
import { copyText, formatTime } from '../util.js';
import {
  Button,
  Chip,
  Drawer,
  EmptyState,
  ErrorBanner,
  Field,
  Modal,
  SegmentedControl,
  useToast,
  type NavRoute,
} from '../components/ui/index.js';

type AdminTab = 'spaces' | 'mounts';
type ExpiryPreset = 'permanent' | '24h' | '7d' | '30d' | 'custom';

function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes === 0) return '0 B';
  if (bytes >= 1024 * 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024 / 1024 / 1024).toFixed(2)} TB`;
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function spaceTypeLabel(t: NasSpaceType): string {
  if (t === 'department') return '部门空间';
  if (t === 'company') return '全公司共享';
  return '跨部门专项';
}

function subjectTypeLabel(t: NasGrantSubjectType | NasDenySubjectType): string {
  if (t === 'user') return '员工';
  if (t === 'department') return '部门';
  if (t === 'agent') return '岗位 Agent';
  return '全公司';
}

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,48}$/;
const MAX_BATCH_NAS_ITEMS = 50;

const SLUG_ZH_DICT: [string, string][] = [
  ['供应链', 'supply'],
  ['财务', 'finance'],
  ['设计', 'design'],
  ['电商', 'ecommerce'],
  ['运营', 'ops'],
  ['线上', 'online'],
  ['品牌', 'brand'],
  ['人力', 'hr'],
  ['商品', 'merch'],
  ['企划', 'planning'],
  ['视频', 'video'],
  ['宣传', 'media'],
  ['生产', 'prod'],
  ['研发', 'dev'],
  ['开发', 'dev'],
  ['测试', 'test'],
  ['公共', 'shared'],
  ['共享', 'shared'],
];

const SENSITIVE_NAME_RE = /财务|薪酬|底价|人力|工资|人事/;

function normalizeMatchText(raw: string): string {
  return raw
    .replace(/^[【\[][^】\]]+[】\]]\s*/g, '')
    .trim()
    .toLowerCase()
    .replace(/[\s\-_·]+/g, '');
}

/** 根据目录名生成合规且不重名的空间标识（slug） */
function suggestNasSlug(name: string, usedSlugs: Set<string>): string {
  let translated = name;
  for (const [zh, en] of SLUG_ZH_DICT) {
    if (translated.includes(zh)) {
      translated = translated.split(zh).join(` ${en} `);
    }
  }
  const tokens = translated.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  let base = tokens.join('-').replace(/^-+|-+$/g, '').slice(0, 49).replace(/-+$/g, '');
  const usedLower = new Set<string>();
  usedSlugs.forEach((s) => usedLower.add(s.trim().toLowerCase()));

  if (!base) {
    let idx = 1;
    while (usedLower.has(`nas-space-${idx}`)) idx += 1;
    return `nas-space-${idx}`;
  }
  if (!usedLower.has(base) && SLUG_RE.test(base)) {
    return base;
  }
  let suffix = 2;
  while (true) {
    const tail = `-${suffix}`;
    const trimmed = base.slice(0, 49 - tail.length).replace(/[-_]+$/g, '') || 'nas';
    const candidate = `${trimmed}${tail}`;
    if (!usedLower.has(candidate) && SLUG_RE.test(candidate)) {
      return candidate;
    }
    suffix += 1;
  }
}

/** 根据目录名智能匹配活跃部门 ID */
function matchDepartmentId(dirName: string, depts: DepartmentDto[]): string {
  const target = normalizeMatchText(dirName);
  if (!target) return '';
  const activeDepts = depts.filter((d) => d.status === 'active');
  let exact: DepartmentDto | null = null;
  let best: DepartmentDto | null = null;
  let bestLen = -1;
  for (const d of activeDepts) {
    const dn = normalizeMatchText(d.name);
    if (!dn) continue;
    if (dn === target) {
      exact = d;
      break;
    }
    if (target.includes(dn) || dn.includes(target)) {
      if (dn.length > bestLen) {
        bestLen = dn.length;
        best = d;
      }
    }
  }
  const hit = exact ?? best;
  return hit ? String(hit.id) : '';
}

function isLikelySensitiveName(name: string): boolean {
  return SENSITIVE_NAME_RE.test(name);
}

function normNasPathKey(p: string): string {
  return (p.replace(/\/+$/g, '') || '/').normalize('NFC').toLowerCase();
}

function isPathWithinOrEqual(parentPath: string, childPath: string): boolean {
  const parent = normNasPathKey(parentPath);
  const child = normNasPathKey(childPath);
  if (parent === '/') return true;
  return child === parent || child.startsWith(`${parent}/`);
}

function pathsOverlap(a: string, b: string): boolean {
  const na = normNasPathKey(a);
  const nb = normNasPathKey(b);
  if (na === '/' || nb === '/') return true;
  return na === nb || na.startsWith(`${nb}/`) || nb.startsWith(`${na}/`);
}

interface BatchMountDraftRow {
  candidate: NasDiscoverCandidateDto;
  selected: boolean;
  mountName: string;
  slug: string;
  spaceType: NasSpaceType;
  departmentId: string;
  defaultAccess: NasAccessLevel;
  isSensitive: boolean;
}

interface BatchSpaceDraftRow {
  name: string;
  relativePath: string;
  boundSpaceId: number | null;
  boundSpaceName: string | null;
  selected: boolean;
  displayName: string;
  slug: string;
  spaceType: NasSpaceType;
  departmentId: string;
  defaultAccess: NasAccessLevel;
  isSensitive: boolean;
}

const SYNOLOGY_SMB_CMD = `sudo mkdir -p /mnt/synology
sudo mount -t cifs //192.168.110.49/company_nas /mnt/synology \\
  -o username=bipolar_oa_svc,password=<SMB密码>,vers=3.0,noserverino,nounix,iocharset=utf8,soft,actimeo=1,uid=$(id -u),gid=$(id -g),file_mode=0644,dir_mode=0755`;

const SYNOLOGY_NFS_CMD = `sudo mkdir -p /mnt/synology
sudo mount -t nfs4 -o soft,actimeo=1 192.168.110.49:/volume1/company_nas /mnt/synology`;

const ENV_SAMPLE = `NAS_ALLOWED_ROOTS=/mnt/synology
NAS_MAX_UPLOAD_MB=100`;

export function NasAdminPage({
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
  const isBoss = user.role === 'boss';
  const isBossOrAdmin = user.role === 'boss' || user.role === 'sysadmin';

  const [tab, setTab] = useState<AdminTab>('spaces');
  const [status, setStatus] = useState<NasStatusDto | null>(null);
  const [mounts, setMounts] = useState<NasMountDto[]>([]);
  const [spaces, setSpaces] = useState<NasSpaceDto[]>([]);
  const [users, setUsers] = useState<UserDto[]>([]);
  const [depts, setDepts] = useState<DepartmentDto[]>([]);
  const [agents, setAgents] = useState<AgentDto[]>([]);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [cmdOpen, setCmdOpen] = useState(false);

  // 挂载卷登记 / 编辑 Modal
  const [mountModalOpen, setMountModalOpen] = useState(false);
  const [editingMount, setEditingMount] = useState<NasMountDto | null>(null);
  const [mName, setMName] = useState('');
  const [mProtocol, setMProtocol] = useState<NasProtocol>('smb');
  const [mRootPath, setMRootPath] = useState('/mnt/synology');
  const [mNasHost, setMNasHost] = useState('192.168.110.49');
  const [mShareName, setMShareName] = useState('');
  const [mBusy, setMBusy] = useState(false);

  // 新建目录空间 Modal
  const [createSpaceOpen, setCreateSpaceOpen] = useState(false);
  const [csMountId, setCsMountId] = useState<number>(0);
  const [csName, setCsName] = useState('');
  const [csSlug, setCsSlug] = useState('');
  const [csRelPath, setCsRelPath] = useState('');
  const [csCreateDir, setCsCreateDir] = useState(true);
  const [csSpaceType, setCsSpaceType] = useState<NasSpaceType>('department');
  const [csDeptId, setCsDeptId] = useState('');
  const [csDefaultAccess, setCsDefaultAccess] = useState<NasAccessLevel>('rw');
  const [csSensitive, setCsSensitive] = useState(false);
  const [csAutoApprove, setCsAutoApprove] = useState(false);
  const [csDesc, setCsDesc] = useState('');
  const [csBusy, setCsBusy] = useState(false);

  // 挂载卷目录实时浏览状态（嵌在新建空间弹窗内）
  const [browserOpen, setBrowserOpen] = useState(false);
  const [browsePath, setBrowsePath] = useState('');
  const [browseData, setBrowseData] = useState<NasMountBrowseDto | null>(null);
  const [browseLoading, setBrowseLoading] = useState(false);
  const [browseError, setBrowseError] = useState('');
  const browseSeqRef = useRef(0);

  // 批量扫描并登记挂载卷 Modal
  const [batchMountOpen, setBatchMountOpen] = useState(false);
  const [bmLoading, setBmLoading] = useState(false);
  const [bmError, setBmError] = useState('');
  const [bmAllowedRoots, setBmAllowedRoots] = useState<string[]>([]);
  const [bmProtocol, setBmProtocol] = useState<NasProtocol>('smb');
  const [bmNasHost, setBmNasHost] = useState('192.168.110.49');
  const [bmAutoSpace, setBmAutoSpace] = useState(true);
  const [bmRows, setBmRows] = useState<BatchMountDraftRow[]>([]);
  const [bmBusy, setBmBusy] = useState(false);
  const [bmResult, setBmResult] = useState<NasBatchMountsResponseDto | null>(null);
  const bmSeqRef = useRef(0);

  // 批量导入目录空间 Modal
  const [batchSpaceOpen, setBatchSpaceOpen] = useState(false);
  const [bsMountId, setBsMountId] = useState<number>(0);
  const [bsPath, setBsPath] = useState('');
  const [bsLoading, setBsLoading] = useState(false);
  const [bsError, setBsError] = useState('');
  const [bsRows, setBsRows] = useState<BatchSpaceDraftRow[]>([]);
  const [bsBusy, setBsBusy] = useState(false);
  const [bsResult, setBsResult] = useState<NasBatchSpacesResponseDto | null>(null);
  const bsSeqRef = useRef(0);

  // 编辑空间属性 Modal
  const [editSpaceTarget, setEditSpaceTarget] = useState<NasSpaceDto | null>(null);
  const [esName, setEsName] = useState('');
  const [esType, setEsType] = useState<NasSpaceType>('shared');
  const [esDeptId, setEsDeptId] = useState('');
  const [esDefaultAccess, setEsDefaultAccess] = useState<NasAccessLevel>('rw');
  const [esSensitive, setEsSensitive] = useState(false);
  const [esAutoApprove, setEsAutoApprove] = useState(false);
  const [esDesc, setEsDesc] = useState('');
  const [esBusy, setEsBusy] = useState(false);

  // 授权与拒绝名单抽屉
  const [selectedSpace, setSelectedSpace] = useState<NasSpaceDto | null>(null);
  const [grants, setGrants] = useState<NasAccessGrantDto[]>([]);
  const [denies, setDenies] = useState<NasAccessDenyDto[]>([]);
  const [gdLoading, setGdLoading] = useState(false);
  const [gdError, setGdError] = useState('');
  const gdSeqRef = useRef(0);

  // 新增授权表单
  const [gSubjectType, setGSubjectType] = useState<NasGrantSubjectType>('user');
  const [gSubjectId, setGSubjectId] = useState('');
  const [gAccessLevel, setGAccessLevel] = useState<NasAccessLevel>('ro');
  const [gExpiryPreset, setGExpiryPreset] = useState<ExpiryPreset>('permanent');
  const [gCustomDate, setGCustomDate] = useState('');
  const [gReason, setGReason] = useState('');
  const [gBusy, setGBusy] = useState(false);

  // 新增拒绝表单
  const [dSubjectType, setDSubjectType] = useState<NasDenySubjectType>('user');
  const [dSubjectId, setDSubjectId] = useState('');
  const [dReason, setDReason] = useState('');
  const [dBusy, setDBusy] = useState(false);

  const listSeqRef = useRef(0);
  const prevAuthzEpochRef = useRef(authzEpoch);

  const tabOptions = useMemo(() => {
    const opts: { value: AdminTab; label: string; count?: number }[] = [
      { value: 'spaces', label: '目录空间与权限', count: spaces.length },
    ];
    if (isBossOrAdmin) {
      opts.push({ value: 'mounts', label: '挂载卷管理', count: mounts.length });
    }
    return opts;
  }, [isBossOrAdmin, spaces.length, mounts.length]);

  useEffect(() => {
    if (!isBossOrAdmin && tab === 'mounts') {
      setTab('spaces');
    }
  }, [isBossOrAdmin, tab]);

  const loadAll = useCallback(async () => {
    const seq = ++listSeqRef.current;
    setError('');
    try {
      const stPromise = api.nasStatus();
      const spPromise = api.nasListSpaces('manage');
      const mPromise = isBossOrAdmin ? api.nasListMounts() : Promise.resolve({ mounts: [] as NasMountDto[] });
      const dPromise = api.departments().catch(() => ({ departments: [] as DepartmentDto[] }));
      const [st, spRes, mRes, dRes] = await Promise.all([stPromise, spPromise, mPromise, dPromise]);
      if (seq !== listSeqRef.current) return;
      setStatus(st);
      setSpaces(spRes.spaces);
      setMounts(mRes.mounts);
      setDepts(dRes.departments);
      // 仅同步已打开抽屉对应的元数据对象，不重置抽屉表单草稿
      setSelectedSpace((prev) => (prev ? spRes.spaces.find((s) => s.id === prev.id) ?? null : null));
    } catch (e) {
      if (seq !== listSeqRef.current) return;
      setError(e instanceof ApiError ? e.message : '加载 NAS 管理数据失败。');
    } finally {
      if (seq === listSeqRef.current) {
        setLoading(false);
      }
    }
  }, [isBossOrAdmin]);

  useEffect(() => {
    void loadAll();
  }, [loadAll, refreshTick]);

  const loadGrantsAndDenies = useCallback(async (spaceId: number) => {
    const seq = ++gdSeqRef.current;
    setGdLoading(true);
    setGdError('');
    try {
      const [gRes, dRes, uRes, dpRes, aRes] = await Promise.all([
        api.nasListGrants(spaceId),
        api.nasListDenies(spaceId),
        api.users().catch(() => ({ users: [] as UserDto[] })),
        api.departments().catch(() => ({ departments: [] as DepartmentDto[] })),
        api.agentsOverview().catch(() => ({ agents: [] as AgentDto[], legacyTokens: [] })),
      ]);
      if (seq !== gdSeqRef.current) return;
      setGrants(gRes.grants);
      setDenies(dRes.denies);
      setUsers(uRes.users);
      setDepts(dpRes.departments);
      setAgents(aRes.agents);
    } catch (e) {
      if (seq !== gdSeqRef.current) return;
      setGdError(e instanceof ApiError ? e.message : '加载空间授权明细失败。');
    } finally {
      if (seq === gdSeqRef.current) {
        setGdLoading(false);
      }
    }
  }, []);

  // authz_changed 时重新核验管理权限，若原打开的空间不再有权管理则立即关闭
  useEffect(() => {
    if (authzEpoch === prevAuthzEpochRef.current) return;
    prevAuthzEpochRef.current = authzEpoch;
    void loadAll();
    if (selectedSpace) {
      void loadGrantsAndDenies(selectedSpace.id);
    }
  }, [authzEpoch, loadAll, loadGrantsAndDenies, selectedSpace]);

  const openSpaceDrawer = (sp: NasSpaceDto) => {
    setSelectedSpace(sp);
    setGSubjectType(sp.isSensitive ? 'user' : 'user');
    setGSubjectId('');
    setGAccessLevel('ro');
    setGExpiryPreset('permanent');
    setGCustomDate('');
    setGReason('');
    setDSubjectType('user');
    setDSubjectId('');
    setDReason('');
    void loadGrantsAndDenies(sp.id);
  };

  // 打开挂载卷弹窗
  const openCreateMount = () => {
    setEditingMount(null);
    setMName('');
    setMProtocol('smb');
    setMRootPath(status?.allowedRoots[0] || '/mnt/synology');
    setMNasHost('192.168.110.49');
    setMShareName('');
    setMountModalOpen(true);
  };

  const openEditMount = (m: NasMountDto) => {
    setEditingMount(m);
    setMName(m.name);
    setMProtocol(m.protocol);
    setMRootPath(m.rootPath);
    setMNasHost(m.nasHost);
    setMShareName(m.shareName);
    setMountModalOpen(true);
  };

  const handleSaveMount = async (e: React.FormEvent) => {
    e.preventDefault();
    setMBusy(true);
    try {
      if (editingMount) {
        await api.nasUpdateMount(editingMount.id, {
          name: mName.trim(),
          nasHost: mNasHost.trim(),
          shareName: mShareName.trim(),
        });
        showToast('挂载卷信息已更新');
      } else {
        await api.nasCreateMount({
          name: mName.trim(),
          rootPath: mRootPath.trim(),
          protocol: mProtocol,
          nasHost: mNasHost.trim(),
          shareName: mShareName.trim(),
        });
        showToast('已登记新的 NAS 挂载卷');
      }
      setMountModalOpen(false);
      await loadAll();
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '保存挂载卷失败');
    } finally {
      setMBusy(false);
    }
  };

  const handleToggleMountStatus = async (m: NasMountDto) => {
    const nextStatus = m.status === 'active' ? 'disabled' : 'active';
    try {
      await api.nasUpdateMount(m.id, { status: nextStatus });
      showToast(nextStatus === 'active' ? `已启用挂载卷「${m.name}」` : `已停用挂载卷「${m.name}」`);
      await loadAll();
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '更新挂载卷状态失败');
    }
  };

  // 扫描并批量登记挂载卷
  const scanMountCandidates = useCallback(async () => {
    const seq = ++bmSeqRef.current;
    setBmLoading(true);
    setBmError('');
    try {
      const res = await api.nasDiscoverMounts();
      if (seq !== bmSeqRef.current) return;
      setBmAllowedRoots(res.allowedRoots);
      const usedSlugs = new Set(spaces.map((s) => s.slug.toLowerCase()));
      const rows: BatchMountDraftRow[] = res.candidates.map((candidate) => {
        const matchedDept = matchDepartmentId(candidate.suggestedName, depts);
        const slug = suggestNasSlug(candidate.suggestedName, usedSlugs);
        usedSlugs.add(slug);
        return {
          candidate,
          selected: false,
          mountName: candidate.suggestedName,
          slug,
          spaceType: matchedDept ? 'department' : 'shared',
          departmentId: matchedDept,
          defaultAccess: 'rw',
          isSensitive: false,
        };
      });
      setBmRows(rows);
    } catch (e) {
      if (seq !== bmSeqRef.current) return;
      setBmRows([]);
      setBmError(e instanceof ApiError ? e.message : '扫描 NAS 候选挂载卷失败。');
    } finally {
      if (seq === bmSeqRef.current) {
        setBmLoading(false);
      }
    }
  }, [spaces, depts]);

  const openBatchMountModal = () => {
    setBmProtocol('smb');
    setBmNasHost('192.168.110.49');
    setBmAutoSpace(true);
    setBmResult(null);
    setBmError('');
    setBmRows([]);
    setBatchMountOpen(true);
    void scanMountCandidates();
  };

  const toggleBatchMountRow = (rootPath: string) => {
    setBmRows((prev) => {
      const target = prev.find((r) => r.candidate.rootPath === rootPath);
      if (!target || target.candidate.alreadyMounted || target.candidate.conflictReason) return prev;
      const nextSelected = !target.selected;
      return prev.map((r) => {
        if (r.candidate.rootPath === rootPath) {
          return { ...r, selected: nextSelected };
        }
        if (!nextSelected || !r.selected) return r;
        // 父子双向重叠互斥防呆（NFC + 大小写不敏感）
        if (pathsOverlap(target.candidate.rootPath, r.candidate.rootPath)) {
          return { ...r, selected: false };
        }
        return r;
      });
    });
  };

  const updateBatchMountRow = (rootPath: string, patch: Partial<BatchMountDraftRow>) => {
    setBmRows((prev) =>
      prev.map((r) => (r.candidate.rootPath === rootPath ? { ...r, ...patch } : r)),
    );
  };

  const selectAllBatchMountChildren = () => {
    const pickedPaths: string[] = [];
    let truncated = false;
    const nextRows = bmRows.map((r) => {
      if (r.candidate.isRootItself || r.candidate.alreadyMounted || r.candidate.conflictReason) {
        return { ...r, selected: false };
      }
      if (pickedPaths.some((p) => pathsOverlap(p, r.candidate.rootPath))) {
        return { ...r, selected: false };
      }
      if (pickedPaths.length >= MAX_BATCH_NAS_ITEMS) {
        truncated = true;
        return { ...r, selected: false };
      }
      pickedPaths.push(r.candidate.rootPath);
      return { ...r, selected: true };
    });
    setBmRows(nextRows);
    if (truncated) {
      showToast(`单次最多批量登记 ${MAX_BATCH_NAS_ITEMS} 个挂载卷，已自动选中前 ${MAX_BATCH_NAS_ITEMS} 项`);
    }
  };

  const clearBatchMountSelection = () => {
    setBmRows((prev) => prev.map((r) => ({ ...r, selected: false })));
  };

  const handleSubmitBatchMounts = async (e: React.FormEvent) => {
    e.preventDefault();
    const chosen = bmRows.filter((r) => r.selected);
    if (chosen.length === 0) {
      showToast('请至少选择一个待登记的挂载卷');
      return;
    }
    if (chosen.length > MAX_BATCH_NAS_ITEMS) {
      showToast(`单次最多批量登记 ${MAX_BATCH_NAS_ITEMS} 个挂载卷`);
      return;
    }
    const existingSlugs = new Set(spaces.map((s) => s.slug.toLowerCase()));
    const batchSlugs = new Set<string>();
    for (const row of chosen) {
      if (!row.mountName.trim()) {
        showToast(`请填写「${row.candidate.rootPath}」的挂载卷名称`);
        return;
      }
      if (bmAutoSpace) {
        const slug = row.slug.trim().toLowerCase();
        if (!SLUG_RE.test(slug)) {
          showToast(`「${row.mountName}」的空间 slug 不合法（仅允许小写字母、数字、下划线或短横线，且以字母或数字开头）`);
          return;
        }
        if (existingSlugs.has(slug)) {
          showToast(`空间 slug「${slug}」已被既有空间占用，请修改后重试`);
          return;
        }
        if (batchSlugs.has(slug)) {
          showToast(`本批中存在重复的空间 slug「${slug}」，请修改后重试`);
          return;
        }
        batchSlugs.add(slug);
        if (row.spaceType === 'department' && !row.departmentId) {
          showToast(`请选择「${row.mountName}」对应的归属部门`);
          return;
        }
      }
    }
    const items: NasBatchMountItemInput[] = chosen.map((row) => ({
      name: row.mountName.trim(),
      rootPath: row.candidate.rootPath,
      protocol: bmProtocol,
      nasHost: bmNasHost.trim() || undefined,
      shareName: row.candidate.suggestedShareName || undefined,
      autoCreateSpace: bmAutoSpace
        ? {
            slug: row.slug.trim().toLowerCase(),
            name: row.mountName.trim(),
            spaceType: row.spaceType,
            departmentId: row.spaceType === 'department' ? Number(row.departmentId) : null,
            defaultAccess: row.defaultAccess,
            isSensitive: isBoss ? row.isSensitive : false,
          }
        : undefined,
    }));
    setBmBusy(true);
    try {
      const res = await api.nasBatchCreateMounts(items);
      setBmResult(res);
      const spaceErrCount = res.created.filter((c) => !!c.spaceError).length;
      if (res.failed.length === 0 && spaceErrCount === 0) {
        showToast(`已成功批量登记 ${res.created.length} 个挂载卷`);
      } else {
        showToast(`完成：成功 ${res.created.length} 个，失败 ${res.failed.length} 个${spaceErrCount ? `，空间异常 ${spaceErrCount} 个` : ''}`);
      }
      const createdMounts = res.created.map((c) => c.mount);
      const createdMap = new Map(createdMounts.map((m) => [normNasPathKey(m.rootPath), m]));
      setBmRows((prev) => {
        const createdRootPaths = prev
          .filter((r) => r.candidate.isRootItself && createdMap.has(normNasPathKey(r.candidate.rootPath)))
          .map((r) => r.candidate.rootPath);
        return prev
          // 若某个白名单根在本次被登记成功，移除其下已展开的子目录行（与后端不再展开已覆盖根保持一致）
          .filter(
            (r) =>
              r.candidate.isRootItself ||
              !createdRootPaths.some((rp) => isPathWithinOrEqual(rp, r.candidate.rootPath)),
          )
          .map((r) => {
            const key = normNasPathKey(r.candidate.rootPath);
            const hit = createdMap.get(key);
            if (hit) {
              return {
                ...r,
                selected: false,
                candidate: {
                  ...r.candidate,
                  alreadyMounted: true,
                  existingMountId: hit.id,
                  existingMountName: hit.name,
                },
              };
            }
            if (!r.candidate.alreadyMounted) {
              const overlapMount = createdMounts.find((m) => pathsOverlap(m.rootPath, r.candidate.rootPath));
              if (overlapMount) {
                return {
                  ...r,
                  selected: false,
                  candidate: {
                    ...r.candidate,
                    conflictReason:
                      r.candidate.conflictReason ?? `与既有挂载卷「${overlapMount.name}」存在父子目录重叠`,
                  },
                };
              }
            }
            return r;
          });
      });
      await loadAll();
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '批量登记挂载卷失败');
    } finally {
      setBmBusy(false);
    }
  };

  // 批量导入目录空间
  const loadBatchSpaceDirs = useCallback(async (mountId: number, relPath: string, extraUsedSlugs?: string[]) => {
    if (!mountId) {
      setBsRows([]);
      return;
    }
    const seq = ++bsSeqRef.current;
    setBsLoading(true);
    setBsError('');
    setBsPath(relPath);
    try {
      const res = await api.nasBrowseMount(mountId, relPath);
      if (seq !== bsSeqRef.current) return;
      const usedSlugs = new Set(spaces.map((s) => s.slug.toLowerCase()));
      if (extraUsedSlugs) {
        for (const s of extraUsedSlugs) usedSlugs.add(s.toLowerCase());
      }
      const rows: BatchSpaceDraftRow[] = res.dirs.map((d) => {
        const matchedDept = matchDepartmentId(d.name, depts);
        const slug = suggestNasSlug(d.name, usedSlugs);
        usedSlugs.add(slug);
        return {
          name: d.name,
          relativePath: d.relativePath,
          boundSpaceId: d.boundSpaceId,
          boundSpaceName: d.boundSpaceName,
          selected: false,
          displayName: d.name,
          slug,
          spaceType: matchedDept ? 'department' : 'shared',
          departmentId: matchedDept,
          defaultAccess: 'rw',
          isSensitive: false,
        };
      });
      setBsRows(rows);
    } catch (e) {
      if (seq !== bsSeqRef.current) return;
      setBsRows([]);
      setBsError(e instanceof ApiError ? e.message : '读取挂载卷目录失败。');
    } finally {
      if (seq === bsSeqRef.current) {
        setBsLoading(false);
      }
    }
  }, [spaces, depts]);

  const openBatchSpaceModal = () => {
    const firstActive = mounts.find((m) => m.status === 'active' && m.online) ?? mounts[0];
    const nextMountId = firstActive?.id ?? 0;
    setBsMountId(nextMountId);
    setBsPath('');
    setBsResult(null);
    setBsError('');
    setBsRows([]);
    setBatchSpaceOpen(true);
    if (nextMountId) {
      void loadBatchSpaceDirs(nextMountId, '');
    }
  };

  const updateBatchSpaceRow = (relativePath: string, patch: Partial<BatchSpaceDraftRow>) => {
    setBsRows((prev) =>
      prev.map((r) => (r.relativePath === relativePath ? { ...r, ...patch } : r)),
    );
  };

  const selectAllUnboundSpaces = () => {
    if (bsWholeMountSpace) return;
    let picked = 0;
    let truncated = false;
    const nextRows = bsRows.map((r) => {
      const unbound = r.boundSpaceId === null && !r.boundSpaceName;
      if (!unbound) return { ...r, selected: false };
      if (picked >= MAX_BATCH_NAS_ITEMS) {
        truncated = true;
        return { ...r, selected: false };
      }
      picked += 1;
      return { ...r, selected: true };
    });
    setBsRows(nextRows);
    if (truncated) {
      showToast(`单次最多批量绑定 ${MAX_BATCH_NAS_ITEMS} 个，已自动选中前 ${MAX_BATCH_NAS_ITEMS} 项`);
    }
  };

  const clearBatchSpaceSelection = () => {
    setBsRows((prev) => prev.map((r) => ({ ...r, selected: false })));
  };

  const handleSubmitBatchSpaces = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!bsMountId) {
      showToast('请先选择目标挂载卷');
      return;
    }
    if (bsWholeMountSpace) {
      showToast(`该挂载卷已作为整卷绑定为空间「${bsWholeMountSpace.name}」，其子目录不可重复绑定`);
      return;
    }
    const chosen = bsRows.filter((r) => r.selected && r.boundSpaceId === null && !r.boundSpaceName);
    if (chosen.length === 0) {
      showToast('请至少选择一个未绑定的目录');
      return;
    }
    if (chosen.length > MAX_BATCH_NAS_ITEMS) {
      showToast(`单次最多批量绑定 ${MAX_BATCH_NAS_ITEMS} 个目录空间`);
      return;
    }
    const existingSlugs = new Set(spaces.map((s) => s.slug.toLowerCase()));
    const batchSlugs = new Set<string>();
    for (const row of chosen) {
      if (!row.displayName.trim()) {
        showToast(`请填写目录「${row.name}」的显示名称`);
        return;
      }
      const slug = row.slug.trim().toLowerCase();
      if (!SLUG_RE.test(slug)) {
        showToast(`「${row.displayName}」的 slug 不合法（仅允许小写字母、数字、下划线或短横线，且以字母或数字开头）`);
        return;
      }
      if (existingSlugs.has(slug)) {
        showToast(`空间 slug「${slug}」已被既有空间占用，请修改后重试`);
        return;
      }
      if (batchSlugs.has(slug)) {
        showToast(`本批中存在重复的空间 slug「${slug}」，请修改后重试`);
        return;
      }
      batchSlugs.add(slug);
      if (row.spaceType === 'department' && !row.departmentId) {
        showToast(`请选择「${row.displayName}」对应的归属部门`);
        return;
      }
    }
    const items: NasBatchSpaceItemInput[] = chosen.map((row) => ({
      mountId: bsMountId,
      slug: row.slug.trim().toLowerCase(),
      name: row.displayName.trim(),
      relativePath: row.relativePath,
      spaceType: row.spaceType,
      departmentId: row.spaceType === 'department' ? Number(row.departmentId) : null,
      defaultAccess: row.defaultAccess,
      isSensitive: isBoss ? row.isSensitive : false,
      createDirIfMissing: false,
    }));
    setBsBusy(true);
    try {
      const res = await api.nasBatchCreateSpaces(items);
      setBsResult(res);
      if (res.failed.length === 0) {
        showToast(`已成功批量绑定 ${res.created.length} 个目录空间`);
      } else {
        showToast(`完成：成功 ${res.created.length} 个，失败 ${res.failed.length} 个`);
      }
      await loadAll();
      await loadBatchSpaceDirs(bsMountId, bsPath, res.created.map((s) => s.slug));
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '批量绑定目录空间失败');
    } finally {
      setBsBusy(false);
    }
  };

  // 目录浏览（新建空间弹窗内）
  const browseMount = useCallback(async (mountId: number, relPath: string) => {
    if (!mountId) return;
    const seq = ++browseSeqRef.current;
    setBrowseLoading(true);
    setBrowseError('');
    setBrowsePath(relPath);
    try {
      const res = await api.nasBrowseMount(mountId, relPath);
      if (seq !== browseSeqRef.current) return;
      setBrowseData(res);
    } catch (e) {
      if (seq !== browseSeqRef.current) return;
      setBrowseData(null);
      setBrowseError(e instanceof ApiError ? e.message : '浏览挂载卷目录失败。');
    } finally {
      if (seq === browseSeqRef.current) {
        setBrowseLoading(false);
      }
    }
  }, []);

  const openCreateSpaceModal = () => {
    const firstActive = mounts.find((m) => m.status === 'active' && m.online) ?? mounts[0];
    setCsMountId(firstActive?.id ?? 0);
    setCsName('');
    setCsSlug('');
    setCsRelPath('');
    setCsCreateDir(true);
    setCsSpaceType('department');
    setCsDeptId(depts.find((d) => d.status === 'active')?.id ? String(depts.find((d) => d.status === 'active')!.id) : '');
    setCsDefaultAccess('rw');
    setCsSensitive(false);
    setCsAutoApprove(false);
    setCsDesc('');
    setBrowserOpen(false);
    setBrowseData(null);
    setBrowsePath('');
    setBrowseError('');
    setCreateSpaceOpen(true);
  };

  const handleCreateSpace = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!csMountId) {
      showToast('请先在「挂载卷管理」中登记并启用挂载卷');
      return;
    }
    setCsBusy(true);
    try {
      await api.nasCreateSpace({
        mountId: csMountId,
        slug: csSlug.trim().toLowerCase(),
        name: csName.trim(),
        relativePath: csRelPath.trim(),
        spaceType: csSpaceType,
        departmentId: csSpaceType === 'department' ? Number(csDeptId) : null,
        defaultAccess: csDefaultAccess,
        isSensitive: isBoss ? csSensitive : false,
        autoApproveRoByBrain: isBoss ? csAutoApprove : false,
        description: csDesc.trim(),
        createDirIfMissing: csCreateDir,
      });
      showToast(`已创建并绑定目录空间「${csName.trim()}」`);
      setCreateSpaceOpen(false);
      await loadAll();
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '创建目录空间失败');
    } finally {
      setCsBusy(false);
    }
  };

  const openEditSpace = (sp: NasSpaceDto) => {
    setEditSpaceTarget(sp);
    setEsName(sp.name);
    setEsType(sp.spaceType);
    setEsDeptId(sp.departmentId ? String(sp.departmentId) : '');
    setEsDefaultAccess(sp.defaultAccess);
    setEsSensitive(sp.isSensitive);
    setEsAutoApprove(sp.autoApproveRoByBrain);
    setEsDesc(sp.description);
  };

  const handleUpdateSpace = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editSpaceTarget) return;
    setEsBusy(true);
    try {
      await api.nasUpdateSpace(editSpaceTarget.id, {
        name: esName.trim(),
        spaceType: esType,
        departmentId: esType === 'department' ? (esDeptId ? Number(esDeptId) : null) : null,
        defaultAccess: esDefaultAccess,
        isSensitive: isBoss ? esSensitive : undefined,
        autoApproveRoByBrain: isBoss ? esAutoApprove : undefined,
        description: esDesc.trim(),
      });
      showToast('目录空间属性已更新');
      setEditSpaceTarget(null);
      await loadAll();
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '更新空间属性失败');
    } finally {
      setEsBusy(false);
    }
  };

  const handleArchiveToggle = async (sp: NasSpaceDto) => {
    const nextStatus = sp.status === 'active' ? 'archived' : 'active';
    try {
      await api.nasUpdateSpace(sp.id, { status: nextStatus });
      showToast(nextStatus === 'archived' ? `已归档空间「${sp.name}」` : `已恢复空间「${sp.name}」`);
      await loadAll();
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '操作失败');
    }
  };

  const resolveExpiresAt = (): number | null | 'invalid' => {
    if (gExpiryPreset === 'permanent') return null;
    const now = Date.now();
    if (gExpiryPreset === '24h') return now + 24 * 3600 * 1000;
    if (gExpiryPreset === '7d') return now + 7 * 24 * 3600 * 1000;
    if (gExpiryPreset === '30d') return now + 30 * 24 * 3600 * 1000;
    if (!gCustomDate) return 'invalid';
    const parsed = new Date(`${gCustomDate}T23:59:59`).getTime();
    if (!Number.isFinite(parsed) || parsed <= now) return 'invalid';
    return parsed;
  };

  const handleCreateGrant = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedSpace) return;
    const exp = resolveExpiresAt();
    if (exp === 'invalid') {
      showToast('请选择晚于当前时间的有效截止日期');
      return;
    }
    if (gSubjectType !== 'company' && !gSubjectId) {
      showToast('请选择具体的授权主体');
      return;
    }
    setGBusy(true);
    try {
      await api.nasCreateGrant(selectedSpace.id, {
        subjectType: gSubjectType,
        subjectId: gSubjectType === 'company' ? 0 : Number(gSubjectId),
        accessLevel: gAccessLevel,
        expiresAt: exp,
        reason: gReason.trim(),
      });
      showToast('已添加 NAS 访问授权');
      setGSubjectId('');
      setGReason('');
      await loadGrantsAndDenies(selectedSpace.id);
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '授权失败');
    } finally {
      setGBusy(false);
    }
  };

  const handleRevokeGrant = async (grantId: number) => {
    if (!selectedSpace) return;
    try {
      await api.nasRevokeGrant(grantId);
      showToast('已立即撤销该条授权');
      await loadGrantsAndDenies(selectedSpace.id);
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '撤销授权失败');
    }
  };

  const handleCreateDeny = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedSpace || !dSubjectId) return;
    setDBusy(true);
    try {
      await api.nasCreateDeny(selectedSpace.id, {
        subjectType: dSubjectType,
        subjectId: Number(dSubjectId),
        reason: dReason.trim(),
      });
      showToast('已加入拒绝名单（立即生效且优先级最高）');
      setDSubjectId('');
      setDReason('');
      await loadGrantsAndDenies(selectedSpace.id);
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '添加拒绝名单失败');
    } finally {
      setDBusy(false);
    }
  };

  const handleLiftDeny = async (denyId: number) => {
    if (!selectedSpace) return;
    try {
      await api.nasLiftDeny(denyId);
      showToast('已解除拒绝名单限制');
      await loadGrantsAndDenies(selectedSpace.id);
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '解除拒绝失败');
    }
  };

  const copySnippet = async (text: string, label: string) => {
    const ok = await copyText(text);
    showToast(ok ? `已复制${label}` : '复制失败，请手动选中复制');
  };

  const activeGrants = useMemo(() => grants.filter((g) => !g.revokedAt), [grants]);
  const activeDenies = useMemo(() => denies.filter((d) => !d.liftedAt), [denies]);
  const canEditSelectedSpace =
    !!selectedSpace && (!selectedSpace.isSensitive || isBoss) && selectedSpace.status === 'active';

  const existingSlugSet = useMemo(
    () => new Set(spaces.map((s) => s.slug.toLowerCase())),
    [spaces],
  );

  const bmSelectedCount = useMemo(() => bmRows.filter((r) => r.selected).length, [bmRows]);
  const bmSlugCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const r of bmRows) {
      if (!r.selected) continue;
      const k = r.slug.trim().toLowerCase();
      if (k) counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    return counts;
  }, [bmRows]);

  const bsWholeMountSpace = useMemo(() => {
    if (!bsMountId) return null;
    return spaces.find((s) => s.mountId === bsMountId && s.status === 'active' && s.relativePath === '') ?? null;
  }, [spaces, bsMountId]);

  const bsSelectedCount = useMemo(
    () =>
      bsWholeMountSpace
        ? 0
        : bsRows.filter((r) => r.selected && r.boundSpaceId === null && !r.boundSpaceName).length,
    [bsRows, bsWholeMountSpace],
  );
  const bsSlugCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const r of bsRows) {
      if (!r.selected || r.boundSpaceId !== null || r.boundSpaceName) continue;
      const k = r.slug.trim().toLowerCase();
      if (k) counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    return counts;
  }, [bsRows]);

  if (loading) {
    return (
      <div className="h-full flex items-center justify-center gap-2 text-[13.5px]" style={{ color: 'var(--oa-text-2)' }}>
        <Loader2 size={16} className="animate-spin" />
        <span>正在加载 NAS 权限治理台…</span>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* 顶部网关状态横幅 */}
      <section className="oa-sub-panel p-4 space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1.5 min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <Server size={16} strokeWidth={1.85} style={{ color: status?.enabled ? 'var(--oa-brand)' : 'var(--oa-warn)' }} />
              <span className="text-[14.5px] font-bold" style={{ color: 'var(--oa-text)' }}>
                NAS 文件权限网关状态
              </span>
              <Chip tone={status?.enabled ? 'ok' : 'warn'}>
                {status?.enabled ? '已启用' : '未配置白名单'}
              </Chip>
            </div>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[12px]" style={{ color: 'var(--oa-text-2)' }}>
              <span>
                白名单根路径：
                {status?.allowedRoots && status.allowedRoots.length > 0 ? (
                  <code className="oa-mono ml-1">{status.allowedRoots.join(' , ')}</code>
                ) : status?.enabled ? (
                  <span className="ml-1" style={{ color: 'var(--oa-text-2)' }}>
                    已由系统管理员配置（宿主机路径已隐藏）
                  </span>
                ) : (
                  <span className="ml-1" style={{ color: 'var(--oa-warn)' }}>
                    尚未配置 NAS_ALLOWED_ROOTS
                  </span>
                )}
              </span>
              <span className="tabular-nums">
                单文件上传上限：{status ? formatBytes(status.maxUploadBytes) : '—'}
              </span>
              <span className="tabular-nums">
                Agent 读/写上限：{status ? `${formatBytes(status.maxAgentReadBytes)} / ${formatBytes(status.maxAgentWriteBytes)}` : '—'}
              </span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5 shrink-0">
            <Button variant="glass" size="sm" onClick={() => setCmdOpen((v) => !v)}>
              <Terminal size={13.5} strokeWidth={1.85} />
              <span>群晖 DS1019+ 挂载参考</span>
              {cmdOpen ? <ChevronDown size={13.5} strokeWidth={1.9} /> : <ChevronRight size={13.5} strokeWidth={1.9} />}
            </Button>
            <Button variant="glass" size="sm" onClick={() => onNavigate('nas-files')}>
              <FolderOpen size={13.5} strokeWidth={1.85} />
              <span>打开资料库</span>
            </Button>
            <Button variant="ghost" size="sm" onClick={() => void loadAll()}>
              <RefreshCw size={13.5} strokeWidth={1.85} />
              <span>刷新</span>
            </Button>
          </div>
        </div>

        {/* 折叠式群晖挂载命令参考 */}
        {cmdOpen ? (
          <div
            className="pt-3 space-y-3"
            style={{ borderTop: '1px solid var(--oa-hairline)' }}
          >
            <div className="text-[12px]" style={{ color: 'var(--oa-text-2)' }}>
              以下示例以群晖 DS1019+（内网 IP <code className="oa-mono">192.168.110.49</code>）为例，请在 OA 宿主机挂载后重启服务：
            </div>
            <div className="grid grid-cols-1 xl:grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[12px] font-semibold" style={{ color: 'var(--oa-text)' }}>
                    方案 A：SMB3 / CIFS 挂载（推荐）
                  </span>
                  <button
                    type="button"
                    className="oa-ink-copy-btn"
                    onClick={() => void copySnippet(SYNOLOGY_SMB_CMD, 'SMB3 挂载命令')}
                  >
                    <Copy size={12} strokeWidth={2} />
                    <span>复制</span>
                  </button>
                </div>
                <pre className="oa-terminal m-0 whitespace-pre">{SYNOLOGY_SMB_CMD}</pre>
              </div>
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[12px] font-semibold" style={{ color: 'var(--oa-text)' }}>
                    方案 B：NFSv4 挂载 + 环境变量示例
                  </span>
                  <button
                    type="button"
                    className="oa-ink-copy-btn"
                    onClick={() => void copySnippet(`${SYNOLOGY_NFS_CMD}\n\n${ENV_SAMPLE}`, 'NFS 挂载与 .env 配置')}
                  >
                    <Copy size={12} strokeWidth={2} />
                    <span>复制</span>
                  </button>
                </div>
                <pre className="oa-terminal m-0 whitespace-pre">{`${SYNOLOGY_NFS_CMD}\n\n# Bipolar OA .env\n${ENV_SAMPLE}`}</pre>
              </div>
            </div>
          </div>
        ) : null}
      </section>

      {error ? <ErrorBanner message={error} onRetry={() => void loadAll()} /> : null}

      {/* 分栏控制器 + 主操作按钮 */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <SegmentedControl options={tabOptions} value={tab} onChange={setTab} />
        <div className="flex flex-wrap items-center gap-2">
          {tab === 'spaces' && isBossOrAdmin ? (
            <>
              <Button variant="tonal" size="sm" onClick={openBatchSpaceModal}>
                <ListPlus size={14} strokeWidth={1.9} />
                <span>批量导入目录</span>
              </Button>
              <Button variant="primary" size="sm" onClick={openCreateSpaceModal}>
                <FolderPlus size={14} strokeWidth={1.9} />
                <span>新建 / 绑定目录空间</span>
              </Button>
            </>
          ) : null}
          {tab === 'mounts' && isBossOrAdmin ? (
            <>
              <Button variant="tonal" size="sm" onClick={openBatchMountModal}>
                <ScanSearch size={14} strokeWidth={1.9} />
                <span>扫描并批量登记</span>
              </Button>
              <Button variant="primary" size="sm" onClick={openCreateMount}>
                <Plus size={14} strokeWidth={2} />
                <span>登记挂载卷</span>
              </Button>
            </>
          ) : null}
        </div>
      </div>

      {/* Tab 1：目录空间与权限 */}
      {tab === 'spaces' ? (
        spaces.length === 0 ? (
          <section className="oa-sub-panel p-4">
            <EmptyState
              title="暂无可管理的 NAS 目录空间"
              description={
                isBossOrAdmin
                  ? '请先在「挂载卷管理」登记已挂载的群晖共享目录，再点击右上角「新建 / 绑定目录空间」。'
                  : '当前暂无您负责或获授权管理的 NAS 空间。'
              }
              action={
                isBossOrAdmin ? (
                  <Button
                    variant="tonal"
                    size="sm"
                    onClick={() => (mounts.length === 0 ? setTab('mounts') : openCreateSpaceModal())}
                  >
                    {mounts.length === 0 ? '去登记挂载卷' : '新建 / 绑定目录空间'}
                  </Button>
                ) : undefined
              }
            />
          </section>
        ) : (
          <div className="oa-table-wrap">
            <table className="oa-table">
              <thead>
                <tr>
                  <th>空间名称 / 标识</th>
                  <th>类型 / 归属部门</th>
                  <th>挂载卷与相对路径</th>
                  <th>默认权限</th>
                  <th>状态</th>
                  <th className="text-right">操作</th>
                </tr>
              </thead>
              <tbody>
                {spaces.map((sp) => (
                  <tr key={sp.id} onClick={() => openSpaceDrawer(sp)}>
                    <td>
                      <div className="font-semibold text-[13.5px] flex items-center gap-1.5 flex-wrap">
                        {sp.isSensitive ? (
                          <Lock size={13.5} strokeWidth={2} className="shrink-0" style={{ color: 'var(--oa-danger)' }} aria-label="敏感空间" />
                        ) : (
                          <FolderLock size={14} strokeWidth={1.75} className="shrink-0" style={{ color: 'var(--oa-brand)' }} />
                        )}
                        <span>{sp.name}</span>
                        {sp.isSensitive ? <Chip tone="danger">敏感双授权</Chip> : null}
                      </div>
                      <div className="oa-mono text-[11.5px]" style={{ color: 'var(--oa-text-3)' }}>
                        {sp.slug}
                      </div>
                    </td>
                    <td>
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <Chip tone={sp.isSensitive ? 'danger' : 'neutral'}>{spaceTypeLabel(sp.spaceType)}</Chip>
                        {sp.departmentName ? (
                          <span className="text-[12px]" style={{ color: 'var(--oa-text-2)' }}>
                            {sp.departmentName}
                          </span>
                        ) : null}
                      </div>
                    </td>
                    <td>
                      <div className="text-[12.5px] flex items-center gap-1.5">
                        <span>{sp.mountName}</span>
                        {sp.mountOnline ? (
                          <span className="text-[11px]" style={{ color: 'var(--oa-ok)' }}>在线</span>
                        ) : (
                          <Chip tone="danger">
                            <WifiOff size={10.5} strokeWidth={2} />
                            <span>离线</span>
                          </Chip>
                        )}
                      </div>
                      <div className="oa-mono text-[11.5px]" style={{ color: 'var(--oa-text-3)' }}>
                        /{sp.relativePath || ''}
                      </div>
                    </td>
                    <td>
                      <Chip tone={sp.defaultAccess === 'rw' ? 'brand' : 'neutral'}>
                        {sp.defaultAccess === 'rw' ? '读写 rw' : '只读 ro'}
                      </Chip>
                    </td>
                    <td>
                      {sp.status === 'archived' ? (
                        <Chip tone="neutral">已归档</Chip>
                      ) : (
                        <span className="text-[12.5px]" style={{ color: 'var(--oa-text-2)' }}>
                          活跃
                        </span>
                      )}
                    </td>
                    <td className="text-right" onClick={(e) => e.stopPropagation()}>
                      <div className="inline-flex items-center gap-1 justify-end">
                        <Button variant="tonal" size="sm" onClick={() => openSpaceDrawer(sp)}>
                          <ShieldCheck size={13} strokeWidth={1.9} />
                          <span>授权</span>
                        </Button>
                        {isBossOrAdmin && (!sp.isSensitive || isBoss) ? (
                          <>
                            <Button variant="ghost" size="sm" onClick={() => openEditSpace(sp)} title="编辑空间">
                              <Pencil size={13} strokeWidth={1.85} />
                            </Button>
                            <Button variant="glass" size="sm" onClick={() => void handleArchiveToggle(sp)}>
                              {sp.status === 'active' ? '归档' : '恢复'}
                            </Button>
                          </>
                        ) : null}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )
      ) : null}

      {/* Tab 2：挂载卷管理（仅老板 / 管理员） */}
      {tab === 'mounts' && isBossOrAdmin ? (
        mounts.length === 0 ? (
          <section className="oa-sub-panel p-4">
            <EmptyState
              title="尚未登记 NAS 挂载卷"
              description="请先在宿主机挂载群晖 NAS 共享目录，再点击「登记挂载卷」接入 OA 网关。"
              action={
                <div className="flex flex-wrap items-center justify-center gap-2">
                  <Button variant="tonal" size="sm" onClick={openBatchMountModal}>
                    <ScanSearch size={14} strokeWidth={1.9} />
                    <span>扫描并批量登记</span>
                  </Button>
                  <Button variant="primary" size="sm" onClick={openCreateMount}>
                    <Plus size={14} strokeWidth={2} />
                    <span>登记挂载卷</span>
                  </Button>
                </div>
              }
            />
          </section>
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
            {mounts.map((m) => {
              const hasCapacity = m.totalBytes !== null && m.totalBytes > 0 && m.freeBytes !== null;
              const usedBytes = hasCapacity ? Math.max(0, m.totalBytes! - m.freeBytes!) : 0;
              const usedPct = hasCapacity ? Math.min(100, Math.round((usedBytes / m.totalBytes!) * 100)) : 0;
              return (
                <section key={m.id} className="oa-sub-panel p-4 space-y-3">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <HardDrive size={15.5} strokeWidth={1.85} style={{ color: 'var(--oa-brand)' }} />
                        <span className="text-[14.5px] font-bold" style={{ color: 'var(--oa-text)' }}>
                          {m.name}
                        </span>
                        <Chip tone="neutral">{m.protocol.toUpperCase()}</Chip>
                        {m.status === 'disabled' ? (
                          <Chip tone="danger">已停用</Chip>
                        ) : m.online ? (
                          <Chip tone="ok">
                            <Wifi size={11} strokeWidth={2} />
                            <span>在线</span>
                          </Chip>
                        ) : (
                          <Chip tone="danger">
                            <WifiOff size={11} strokeWidth={2} />
                            <span>离线</span>
                          </Chip>
                        )}
                      </div>
                      <div className="oa-mono text-[11.5px] mt-1 truncate" style={{ color: 'var(--oa-text-3)' }} title={m.rootPath}>
                        宿主机：{m.rootPath}
                      </div>
                      {m.nasHost || m.shareName ? (
                        <div className="text-[12px] mt-0.5 truncate" style={{ color: 'var(--oa-text-2)' }}>
                          群晖地址：{m.nasHost || '—'}{m.shareName ? ` / ${m.shareName}` : ''}
                        </div>
                      ) : null}
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      <Button variant="ghost" size="sm" onClick={() => openEditMount(m)}>
                        <Pencil size={13} strokeWidth={1.85} />
                      </Button>
                      <Button
                        variant={m.status === 'active' ? 'danger-glass' : 'tonal'}
                        size="sm"
                        onClick={() => void handleToggleMountStatus(m)}
                      >
                        {m.status === 'active' ? '停用' : '启用'}
                      </Button>
                    </div>
                  </div>

                  {!m.online && m.offlineReason ? (
                    <div
                      className="rounded-[10px] px-3 py-2 text-[12px]"
                      style={{ background: 'var(--oa-danger-soft)', color: 'var(--oa-danger)' }}
                    >
                      离线原因：{m.offlineReason}
                    </div>
                  ) : null}

                  {/* 容量进度条 */}
                  {hasCapacity ? (
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between text-[11.5px] tabular-nums" style={{ color: 'var(--oa-text-2)' }}>
                        <span>已用 {formatBytes(usedBytes)}（{usedPct}%）</span>
                        <span>剩余 {formatBytes(m.freeBytes)} / 共 {formatBytes(m.totalBytes)}</span>
                      </div>
                      <div className="h-2 w-full rounded-full overflow-hidden" style={{ background: 'var(--oa-surface-soft)' }}>
                        <div
                          className="h-full rounded-full transition-all"
                          style={{
                            width: `${usedPct}%`,
                            background: usedPct >= 90 ? 'var(--oa-danger)' : usedPct >= 75 ? 'var(--oa-warn)' : 'var(--oa-brand)',
                          }}
                        />
                      </div>
                    </div>
                  ) : null}

                  <div className="flex items-center justify-between text-[11.5px] tabular-nums" style={{ color: 'var(--oa-text-3)' }}>
                    <span>已绑定活跃空间：{m.spaceCount} 个</span>
                    <span>更新于 {formatTime(m.updatedAt)}</span>
                  </div>
                </section>
              );
            })}
          </div>
        )
      ) : null}

      {/* 右侧：跨部门授权与拒绝名单抽屉 */}
      <Drawer
        open={!!selectedSpace}
        onClose={() => setSelectedSpace(null)}
        title={selectedSpace?.name ?? ''}
        subtitle={
          selectedSpace
            ? `${selectedSpace.slug} · ${spaceTypeLabel(selectedSpace.spaceType)}${selectedSpace.departmentName ? ` · ${selectedSpace.departmentName}` : ''}`
            : undefined
        }
      >
        {selectedSpace ? (
          <div className="space-y-5">
            {selectedSpace.isSensitive ? (
              <div
                className="rounded-[12px] p-3 text-[12px] flex items-start gap-2"
                style={{ background: 'var(--oa-danger-soft)', color: 'var(--oa-danger)' }}
              >
                <ShieldAlert size={16} strokeWidth={1.9} className="shrink-0 mt-0.5" />
                <div>
                  <strong>敏感空间双授权保护：</strong>仅老板可签发或变更授权，且严禁按部门或全公司批量授权，必须逐人及逐岗位 Agent 单独授权。
                </div>
              </div>
            ) : null}

            {gdError ? <ErrorBanner message={gdError} onRetry={() => void loadGrantsAndDenies(selectedSpace.id)} /> : null}

            {/* 新增授权表单 */}
            {canEditSelectedSpace ? (
              <form onSubmit={(e) => void handleCreateGrant(e)} className="oa-list-row space-y-3">
                <div className="text-[12.5px] font-bold" style={{ color: 'var(--oa-text)' }}>
                  新增跨部门 / 定向授权
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <Field label="主体类型">
                    <select
                      className="oa-select !h-[34px] !text-[12.5px]"
                      value={gSubjectType}
                      onChange={(e) => {
                        setGSubjectType(e.target.value as NasGrantSubjectType);
                        setGSubjectId('');
                      }}
                    >
                      <option value="user">员工</option>
                      <option value="agent">岗位 Agent</option>
                      {!selectedSpace.isSensitive ? <option value="department">整个部门</option> : null}
                      {!selectedSpace.isSensitive ? <option value="company">全公司</option> : null}
                    </select>
                  </Field>
                  <Field label="权限级别">
                    <select
                      className="oa-select !h-[34px] !text-[12.5px]"
                      value={gAccessLevel}
                      onChange={(e) => setGAccessLevel(e.target.value as NasAccessLevel)}
                    >
                      <option value="ro">只读（ro）</option>
                      <option value="rw">读写（rw）</option>
                    </select>
                  </Field>
                </div>

                {gSubjectType !== 'company' ? (
                  <Field label="选择具体主体">
                    <select
                      className="oa-select !h-[34px] !text-[12.5px]"
                      value={gSubjectId}
                      onChange={(e) => setGSubjectId(e.target.value)}
                      required
                    >
                      <option value="">请选择…</option>
                      {gSubjectType === 'user'
                        ? users.map((u) => (
                            <option key={u.id} value={u.id}>
                              {u.displayName}（{u.username}）
                            </option>
                          ))
                        : gSubjectType === 'department'
                          ? depts.map((d) => (
                              <option key={d.id} value={d.id}>
                                {d.name}
                              </option>
                            ))
                          : agents.map((a) => (
                              <option key={a.id} value={a.id}>
                                {a.name}
                                {a.isBrain ? ' [总大脑]' : ''} · {a.ownerDisplayName}
                              </option>
                            ))}
                    </select>
                  </Field>
                ) : null}

                <div className="space-y-1.5">
                  <div className="text-[12px] font-semibold" style={{ color: 'var(--oa-text)' }}>
                    有效期
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {(
                      [
                        ['permanent', '长期'],
                        ['24h', '24 小时'],
                        ['7d', '7 天'],
                        ['30d', '30 天'],
                        ['custom', '自定义日期'],
                      ] as [ExpiryPreset, string][]
                    ).map(([key, label]) => (
                      <button
                        key={key}
                        type="button"
                        className={`oa-btn oa-btn-sm ${gExpiryPreset === key ? 'oa-btn-tonal' : 'oa-btn-glass'}`}
                        onClick={() => setGExpiryPreset(key)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  {gExpiryPreset === 'custom' ? (
                    <input
                      type="date"
                      className="oa-input !h-[34px] !text-[12.5px] mt-1.5"
                      value={gCustomDate}
                      onChange={(e) => setGCustomDate(e.target.value)}
                      required
                    />
                  ) : null}
                </div>

                <Field label="授权事由（可选）">
                  <input
                    className="oa-input !h-[34px] !text-[12.5px]"
                    placeholder="如：秋季新品跨部门联调查看打样图"
                    value={gReason}
                    onChange={(e) => setGReason(e.target.value)}
                  />
                </Field>

                <Button variant="primary" size="sm" type="submit" disabled={gBusy}>
                  {gBusy ? '授权中…' : '确认授予权限'}
                </Button>
              </form>
            ) : selectedSpace.isSensitive && !isBoss ? (
              <div className="text-[12px]" style={{ color: 'var(--oa-text-3)' }}>
                当前账号非老板角色，仅可只读查看或联系老板调整敏感空间授权。
              </div>
            ) : null}

            {/* 有效授权列表 */}
            <div className="space-y-2">
              <div className="text-[12px] font-semibold flex items-center justify-between" style={{ color: 'var(--oa-text-3)' }}>
                <span>有效授权名单 ({activeGrants.length})</span>
                {gdLoading ? <Loader2 size={13} className="animate-spin" /> : null}
              </div>
              {activeGrants.length === 0 ? (
                <div className="text-[12px]" style={{ color: 'var(--oa-text-3)' }}>
                  暂无额外显式授权
                </div>
              ) : (
                activeGrants.map((g) => (
                  <div key={g.id} className="oa-list-row !py-2.5 flex items-start justify-between gap-2">
                    <div className="min-w-0 space-y-1">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="text-[13px] font-semibold truncate">{g.subjectName}</span>
                        <Chip tone={g.accessLevel === 'rw' ? 'brand' : 'neutral'}>
                          {g.accessLevel === 'rw' ? '读写 rw' : '只读 ro'}
                        </Chip>
                        {g.expired ? <Chip tone="danger">已过期</Chip> : null}
                      </div>
                      <div className="text-[11px] flex flex-wrap items-center gap-x-2 gap-y-0.5 tabular-nums" style={{ color: 'var(--oa-text-3)' }}>
                        <span>{subjectTypeLabel(g.subjectType)}</span>
                        <span>·</span>
                        <span className="inline-flex items-center gap-1">
                          <Clock size={10.5} strokeWidth={2} />
                          {g.expiresAt ? `至 ${formatTime(g.expiresAt)}` : '长期有效'}
                        </span>
                        {g.createdByName ? <span>· 授权人：{g.createdByName}</span> : null}
                      </div>
                      {g.reason ? (
                        <div className="text-[11.5px]" style={{ color: 'var(--oa-text-2)' }}>
                          事由：{g.reason}
                        </div>
                      ) : null}
                    </div>
                    {canEditSelectedSpace ? (
                      <Button variant="danger-glass" size="sm" onClick={() => void handleRevokeGrant(g.id)}>
                        立即撤销
                      </Button>
                    ) : null}
                  </div>
                ))
              )}
            </div>

            {/* 拒绝名单（黑名单优先级最高） */}
            <div className="space-y-3 pt-3" style={{ borderTop: '1px solid var(--oa-hairline)' }}>
              <div className="text-[12px] font-semibold flex items-center gap-1.5" style={{ color: 'var(--oa-danger)' }}>
                <Ban size={13.5} strokeWidth={2} />
                <span>显式拒绝名单 ({activeDenies.length}) · 优先级最高</span>
              </div>

              {selectedSpace.status === 'active' ? (
                <form onSubmit={(e) => void handleCreateDeny(e)} className="oa-list-row space-y-2.5">
                  <div className="grid grid-cols-2 gap-2">
                    <Field label="对象类型">
                      <select
                        className="oa-select !h-[34px] !text-[12.5px]"
                        value={dSubjectType}
                        onChange={(e) => {
                          setDSubjectType(e.target.value as NasDenySubjectType);
                          setDSubjectId('');
                        }}
                      >
                        <option value="user">员工</option>
                        <option value="agent">岗位 Agent</option>
                      </select>
                    </Field>
                    <Field label="选择对象">
                      <select
                        className="oa-select !h-[34px] !text-[12.5px]"
                        value={dSubjectId}
                        onChange={(e) => setDSubjectId(e.target.value)}
                        required
                      >
                        <option value="">请选择…</option>
                        {dSubjectType === 'user'
                          ? users.map((u) => (
                              <option key={u.id} value={u.id}>
                                {u.displayName}
                              </option>
                            ))
                          : agents.map((a) => (
                              <option key={a.id} value={a.id}>
                                {a.name} · {a.ownerDisplayName}
                              </option>
                            ))}
                      </select>
                    </Field>
                  </div>
                  <Field label="拒绝原因">
                    <input
                      className="oa-input !h-[34px] !text-[12.5px]"
                      placeholder="如：调岗交接期暂时屏蔽读取"
                      value={dReason}
                      onChange={(e) => setDReason(e.target.value)}
                    />
                  </Field>
                  <Button variant="danger-glass" size="sm" type="submit" disabled={dBusy || !dSubjectId}>
                    {dBusy ? '提交中…' : '加入拒绝名单'}
                  </Button>
                </form>
              ) : null}

              {activeDenies.length === 0 ? (
                <div className="text-[12px]" style={{ color: 'var(--oa-text-3)' }}>
                  暂无拒绝名单记录
                </div>
              ) : (
                activeDenies.map((d) => (
                  <div key={d.id} className="oa-list-row !py-2.5 flex items-start justify-between gap-2">
                    <div className="min-w-0 space-y-0.5">
                      <div className="text-[13px] font-semibold truncate">{d.subjectName}</div>
                      <div className="text-[11px]" style={{ color: 'var(--oa-text-3)' }}>
                        {subjectTypeLabel(d.subjectType)} · {d.reason || '未填写原因'}
                      </div>
                    </div>
                    <Button variant="tonal" size="sm" onClick={() => void handleLiftDeny(d.id)}>
                      解除拒绝
                    </Button>
                  </div>
                ))
              )}
            </div>
          </div>
        ) : null}
      </Drawer>

      {/* 登记 / 编辑挂载卷 Modal */}
      <Modal
        open={mountModalOpen}
        onClose={() => setMountModalOpen(false)}
        title={editingMount ? `编辑挂载卷「${editingMount.name}」` : '登记 NAS 挂载卷'}
        subtitle="请确保宿主机挂载路径位于服务端 NAS_ALLOWED_ROOTS 白名单之内。"
      >
        <form onSubmit={(e) => void handleSaveMount(e)} className="space-y-3.5">
          <Field label="挂载卷名称">
            <input
              className="oa-input"
              placeholder="如：群晖 DS1019+ 企业共享"
              value={mName}
              onChange={(e) => setMName(e.target.value)}
              required
            />
          </Field>
          {!editingMount ? (
            <>
              <Field label="挂载协议">
                <select
                  className="oa-select"
                  value={mProtocol}
                  onChange={(e) => setMProtocol(e.target.value as NasProtocol)}
                >
                  <option value="smb">SMB3 / CIFS</option>
                  <option value="nfs">NFSv4</option>
                  <option value="local">本地目录（local）</option>
                </select>
              </Field>
              <Field label="宿主机挂载路径" hint="必须为绝对路径">
                <input
                  className="oa-input oa-mono"
                  placeholder="/mnt/synology"
                  value={mRootPath}
                  onChange={(e) => setMRootPath(e.target.value)}
                  required
                />
              </Field>
            </>
          ) : null}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <Field label="群晖 / NAS IP（可选）">
              <input
                className="oa-input oa-mono"
                placeholder="192.168.110.49"
                value={mNasHost}
                onChange={(e) => setMNasHost(e.target.value)}
              />
            </Field>
            <Field label="共享目录名（可选）">
              <input
                className="oa-input"
                placeholder="如：企业共享"
                value={mShareName}
                onChange={(e) => setMShareName(e.target.value)}
              />
            </Field>
          </div>
          <div className="flex justify-end gap-2 pt-1">
            <Button variant="glass" onClick={() => setMountModalOpen(false)} disabled={mBusy}>
              取消
            </Button>
            <Button variant="primary" type="submit" disabled={mBusy || !mName.trim()}>
              {mBusy ? '保存中…' : editingMount ? '保存修改' : '登记挂载卷'}
            </Button>
          </div>
        </form>
      </Modal>

      {/* 新建 / 绑定目录空间 Modal */}
      <Modal
        open={createSpaceOpen}
        onClose={() => setCreateSpaceOpen(false)}
        title="新建 / 绑定 NAS 目录空间"
        subtitle="可直接点选群晖中已有的目录，或输入新目录名由系统自动创建。"
        wide
      >
        <form onSubmit={(e) => void handleCreateSpace(e)} className="space-y-3.5">
          <Field label="目标挂载卷">
            <select
              className="oa-select"
              value={csMountId}
              onChange={(e) => {
                const nextId = Number(e.target.value);
                setCsMountId(nextId);
                setBrowseData(null);
                setBrowsePath('');
                if (browserOpen && nextId) void browseMount(nextId, '');
              }}
              required
            >
              <option value={0}>请选择挂载卷…</option>
              {mounts.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}（{m.online ? '在线' : '离线'}）
                </option>
              ))}
            </select>
          </Field>

          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[12.5px] font-semibold" style={{ color: 'var(--oa-text)' }}>
                相对目录路径
              </span>
              <Button
                variant="tonal"
                size="sm"
                disabled={!csMountId}
                onClick={() => {
                  const next = !browserOpen;
                  setBrowserOpen(next);
                  if (next && csMountId) void browseMount(csMountId, browsePath);
                }}
              >
                <FolderOpen size={13} strokeWidth={1.85} />
                <span>{browserOpen ? '收起目录浏览器' : '浏览挂载卷现有目录'}</span>
              </Button>
            </div>

            <input
              className="oa-input oa-mono"
              placeholder="如：设计部 或 2026秋季联调（留空表示挂载卷根目录）"
              value={csRelPath}
              onChange={(e) => setCsRelPath(e.target.value)}
            />

            {browserOpen ? (
              <div
                className="rounded-[12px] p-3 space-y-2"
                style={{ background: 'var(--oa-surface-soft)', border: '1px solid var(--oa-hairline)' }}
              >
                <div className="flex items-center justify-between gap-2 text-[12px]">
                  <div className="flex items-center gap-1.5 min-w-0">
                    {browsePath ? (
                      <button
                        type="button"
                        className="oa-icon-btn !w-6 !h-6"
                        onClick={() => {
                          const idx = browsePath.lastIndexOf('/');
                          void browseMount(csMountId, idx >= 0 ? browsePath.slice(0, idx) : '');
                        }}
                      >
                        <ArrowUp size={13} strokeWidth={1.9} />
                      </button>
                    ) : null}
                    <span className="oa-mono truncate" style={{ color: 'var(--oa-text-2)' }}>
                      /{browsePath}
                    </span>
                  </div>
                  <Button
                    variant="glass"
                    size="sm"
                    onClick={() => {
                      setCsRelPath(browsePath);
                      setBrowserOpen(false);
                    }}
                  >
                    选中当前目录
                  </Button>
                </div>

                {browseError ? <ErrorBanner message={browseError} /> : null}
                {browseLoading ? (
                  <div className="py-4 flex items-center justify-center gap-2 text-[12px]" style={{ color: 'var(--oa-text-3)' }}>
                    <Loader2 size={13.5} className="animate-spin" />
                    <span>读取目录中…</span>
                  </div>
                ) : browseData && browseData.dirs.length > 0 ? (
                  <div className="max-h-[180px] overflow-y-auto space-y-1">
                    {browseData.dirs.map((d) => {
                      const picked = csRelPath === d.relativePath;
                      return (
                        <div
                          key={d.relativePath}
                          className={`oa-list-row !py-1.5 !px-2.5 flex items-center justify-between gap-2 ${picked ? 'selected' : ''}`}
                        >
                          <button
                            type="button"
                            className="flex items-center gap-2 min-w-0 flex-1 border-none bg-transparent p-0 text-left cursor-pointer"
                            onClick={() => void browseMount(csMountId, d.relativePath)}
                          >
                            <Folder size={14} strokeWidth={1.8} style={{ color: 'var(--oa-brand)' }} className="shrink-0" />
                            <span className="text-[12.5px] font-semibold truncate" style={{ color: 'var(--oa-text)' }}>
                              {d.name}
                            </span>
                            {d.boundSpaceName ? (
                              <Chip tone="warn">已绑：{d.boundSpaceName}</Chip>
                            ) : null}
                          </button>
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => {
                              setCsRelPath(d.relativePath);
                              if (!csName.trim()) setCsName(d.name);
                              if (!csSlug.trim()) {
                                setCsSlug(suggestNasSlug(d.name, existingSlugSet));
                              }
                              if (csSpaceType === 'department') {
                                const matchedDept = matchDepartmentId(d.name, depts);
                                if (matchedDept) setCsDeptId(matchedDept);
                              }
                              setBrowserOpen(false);
                            }}
                          >
                            <Check size={13} strokeWidth={2} />
                            <span>点选</span>
                          </Button>
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <div className="py-3 text-center text-[12px]" style={{ color: 'var(--oa-text-3)' }}>
                    当前目录下暂无子文件夹
                  </div>
                )}
              </div>
            ) : null}

            <label className="flex items-center gap-2 text-[12.5px] cursor-pointer" style={{ color: 'var(--oa-text-2)' }}>
              <input
                type="checkbox"
                checked={csCreateDir}
                onChange={(e) => setCsCreateDir(e.target.checked)}
              />
              <span>若目录不存在则在 NAS 中自动新建</span>
            </label>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <Field label="空间显示名称">
              <input
                className="oa-input"
                placeholder="如：设计部资料库"
                value={csName}
                onChange={(e) => setCsName(e.target.value)}
                required
              />
            </Field>
            <Field label="空间标识（slug）" hint="小写字母/数字/-/_">
              <input
                className="oa-input oa-mono"
                placeholder="如：design-assets"
                value={csSlug}
                onChange={(e) => setCsSlug(e.target.value)}
                required
              />
            </Field>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <Field label="空间类型">
              <select
                className="oa-select"
                value={csSpaceType}
                onChange={(e) => setCsSpaceType(e.target.value as NasSpaceType)}
              >
                <option value="department">部门空间</option>
                <option value="company">全公司共享</option>
                <option value="shared">跨部门专项</option>
              </select>
            </Field>
            <Field label="默认权限">
              <select
                className="oa-select"
                value={csDefaultAccess}
                onChange={(e) => setCsDefaultAccess(e.target.value as NasAccessLevel)}
              >
                <option value="rw">读写（rw）</option>
                <option value="ro">只读（ro）</option>
              </select>
            </Field>
          </div>

          {csSpaceType === 'department' ? (
            <Field label="归属部门">
              <select className="oa-select" value={csDeptId} onChange={(e) => setCsDeptId(e.target.value)} required>
                <option value="">请选择部门…</option>
                {depts.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name}
                    {d.status === 'disabled' ? '（已停用）' : ''}
                  </option>
                ))}
              </select>
            </Field>
          ) : null}

          <Field label="空间说明（可选）">
            <input
              className="oa-input"
              placeholder="简要说明存放的业务资料范围"
              value={csDesc}
              onChange={(e) => setCsDesc(e.target.value)}
            />
          </Field>

          {isBoss ? (
            <div className="space-y-2 pt-1">
              <label className="flex items-center gap-2 text-[12.5px] cursor-pointer" style={{ color: 'var(--oa-danger)' }}>
                <input
                  type="checkbox"
                  checked={csSensitive}
                  onChange={(e) => setCsSensitive(e.target.checked)}
                />
                <span>标记为敏感空间（双授权保护：仅老板可授，须逐人 + 逐 Agent 授权）</span>
              </label>
              <div className="text-[11.5px] pl-5" style={{ color: 'var(--oa-text-3)' }}>
                跨部门访问申请当前默认统一走「确认中心」由老板审批（后续版本可按需开放总大脑低风险自动放行）。
              </div>
            </div>
          ) : null}

          <div className="flex justify-end gap-2 pt-2">
            <Button variant="glass" onClick={() => setCreateSpaceOpen(false)} disabled={csBusy}>
              取消
            </Button>
            <Button variant="primary" type="submit" disabled={csBusy || !csName.trim() || !csSlug.trim()}>
              {csBusy ? '创建中…' : '创建并绑定空间'}
            </Button>
          </div>
        </form>
      </Modal>

      {/* 编辑目录空间属性 Modal */}
      <Modal
        open={!!editSpaceTarget}
        onClose={() => setEditSpaceTarget(null)}
        title={`编辑空间「${editSpaceTarget?.name ?? ''}」`}
      >
        <form onSubmit={(e) => void handleUpdateSpace(e)} className="space-y-3.5">
          <Field label="空间名称">
            <input className="oa-input" value={esName} onChange={(e) => setEsName(e.target.value)} required />
          </Field>
          <div className="grid grid-cols-2 gap-2.5">
            <Field label="空间类型">
              <select
                className="oa-select"
                value={esType}
                onChange={(e) => setEsType(e.target.value as NasSpaceType)}
              >
                <option value="department">部门空间</option>
                <option value="company">全公司共享</option>
                <option value="shared">跨部门专项</option>
              </select>
            </Field>
            <Field label="默认权限">
              <select
                className="oa-select"
                value={esDefaultAccess}
                onChange={(e) => setEsDefaultAccess(e.target.value as NasAccessLevel)}
              >
                <option value="rw">读写（rw）</option>
                <option value="ro">只读（ro）</option>
              </select>
            </Field>
          </div>
          {esType === 'department' ? (
            <Field label="归属部门">
              <select className="oa-select" value={esDeptId} onChange={(e) => setEsDeptId(e.target.value)} required>
                <option value="">请选择部门…</option>
                {depts.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name}
                  </option>
                ))}
              </select>
            </Field>
          ) : null}
          <Field label="说明">
            <input className="oa-input" value={esDesc} onChange={(e) => setEsDesc(e.target.value)} />
          </Field>
          {isBoss ? (
            <div className="space-y-2">
              <label className="flex items-center gap-2 text-[12.5px] cursor-pointer" style={{ color: 'var(--oa-danger)' }}>
                <input
                  type="checkbox"
                  checked={esSensitive}
                  onChange={(e) => setEsSensitive(e.target.checked)}
                />
                <span>敏感空间（双授权保护：升为敏感时将自动撤销存量非老板/部门/全公司授权）</span>
              </label>
            </div>
          ) : null}
          <div className="flex justify-end gap-2 pt-1">
            <Button variant="glass" onClick={() => setEditSpaceTarget(null)} disabled={esBusy}>
              取消
            </Button>
            <Button variant="primary" type="submit" disabled={esBusy || !esName.trim()}>
              {esBusy ? '保存中…' : '保存空间配置'}
            </Button>
          </div>
        </form>
      </Modal>

      {/* 扫描并批量登记挂载卷 Modal */}
      <Modal
        open={batchMountOpen}
        onClose={() => setBatchMountOpen(false)}
        title="扫描并批量登记 NAS 挂载卷"
        subtitle="自动扫描服务端 NAS_ALLOWED_ROOTS 白名单根目录及其一级子目录共享点。"
        wide
      >
        <form onSubmit={(e) => void handleSubmitBatchMounts(e)} className="space-y-3.5">
          {/* 统一默认配置 */}
          <div
            className="rounded-[12px] p-3 space-y-2.5"
            style={{ background: 'var(--oa-surface-soft)', border: '1px solid var(--oa-hairline)' }}
          >
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <Field label="默认挂载协议">
                <select
                  className="oa-select !h-[34px] !text-[12.5px]"
                  value={bmProtocol}
                  onChange={(e) => setBmProtocol(e.target.value as NasProtocol)}
                >
                  <option value="smb">SMB3 / CIFS</option>
                  <option value="nfs">NFSv4</option>
                  <option value="local">本地目录（local）</option>
                </select>
              </Field>
              <Field label="群晖 / NAS IP（可选）">
                <input
                  className="oa-input oa-mono !h-[34px] !text-[12.5px]"
                  placeholder="192.168.110.49"
                  value={bmNasHost}
                  onChange={(e) => setBmNasHost(e.target.value)}
                />
              </Field>
            </div>
            <label className="flex items-center gap-2 text-[12.5px] font-medium cursor-pointer" style={{ color: 'var(--oa-text)' }}>
              <input
                type="checkbox"
                checked={bmAutoSpace}
                onChange={(e) => setBmAutoSpace(e.target.checked)}
              />
              <span>登记挂载卷后自动同步绑定为同名整卷目录空间</span>
            </label>
          </div>

          {/* 快捷操作与白名单提示 */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <Button variant="tonal" size="sm" onClick={selectAllBatchMountChildren} disabled={bmLoading || bmRows.length === 0}>
                全选可登记子目录
              </Button>
              <Button variant="glass" size="sm" onClick={clearBatchMountSelection} disabled={bmLoading || bmSelectedCount === 0}>
                清空选择
              </Button>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setBmResult(null);
                  void scanMountCandidates();
                }}
                disabled={bmLoading}
              >
                <RefreshCw size={12.5} strokeWidth={1.9} className={bmLoading ? 'animate-spin' : ''} />
                <span>重新扫描</span>
              </Button>
            </div>
            {bmAllowedRoots.length > 0 ? (
              <span className="text-[11px] oa-mono truncate max-w-full" style={{ color: 'var(--oa-text-3)' }} title={bmAllowedRoots.join(', ')}>
                扫描根：{bmAllowedRoots.join(', ')}
              </span>
            ) : null}
          </div>

          {bmError ? <ErrorBanner message={bmError} onRetry={() => void scanMountCandidates()} /> : null}

          {/* 批量执行结果摘要 */}
          {bmResult ? (
            <div
              className="rounded-[12px] p-3 space-y-2 text-[12px]"
              style={{
                background:
                  bmResult.failed.length === 0 && bmResult.created.every((c) => !c.spaceError)
                    ? 'var(--oa-ok-soft, rgba(16,185,129,0.1))'
                    : 'var(--oa-warn-soft, rgba(245,158,11,0.12))',
                border: '1px solid var(--oa-hairline)',
              }}
            >
              <div className="font-semibold" style={{ color: 'var(--oa-text)' }}>
                登记结果：成功 {bmResult.created.length} 个挂载卷
                {bmResult.created.some((c) => !!c.space || !!c.spaceError)
                  ? `（同步绑定空间 ${bmResult.created.filter((c) => !!c.space).length} 个）`
                  : ''}
                {bmResult.failed.length > 0 ? `，失败 ${bmResult.failed.length} 个` : ''}
              </div>
              {bmResult.created.some((c) => !!c.spaceError) ? (
                <div className="space-y-1" style={{ color: 'var(--oa-warn)' }}>
                  {bmResult.created
                    .filter((c) => !!c.spaceError)
                    .map((c) => (
                      <div key={c.mount.id}>
                        挂载卷「{c.mount.name}」已登记，但自动绑定空间失败：{c.spaceError}
                      </div>
                    ))}
                </div>
              ) : null}
              {bmResult.failed.length > 0 ? (
                <div className="space-y-1" style={{ color: 'var(--oa-danger)' }}>
                  {bmResult.failed.map((f, idx) => (
                    <div key={`${f.rootPath}-${idx}`}>
                      失败：{f.name}（<code className="oa-mono">{f.rootPath}</code>）— {f.error}
                    </div>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}

          {/* 候选目录列表 */}
          {bmLoading ? (
            <div className="py-8 flex items-center justify-center gap-2 text-[12.5px]" style={{ color: 'var(--oa-text-3)' }}>
              <Loader2 size={15} className="animate-spin" />
              <span>正在扫描 NAS_ALLOWED_ROOTS 下可用共享目录…</span>
            </div>
          ) : bmRows.length === 0 ? (
            <div
              className="rounded-[12px] py-6 px-4 text-center text-[12.5px]"
              style={{ background: 'var(--oa-surface-soft)', color: 'var(--oa-text-3)' }}
            >
              未发现可扫描的白名单目录，请确认宿主机已挂载且服务端已配置 <code className="oa-mono">NAS_ALLOWED_ROOTS</code>。
            </div>
          ) : (
            <div className="max-h-[340px] overflow-y-auto space-y-2 pr-0.5">
              {bmRows.map((row) => {
                const c = row.candidate;
                const selectable = !c.alreadyMounted && !c.conflictReason;
                const hasCap = c.totalBytes !== null && c.totalBytes > 0;
                const slugNorm = row.slug.trim().toLowerCase();
                const slugInvalid = row.selected && bmAutoSpace && !SLUG_RE.test(slugNorm);
                const slugDup =
                  row.selected &&
                  bmAutoSpace &&
                  slugNorm.length > 0 &&
                  (existingSlugSet.has(slugNorm) || (bmSlugCounts.get(slugNorm) ?? 0) > 1);
                const likelySensitive = isLikelySensitiveName(c.suggestedName);

                return (
                  <div
                    key={c.rootPath}
                    className={`oa-list-row !p-2.5 space-y-2 ${row.selected ? 'selected' : ''}`}
                    style={!selectable ? { opacity: 0.72 } : undefined}
                  >
                    <div className="flex items-start gap-2.5">
                      <input
                        type="checkbox"
                        className="mt-1 shrink-0"
                        checked={row.selected}
                        disabled={!selectable}
                        onChange={() => toggleBatchMountRow(c.rootPath)}
                        aria-label={`选择 ${c.suggestedName}`}
                      />
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          {row.selected ? (
                            <input
                              className="oa-input !h-[28px] !text-[12.5px] !px-2 font-semibold max-w-[200px]"
                              value={row.mountName}
                              onChange={(e) => updateBatchMountRow(c.rootPath, { mountName: e.target.value })}
                              placeholder="挂载卷名称"
                            />
                          ) : (
                            <span className="text-[13px] font-semibold" style={{ color: 'var(--oa-text)' }}>
                              {c.suggestedName}
                            </span>
                          )}
                          <Chip tone={c.isRootItself ? 'brand' : 'neutral'}>
                            {c.isRootItself ? '白名单根目录' : '子目录共享点'}
                          </Chip>
                          {c.hasSentinel ? <Chip tone="ok">已有哨兵</Chip> : null}
                          {c.alreadyMounted ? (
                            <Chip tone="neutral">
                              已登记{c.existingMountName ? `：${c.existingMountName}` : ''}
                            </Chip>
                          ) : null}
                          {c.conflictReason ? <Chip tone="danger">{c.conflictReason}</Chip> : null}
                          {isBoss && selectable && likelySensitive ? (
                            <Chip tone="warn">疑似敏感</Chip>
                          ) : null}
                        </div>
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px]" style={{ color: 'var(--oa-text-3)' }}>
                          <span className="oa-mono truncate max-w-full" title={c.rootPath}>
                            {c.rootPath}
                          </span>
                          {hasCap ? (
                            <span className="tabular-nums shrink-0">
                              {formatBytes(c.totalBytes)} · 剩余 {formatBytes(c.freeBytes)}
                            </span>
                          ) : null}
                        </div>
                      </div>
                    </div>

                    {/* 行内自动绑定整卷空间配置条 */}
                    {row.selected && bmAutoSpace ? (
                      <div
                        className="pl-6 pt-2 space-y-2"
                        style={{ borderTop: '1px dashed var(--oa-hairline)' }}
                      >
                        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                          <div className="space-y-0.5">
                            <span className="text-[11px] font-medium" style={{ color: 'var(--oa-text-3)' }}>
                              空间 slug
                            </span>
                            <input
                              className="oa-input oa-mono !h-[30px] !text-[12px] !px-2"
                              value={row.slug}
                              onChange={(e) => updateBatchMountRow(c.rootPath, { slug: e.target.value })}
                              placeholder="如：design"
                            />
                            {slugInvalid ? (
                              <div className="text-[10.5px]" style={{ color: 'var(--oa-danger)' }}>
                                仅限小写字母/数字/-/_
                              </div>
                            ) : slugDup ? (
                              <div className="text-[10.5px]" style={{ color: 'var(--oa-danger)' }}>
                                slug 已存在或重复
                              </div>
                            ) : null}
                          </div>
                          <div className="space-y-0.5">
                            <span className="text-[11px] font-medium" style={{ color: 'var(--oa-text-3)' }}>
                              空间类型
                            </span>
                            <select
                              className="oa-select !h-[30px] !text-[12px] !px-2"
                              value={row.spaceType}
                              onChange={(e) => {
                                const nextType = e.target.value as NasSpaceType;
                                updateBatchMountRow(c.rootPath, {
                                  spaceType: nextType,
                                  departmentId:
                                    nextType === 'department' && !row.departmentId
                                      ? matchDepartmentId(row.mountName || c.suggestedName, depts)
                                      : row.departmentId,
                                });
                              }}
                            >
                              <option value="department">部门空间</option>
                              <option value="shared">跨部门专项</option>
                              <option value="company">全公司共享</option>
                            </select>
                          </div>
                          <div className="space-y-0.5">
                            <span className="text-[11px] font-medium" style={{ color: 'var(--oa-text-3)' }}>
                              默认权限
                            </span>
                            <select
                              className="oa-select !h-[30px] !text-[12px] !px-2"
                              value={row.defaultAccess}
                              onChange={(e) =>
                                updateBatchMountRow(c.rootPath, {
                                  defaultAccess: e.target.value as NasAccessLevel,
                                })
                              }
                            >
                              <option value="rw">读写（rw）</option>
                              <option value="ro">只读（ro）</option>
                            </select>
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-3">
                          {row.spaceType === 'department' ? (
                            <div className="flex items-center gap-1.5 flex-1 min-w-[180px]">
                              <span className="text-[11px] shrink-0" style={{ color: 'var(--oa-text-3)' }}>
                                归属部门
                              </span>
                              <select
                                className="oa-select !h-[28px] !text-[12px] !px-2 flex-1"
                                value={row.departmentId}
                                onChange={(e) => updateBatchMountRow(c.rootPath, { departmentId: e.target.value })}
                              >
                                <option value="">请选择部门…</option>
                                {depts
                                  .filter((d) => d.status === 'active')
                                  .map((d) => (
                                    <option key={d.id} value={d.id}>
                                      {d.name}
                                    </option>
                                  ))}
                              </select>
                            </div>
                          ) : null}
                          {isBoss ? (
                            <label
                              className="inline-flex items-center gap-1.5 text-[11.5px] cursor-pointer shrink-0"
                              style={{ color: row.isSensitive || likelySensitive ? 'var(--oa-danger)' : 'var(--oa-text-2)' }}
                            >
                              <input
                                type="checkbox"
                                checked={row.isSensitive}
                                onChange={(e) => updateBatchMountRow(c.rootPath, { isSensitive: e.target.checked })}
                              />
                              <span>敏感{likelySensitive ? '（建议勾选）' : ''}</span>
                            </label>
                          ) : null}
                        </div>
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}

          <div className="flex items-center justify-between gap-2 pt-2" style={{ borderTop: '1px solid var(--oa-hairline)' }}>
            <span className="text-[11.5px]" style={{ color: 'var(--oa-text-3)' }}>
              提示：白名单根与其子目录自动互斥防呆；单次最多登记 {MAX_BATCH_NAS_ITEMS} 个。
            </span>
            <div className="flex items-center gap-2 shrink-0">
              <Button variant="glass" onClick={() => setBatchMountOpen(false)} disabled={bmBusy}>
                {bmResult ? '完成关闭' : '取消'}
              </Button>
              <Button variant="primary" type="submit" disabled={bmBusy || bmLoading || bmSelectedCount === 0}>
                {bmBusy ? '登记中…' : `批量登记已选（${bmSelectedCount} 个）`}
              </Button>
            </div>
          </div>
        </form>
      </Modal>

      {/* 批量导入目录空间 Modal */}
      <Modal
        open={batchSpaceOpen}
        onClose={() => setBatchSpaceOpen(false)}
        title="批量导入 NAS 目录空间"
        subtitle="浏览在线挂载卷文件夹，一键勾选多个未绑定目录批量创建为目录空间。"
        wide
      >
        <form onSubmit={(e) => void handleSubmitBatchSpaces(e)} className="space-y-3.5">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 items-end">
            <Field label="选择在线挂载卷">
              <select
                className="oa-select !h-[34px] !text-[12.5px]"
                value={bsMountId}
                onChange={(e) => {
                  const nextId = Number(e.target.value);
                  setBsMountId(nextId);
                  setBsResult(null);
                  void loadBatchSpaceDirs(nextId, '');
                }}
              >
                <option value={0}>请选择挂载卷…</option>
                {mounts.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}（{m.online ? '在线' : '离线'}）
                  </option>
                ))}
              </select>
            </Field>
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                variant="tonal"
                size="sm"
                onClick={selectAllUnboundSpaces}
                disabled={bsLoading || bsRows.length === 0 || !!bsWholeMountSpace}
              >
                全选未绑定
              </Button>
              <Button variant="glass" size="sm" onClick={clearBatchSpaceSelection} disabled={bsLoading || bsSelectedCount === 0}>
                清空
              </Button>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setBsResult(null);
                  if (bsMountId) void loadBatchSpaceDirs(bsMountId, bsPath);
                }}
                disabled={bsLoading || !bsMountId}
              >
                <RefreshCw size={12.5} strokeWidth={1.9} className={bsLoading ? 'animate-spin' : ''} />
              </Button>
            </div>
          </div>

          {/* 路径面包屑与返回上级 */}
          <div
            className="rounded-[10px] px-2.5 py-1.5 flex items-center gap-2 text-[12px]"
            style={{ background: 'var(--oa-surface-soft)', border: '1px solid var(--oa-hairline)' }}
          >
            {bsPath ? (
              <button
                type="button"
                className="oa-icon-btn !w-6 !h-6 shrink-0"
                title="返回上级目录"
                onClick={() => {
                  const idx = bsPath.lastIndexOf('/');
                  void loadBatchSpaceDirs(bsMountId, idx >= 0 ? bsPath.slice(0, idx) : '');
                }}
              >
                <ArrowUp size={13} strokeWidth={1.9} />
              </button>
            ) : null}
            <span className="oa-mono truncate" style={{ color: 'var(--oa-text-2)' }}>
              当前路径：/{bsPath}
            </span>
          </div>

          {bsWholeMountSpace ? (
            <div
              className="rounded-[12px] p-3 text-[12px] flex items-start gap-2"
              style={{ background: 'var(--oa-warn-soft, rgba(245,158,11,0.12))', color: 'var(--oa-warn)', border: '1px solid var(--oa-hairline)' }}
            >
              <ShieldAlert size={15} strokeWidth={1.9} className="shrink-0 mt-0.5" />
              <span>
                该挂载卷已作为整卷绑定为空间「{bsWholeMountSpace.name}」，其子目录不可重复绑定。
              </span>
            </div>
          ) : null}

          {bsError ? <ErrorBanner message={bsError} onRetry={() => void loadBatchSpaceDirs(bsMountId, bsPath)} /> : null}

          {/* 批量绑定结果摘要 */}
          {bsResult ? (
            <div
              className="rounded-[12px] p-3 space-y-1.5 text-[12px]"
              style={{
                background:
                  bsResult.failed.length === 0
                    ? 'var(--oa-ok-soft, rgba(16,185,129,0.1))'
                    : 'var(--oa-warn-soft, rgba(245,158,11,0.12))',
                border: '1px solid var(--oa-hairline)',
              }}
            >
              <div className="font-semibold" style={{ color: 'var(--oa-text)' }}>
                绑定结果：成功 {bsResult.created.length} 个空间
                {bsResult.failed.length > 0 ? `，失败 ${bsResult.failed.length} 个` : ''}
              </div>
              {bsResult.failed.length > 0 ? (
                <div className="space-y-1" style={{ color: 'var(--oa-danger)' }}>
                  {bsResult.failed.map((f, idx) => (
                    <div key={`${f.relativePath}-${idx}`}>
                      失败：{f.name}（<code className="oa-mono">/{f.relativePath}</code>）— {f.error}
                    </div>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}

          {/* 文件夹列表 */}
          {!bsMountId ? (
            <div className="py-6 text-center text-[12.5px]" style={{ color: 'var(--oa-text-3)' }}>
              请先选择一个在线挂载卷。
            </div>
          ) : bsLoading ? (
            <div className="py-8 flex items-center justify-center gap-2 text-[12.5px]" style={{ color: 'var(--oa-text-3)' }}>
              <Loader2 size={15} className="animate-spin" />
              <span>读取目录中…</span>
            </div>
          ) : bsRows.length === 0 ? (
            <div className="py-6 text-center text-[12.5px]" style={{ color: 'var(--oa-text-3)' }}>
              当前目录下暂无子文件夹
            </div>
          ) : (
            <div className="max-h-[340px] overflow-y-auto space-y-2 pr-0.5">
              {bsRows.map((row) => {
                const isBound = row.boundSpaceId !== null || !!row.boundSpaceName;
                const slugNorm = row.slug.trim().toLowerCase();
                const slugInvalid = row.selected && !isBound && !SLUG_RE.test(slugNorm);
                const slugDup =
                  row.selected &&
                  !isBound &&
                  slugNorm.length > 0 &&
                  (existingSlugSet.has(slugNorm) || (bsSlugCounts.get(slugNorm) ?? 0) > 1);
                const likelySensitive = isLikelySensitiveName(row.name);

                return (
                  <div
                    key={row.relativePath}
                    className={`oa-list-row !p-2.5 space-y-2 ${row.selected && !isBound ? 'selected' : ''}`}
                    style={isBound ? { opacity: 0.72 } : undefined}
                  >
                    <div className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        className="shrink-0"
                        checked={row.selected && !isBound && !bsWholeMountSpace}
                        disabled={isBound || !!bsWholeMountSpace}
                        onChange={() => updateBatchSpaceRow(row.relativePath, { selected: !row.selected })}
                        aria-label={`选择目录 ${row.name}`}
                      />
                      <button
                        type="button"
                        className={`flex items-center gap-2 min-w-0 flex-1 border-none bg-transparent p-0 text-left ${isBound ? 'cursor-default' : 'cursor-pointer'}`}
                        disabled={isBound}
                        onClick={() => void loadBatchSpaceDirs(bsMountId, row.relativePath)}
                        title={isBound ? '已绑定目录不可再下钻' : '点击进入子目录'}
                      >
                        <Folder size={14.5} strokeWidth={1.8} style={{ color: 'var(--oa-brand)' }} className="shrink-0" />
                        <span className="text-[13px] font-semibold truncate" style={{ color: 'var(--oa-text)' }}>
                          {row.name}
                        </span>
                        {isBound ? (
                          <Chip tone="warn">已绑：{row.boundSpaceName || '已绑定'}</Chip>
                        ) : null}
                        {isBoss && !isBound && likelySensitive ? (
                          <Chip tone="warn">疑似敏感</Chip>
                        ) : null}
                      </button>
                      <button
                        type="button"
                        className={`text-[11px] shrink-0 border-none bg-transparent px-1.5 py-0.5 rounded ${isBound ? 'cursor-not-allowed opacity-40' : 'cursor-pointer'}`}
                        style={{ color: 'var(--oa-text-3)' }}
                        disabled={isBound}
                        onClick={() => void loadBatchSpaceDirs(bsMountId, row.relativePath)}
                      >
                        进入 ›
                      </button>
                    </div>

                    {row.selected && !isBound && !bsWholeMountSpace ? (
                      <div
                        className="pl-6 pt-2 space-y-2"
                        style={{ borderTop: '1px dashed var(--oa-hairline)' }}
                      >
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                          <div className="space-y-0.5">
                            <span className="text-[11px] font-medium" style={{ color: 'var(--oa-text-3)' }}>
                              显示名称
                            </span>
                            <input
                              className="oa-input !h-[30px] !text-[12px] !px-2"
                              value={row.displayName}
                              onChange={(e) => updateBatchSpaceRow(row.relativePath, { displayName: e.target.value })}
                            />
                          </div>
                          <div className="space-y-0.5">
                            <span className="text-[11px] font-medium" style={{ color: 'var(--oa-text-3)' }}>
                              空间标识（slug）
                            </span>
                            <input
                              className="oa-input oa-mono !h-[30px] !text-[12px] !px-2"
                              value={row.slug}
                              onChange={(e) => updateBatchSpaceRow(row.relativePath, { slug: e.target.value })}
                            />
                            {slugInvalid ? (
                              <div className="text-[10.5px]" style={{ color: 'var(--oa-danger)' }}>
                                仅限小写字母/数字/-/_
                              </div>
                            ) : slugDup ? (
                              <div className="text-[10.5px]" style={{ color: 'var(--oa-danger)' }}>
                                slug 已存在或重复
                              </div>
                            ) : null}
                          </div>
                        </div>

                        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 items-end">
                          <div className="space-y-0.5">
                            <span className="text-[11px] font-medium" style={{ color: 'var(--oa-text-3)' }}>
                              空间类型
                            </span>
                            <select
                              className="oa-select !h-[28px] !text-[12px] !px-2"
                              value={row.spaceType}
                              onChange={(e) => {
                                const nextType = e.target.value as NasSpaceType;
                                updateBatchSpaceRow(row.relativePath, {
                                  spaceType: nextType,
                                  departmentId:
                                    nextType === 'department' && !row.departmentId
                                      ? matchDepartmentId(row.displayName || row.name, depts)
                                      : row.departmentId,
                                });
                              }}
                            >
                              <option value="department">部门空间</option>
                              <option value="shared">跨部门专项</option>
                              <option value="company">全公司共享</option>
                            </select>
                          </div>
                          <div className="space-y-0.5">
                            <span className="text-[11px] font-medium" style={{ color: 'var(--oa-text-3)' }}>
                              默认权限
                            </span>
                            <select
                              className="oa-select !h-[28px] !text-[12px] !px-2"
                              value={row.defaultAccess}
                              onChange={(e) =>
                                updateBatchSpaceRow(row.relativePath, {
                                  defaultAccess: e.target.value as NasAccessLevel,
                                })
                              }
                            >
                              <option value="rw">读写（rw）</option>
                              <option value="ro">只读（ro）</option>
                            </select>
                          </div>
                          {row.spaceType === 'department' ? (
                            <div className="space-y-0.5">
                              <span className="text-[11px] font-medium" style={{ color: 'var(--oa-text-3)' }}>
                                归属部门
                              </span>
                              <select
                                className="oa-select !h-[28px] !text-[12px] !px-2"
                                value={row.departmentId}
                                onChange={(e) =>
                                  updateBatchSpaceRow(row.relativePath, { departmentId: e.target.value })
                                }
                              >
                                <option value="">请选择部门…</option>
                                {depts
                                  .filter((d) => d.status === 'active')
                                  .map((d) => (
                                    <option key={d.id} value={d.id}>
                                      {d.name}
                                    </option>
                                  ))}
                              </select>
                            </div>
                          ) : (
                            <div />
                          )}
                        </div>

                        {isBoss ? (
                          <label
                            className="inline-flex items-center gap-1.5 text-[11.5px] cursor-pointer"
                            style={{ color: row.isSensitive || likelySensitive ? 'var(--oa-danger)' : 'var(--oa-text-2)' }}
                          >
                            <input
                              type="checkbox"
                              checked={row.isSensitive}
                              onChange={(e) =>
                                updateBatchSpaceRow(row.relativePath, { isSensitive: e.target.checked })
                              }
                            />
                            <span>敏感空间（双授权保护）{likelySensitive ? '（建议勾选）' : ''}</span>
                          </label>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}

          <div className="flex items-center justify-between gap-2 pt-2" style={{ borderTop: '1px solid var(--oa-hairline)' }}>
            <span className="text-[11.5px]" style={{ color: 'var(--oa-text-3)' }}>
              提示：点击文件夹名可进入子目录；单次最多绑定 {MAX_BATCH_NAS_ITEMS} 个。
            </span>
            <div className="flex items-center gap-2 shrink-0">
              <Button variant="glass" onClick={() => setBatchSpaceOpen(false)} disabled={bsBusy}>
                {bsResult ? '完成关闭' : '取消'}
              </Button>
              <Button variant="primary" type="submit" disabled={bsBusy || bsLoading || bsSelectedCount === 0}>
                {bsBusy ? '绑定中…' : `批量绑定已选（${bsSelectedCount} 个）`}
              </Button>
            </div>
          </div>
        </form>
      </Modal>
    </div>
  );
}
