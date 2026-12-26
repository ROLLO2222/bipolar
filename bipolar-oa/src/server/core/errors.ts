/**
 * 核心层统一错误定义。
 * 每个错误都清晰回答三件事：发生了什么（含规则）、重试有没有用、下一步建议。
 * 严禁在错误提示中枚举调用者无权访问的全局项目 slug 或机器/Agent 名单。
 */
export type ErrorCode =
  | 'invalid'
  | 'not_found'
  | 'forbidden'
  | 'conflict'
  | 'guard'
  | 'unauthorized'
  | 'payload_too_large';

export type GuardRule = 'G1' | 'G2' | 'G3' | 'G4' | 'G5' | 'G6' | 'G7' | 'G8' | 'G9' | 'G10';

export const RULE_NAMES: Record<GuardRule, string> = {
  G1: '话题连续 AI 消息上限',
  G2: '话题只读',
  G3: '发送频率',
  G4: '新开话题频率',
  G5: '聊天室消息总量',
  G6: '消息长度',
  G7: '重复消息',
  G8: '空等上限',
  G9: '暂停/禁言',
  G10: '自动唤醒上限',
};

export class HubError extends Error {
  readonly code: ErrorCode;
  readonly rule?: GuardRule;
  readonly retry: string;
  readonly advice: string;
  readonly retryAfterMs?: number;

  constructor(opts: {
    code: ErrorCode;
    message: string;
    retry: string;
    advice: string;
    rule?: GuardRule;
    retryAfterMs?: number;
  }) {
    super(opts.message);
    this.code = opts.code;
    this.rule = opts.rule;
    this.retry = opts.retry;
    this.advice = opts.advice;
    this.retryAfterMs = opts.retryAfterMs;
  }

  get httpStatus(): number {
    switch (this.code) {
      case 'invalid':
        return 400;
      case 'not_found':
        return 404;
      case 'forbidden':
        return 403;
      case 'unauthorized':
        return 401;
      case 'conflict':
        return 409;
      case 'guard':
        return 429;
      case 'payload_too_large':
        return 413;
    }
  }
}

export const STOP_AND_TELL_USER = '停下来，把情况告诉员工或管理员，由本人在网页上处理。';

export function invalid(message: string, advice = '修正参数后再调用。'): HubError {
  return new HubError({ code: 'invalid', message, retry: '原样重试无用', advice });
}

export function notFound(message: string, advice = '用 list_rooms 或 room_status 确认你有权限访问的对象后再调用。'): HubError {
  return new HubError({ code: 'not_found', message, retry: '原样重试无用', advice });
}

export function forbidden(message: string, advice = STOP_AND_TELL_USER): HubError {
  return new HubError({ code: 'forbidden', message, retry: '原样重试无用', advice });
}

export function unauthorized(message: string, advice = STOP_AND_TELL_USER): HubError {
  return new HubError({ code: 'unauthorized', message, retry: '重试无用', advice });
}

export function conflict(message: string, advice = '刷新状态后再试。'): HubError {
  return new HubError({ code: 'conflict', message, retry: '原样重试无用', advice });
}

export function payloadTooLarge(message: string, advice = '请压缩文件或分批上传，或调整 NAS_MAX_UPLOAD_MB 上限。'): HubError {
  return new HubError({ code: 'payload_too_large', message, retry: '原样重试无用', advice });
}

export function guardError(
  rule: GuardRule,
  message: string,
  retry: string,
  advice: string,
  retryAfterMs?: number,
): HubError {
  return new HubError({ code: 'guard', rule, message, retry, advice, retryAfterMs });
}

export function describeDuration(ms: number): string {
  const s = Math.max(1, Math.ceil(ms / 1000));
  if (s < 90) return `${s} 秒`;
  const m = Math.ceil(s / 60);
  if (m < 90) return `${m} 分钟`;
  const h = Math.round((m / 60) * 10) / 10;
  return `${h} 小时`;
}

export function formatErrorForAi(e: HubError): string {
  const head = e.rule ? `拒绝【${e.rule} ${RULE_NAMES[e.rule]}】` : '错误';
  return `${head}：${e.message}\n重试：${e.retry}。\n现在：${e.advice}`;
}
