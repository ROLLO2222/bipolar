/**
 * 安全密码与凭证工具。
 * - 使用 Node.js 原生 scrypt 加盐哈希，并带并发信号量限制防 CPU 暴力耗尽。
 * - 所有令牌、确认码、会话 ID 均使用 32 字节安全随机数，数据库只存 SHA-256 哈希。
 */
import crypto from 'node:crypto';

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const MAX_CONCURRENT_SCRYPT = 8;

let activeScrypt = 0;
const scryptQueue: (() => void)[] = [];

function acquireScryptSlot(): Promise<void> {
  if (activeScrypt < MAX_CONCURRENT_SCRYPT) {
    activeScrypt++;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    scryptQueue.push(() => {
      activeScrypt++;
      resolve();
    });
  });
}

function releaseScryptSlot(): void {
  activeScrypt--;
  const next = scryptQueue.shift();
  if (next) next();
}

export function sha256Hex(input: string): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

/** 同步加盐哈希（仅用于启动初始化、迁移或同步事务建账号） */
export function hashPasswordSync(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, SCRYPT_KEYLEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P });
  return `scrypt:${salt}:${derived.toString('hex')}`;
}

/** 异步加盐哈希（带并发限流，用于 HTTP 改密与登录） */
export async function hashPassword(password: string): Promise<string> {
  await acquireScryptSlot();
  try {
    const salt = crypto.randomBytes(16).toString('hex');
    const derived = await new Promise<Buffer>((resolve, reject) => {
      crypto.scrypt(password, salt, SCRYPT_KEYLEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P }, (err, key) => {
        if (err) reject(err);
        else resolve(key);
      });
    });
    return `scrypt:${salt}:${derived.toString('hex')}`;
  } finally {
    releaseScryptSlot();
  }
}

/** 异步校验密码（定长防时序侧信道，带并发限流） */
export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  if (typeof password !== 'string' || typeof storedHash !== 'string') return false;
  const parts = storedHash.split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, hex] = parts;
  const expected = Buffer.from(hex, 'hex');
  if (expected.length !== SCRYPT_KEYLEN) return false;
  await acquireScryptSlot();
  try {
    const derived = await new Promise<Buffer>((resolve, reject) => {
      crypto.scrypt(password, salt, SCRYPT_KEYLEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P }, (err, key) => {
        if (err) reject(err);
        else resolve(key);
      });
    });
    return crypto.timingSafeEqual(derived, expected);
  } finally {
    releaseScryptSlot();
  }
}

/** 生成 32 字节安全随机令牌 */
export function randomToken(prefix: string): string {
  return `${prefix}${crypto.randomBytes(32).toString('base64url')}`;
}

/** 生成易抄写且高强度的随机初始密码（14 位，必含大小写字母、数字与符号，排除易混淆字符 0/O/1/l/I） */
export function generateInitialPassword(): string {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghijkmnopqrstuvwxyz';
  const digits = '23456789';
  const symbols = '#@!$%&*?';
  const all = upper + lower + digits + symbols;
  const pick = (pool: string) => pool[crypto.randomInt(pool.length)];
  const chars = [pick(upper), pick(upper), pick(lower), pick(lower), pick(digits), pick(digits), pick(symbols), pick(symbols)];
  while (chars.length < 14) chars.push(pick(all));
  // Fisher-Yates 洗牌
  for (let i = chars.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}

/** 生成不可复用的全局令牌技术名 */
export function generateTokenTechName(agentId: number): string {
  return `tok_a${agentId}_${crypto.randomBytes(6).toString('hex')}`;
}
