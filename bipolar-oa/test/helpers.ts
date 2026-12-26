/**
 * 测试公共工具：可控假时钟（FakeClock）、内存环境构造器、HTTP Cookie 会话客户端与 MCP Streamable HTTP 调用辅助。
 */
import http from 'node:http';
import type { Clock } from '../src/server/clock.js';
import type { Config } from '../src/server/config.js';
import { openDatabase, type DB } from '../src/server/db.js';
import { BipolarService } from '../src/server/core/service.js';
import { createApp } from '../src/server/http/app.js';
import type { UserRow } from '../src/server/core/context.js';
import { hashPasswordSync } from '../src/server/crypto.js';

interface ScheduledTimer {
  id: number;
  at: number;
  fn: () => void;
  cleared: boolean;
}

export class FakeClock implements Clock {
  private current: number;
  private nextId = 1;
  private timers: ScheduledTimer[] = [];

  constructor(start = Date.UTC(2026, 11, 18, 9, 0, 0)) {
    this.current = start;
  }

  now(): number {
    return this.current;
  }

  setTimeout(fn: () => void, ms: number): unknown {
    const t: ScheduledTimer = { id: this.nextId++, at: this.current + Math.max(0, ms), fn, cleared: false };
    this.timers.push(t);
    return t;
  }

  clearTimeout(handle: unknown): void {
    const t = handle as ScheduledTimer | undefined;
    if (t) t.cleared = true;
  }

  advance(ms: number): void {
    const target = this.current + ms;
    while (true) {
      const next = this.timers
        .filter((t) => !t.cleared && t.at <= target)
        .sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!next) break;
      next.cleared = true;
      this.current = next.at;
      next.fn();
    }
    this.current = target;
    this.timers = this.timers.filter((t) => !t.cleared);
  }
}

export interface TestEnv {
  db: DB;
  clock: FakeClock;
  config: Config;
  service: BipolarService;
  adminUser: UserRow;
  close(): void;
}

export function createTestEnv(opts?: {
  adminPassword?: string;
  waitMaxSeconds?: number;
  nasAllowedRoots?: string[];
  nasMaxUploadBytes?: number;
}): TestEnv {
  const clock = new FakeClock();
  const adminPassword = opts?.adminPassword ?? 'AdminPass#2026';
  const db = openDatabase(':memory:', { initAdminPassword: adminPassword, now: () => clock.now() });
  const config: Config = {
    adminPassword,
    host: '127.0.0.1',
    warnings: [],
    port: 0,
    publicUrl: 'https://oa.example.local',
    dataDir: '/tmp/bipolar-oa-test',
    downloadsDir: '/tmp/bipolar-oa-test-downloads',
    waitMaxSeconds: opts?.waitMaxSeconds ?? 30,
    dev: false,
    isProduction: false,
    trustProxy: false,
    brandName: 'Bipolar OA',
    brandSubtitle: '智能协同办公平台',
    nasAllowedRoots: opts?.nasAllowedRoots ?? [],
    nasMaxUploadBytes: opts?.nasMaxUploadBytes ?? 100 * 1024 * 1024,
    nasMaxAgentReadBytes: 256 * 1024,
    nasMaxAgentWriteBytes: 1024 * 1024,
  };
  const service = new BipolarService(db, clock, config, '1.0.0-test');
  const adminUser = db.prepare("SELECT * FROM users WHERE username = 'admin'").get() as UserRow;
  return {
    db,
    clock,
    config,
    service,
    adminUser,
    close: () => {
      service.dispose();
      service.notifier.wakeAll();
      db.close();
    },
  };
}

/** 仅用于测试中给刚创建的用户设置确定密码并清除 must_change_password（模拟员工已完成首次改密） */
export function activateTestUser(env: TestEnv, userId: number, password = 'UserPass#2026'): UserRow {
  const hash = hashPasswordSync(password);
  env.db.prepare('UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?').run(hash, userId);
  return env.db.prepare('SELECT * FROM users WHERE id = ?').get(userId) as UserRow;
}

export interface HttpTestServer {
  env: TestEnv;
  baseUrl: string;
  close(): Promise<void>;
}

export async function startHttpTestServer(opts?: {
  waitMaxSeconds?: number;
  nasAllowedRoots?: string[];
  nasMaxUploadBytes?: number;
}): Promise<HttpTestServer> {
  const env = createTestEnv(opts);
  let baseUrl = '';
  const app = createApp(env.service, { getFallbackBaseUrl: () => baseUrl });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  baseUrl = `http://127.0.0.1:${port}`;
  env.config.publicUrl = baseUrl;

  return {
    env,
    baseUrl,
    close: async () => {
      env.service.dispose();
      env.service.notifier.wakeAll();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      env.db.close();
    },
  };
}

/** 带 Cookie 会话保持的轻量 HTTP 客户端 */
export class CookieClient {
  cookie = '';

  constructor(private readonly baseUrl: string) {}

  async req<T = unknown>(
    method: string,
    path: string,
    body?: unknown,
    extraHeaders?: Record<string, string>,
  ): Promise<{ status: number; data: T; headers: Headers }> {
    const headers: Record<string, string> = {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(this.cookie ? { Cookie: this.cookie } : {}),
      ...extraHeaders,
    };
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) {
      const first = setCookie.split(';')[0];
      if (first.includes('bipolar_oa_session=')) {
        this.cookie = first.endsWith('=') ? '' : first;
      }
    }
    const text = await res.text();
    let data: unknown = text;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      /* plain text */
    }
    return { status: res.status, data: data as T, headers: res.headers };
  }

  async login(username: string, password: string) {
    return this.req('POST', '/api/login', { username, password });
  }
}

/** 向 /mcp 端点发送标准 JSON-RPC 请求（解析 JSON 或 text/event-stream 响应） */
export async function mcpCall(
  baseUrl: string,
  bearerToken: string,
  method: string,
  params: Record<string, unknown> = {},
): Promise<{ status: number; result?: unknown; error?: unknown; text?: string; isError?: boolean }> {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${bearerToken}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const raw = await res.text();
  if (!res.ok) {
    return { status: res.status, error: raw };
  }

  // StreamableHTTPServerTransport 可能返回 SSE 包装的 data: {...}
  let payload: { result?: { content?: { text?: string }[]; isError?: boolean; tools?: { name: string }[] }; error?: unknown } = {};
  if (raw.includes('data:')) {
    const lines = raw.split('\n').filter((l) => l.startsWith('data:'));
    for (const l of lines) {
      const jsonStr = l.slice(5).trim();
      if (!jsonStr) continue;
      try {
        payload = JSON.parse(jsonStr);
      } catch {
        /* ignore */
      }
    }
  } else if (raw.trim()) {
    payload = JSON.parse(raw);
  }
  const text = payload.result?.content?.[0]?.text;
  return {
    status: res.status,
    result: payload.result,
    error: payload.error,
    text,
    isError: payload.result?.isError,
  };
}
