/**
 * 安全密码与凭证工具。
 * - 使用 Node.js 原生 scrypt 加盐哈希，并带并发信号量限制防 CPU 暴力耗尽。
 * - 所有令牌、确认码、会话 ID 均使用 32 字节安全随机数，数据库只存 SHA-256 哈希。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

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

/**
 * 加载或生成 32 字节 AES-256-GCM 凭据加密密钥。
 * 优先级：环境变量 `OA_SECRET_ENCRYPTION_KEY` > `<dataDir>/.codedeck-seal.key`（0600 权限）。
 */
export function loadOrCreateSealKey(dataDir: string, envKey?: string): Buffer {
  const trimmed = (envKey ?? '').trim();
  if (trimmed.length >= 16) {
    return crypto.createHash('sha256').update(trimmed, 'utf8').digest();
  }
  const keyFile = path.join(dataDir, '.codedeck-seal.key');
  fs.mkdirSync(dataDir, { recursive: true });
  if (fs.existsSync(keyFile)) {
    const raw = fs.readFileSync(keyFile, 'utf8').trim();
    const buf = Buffer.from(raw, 'hex');
    if (buf.length === 32) return buf;
    throw new Error(`凭据加密密钥文件 ${keyFile} 格式损坏，拒绝启动。`);
  }
  const generated = crypto.randomBytes(32);
  fs.writeFileSync(keyFile, generated.toString('hex') + '\n', { mode: 0o600 });
  try {
    fs.chmodSync(keyFile, 0o600);
  } catch {
    // 某些文件系统不支持 chmod，忽略即可
  }
  return generated;
}

/** 使用 AES-256-GCM 加密敏感凭据，返回 `v1:<ivHex>:<tagHex>:<cipherHex>` */
export function sealSecret(plaintext: string, key: Buffer): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

/** 解密 `sealSecret` 生成的 AES-256-GCM 密文 */
export function unsealSecret(sealed: string, key: Buffer): string {
  const parts = sealed.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw new Error('不支持的凭据密文格式。');
  }
  const iv = Buffer.from(parts[1], 'hex');
  const tag = Buffer.from(parts[2], 'hex');
  const data = Buffer.from(parts[3], 'hex');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}

/** 计算 OAuth PKCE S256 code_challenge（base64url 无填充） */
export function computePkceChallengeS256(codeVerifier: string): string {
  return crypto.createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');
}

/** 计算与 CodeDeck Portal `/oa-authorize` 完全一致的 4 位防钓鱼配对码摘要（前 16 位十六进制） */
export function computeOaPairDigest(state: string, pairCode: string): string {
  return sha256Hex(`${state}:${pairCode}`).slice(0, 16);
}
