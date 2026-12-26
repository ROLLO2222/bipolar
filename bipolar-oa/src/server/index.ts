/**
 * Bipolar Agent OA 服务端启动入口。
 * - 加载环境变量配置（强制 ADMIN_PASSWORD；生产环境强制 https:// PUBLIC_URL）；
 * - 打开并自动迁移 SQLite（WAL + 外键完整性检查 + 内置 admin 仅首次初始化）；
 * - 开发模式下自动挂载 Vite 中间件，生产模式直接托管 dist/web 静态产物；
 * - 优雅关闭：停止接收新连接、唤醒所有等待者并安全关闭 SQLite。
 */
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import { loadConfig } from './config.js';
import { openDatabase } from './db.js';
import { systemClock } from './clock.js';
import { BipolarService } from './core/service.js';
import { createApp } from './http/app.js';

function loadEnvFile(): void {
  const envPath = path.resolve(process.cwd(), '.env');
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = val;
  }
}

function readPackageVersion(): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8')) as { version?: string };
    return pkg.version ?? '1.0.0';
  } catch {
    return '1.0.0';
  }
}

async function main(): Promise<void> {
  loadEnvFile();
  const config = loadConfig(process.env, process.argv);
  for (const w of config.warnings) console.warn(`[config] ${w}`);

  const dbPath = path.join(config.dataDir, 'bipolar-oa.db');
  const db = openDatabase(dbPath, { initAdminPassword: config.adminPassword });
  const version = readPackageVersion();
  const service = new BipolarService(db, systemClock, config, version);

  let boundPort = config.port;
  const app = createApp(service, {
    getFallbackBaseUrl: () => {
      const h = config.host === '0.0.0.0' ? '127.0.0.1' : config.host;
      return `http://${h}:${boundPort}`;
    },
  });

  if (config.dev) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  const server = http.createServer(app);
  // 解除 Node 默认 5 分钟单请求总时长硬限制以支持内网 NAS 大文件与 SSE 长连接，
  // 同时设置 120s Socket 空闲无数据超时，防止半开死连接死锁续传会话或 Slow-body 滞留
  server.requestTimeout = 0;
  server.setTimeout(120_000);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, () => resolve());
  });

  const addr = server.address();
  if (addr && typeof addr === 'object') boundPort = addr.port;
  const displayUrl = config.publicUrl || `http://${config.host === '0.0.0.0' ? '127.0.0.1' : config.host}:${boundPort}`;
  console.log(`[bipolar-oa] v${version} 已启动：${displayUrl}（数据目录：${config.dataDir}）`);

  const shutdown = (sig: string) => {
    console.log(`[bipolar-oa] 收到 ${sig}，正在安全关闭...`);
    service.dispose();
    service.notifier.wakeAll();
    server.close(() => {
      try {
        db.close();
      } catch {
        /* ignore */
      }
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 5000).unref();
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((e) => {
  console.error('[bipolar-oa] 启动失败：', e instanceof Error ? e.message : String(e));
  process.exit(1);
});
