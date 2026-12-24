/**
 * 桌面客户端安装包受控只读分发模块（P0-5 / P1-5）：
 * - 仅读取 downloadsDir/manifest.json 登记的白名单文件名；
 * - 强制正则校验文件名 + 双端 fs.realpathSync + realDownloadsDir + path.sep + isFile()，严防路径穿越与符号链接逃逸；
 * - 纯只读操作，不写入 SQLite audit_log，不影响业务写锁与既有安全不变量。
 */
import fs from 'node:fs';
import path from 'node:path';
import type { DownloadArtifactDto, DownloadsCatalogDto } from '../../shared/api.js';
import { invalid, notFound } from './errors.js';

const SAFE_FILENAME_RE = /^[A-Za-z0-9._-]+\.(dmg|exe|zip)$/i;

interface RawManifestArtifact {
  id: string;
  platform: 'macos' | 'windows';
  arch: 'arm64' | 'x64';
  label: string;
  shortLabel: string;
  badge: string;
  priority: number;
  minOs: string;
  filename: string;
  sizeBytes: number;
  sha256: string;
  installNote: string;
  builtAt: string;
}

interface RawManifest {
  appName?: string;
  version?: string;
  generatedAt?: string;
  releaseNotes?: string[];
  artifacts?: RawManifestArtifact[];
}

const DEFAULT_SLOTS: Omit<DownloadArtifactDto, 'available' | 'filename' | 'downloadUrl' | 'sizeBytes' | 'sha256' | 'builtAt'>[] = [
  {
    id: 'mac-arm64',
    platform: 'macos',
    arch: 'arm64',
    label: 'macOS · M 芯片 (Apple Silicon)',
    shortLabel: 'macOS M 芯片',
    badge: '优先推荐',
    priority: 1,
    minOs: 'macOS 12.0+ (M1 / M2 / M3 / M4)',
    installNote:
      '双击 .dmg 拖入「应用程序」；首次打开如提示无法验证开发者，右键图标选择「打开」或在终端执行 xattr -dr com.apple.quarantine "/Applications/Bipolar Connector.app"。',
  },
  {
    id: 'mac-x64',
    platform: 'macos',
    arch: 'x64',
    label: 'macOS · Intel 芯片',
    shortLabel: 'macOS Intel',
    badge: 'Intel Mac',
    priority: 2,
    minOs: 'macOS 12.0+ (Intel x86_64)',
    installNote: '双击 .dmg 拖入「应用程序」；首次打开如遇安全提示，右键图标选择「打开」即可放行。',
  },
  {
    id: 'win-x64',
    platform: 'windows',
    arch: 'x64',
    label: 'Windows · 64 位安装版',
    shortLabel: 'Windows 64 位',
    badge: 'Windows',
    priority: 3,
    minOs: 'Windows 10 / 11 (64-bit)',
    installNote: '双击安装程序按向导安装，支持开机自启与系统托盘常驻；若为绿色便携版 .zip，解压后双击 Bipolar Connector.exe 即可运行。',
  },
];

function readManifest(downloadsDir: string): RawManifest | null {
  try {
    const manifestPath = path.join(downloadsDir, 'manifest.json');
    if (!fs.existsSync(manifestPath)) return null;
    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as RawManifest;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/** 安全校验目标文件真实位于 downloadsDir 目录内且为普通文件 */
function verifyArtifactOnDisk(downloadsDir: string, filename: string): { realFile: string; sizeBytes: number } | null {
  if (!filename || path.basename(filename) !== filename || !SAFE_FILENAME_RE.test(filename)) {
    return null;
  }
  try {
    if (!fs.existsSync(downloadsDir)) return null;
    const realDir = fs.realpathSync(downloadsDir);
    const candidate = path.join(realDir, filename);
    if (!fs.existsSync(candidate)) return null;
    const realFile = fs.realpathSync(candidate);
    if (!realFile.startsWith(realDir + path.sep)) return null;
    const st = fs.statSync(realFile);
    if (!st.isFile()) return null;
    return { realFile, sizeBytes: st.size };
  } catch {
    return null;
  }
}

export function getDownloadsCatalog(downloadsDir: string): DownloadsCatalogDto {
  const manifest = readManifest(downloadsDir);
  const byId = new Map<string, RawManifestArtifact>();
  if (manifest && Array.isArray(manifest.artifacts)) {
    for (const a of manifest.artifacts) {
      if (a && typeof a.id === 'string' && typeof a.filename === 'string') {
        byId.set(a.id, a);
      }
    }
  }

  const artifacts: DownloadArtifactDto[] = DEFAULT_SLOTS.map((slot) => {
    const raw = byId.get(slot.id);
    if (!raw) {
      return {
        ...slot,
        available: false,
        filename: null,
        downloadUrl: null,
        sizeBytes: null,
        sha256: null,
        builtAt: null,
      };
    }
    const verified = verifyArtifactOnDisk(downloadsDir, raw.filename);
    if (!verified) {
      return {
        ...slot,
        label: raw.label || slot.label,
        available: false,
        filename: null,
        downloadUrl: null,
        sizeBytes: null,
        sha256: null,
        builtAt: null,
      };
    }
    return {
      id: slot.id,
      platform: raw.platform === 'windows' ? 'windows' : 'macos',
      arch: raw.arch === 'arm64' ? 'arm64' : 'x64',
      label: raw.label || slot.label,
      shortLabel: raw.shortLabel || slot.shortLabel,
      badge: raw.badge || slot.badge,
      priority: Number.isFinite(raw.priority) ? raw.priority : slot.priority,
      minOs: raw.minOs || slot.minOs,
      available: true,
      filename: raw.filename,
      downloadUrl: `/api/downloads/${encodeURIComponent(raw.filename)}`,
      sizeBytes: verified.sizeBytes,
      sha256: raw.sha256 || null,
      installNote: raw.installNote || slot.installNote,
      builtAt: raw.builtAt || null,
    };
  });

  return {
    appName: manifest?.appName || 'Bipolar Connector',
    version: manifest?.version || '1.0.0',
    generatedAt: manifest?.generatedAt || null,
    releaseNotes: Array.isArray(manifest?.releaseNotes)
      ? manifest.releaseNotes.map(String)
      : [
          '支持 Codex / Claude Code / Antigravity / Pi Agent 四大客户端指定 Session ID 精准唤醒',
          '原生系统托盘 24h 静默监听（零 Token 耗费）、开机自启与休眠自动补拉',
          '支持自动回群与员工审校草稿双模式、一键强停进程树与系统钥匙串加密存储令牌',
        ],
    artifacts: artifacts.sort((a, b) => a.priority - b.priority),
  };
}

/** 严格白名单解析待下载文件路径（先格式校验，再 manifest 登记核对，最后双端 realpath 边界校验） */
export function resolveDownloadFile(downloadsDir: string, rawFilename: string): { realFile: string; filename: string } {
  const filename = String(rawFilename ?? '');
  if (!filename || path.basename(filename) !== filename || !SAFE_FILENAME_RE.test(filename)) {
    throw invalid('非法的安装包文件名。');
  }

  const manifest = readManifest(downloadsDir);
  const registered = manifest?.artifacts?.find((a) => a && a.filename === filename);
  if (!registered) {
    throw notFound('未找到指定的客户端安装包。');
  }

  const verified = verifyArtifactOnDisk(downloadsDir, filename);
  if (!verified) {
    throw notFound('该平台安装包尚未就绪或文件不可用。');
  }
  return { realFile: verified.realFile, filename };
}
