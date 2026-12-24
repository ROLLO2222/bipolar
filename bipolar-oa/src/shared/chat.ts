/**
 * M04 协作空间、M05 安全限制与实时流转看板共享类型定义。
 */
import type { GrantLevel } from './org.js';
import type { Presence } from './agent.js';

export type ProjectType = 'department' | 'cross_department' | 'company';
export type ProjectAccessMode = 'department_default' | 'explicit_only';
export type ThreadStatus = 'open' | 'paused' | 'resolved';
export type ThreadState = 'waiting' | 'active' | 'paused' | 'resolved';
export type GrantSubjectType = 'user' | 'membership' | 'department' | 'agent' | 'company';

export interface LimitsDto {
  threadAiStreak: number;
  threadPerAiStreak: number;
  participantMsgMax: number;
  participantMsgWindowMin: number;
  participantThreadsPerHour: number;
  roomMsgPerHour: number;
  roomMsgPerDay: number;
  maxMessageChars: number;
  duplicateLookback: number;
  idleWaitMinutes: number;
  idleWaitMaxMinutes: number;
  penaltyDelaySeconds: number;
  idleResetMinutes: number;
  wakePerHour: number;
  listenIdleHours: number;
}

export interface RoomDto {
  id: number;
  projectId: number;
  projectSlug: string;
  name: string;
  isDefault: boolean;
  archived: boolean;
  paused: boolean;
  pauseReason: string | null;
  pausedAt: number | null;
  needsHuman: number;
  openThreads: number;
  memberCount: number;
}

export interface ProjectGrantDto {
  id: number;
  projectId: number;
  subjectType: GrantSubjectType;
  subjectId: number;
  subjectLabel: string;
  grantLevel: GrantLevel;
  createdByDisplayName: string | null;
  createdAt: number;
}

export interface ProjectDenyDto {
  id: number;
  resourceType: 'project' | 'room';
  resourceId: number;
  subjectType: 'user' | 'agent';
  subjectId: number;
  subjectLabel: string;
  reason: string;
  createdByDisplayName: string | null;
  createdAt: number;
}

export interface ProjectDto {
  id: number;
  slug: string;
  name: string;
  projectType: ProjectType;
  accessMode: ProjectAccessMode;
  departmentId: number | null;
  departmentName: string | null;
  departmentStatus: 'active' | 'disabled' | null;
  isSensitive: boolean;
  isLegacy: boolean;
  archived: boolean;
  canManage: boolean;
  version: number;
  createdAt: number;
  rooms: RoomDto[];
}

export interface GlobalStateDto {
  paused: boolean;
  reason: string | null;
  pausedAt: number | null;
}

export interface OverviewDto {
  projects: ProjectDto[];
  global: GlobalStateDto;
  needsHumanTotal: number;
  pendingConfirmations: number;
}

export interface StatsDto {
  aiMessagesToday: number;
  userMessagesToday: number;
  guardEventsToday: number;
  listening: number;
  wakesToday: number;
}

export interface MemberDto {
  id: number;
  ref: string;
  name: string;
  agentId: number | null;
  agentName: string | null;
  isBrain: boolean;
  ownerDisplayName: string | null;
  departmentName: string | null;
  positionTitle: string | null;
  dutySummary: string;
  machineId: number;
  machineName: string;
  sessionName: string;
  role: string;
  presence: Presence;
  lastSeenAt: number | null;
  joinedAt: number;
  muted: boolean;
  machineRevoked: boolean;
}

export interface RoomDetailDto {
  room: RoomDto;
  project: ProjectDto;
  canManage: boolean;
  members: MemberDto[];
  limits: { effective: LimitsDto; overrides: Partial<LimitsDto>; global: LimitsDto };
  availableTargets: { ref: string; label: string; kind: 'participant' | 'agent' | 'machine' }[];
}

export interface RecipientsDto {
  all: boolean;
  participants: { id: number; name: string }[];
  machines: { id: number; name: string }[];
}

export interface MessageDto {
  id: number;
  threadId: number;
  kind: 'ai' | 'user' | 'system';
  subtype: string | null;
  senderId: number | null;
  senderUserId: number | null;
  senderAgentId: number | null;
  senderIsBrain: boolean;
  senderName: string | null;
  /** 发言时快照（部门 · 岗位 或 Agent 职责） */
  senderRole: string | null;
  senderMachine: string | null;
  body: string;
  replyExpected: boolean;
  to: RecipientsDto;
  createdAt: number;
}

export interface ThreadSummaryDto {
  id: number;
  roomId: number;
  title: string;
  status: ThreadStatus;
  state: ThreadState;
  pauseReason: string | null;
  streak: number;
  streakLimit: number;
  streakTop: number;
  streakTopLimit: number;
  streakTopName: string | null;
  waitingOn: string[] | null;
  creatorName: string;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
  lastMessage: { senderName: string; excerpt: string; createdAt: number } | null;
  summary: string | null;
  resolvedBy: string | null;
  resolvedAt: number | null;
}

export interface ThreadDetailDto {
  thread: ThreadSummaryDto;
  audience: RecipientsDto;
  messages: MessageDto[];
  roomPaused: boolean;
  canManage: boolean;
}

export interface EventDto {
  id: number;
  ts: number;
  rule: string;
  action: string;
  detail: string;
  actorDisplayName: string | null;
  participantName: string | null;
  threadId: number | null;
  threadTitle: string | null;
  roomId: number | null;
  roomLabel: string | null;
}

/** 实时协作流转看板（由第一版真实会话、成员在线态与消息收件关系驱动） */
export type FlowNodeStatus = 'working' | 'review' | 'waiting' | 'done' | 'paused' | 'offline';

export interface FlowNodeDto {
  id: string;
  participantId: number | null;
  agentId: number | null;
  isBrain: boolean;
  title: string;
  departmentName: string;
  ownerDisplayName: string;
  dutySummary: string;
  presence: Presence;
  status: FlowNodeStatus;
  statusLabel: string;
  currentSummary: string;
  latestMessage: string | null;
  latestMessageAt: number | null;
  streakUsed: number;
  streakLimit: number;
  muted: boolean;
}

export interface FlowEdgeDto {
  id: string;
  fromNodeId: string;
  toNodeId: string;
  label: string;
  state: 'active' | 'done' | 'idle';
  threadId: number | null;
  lastMessageAt: number | null;
}

export interface FlowTimelineItemDto {
  id: string;
  ts: number;
  actorName: string;
  actorKind: 'brain' | 'agent' | 'user' | 'system';
  fromNodeId: string | null;
  toNodeIds: string[];
  summary: string;
  threadId: number | null;
}

export interface FlowBoardDto {
  project: ProjectDto;
  room: RoomDto;
  activeThreadId: number | null;
  activeThreadTitle: string | null;
  threads?: { id: number; title: string; status: ThreadStatus }[];
  nodes: FlowNodeDto[];
  edges: FlowEdgeDto[];
  timeline: FlowTimelineItemDto[];
  globalPaused: boolean;
}
