/**
 * NAS 文件权限网关核心服务（NasService · Plan v2）：
 * - 强制 NAS_ALLOWED_ROOTS 白名单（Fail-Closed 默认关闭）与双向敏感路径排斥（P0-5 / P1-1）；
 * - 同一挂载卷严禁 nas_spaces 父子目录重叠，彻底杜绝通过父空间击穿敏感/部门空间（P0-1）；
 * - 数据面全异步 fs.promises（含 statfs 容量检测），绝不因群晖 DS1019+ 唤醒阻塞事件循环（P1-5）；
 * - 哨兵文件检测防 SMB/NFS 脱挂退化写入宿主机系统盘，过滤群晖 Btrfs/macOS/Win 元数据目录（P1-5）；
 * - 同目录独占临时文件原子上传防 EXDEV 与 TOCTOU，在线预览仅内联白名单光栅图防同源 SVG/HTML XSS（P0-6）；
 * - 四维权限引擎严格对齐 PolicyEngine B2/B3/B4/G9 铁律（sysadmin 分权、兼岗严格求交、敏感双授权、分支停用双阻断）。
 */
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Readable } from 'node:stream';
import type { DB } from '../db.js';
import type { Clock } from '../clock.js';
import type { Config } from '../config.js';
import type {
  NasAccessDenyDto,
  NasAccessGrantDto,
  NasAccessLevel,
  NasBatchMountItemInput,
  NasBatchMountsResponseDto,
  NasBatchSpaceItemInput,
  NasBatchSpacesResponseDto,
  NasDenySubjectType,
  NasDirListingDto,
  NasDiscoverCandidateDto,
  NasDiscoverMountsResponseDto,
  NasDocxPreviewDto,
  NasEffectivePermissionDto,
  NasFileEntryDto,
  NasGrantSubjectType,
  NasMountBrowseDto,
  NasMountDto,
  NasPreviewKind,
  NasProtocol,
  NasSpaceDto,
  NasSpaceType,
  NasStatusDto,
  NasTextPreviewDto,
  NasUploadChunkResponseDto,
  NasUploadCompleteResponseDto,
  NasUploadInitResponseDto,
  NasXlsxPreviewDto,
} from '../../shared/nas.js';
import { parseDocxPreview, parseXlsxPreview } from './office-preview.js';
import { userRowToActor, type Actor, type AuditContext, type McpActor, type UserRow } from './context.js';
import type { Notifier } from './notifier.js';
import type { AuditService } from './audit.js';
import type { PolicyEngine } from './policy.js';
import { HubError, conflict, forbidden, invalid, notFound, payloadTooLarge, unauthorized } from './errors.js';

export interface NasMountRow {
  id: number;
  name: string;
  root_path: string;
  protocol: NasProtocol;
  nas_host: string;
  share_name: string;
  sentinel_id: string | null;
  status: 'active' | 'disabled';
  version: number;
  created_by_user_id: number;
  created_at: number;
  updated_at: number;
}

export interface NasSpaceRow {
  id: number;
  mount_id: number;
  slug: string;
  name: string;
  relative_path: string;
  space_type: NasSpaceType;
  department_id: number | null;
  default_access: NasAccessLevel;
  is_sensitive: number;
  auto_approve_ro_by_brain: number;
  description: string;
  status: 'active' | 'archived';
  version: number;
  created_by_user_id: number;
  created_at: number;
  updated_at: number;
}

interface NasGrantRow {
  id: number;
  space_id: number;
  subject_type: NasGrantSubjectType;
  subject_id: number;
  access_level: NasAccessLevel;
  expires_at: number | null;
  reason: string;
  created_by_user_id: number | null;
  created_at: number;
  revoked_at: number | null;
  creator_role?: string | null;
}

interface NasDenyRow {
  id: number;
  space_id: number;
  subject_type: NasDenySubjectType;
  subject_id: number;
  reason: string;
  created_by_user_id: number | null;
  created_at: number;
  lifted_at: number | null;
}

export interface NasAccessDecision {
  allowed: boolean;
  level: NasAccessLevel | null;
  expiresAt: number | null;
  source: string;
  reason?: string;
}

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,48}$/;
const SENTINEL_FILENAME = '.bipolar-nas-mount.json';
const UPLOAD_TMP_PREFIX = '.oa-upload-';
const UPLOAD_ID_RE = /^[a-f0-9]{32}$/;
const DEFAULT_CHUNK_BYTES = 32 * 1024 * 1024;
const MIN_CHUNK_BYTES = 64 * 1024;
const MAX_CHUNK_BYTES = 64 * 1024 * 1024;
const UPLOAD_SESSION_TTL_MS = 12 * 3600 * 1000;
const MAX_UPLOAD_SESSIONS_PER_USER = 16;
const MAX_UPLOAD_SESSIONS_GLOBAL = 128;
const MAX_BATCH_NAS_ITEMS = 50;
const MAX_DISCOVER_CHILDREN_PER_ROOT = 100;
const WIN_RESERVED_RE = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\..*)?$/i;
const NAS_NOT_FOUND_ADVICE = '用 nas_list_spaces 确认你有权限访问的 NAS 空间与路径后再调用。';

interface ChunkedUploadSession {
  uploadId: string;
  userId: number;
  spaceId: number;
  relTarget: string;
  absPath: string;
  parentReal: string;
  tmpPath: string;
  totalSize: number;
  chunkSize: number;
  uploadedBytes: number;
  lastModified: number | null;
  busy: boolean;
  aborted: boolean;
  activeStream: Readable | null;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
}

function nasNotFound(message: string): HubError {
  return notFound(message, NAS_NOT_FOUND_ADVICE);
}

const IGNORED_EXACT = new Set([
  '@eadir',
  '#recycle',
  '#snapshot',
  '@tmp',
  '@synoresource',
  '@synoeastream',
  '.synologyworkingdirectory',
  '.ds_store',
  'thumbs.db',
  'desktop.ini',
  SENTINEL_FILENAME,
]);

const RASTER_IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
};

const VIDEO_MIME: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.ogv': 'video/ogg',
};

const AUDIO_MIME: Record<string, string> = {
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
};

const TEXT_EXTENSIONS = new Set([
  '.txt',
  '.md',
  '.markdown',
  '.json',
  '.jsonl',
  '.yaml',
  '.yml',
  '.toml',
  '.ini',
  '.csv',
  '.tsv',
  '.xml',
  '.svg',
  '.html',
  '.htm',
  '.css',
  '.scss',
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.tsx',
  '.jsx',
  '.py',
  '.java',
  '.go',
  '.rs',
  '.sh',
  '.sql',
  '.log',
  '.conf',
  '.env.example',
]);

const BINARY_EXTENSIONS = new Set([
  '.psd',
  '.ai',
  '.eps',
  '.pdf',
  '.doc',
  '.docx',
  '.xls',
  '.xlsx',
  '.ppt',
  '.pptx',
  '.zip',
  '.rar',
  '.7z',
  '.tar',
  '.gz',
  '.dmg',
  '.exe',
  '.mp4',
  '.m4v',
  '.mov',
  '.avi',
  '.mkv',
  '.webm',
  '.ogv',
  '.mp3',
  '.wav',
  '.m4a',
  '.ogg',
  '.aac',
  '.flac',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.avif',
  '.heic',
  '.tif',
  '.tiff',
  '.bmp',
  '.ico',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.sqlite',
  '.db',
]);

function isIgnoredEntryName(name: string): boolean {
  const lower = name.toLowerCase();
  if (IGNORED_EXACT.has(lower)) return true;
  if (lower.startsWith('._') || lower.startsWith(UPLOAD_TMP_PREFIX)) return true;
  return false;
}

function validateSegment(seg: string): void {
  if (!seg || seg === '.' || seg === '..') {
    throw invalid('路径片段不合法（禁止空段、. 或 ..）。');
  }
  if (seg.length > 200) {
    throw invalid('单个文件或目录名称不能超过 200 字符。');
  }
  if (/[\x00-\x1f<>:"/\\|?*]/.test(seg)) {
    throw invalid(`名称「${seg}」包含跨平台非法字符（禁止控制字符及 <>:"/\\|?*）。`);
  }
  if (/[ .]$/.test(seg)) {
    throw invalid(`名称「${seg}」不能以空格或句点结尾。`);
  }
  if (WIN_RESERVED_RE.test(seg)) {
    throw invalid(`名称「${seg}」为 Windows 系统保留设备名，禁止使用。`);
  }
  if (isIgnoredEntryName(seg)) {
    throw invalid(`禁止访问或创建系统元数据目录/临时文件「${seg}」。`);
  }
}

/** 规范化相对路径（NFC 归一化，严禁前导斜杠、反斜杠、..、非法字符与群晖元数据目录） */
export function normalizeNasRelativePath(raw: string | undefined | null, opts?: { allowEmpty?: boolean }): string {
  const s = String(raw ?? '').normalize('NFC').trim();
  if (!s) {
    if (opts?.allowEmpty) return '';
    throw invalid('文件路径不能为空。');
  }
  if (s.includes('\0') || s.includes('\\') || s.startsWith('/')) {
    throw invalid('路径必须为不带前导斜杠的相对路径，且禁止包含反斜杠或空字节。');
  }
  const clean = s.replace(/\/+$/, '');
  if (!clean) {
    if (opts?.allowEmpty) return '';
    throw invalid('文件路径不能为空。');
  }
  const parts = clean.split('/');
  for (const part of parts) {
    validateSegment(part);
  }
  return parts.join('/');
}

function normPathKey(p: string): string {
  return p.normalize('NFC').toLowerCase();
}

function pathOverlapsBidirectional(a: string, b: string): boolean {
  const na = normPathKey(path.resolve(a));
  const nb = normPathKey(path.resolve(b));
  if (na === nb) return true;
  const aSep = na.endsWith(path.sep) ? na : na + path.sep;
  const bSep = nb.endsWith(path.sep) ? nb : nb + path.sep;
  return na.startsWith(bSep) || nb.startsWith(aSep);
}

function isWithinOrEqual(child: string, parent: string): boolean {
  const nc = normPathKey(path.resolve(child));
  const np = normPathKey(path.resolve(parent));
  if (nc === np) return true;
  const pSep = np.endsWith(path.sep) ? np : np + path.sep;
  return nc.startsWith(pSep);
}

function intersectExpiresAt(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.min(a, b);
}

function maxAccessLevel(a: NasAccessLevel | null, b: NasAccessLevel | null): NasAccessLevel | null {
  if (a === 'rw' || b === 'rw') return 'rw';
  if (a === 'ro' || b === 'ro') return 'ro';
  return null;
}

function intersectAccessLevel(a: NasAccessLevel | null, b: NasAccessLevel | null): NasAccessLevel | null {
  if (!a || !b) return null;
  if (a === 'rw' && b === 'rw') return 'rw';
  return 'ro';
}

function classifyPreviewKind(filename: string): NasPreviewKind {
  const ext = path.extname(filename).toLowerCase();
  if (ext in RASTER_IMAGE_MIME) return 'image';
  if (ext === '.pdf') return 'pdf';
  if (ext in VIDEO_MIME) return 'video';
  if (ext in AUDIO_MIME) return 'audio';
  if (ext === '.docx') return 'docx';
  if (ext === '.xlsx') return 'xlsx';
  if (TEXT_EXTENSIONS.has(ext) || filename.toLowerCase() === 'readme' || filename.toLowerCase() === 'dockerfile') {
    return 'text';
  }
  return 'none';
}

function bufferLooksBinary(buf: Buffer): boolean {
  const len = Math.min(buf.length, 4096);
  for (let i = 0; i < len; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

/**
 * 解析 POSIX `df -Pk -- <dir>` 标准 1024-byte 块输出（底层走 statvfs f_frsize，
 * 避免 Linux Docker VirtioFS/FUSE/SMB 下 Node fs.statfs 使用 f_bsize 导致容量被放大 16~32 倍）。
 */
export function parseDfPkOutput(stdout: string): { totalBytes: number; freeBytes: number } | null {
  const lines = String(stdout ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 2) return null;
  const dataLine = lines.slice(1).join(' ');
  const m = /^.*?\s+(\d+)\s+(\d+)\s+(\d+)\s+(?:\d+%|-+)\s+\//.exec(dataLine);
  if (!m) return null;
  const totalBytes = Number(m[1]) * 1024;
  const freeBytes = Number(m[3]) * 1024;
  if (
    !Number.isSafeInteger(totalBytes) ||
    totalBytes <= 0 ||
    !Number.isSafeInteger(freeBytes) ||
    freeBytes < 0
  ) {
    return null;
  }
  return { totalBytes, freeBytes };
}

export class NasService {
  /** 活跃的分片断点续传会话（按 uploadId 索引，仅存服务端内存，零 DB Schema 变更） */
  private readonly uploadSessions = new Map<string, ChunkedUploadSession>();
  /** 并发 init 配额预占计数器，防止异步创建 .part 期间绕过单用户/全局会话上限 */
  private readonly pendingInitByUser = new Map<number, number>();
  private pendingInitGlobal = 0;
  /** 磁盘容量短时缓存（成功 10s，全失败 3s，上限 128 条）与同路径并发单飞合并 */
  private readonly capacityCache = new Map<
    string,
    { totalBytes: number | null; freeBytes: number | null; expiresAt: number }
  >();
  private readonly inflightCapacity = new Map<
    string,
    Promise<{ totalBytes: number | null; freeBytes: number | null }>
  >();

  constructor(
    private readonly db: DB,
    private readonly clock: Clock,
    private readonly config: Config,
    private readonly notifier: Notifier,
    private readonly audit: AuditService,
    private readonly policy: PolicyEngine,
    private readonly isGlobalPaused: () => boolean,
  ) {}

  /** P0-5：严格 Fail-Closed，仅当配置了至少一个 NAS_ALLOWED_ROOTS 时才启用网关与 MCP 文件工具 */
  isEnabled(): boolean {
    return this.config.nasAllowedRoots.length > 0;
  }

  getStatus(viewer?: UserRow): NasStatusDto {
    const canSeeRoots = !!viewer && (viewer.role === 'boss' || viewer.role === 'sysadmin');
    return {
      enabled: this.isEnabled(),
      allowedRoots: canSeeRoots ? [...this.config.nasAllowedRoots] : [],
      maxUploadBytes: this.config.nasMaxUploadBytes,
      maxAgentReadBytes: this.config.nasMaxAgentReadBytes,
      maxAgentWriteBytes: this.config.nasMaxAgentWriteBytes,
    };
  }

  getMount(mountId: number): NasMountRow | undefined {
    return this.db.prepare('SELECT * FROM nas_mounts WHERE id = ?').get(mountId) as NasMountRow | undefined;
  }

  getSpace(spaceId: number): NasSpaceRow | undefined {
    return this.db.prepare('SELECT * FROM nas_spaces WHERE id = ?').get(spaceId) as NasSpaceRow | undefined;
  }

  getSpaceBySlug(slug: string): NasSpaceRow | undefined {
    return this.db.prepare('SELECT * FROM nas_spaces WHERE slug = ?').get(slug.trim().toLowerCase()) as
      | NasSpaceRow
      | undefined;
  }

  resolveSpaceByIdOrSlug(idOrSlug: number | string): NasSpaceRow | undefined {
    if (typeof idOrSlug === 'number') return this.getSpace(idOrSlug);
    const trimmed = String(idOrSlug).trim();
    if (/^\d+$/.test(trimmed)) return this.getSpace(Number(trimmed));
    return this.getSpaceBySlug(trimmed);
  }

  /** P1-1：获取所有受保护宿主机敏感路径，禁止挂载点与其存在任何双向父子重叠 */
  private async getProtectedSystemPaths(): Promise<string[]> {
    const raw = [
      this.config.dataDir,
      this.config.downloadsDir,
      process.cwd(),
      '/etc',
      '/private/etc',
      path.join(os.homedir(), '.ssh'),
    ];
    const resolved: string[] = [];
    for (const p of raw) {
      const abs = path.resolve(p);
      resolved.push(abs);
      try {
        const real = await fsp.realpath(abs);
        if (!resolved.includes(real)) resolved.push(real);
      } catch {
        /* 路径不存在时按规范绝对路径排斥即可 */
      }
    }
    return resolved;
  }

  /** P1-1：校验宿主机挂载路径合法性（必须在 NAS_ALLOWED_ROOTS 内，且双向排斥系统/数据/代码目录） */
  private async validateAllowedMountRoot(rootPathInput: string): Promise<string> {
    if (!this.isEnabled()) {
      throw forbidden('尚未配置环境变量 NAS_ALLOWED_ROOTS，NAS 文件权限网关处于关闭状态。');
    }
    const raw = String(rootPathInput ?? '').trim();
    if (!raw || !path.isAbsolute(raw)) {
      throw invalid('挂载路径必须为宿主机绝对路径（例如 /mnt/synology）。');
    }
    let realTarget: string;
    try {
      const st = await fsp.stat(raw);
      if (!st.isDirectory()) throw invalid('挂载路径必须指向已存在的目录。');
      realTarget = await fsp.realpath(raw);
    } catch (e) {
      if (e instanceof HubError) throw e;
      throw invalid('指定的宿主机挂载目录不存在或不可访问（系统不会自动创建挂载根，请先在宿主机挂载 NAS）。');
    }

    // 先对目标本身执行双向父子重叠排斥敏感目录
    const protectedPaths = await this.getProtectedSystemPaths();
    for (const prot of protectedPaths) {
      if (pathOverlapsBidirectional(realTarget, prot)) {
        throw forbidden('挂载路径与系统数据目录、应用代码目录或敏感系统目录存在重叠，已拒绝。');
      }
    }

    // 校验落在至少一个合法（非受保护/非根）白名单根之内
    let matchedAllowed = false;
    for (const allowedRaw of this.config.nasAllowedRoots) {
      try {
        const realAllowed = await fsp.realpath(allowedRaw);
        if (protectedPaths.some((prot) => pathOverlapsBidirectional(realAllowed, prot))) {
          continue;
        }
        if (isWithinOrEqual(realTarget, realAllowed)) {
          matchedAllowed = true;
          break;
        }
      } catch {
        /* 白名单中某个目录当前未挂载则继续检查其余项 */
      }
    }
    if (!matchedAllowed) {
      throw forbidden('挂载路径不在管理员配置的 NAS_ALLOWED_ROOTS 白名单范围内，已拒绝。');
    }
    return realTarget;
  }

  /** P1-5：异步检测挂载卷在线状态、哨兵文件与可用容量（使用 Node 22 原生 fs.promises.statfs） */
  async checkMountHealth(mount: NasMountRow): Promise<{
    online: boolean;
    offlineReason: string | null;
    realRoot: string | null;
    totalBytes: number | null;
    freeBytes: number | null;
  }> {
    if (mount.status !== 'active') {
      return { online: false, offlineReason: '挂载卷已被管理员停用', realRoot: null, totalBytes: null, freeBytes: null };
    }
    let realRoot: string;
    try {
      realRoot = await this.validateAllowedMountRoot(mount.root_path);
    } catch (e) {
      return {
        online: false,
        offlineReason: e instanceof Error ? e.message : '挂载卷离线或不在白名单内',
        realRoot: null,
        totalBytes: null,
        freeBytes: null,
      };
    }

    // SMB/NFS 防脱挂哨兵核验（lstat 禁软链）
    if (mount.sentinel_id) {
      const sentinelPath = path.join(realRoot, SENTINEL_FILENAME);
      try {
        const st = await fsp.lstat(sentinelPath);
        if (st.isSymbolicLink() || !st.isFile()) {
          return {
            online: false,
            offlineReason: '挂载卷哨兵对象非法（禁止符号链接），已阻断读写',
            realRoot: null,
            totalBytes: null,
            freeBytes: null,
          };
        }
        const raw = await fsp.readFile(sentinelPath, 'utf8');
        const parsed = JSON.parse(raw) as { sentinelId?: string };
        if (parsed.sentinelId !== mount.sentinel_id) {
          return {
            online: false,
            offlineReason: '挂载卷哨兵标识不匹配，可能已脱挂，已阻断读写以防误写本地盘',
            realRoot: null,
            totalBytes: null,
            freeBytes: null,
          };
        }
      } catch {
        return {
          online: false,
          offlineReason: '未检测到 NAS 挂载哨兵文件（可能已脱挂），已自动阻断读写',
          realRoot: null,
          totalBytes: null,
          freeBytes: null,
        };
      }
    }

    const { totalBytes, freeBytes } = await this.readDiskCapacityBytes(realRoot);
    return { online: true, offlineReason: null, realRoot, totalBytes, freeBytes };
  }

  /**
   * 异步读取挂载点真实总容量与可用空间：
   * - POSIX 优先调用 `df -Pk -- <realDir>`（走 statvfs f_frsize，兼容 VirtioFS / SMB / NFS）；
   * - Windows 或 df 超时/不可用时平滑回退 `fs.promises.statfs`；
   * - 内置同路径并发单飞合并与 10s/3s 短缓存防高频 fork 与离线阻塞雪崩。
   */
  private async readDiskCapacityBytes(
    realDir: string,
  ): Promise<{ totalBytes: number | null; freeBytes: number | null }> {
    if (!realDir || !path.isAbsolute(realDir)) {
      return { totalBytes: null, freeBytes: null };
    }
    const now = this.clock.now();
    const cached = this.capacityCache.get(realDir);
    if (cached && cached.expiresAt > now) {
      return { totalBytes: cached.totalBytes, freeBytes: cached.freeBytes };
    }
    const existing = this.inflightCapacity.get(realDir);
    if (existing) return existing;

    const task = (async (): Promise<{ totalBytes: number | null; freeBytes: number | null }> => {
      let result: { totalBytes: number | null; freeBytes: number | null } | null = null;
      if (process.platform !== 'win32') {
        result = await new Promise<{ totalBytes: number; freeBytes: number } | null>((resolve) => {
          execFile(
            'df',
            ['-Pk', '--', realDir],
            {
              timeout: 2500,
              killSignal: 'SIGKILL',
              maxBuffer: 64 * 1024,
              env: { ...process.env, LC_ALL: 'C' },
            },
            (err, stdout) => {
              if (err || !stdout) return resolve(null);
              resolve(parseDfPkOutput(String(stdout)));
            },
          );
        });
      }
      if (!result) {
        try {
          const sf = await fsp.statfs(realDir);
          const totalBytes = Number(sf.blocks) * Number(sf.bsize);
          const freeBytes = Number(sf.bavail) * Number(sf.bsize);
          if (Number.isFinite(totalBytes) && totalBytes > 0 && Number.isFinite(freeBytes) && freeBytes >= 0) {
            result = { totalBytes, freeBytes };
          }
        } catch {
          /* 部分虚拟文件系统不支持 statfs 时留空 */
        }
      }
      const finalVal = result ?? { totalBytes: null, freeBytes: null };
      if (this.capacityCache.size >= 128) {
        const oldest = this.capacityCache.keys().next().value;
        if (oldest !== undefined) this.capacityCache.delete(oldest);
      }
      const ttlMs = finalVal.totalBytes !== null ? 10_000 : 3_000;
      this.capacityCache.set(realDir, { ...finalVal, expiresAt: this.clock.now() + ttlMs });
      return finalVal;
    })();

    this.inflightCapacity.set(realDir, task);
    try {
      return await task;
    } finally {
      this.inflightCapacity.delete(realDir);
    }
  }

  /** P0-2：严禁任意两个挂载卷（含已停用）之间存在相等或双向父子目录重叠（大小写不敏感 + NFC） */
  private assertNoMountOverlap(realRoot: string, resolvedExistingRoots?: Map<number, string>): void {
    const existing = this.db.prepare('SELECT id, name, root_path FROM nas_mounts').all() as {
      id: number;
      name: string;
      root_path: string;
    }[];
    for (const m of existing) {
      const candidatePaths = [m.root_path];
      const realOther = resolvedExistingRoots?.get(m.id);
      if (realOther && !candidatePaths.includes(realOther)) candidatePaths.push(realOther);
      if (candidatePaths.some((p) => pathOverlapsBidirectional(realRoot, p))) {
        throw conflict(
          `挂载路径「${realRoot}」与既有挂载卷「${m.name}（${m.root_path}）」存在父子目录重叠，为防绕过空间权限隔离已拒绝登记。`,
        );
      }
    }
  }

  /** P0-1 / P0-2：严禁同一挂载卷下任意两个空间（含已归档空间）存在大小写不敏感的相等或父子目录重叠 */
  private assertNoSpaceOverlap(mountId: number, relativePath: string, excludeSpaceId?: number): void {
    const siblings = this.db
      .prepare('SELECT id, name, relative_path FROM nas_spaces WHERE mount_id = ?')
      .all(mountId) as { id: number; name: string; relative_path: string }[];
    const ka = normPathKey(relativePath);
    for (const s of siblings) {
      if (excludeSpaceId !== undefined && s.id === excludeSpaceId) continue;
      const kb = normPathKey(s.relative_path);
      const overlaps =
        ka === kb ||
        ka === '' ||
        kb === '' ||
        ka.startsWith(`${kb}/`) ||
        kb.startsWith(`${ka}/`);
      if (overlaps) {
        throw conflict(
          `目录「${relativePath || '(整卷)'}」与既有空间「${s.name}（${s.relative_path || '(整卷)'}）」存在父子目录重叠，为防权限穿透请拆分为平级目录。`,
        );
      }
    }
  }

  /** 解析并验证空间根目录真实路径（含在线校验、无软链逃逸） */
  private async resolveActiveSpaceRoot(space: NasSpaceRow): Promise<{ mount: NasMountRow; spaceRootReal: string }> {
    const mount = this.getMount(space.mount_id);
    if (!mount) throw notFound('所属 NAS 挂载卷不存在。');
    const health = await this.checkMountHealth(mount);
    if (!health.online || !health.realRoot) {
      throw forbidden(`NAS 挂载卷「${mount.name}」当前离线：${health.offlineReason ?? '不可用'}`);
    }

    const spaceRoot = space.relative_path ? path.join(health.realRoot, ...space.relative_path.split('/')) : health.realRoot;
    // 逐级检查 mountRoot -> spaceRoot 无软链
    if (space.relative_path) {
      let cursor = health.realRoot;
      for (const seg of space.relative_path.split('/')) {
        cursor = path.join(cursor, seg);
        let st: fs.Stats;
        try {
          st = await fsp.lstat(cursor);
        } catch {
          throw notFound(`NAS 空间目录「${space.relative_path}」在存储卷上不存在，请联系管理员检查。`);
        }
        if (st.isSymbolicLink() || !st.isDirectory()) {
          throw forbidden('NAS 空间目录不可为符号链接或非目录对象。');
        }
      }
    }
    const spaceRootReal = await fsp.realpath(spaceRoot);
    if (!isWithinOrEqual(spaceRootReal, health.realRoot)) {
      throw forbidden('NAS 空间目录越界，已拒绝访问。');
    }
    return { mount, spaceRootReal };
  }

  /** P0-6：纵深校验相对路径真实落在空间目录内，逐级拦截符号链接，并禁止踏入同卷其他注册空间 */
  private async resolveSafePathInSpace(
    space: NasSpaceRow,
    spaceRootReal: string,
    rawRelPath: string | undefined,
    opts: { allowRoot?: boolean; forCreate?: boolean } = {},
  ): Promise<{ relPath: string; absPath: string; parentReal: string }> {
    const relPath = normalizeNasRelativePath(rawRelPath, { allowEmpty: opts.allowRoot });
    if (!relPath) {
      if (!opts.allowRoot) throw invalid('禁止对空间根目录执行此操作。');
      return { relPath: '', absPath: spaceRootReal, parentReal: spaceRootReal };
    }

    // P0-1 / P0-2 纵深防重叠：确认不踏入同卷其他独立注册空间（含已归档空间，不区分大小写）
    const fullFromMountKey = normPathKey(space.relative_path ? `${space.relative_path}/${relPath}` : relPath);
    const others = this.db
      .prepare('SELECT id, relative_path FROM nas_spaces WHERE mount_id = ? AND id != ?')
      .all(space.mount_id, space.id) as { id: number; relative_path: string }[];
    for (const o of others) {
      const otherKey = normPathKey(o.relative_path);
      if (otherKey && (fullFromMountKey === otherKey || fullFromMountKey.startsWith(`${otherKey}/`))) {
        throw forbidden('目标路径位于其他独立受控 NAS 空间内，已拒绝访问。');
      }
    }

    const segments = relPath.split('/');
    let cursor = spaceRootReal;
    let parentReal = spaceRootReal;

    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i];
      const isLast = i === segments.length - 1;
      cursor = path.join(cursor, seg);

      if (isLast && opts.forCreate) {
        parentReal = await fsp.realpath(path.dirname(cursor));
        if (!isWithinOrEqual(parentReal, spaceRootReal)) {
          throw forbidden('目标父目录越界，已拒绝操作。');
        }
        try {
          const st = await fsp.lstat(cursor);
          if (st.isSymbolicLink()) throw forbidden('禁止覆盖或操作符号链接目标。');
        } catch (e: unknown) {
          if (e && typeof e === 'object' && 'code' in e && (e as { code?: string }).code === 'ENOENT') {
            // 新建目标尚不存在，合法
          } else {
            throw e;
          }
        }
        return { relPath, absPath: path.join(parentReal, seg), parentReal };
      }

      let st: fs.Stats;
      try {
        st = await fsp.lstat(cursor);
      } catch (e: unknown) {
        if (e && typeof e === 'object' && 'code' in e && (e as { code?: string }).code === 'ENOENT') {
          throw nasNotFound(`路径不存在：${relPath}`);
        }
        throw e;
      }
      if (st.isSymbolicLink()) {
        throw forbidden('禁止访问符号链接路径。');
      }
      if (!isLast && !st.isDirectory()) {
        throw invalid('路径中间段不是有效目录。');
      }
      if (i === segments.length - 2) {
        parentReal = await fsp.realpath(cursor);
      }
    }

    const realTarget = await fsp.realpath(cursor);
    if (!realTarget.startsWith(spaceRootReal + path.sep)) {
      throw forbidden('目标文件路径超出受控 NAS 空间边界，已拒绝。');
    }
    return { relPath, absPath: realTarget, parentReal };
  }

  // =========================================================================
  // 四维权限判定引擎（P0-2 / P0-3）
  // =========================================================================

  private getActiveSpaceGrants(spaceId: number): NasGrantRow[] {
    const now = this.clock.now();
    return this.db
      .prepare(
        `SELECT g.*, u.role AS creator_role
           FROM nas_access_grants g
           LEFT JOIN users u ON u.id = g.created_by_user_id
          WHERE g.space_id = ?
            AND g.revoked_at IS NULL
            AND (g.expires_at IS NULL OR g.expires_at > ?)`,
      )
      .all(spaceId, now) as NasGrantRow[];
  }

  private hasActiveDeny(spaceId: number, subjectType: NasDenySubjectType, subjectId: number): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 FROM nas_access_denies
          WHERE space_id = ? AND subject_type = ? AND subject_id = ? AND lifted_at IS NULL
          LIMIT 1`,
      )
      .get(spaceId, subjectType, subjectId);
    return !!row;
  }

  /** 判断用户是否有权管理该 NAS 空间（配置元数据、授权/撤权/拒绝；敏感空间严格仅老板） */
  canUserManageSpace(user: UserRow, space: NasSpaceRow): boolean {
    if (user.status !== 'active' || user.must_change_password === 1) return false;
    if (user.role === 'boss') return true;
    if (space.is_sensitive === 1) return false;
    if (user.role === 'sysadmin') return true;
    if (space.space_type === 'department' && space.department_id !== null) {
      return this.policy.listActiveHeadDepartmentIds(user.id).includes(space.department_id);
    }
    return false;
  }

  /** 判断用户是否可见该 NAS 空间的元数据（敏感空间仅老板或持有有效老板显式 user 授权者可见） */
  canUserSeeSpaceMeta(user: UserRow, space: NasSpaceRow): boolean {
    if (user.role === 'boss') return true;
    if (space.is_sensitive === 1) {
      return this.evaluateUserNasAccess(user, space).allowed;
    }
    if (user.role === 'sysadmin') return true;
    if (this.canUserManageSpace(user, space)) return true;
    return this.evaluateUserNasAccess(user, space).allowed;
  }

  /** 人类用户 NAS 空间内容访问权限判定（严格落实 P0-2 / P0-3） */
  evaluateUserNasAccess(user: UserRow, space: NasSpaceRow): NasAccessDecision {
    if (user.status !== 'active') {
      return { allowed: false, level: null, expiresAt: null, source: '', reason: '账号已停用' };
    }
    if (user.must_change_password === 1) {
      return { allowed: false, level: null, expiresAt: null, source: '', reason: '首次登录请先修改密码' };
    }
    if (space.status !== 'active') {
      return { allowed: false, level: null, expiresAt: null, source: '', reason: '该 NAS 空间已归档' };
    }
    const mount = this.getMount(space.mount_id);
    if (!mount || mount.status !== 'active') {
      return { allowed: false, level: null, expiresAt: null, source: '', reason: '所属挂载卷已停用' };
    }

    // P0-2：老板全局读写，永不被 denies 封锁
    if (user.role === 'boss') {
      return { allowed: true, level: 'rw', expiresAt: null, source: '老板全局权限' };
    }

    if (this.hasActiveDeny(space.id, 'user', user.id)) {
      return { allowed: false, level: null, expiresAt: null, source: '', reason: '已被显式拒绝访问此 NAS 空间' };
    }

    const grants = this.getActiveSpaceGrants(space.id);

    // P0-2：sysadmin 内容/管理严格分权，唯一准入方式是老板签发的有效显式 user 授权
    if (user.role === 'sysadmin') {
      const bossGrant = grants.find(
        (g) => g.subject_type === 'user' && g.subject_id === user.id && g.creator_role === 'boss',
      );
      if (bossGrant) {
        return {
          allowed: true,
          level: bossGrant.access_level,
          expiresAt: bossGrant.expires_at,
          source: '老板显式授权（管理员）',
        };
      }
      return {
        allowed: false,
        level: null,
        expiresAt: null,
        source: '',
        reason: '系统管理员读取业务 NAS 文件内容须由老板显式授权',
      };
    }

    // 普通员工访问敏感空间：必须有老板签发的有效 user 授权
    if (space.is_sensitive === 1) {
      const bossGrant = grants.find(
        (g) => g.subject_type === 'user' && g.subject_id === user.id && g.creator_role === 'boss',
      );
      if (bossGrant) {
        return {
          allowed: true,
          level: bossGrant.access_level,
          expiresAt: bossGrant.expires_at,
          source: '敏感空间老板显式授权',
        };
      }
      return { allowed: false, level: null, expiresAt: null, source: '', reason: '敏感 NAS 空间需老板单独授权' };
    }

    // 普通员工访问非敏感空间：合并默认归属 + 显式授权（取最高级别）
    const memberships = this.policy.listActiveMemberships(user.id);
    const activeDeptIds = new Set(memberships.filter((m) => m.department_status === 'active').map((m) => m.department_id));
    const allMemberDeptIds = new Set(memberships.map((m) => m.department_id));

    let bestLevel: NasAccessLevel | null = null;
    let bestExpiresAt: number | null = null;
    const sources: string[] = [];

    const consider = (lvl: NasAccessLevel, exp: number | null, label: string) => {
      if (!bestLevel || (lvl === 'rw' && bestLevel === 'ro')) {
        bestLevel = lvl;
        bestExpiresAt = exp;
      } else if (lvl === bestLevel) {
        // 相同权限等级时取更晚过期（null 表示长期最优先）
        if (bestExpiresAt !== null && (exp === null || exp > bestExpiresAt)) {
          bestExpiresAt = exp;
        }
      }
      sources.push(label);
    };

    if (space.space_type === 'department' && space.department_id !== null) {
      if (activeDeptIds.has(space.department_id)) {
        consider(space.default_access, null, '本部门默认权限');
      } else if (allMemberDeptIds.has(space.department_id)) {
        // B4：部门分支停用后，员工本人仅保留只读查看
        consider('ro', null, '部门已停用（仅只读查看）');
      }
    }

    if (space.space_type === 'company') {
      consider(space.default_access, null, '全公司共享空间');
    }

    for (const g of grants) {
      if (g.subject_type === 'user' && g.subject_id === user.id) {
        consider(g.access_level, g.expires_at, '显式个人授权');
      } else if (g.subject_type === 'department' && activeDeptIds.has(g.subject_id)) {
        consider(g.access_level, g.expires_at, '跨部门组授权');
      } else if (g.subject_type === 'company') {
        consider(g.access_level, g.expires_at, '全公司显式授权');
      }
    }

    if (!bestLevel) {
      return { allowed: false, level: null, expiresAt: null, source: '', reason: '无权访问该 NAS 目录空间' };
    }
    return { allowed: true, level: bestLevel, expiresAt: bestExpiresAt, source: sources.join(' + ') };
  }

  /** Agent 端 NAS 空间访问判定（严格落实 P0-2 / P0-3 / P1-4：兼岗求交、分支双阻断、实时复核令牌、G9 急停） */
  evaluateAgentNasAccess(
    actor: McpActor,
    space: NasSpaceRow,
    opts: { requireWrite?: boolean } = {},
  ): NasAccessDecision {
    if (actor.kind !== 'agent') {
      return { allowed: false, level: null, expiresAt: null, source: '', reason: '旧兼容令牌禁止访问 NAS 权限网关' };
    }
    if (space.status !== 'active') {
      return { allowed: false, level: null, expiresAt: null, source: '', reason: '该 NAS 空间已归档' };
    }
    const mount = this.getMount(space.mount_id);
    if (!mount || mount.status !== 'active') {
      return { allowed: false, level: null, expiresAt: null, source: '', reason: '所属挂载卷已停用' };
    }

    // 实时复核令牌未撤销、Agent 与主人均活跃且已完成首次改密（P0-3）
    const tokenRow = this.db
      .prepare('SELECT id, agent_id, revoked_at FROM machines WHERE id = ?')
      .get(actor.tokenId) as { id: number; agent_id: number | null; revoked_at: number | null } | undefined;
    if (!tokenRow || tokenRow.revoked_at !== null || tokenRow.agent_id !== actor.agentId) {
      return { allowed: false, level: null, expiresAt: null, source: '', reason: 'Agent 接入令牌已被撤销或失效' };
    }
    const agent = this.policy.getAgent(actor.agentId);
    if (!agent || agent.status !== 'active') {
      return { allowed: false, level: null, expiresAt: null, source: '', reason: 'Agent 已停用' };
    }
    const owner = this.policy.getUser(agent.user_id);
    if (!owner || owner.status !== 'active' || owner.must_change_password === 1) {
      return { allowed: false, level: null, expiresAt: null, source: '', reason: '所属员工账号不可用或尚未完成首次改密' };
    }

    // G9 全局暂停联动：禁止任何 Agent 写入 NAS（P1-4）
    if (opts.requireWrite && this.isGlobalPaused()) {
      return { allowed: false, level: null, expiresAt: null, source: '', reason: '系统已触发全局暂停（G9），禁止 AI 写入 NAS 文件' };
    }

    // B4 分支停用双阻断：归属已停用部门的 NAS 空间禁止一切 Agent（含总大脑）写入
    if (opts.requireWrite && space.space_type === 'department' && space.department_id !== null) {
      const spaceDept = this.policy.getDepartment(space.department_id);
      if (spaceDept && spaceDept.status !== 'active') {
        return { allowed: false, level: null, expiresAt: null, source: '', reason: '该目录所属部门分支已停用，禁止任何 Agent 写入' };
      }
    }

    const grants = this.getActiveSpaceGrants(space.id);

    // 1. 总大脑分支（老板名下唯一总大脑）
    if (agent.is_brain === 1) {
      if (owner.role !== 'boss') {
        return { allowed: false, level: null, expiresAt: null, source: '', reason: '总大脑所属账号已不再是老板' };
      }
      if (space.is_sensitive === 1) {
        const brainGrant = grants.find(
          (g) => g.subject_type === 'agent' && g.subject_id === agent.id && g.creator_role === 'boss',
        );
        if (!brainGrant) {
          return { allowed: false, level: null, expiresAt: null, source: '', reason: '敏感 NAS 空间需老板单独授权总大脑' };
        }
        if (opts.requireWrite && brainGrant.access_level !== 'rw') {
          return { allowed: false, level: brainGrant.access_level, expiresAt: brainGrant.expires_at, source: '总大脑敏感只读授权', reason: '当前仅拥有只读权限，禁止写入' };
        }
        return { allowed: true, level: brainGrant.access_level, expiresAt: brainGrant.expires_at, source: '总大脑敏感空间授权' };
      }
      const explicitBrainGrant = grants.find(
        (g) => g.subject_type === 'agent' && g.subject_id === agent.id && g.creator_role === 'boss',
      );
      const level: NasAccessLevel = explicitBrainGrant?.access_level === 'rw' ? 'rw' : 'ro';
      if (opts.requireWrite && level !== 'rw') {
        return { allowed: false, level, expiresAt: explicitBrainGrant?.expires_at ?? null, source: '总大脑默认只读', reason: '总大脑在非敏感空间默认仅只读，需老板授予读写权限后方可写入' };
      }
      return {
        allowed: true,
        level,
        expiresAt: explicitBrainGrant?.expires_at ?? null,
        source: explicitBrainGrant ? '总大脑显式授权' : '总大脑非敏感只读',
      };
    }

    // 2. 岗位 Agent 分支（P0-3：兼岗严格按绑定任职求交，绝不借用主人其他部门身份）
    if (agent.membership_id === null) {
      return { allowed: false, level: null, expiresAt: null, source: '', reason: '岗位 Agent 未绑定有效任职' };
    }
    const mem = this.db
      .prepare(
        `SELECT m.id, m.user_id, m.department_id, m.status, d.status AS department_status
           FROM memberships m
           JOIN departments d ON d.id = m.department_id
          WHERE m.id = ?`,
      )
      .get(agent.membership_id) as
      | { id: number; user_id: number; department_id: number; status: string; department_status: string }
      | undefined;
    if (!mem || mem.user_id !== owner.id || mem.status !== 'active' || mem.department_status !== 'active') {
      return { allowed: false, level: null, expiresAt: null, source: '', reason: 'Agent 绑定任职已结束或所属部门分支已停用' };
    }

    if (this.hasActiveDeny(space.id, 'agent', agent.id) || (owner.role !== 'boss' && this.hasActiveDeny(space.id, 'user', owner.id))) {
      return { allowed: false, level: null, expiresAt: null, source: '', reason: '该 Agent 或其所属员工已被显式拒绝访问此空间' };
    }

    const boundDeptId = mem.department_id;

    // 敏感空间：必须同时持有老板签发的主人 user 授权（或主人为 boss）+ 老板签发的该 Agent 显式授权
    if (space.is_sensitive === 1) {
      const ownerGrant =
        owner.role === 'boss'
          ? null
          : grants.find((g) => g.subject_type === 'user' && g.subject_id === owner.id && g.creator_role === 'boss');
      const ownerLevel: NasAccessLevel | null = owner.role === 'boss' ? 'rw' : ownerGrant?.access_level ?? null;
      const ownerExp: number | null = owner.role === 'boss' ? null : ownerGrant?.expires_at ?? null;
      const agentGrant = grants.find(
        (g) => g.subject_type === 'agent' && g.subject_id === agent.id && g.creator_role === 'boss',
      );
      if (!ownerLevel || !agentGrant) {
        return { allowed: false, level: null, expiresAt: null, source: '', reason: '敏感 NAS 空间需老板同时授权员工本人与该岗位 Agent' };
      }
      const eff = intersectAccessLevel(ownerLevel, agentGrant.access_level);
      const effExp = intersectExpiresAt(ownerExp, agentGrant.expires_at);
      if (!eff || (opts.requireWrite && eff !== 'rw')) {
        return { allowed: false, level: eff, expiresAt: effExp, source: '敏感空间双授权（只读）', reason: '当前仅拥有只读权限，禁止写入' };
      }
      return { allowed: true, level: eff, expiresAt: effExp, source: '敏感空间双授权' };
    }

    // 非敏感空间：主人准入严格按该 Agent 绑定的 boundDeptId 计算（绝不采信主人在其他部门的兼岗！）
    let ownerScopedLevel: NasAccessLevel | null = null;
    let ownerScopedExp: number | null = null;
    const ownerSources: string[] = [];

    const addOwner = (lvl: NasAccessLevel, exp: number | null, label: string) => {
      if (!ownerScopedLevel || (lvl === 'rw' && ownerScopedLevel === 'ro')) {
        ownerScopedLevel = lvl;
        ownerScopedExp = exp;
      } else if (lvl === ownerScopedLevel) {
        if (ownerScopedExp !== null && (exp === null || exp > ownerScopedExp)) {
          ownerScopedExp = exp;
        }
      }
      ownerSources.push(label);
    };

    if (owner.role === 'boss') {
      addOwner('rw', null, '老板所属岗位');
    } else if (owner.role === 'sysadmin') {
      const g = grants.find((x) => x.subject_type === 'user' && x.subject_id === owner.id && x.creator_role === 'boss');
      if (g) addOwner(g.access_level, g.expires_at, '老板显式授权');
    } else {
      if (space.space_type === 'department' && space.department_id === boundDeptId) {
        addOwner(space.default_access, null, '本部门默认目录');
      }
      if (space.space_type === 'company') {
        addOwner(space.default_access, null, '全公司共享空间');
      }
      for (const g of grants) {
        if (g.subject_type === 'user' && g.subject_id === owner.id) {
          addOwner(g.access_level, g.expires_at, '主人显式授权');
        } else if (g.subject_type === 'department' && g.subject_id === boundDeptId) {
          addOwner(g.access_level, g.expires_at, '所属部门跨部授权');
        } else if (g.subject_type === 'company') {
          addOwner(g.access_level, g.expires_at, '全公司显式授权');
        }
      }
    }

    // 检查针对该 Agent 自身的显式授权
    const explicitAgentGrant = grants.find(
      (g) => g.subject_type === 'agent' && g.subject_id === agent.id && (owner.role !== 'sysadmin' || g.creator_role === 'boss'),
    );

    if (!ownerScopedLevel) {
      // 若管理员/老板明确授予了该 Agent 显式授权，且主人本人对该空间有合法访问权，则与主人权限求交放行（仍保证主人无权时 Agent 绝不可进、无显式授权时兼岗绝不串门）
      if (explicitAgentGrant) {
        const ownerDirect = this.evaluateUserNasAccess(owner, space);
        if (ownerDirect.allowed && ownerDirect.level) {
          ownerScopedLevel = ownerDirect.level;
          ownerScopedExp = ownerDirect.expiresAt;
          ownerSources.push(ownerDirect.source);
        }
      }
      if (!ownerScopedLevel) {
        return { allowed: false, level: null, expiresAt: null, source: '', reason: '该岗位 Agent 在所属部门权限范围内无权访问此 NAS 空间' };
      }
    }

    // 若存在针对 Agent 自身的显式授权，与主人作用域级别及到期时间严格求交（保证 Agent 权限永不越过主人）
    const finalLevel = explicitAgentGrant
      ? intersectAccessLevel(ownerScopedLevel, explicitAgentGrant.access_level)
      : ownerScopedLevel;
    const finalExp = explicitAgentGrant
      ? intersectExpiresAt(ownerScopedExp, explicitAgentGrant.expires_at)
      : ownerScopedExp;

    if (!finalLevel) {
      return { allowed: false, level: null, expiresAt: null, source: '', reason: '无权访问该 NAS 目录空间' };
    }
    if (opts.requireWrite && finalLevel !== 'rw') {
      return {
        allowed: false,
        level: finalLevel,
        expiresAt: finalExp,
        source: ownerSources.join(' + '),
        reason: '当前对该 NAS 空间仅有只读权限，禁止写入',
      };
    }
    return {
      allowed: true,
      level: finalLevel,
      expiresAt: finalExp,
      source: explicitAgentGrant ? `${ownerSources.join(' + ')} + Agent 显式授权` : ownerSources.join(' + '),
    };
  }

  /** P2-1：返回指定用户当前生效的全部 NAS 空间权限清单（供 P02/P29 展示） */
  listEffectiveNasPermissionsForUser(userId: number): NasEffectivePermissionDto[] {
    const user = this.policy.getUser(userId);
    if (!user || user.status !== 'active') return [];
    const spaces = this.db.prepare("SELECT * FROM nas_spaces WHERE status = 'active' ORDER BY id ASC").all() as NasSpaceRow[];
    const out: NasEffectivePermissionDto[] = [];
    for (const s of spaces) {
      const dec = this.evaluateUserNasAccess(user, s);
      if (dec.allowed && dec.level) {
        out.push({
          spaceId: s.id,
          slug: s.slug,
          name: s.name,
          spaceType: s.space_type,
          isSensitive: s.is_sensitive === 1,
          accessLevel: dec.level,
          expiresAt: dec.expiresAt,
          source: dec.source,
        });
      }
    }
    return out;
  }

  // =========================================================================
  // 挂载卷与空间管理（仅老板 / 管理员）
  // =========================================================================

  async listMounts(actorUser: UserRow): Promise<NasMountDto[]> {
    this.policy.requireAdminOrBoss(actorUser, '查看 NAS 挂载卷');
    const rows = this.db.prepare('SELECT * FROM nas_mounts ORDER BY id ASC').all() as NasMountRow[];
    const counts = new Map<number, number>();
    const countRows = this.db
      .prepare("SELECT mount_id, COUNT(*) AS c FROM nas_spaces WHERE status = 'active' GROUP BY mount_id")
      .all() as { mount_id: number; c: number }[];
    for (const r of countRows) counts.set(r.mount_id, r.c);

    const out: NasMountDto[] = [];
    for (const m of rows) {
      const h = await this.checkMountHealth(m);
      out.push({
        id: m.id,
        name: m.name,
        rootPath: m.root_path,
        protocol: m.protocol,
        nasHost: m.nas_host,
        shareName: m.share_name,
        status: m.status,
        online: h.online,
        offlineReason: h.offlineReason,
        totalBytes: h.totalBytes,
        freeBytes: h.freeBytes,
        spaceCount: counts.get(m.id) ?? 0,
        version: m.version,
        createdAt: m.created_at,
        updatedAt: m.updated_at,
      });
    }
    return out;
  }

  async createMount(
    actorUser: UserRow,
    input: { name: string; rootPath: string; protocol?: NasProtocol; nasHost?: string; shareName?: string },
  ): Promise<NasMountDto> {
    this.policy.requireAdminOrBoss(actorUser, '登记 NAS 挂载卷');
    const name = String(input.name ?? '').trim();
    if (!name || name.length > 60) throw invalid('挂载卷名称不能为空且不超过 60 字符。');
    const protocol: NasProtocol =
      input.protocol === 'smb' || input.protocol === 'nfs' || input.protocol === 'local' ? input.protocol : 'local';
    const realRoot = await this.validateAllowedMountRoot(input.rootPath);

    // P0-2：预解析已有挂载卷真实路径，严禁跨挂载卷形成父子目录重叠
    const existingMounts = this.db.prepare('SELECT id, root_path FROM nas_mounts').all() as { id: number; root_path: string }[];
    const resolvedExistingRoots = new Map<number, string>();
    for (const em of existingMounts) {
      try {
        resolvedExistingRoots.set(em.id, await fsp.realpath(em.root_path));
      } catch {
        /* 离线卷回退按存储路径比对 */
      }
    }
    this.assertNoMountOverlap(realRoot, resolvedExistingRoots);

    // P1-5：SMB/NFS 协议在卷根写入或复用哨兵标识，防后续脱挂误写宿主机空目录（lstat 禁软链）
    let sentinelId: string | null = null;
    if (protocol === 'smb' || protocol === 'nfs') {
      const sentinelPath = path.join(realRoot, SENTINEL_FILENAME);
      const existingSent = await fsp.lstat(sentinelPath).catch(() => null);
      if (existingSent && (existingSent.isSymbolicLink() || !existingSent.isFile())) {
        throw forbidden('挂载根哨兵文件不可为符号链接或目录，已拒绝登记。');
      }
      if (existingSent) {
        try {
          const raw = await fsp.readFile(sentinelPath, 'utf8');
          const parsed = JSON.parse(raw) as { sentinelId?: string };
          if (typeof parsed.sentinelId === 'string' && parsed.sentinelId.length >= 16) {
            sentinelId = parsed.sentinelId;
          }
        } catch {
          /* 内容损坏则重建 */
        }
      }
      if (!sentinelId) {
        sentinelId = crypto.randomBytes(16).toString('hex');
        try {
          await fsp.writeFile(
            sentinelPath,
            JSON.stringify({ sentinelId, createdAt: new Date(this.clock.now()).toISOString() }, null, 2),
            { encoding: 'utf8', mode: 0o640 },
          );
        } catch (e) {
          throw invalid(
            `无法在 SMB/NFS 挂载根写入防脱挂哨兵文件（请检查挂载目录写权限）：${e instanceof Error ? e.message : String(e)}`,
          );
        }
      }
    }

    const now = this.clock.now();
    const nasHost = String(input.nasHost ?? '').trim().slice(0, 120);
    const shareName = String(input.shareName ?? '').trim().slice(0, 120);

    const mountId = this.db.transaction(() => {
      // 事务内再次校验跨卷重叠防并发竞争
      this.assertNoMountOverlap(realRoot, resolvedExistingRoots);
      try {
        const res = this.db
          .prepare(
            `INSERT INTO nas_mounts(name, root_path, protocol, nas_host, share_name, sentinel_id, status, version, created_by_user_id, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, 'active', 1, ?, ?, ?)`,
          )
          .run(name, realRoot, protocol, nasHost, shareName, sentinelId, actorUser.id, now, now);
        const id = Number(res.lastInsertRowid);
        this.audit.record({
          actor: userRowToActor(actorUser),
          action: 'nas.mount.create',
          targetType: 'nas_mount',
          targetId: id,
          after: { name, rootPath: realRoot, protocol, nasHost, shareName },
          detail: `登记 NAS 挂载卷「${name}」（${protocol} · ${realRoot}）`,
        });
        return id;
      } catch (e: unknown) {
        if (e instanceof Error && e.message.includes('UNIQUE')) {
          throw conflict('挂载卷名称或挂载路径已存在。');
        }
        throw e;
      }
    })();

    this.audit.emitChanged({ actorUserId: actorUser.id });
    this.notifier.emit({ type: 'nas' });
    const row = this.getMount(mountId)!;
    const h = await this.checkMountHealth(row);
    return {
      id: row.id,
      name: row.name,
      rootPath: row.root_path,
      protocol: row.protocol,
      nasHost: row.nas_host,
      shareName: row.share_name,
      status: row.status,
      online: h.online,
      offlineReason: h.offlineReason,
      totalBytes: h.totalBytes,
      freeBytes: h.freeBytes,
      spaceCount: 0,
      version: row.version,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  async updateMount(
    actorUser: UserRow,
    mountId: number,
    patch: { name?: string; status?: 'active' | 'disabled'; nasHost?: string; shareName?: string },
  ): Promise<NasMountDto> {
    this.policy.requireAdminOrBoss(actorUser, '更新 NAS 挂载卷');
    const prev = this.getMount(mountId);
    if (!prev) throw notFound('NAS 挂载卷不存在。');

    const name = patch.name !== undefined ? String(patch.name).trim() : prev.name;
    if (!name || name.length > 60) throw invalid('挂载卷名称不能为空且不超过 60 字符。');
    const status = patch.status === 'active' || patch.status === 'disabled' ? patch.status : prev.status;
    const nasHost = patch.nasHost !== undefined ? String(patch.nasHost).trim().slice(0, 120) : prev.nas_host;
    const shareName = patch.shareName !== undefined ? String(patch.shareName).trim().slice(0, 120) : prev.share_name;
    const now = this.clock.now();

    this.db.transaction(() => {
      try {
        this.db
          .prepare(
            `UPDATE nas_mounts
                SET name = ?, status = ?, nas_host = ?, share_name = ?, version = version + 1, updated_at = ?
              WHERE id = ?`,
          )
          .run(name, status, nasHost, shareName, now, mountId);
      } catch (e: unknown) {
        if (e instanceof Error && e.message.includes('UNIQUE')) {
          throw conflict('挂载卷名称已被占用。');
        }
        throw e;
      }
      this.audit.record({
        actor: userRowToActor(actorUser),
        action: 'nas.mount.update',
        targetType: 'nas_mount',
        targetId: mountId,
        before: { name: prev.name, status: prev.status },
        after: { name, status, nasHost, shareName },
        detail: `更新 NAS 挂载卷「${name}」（状态：${prev.status} → ${status}）`,
      });
    })();

    this.audit.emitChanged({ actorUserId: actorUser.id });
    this.notifier.emit({ type: 'authz_changed' });
    this.notifier.emit({ type: 'nas' });
    const mounts = await this.listMounts(actorUser);
    return mounts.find((m) => m.id === mountId)!;
  }

  /**
   * 扫描 NAS_ALLOWED_ROOTS 白名单下的候选挂载卷（仅老板/管理员）：
   * - 仅扫描白名单根自身及未登记白名单根下的一级非软链子目录，跳过敏感系统目录与群晖元数据；
   * - 若白名单根本身已登记为挂载卷，绝不再枚举其子目录（既防父子重叠，也防向 sysadmin 泄露卷内敏感空间名）。
   */
  async discoverMountCandidates(actorUser: UserRow): Promise<NasDiscoverMountsResponseDto> {
    this.policy.requireAdminOrBoss(actorUser, '扫描 NAS 候选挂载卷');
    if (!this.isEnabled()) {
      return { allowedRoots: [], candidates: [] };
    }

    const protectedPaths = await this.getProtectedSystemPaths();
    const existingMounts = this.db.prepare('SELECT id, name, root_path FROM nas_mounts ORDER BY id ASC').all() as {
      id: number;
      name: string;
      root_path: string;
    }[];
    const existingResolved = new Map<number, string>();
    for (const em of existingMounts) {
      try {
        existingResolved.set(em.id, await fsp.realpath(em.root_path));
      } catch {
        /* 离线卷回退按库内路径比对 */
      }
    }

    const inspectDirCandidate = async (
      realDir: string,
      sourceRoot: string,
      isRootItself: boolean,
    ): Promise<NasDiscoverCandidateDto> => {
      const base = path.basename(realDir) || realDir;
      let alreadyMounted = false;
      let existingMountId: number | null = null;
      let existingMountName: string | null = null;
      let conflictReason: string | null = null;

      const targetKey = normPathKey(realDir);
      for (const em of existingMounts) {
        const emPaths = [em.root_path];
        const emReal = existingResolved.get(em.id);
        if (emReal && !emPaths.includes(emReal)) emPaths.push(emReal);
        if (emPaths.some((p) => normPathKey(path.resolve(p)) === targetKey)) {
          alreadyMounted = true;
          existingMountId = em.id;
          existingMountName = em.name;
          break;
        }
        if (emPaths.some((p) => pathOverlapsBidirectional(realDir, p))) {
          conflictReason = `与既有挂载卷「${em.name}」存在父子目录重叠`;
        }
      }

      const sentStat = await fsp.lstat(path.join(realDir, SENTINEL_FILENAME)).catch(() => null);
      const hasSentinel = !!sentStat && !sentStat.isSymbolicLink() && sentStat.isFile();

      const { totalBytes, freeBytes } = await this.readDiskCapacityBytes(realDir);

      return {
        rootPath: realDir,
        sourceRoot,
        isRootItself,
        suggestedName: base.slice(0, 60),
        suggestedShareName: base.slice(0, 120),
        alreadyMounted,
        existingMountId,
        existingMountName,
        conflictReason,
        hasSentinel,
        totalBytes,
        freeBytes,
      };
    };

    const candidates: NasDiscoverCandidateDto[] = [];
    const seenKeys = new Set<string>();
    const validRoots: string[] = [];

    for (const allowedRaw of this.config.nasAllowedRoots) {
      let realAllowed: string;
      try {
        const st = await fsp.stat(allowedRaw);
        if (!st.isDirectory()) continue;
        realAllowed = await fsp.realpath(allowedRaw);
      } catch {
        continue;
      }
      if (protectedPaths.some((prot) => pathOverlapsBidirectional(realAllowed, prot))) {
        continue;
      }
      if (!validRoots.includes(realAllowed)) {
        validRoots.push(realAllowed);
      }

      const rootKey = normPathKey(realAllowed);
      const coveredByExistingMount = existingMounts.some((em) => {
        const emPaths = [em.root_path];
        const emReal = existingResolved.get(em.id);
        if (emReal && !emPaths.includes(emReal)) emPaths.push(emReal);
        return emPaths.some((p) => isWithinOrEqual(realAllowed, p));
      });
      if (!seenKeys.has(rootKey)) {
        seenKeys.add(rootKey);
        const rootCand = await inspectDirCandidate(realAllowed, realAllowed, true);
        candidates.push(rootCand);
      }
      // 若该白名单根本身已登记或位于既有父挂载卷内，绝不再展开其子目录，防止重叠与敏感目录名泄露
      if (coveredByExistingMount) {
        continue;
      }

      // 若该白名单根尚未作为整卷登记，扫描其一级子目录以发现批量挂载的各独立共享点
      const dirents = await fsp.readdir(realAllowed, { withFileTypes: true }).catch(() => []);
      let childCount = 0;
      for (const d of dirents) {
        if (childCount >= MAX_DISCOVER_CHILDREN_PER_ROOT) break;
        if (d.isSymbolicLink() || !d.isDirectory()) continue;
        if (isIgnoredEntryName(d.name)) continue;
        const childAbs = path.join(realAllowed, d.name);
        let childReal: string;
        try {
          const cst = await fsp.lstat(childAbs);
          if (cst.isSymbolicLink() || !cst.isDirectory()) continue;
          childReal = await fsp.realpath(childAbs);
        } catch {
          continue;
        }
        if (!isWithinOrEqual(childReal, realAllowed)) continue;
        if (protectedPaths.some((prot) => pathOverlapsBidirectional(childReal, prot))) continue;
        const childKey = normPathKey(childReal);
        if (seenKeys.has(childKey)) continue;
        seenKeys.add(childKey);
        childCount += 1;
        candidates.push(await inspectDirCandidate(childReal, realAllowed, false));
      }
    }

    candidates.sort((a, b) => {
      if (a.sourceRoot !== b.sourceRoot) return a.sourceRoot.localeCompare(b.sourceRoot, 'zh-CN');
      if (a.isRootItself !== b.isRootItself) return a.isRootItself ? -1 : 1;
      return a.suggestedName.localeCompare(b.suggestedName, 'zh-CN');
    });

    return { allowedRoots: validRoots, candidates };
  }

  /** 批量登记 NAS 挂载卷（逐条严格复用 createMount 与可选 createSpace 全量安全校验与审计） */
  async batchCreateMounts(
    actorUser: UserRow,
    items: NasBatchMountItemInput[],
  ): Promise<NasBatchMountsResponseDto> {
    this.policy.requireAdminOrBoss(actorUser, '批量登记 NAS 挂载卷');
    if (!Array.isArray(items) || items.length === 0) {
      throw invalid('请至少选择一个待登记的挂载卷。');
    }
    if (items.length > MAX_BATCH_NAS_ITEMS) {
      throw invalid(`单次最多批量登记 ${MAX_BATCH_NAS_ITEMS} 个挂载卷。`);
    }

    const created: NasBatchMountsResponseDto['created'] = [];
    const failed: NasBatchMountsResponseDto['failed'] = [];

    for (const item of items) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        failed.push({ rootPath: '', name: '(无效项)', error: '请求项格式无效。' });
        continue;
      }
      const name = String(item.name ?? '').trim();
      const rootPath = String(item.rootPath ?? '').trim();
      try {
        const mount = await this.createMount(actorUser, {
          name,
          rootPath,
          protocol: item.protocol,
          nasHost: item.nasHost,
          shareName: item.shareName,
        });
        let space: NasSpaceDto | null = null;
        let spaceError: string | null = null;
        if (item.autoCreateSpace !== undefined && item.autoCreateSpace !== null) {
          if (typeof item.autoCreateSpace !== 'object' || Array.isArray(item.autoCreateSpace)) {
            spaceError = '自动创建空间参数格式无效。';
          } else {
            try {
              space = await this.createSpace(actorUser, {
                mountId: mount.id,
                slug: item.autoCreateSpace.slug,
                name: item.autoCreateSpace.name,
                relativePath: '',
                spaceType: item.autoCreateSpace.spaceType,
                departmentId: item.autoCreateSpace.departmentId ?? null,
                defaultAccess: item.autoCreateSpace.defaultAccess,
                isSensitive: item.autoCreateSpace.isSensitive,
                description: item.autoCreateSpace.description,
                createDirIfMissing: false,
              });
            } catch (se) {
              if (se instanceof HubError) {
                spaceError = se.message;
              } else {
                console.error('[nas] batchCreateMounts autoCreateSpace 异常:', se);
                spaceError = '自动绑定目录空间失败，请稍后重试。';
              }
            }
          }
        }
        created.push({ mount, space, spaceError });
      } catch (e) {
        if (e instanceof HubError) {
          failed.push({ rootPath, name: name || rootPath, error: e.message });
        } else {
          console.error('[nas] batchCreateMounts createMount 异常:', e);
          failed.push({ rootPath, name: name || rootPath, error: '登记挂载卷失败，请检查挂载状态后重试。' });
        }
      }
    }

    return { created, failed };
  }

  /** 批量绑定 NAS 目录空间（逐条严格复用 createSpace 全量安全校验、防重叠与审计） */
  async batchCreateSpaces(
    actorUser: UserRow,
    items: NasBatchSpaceItemInput[],
  ): Promise<NasBatchSpacesResponseDto> {
    this.policy.requireAdminOrBoss(actorUser, '批量创建 NAS 目录空间');
    if (!Array.isArray(items) || items.length === 0) {
      throw invalid('请至少选择一个待绑定的目录空间。');
    }
    if (items.length > MAX_BATCH_NAS_ITEMS) {
      throw invalid(`单次最多批量绑定 ${MAX_BATCH_NAS_ITEMS} 个目录空间。`);
    }

    const created: NasSpaceDto[] = [];
    const failed: NasBatchSpacesResponseDto['failed'] = [];

    for (const item of items) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        failed.push({ relativePath: '', name: '(无效项)', error: '请求项格式无效。' });
        continue;
      }
      const name = String(item.name ?? '').trim();
      const relativePath = String(item.relativePath ?? '').trim();
      try {
        const space = await this.createSpace(actorUser, {
          mountId: Number(item.mountId),
          slug: item.slug,
          name,
          relativePath,
          spaceType: item.spaceType,
          departmentId: item.departmentId ?? null,
          defaultAccess: item.defaultAccess,
          isSensitive: item.isSensitive,
          description: item.description,
          createDirIfMissing: item.createDirIfMissing,
        });
        created.push(space);
      } catch (e) {
        if (e instanceof HubError) {
          failed.push({ relativePath, name: name || relativePath, error: e.message });
        } else {
          console.error('[nas] batchCreateSpaces createSpace 异常:', e);
          failed.push({ relativePath, name: name || relativePath, error: '创建目录空间失败，请稍后重试。' });
        }
      }
    }

    return { created, failed };
  }

  /** P0-2：后台浏览挂载卷子目录（对无敏感空间权限的 sysadmin 自动隐藏/拦截敏感空间目录子树） */
  async browseMountDirectories(actorUser: UserRow, mountId: number, rawRelPath?: string): Promise<NasMountBrowseDto> {
    this.policy.requireAdminOrBoss(actorUser, '浏览 NAS 挂载卷目录');
    const mount = this.getMount(mountId);
    if (!mount) throw notFound('NAS 挂载卷不存在。');
    const health = await this.checkMountHealth(mount);
    if (!health.online || !health.realRoot) {
      throw forbidden(`挂载卷离线：${health.offlineReason ?? '不可用'}`);
    }

    const relPath = normalizeNasRelativePath(rawRelPath, { allowEmpty: true });
    // P0-1 / P0-2：包含已归档敏感空间，全量大小写不敏感匹配，彻底防止 sysadmin 通过大小写或归档状态窥探敏感目录
    const spacesOnMount = this.db
      .prepare('SELECT * FROM nas_spaces WHERE mount_id = ?')
      .all(mountId) as NasSpaceRow[];

    const hiddenSensitiveSpaces = spacesOnMount.filter(
      (s) => s.is_sensitive === 1 && !this.canUserSeeSpaceMeta(actorUser, s),
    );
    const relKey = normPathKey(relPath);
    if (relKey) {
      for (const hs of hiddenSensitiveSpaces) {
        const hsKey = normPathKey(hs.relative_path);
        if (hsKey === '' || relKey === hsKey || relKey.startsWith(`${hsKey}/`)) {
          throw forbidden('无权浏览敏感空间所在目录。');
        }
      }
    }

    const targetDir = relPath ? path.join(health.realRoot, ...relPath.split('/')) : health.realRoot;
    if (relPath) {
      let cursor = health.realRoot;
      for (const seg of relPath.split('/')) {
        cursor = path.join(cursor, seg);
        const st = await fsp.lstat(cursor).catch(() => null);
        if (!st || st.isSymbolicLink() || !st.isDirectory()) throw notFound('目标子目录不存在或为受限对象。');
      }
    }
    const realDir = await fsp.realpath(targetDir);
    if (!isWithinOrEqual(realDir, health.realRoot)) throw forbidden('目录路径越界。');

    const dirents = await fsp.readdir(realDir, { withFileTypes: true });
    const dirs: NasMountBrowseDto['dirs'] = [];
    for (const d of dirents) {
      if (d.isSymbolicLink() || !d.isDirectory()) continue;
      if (isIgnoredEntryName(d.name)) continue;
      const childRel = relPath ? `${relPath}/${d.name}` : d.name;
      const childKey = normPathKey(childRel);
      // 隐藏对当前管理员不可见的敏感空间目录（大小写不敏感 + 含已归档敏感空间）
      if (
        hiddenSensitiveSpaces.some((hs) => {
          const hsKey = normPathKey(hs.relative_path);
          return hsKey === '' || hsKey === childKey || childKey.startsWith(`${hsKey}/`);
        })
      ) {
        continue;
      }
      const bound = spacesOnMount.find((s) => s.status === 'active' && normPathKey(s.relative_path) === childKey);
      dirs.push({
        name: d.name,
        relativePath: childRel,
        boundSpaceId: bound?.id ?? null,
        boundSpaceName: bound?.name ?? null,
      });
    }
    dirs.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
    return { mountId, currentPath: relPath, dirs };
  }

  private async hydrateSpace(space: NasSpaceRow, viewer: UserRow, mountOnlineCache?: Map<number, boolean>): Promise<NasSpaceDto> {
    const mount = this.getMount(space.mount_id);
    let mountOnline = false;
    if (mount) {
      if (mountOnlineCache?.has(mount.id)) {
        mountOnline = mountOnlineCache.get(mount.id)!;
      } else {
        const h = await this.checkMountHealth(mount);
        mountOnline = h.online;
        mountOnlineCache?.set(mount.id, mountOnline);
      }
    }
    const dept = space.department_id !== null ? this.policy.getDepartment(space.department_id) : undefined;
    const dec = this.evaluateUserNasAccess(viewer, space);
    return {
      id: space.id,
      mountId: space.mount_id,
      mountName: mount?.name ?? `挂载卷 #${space.mount_id}`,
      mountOnline,
      slug: space.slug,
      name: space.name,
      relativePath: space.relative_path,
      spaceType: space.space_type,
      departmentId: space.department_id,
      departmentName: dept?.name ?? null,
      defaultAccess: space.default_access,
      isSensitive: space.is_sensitive === 1,
      autoApproveRoByBrain: space.auto_approve_ro_by_brain === 1,
      description: space.description,
      status: space.status,
      version: space.version,
      myAccess: dec.allowed ? dec.level : null,
      myAccessReason: dec.allowed ? dec.source : dec.reason ?? null,
      myExpiresAt: dec.allowed ? dec.expiresAt : null,
      canManage: this.canUserManageSpace(viewer, space),
      createdAt: space.created_at,
      updatedAt: space.updated_at,
    };
  }

  /** 列出空间（mode='accessible' 给员工资料库仅返回有权访问的活跃空间；mode='manage' 给后台管理按角色过滤） */
  async listSpaces(viewer: UserRow, mode: 'accessible' | 'manage' = 'accessible'): Promise<NasSpaceDto[]> {
    const rows = this.db
      .prepare(
        mode === 'manage'
          ? 'SELECT * FROM nas_spaces ORDER BY status ASC, id ASC'
          : "SELECT * FROM nas_spaces WHERE status = 'active' ORDER BY id ASC",
      )
      .all() as NasSpaceRow[];
    const onlineCache = new Map<number, boolean>();
    const out: NasSpaceDto[] = [];
    for (const s of rows) {
      if (mode === 'manage') {
        if (!this.canUserSeeSpaceMeta(viewer, s)) continue;
        if (viewer.role === 'employee' && !this.canUserManageSpace(viewer, s)) continue;
      } else {
        if (!this.evaluateUserNasAccess(viewer, s).allowed) continue;
      }
      out.push(await this.hydrateSpace(s, viewer, onlineCache));
    }
    return out;
  }

  /** Agent MCP：列出当前 Agent 有权访问的活跃 NAS 空间 */
  async listSpacesForAgent(actor: McpActor): Promise<{ space: NasSpaceRow; level: NasAccessLevel; expiresAt: number | null; source: string }[]> {
    if (actor.kind !== 'agent') throw forbidden('旧兼容令牌无权访问 NAS 空间。');
    const rows = this.db.prepare("SELECT * FROM nas_spaces WHERE status = 'active' ORDER BY id ASC").all() as NasSpaceRow[];
    const out: { space: NasSpaceRow; level: NasAccessLevel; expiresAt: number | null; source: string }[] = [];
    for (const s of rows) {
      const dec = this.evaluateAgentNasAccess(actor, s);
      if (dec.allowed && dec.level) {
        out.push({ space: s, level: dec.level, expiresAt: dec.expiresAt, source: dec.source });
      }
    }
    return out;
  }

  /** 新建 NAS 目录空间（支持在挂载卷内自动创建新部门目录；严格禁止父子重叠与越权建敏感空间） */
  async createSpace(
    actorUser: UserRow,
    input: {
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
    },
  ): Promise<NasSpaceDto> {
    this.policy.requireAdminOrBoss(actorUser, '创建 NAS 目录空间');
    const isSensitive = !!input.isSensitive;
    if (isSensitive) {
      this.policy.requireBoss(actorUser, '创建敏感 NAS 目录空间');
    }
    const slug = String(input.slug ?? '').trim().toLowerCase();
    if (!SLUG_RE.test(slug)) throw invalid('空间标识 slug 仅允许小写字母、数字、下划线或短横线，且以字母或数字开头。');
    const name = String(input.name ?? '').trim();
    if (!name || name.length > 60) throw invalid('空间名称不能为空且不超过 60 字符。');

    const spaceType: NasSpaceType =
      input.spaceType === 'department' || input.spaceType === 'company' || input.spaceType === 'shared'
        ? input.spaceType
        : 'shared';
    const departmentId = spaceType === 'department' ? Number(input.departmentId) : null;
    if (spaceType === 'department') {
      if (!Number.isInteger(departmentId) || !departmentId || !this.policy.getDepartment(departmentId)) {
        throw invalid('部门目录空间必须绑定有效的部门。');
      }
    }
    const defaultAccess: NasAccessLevel = input.defaultAccess === 'ro' ? 'ro' : 'rw';
    const relativePath = normalizeNasRelativePath(input.relativePath, { allowEmpty: true });

    const mount = this.getMount(input.mountId);
    if (!mount) throw notFound('指定的 NAS 挂载卷不存在。');
    const health = await this.checkMountHealth(mount);
    if (!health.online || !health.realRoot) {
      throw forbidden(`挂载卷当前离线：${health.offlineReason ?? '不可用'}`);
    }

    // 检查父子重叠（P0-1）
    this.assertNoSpaceOverlap(mount.id, relativePath);

    // 校验或按需创建子目录（绝不创建 mount.root_path 本身）
    if (relativePath) {
      const targetDir = path.join(health.realRoot, ...relativePath.split('/'));
      let cursor = health.realRoot;
      for (const seg of relativePath.split('/')) {
        cursor = path.join(cursor, seg);
        const st = await fsp.lstat(cursor).catch(() => null);
        if (st) {
          if (st.isSymbolicLink() || !st.isDirectory()) {
            throw invalid(`路径片段「${seg}」已存在且不是普通目录。`);
          }
        } else if (input.createDirIfMissing !== false) {
          await fsp.mkdir(cursor);
        } else {
          throw notFound(`挂载卷中不存在目录「${relativePath}」。`);
        }
      }
      const realDir = await fsp.realpath(targetDir);
      if (!isWithinOrEqual(realDir, health.realRoot)) {
        throw forbidden('目标目录路径越界。');
      }
    }

    const now = this.clock.now();
    const autoApprove = actorUser.role === 'boss' && input.autoApproveRoByBrain ? 1 : 0;
    const description = String(input.description ?? '').trim().slice(0, 300);

    const spaceId = this.db.transaction(() => {
      // 事务内再次校验防并发重叠
      this.assertNoSpaceOverlap(mount.id, relativePath);
      try {
        const res = this.db
          .prepare(
            `INSERT INTO nas_spaces(
               mount_id, slug, name, relative_path, space_type, department_id,
               default_access, is_sensitive, auto_approve_ro_by_brain, description,
               status, version, created_by_user_id, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 1, ?, ?, ?)`,
          )
          .run(
            mount.id,
            slug,
            name,
            relativePath,
            spaceType,
            departmentId,
            defaultAccess,
            isSensitive ? 1 : 0,
            autoApprove,
            description,
            actorUser.id,
            now,
            now,
          );
        const id = Number(res.lastInsertRowid);
        this.audit.record({
          actor: userRowToActor(actorUser),
          action: 'nas.space.create',
          targetType: 'nas_space',
          targetId: id,
          departmentId,
          nasSpaceId: id,
          after: { slug, name, relativePath, spaceType, departmentId, defaultAccess, isSensitive },
          detail: `创建${isSensitive ? '敏感' : ''} NAS 空间「${name}」（${mount.name}/${relativePath || '.'}）`,
        });
        return id;
      } catch (e: unknown) {
        if (e instanceof Error && e.message.includes('UNIQUE')) {
          throw conflict('空间 slug 或该挂载卷下的目录路径已被绑定。');
        }
        throw e;
      }
    })();

    this.audit.emitChanged({ actorUserId: actorUser.id, departmentId, nasSpaceId: spaceId });
    this.notifier.emit({ type: 'authz_changed' });
    this.notifier.emit({ type: 'nas', spaceId });
    return this.hydrateSpace(this.getSpace(spaceId)!, actorUser);
  }

  async updateSpace(
    actorUser: UserRow,
    spaceId: number,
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
  ): Promise<NasSpaceDto> {
    const prev = this.getSpace(spaceId);
    if (!prev) throw notFound('NAS 空间不存在。');
    if (prev.is_sensitive === 1 || patch.isSensitive !== undefined || patch.autoApproveRoByBrain !== undefined) {
      this.policy.requireBoss(actorUser, '修改敏感 NAS 空间或自动审批策略');
    } else {
      this.policy.requireAdminOrBoss(actorUser, '修改 NAS 空间配置');
    }

    const name = patch.name !== undefined ? String(patch.name).trim() : prev.name;
    if (!name || name.length > 60) throw invalid('空间名称不能为空且不超过 60 字符。');
    if (patch.spaceType !== undefined && !['department', 'company', 'shared'].includes(patch.spaceType)) {
      throw invalid('无效的 NAS 空间类型（仅支持 department / company / shared）。');
    }
    const spaceType: NasSpaceType = patch.spaceType ?? prev.space_type;
    const rawDeptId =
      spaceType === 'department' ? (patch.departmentId !== undefined ? patch.departmentId : prev.department_id) : null;
    const departmentId = spaceType === 'department' ? Number(rawDeptId) : null;
    if (spaceType === 'department' && (!Number.isInteger(departmentId) || !departmentId || !this.policy.getDepartment(departmentId))) {
      throw invalid('部门目录空间必须绑定有效的部门。');
    }
    if (patch.defaultAccess !== undefined && patch.defaultAccess !== 'ro' && patch.defaultAccess !== 'rw') {
      throw invalid('无效的默认访问级别（仅支持 ro / rw）。');
    }
    const defaultAccess: NasAccessLevel = patch.defaultAccess ?? prev.default_access;
    const isSensitive = patch.isSensitive !== undefined ? (patch.isSensitive ? 1 : 0) : prev.is_sensitive;
    const autoApprove =
      patch.autoApproveRoByBrain !== undefined ? (patch.autoApproveRoByBrain ? 1 : 0) : prev.auto_approve_ro_by_brain;
    const description =
      patch.description !== undefined ? String(patch.description).trim().slice(0, 300) : prev.description;
    if (patch.status !== undefined && patch.status !== 'active' && patch.status !== 'archived') {
      throw invalid('无效的空间状态（仅支持 active / archived）。');
    }
    const status = patch.status ?? prev.status;
    const now = this.clock.now();

    this.db.transaction(() => {
      if (status === 'active' && prev.status === 'archived') {
        this.assertNoSpaceOverlap(prev.mount_id, prev.relative_path, prev.id);
      }
      this.db
        .prepare(
          `UPDATE nas_spaces
              SET name = ?, space_type = ?, department_id = ?, default_access = ?,
                  is_sensitive = ?, auto_approve_ro_by_brain = ?, description = ?,
                  status = ?, version = version + 1, updated_at = ?
            WHERE id = ?`,
        )
        .run(name, spaceType, departmentId, defaultAccess, isSensitive, autoApprove, description, status, now, spaceId);

      // P1-3：当空间升级为敏感空间时，自动撤销不合规的存量部门/全公司授权及非老板签发授权
      if (isSensitive === 1 && prev.is_sensitive === 0) {
        this.db
          .prepare(
            `UPDATE nas_access_grants
                SET revoked_at = ?
              WHERE space_id = ?
                AND revoked_at IS NULL
                AND (
                  subject_type IN ('department', 'company')
                  OR created_by_user_id IS NULL
                  OR created_by_user_id NOT IN (SELECT id FROM users WHERE role = 'boss')
                )`,
          )
          .run(now, spaceId);
      }

      this.audit.record({
        actor: userRowToActor(actorUser),
        action: 'nas.space.update',
        targetType: 'nas_space',
        targetId: spaceId,
        departmentId,
        nasSpaceId: spaceId,
        before: { name: prev.name, spaceType: prev.space_type, isSensitive: prev.is_sensitive === 1, status: prev.status },
        after: { name, spaceType, departmentId, defaultAccess, isSensitive: isSensitive === 1, status },
        detail: `更新 NAS 空间「${name}」（状态：${prev.status} → ${status}）`,
      });
    })();

    this.audit.emitChanged({ actorUserId: actorUser.id, departmentId, nasSpaceId: spaceId });
    this.notifier.emit({ type: 'authz_changed' });
    this.notifier.emit({ type: 'nas', spaceId });
    return this.hydrateSpace(this.getSpace(spaceId)!, actorUser);
  }

  // =========================================================================
  // 跨部门授权与显式拒绝名单管理（P0-2 / P1-2）
  // =========================================================================

  private resolveSubjectName(subjectType: string, subjectId: number): string {
    if (subjectType === 'company') return '全公司成员';
    if (subjectType === 'user') {
      const u = this.policy.getUser(subjectId);
      return u ? `${u.display_name} (${u.username})` : `员工 #${subjectId}`;
    }
    if (subjectType === 'department') {
      const d = this.policy.getDepartment(subjectId);
      return d ? d.name : `部门 #${subjectId}`;
    }
    if (subjectType === 'agent') {
      const a = this.policy.getAgent(subjectId);
      return a ? `${a.name}${a.is_brain ? ' [总大脑]' : ''}` : `Agent #${subjectId}`;
    }
    return `${subjectType}#${subjectId}`;
  }

  listGrants(actorUser: UserRow, spaceId: number): NasAccessGrantDto[] {
    const space = this.getSpace(spaceId);
    if (!space) throw nasNotFound('NAS 空间不存在或无权访问。');
    if (!this.canUserManageSpace(actorUser, space)) {
      if (space.is_sensitive === 1) throw nasNotFound('NAS 空间不存在或无权访问。');
      throw forbidden('无权查看该 NAS 空间的授权列表。');
    }
    const now = this.clock.now();
    const rows = this.db
      .prepare('SELECT * FROM nas_access_grants WHERE space_id = ? ORDER BY revoked_at IS NOT NULL, id DESC')
      .all(spaceId) as NasGrantRow[];
    return rows.map((g) => ({
      id: g.id,
      spaceId: g.space_id,
      subjectType: g.subject_type,
      subjectId: g.subject_id,
      subjectName: this.resolveSubjectName(g.subject_type, g.subject_id),
      accessLevel: g.access_level,
      expiresAt: g.expires_at,
      expired: g.expires_at !== null && g.expires_at <= now,
      reason: g.reason,
      createdByUserId: g.created_by_user_id,
      createdByName: g.created_by_user_id ? this.policy.getUser(g.created_by_user_id)?.display_name ?? null : null,
      createdAt: g.created_at,
      revokedAt: g.revoked_at,
    }));
  }

  grantAccess(
    actorUser: UserRow,
    input: {
      spaceId: number;
      subjectType: NasGrantSubjectType;
      subjectId: number;
      accessLevel?: NasAccessLevel;
      expiresAt?: number | null;
      reason?: string;
    },
    ctx?: AuditContext,
    opts?: { skipEmit?: boolean },
  ): NasAccessGrantDto {
    const space = this.getSpace(input.spaceId);
    if (!space || space.status !== 'active') throw notFound('目标 NAS 空间不存在或已归档。');
    if (!this.canUserManageSpace(actorUser, space)) {
      throw forbidden('无权为该 NAS 空间分配访问权限。');
    }

    const subjectType = input.subjectType;
    if (!['user', 'department', 'agent', 'company'].includes(subjectType)) {
      throw invalid('无效的授权主体类型。');
    }
    const subjectId = subjectType === 'company' ? 0 : Number(input.subjectId);
    const accessLevel: NasAccessLevel = input.accessLevel === 'rw' ? 'rw' : 'ro';
    const now = this.clock.now();
    const expiresAt =
      input.expiresAt !== undefined && input.expiresAt !== null ? Number(input.expiresAt) : null;
    if (expiresAt !== null && (!Number.isFinite(expiresAt) || expiresAt <= now)) {
      throw invalid('授权过期时间必须晚于当前时间。');
    }

    // P0-2：敏感空间严格仅老板可授，且禁止部门/全公司批量授权
    if (space.is_sensitive === 1) {
      if (actorUser.role !== 'boss') throw forbidden('敏感 NAS 空间仅允许老板授权。');
      if (subjectType !== 'user' && subjectType !== 'agent') {
        throw forbidden('敏感 NAS 空间禁止按部门或全公司批量授权，必须逐人及对应岗位 Agent 单独授权。');
      }
    }

    // 校验主体存在性与 P0-2 防 sysadmin 自授/授总大脑
    if (subjectType === 'user') {
      const targetUser = this.policy.getUser(subjectId);
      if (!targetUser) throw notFound('目标员工不存在。');
      if (actorUser.role === 'sysadmin' && (targetUser.id === actorUser.id || targetUser.role === 'sysadmin')) {
        throw forbidden('系统管理员不可给自己或其他管理员授予 NAS 业务内容权限（须由老板签发）。');
      }
    } else if (subjectType === 'department') {
      if (!this.policy.getDepartment(subjectId)) throw notFound('目标部门不存在。');
    } else if (subjectType === 'agent') {
      const targetAgent = this.policy.getAgent(subjectId);
      if (!targetAgent) throw notFound('目标 Agent 不存在。');
      if (targetAgent.is_brain === 1 && actorUser.role !== 'boss') {
        throw forbidden('仅老板可为总大脑授予 NAS 空间权限。');
      }
      const agOwner = this.policy.getUser(targetAgent.user_id);
      if (actorUser.role === 'sysadmin' && agOwner && (agOwner.id === actorUser.id || agOwner.role === 'sysadmin')) {
        throw forbidden('系统管理员不可给本人或其他管理员名下的 Agent 授予 NAS 权限。');
      }
    }

    const reason = String(input.reason ?? '').trim().slice(0, 240);

    const grantId = this.db.transaction(() => {
      // P1-2：若同主体已有未撤销记录（含已自然过期记录），先归档旧行再插入，彻底杜绝 UNIQUE 冲突并保留完整审计链
      const existing = this.db
        .prepare(
          'SELECT id, access_level, expires_at FROM nas_access_grants WHERE space_id = ? AND subject_type = ? AND subject_id = ? AND revoked_at IS NULL',
        )
        .get(space.id, subjectType, subjectId) as { id: number; access_level: string; expires_at: number | null } | undefined;
      if (existing) {
        this.db.prepare('UPDATE nas_access_grants SET revoked_at = ? WHERE id = ?').run(now, existing.id);
      }
      const res = this.db
        .prepare(
          `INSERT INTO nas_access_grants(space_id, subject_type, subject_id, access_level, expires_at, reason, created_by_user_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(space.id, subjectType, subjectId, accessLevel, expiresAt, reason, actorUser.id, now);
      const id = Number(res.lastInsertRowid);
      const subjName = this.resolveSubjectName(subjectType, subjectId);
      this.audit.record({
        actor: userRowToActor(actorUser),
        action: 'nas.grant.create',
        targetType: 'nas_access_grant',
        targetId: id,
        departmentId: space.department_id,
        nasSpaceId: space.id,
        before: existing ?? undefined,
        after: { spaceId: space.id, spaceName: space.name, subjectType, subjectId, subjName, accessLevel, expiresAt, reason },
        detail: `授予「${subjName}」访问 NAS 空间「${space.name}」（${accessLevel === 'rw' ? '读写' : '只读'}${expiresAt ? `，有效期至 ${new Date(expiresAt).toISOString()}` : '，长期'}）`,
        ctx,
      });
      return id;
    })();

    if (!opts?.skipEmit) {
      this.audit.emitChanged({ actorUserId: actorUser.id, departmentId: space.department_id, nasSpaceId: space.id });
      this.notifier.emit({ type: 'authz_changed' });
      this.notifier.emit({ type: 'nas', spaceId: space.id });
    }

    const row = this.db.prepare('SELECT * FROM nas_access_grants WHERE id = ?').get(grantId) as NasGrantRow;
    return {
      id: row.id,
      spaceId: row.space_id,
      subjectType: row.subject_type,
      subjectId: row.subject_id,
      subjectName: this.resolveSubjectName(row.subject_type, row.subject_id),
      accessLevel: row.access_level,
      expiresAt: row.expires_at,
      expired: false,
      reason: row.reason,
      createdByUserId: row.created_by_user_id,
      createdByName: actorUser.display_name,
      createdAt: row.created_at,
      revokedAt: row.revoked_at,
    };
  }

  revokeGrant(actorUser: UserRow, grantId: number, ctx?: AuditContext, opts?: { skipEmit?: boolean }): { ok: true } {
    const row = this.db.prepare('SELECT * FROM nas_access_grants WHERE id = ?').get(grantId) as NasGrantRow | undefined;
    if (!row) throw notFound('NAS 授权记录不存在。');
    const space = this.getSpace(row.space_id);
    if (!space) throw notFound('所属 NAS 空间不存在。');
    if (!this.canUserManageSpace(actorUser, space)) {
      throw forbidden('无权撤销该 NAS 空间的授权记录。');
    }
    if (row.revoked_at !== null) return { ok: true };

    const now = this.clock.now();
    this.db.transaction(() => {
      this.db.prepare('UPDATE nas_access_grants SET revoked_at = ? WHERE id = ?').run(now, grantId);
      const subjName = this.resolveSubjectName(row.subject_type, row.subject_id);
      this.audit.record({
        actor: userRowToActor(actorUser),
        action: 'nas.grant.revoke',
        targetType: 'nas_access_grant',
        targetId: grantId,
        departmentId: space.department_id,
        nasSpaceId: space.id,
        before: { spaceId: space.id, subjectType: row.subject_type, subjectId: row.subject_id, accessLevel: row.access_level },
        detail: `撤销「${subjName}」对 NAS 空间「${space.name}」的${row.access_level === 'rw' ? '读写' : '只读'}授权`,
        ctx,
      });
    })();

    if (!opts?.skipEmit) {
      this.audit.emitChanged({ actorUserId: actorUser.id, departmentId: space.department_id, nasSpaceId: space.id });
      this.notifier.emit({ type: 'authz_changed' });
      this.notifier.emit({ type: 'nas', spaceId: space.id });
    }
    return { ok: true };
  }

  listDenies(actorUser: UserRow, spaceId: number): NasAccessDenyDto[] {
    const space = this.getSpace(spaceId);
    if (!space) throw nasNotFound('NAS 空间不存在或无权访问。');
    if (!this.canUserManageSpace(actorUser, space)) {
      if (space.is_sensitive === 1) throw nasNotFound('NAS 空间不存在或无权访问。');
      throw forbidden('无权查看该 NAS 空间的拒绝名单。');
    }
    const rows = this.db
      .prepare('SELECT * FROM nas_access_denies WHERE space_id = ? ORDER BY lifted_at IS NOT NULL, id DESC')
      .all(spaceId) as NasDenyRow[];
    return rows.map((d) => ({
      id: d.id,
      spaceId: d.space_id,
      subjectType: d.subject_type,
      subjectId: d.subject_id,
      subjectName: this.resolveSubjectName(d.subject_type, d.subject_id),
      reason: d.reason,
      createdByUserId: d.created_by_user_id,
      createdByName: d.created_by_user_id ? this.policy.getUser(d.created_by_user_id)?.display_name ?? null : null,
      createdAt: d.created_at,
      liftedAt: d.lifted_at,
    }));
  }

  createDeny(
    actorUser: UserRow,
    input: { spaceId: number; subjectType: NasDenySubjectType; subjectId: number; reason?: string },
  ): NasAccessDenyDto {
    const space = this.getSpace(input.spaceId);
    if (!space) throw notFound('NAS 空间不存在。');
    if (!this.canUserManageSpace(actorUser, space)) {
      throw forbidden('无权管理该 NAS 空间的拒绝名单。');
    }
    if (input.subjectType !== 'user' && input.subjectType !== 'agent') {
      throw invalid('拒绝主体仅支持 user 或 agent。');
    }

    // P0-2：严禁将老板或总大脑加入拒绝名单
    if (input.subjectType === 'user') {
      const targetUser = this.policy.getUser(input.subjectId);
      if (!targetUser) throw notFound('目标员工不存在。');
      if (targetUser.role === 'boss') throw forbidden('禁止将老板账号加入 NAS 拒绝名单。');
    } else {
      const targetAgent = this.policy.getAgent(input.subjectId);
      if (!targetAgent) throw notFound('目标 Agent 不存在。');
      if (targetAgent.is_brain === 1) throw forbidden('禁止将总大脑加入 NAS 拒绝名单。');
    }

    const now = this.clock.now();
    const reason = String(input.reason ?? '').trim().slice(0, 240);
    const denyId = this.db.transaction(() => {
      const existing = this.db
        .prepare(
          'SELECT id FROM nas_access_denies WHERE space_id = ? AND subject_type = ? AND subject_id = ? AND lifted_at IS NULL',
        )
        .get(space.id, input.subjectType, input.subjectId) as { id: number } | undefined;
      if (existing) return existing.id;

      const res = this.db
        .prepare(
          `INSERT INTO nas_access_denies(space_id, subject_type, subject_id, reason, created_by_user_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(space.id, input.subjectType, input.subjectId, reason, actorUser.id, now);
      const id = Number(res.lastInsertRowid);
      const subjName = this.resolveSubjectName(input.subjectType, input.subjectId);
      this.audit.record({
        actor: userRowToActor(actorUser),
        action: 'nas.deny.create',
        targetType: 'nas_access_deny',
        targetId: id,
        departmentId: space.department_id,
        nasSpaceId: space.id,
        after: { spaceId: space.id, subjectType: input.subjectType, subjectId: input.subjectId, reason },
        detail: `将「${subjName}」加入 NAS 空间「${space.name}」拒绝名单${reason ? `（原因：${reason}）` : ''}`,
      });
      return id;
    })();

    this.audit.emitChanged({ actorUserId: actorUser.id, departmentId: space.department_id, nasSpaceId: space.id });
    this.notifier.emit({ type: 'authz_changed' });
    this.notifier.emit({ type: 'nas', spaceId: space.id });
    const row = this.db.prepare('SELECT * FROM nas_access_denies WHERE id = ?').get(denyId) as NasDenyRow;
    return {
      id: row.id,
      spaceId: row.space_id,
      subjectType: row.subject_type,
      subjectId: row.subject_id,
      subjectName: this.resolveSubjectName(row.subject_type, row.subject_id),
      reason: row.reason,
      createdByUserId: row.created_by_user_id,
      createdByName: actorUser.display_name,
      createdAt: row.created_at,
      liftedAt: row.lifted_at,
    };
  }

  liftDeny(actorUser: UserRow, denyId: number): { ok: true } {
    const row = this.db.prepare('SELECT * FROM nas_access_denies WHERE id = ?').get(denyId) as NasDenyRow | undefined;
    if (!row) throw notFound('拒绝记录不存在。');
    const space = this.getSpace(row.space_id);
    if (!space) throw notFound('所属 NAS 空间不存在。');
    if (!this.canUserManageSpace(actorUser, space)) {
      throw forbidden('无权解除该 NAS 空间的拒绝记录。');
    }
    if (row.lifted_at !== null) return { ok: true };

    const now = this.clock.now();
    this.db.transaction(() => {
      this.db.prepare('UPDATE nas_access_denies SET lifted_at = ? WHERE id = ?').run(now, denyId);
      const subjName = this.resolveSubjectName(row.subject_type, row.subject_id);
      this.audit.record({
        actor: userRowToActor(actorUser),
        action: 'nas.deny.lift',
        targetType: 'nas_access_deny',
        targetId: denyId,
        departmentId: space.department_id,
        nasSpaceId: space.id,
        detail: `解除「${subjName}」对 NAS 空间「${space.name}」的拒绝限制`,
      });
    })();

    this.audit.emitChanged({ actorUserId: actorUser.id, departmentId: space.department_id, nasSpaceId: space.id });
    this.notifier.emit({ type: 'authz_changed' });
    this.notifier.emit({ type: 'nas', spaceId: space.id });
    return { ok: true };
  }

  // =========================================================================
  // 数据面文件操作（全异步 fs.promises，网页端与 MCP 共享）
  // =========================================================================

  private assertAuthorizedActor(
    principal: { kind: 'user'; user: UserRow } | { kind: 'mcp'; actor: McpActor },
    space: NasSpaceRow,
    requireWrite: boolean,
  ): NasAccessDecision {
    const dec =
      principal.kind === 'user'
        ? this.evaluateUserNasAccess(principal.user, space)
        : this.evaluateAgentNasAccess(principal.actor, space, { requireWrite });
    if (!dec.allowed || !dec.level) {
      if (space.is_sensitive === 1) throw nasNotFound('NAS 空间不存在或无权访问。');
      throw forbidden(dec.reason ?? '无权访问该 NAS 空间。');
    }
    if (requireWrite && dec.level !== 'rw') {
      throw forbidden(dec.reason ?? '您对该 NAS 空间仅有只读权限，禁止修改或上传。');
    }
    return dec;
  }

  private toAuditActor(principal: { kind: 'user'; user: UserRow } | { kind: 'mcp'; actor: McpActor }): Actor {
    if (principal.kind === 'user') return userRowToActor(principal.user);
    if (principal.actor.kind === 'agent') return principal.actor;
    throw unauthorized('无效主体');
  }

  async listFiles(
    principal: { kind: 'user'; user: UserRow } | { kind: 'mcp'; actor: McpActor },
    spaceIdOrSlug: number | string,
    rawRelPath?: string,
  ): Promise<{ space: NasSpaceRow; currentPath: string; entries: NasFileEntryDto[]; decision: NasAccessDecision }> {
    const space = this.resolveSpaceByIdOrSlug(spaceIdOrSlug);
    if (!space) throw nasNotFound('NAS 空间不存在或无权访问。');
    const decision = this.assertAuthorizedActor(principal, space, false);
    const { spaceRootReal } = await this.resolveActiveSpaceRoot(space);
    const { relPath, absPath } = await this.resolveSafePathInSpace(space, spaceRootReal, rawRelPath, { allowRoot: true });

    const dirStat = await fsp.lstat(absPath);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw invalid('目标路径不是目录。');
    }

    const dirents = await fsp.readdir(absPath, { withFileTypes: true });
    const entries: NasFileEntryDto[] = [];
    for (const d of dirents) {
      // P0-6：直接跳过所有符号链接，杜绝悬空软链 500 崩溃与卷外信息泄露
      if (d.isSymbolicLink()) continue;
      if (isIgnoredEntryName(d.name)) continue;
      const fullChild = path.join(absPath, d.name);
      let st: fs.Stats;
      try {
        st = await fsp.lstat(fullChild);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      const childRel = relPath ? `${relPath}/${d.name}` : d.name;
      const isDir = st.isDirectory();
      entries.push({
        name: d.name,
        relativePath: childRel,
        kind: isDir ? 'dir' : 'file',
        sizeBytes: isDir ? 0 : st.size,
        mtimeMs: Math.round(st.mtimeMs),
        extension: isDir ? '' : path.extname(d.name).toLowerCase(),
        previewKind: isDir ? 'none' : classifyPreviewKind(d.name),
      });
    }

    entries.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
      return a.name.localeCompare(b.name, 'zh-CN');
    });

    return { space, currentPath: relPath, entries, decision };
  }

  async listFilesForUserDto(user: UserRow, spaceId: number, rawRelPath?: string): Promise<NasDirListingDto> {
    const { space, currentPath, entries } = await this.listFiles({ kind: 'user', user }, spaceId, rawRelPath);
    return {
      space: await this.hydrateSpace(space, user),
      currentPath,
      entries,
      maxUploadBytes: this.config.nasMaxUploadBytes,
    };
  }

  /** 受控文本读取（供网页文本预览与 Agent MCP nas_read_file 复用，严禁读取二进制或超大文件） */
  async readTextFile(
    principal: { kind: 'user'; user: UserRow } | { kind: 'mcp'; actor: McpActor },
    spaceIdOrSlug: number | string,
    rawRelPath: string,
    opts?: { maxBytes?: number },
  ): Promise<
    | { kind: 'text'; preview: NasTextPreviewDto }
    | { kind: 'binary'; name: string; relativePath: string; sizeBytes: number; extension: string }
  > {
    const space = this.resolveSpaceByIdOrSlug(spaceIdOrSlug);
    if (!space) throw nasNotFound('NAS 空间不存在或无权访问。');
    this.assertAuthorizedActor(principal, space, false);
    const { spaceRootReal } = await this.resolveActiveSpaceRoot(space);
    const { relPath, absPath } = await this.resolveSafePathInSpace(space, spaceRootReal, rawRelPath, { allowRoot: false });

    const maxBytes = opts?.maxBytes ?? this.config.nasMaxAgentReadBytes;
    const ext = path.extname(absPath).toLowerCase();
    const name = path.basename(absPath);

    // 使用 O_NOFOLLOW 防止检查后被替换为软链（TOCTOU）
    const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
    let fh: fsp.FileHandle;
    try {
      fh = await fsp.open(absPath, openFlags);
    } catch (e: unknown) {
      if (e && typeof e === 'object' && 'code' in e && (e as { code?: string }).code === 'ELOOP') {
        throw forbidden('禁止读取符号链接文件。');
      }
      throw e;
    }

    try {
      const st = await fh.stat();
      if (!st.isFile()) throw invalid('目标不是普通文件。');

      if (BINARY_EXTENSIONS.has(ext)) {
        return { kind: 'binary', name, relativePath: relPath, sizeBytes: st.size, extension: ext };
      }

      const toRead = Math.min(st.size, maxBytes);
      const buf = Buffer.alloc(toRead);
      let offset = 0;
      while (offset < toRead) {
        const r = await fh.read(buf, offset, toRead - offset, offset);
        if (r.bytesRead === 0) break;
        offset += r.bytesRead;
      }
      const slice = buf.subarray(0, offset);
      if (bufferLooksBinary(slice)) {
        return { kind: 'binary', name, relativePath: relPath, sizeBytes: st.size, extension: ext };
      }

      if (principal.kind === 'mcp') {
        this.audit.record({
          actor: this.toAuditActor(principal),
          action: 'nas.file.read',
          targetType: 'nas_file',
          targetId: `${space.slug}:${relPath}`,
          departmentId: space.department_id,
          nasSpaceId: space.id,
          after: { spaceId: space.id, relativePath: relPath, sizeBytes: st.size, truncated: st.size > maxBytes },
          detail: `Agent 读取 NAS 文件「${space.name}/${relPath}」`,
        });
      }

      return {
        kind: 'text',
        preview: {
          kind: 'text',
          name,
          relativePath: relPath,
          sizeBytes: st.size,
          truncated: st.size > maxBytes,
          content: slice.toString('utf8'),
        },
      };
    } finally {
      await fh.close();
    }
  }

  /** P0-6：网页端安全预览解析（仅对白名单光栅图/PDF/音视频返回严格 CSP 内联流；DOCX/XLSX 返回零 HTML 纯结构化 JSON；.svg/.html/.xml 一律走 JSON 文本预览防 XSS） */
  async resolvePreviewForUser(
    user: UserRow,
    spaceId: number,
    rawRelPath: string,
  ): Promise<
    | { mode: 'image'; realFile: string; mime: string; name: string }
    | { mode: 'pdf'; realFile: string; mime: 'application/pdf'; name: string }
    | { mode: 'video'; realFile: string; mime: string; name: string }
    | { mode: 'audio'; realFile: string; mime: string; name: string }
    | { mode: 'docx'; preview: NasDocxPreviewDto }
    | { mode: 'xlsx'; preview: NasXlsxPreviewDto }
    | { mode: 'text'; preview: NasTextPreviewDto }
    | { mode: 'binary'; name: string; relativePath: string; sizeBytes: number; extension: string }
  > {
    const space = this.getSpace(spaceId);
    if (!space) throw nasNotFound('NAS 空间不存在或无权访问。');
    this.assertAuthorizedActor({ kind: 'user', user }, space, false);
    const { spaceRootReal } = await this.resolveActiveSpaceRoot(space);
    const { relPath, absPath } = await this.resolveSafePathInSpace(space, spaceRootReal, rawRelPath, { allowRoot: false });
    const st = await fsp.lstat(absPath);
    if (st.isSymbolicLink() || !st.isFile()) throw invalid('目标不是可预览的普通文件。');

    const ext = path.extname(absPath).toLowerCase();
    const name = path.basename(absPath);
    if (ext in RASTER_IMAGE_MIME) {
      return { mode: 'image', realFile: absPath, mime: RASTER_IMAGE_MIME[ext], name };
    }
    if (ext === '.pdf') {
      return { mode: 'pdf', realFile: absPath, mime: 'application/pdf', name };
    }
    if (ext in VIDEO_MIME) {
      return { mode: 'video', realFile: absPath, mime: VIDEO_MIME[ext], name };
    }
    if (ext in AUDIO_MIME) {
      return { mode: 'audio', realFile: absPath, mime: AUDIO_MIME[ext], name };
    }
    if (ext === '.docx') {
      const parsed = await parseDocxPreview(absPath, name, relPath);
      if (parsed.kind === 'docx') return { mode: 'docx', preview: parsed.preview };
      return { mode: 'binary', name, relativePath: relPath, sizeBytes: parsed.sizeBytes, extension: ext };
    }
    if (ext === '.xlsx') {
      const parsed = await parseXlsxPreview(absPath, name, relPath);
      if (parsed.kind === 'xlsx') return { mode: 'xlsx', preview: parsed.preview };
      return { mode: 'binary', name, relativePath: relPath, sizeBytes: parsed.sizeBytes, extension: ext };
    }
    const textRes = await this.readTextFile({ kind: 'user', user }, spaceId, relPath, {
      maxBytes: this.config.nasMaxAgentReadBytes,
    });
    if (textRes.kind === 'text') return { mode: 'text', preview: textRes.preview };
    return { mode: 'binary', ...textRes };
  }

  /** 网页端受控下载解析（配合 res.download 支持 Range/206） */
  async resolveDownloadForUser(
    user: UserRow,
    spaceId: number,
    rawRelPath: string,
  ): Promise<{ realFile: string; filename: string; space: NasSpaceRow }> {
    const space = this.getSpace(spaceId);
    if (!space) throw nasNotFound('NAS 空间不存在或无权访问。');
    this.assertAuthorizedActor({ kind: 'user', user }, space, false);
    const { spaceRootReal } = await this.resolveActiveSpaceRoot(space);
    const { relPath, absPath } = await this.resolveSafePathInSpace(space, spaceRootReal, rawRelPath, { allowRoot: false });
    const st = await fsp.lstat(absPath);
    if (st.isSymbolicLink() || !st.isFile()) throw invalid('目标不是可下载的普通文件。');
    this.audit.record({
      actor: userRowToActor(user),
      action: 'nas.file.download',
      targetType: 'nas_file',
      targetId: `${space.slug}:${relPath}`,
      departmentId: space.department_id,
      nasSpaceId: space.id,
      after: { spaceId: space.id, relativePath: relPath, sizeBytes: st.size },
      detail: `下载 NAS 文件「${space.name}/${relPath}」（${st.size} 字节）`,
    });
    return { realFile: absPath, filename: path.basename(absPath), space };
  }

  /** 受控写入文本文件（供 Agent MCP nas_write_file 使用；P1-4 禁覆写二进制或超 1MB 文件，同目录独占临时文件原子替换） */
  async writeTextFile(
    principal: { kind: 'user'; user: UserRow } | { kind: 'mcp'; actor: McpActor },
    spaceIdOrSlug: number | string,
    rawRelPath: string,
    content: string,
    opts?: { maxBytes?: number },
  ): Promise<{ relativePath: string; sizeBytes: number; overwritten: boolean }> {
    const space = this.resolveSpaceByIdOrSlug(spaceIdOrSlug);
    if (!space) throw nasNotFound('NAS 空间不存在或无权访问。');
    this.assertAuthorizedActor(principal, space, true);
    const { spaceRootReal } = await this.resolveActiveSpaceRoot(space);
    const { relPath, absPath, parentReal } = await this.resolveSafePathInSpace(space, spaceRootReal, rawRelPath, {
      allowRoot: false,
      forCreate: true,
    });

    const maxBytes = opts?.maxBytes ?? this.config.nasMaxAgentWriteBytes;
    const buf = Buffer.from(String(content ?? ''), 'utf8');
    if (buf.length > maxBytes) {
      throw invalid(`写入内容体积 ${buf.length} 字节超过单次写入上限（${Math.round(maxBytes / 1024)} KB）。`);
    }

    const ext = path.extname(absPath).toLowerCase();
    if (BINARY_EXTENSIONS.has(ext)) {
      throw forbidden(`禁止使用文本写入工具创建或覆盖二进制格式文件（${ext}）。`);
    }

    let overwritten = false;
    const existing = await fsp.lstat(absPath).catch(() => null);
    if (existing) {
      if (existing.isSymbolicLink() || !existing.isFile()) {
        throw forbidden('目标已存在且为目录或符号链接，禁止覆盖。');
      }
      if (existing.size > maxBytes) {
        throw forbidden(`目标既有文件超过 ${Math.round(maxBytes / 1024)} KB，禁止由文本工具覆盖。`);
      }
      // 读取前 4KB 确认非二进制资产
      const fh = await fsp.open(absPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      try {
        const probe = Buffer.alloc(Math.min(existing.size, 4096));
        const r = await fh.read(probe, 0, probe.length, 0);
        if (bufferLooksBinary(probe.subarray(0, r.bytesRead))) {
          throw forbidden('目标既有文件为二进制内容，禁止由文本写入工具覆盖。');
        }
      } finally {
        await fh.close();
      }
      overwritten = true;
    }

    // 同目录独占临时文件原子替换（P0-6：防 EXDEV 与半写）
    const tmpPath = path.join(parentReal, `${UPLOAD_TMP_PREFIX}${crypto.randomBytes(8).toString('hex')}.part`);
    try {
      await fsp.writeFile(tmpPath, buf, { flag: 'wx', mode: 0o644 });
      // 提交前复核父目录与目标非软链
      const verifiedParent = await fsp.realpath(parentReal);
      if (!isWithinOrEqual(verifiedParent, spaceRootReal)) throw forbidden('父目录校验越界。');
      const postTarget = await fsp.lstat(absPath).catch(() => null);
      if (postTarget && postTarget.isSymbolicLink()) throw forbidden('目标已被替换为符号链接，已终止写入。');
      await fsp.rename(tmpPath, absPath);
    } catch (e) {
      await fsp.unlink(tmpPath).catch(() => {});
      throw e;
    }

    const auditActor = this.toAuditActor(principal);
    this.audit.record({
      actor: auditActor,
      action: 'nas.file.write',
      targetType: 'nas_file',
      targetId: `${space.slug}:${relPath}`,
      departmentId: space.department_id,
      nasSpaceId: space.id,
      after: { spaceId: space.id, relativePath: relPath, sizeBytes: buf.length, overwritten },
      detail: `${overwritten ? '覆盖写入' : '新建写入'} NAS 文件「${space.name}/${relPath}」（${buf.length} 字节）`,
    });
    this.audit.emitChanged({
      actorUserId: principal.kind === 'user' ? principal.user.id : principal.actor.kind === 'agent' ? principal.actor.ownerUserId : null,
      departmentId: space.department_id,
      nasSpaceId: space.id,
    });
    return { relativePath: relPath, sizeBytes: buf.length, overwritten };
  }

  /** P0-6 / P2-2：同卷独占临时文件流式上传，超限立即销毁流、删除 .part 并抛 413 */
  async saveUploadedStream(
    user: UserRow,
    spaceId: number,
    dirRel: string | undefined,
    fileName: string,
    stream: Readable,
  ): Promise<{ relativePath: string; sizeBytes: number }> {
    const space = this.getSpace(spaceId);
    if (!space) throw nasNotFound('NAS 空间不存在或无权访问。');
    this.assertAuthorizedActor({ kind: 'user', user }, space, true);
    const { spaceRootReal } = await this.resolveActiveSpaceRoot(space);

    const cleanDir = normalizeNasRelativePath(dirRel, { allowEmpty: true });
    const cleanName = normalizeNasRelativePath(fileName, { allowEmpty: false });
    if (cleanName.includes('/')) throw invalid('上传文件名不能包含路径分隔符。');
    const relTarget = cleanDir ? `${cleanDir}/${cleanName}` : cleanName;

    const { absPath, parentReal } = await this.resolveSafePathInSpace(space, spaceRootReal, relTarget, {
      allowRoot: false,
      forCreate: true,
    });

    const existing = await fsp.lstat(absPath).catch(() => null);
    if (existing && (existing.isSymbolicLink() || existing.isDirectory())) {
      throw forbidden('目标路径已存在同名目录或符号链接，禁止覆盖。');
    }

    const tmpPath = path.join(parentReal, `${UPLOAD_TMP_PREFIX}${crypto.randomBytes(8).toString('hex')}.part`);
    const maxBytes = this.config.nasMaxUploadBytes;
    let totalBytes = 0;

    const ws = fs.createWriteStream(tmpPath, { flags: 'wx', mode: 0o644 });
    try {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const fail = (err: Error) => {
          if (settled) return;
          settled = true;
          stream.unpipe?.(ws);
          ws.destroy();
          reject(err);
        };

        stream.on('data', (chunk: Buffer) => {
          totalBytes += chunk.length;
          if (totalBytes > maxBytes) {
            const err = payloadTooLarge(`文件体积超出单文件上传上限（${Math.round(maxBytes / 1024 / 1024)} MB）。`);
            stream.pause();
            fail(err);
          }
        });
        stream.on('aborted', () => fail(invalid('上传连接已中断。')));
        stream.on('close', () => {
          if (!settled && !(stream as { complete?: boolean }).complete) {
            fail(invalid('上传连接已提前关闭。'));
          }
        });
        stream.on('error', (err) => fail(err));
        ws.on('error', (err) => fail(err));
        ws.on('finish', () => {
          if (!settled) {
            settled = true;
            resolve();
          }
        });
        stream.pipe(ws);
      });

      const verifiedParent = await fsp.realpath(parentReal);
      if (!isWithinOrEqual(verifiedParent, spaceRootReal)) throw forbidden('父目录校验越界。');
      const postTarget = await fsp.lstat(absPath).catch(() => null);
      if (postTarget && (postTarget.isSymbolicLink() || postTarget.isDirectory())) {
        throw forbidden('目标已被替换为非法对象。');
      }
      await fsp.rename(tmpPath, absPath);
    } catch (e) {
      // P1-2：等待写流底层 fd 关闭后再删除 .part，避免 SMB/Windows EBUSY 或首包 413 残留临时文件
      if (!ws.closed) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 1500);
          ws.once('close', () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
      await fsp.unlink(tmpPath).catch(() => {});
      throw e;
    }

    this.audit.record({
      actor: userRowToActor(user),
      action: 'nas.file.upload',
      targetType: 'nas_file',
      targetId: `${space.slug}:${relTarget}`,
      departmentId: space.department_id,
      nasSpaceId: space.id,
      after: { spaceId: space.id, relativePath: relTarget, sizeBytes: totalBytes },
      detail: `上传文件至 NAS 空间「${space.name}/${relTarget}」（${totalBytes} 字节）`,
    });
    this.audit.emitChanged({ actorUserId: user.id, departmentId: space.department_id, nasSpaceId: space.id });
    return { relativePath: relTarget, sizeBytes: totalBytes };
  }

  // =========================================================================
  // 大文件分片断点续传（支持 2GB–50GB 内网设计/视频文件，零 DB Schema 变更）
  // =========================================================================

  /** 惰性清理超过 TTL 且非写入中的过期上传会话并移除残留 .part 文件 */
  private async cleanupExpiredUploadSessions(): Promise<void> {
    const now = this.clock.now();
    const expired: ChunkedUploadSession[] = [];
    for (const s of this.uploadSessions.values()) {
      if (!s.busy && s.expiresAt <= now) {
        expired.push(s);
      }
    }
    for (const s of expired) {
      this.uploadSessions.delete(s.uploadId);
      await fsp.unlink(s.tmpPath).catch(() => {});
    }
  }

  /** 获取并强校验分片上传会话归属（严禁跨用户或跨空间劫持会话） */
  private requireOwnedUploadSession(user: UserRow, spaceId: number, uploadId: string): ChunkedUploadSession {
    const id = String(uploadId ?? '').trim().toLowerCase();
    if (!UPLOAD_ID_RE.test(id)) {
      throw nasNotFound('上传会话不存在或已过期，请重新发起上传。');
    }
    const session = this.uploadSessions.get(id);
    if (!session || session.userId !== user.id || session.spaceId !== spaceId) {
      throw nasNotFound('上传会话不存在或已过期，请重新发起上传。');
    }
    if (session.expiresAt <= this.clock.now() && !session.busy) {
      this.uploadSessions.delete(session.uploadId);
      void fsp.unlink(session.tmpPath).catch(() => {});
      throw nasNotFound('上传会话已过期，请重新发起上传。');
    }
    return session;
  }

  /** 初始化或恢复分片上传会话（同用户/空间/目标路径/总大小/修改时间一致且 .part 完整时自动续传） */
  async initChunkedUpload(
    user: UserRow,
    spaceId: number,
    input: { dir?: string; name: string; totalSize: number; lastModified?: number | null; chunkSize?: number },
  ): Promise<NasUploadInitResponseDto> {
    await this.cleanupExpiredUploadSessions();

    const space = this.getSpace(spaceId);
    if (!space) throw nasNotFound('NAS 空间不存在或无权访问。');
    this.assertAuthorizedActor({ kind: 'user', user }, space, true);
    const { spaceRootReal } = await this.resolveActiveSpaceRoot(space);

    const totalSize = Number(input.totalSize);
    if (!Number.isSafeInteger(totalSize) || totalSize < 0) {
      throw invalid('文件总大小 totalSize 必须为非负整数。');
    }
    if (totalSize > this.config.nasMaxUploadBytes) {
      throw payloadTooLarge(
        `文件体积超出单文件上传上限（${Math.round(this.config.nasMaxUploadBytes / 1024 / 1024)} MB）。`,
      );
    }

    const reqChunk = input.chunkSize !== undefined && input.chunkSize !== null ? Number(input.chunkSize) : DEFAULT_CHUNK_BYTES;
    if (!Number.isSafeInteger(reqChunk) || reqChunk < MIN_CHUNK_BYTES || reqChunk > MAX_CHUNK_BYTES) {
      throw invalid(`分片大小 chunkSize 必须在 ${MIN_CHUNK_BYTES / 1024} KB 至 ${MAX_CHUNK_BYTES / 1024 / 1024} MB 之间。`);
    }

    const lastModified =
      input.lastModified !== undefined && input.lastModified !== null && Number.isFinite(Number(input.lastModified)) && Number(input.lastModified) >= 0
        ? Math.floor(Number(input.lastModified))
        : null;

    const cleanDir = normalizeNasRelativePath(input.dir, { allowEmpty: true });
    const cleanName = normalizeNasRelativePath(input.name, { allowEmpty: false });
    if (cleanName.includes('/')) throw invalid('上传文件名不能包含路径分隔符。');
    const relTarget = cleanDir ? `${cleanDir}/${cleanName}` : cleanName;

    const { absPath, parentReal } = await this.resolveSafePathInSpace(space, spaceRootReal, relTarget, {
      allowRoot: false,
      forCreate: true,
    });
    const existing = await fsp.lstat(absPath).catch(() => null);
    if (existing && (existing.isSymbolicLink() || existing.isDirectory())) {
      throw forbidden('目标路径已存在同名目录或符号链接，禁止覆盖。');
    }

    const now = this.clock.now();
    const relTargetKey = normPathKey(relTarget);

    // 遍历当前用户同空间同目标路径的历史会话：匹配同版本则同步加锁核验断点续传，不同版本则清理旧 .part
    const sameTargetSessions: ChunkedUploadSession[] = [];
    for (const s of this.uploadSessions.values()) {
      if (s.userId === user.id && s.spaceId === space.id && normPathKey(s.relTarget) === relTargetKey) {
        sameTargetSessions.push(s);
      }
    }
    for (const s of sameTargetSessions) {
      const canMatchResume =
        lastModified !== null && s.totalSize === totalSize && s.lastModified === lastModified && s.parentReal === parentReal;
      if (canMatchResume) {
        if (s.busy || s.aborted) {
          throw conflict('该文件正在上传中，请稍候或先取消当前上传后再续传。');
        }
        // 在任何 await 之前同步加锁，杜绝续传 lstat 窗口与 chunk/abort 竞态
        s.busy = true;
        let partStat: fs.Stats | null = null;
        try {
          partStat = await fsp.lstat(s.tmpPath).catch(() => null);
          if (
            !s.aborted &&
            this.uploadSessions.get(s.uploadId) === s &&
            partStat &&
            !partStat.isSymbolicLink() &&
            partStat.isFile() &&
            partStat.size === s.uploadedBytes
          ) {
            s.updatedAt = now;
            s.expiresAt = now + UPLOAD_SESSION_TTL_MS;
            return {
              uploadId: s.uploadId,
              spaceId: s.spaceId,
              relativePath: s.relTarget,
              totalSize: s.totalSize,
              chunkSize: s.chunkSize,
              uploadedBytes: s.uploadedBytes,
              resumed: s.uploadedBytes > 0,
              expiresAt: s.expiresAt,
            };
          }
          // 磁盘 .part 缺失或不一致则作废旧会话并清理
          if (!s.aborted) {
            this.uploadSessions.delete(s.uploadId);
            await fsp.unlink(s.tmpPath).catch(() => {});
          }
        } finally {
          s.busy = false;
        }
      } else if (!s.busy && !s.aborted) {
        // 同用户上传同路径新版本（或未传 lastModified）时，顺手清理旧未完成会话释放配额与磁盘
        this.uploadSessions.delete(s.uploadId);
        await fsp.unlink(s.tmpPath).catch(() => {});
      }
    }

    // 同步校验并原子预占单用户/全局活跃会话配额，彻底封死并发 init 绕过限制
    let userCount = 0;
    for (const s of this.uploadSessions.values()) {
      if (s.userId === user.id) userCount += 1;
    }
    const pendingUser = this.pendingInitByUser.get(user.id) ?? 0;
    if (
      userCount + pendingUser >= MAX_UPLOAD_SESSIONS_PER_USER ||
      this.uploadSessions.size + this.pendingInitGlobal >= MAX_UPLOAD_SESSIONS_GLOBAL
    ) {
      throw conflict('当前未完成的分片上传任务过多，请先完成或取消现有上传。');
    }

    this.pendingInitByUser.set(user.id, pendingUser + 1);
    this.pendingInitGlobal += 1;
    const uploadId = crypto.randomBytes(16).toString('hex');
    const tmpPath = path.join(parentReal, `${UPLOAD_TMP_PREFIX}${uploadId}.part`);
    try {
      // 使用 O_CREAT | O_EXCL | O_NOFOLLOW 独占创建临时文件，杜绝软链覆写与竞态
      const createFlags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
      const fh = await fsp.open(tmpPath, createFlags, 0o644);
      await fh.close();

      const session: ChunkedUploadSession = {
        uploadId,
        userId: user.id,
        spaceId: space.id,
        relTarget,
        absPath,
        parentReal,
        tmpPath,
        totalSize,
        chunkSize: reqChunk,
        uploadedBytes: 0,
        lastModified,
        busy: false,
        aborted: false,
        activeStream: null,
        createdAt: now,
        updatedAt: now,
        expiresAt: now + UPLOAD_SESSION_TTL_MS,
      };
      this.uploadSessions.set(uploadId, session);

      return {
        uploadId,
        spaceId: space.id,
        relativePath: relTarget,
        totalSize,
        chunkSize: reqChunk,
        uploadedBytes: 0,
        resumed: false,
        expiresAt: session.expiresAt,
      };
    } catch (e) {
      await fsp.unlink(tmpPath).catch(() => {});
      throw e;
    } finally {
      const cur = (this.pendingInitByUser.get(user.id) ?? 1) - 1;
      if (cur <= 0) this.pendingInitByUser.delete(user.id);
      else this.pendingInitByUser.set(user.id, cur);
      this.pendingInitGlobal = Math.max(0, this.pendingInitGlobal - 1);
    }
  }

  /** 顺序流式追加单个分片（同步前置加锁 + 实时权限与哨兵校验 + offset 对齐与断流回滚） */
  async appendUploadChunk(
    user: UserRow,
    spaceId: number,
    uploadId: string,
    offset: number,
    stream: Readable,
  ): Promise<NasUploadChunkResponseDto> {
    const session = this.requireOwnedUploadSession(user, spaceId, uploadId);
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw invalid('分片偏移量 offset 必须为非负整数。');
    }
    if (session.busy || session.aborted) {
      throw conflict('该上传会话正在写入前一片数据或已取消，请等待单片完成后再继续。');
    }

    // 同步在第一个 await 之前加锁，彻底杜绝并发分片竞争与取消窗口竞态
    session.busy = true;
    session.activeStream = stream;
    let fh: fsp.FileHandle | null = null;
    try {
      // 每次写入分片前实时复核空间写权限与挂载卷哨兵在线状态，防止中途撤权或 SMB 脱挂
      const space = this.getSpace(spaceId);
      if (!space) throw nasNotFound('NAS 空间不存在或无权访问。');
      this.assertAuthorizedActor({ kind: 'user', user }, space, true);
      const { spaceRootReal } = await this.resolveActiveSpaceRoot(space);
      if (session.aborted) {
        throw invalid('上传已被用户取消。');
      }

      if (offset !== session.uploadedBytes) {
        throw conflict(`分片偏移量不匹配（服务端已接收 ${session.uploadedBytes} 字节，收到 offset=${offset}），请重新查询进度续传。`);
      }
      const remaining = session.totalSize - offset;
      if (remaining <= 0) {
        throw invalid('该上传会话已接收全部字节，请直接调用完成接口。');
      }
      const maxChunkAllowed = Math.min(session.chunkSize, remaining, this.config.nasMaxUploadBytes - offset);

      const verifiedParent = await fsp.realpath(session.parentReal);
      if (!isWithinOrEqual(verifiedParent, spaceRootReal)) {
        throw forbidden('目标父目录越界，已拒绝写入。');
      }
      if (session.aborted) {
        throw invalid('上传已被用户取消。');
      }

      const openFlags = fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0);
      try {
        fh = await fsp.open(session.tmpPath, openFlags);
      } catch (e: unknown) {
        if (e && typeof e === 'object' && 'code' in e && (e as { code?: string }).code === 'ELOOP') {
          throw forbidden('临时上传文件非法（符号链接），已中止写入。');
        }
        throw nasNotFound('临时上传文件已丢失，请重新发起上传。');
      }
      const st = await fh.stat();
      if (!st.isFile() || st.size !== offset) {
        throw conflict('临时上传文件大小与服务端记录不一致，请取消并重新上传。');
      }

      let chunkBytes = 0;
      let writePos = offset;
      for await (const raw of stream) {
        if (session.aborted) {
          stream.pause();
          throw invalid('上传已被用户取消。');
        }
        const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
        if (buf.length === 0) continue;
        chunkBytes += buf.length;
        if (chunkBytes > maxChunkAllowed) {
          stream.pause();
          throw payloadTooLarge('分片体积超出允许上限或文件总大小限制。');
        }
        let written = 0;
        while (written < buf.length) {
          const r = await fh.write(buf, written, buf.length - written, writePos);
          written += r.bytesWritten;
          writePos += r.bytesWritten;
        }
      }

      if (session.aborted) {
        throw invalid('上传已被用户取消。');
      }
      // 检测 HTTP 请求流是否被客户端中途提前中断
      if ('complete' in stream && (stream as { complete?: boolean }).complete === false) {
        throw invalid('分片上传连接已提前中断。');
      }
      if (chunkBytes === 0) {
        throw invalid('分片内容不能为空。');
      }

      const now = this.clock.now();
      session.uploadedBytes = offset + chunkBytes;
      session.updatedAt = now;
      session.expiresAt = now + UPLOAD_SESSION_TTL_MS;
      return {
        uploadId: session.uploadId,
        uploadedBytes: session.uploadedBytes,
        totalSize: session.totalSize,
      };
    } catch (e) {
      // 任何中断或超限均截断回滚到本片起始偏移，确保下次重试同一分片无缝衔接
      if (fh && !session.aborted) {
        await fh.truncate(offset).catch(() => {});
      }
      throw e;
    } finally {
      if (fh) {
        await fh.close().catch(() => {});
      }
      session.activeStream = null;
      session.busy = false;
      if (session.aborted) {
        await fsp.unlink(session.tmpPath).catch(() => {});
      }
    }
  }

  /** 校验全量字节一致后，将分片临时文件原子 rename 为最终文件并记录审计日志 */
  async completeChunkedUpload(
    user: UserRow,
    spaceId: number,
    uploadId: string,
  ): Promise<NasUploadCompleteResponseDto> {
    const session = this.requireOwnedUploadSession(user, spaceId, uploadId);
    if (session.busy || session.aborted) {
      throw conflict('仍有分片正在写入中或会话已取消，请稍候再完成上传。');
    }

    // 同步前置加锁，覆盖 resolveActiveSpaceRoot 等所有异步 I/O 窗口
    session.busy = true;
    let space: NasSpaceRow;
    try {
      const found = this.getSpace(spaceId);
      if (!found) throw nasNotFound('NAS 空间不存在或无权访问。');
      space = found;
      this.assertAuthorizedActor({ kind: 'user', user }, space, true);
      const { spaceRootReal } = await this.resolveActiveSpaceRoot(space);
      if (session.aborted) {
        throw invalid('上传已被用户取消。');
      }

      if (session.uploadedBytes !== session.totalSize) {
        throw invalid(`文件尚未传输完整（已接收 ${session.uploadedBytes} / ${session.totalSize} 字节）。`);
      }

      const verifiedParent = await fsp.realpath(session.parentReal);
      if (!isWithinOrEqual(verifiedParent, spaceRootReal)) {
        throw forbidden('父目录校验越界。');
      }
      const partStat = await fsp.lstat(session.tmpPath).catch(() => null);
      if (!partStat || partStat.isSymbolicLink() || !partStat.isFile()) {
        throw nasNotFound('临时上传文件丢失或非法，请重新上传。');
      }
      if (partStat.size !== session.totalSize) {
        throw invalid('磁盘临时文件大小与预期不符，请重新上传。');
      }
      const postTarget = await fsp.lstat(session.absPath).catch(() => null);
      if (postTarget && (postTarget.isSymbolicLink() || postTarget.isDirectory())) {
        throw forbidden('目标已被替换为目录或符号链接，禁止覆盖。');
      }
      if (session.aborted) {
        throw invalid('上传已被用户取消。');
      }

      await fsp.rename(session.tmpPath, session.absPath);
      this.uploadSessions.delete(session.uploadId);
    } finally {
      session.busy = false;
      if (session.aborted) {
        await fsp.unlink(session.tmpPath).catch(() => {});
      }
    }

    this.audit.record({
      actor: userRowToActor(user),
      action: 'nas.file.upload',
      targetType: 'nas_file',
      targetId: `${space.slug}:${session.relTarget}`,
      departmentId: space.department_id,
      nasSpaceId: space.id,
      after: { spaceId: space.id, relativePath: session.relTarget, sizeBytes: session.totalSize, chunked: true },
      detail: `分片上传文件至 NAS 空间「${space.name}/${session.relTarget}」（${session.totalSize} 字节）`,
    });
    this.audit.emitChanged({ actorUserId: user.id, departmentId: space.department_id, nasSpaceId: space.id });
    return { relativePath: session.relTarget, sizeBytes: session.totalSize };
  }

  /** 主动取消分片上传并立即清理临时 .part 文件（支持主动唤醒销毁挂起的半开请求流） */
  async abortChunkedUpload(user: UserRow, spaceId: number, uploadId: string): Promise<{ ok: true }> {
    const session = this.requireOwnedUploadSession(user, spaceId, uploadId);
    session.aborted = true;
    this.uploadSessions.delete(session.uploadId);
    if (session.busy) {
      session.activeStream?.destroy(new Error('上传已被用户取消'));
    } else {
      await fsp.unlink(session.tmpPath).catch(() => {});
    }
    return { ok: true };
  }

  async createDirectory(user: UserRow, spaceId: number, parentRel: string | undefined, dirName: string): Promise<{ relativePath: string }> {
    const space = this.getSpace(spaceId);
    if (!space) throw nasNotFound('NAS 空间不存在或无权访问。');
    this.assertAuthorizedActor({ kind: 'user', user }, space, true);
    const { spaceRootReal } = await this.resolveActiveSpaceRoot(space);

    const cleanParent = normalizeNasRelativePath(parentRel, { allowEmpty: true });
    const cleanName = normalizeNasRelativePath(dirName, { allowEmpty: false });
    if (cleanName.includes('/')) throw invalid('新建文件夹名称不能包含路径分隔符。');
    const relTarget = cleanParent ? `${cleanParent}/${cleanName}` : cleanName;

    const { absPath } = await this.resolveSafePathInSpace(space, spaceRootReal, relTarget, {
      allowRoot: false,
      forCreate: true,
    });
    try {
      await fsp.mkdir(absPath);
    } catch (e: unknown) {
      if (e && typeof e === 'object' && 'code' in e && (e as { code?: string }).code === 'EEXIST') {
        throw conflict('同名文件或文件夹已存在。');
      }
      throw e;
    }

    this.audit.record({
      actor: userRowToActor(user),
      action: 'nas.file.mkdir',
      targetType: 'nas_dir',
      targetId: `${space.slug}:${relTarget}`,
      departmentId: space.department_id,
      nasSpaceId: space.id,
      detail: `在 NAS 空间「${space.name}」新建文件夹「${relTarget}」`,
    });
    this.audit.emitChanged({ actorUserId: user.id, departmentId: space.department_id, nasSpaceId: space.id });
    return { relativePath: relTarget };
  }

  async renameEntry(
    user: UserRow,
    spaceId: number,
    rawRelPath: string,
    newName: string,
  ): Promise<{ relativePath: string }> {
    const space = this.getSpace(spaceId);
    if (!space) throw nasNotFound('NAS 空间不存在或无权访问。');
    this.assertAuthorizedActor({ kind: 'user', user }, space, true);
    const { spaceRootReal } = await this.resolveActiveSpaceRoot(space);

    const { relPath, absPath, parentReal } = await this.resolveSafePathInSpace(space, spaceRootReal, rawRelPath, {
      allowRoot: false,
    });
    const cleanNew = normalizeNasRelativePath(newName, { allowEmpty: false });
    if (cleanNew.includes('/')) throw invalid('新名称不能包含路径分隔符。');

    const parentRel = relPath.includes('/') ? relPath.slice(0, relPath.lastIndexOf('/')) : '';
    const nextRel = parentRel ? `${parentRel}/${cleanNew}` : cleanNew;
    const nextAbs = path.join(parentReal, cleanNew);
    if (await fsp.lstat(nextAbs).catch(() => null)) {
      throw conflict('目标名称已存在。');
    }
    await fsp.rename(absPath, nextAbs);

    this.audit.record({
      actor: userRowToActor(user),
      action: 'nas.file.rename',
      targetType: 'nas_file',
      targetId: `${space.slug}:${nextRel}`,
      departmentId: space.department_id,
      nasSpaceId: space.id,
      before: { relativePath: relPath },
      after: { relativePath: nextRel },
      detail: `重命名 NAS 条目「${space.name}/${relPath}」→「${nextRel}」`,
    });
    this.audit.emitChanged({ actorUserId: user.id, departmentId: space.department_id, nasSpaceId: space.id });
    return { relativePath: nextRel };
  }

  async deleteEntry(user: UserRow, spaceId: number, rawRelPath: string): Promise<{ ok: true }> {
    const space = this.getSpace(spaceId);
    if (!space) throw nasNotFound('NAS 空间不存在或无权访问。');
    this.assertAuthorizedActor({ kind: 'user', user }, space, true);
    const { spaceRootReal } = await this.resolveActiveSpaceRoot(space);

    const { relPath, absPath } = await this.resolveSafePathInSpace(space, spaceRootReal, rawRelPath, {
      allowRoot: false,
    });
    const st = await fsp.lstat(absPath);
    if (st.isSymbolicLink()) throw forbidden('禁止删除符号链接目标。');
    if (st.isDirectory()) {
      await this.cleanupExpiredUploadSessions();
      const items = await fsp.readdir(absPath);
      const activeTmpPaths = new Set(Array.from(this.uploadSessions.values(), (s) => normPathKey(s.tmpPath)));
      const now = this.clock.now();
      for (const n of items) {
        if (!n.toLowerCase().startsWith(UPLOAD_TMP_PREFIX)) continue;
        const fullTmp = path.join(absPath, n);
        if (activeTmpPaths.has(normPathKey(fullTmp))) {
          throw conflict('该目录下有文件正在上传中，请等待上传完成后再试。');
        }
        const tmpSt = await fsp.lstat(fullTmp).catch(() => null);
        // 超过 TTL 且不在活跃会话表中的历史重启遗留孤儿 .part 允许惰性清理
        if (tmpSt && !tmpSt.isSymbolicLink() && tmpSt.isFile() && now - tmpSt.mtimeMs > UPLOAD_SESSION_TTL_MS) {
          await fsp.unlink(fullTmp).catch(() => {});
          continue;
        }
        throw conflict('该目录下有文件正在上传中，请等待上传完成后再试。');
      }
      const realItems = items.filter((n) => !isIgnoredEntryName(n));
      if (realItems.length > 0) {
        throw invalid('仅允许删除空文件夹，请先清空目录内的文件。');
      }
      await fsp.rm(absPath, { recursive: true, force: false });
    } else {
      await fsp.unlink(absPath);
    }

    this.audit.record({
      actor: userRowToActor(user),
      action: 'nas.file.delete',
      targetType: st.isDirectory() ? 'nas_dir' : 'nas_file',
      targetId: `${space.slug}:${relPath}`,
      departmentId: space.department_id,
      nasSpaceId: space.id,
      before: { relativePath: relPath, kind: st.isDirectory() ? 'dir' : 'file' },
      detail: `删除 NAS ${st.isDirectory() ? '空文件夹' : '文件'}「${space.name}/${relPath}」`,
    });
    this.audit.emitChanged({ actorUserId: user.id, departmentId: space.department_id, nasSpaceId: space.id });
    return { ok: true };
  }
}
