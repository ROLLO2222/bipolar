/**
 * 服务启动配置加载与校验。
 * 保留 aiConnection 的安全惯例：监听地址只读 HUB_HOST（忽略全局 HOST），
 * 生产环境强制要求配置 https:// 开头的 PUBLIC_URL，避免用不可信 Host 头拼接确认链接或接入命令。
 */
import path from 'node:path';

export interface Config {
  adminPassword: string;
  host: string;
  warnings: string[];
  port: number;
  publicUrl: string;
  dataDir: string;
  downloadsDir: string;
  waitMaxSeconds: number;
  dev: boolean;
  isProduction: boolean;
  trustProxy: boolean;
  brandName: string;
  brandSubtitle: string;
}

export class ConfigError extends Error {}

function intEnv(env: NodeJS.ProcessEnv, name: string, def: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return def;
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < min || n > max) {
    throw new ConfigError(`${name} 必须是 ${min}–${max} 之间的整数，当前值：${raw}`);
  }
  return n;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, argv: string[] = process.argv): Config {
  const adminPassword = env.ADMIN_PASSWORD ?? '';
  if (!adminPassword) {
    throw new ConfigError('未设置 ADMIN_PASSWORD，拒绝启动。请在环境变量或 .env 中设置内置管理员初始密码。');
  }
  if (adminPassword.length < 8) {
    throw new ConfigError('ADMIN_PASSWORD 太短（至少 8 个字符）。');
  }
  const publicUrl = (env.PUBLIC_URL ?? '').trim().replace(/\/+$/, '');
  if (publicUrl && !/^https?:\/\/[^/]+/.test(publicUrl)) {
    throw new ConfigError(`PUBLIC_URL 必须以 http:// 或 https:// 开头，当前值：${publicUrl}`);
  }
  const dev = argv.includes('--dev');
  const isProduction = env.NODE_ENV === 'production' && !dev;
  const warnings: string[] = [];

  if (isProduction && !publicUrl.startsWith('https://')) {
    throw new ConfigError(
      '生产环境（NODE_ENV=production）必须配置以 https:// 开头的 PUBLIC_URL，以确保确认链接、MCP 接入命令与 Cookie 安全。',
    );
  }

  const host = (env.HUB_HOST ?? '').trim() || '127.0.0.1';
  if (env.HOST && env.HOST !== host) {
    warnings.push(`检测到环境变量 HOST=${env.HOST}，已忽略（监听地址只读 HUB_HOST，当前 ${host}）。`);
  }

  return {
    adminPassword,
    host,
    warnings,
    port: intEnv(env, 'PORT', 8787, 0, 65535),
    publicUrl,
    dataDir: path.resolve(env.DATA_DIR || './data'),
    downloadsDir: path.resolve(env.DOWNLOADS_DIR || './downloads'),
    waitMaxSeconds: intEnv(env, 'WAIT_MAX_SECONDS', 50, 1, 3600),
    dev,
    isProduction,
    trustProxy: env.TRUST_PROXY === '1' || env.TRUST_PROXY === 'true',
    brandName: (env.BRAND_NAME ?? '').trim() || 'Bipolar OA',
    brandSubtitle: (env.BRAND_SUBTITLE ?? '').trim() || '智能协同办公平台',
  };
}
