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
import { OaAccountStore, OaHttpClient, normalizeOaBaseUrl } from './oa-account.mjs';
import { OaNasProxy } from './oa-nas-proxy.mjs';
import { McpInstaller } from './mcp-installer.mjs';
import { ConnectorEngine } from './connector.mjs';
import { getOaAgentProfile, listOaProjects } from './mcp-client.mjs';
import { checkLocalCliEnvironment, SUPPORTED_TOOLS, validateSessionId } from './runners.mjs';
import { redactSecrets } from './secret-store.mjs';
import { scanAllLocalSessions } from './session-scanner.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const DEFAULT_APP_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8')).version || '1.1.0';
  } catch {
    return '1.1.0';
  }
})();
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
        req.resume();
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

/** 剥离当前请求作用域内的原始令牌并叠加通用脱敏，确保任意前缀令牌绝不回显 */
function scrubErrorWithToken(rawMessage, token) {
  let msg = String(rawMessage ?? '');
  if (token) {
    msg = msg.split(token).join('[已脱敏]');
  }
  return redactSecrets(msg);
}

/** 创建并启动本地受控连接器服务，供 Electron 主进程与独立 Node 模式复用 */
export async function createConnectorServer({
  dataDir,
  port = 8799,
  secret,
  desktopInternalSecret,
  homeDir = os.homedir(),
  fetchImpl = fetch,
  onDownloaded,
  cryptoAdapter = null,
  onNotify = null,
  autoStartListeners = true,
  appVersion = DEFAULT_APP_VERSION,
  mcpClient = null,
  sessionRunner = null,
  projectsFetcher = null,
  profileFetcher = null,
} = {}) {
  const fetchOaProjects = typeof projectsFetcher === 'function' ? projectsFetcher : listOaProjects;
  const fetchOaProfile = typeof profileFetcher === 'function' ? profileFetcher : getOaAgentProfile;
  const resolvedDataDir = dataDir || process.env.CONNECTOR_DATA_DIR || path.join(rootDir, 'data');
  const connectorSecret = secret || process.env.CONNECTOR_SECRET || crypto.randomBytes(32).toString('hex');
  const engine = new ConnectorEngine(resolvedDataDir, {
    cryptoAdapter,
    onNotify,
    mcpClient,
    sessionRunner,
  });

  const oaAccountStore = new OaAccountStore(path.join(resolvedDataDir, 'oa-account.json'), cryptoAdapter);
  const oaClient = new OaHttpClient(oaAccountStore, { fetchImpl });
  const nasProxy = new OaNasProxy(oaClient, oaAccountStore, { fetchImpl, onDownloaded });
  const mcpInstaller = new McpInstaller({ homeDir });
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
    const url = URL.parse(req.url || '/', `http://127.0.0.1:${boundPort}`);
    if (!url) return sendJson(res, 400, { error: '无效的请求地址' });
    const media = url.pathname.startsWith('/media/');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (media) {
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    } else {
      res.setHeader('Content-Security-Policy',
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self'; frame-src 'self'; object-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'");
    }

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

    try {
      if (media) {
        if (!['GET', 'HEAD'].includes(req.method)) return sendJson(res, 405, { error: '仅支持 GET/HEAD' });
        return await nasProxy.streamMediaTicket(url.pathname.slice(7), req, res);
      }
      // /healthz 不暴露敏感数据，仅用于存活探针
      if (req.method === 'GET' && url.pathname === '/healthz') {
        return sendJson(res, 200, { ok: true, version: appVersion, bindings: engine.bindings.length });
      }

      // 4. 所有 /api/* 接口（含 /api/stream SSE）强制校验 X-Connector-Secret
      if (url.pathname.startsWith('/api/')) {
        const internal = url.pathname.startsWith('/api/internal/');
        if (internal && (!desktopInternalSecret || !timingSafeMatch(desktopInternalSecret, req.headers['x-desktop-internal-secret']))) {
          return sendJson(res, 403, { error: '仅允许桌面主进程访问' });
        }
        const provided = req.headers['x-connector-secret'];
        if (!timingSafeMatch(connectorSecret, Array.isArray(provided) ? provided[0] : provided)) {
          return sendJson(res, 401, { code: 'connector_auth', error: '缺少或无效的本机访问密钥（X-Connector-Secret）' });
        }

        if (req.method === 'GET' && url.pathname === '/api/state') {
          return sendJson(res, 200, {
            version: appVersion,
            platform: process.platform,
            arch: process.arch,
            homeDir,
            oaAccount: oaAccountStore.getPublicState(),
            transfers: nasProxy.getTransfers(),
            capabilities: { isDesktop: Boolean(desktopInternalSecret) },
            bindings: engine.getPublicState(),
            settings: engine.getSettings(),
          });
        }

        const { pathname, searchParams } = url;
        const route = req.method + ' ' + pathname;
        const ok = data => sendJson(res, 200, data);
        const disk = /^\/api\/internal\/nas\/spaces\/(\d+)\/(upload|download)-disk$/.exec(pathname);
        if (disk && req.method === 'POST') {
          const body = await readBody(req);
          if (body.accountEpoch !== undefined && body.accountEpoch !== oaAccountStore.getEpoch()) {
            return sendJson(res, 409, { error: '账号已变更，请重新选择' });
          }
          const input = { ...body, spaceId: disk[1] };
          const task = disk[2] === 'upload' ? nasProxy.startDiskUpload(input) : nasProxy.startDiskDownload(input);
          return sendJson(res, 202, task);
        }
        if (route === 'GET /api/oa/auth/status') return ok(oaAccountStore.getPublicState());
        if (route === 'POST /api/oa/auth/login') return ok(await oaClient.login(await readBody(req)));
        if (route === 'POST /api/oa/auth/refresh') return ok(await oaClient.refreshSession());
        if (route === 'POST /api/oa/auth/logout') return ok(await oaClient.logout());
        if (route === 'GET /api/oa/my-agents') {
          const { oaUrl } = oaAccountStore.getCredentials();
          const agents = await oaClient.listMyAgents();
          return ok({ oaUrl, agents });
        }
        if (route === 'GET /api/nas/status') return ok(await nasProxy.getStatus());
        if (route === 'GET /api/nas/spaces') return ok(await nasProxy.listSpaces());
        const revoke = /^\/api\/nas\/media-ticket\/([a-f0-9]{64})$/.exec(pathname);
        if (req.method === 'DELETE' && revoke) {
          nasProxy.tickets.revoke(revoke[1]);
          return ok({ ok: true });
        }
        const nas = /^\/api\/nas\/spaces\/(\d+)\/(.+)$/.exec(pathname);
        if (nas) {
          const [, sid, action] = nas;
          const relPath = searchParams.get('path') || '';
          switch (req.method + ' ' + action) {
            case 'GET files': return ok(await nasProxy.listFiles(sid, relPath));
            case 'GET preview': return ok(await nasProxy.getPreviewJson(sid, relPath));
            case 'POST media-ticket': return ok(nasProxy.issueMediaTicket(sid, await readBody(req)));
            case 'POST mkdir': {
              const { dir, name } = await readBody(req);
              return ok(await nasProxy.mkdir(sid, dir, name));
            }
            case 'POST rename': {
              const { path, newName } = await readBody(req);
              return ok(await nasProxy.rename(sid, path, newName));
            }
            case 'DELETE entry': return ok(await nasProxy.deleteEntry(sid, relPath));
            case 'POST upload-stream':
              return ok(await nasProxy.proxyDirectUploadStream(sid, searchParams.get('dir') || '', searchParams.get('name') || '', req));
            case 'POST uploads/init': return ok(await nasProxy.initChunkUpload(sid, await readBody(req)));
          }
          const upload = /^uploads\/([\w-]+)(?:\/(complete|chunk))?$/.exec(action);
          if (upload) {
            const [, uid, operation] = upload;
            if (req.method === 'PUT' && operation === 'chunk') {
              return ok(await nasProxy.proxyUploadChunkStream(sid, uid, searchParams.get('offset'), req));
            }
            if (req.method === 'POST' && operation === 'complete') return ok(await nasProxy.completeChunkUpload(sid, uid));
            if (req.method === 'DELETE' && !operation) return ok(await nasProxy.abortChunkUpload(sid, uid));
          }
        }
        if (route === 'GET /api/transfers') return ok({ transfers: nasProxy.getTransfers() });
        if (route === 'POST /api/transfers/clear-finished') {
          nasProxy.clearFinished();
          return ok({ transfers: nasProxy.getTransfers() });
        }
        const cancel = /^\/api\/transfers\/([\w-]+)\/cancel$/.exec(pathname);
        if (req.method === 'POST' && cancel) return ok({ canceled: await nasProxy.cancelTransfer(cancel[1]) });
        if (route === 'GET /api/mcp-config/status') return ok(mcpInstaller.getStatus());
        if (route === 'POST /api/mcp-config/install') {
          const { target, bindingId } = await readBody(req);
          const b = engine.bindings.find(x => x.id === bindingId);
          if (!b?.oaToken || b.tokenLocked) return sendJson(res, 400, { error: '请选择令牌可用的已有绑定' });
          return ok(mcpInstaller.install({ target, oaUrl: b.oaUrl, oaToken: b.oaToken }));
        }
        if (route === 'POST /api/mcp-config/remove') return ok(mcpInstaller.remove(await readBody(req)));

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

        // 复用相同同地址校验逻辑解析 OA 地址与令牌（供 /api/oa/projects 与 /api/oa/agent-profile 共用）
        const resolveOaCredsFromBody = (body) => {
          const oaUrl = normalizeOaBaseUrl(body.oaUrl);
          let token = String(body.oaToken || '').trim();
          const bindingId = typeof body.bindingId === 'string' ? body.bindingId.trim() : '';

          if (!oaUrl) {
            return { errorStatus: 400, errorBody: { error: '请先填写合法的 OA 服务地址（以 http:// 或 https:// 开头，不含查询参数）' } };
          }
          let targetOaUrl = oaUrl;
          if (!token && bindingId) {
            const existing = engine.bindings.find((b) => b.id === bindingId);
            if (!existing) {
              return { errorStatus: 404, errorBody: { error: '未找到对应的已有绑定，请重新填写 OA Agent 令牌', needToken: true } };
            }
            if (existing.tokenLocked || !existing.oaToken) {
              return { errorStatus: 400, errorBody: { error: '原绑定的令牌已锁定或为空，请重新填入 OA Agent 令牌', needToken: true } };
            }
            const existingBaseUrl = normalizeOaBaseUrl(existing.oaUrl);
            if (!existingBaseUrl || existingBaseUrl !== oaUrl) {
              return {
                errorStatus: 400,
                errorBody: { error: '检测到 OA 服务地址已变更，为保护凭据安全请重新填写新环境的 Agent 令牌', needToken: true },
              };
            }
            targetOaUrl = existingBaseUrl;
            token = existing.oaToken;
          }
          if (!token) {
            return { errorStatus: 400, errorBody: { error: '请先粘贴 OA Agent 令牌后再继续', needToken: true } };
          }
          return { targetOaUrl, token };
        };

        if (req.method === 'POST' && url.pathname === '/api/oa/agent-profile') {
          const body = await readBody(req);
          const resolved = resolveOaCredsFromBody(body);
          if (resolved.errorStatus) return sendJson(res, resolved.errorStatus, resolved.errorBody);
          const { targetOaUrl, token } = resolved;
          try {
            const profile = await fetchOaProfile(targetOaUrl, token);
            const safeProjects = Array.isArray(profile?.authorizedProjects)
              ? profile.authorizedProjects.map((p) => ({
                  slug: scrubErrorWithToken(p?.slug || '', token),
                  name: scrubErrorWithToken(p?.name || p?.slug || '', token),
                  typeLabel: scrubErrorWithToken(p?.typeLabel || '', token),
                }))
              : [];
            const safeAgent = profile?.agent
              ? {
                  id: profile.agent.id,
                  name: scrubErrorWithToken(profile.agent.name || '', token),
                  dutySummary: scrubErrorWithToken(profile.agent.dutySummary || '', token),
                  isBrain: !!profile.agent.isBrain,
                  departmentName: profile.agent.departmentName ? scrubErrorWithToken(profile.agent.departmentName, token) : null,
                  positionTitle: profile.agent.positionTitle ? scrubErrorWithToken(profile.agent.positionTitle, token) : null,
                  ownerDisplayName: scrubErrorWithToken(profile.agent.ownerDisplayName || '', token),
                }
              : null;
            return sendJson(res, 200, {
              legacyOaServer: !!profile?.legacyOaServer,
              legacyTokenUnsupported: !!profile?.legacyTokenUnsupported,
              agent: safeAgent,
              defaultSessionName: scrubErrorWithToken(profile?.defaultSessionName || '', token),
              authorizedProjects: safeProjects,
            });
          } catch (fetchErr) {
            const status = fetchErr.statusCode || (fetchErr.status === 401 || fetchErr.status === 403 ? fetchErr.status : 400);
            return sendJson(res, status, { error: scrubErrorWithToken(fetchErr.message || String(fetchErr), token) });
          }
        }

        if (req.method === 'POST' && url.pathname === '/api/oa/projects') {
          const body = await readBody(req);
          const resolved = resolveOaCredsFromBody(body);
          if (resolved.errorStatus) return sendJson(res, resolved.errorStatus, resolved.errorBody);
          const { targetOaUrl, token } = resolved;
          try {
            const result = await fetchOaProjects(targetOaUrl, token);
            const safeProjects = Array.isArray(result?.projects)
              ? result.projects.map((p) => ({
                  slug: scrubErrorWithToken(p?.slug || '', token),
                  name: scrubErrorWithToken(p?.name || p?.slug || '', token),
                  typeLabel: scrubErrorWithToken(p?.typeLabel || '', token),
                }))
              : [];
            return sendJson(res, 200, { projects: safeProjects });
          } catch (fetchErr) {
            const status = fetchErr.statusCode || (fetchErr.status === 401 || fetchErr.status === 403 ? fetchErr.status : 400);
            return sendJson(res, status, { error: scrubErrorWithToken(fetchErr.message || String(fetchErr), token) });
          }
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
          const broadcast = (payload) => {
            try {
              res.write(`data: ${JSON.stringify(payload)}\n\n`);
            } catch {
              /* ignore */
            }
          };
          const accountChanged = oaAccount => broadcast({ type: 'oa-account', oaAccount });
          const transferChanged = transfers => broadcast({ type: 'transfer', transfers });
          accountChanged(oaAccountStore.getPublicState());
          transferChanged(nasProxy.getTransfers());
          const unsubAccount = oaAccountStore.subscribe(accountChanged);
          const unsubTransfers = nasProxy.subscribeTransfers(transferChanged);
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
            unsubAccount();
            unsubTransfers();
          });
          return;
        }

        if (req.method === 'POST' && url.pathname === '/api/bindings/from-account') {
          const startEpoch = oaAccountStore.getEpoch();
          const { oaUrl, cookie } = oaAccountStore.getCredentials();
          if (oaAccountStore.state.mustChangePassword) {
            return sendJson(res, 403, { error: '请先在 OA 完成首次改密后再绑定岗位' });
          }
          const body = await readBody(req);
          if (body.id) {
            return sendJson(res, 400, { error: '免令牌选岗位仅支持新建绑定，编辑既有绑定请使用常规保存' });
          }
          const agentId = Number(body.agentId);
          if (!Number.isInteger(agentId) || agentId <= 0) {
            return sendJson(res, 400, { error: '请选择有效的岗位 Agent' });
          }
          const tool = body.tool ? String(body.tool).trim() : 'codex';
          if (!SUPPORTED_TOOLS.includes(tool)) {
            return sendJson(res, 400, { error: '不支持的客户端工具类型' });
          }
          validateSessionId(String(body.agentSessionId ?? '').trim());
          if (body.cwd !== undefined && (typeof body.cwd !== 'string' || body.cwd.includes('\0'))) {
            return sendJson(res, 400, { error: '工作目录路径格式无效' });
          }
          const projectSlug = String(body.projectSlug ?? '').trim();
          const scopeMode =
            body.scopeMode === 'single' ? 'single' : body.scopeMode === 'all' ? 'all' : projectSlug ? 'single' : 'all';
          if (scopeMode === 'single' && !projectSlug) {
            return sendJson(res, 400, { error: '限定单项目模式下必须提供协作项目 slug' });
          }
          const cleanOaSessionName = String(body.oaSessionName ?? '').trim();
          if (cleanOaSessionName && !/^[A-Za-z0-9\u4e00-\u9fa5_.-]{1,40}$/.test(cleanOaSessionName)) {
            return sendJson(res, 400, { error: 'OA 会话名仅支持 1–40 位字母、数字、中文、下划线、点或连字符' });
          }

          const myAgents = await oaClient.listMyAgents();
          const targetAgent = myAgents.find((a) => a.id === agentId);
          if (!targetAgent) {
            return sendJson(res, 404, { error: '未在当前登录账号下找到该可用岗位 Agent' });
          }
          if (oaAccountStore.getEpoch() !== startEpoch) {
            return sendJson(res, 409, { error: '员工会话已变更，请重试' });
          }

          const hostTag = os.hostname().replace(/[^\w.-]/g, '').slice(0, 24) || 'local';
          const tokenLabel = `Bipolar Desktop · ${hostTag} (${tool.toUpperCase()})`.slice(0, 60);
          const issued = await oaClient.issueAgentToken(agentId, { label: tokenLabel, purpose: 'interactive' });
          const rawToken = issued.token;
          let savedPublic;
          try {
            if (oaAccountStore.getEpoch() !== startEpoch) {
              const epochErr = new Error('员工会话已变更，请重试');
              epochErr.statusCode = 409;
              throw epochErr;
            }
            const resolvedSessionName =
              cleanOaSessionName || (targetAgent.isBrain ? 'brain' : `worker-${targetAgent.id}`);
            savedPublic = engine.upsertBinding({
              ...body,
              id: undefined,
              oaUrl,
              oaToken: rawToken,
              tool,
              scopeMode,
              projectSlug: scopeMode === 'single' ? projectSlug : '',
              label: String(body.label || '').trim() || targetAgent.name,
              agentName: targetAgent.name,
              departmentName: targetAgent.departmentName || '',
              oaSessionName: resolvedSessionName,
              oaRole:
                String(body.oaRole || '').trim() ||
                targetAgent.dutySummary ||
                targetAgent.positionTitle ||
                '专职执行',
            });
          } catch (saveErr) {
            await oaClient.revokeTokenBestEffort(oaUrl, cookie, issued.tokenRecord?.id);
            const cleanErr = new Error(scrubErrorWithToken(saveErr.message || String(saveErr), rawToken));
            cleanErr.statusCode = saveErr.statusCode || 400;
            throw cleanErr;
          }

          if (savedPublic.enabled) {
            void engine.startListener(savedPublic.id).catch(() => {});
          }

          const rawTargets = Array.isArray(body.syncMcpTargets) ? body.syncMcpTargets : [];
          const validTargets = [...new Set(rawTargets.filter((t) => t === 'codex' || t === 'claude'))];
          const mcpSync = { attempted: validTargets, succeeded: [], errors: [] };
          for (const target of validTargets) {
            try {
              mcpInstaller.install({ target, oaUrl, oaToken: rawToken });
              mcpSync.succeeded.push(target);
            } catch (mcpErr) {
              mcpSync.errors.push({
                target,
                error: scrubErrorWithToken(mcpErr.message || String(mcpErr), rawToken),
              });
            }
          }

          return sendJson(res, 201, { binding: savedPublic, bindings: engine.getPublicState(), mcpSync });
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

          if (req.method === 'POST' && action === 'thread-context') {
            return ok(await engine.refreshThreadContext(id, await readBody(req)));
          }
          if (req.method === 'POST' && action === 'direct-reply') {
            const out = await engine.sendDirectReply(id, await readBody(req), oaClient);
            return sendJson(res, out.suggestUserMode ? 409 : 200, out);
          }
          if (action === 'local-nas-task') {
            if (req.method === 'DELETE') {
              return ok(engine.clearLocalNasTask(id));
            }
            if (req.method === 'POST') {
              const body = await readBody(req);
              const b = engine.bindings.find((x) => x.id === id);
              if (!b) return sendJson(res, 404, { error: '未找到该绑定' });
              const rt = engine.getRuntime(id);
              if (rt.running || rt.sending) {
                return sendJson(res, 409, { error: '当前会话正在执行任务或发送回复，请等待完成或先点击「强停进程树」' });
              }
              let mcpSynced = false;
              let mcpSyncError = '';
              if (body.syncMcp === true && (b.tool === 'codex' || b.tool === 'claude')) {
                if (!b.oaToken || b.tokenLocked) {
                  mcpSyncError = '绑定令牌已锁定，无法自动写入 MCP 配置';
                } else {
                  try {
                    mcpInstaller.install({ target: b.tool, oaUrl: b.oaUrl, oaToken: b.oaToken });
                    mcpSynced = true;
                  } catch (mcpErr) {
                    mcpSyncError = scrubErrorWithToken(mcpErr.message || String(mcpErr), b.oaToken);
                  }
                }
              }
              const { task, done } = engine.startLocalNasTask(id, body);
              done.catch(() => {});
              return sendJson(res, 202, { ok: true, task, mcpSynced, ...(mcpSyncError ? { mcpSyncError } : {}) });
            }
          }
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
      if (res.headersSent || res.destroyed) return res.destroy();
      const status = err.statusCode || 400;
      if (status === 413) res.setHeader('Connection', 'close');
      sendJson(res, status, { error: redactSecrets(err.message || String(err)) });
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
    engine, oaAccountStore, oaClient, nasProxy, mcpInstaller,
    port: boundPort,
    secret: connectorSecret,
    url: `http://127.0.0.1:${boundPort}`,
    close: async () => {
      engine.stopAllListeners();
      const cleanup = nasProxy.abortAllTransfers();
      const stopped = new Promise(resolve => server.close(resolve));
      server.closeAllConnections();
      await Promise.all([cleanup, stopped]);
    },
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
