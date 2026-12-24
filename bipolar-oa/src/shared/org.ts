/**
 * M01 账号与组织、M02 权限共享类型定义。
 */

export type UserRole = 'boss' | 'sysadmin' | 'employee';
export type EntityStatus = 'active' | 'disabled';
export type MembershipStatus = 'active' | 'ended';
export type GrantLevel = 'member' | 'manager';
export type ScopeDimension = 'brand' | 'region' | 'store' | 'shop' | 'factory' | 'entity';

export const SCOPE_DIMENSION_LABELS: Record<ScopeDimension, string> = {
  brand: '品牌',
  region: '区域',
  store: '门店',
  shop: '线上店铺',
  factory: '工厂',
  entity: '经办主体',
};

export interface DepartmentDto {
  id: number;
  name: string;
  description: string;
  status: EntityStatus;
  version: number;
  memberCount: number;
  agentCount: number;
  activeTokenCount: number;
  projectCount: number;
  createdAt: number;
  updatedAt: number;
  disabledAt: number | null;
}

export interface MembershipScopeDto {
  id: number;
  membershipId: number;
  dimension: ScopeDimension;
  value: string;
  createdAt: number;
}

export interface MembershipDto {
  id: number;
  userId: number;
  userDisplayName: string;
  username: string;
  departmentId: number;
  departmentName: string;
  departmentStatus: EntityStatus;
  positionTitle: string;
  isDeptHead: boolean;
  status: MembershipStatus;
  scopes: MembershipScopeDto[];
  startedAt: number;
  endedAt: number | null;
}

export interface UserDto {
  id: number;
  username: string;
  displayName: string;
  role: UserRole;
  status: EntityStatus;
  mustChangePassword: boolean;
  isBuiltinAdmin: boolean;
  version: number;
  memberships: MembershipDto[];
  createdAt: number;
  updatedAt: number;
  disabledAt: number | null;
}

/** 有效权限及其授权来源（用于 P02 个人设置、P29 岗位与权限透明展示） */
export interface EffectiveProjectPermissionDto {
  projectId: number;
  projectSlug: string;
  projectName: string;
  projectType: 'department' | 'cross_department' | 'company';
  isSensitive: boolean;
  level: GrantLevel;
  sources: string[];
}
