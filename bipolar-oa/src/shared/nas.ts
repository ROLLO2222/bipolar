/**
 * NAS 文件权限网关共享类型定义（前后端共用）。
 */

export type NasProtocol = 'local' | 'smb' | 'nfs';
export type NasSpaceType = 'department' | 'company' | 'shared';
export type NasAccessLevel = 'ro' | 'rw';
export type NasGrantSubjectType = 'user' | 'department' | 'agent' | 'company';
export type NasDenySubjectType = 'user' | 'agent';

export interface NasMountDto {
  id: number;
  name: string;
  rootPath: string;
  protocol: NasProtocol;
  nasHost: string;
  shareName: string;
  status: 'active' | 'disabled';
  online: boolean;
  offlineReason: string | null;
  totalBytes: number | null;
  freeBytes: number | null;
  spaceCount: number;
  version: number;
  createdAt: number;
  updatedAt: number;
}

export interface NasSpaceDto {
  id: number;
  mountId: number;
  mountName: string;
  mountOnline: boolean;
  slug: string;
  name: string;
  relativePath: string;
  spaceType: NasSpaceType;
  departmentId: number | null;
  departmentName: string | null;
  defaultAccess: NasAccessLevel;
  isSensitive: boolean;
  autoApproveRoByBrain: boolean;
  description: string;
  status: 'active' | 'archived';
  version: number;
  /** 当前调用用户对该空间的实际生效访问级别（管理列表中无内容访问权时可为 null） */
  myAccess: NasAccessLevel | null;
  myAccessReason: string | null;
  myExpiresAt: number | null;
  canManage: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface NasAccessGrantDto {
  id: number;
  spaceId: number;
  subjectType: NasGrantSubjectType;
  subjectId: number;
  subjectName: string;
  accessLevel: NasAccessLevel;
  expiresAt: number | null;
  expired: boolean;
  reason: string;
  createdByUserId: number | null;
  createdByName: string | null;
  createdAt: number;
  revokedAt: number | null;
}

export interface NasAccessDenyDto {
  id: number;
  spaceId: number;
  subjectType: NasDenySubjectType;
  subjectId: number;
  subjectName: string;
  reason: string;
  createdByUserId: number | null;
  createdByName: string | null;
  createdAt: number;
  liftedAt: number | null;
}

export type NasPreviewKind = 'none' | 'text' | 'image' | 'pdf' | 'video' | 'audio' | 'docx' | 'xlsx';

export interface NasFileEntryDto {
  name: string;
  relativePath: string;
  kind: 'dir' | 'file';
  sizeBytes: number;
  mtimeMs: number;
  extension: string;
  previewKind: NasPreviewKind;
}

export interface NasDirListingDto {
  space: NasSpaceDto;
  currentPath: string;
  entries: NasFileEntryDto[];
  maxUploadBytes: number;
}

export interface NasTextPreviewDto {
  kind: 'text';
  name: string;
  relativePath: string;
  sizeBytes: number;
  truncated: boolean;
  content: string;
}

export type NasDocxBlockDto =
  | { type: 'heading'; level: 1 | 2 | 3; text: string }
  | { type: 'paragraph'; text: string; bold?: boolean }
  | { type: 'table'; rows: string[][] };

export interface NasDocxPreviewDto {
  kind: 'docx';
  name: string;
  relativePath: string;
  sizeBytes: number;
  truncated: boolean;
  blocks: NasDocxBlockDto[];
}

export interface NasXlsxSheetDto {
  name: string;
  rows: string[][];
  truncated: boolean;
}

export interface NasXlsxPreviewDto {
  kind: 'xlsx';
  name: string;
  relativePath: string;
  sizeBytes: number;
  truncated: boolean;
  sheets: NasXlsxSheetDto[];
}

export interface NasMountBrowseDto {
  mountId: number;
  currentPath: string;
  dirs: {
    name: string;
    relativePath: string;
    boundSpaceId: number | null;
    boundSpaceName: string | null;
  }[];
}

export interface NasEffectivePermissionDto {
  spaceId: number;
  slug: string;
  name: string;
  spaceType: NasSpaceType;
  isSensitive: boolean;
  accessLevel: NasAccessLevel;
  expiresAt: number | null;
  source: string;
}

export interface NasStatusDto {
  enabled: boolean;
  allowedRoots: string[];
  maxUploadBytes: number;
  maxAgentReadBytes: number;
  maxAgentWriteBytes: number;
}

export interface NasUploadInitResponseDto {
  uploadId: string;
  spaceId: number;
  relativePath: string;
  totalSize: number;
  chunkSize: number;
  uploadedBytes: number;
  resumed: boolean;
  expiresAt: number;
}

export interface NasUploadChunkResponseDto {
  uploadId: string;
  uploadedBytes: number;
  totalSize: number;
}

export interface NasUploadCompleteResponseDto {
  relativePath: string;
  sizeBytes: number;
}

export interface NasDiscoverCandidateDto {
  rootPath: string;
  sourceRoot: string;
  isRootItself: boolean;
  suggestedName: string;
  suggestedShareName: string;
  alreadyMounted: boolean;
  existingMountId: number | null;
  existingMountName: string | null;
  conflictReason: string | null;
  hasSentinel: boolean;
  totalBytes: number | null;
  freeBytes: number | null;
}

export interface NasDiscoverMountsResponseDto {
  allowedRoots: string[];
  candidates: NasDiscoverCandidateDto[];
}

export interface NasBatchMountAutoSpaceInput {
  slug: string;
  name: string;
  spaceType: NasSpaceType;
  departmentId?: number | null;
  defaultAccess?: NasAccessLevel;
  isSensitive?: boolean;
  description?: string;
}

export interface NasBatchMountItemInput {
  name: string;
  rootPath: string;
  protocol?: NasProtocol;
  nasHost?: string;
  shareName?: string;
  autoCreateSpace?: NasBatchMountAutoSpaceInput | null;
}

export interface NasBatchMountsResponseDto {
  created: {
    mount: NasMountDto;
    space: NasSpaceDto | null;
    spaceError: string | null;
  }[];
  failed: {
    rootPath: string;
    name: string;
    error: string;
  }[];
}

export interface NasBatchSpaceItemInput {
  mountId: number;
  slug: string;
  name: string;
  relativePath: string;
  spaceType: NasSpaceType;
  departmentId?: number | null;
  defaultAccess?: NasAccessLevel;
  isSensitive?: boolean;
  description?: string;
  createDirIfMissing?: boolean;
}

export interface NasBatchSpacesResponseDto {
  created: NasSpaceDto[];
  failed: {
    relativePath: string;
    name: string;
    error: string;
  }[];
}
