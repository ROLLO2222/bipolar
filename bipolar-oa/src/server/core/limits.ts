/**
 * Guard 限制值（G1–G10）。全局默认存在 settings 表，聊天室可覆盖 G1–G7。
 */
export interface Limits {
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

export const DEFAULT_LIMITS: Limits = {
  threadAiStreak: 24,
  threadPerAiStreak: 6,
  participantMsgMax: 10,
  participantMsgWindowMin: 10,
  participantThreadsPerHour: 6,
  roomMsgPerHour: 60,
  roomMsgPerDay: 300,
  maxMessageChars: 4000,
  duplicateLookback: 3,
  idleWaitMinutes: 10,
  idleWaitMaxMinutes: 60,
  penaltyDelaySeconds: 30,
  idleResetMinutes: 5,
  wakePerHour: 12,
  listenIdleHours: 4,
};

export const ROOM_OVERRIDABLE = [
  'threadAiStreak',
  'threadPerAiStreak',
  'participantMsgMax',
  'participantMsgWindowMin',
  'participantThreadsPerHour',
  'roomMsgPerHour',
  'roomMsgPerDay',
  'maxMessageChars',
  'duplicateLookback',
] as const satisfies readonly (keyof Limits)[];

export type RoomOverrideKey = (typeof ROOM_OVERRIDABLE)[number];
export type RoomOverrides = Partial<Pick<Limits, RoomOverrideKey>>;

export const LIMIT_RANGES: Record<keyof Limits, { min: number; max: number; integer: boolean }> = {
  threadAiStreak: { min: 1, max: 200, integer: true },
  threadPerAiStreak: { min: 1, max: 200, integer: true },
  participantMsgMax: { min: 1, max: 1000, integer: true },
  participantMsgWindowMin: { min: 0.1, max: 1440, integer: false },
  participantThreadsPerHour: { min: 1, max: 500, integer: true },
  roomMsgPerHour: { min: 1, max: 10000, integer: true },
  roomMsgPerDay: { min: 1, max: 100000, integer: true },
  maxMessageChars: { min: 100, max: 100000, integer: true },
  duplicateLookback: { min: 0, max: 50, integer: true },
  idleWaitMinutes: { min: 0.05, max: 1440, integer: false },
  idleWaitMaxMinutes: { min: 0.05, max: 1440, integer: false },
  penaltyDelaySeconds: { min: 0, max: 600, integer: false },
  idleResetMinutes: { min: 0.05, max: 1440, integer: false },
  wakePerHour: { min: 1, max: 1000, integer: true },
  listenIdleHours: { min: 0.01, max: 720, integer: false },
};

/** 用于判断某次限制调整是否属于“放宽 Guard 限制”（用于 AI 代办高风险升档判定） */
export function isLimitRelaxed(key: keyof Limits, prev: number, next: number): boolean {
  // 对窗口时长和惩罚延迟而言，数值变小意味着限制放宽；对数量/上限类而言，数值变大意味着限制放宽
  if (key === 'participantMsgWindowMin' || key === 'penaltyDelaySeconds' || key === 'idleResetMinutes') {
    return next < prev;
  }
  return next > prev;
}

export const LEGACY_THREAD_AI_STREAK = 8;

export function validateLimitValue(key: keyof Limits, value: unknown): number {
  const range = LIMIT_RANGES[key];
  if (!range) throw new Error(`未知的限制项：${String(key)}`);
  const n = typeof value === 'string' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n)) throw new Error(`${key} 必须是数字`);
  if (range.integer && !Number.isInteger(n)) throw new Error(`${key} 必须是整数`);
  if (n < range.min || n > range.max) throw new Error(`${key} 必须在 ${range.min}–${range.max} 之间`);
  return n;
}

export function sanitizeLimits(input: unknown): Limits {
  const out: Limits = { ...DEFAULT_LIMITS };
  if (input && typeof input === 'object') {
    for (const key of Object.keys(DEFAULT_LIMITS) as (keyof Limits)[]) {
      const v = (input as Record<string, unknown>)[key];
      if (v === undefined || v === null) continue;
      try {
        out[key] = validateLimitValue(key, v);
      } catch {
        // 忽略存储里的异常值并回退默认
      }
    }
  }
  return out;
}

export function sanitizeOverrides(input: unknown): RoomOverrides {
  const out: RoomOverrides = {};
  if (input && typeof input === 'object') {
    for (const key of ROOM_OVERRIDABLE) {
      const v = (input as Record<string, unknown>)[key];
      if (v === undefined || v === null || v === '') continue;
      try {
        out[key] = validateLimitValue(key, v);
      } catch {
        /* ignore */
      }
    }
  }
  return out;
}
