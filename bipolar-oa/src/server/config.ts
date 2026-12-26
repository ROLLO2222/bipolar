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
  /** 可选：用于加密 CodeDeck 连接凭据的主密钥（优先于 dataDir/.codedeck-seal.key） */
  secretEncryptionKey?: string;
  /** 是否允许连接内网/回环地址的 CodeDeck 实例（非生产默认 true，生产默认 false 以防 SSRF） */
  codedeckAllowPrivateHosts?: boolean;
  /** 生产环境内网部署时显式放行的 CodeDeck 主机白名单（逗号分隔 hostname） */
  codedeckAllowedHosts?: string[];
  /** NAS 文件权限网关允许挂载的宿主机根目录白名单（默认空数组即关闭，Fail-Closed） */
  nasAllowedRoots: string[];
  /** 网页端单文件最大上传字节数（默认 100MB） */
  nasMaxUploadBytes: number;
  /** Agent MCP 单次读取文本文件最大字节数（默认 256KB） */
  nasMaxAgentReadBytes: number;
  /** Agent MCP 单次写入文本文件最大字节数（默认 1MB） */
  nasMaxAgentWriteBytes: number;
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
    secretEncryptionKey: (env.OA_SECRET_ENCRYPTION_KEY ?? '').trim(),
    codedeckAllowPrivateHosts:
      env.CODEDECK_ALLOW_PRIVATE_HOSTS === '1' ||
      env.CODEDECK_ALLOW_PRIVATE_HOSTS === 'true' ||
      (!isProduction && env.CODEDECK_ALLOW_PRIVATE_HOSTS !== '0' && env.CODEDECK_ALLOW_PRIVATE_HOSTS !== 'false'),
    codedeckAllowedHosts: (env.CODEDECK_ALLOWED_HOSTS ?? '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
    nasAllowedRoots: (env.NAS_ALLOWED_ROOTS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => path.resolve(s)),
    nasMaxUploadBytes: env.NAS_MAX_UPLOAD_BYTES
      ? intEnv(env, 'NAS_MAX_UPLOAD_BYTES', 100 * 1024 * 1024, 1024, 51200 * 1024 * 1024)
      : intEnv(env, 'NAS_MAX_UPLOAD_MB', 100, 1, 51200) * 1024 * 1024,
    nasMaxAgentReadBytes: env.NAS_MAX_AGENT_READ_BYTES
      ? intEnv(env, 'NAS_MAX_AGENT_READ_BYTES', 256 * 1024, 1024, 4 * 1024 * 1024)
      : intEnv(env, 'NAS_MAX_AGENT_READ_KB', 256, 1, 4096) * 1024,
    nasMaxAgentWriteBytes: env.NAS_MAX_AGENT_WRITE_BYTES
      ? intEnv(env, 'NAS_MAX_AGENT_WRITE_BYTES', 1024 * 1024, 1024, 10 * 1024 * 1024)
      : intEnv(env, 'NAS_MAX_AGENT_WRITE_KB', 1024, 1, 10240) * 1024,
  };
}
