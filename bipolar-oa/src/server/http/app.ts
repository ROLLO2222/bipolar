/**
 * Express 5 主应用装配：
 * - 安全响应头与严格 CSP（禁内联脚本、禁被 iframe 嵌套）；
 * - 精确 Origin CSRF 校验（写操作拦截跨站来源）；
 * - /healthz 无敏感信息健康探针；
 * - /mcp 无状态 Streamable HTTP MCP 接入端点（Bearer 令牌鉴权 + 9/12 工具动态装配）；
 * - /listen/:key 严格脱敏后台监听端点；
 * - /api/stream 逐用户、逐事件、逐字段裁剪的 SSE 实时流（含 25s 心跳级会话重验与断连钩子）；
 * - /api/* REST JSON 接口；
 * - 前端静态文件（生产 dist/web）或 Vite 开发中间件。
 */
import express, { type Request, type Response, type NextFunction } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { BipolarService } from '../core/service.js';
import { createMcpServer } from '../mcp/tools.js';
import { createApiRouter } from './api.js';
import { COOKIE_NAME, parseCookie } from './auth.js';
import { formatListen } from '../core/format.js';

export interface CreateAppOptions {
  /** 测试或自定义场景可提供动态端口基址（生产环境强制固定 config.publicUrl） */
  getFallbackBaseUrl?: () => string;
  staticDir?: string;
}

export function createApp(service: BipolarService, opts: CreateAppOptions = {}): express.Express {
  const app = express();
  app.disable('x-powered-by');
  if (service.config.trustProxy) {
    app.set('trust proxy', 1);
  }

  const getTrustedBaseUrl = (): string => {
    if (service.config.publicUrl) return service.config.publicUrl;
    if (opts.getFallbackBaseUrl) return opts.getFallbackBaseUrl();
    const host = service.config.host === '0.0.0.0' ? '127.0.0.1' : service.config.host;
    return `http://${host}:${service.config.port}`;
  };

  // 1. 统一安全响应头与严格 CSP（动态注入已授权 CodeDeck 实例 Origin 到 frame-src）
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const frameOrigins = service.codedeck.listAllowedFrameOrigins();
    const frameSrc = frameOrigins.length > 0 ? `'self' ${frameOrigins.join(' ')}` : "'self'";
    if (service.config.isProduction) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
      res.setHeader(
        'Content-Security-Policy',
        `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; frame-src ${frameSrc}; frame-ancestors 'none'; base-uri 'self'; object-src 'none'`,
      );
    } else {
      res.setHeader(
        'Content-Security-Policy',
        `default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self' ws: wss:; frame-src ${frameSrc}; frame-ancestors 'none'; base-uri 'self'; object-src 'none'`,
      );
    }
    next();
  });

  // 2. 精确 Origin 校验中间件（保护 /api 下的全部写操作，防跨站请求伪造 H1）
  const verifyOrigin = (req: Request, res: Response, next: NextFunction): void => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
      next();
      return;
    }
    const origin = req.headers.origin;
    if (!origin) {
      // 非浏览器客户端或同源无 Origin 请求放行（浏览器跨站 POST/PATCH/DELETE 必带 Origin）
      next();
      return;
    }
    const allowedOrigins = new Set<string>();
    if (service.config.publicUrl) {
      try {
        allowedOrigins.add(new URL(service.config.publicUrl).origin);
      } catch {
        /* ignore */
      }
    }
    const fallback = getTrustedBaseUrl();
    if (fallback) {
      try {
        allowedOrigins.add(new URL(fallback).origin);
      } catch {
        /* ignore */
      }
    }
    if (!service.config.isProduction && req.headers.host) {
      allowedOrigins.add(`http://${req.headers.host}`);
      allowedOrigins.add(`https://${req.headers.host}`);
    }
    if (!allowedOrigins.has(origin)) {
      res.status(403).json({ error: '请求来源（Origin）不被允许，已拒绝执行。' });
      return;
    }
    next();
  };

  app.use(express.json({ limit: '512kb' }));

  // 3. 无敏感信息健康检查探针
  app.get('/healthz', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, version: service.appVersion });
  });

  // 4. MCP 无状态 Streamable HTTP 端点（仅允许合法未撤销 Bearer 令牌接入）
  app.all('/mcp', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.method !== 'POST') {
      res.status(405).json({ error: '仅支持 POST /mcp（无状态 Streamable HTTP）。' });
      return;
    }
    const authHeader = req.headers.authorization ?? '';
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    const rawToken = match?.[1]?.trim();
    const auth = service.agents.authenticateBearerToken(rawToken);
    if (!auth.actor) {
      res.status(401).json({ error: auth.reason ?? '无效或已撤销的 Agent 令牌。' });
      return;
    }

    const mcpServer = createMcpServer(service, auth.actor, getTrustedBaseUrl());
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
      void transport.close().catch(() => {});
      void mcpServer.close().catch(() => {});
    });

    try {
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (e) {
      console.error('[mcp] 请求处理异常:', e instanceof Error ? e.message : String(e));
      if (!res.headersSent) {
        res.status(500).json({ error: 'MCP 处理失败。' });
      }
    }
  });

  // 5. 脱敏后台监听端点（/listen/:key，B5 绝不泄露话题标题）
  app.get('/listen/:key', async (req, res) => {
    const listenTimeoutMs = Math.max(120_000, (service.config.waitMaxSeconds + 30) * 1000);
    req.setTimeout(listenTimeoutMs);
    res.setTimeout(listenTimeoutMs);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    const ac = new AbortController();
    req.on('close', () => ac.abort());
    try {
      const result = await service.chat.listen(String(req.params.key), ac.signal);
      if (!res.writableEnded) res.end(formatListen(result));
    } catch (e) {
      if (!res.writableEnded) {
        res.status(500).end('STOP：监听服务发生内部错误，请稍后重试。');
      }
    }
  });

  // 6. SSE 实时推送流（B5：逐事件裁剪、presence.roomIds 逐项裁剪、心跳重验会话、账号停用立即断开）
  app.get('/api/stream', (req, res) => {
    const cookieToken = parseCookie(req.headers.cookie, COOKIE_NAME);
    const user = service.auth.authenticateSession(cookieToken);
    if (!user) {
      res.status(401).json({ error: '未登录或会话已失效。' });
      return;
    }
    if (user.must_change_password === 1) {
      res.status(403).json({ code: 'must_change_password', error: '请先完成密码修改。' });
      return;
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
    res.write(': connected\n\n');

    let closed = false;
    const closeStream = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      unsubEvents();
      unsubDisconnect();
      if (!res.writableEnded) res.end();
    };

    const ensureStillValid = (): boolean => {
      const fresh = service.auth.authenticateSession(cookieToken);
      if (!fresh || fresh.id !== user.id || fresh.must_change_password === 1) {
        closeStream();
        return false;
      }
      return true;
    };

    const unsubEvents = service.notifier.subscribe((ev) => {
      if (closed || !ensureStillValid()) return;
      const filtered = service.policy.filterSseEventForUser(user.id, ev);
      if (!filtered) return;
      try {
        res.write(`data: ${JSON.stringify(filtered)}\n\n`);
      } catch {
        closeStream();
      }
    });

    const unsubDisconnect = service.notifier.onUserDisconnect((uid) => {
      if (uid === user.id) closeStream();
    });

    const heartbeat = setInterval(() => {
      if (closed || !ensureStillValid()) return;
      try {
        res.write(': ping\n\n');
      } catch {
        closeStream();
      }
    }, 25_000);
    heartbeat.unref?.();

    req.on('close', closeStream);
  });

  // 7. REST JSON API
  app.use('/api', verifyOrigin, createApiRouter(service, getTrustedBaseUrl));

  // 8. 生产前端静态资源托管（SPA fallback）
  const staticDir = opts.staticDir ?? path.resolve(process.cwd(), 'dist/web');
  if (!service.config.dev && fs.existsSync(staticDir)) {
    app.use(express.static(staticDir));
    app.get(/^\/(?!api|mcp|listen|healthz).*/, (_req, res) => {
      const indexHtml = path.join(staticDir, 'index.html');
      if (fs.existsSync(indexHtml)) res.sendFile(indexHtml);
      else res.status(404).end('Frontend not built.');
    });
  }

  return app;
}
