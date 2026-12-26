/**
 * Bipolar Connector 本地服务（支持 Electron 桌面内嵌模式与纯 Node Headless 模式，P0-2）。
 * 安全防线：
 * 1. 仅监听 127.0.0.1；
 * 2. 强校验 Host 为 127.0.0.1:<port> 或 localhost:<port>（防 DNS Rebinding）；
 * 3. 拒绝一切非同源 Origin 与 Sec-Fetch-Site: cross-site（防 CSRF）；
 * 4. 所有 /api/*（含 /api/stream）强制校验随机 32 字节 X-Connector-Secret（timingSafeEqual）；
 * 5. 请求体硬上限 1MB；POST /api/bindings 绝不回显明文 oaToken。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConnectorEngine } from './connector.mjs';
import { listOaProjects } from './mcp-client.mjs';
import { checkLocalCliEnvironment } from './runners.mjs';
import { scanAllLocalSessions } from './session-scanner.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const MAX_BODY_BYTES = 1024 * 1024; // 1MB

const MIME_MAP = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
};

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        const err = new Error('请求体超出 1MB 限制');
        err.statusCode = 413;
        req.destroy();
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        const err = new Error('无效的 JSON 请求体');
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(data));
}

function timingSafeMatch(expected, actual) {
  if (typeof actual !== 'string' || !actual) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/** 创建并启动本地受控连接器服务，供 Electron 主进程与独立 Node 模式复用 */
export async function createConnectorServer({
  dataDir,
  port = 8799,
  secret,
  cryptoAdapter = null,
  onNotify = null,
  autoStartListeners = true,
  appVersion = '1.0.0',
  mcpClient = null,
  sessionRunner = null,
} = {}) {
  const resolvedDataDir = dataDir || process.env.CONNECTOR_DATA_DIR || path.join(rootDir, 'data');
  const connectorSecret = secret || process.env.CONNECTOR_SECRET || crypto.randomBytes(32).toString('hex');
  const engine = new ConnectorEngine(resolvedDataDir, {
    cryptoAdapter,
    onNotify,
    mcpClient,
    sessionRunner,
  });

  let boundPort = port;
  const publicDir = path.join(rootDir, 'public');

  const isAllowedHost = (hostHeader) => {
    if (!hostHeader) return false;
    const h = String(hostHeader).toLowerCase();
    return h === `127.0.0.1:${boundPort}` || h === `localhost:${boundPort}`;
  };

  const isAllowedOrigin = (originHeader) => {
    if (!originHeader) return true;
    const o = String(originHeader).toLowerCase();
    return o === `http://127.0.0.1:${boundPort}` || o === `http://localhost:${boundPort}`;
  };

  const server = http.createServer(async (req, res) => {
    // 1. 通用安全响应头（禁被任意页面 iframe 嵌套，禁嗅探）
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; object-src 'none'",
    );

    // 2. 防 DNS Rebinding：严格校验 Host
    if (!isAllowedHost(req.headers.host)) {
      return sendJson(res, 403, { error: '禁止的 Host 来源（仅允许本机 127.0.0.1 访问）' });
    }

    // 3. 防跨站 CSRF：校验 Origin 与 Sec-Fetch-Site
    if (!isAllowedOrigin(req.headers.origin)) {
      return sendJson(res, 403, { error: '禁止跨站 Origin 访问本机连接器' });
    }
    const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
    if (fetchSite === 'cross-site') {
      return sendJson(res, 403, { error: '已拦截跨站请求（Sec-Fetch-Site: cross-site）' });
    }

    const url = new URL(req.url || '/', `http://127.0.0.1:${boundPort}`);

    try {
      // /healthz 不暴露敏感数据，仅用于存活探针
      if (req.method === 'GET' && url.pathname === '/healthz') {
        return sendJson(res, 200, { ok: true, version: appVersion, bindings: engine.bindings.length });
      }

      // 4. 所有 /api/* 接口（含 /api/stream SSE）强制校验 X-Connector-Secret
      if (url.pathname.startsWith('/api/')) {
        const provided = req.headers['x-connector-secret'];
        if (!timingSafeMatch(connectorSecret, Array.isArray(provided) ? provided[0] : provided)) {
          return sendJson(res, 401, { error: '缺少或无效的本机访问密钥（X-Connector-Secret）' });
        }

        if (req.method === 'GET' && url.pathname === '/api/state') {
          return sendJson(res, 200, {
            version: appVersion,
            platform: process.platform,
            arch: process.arch,
            homeDir: os.homedir(),
            bindings: engine.getPublicState(),
            settings: engine.getSettings(),
          });
        }

        if (req.method === 'GET' && url.pathname === '/api/env-check') {
          const envReport = await checkLocalCliEnvironment(engine.settings.customBins || {});
          return sendJson(res, 200, envReport);
        }

        if (req.method === 'GET' && url.pathname === '/api/local-sessions') {
          return sendJson(res, 200, scanAllLocalSessions(120));
        }

        if (req.method === 'PUT' && url.pathname === '/api/settings') {
          const body = await readBody(req);
          const updated = engine.updateSettings(body);
          return sendJson(res, 200, { settings: updated });
        }

        if (req.method === 'POST' && url.pathname === '/api/oa/projects') {
          const body = await readBody(req);
          const oaUrl = String(body.oaUrl || '').trim();
          const token = String(body.oaToken || '').trim();
          if (!/^https?:\/\/[^/\s]+/i.test(oaUrl) || !token) {
            return sendJson(res, 400, { error: '请先填写合法的 OA 服务地址与 Agent 令牌' });
          }
          const result = await listOaProjects(oaUrl, token);
          return sendJson(res, 200, result);
        }

        if (req.method === 'POST' && url.pathname === '/api/control/pause-all') {
          engine.stopAllListeners();
          return sendJson(res, 200, { ok: true, bindings: engine.getPublicState() });
        }

        if (req.method === 'POST' && url.pathname === '/api/control/resume-all') {
          await engine.startAllEnabled();
          return sendJson(res, 200, { ok: true, bindings: engine.getPublicState() });
        }

        if (req.method === 'GET' && url.pathname === '/api/stream') {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-store',
            Connection: 'keep-alive',
          });
          const push = (state) => {
            try {
              res.write(`data: ${JSON.stringify({ bindings: state, settings: engine.getSettings() })}\n\n`);
            } catch {
              /* ignore */
            }
          };
          push(engine.getPublicState());
          const unsub = engine.subscribe(push);
          const hb = setInterval(() => {
            try {
              res.write(': ping\n\n');
            } catch {
              /* ignore */
            }
          }, 20_000);
          req.on('close', () => {
            clearInterval(hb);
            unsub();
          });
          return;
        }

        if (req.method === 'POST' && url.pathname === '/api/bindings') {
          const body = await readBody(req);
          const savedPublic = engine.upsertBinding(body);
          if (savedPublic.enabled) {
            void engine.startListener(savedPublic.id).catch(() => {});
          } else {
            engine.stopListener(savedPublic.id);
          }
          return sendJson(res, 201, { binding: savedPublic, bindings: engine.getPublicState() });
        }

        const matchBind = /^\/api\/bindings\/([^/]+)(?:\/([^/]+))?$/.exec(url.pathname);
        if (matchBind) {
          const id = decodeURIComponent(matchBind[1]);
          const action = matchBind[2];

          if (req.method === 'DELETE' && !action) {
            engine.removeBinding(id);
            return sendJson(res, 200, { ok: true, bindings: engine.getPublicState() });
          }
          if (req.method === 'POST' && action === 'start') {
            const resStart = await engine.startListener(id);
            return sendJson(res, 200, { ok: true, ...resStart });
          }
          if (req.method === 'POST' && action === 'stop') {
            engine.stopListener(id);
            return sendJson(res, 200, { ok: true });
          }
          if (req.method === 'POST' && action === 'kill') {
            engine.stopRunningProcess(id);
            return sendJson(res, 200, { ok: true });
          }
          if (req.method === 'POST' && action === 'trigger') {
            const body = await readBody(req);
            const out = await engine.enqueueWake(id, {
              guidanceNote: String(body.guidance || '').trim(),
              manual: true,
              forceThreadId: body.threadId ? String(body.threadId).trim() : null,
            });
            return sendJson(res, 200, { ok: true, ...out });
          }
          if (req.method === 'POST' && action === 'approve-draft') {
            const body = await readBody(req);
            const out = await engine.approveDraftAndSend(id, body.body);
            return sendJson(res, 200, { ok: true, ...out });
          }
          if (req.method === 'POST' && action === 'discard-draft') {
            const out = engine.discardDraft(id);
            return sendJson(res, 200, { ok: true, ...out });
          }
        }

        return sendJson(res, 404, { error: '未知接口路径' });
      }

      // 5. 托管静态前端资源（严禁内联 secret，且严防路径穿越）
      const reqRel = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '');
      const resolvedFile = path.resolve(publicDir, reqRel);
      if (!resolvedFile.startsWith(publicDir + path.sep) || !fs.existsSync(resolvedFile) || !fs.statSync(resolvedFile).isFile()) {
        const indexFile = path.join(publicDir, 'index.html');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(fs.readFileSync(indexFile));
        return;
      }
      const ext = path.extname(resolvedFile).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME_MAP[ext] || 'application/octet-stream',
        'Cache-Control': 'no-store',
      });
      res.end(fs.readFileSync(resolvedFile));
    } catch (err) {
      const status = err.statusCode || 400;
      sendJson(res, status, { error: err.message || String(err) });
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const addr = server.address();
      boundPort = typeof addr === 'object' && addr ? addr.port : port;
      resolve();
    });
  });

  if (autoStartListeners) {
    void engine.startAllEnabled();
  }

  return {
    server,
    engine,
    port: boundPort,
    secret: connectorSecret,
    url: `http://127.0.0.1:${boundPort}`,
    close: () =>
      new Promise((resolve) => {
        engine.stopAllListeners();
        server.close(() => resolve());
      }),
  };
}

// 直接以 `node src/server.mjs` 运行时的 Headless 入口
const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  const envPort = Number(process.env.CONNECTOR_PORT || 8799);
  createConnectorServer({ port: envPort }).then((inst) => {
    console.log(`[bipolar-connector] 本地监听服务已启动：${inst.url}`);
    if (!process.env.CONNECTOR_SECRET) {
      console.log(`[bipolar-connector] 本次一次性访问密钥（在浏览器弹窗输入）：${inst.secret}`);
    }
    const shutdown = () => {
      void inst.close().then(() => process.exit(0));
    };
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
  });
}
