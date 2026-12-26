/**
 * 前后端共享 API 类型聚合导出。
 */
export * from './org.js';
export * from './agent.js';
export * from './chat.js';
export * from './changeset.js';
export * from './audit.js';
export * from './nas.js';
export * from './codedeck.js';

/** 桌面客户端单个平台安装包元数据 */
export interface DownloadArtifactDto {
  id: 'mac-arm64' | 'mac-x64' | 'win-x64' | string;
  platform: 'macos' | 'windows';
  arch: 'arm64' | 'x64';
  label: string;
  shortLabel: string;
  badge: string;
  priority: number;
  minOs: string;
  available: boolean;
  filename: string | null;
  downloadUrl: string | null;
  sizeBytes: number | null;
  sha256: string | null;
  installNote: string;
  builtAt: string | null;
}

/** 客户端下载中心目录 DTO */
export interface DownloadsCatalogDto {
  appName: string;
  version: string;
  generatedAt: string | null;
  releaseNotes: string[];
  artifacts: DownloadArtifactDto[];
}

/** SSE 推送的变更通知（已按当前登录用户权限裁剪） */
export type ChangeEventDto =
  | { type: 'room'; roomId: number; threadId?: number }
  | { type: 'presence'; roomIds: number[] }
  | { type: 'global' }
  | { type: 'structure' }
  | { type: 'org' }
  | { type: 'agents' }
  | { type: 'changeset'; changeSetId: number }
  | { type: 'events' }
  | { type: 'audit' }
  | { type: 'nas' }
  | { type: 'authz_changed' };
