/**
 * 网页端与未来移动端统一 REST JSON API 路由（覆盖全部 18 页面 + 实时流转看板）。
 *
 * 安全铁律（H1 / H2 / H3 / B5）：
 * 1. 所有接口均返回 Cache-Control: no-store，明文初始密码与新签发令牌仅在成功响应中返回一次；
 * 2. 所有写接口强制校验登录会话、must_change_password 拦截（在 app.ts 统一执行）与精确 Origin 校验；
 * 3. 所有资源访问均通过核心层 PolicyEngine 逐对象鉴权，绝不跳过 core 层直读数据库。
 */
import express, { type Request, type Response, type NextFunction } from 'express';
import type { BipolarService } from '../core/service.js';
import type { UserRow } from '../core/context.js';
import { COOKIE_NAME, parseCookie } from './auth.js';
import { HubError, invalid } from '../core/errors.js';
import { getDownloadsCatalog, resolveDownloadFile } from '../core/downloads.js';
import { ROOM_OVERRIDABLE } from '../core/limits.js';
import type { SessionInfo } from '../../shared/audit.js';
import type { GrantLevel, ScopeDimension, UserRole } from '../../shared/org.js';
import type { GrantSubjectType, ProjectAccessMode, ProjectType } from '../../shared/chat.js';
import type { TokenPurpose } from '../../shared/agent.js';
import type {
  CodeDeckProviderId,
  CodeDeckSandboxMode,
  CodeDeckSharedAccessMode,
} from '../../shared/codedeck.js';
import type {
  NasAccessLevel,
  NasBatchMountItemInput,
  NasBatchSpaceItemInput,
  NasDenySubjectType,
  NasGrantSubjectType,
  NasProtocol,
  NasSpaceType,
} from '../../shared/nas.js';

export interface AuthedRequest extends Request {
  user?: UserRow;
  sessionCookie?: string;
}

function intParam(raw: unknown, name: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw invalid(`无效的参数 ${name}`);
  return n;
}

function asyncHandler(fn: (req: AuthedRequest, res: Response) => void | Promise<void>) {
  return (req: AuthedRequest, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req, res)).catch(next);
  };
}

export function setSessionCookie(res: Response, token: string, secure: boolean): void {
  res.cookie(COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure,
    path: '/',
    maxAge: 30 * 24 * 60 * 60 * 1000,
  });
}

export function clearSessionCookie(res: Response, secure: boolean): void {
  res.clearCookie(COOKIE_NAME, {
    httpOnly: true,
    sameSite: 'lax',
    secure,
    path: '/',
  });
}

export function createApiRouter(service: BipolarService, getBaseUrl: () => string): express.Router {
  const router = express.Router();
  const isSecureCookie = service.config.isProduction || service.config.publicUrl.startsWith('https://');

  // 全部 API 禁用缓存，确保敏感响应绝不落盘
  router.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');
    next();
  });

  // -------------------------------------------------------------------------
  // P01 登录、会话查询、改密与登出
  // -------------------------------------------------------------------------

  router.get(
    '/session',
    asyncHandler((req, res) => {
      const token = parseCookie(req.headers.cookie, COOKIE_NAME);
      const user = service.auth.authenticateSession(token);
      const payload: SessionInfo = {
        loggedIn: !!user,
        user: user ? service.org.hydrateUser(user) : null,
        publicUrl: service.config.publicUrl || getBaseUrl(),
        waitMaxSeconds: service.config.waitMaxSeconds,
        roomOverridable: [...ROOM_OVERRIDABLE],
        brand: service.org.getBrandConfig(),
        allowedFrameOrigins: service.codedeck.listAllowedFrameOrigins(),
      };
      res.json(payload);
    }),
  );

  router.post(
    '/login',
    asyncHandler(async (req, res) => {
      const { username, password } = (req.body ?? {}) as { username?: string; password?: string };
      const ip = req.ip || req.socket.remoteAddress || 'unknown';
      const result = await service.auth.login(username ?? '', password ?? '', ip);
      if (!result.ok || !result.cookieToken || !result.user) {
        res.status(result.status).json({ error: result.error ?? '登录失败。' });
        return;
      }
      setSessionCookie(res, result.cookieToken, isSecureCookie);
      res.json({
        user: service.org.hydrateUser(result.user),
        mustChangePassword: result.user.must_change_password === 1,
      });
    }),
  );

  router.post(
    '/logout',
    asyncHandler((req, res) => {
      const token = parseCookie(req.headers.cookie, COOKIE_NAME);
      service.auth.logout(token);
      clearSessionCookie(res, isSecureCookie);
      res.json({ ok: true });
    }),
  );

  // CodeDeck 平台 OAuth 授权浏览器回跳入口（放在统一 JSON 鉴权前，以便异常时优雅跳回前端提示页）
  router.get(
    '/codedeck/oauth/callback',
    asyncHandler(async (req, res) => {
      const token = parseCookie(req.headers.cookie, COOKIE_NAME);
      const user = service.auth.authenticateSession(token);
      if (!user || user.must_change_password === 1) {
        res.redirect('/#/codedeck-admin?oauth=error&reason=' + encodeURIComponent('请先在 OA 中使用老板账号登录后再完成授权'));
        return;
      }
      const errParam = typeof req.query.error === 'string' ? req.query.error.trim() : '';
      if (errParam) {
        res.redirect('/#/codedeck-admin?oauth=error&reason=' + encodeURIComponent(errParam === 'access_denied' ? '已取消 CodeDeck 平台授权' : errParam));
        return;
      }
      const code = typeof req.query.code === 'string' ? req.query.code.trim() : '';
      const state = typeof req.query.state === 'string' ? req.query.state.trim() : '';
      try {
        const result = await service.codedeck.completePlatformOAuth(user, { state, code });
        res.redirect(`/#/codedeck-admin?oauth=ok&connectionId=${result.connection.id}`);
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : '完成 CodeDeck 平台授权失败';
        res.redirect('/#/codedeck-admin?oauth=error&reason=' + encodeURIComponent(msg.slice(0, 120)));
      }
    }),
  );

  // 以下路由全部要求已登录
  router.use((req: AuthedRequest, res, next) => {
    const token = parseCookie(req.headers.cookie, COOKIE_NAME);
    const user = service.auth.authenticateSession(token);
    if (!user) {
      res.status(401).json({ error: '未登录或会话已失效，请重新登录。' });
      return;
    }
    req.user = user;
    req.sessionCookie = token;

    // H2：首次改密强制阶段精确路由方法白名单拦截
    if (user.must_change_password === 1) {
      const isPasswordRoute = req.method === 'POST' && req.path === '/me/password';
      if (!isPasswordRoute) {
        res.status(403).json({
          code: 'must_change_password',
          error: '首次登录或密码已被重置，请先完成密码修改后再访问系统。',
        });
        return;
      }
    }
    next();
  });

  // -------------------------------------------------------------------------
  // 客户端下载中心（纯只读、鉴权 + 白名单 + realpath 防穿越 + 原生 Range/206 续传）
  // -------------------------------------------------------------------------

  router.get(
    '/downloads',
    asyncHandler((_req, res) => {
      res.json(getDownloadsCatalog(service.config.downloadsDir));
    }),
  );

  router.get(
    '/downloads/:filename',
    asyncHandler((req, res) => {
      const { realFile, filename } = resolveDownloadFile(service.config.downloadsDir, String(req.params.filename ?? ''));
      // 大体积桌面安装包（100MB+）取消短超时并覆盖响应头以支持弱网 Range/206 断点续传（P0-5）
      req.setTimeout(0);
      res.setTimeout(0);
      res.removeHeader('Pragma');
      res.setHeader('Cache-Control', 'private, no-cache');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Type', 'application/octet-stream');
      res.download(realFile, filename, (err) => {
        if (err && !res.headersSent) {
          res.status(500).json({ error: '安装包传输中断，请稍后重试。' });
        }
      });
    }),
  );

  // -------------------------------------------------------------------------
  // P02 个人设置、有效权限与自助改密
  // -------------------------------------------------------------------------

  router.post(
    '/me/password',
    asyncHandler(async (req, res) => {
      const { oldPassword, newPassword } = (req.body ?? {}) as { oldPassword?: string; newPassword?: string };
      const result = await service.org.changeOwnPassword(req.user!.id, oldPassword ?? '', newPassword ?? '');
      // H2：改密后自动销毁全部旧会话并签发全新轮换会话
      const newToken = service.auth.createSession(req.user!.id);
      setSessionCookie(res, newToken, isSecureCookie);
      res.json(result);
    }),
  );

  router.get(
    '/me/permissions',
    asyncHandler((req, res) => {
      const user = service.org.hydrateUser(req.user!);
      const permissions = service.policy.listEffectivePermissionsForUser(req.user!.id);
      const nasPermissions = service.nas.listEffectiveNasPermissionsForUser(req.user!.id);
      res.json({ user, permissions, nasPermissions });
    }),
  );

  // -------------------------------------------------------------------------
  // P03 工作台、P04/P05/P06/P07 协作空间与实时流转看板
  // -------------------------------------------------------------------------

  router.get(
    '/overview',
    asyncHandler((req, res) => {
      const includeArchived = req.query.archived === '1' || req.query.archived === 'true';
      res.json(service.chat.getOverview(req.user!.id, { includeArchived }));
    }),
  );

  router.get(
    '/stats',
    asyncHandler((req, res) => {
      res.json(service.chat.getStats(req.user!.id));
    }),
  );

  router.get(
    '/projects',
    asyncHandler((req, res) => {
      res.json({ projects: service.chat.listProjectsForAdmin(req.user!.id) });
    }),
  );

  router.post(
    '/projects',
    asyncHandler((req, res) => {
      const body = (req.body ?? {}) as {
        slug?: string;
        name?: string;
        projectType?: ProjectType;
        departmentId?: number | null;
        accessMode?: ProjectAccessMode;
        isSensitive?: boolean;
      };
      const created = service.chat.createProject(req.user!, {
        slug: body.slug ?? '',
        name: body.name ?? '',
        projectType: body.projectType,
        departmentId: body.departmentId ?? null,
        accessMode: body.accessMode,
        isSensitive: body.isSensitive,
      });
      res.status(201).json(created);
    }),
  );

  router.patch(
    '/projects/:id',
    asyncHandler((req, res) => {
      const projectId = intParam(req.params.id, 'projectId');
      const body = (req.body ?? {}) as {
        name?: string;
        projectType?: ProjectType;
        departmentId?: number | null;
        accessMode?: ProjectAccessMode;
        isSensitive?: boolean;
        archived?: boolean;
      };
      res.json({ project: service.chat.updateProject(req.user!, projectId, body) });
    }),
  );

  router.get(
    '/projects/:id/grants',
    asyncHandler((req, res) => {
      const projectId = intParam(req.params.id, 'projectId');
      res.json(service.chat.listProjectGrantsAndDenies(req.user!.id, projectId));
    }),
  );

  router.post(
    '/projects/:id/grants',
    asyncHandler((req, res) => {
      const projectId = intParam(req.params.id, 'projectId');
      const body = (req.body ?? {}) as {
        subjectType?: GrantSubjectType;
        subjectId?: number;
        grantLevel?: GrantLevel;
      };
      const grant = service.chat.grantProjectAccess(req.user!, {
        projectId,
        subjectType: body.subjectType as GrantSubjectType,
        subjectId: Number(body.subjectId ?? 0),
        grantLevel: body.grantLevel,
      });
      res.status(201).json({ grant });
    }),
  );

  router.delete(
    '/grants/:id',
    asyncHandler((req, res) => {
      const grantId = intParam(req.params.id, 'grantId');
      service.chat.revokeProjectAccess(req.user!, grantId);
      res.json({ ok: true });
    }),
  );

  router.post(
    '/denies',
    asyncHandler((req, res) => {
      const body = (req.body ?? {}) as {
        resourceType?: 'project' | 'room';
        resourceId?: number;
        subjectType?: 'user' | 'agent';
        subjectId?: number;
        reason?: string;
      };
      const deny = service.chat.addAccessDeny(req.user!, {
        resourceType: body.resourceType ?? 'project',
        resourceId: Number(body.resourceId),
        subjectType: body.subjectType ?? 'agent',
        subjectId: Number(body.subjectId),
        reason: body.reason,
      });
      res.status(201).json({ deny });
    }),
  );

  router.post(
    '/denies/:id/lift',
    asyncHandler((req, res) => {
      const denyId = intParam(req.params.id, 'denyId');
      service.chat.liftAccessDeny(req.user!, denyId);
      res.json({ ok: true });
    }),
  );

  // 实时协作流转看板（由第一版真实会话/在线态/收件关系驱动）
  router.get(
    '/projects/:id/flow-board',
    asyncHandler((req, res) => {
      const projectId = intParam(req.params.id, 'projectId');
      const roomId = req.query.roomId ? intParam(req.query.roomId, 'roomId') : undefined;
      const threadId = req.query.threadId ? intParam(req.query.threadId, 'threadId') : undefined;
      res.json(service.chat.getFlowBoard(req.user!.id, projectId, roomId, threadId));
    }),
  );

  router.post(
    '/projects/:id/rooms',
    asyncHandler((req, res) => {
      const projectId = intParam(req.params.id, 'projectId');
      const { name } = (req.body ?? {}) as { name?: string };
      const room = service.chat.createRoom(req.user!, projectId, name ?? '');
      res.status(201).json({ room });
    }),
  );

  router.get(
    '/rooms/:id',
    asyncHandler((req, res) => {
      const roomId = intParam(req.params.id, 'roomId');
      res.json(service.chat.getRoomDetail(req.user!.id, roomId));
    }),
  );

  router.patch(
    '/rooms/:id',
    asyncHandler((req, res) => {
      const roomId = intParam(req.params.id, 'roomId');
      const body = (req.body ?? {}) as { name?: string; archived?: boolean };
      res.json({ room: service.chat.updateRoom(req.user!, roomId, body) });
    }),
  );

  router.post(
    '/rooms/:id/pause',
    asyncHandler((req, res) => {
      const roomId = intParam(req.params.id, 'roomId');
      const { reason } = (req.body ?? {}) as { reason?: string };
      res.json({ room: service.chat.setRoomPaused(req.user!, roomId, true, reason) });
    }),
  );

  router.post(
    '/rooms/:id/resume',
    asyncHandler((req, res) => {
      const roomId = intParam(req.params.id, 'roomId');
      res.json({ room: service.chat.setRoomPaused(req.user!, roomId, false) });
    }),
  );

  router.patch(
    '/rooms/:id/limits',
    asyncHandler((req, res) => {
      const roomId = intParam(req.params.id, 'roomId');
      res.json(service.chat.updateRoomLimits(req.user!, roomId, (req.body ?? {}) as Record<string, unknown>));
    }),
  );

  router.delete(
    '/rooms/:id/members/:pid',
    asyncHandler((req, res) => {
      const roomId = intParam(req.params.id, 'roomId');
      const pid = intParam(req.params.pid, 'participantId');
      const reason = typeof req.body?.reason === 'string' ? req.body.reason : undefined;
      service.chat.removeRoomMember(req.user!, roomId, pid, reason);
      res.json({ ok: true });
    }),
  );

  router.post(
    '/participants/:id/mute',
    asyncHandler((req, res) => {
      const pid = intParam(req.params.id, 'participantId');
      const muted = req.body?.muted !== false;
      service.chat.setParticipantMuted(req.user!, pid, muted);
      res.json({ ok: true });
    }),
  );

  router.get(
    '/rooms/:id/threads',
    asyncHandler((req, res) => {
      const roomId = intParam(req.params.id, 'roomId');
      res.json({ threads: service.chat.listThreads(req.user!.id, roomId) });
    }),
  );

  router.post(
    '/rooms/:id/threads',
    asyncHandler((req, res) => {
      const roomId = intParam(req.params.id, 'roomId');
      const body = (req.body ?? {}) as { title?: string; body?: string; to?: string; replyExpected?: boolean };
      const detail = service.chat.userStartThread(req.user!, roomId, {
        title: body.title ?? '',
        body: body.body ?? '',
        to: body.to ?? 'all',
        replyExpected: body.replyExpected,
      });
      res.status(201).json(detail);
    }),
  );

  router.get(
    '/threads/:id',
    asyncHandler((req, res) => {
      const threadId = intParam(req.params.id, 'threadId');
      res.json(service.chat.getThreadDetail(req.user!.id, threadId));
    }),
  );

  router.post(
    '/threads/:id/messages',
    asyncHandler((req, res) => {
      const threadId = intParam(req.params.id, 'threadId');
      const body = (req.body ?? {}) as { body?: string; to?: string; replyExpected?: boolean };
      res.status(201).json(
        service.chat.userPostMessage(req.user!, threadId, {
          body: body.body ?? '',
          to: body.to,
          replyExpected: body.replyExpected,
        }),
      );
    }),
  );

  router.post(
    '/threads/:id/continue',
    asyncHandler((req, res) => {
      const threadId = intParam(req.params.id, 'threadId');
      res.json(service.chat.userControlThread(req.user!, threadId, 'continue'));
    }),
  );

  router.post(
    '/threads/:id/pause',
    asyncHandler((req, res) => {
      const threadId = intParam(req.params.id, 'threadId');
      const { reason } = (req.body ?? {}) as { reason?: string };
      res.json(service.chat.userControlThread(req.user!, threadId, 'pause', { reason }));
    }),
  );

  router.post(
    '/threads/:id/resolve',
    asyncHandler((req, res) => {
      const threadId = intParam(req.params.id, 'threadId');
      const { summary } = (req.body ?? {}) as { summary?: string };
      res.json(service.chat.userControlThread(req.user!, threadId, 'resolve', { summary }));
    }),
  );

  router.post(
    '/threads/:id/reopen',
    asyncHandler((req, res) => {
      const threadId = intParam(req.params.id, 'threadId');
      res.json(service.chat.userControlThread(req.user!, threadId, 'reopen'));
    }),
  );

  // -------------------------------------------------------------------------
  // P24 确认中心 & P25 确认页（M06 AI 代办）
  // -------------------------------------------------------------------------

  router.get(
    '/change-sets',
    asyncHandler((req, res) => {
      const status =
        req.query.status === 'pending' || req.query.status === 'submitted' || req.query.status === 'history'
          ? req.query.status
          : undefined;
      res.json({ changeSets: service.changeset.listChangeSetsForUser(req.user!.id, status) });
    }),
  );

  router.get(
    '/change-sets/by-token/:token',
    asyncHandler((req, res) => {
      res.json({ changeSet: service.changeset.getChangeSetByConfirmToken(req.user!.id, String(req.params.token)) });
    }),
  );

  router.get(
    '/change-sets/:id',
    asyncHandler((req, res) => {
      const id = intParam(req.params.id, 'changeSetId');
      res.json({ changeSet: service.changeset.getChangeSetByIdForUser(req.user!.id, id) });
    }),
  );

  router.post(
    '/change-sets/:id/approve',
    asyncHandler((req, res) => {
      const id = intParam(req.params.id, 'changeSetId');
      const method = req.body?.method === 'confirm_link' ? 'confirm_link' : 'web_direct';
      // H3：若包含建账号项，createdUserSecrets 仅在本次 no-store 响应返回一次
      res.json(service.changeset.approveChangeSet(req.user!, id, method));
    }),
  );

  router.post(
    '/change-sets/:id/reject',
    asyncHandler((req, res) => {
      const id = intParam(req.params.id, 'changeSetId');
      const { reason } = (req.body ?? {}) as { reason?: string };
      res.json({ changeSet: service.changeset.rejectChangeSet(req.user!, id, reason) });
    }),
  );

  // -------------------------------------------------------------------------
  // P26 我的 Agent & P31 Agent 总览（M03）
  // -------------------------------------------------------------------------

  router.get(
    '/my/agents',
    asyncHandler((req, res) => {
      res.json({ agents: service.agents.listMyAgents(req.user!.id) });
    }),
  );

  router.get(
    '/agents',
    asyncHandler((req, res) => {
      res.json(service.agents.listAgentsOverview(req.user!.id));
    }),
  );

  router.post(
    '/agents',
    asyncHandler((req, res) => {
      const body = (req.body ?? {}) as {
        userId?: number;
        membershipId?: number | null;
        name?: string;
        dutySummary?: string;
        isBrain?: boolean;
        allowDelegate?: boolean;
      };
      const agent = service.agents.createAgent(req.user!, {
        userId: body.userId,
        membershipId: body.membershipId,
        name: body.name ?? '',
        dutySummary: body.dutySummary,
        isBrain: body.isBrain,
        allowDelegate: body.allowDelegate,
      });
      res.status(201).json({ agent });
    }),
  );

  router.patch(
    '/agents/:id',
    asyncHandler((req, res) => {
      const agentId = intParam(req.params.id, 'agentId');
      const body = (req.body ?? {}) as { name?: string; dutySummary?: string; allowDelegate?: boolean };
      res.json({ agent: service.agents.updateAgent(req.user!, agentId, body) });
    }),
  );

  router.post(
    '/agents/:id/switch-brain',
    asyncHandler((req, res) => {
      const agentId = intParam(req.params.id, 'agentId');
      res.json({ agent: service.agents.switchBrain(req.user!, agentId) });
    }),
  );

  router.post(
    '/agents/:id/disable',
    asyncHandler((req, res) => {
      const agentId = intParam(req.params.id, 'agentId');
      res.json({ agent: service.agents.disableAgent(req.user!, agentId) });
    }),
  );

  router.post(
    '/agents/:id/enable',
    asyncHandler((req, res) => {
      const agentId = intParam(req.params.id, 'agentId');
      res.json({ agent: service.agents.enableAgent(req.user!, agentId) });
    }),
  );

  router.post(
    '/agents/:id/tokens',
    asyncHandler((req, res) => {
      const agentId = intParam(req.params.id, 'agentId');
      const body = (req.body ?? {}) as { label?: string; purpose?: TokenPurpose };
      // H3：明文令牌仅在本次响应返回一次
      res.status(201).json(service.agents.issueToken(req.user!, agentId, body));
    }),
  );

  router.post(
    '/tokens/:id/revoke',
    asyncHandler((req, res) => {
      const tokenId = intParam(req.params.id, 'tokenId');
      res.json({ tokenRecord: service.agents.revokeToken(req.user!, tokenId) });
    }),
  );

  // -------------------------------------------------------------------------
  // P27 部门管理、P28 账号管理、P29 岗位与权限（M01 / M02）
  // -------------------------------------------------------------------------

  router.get(
    '/departments',
    asyncHandler((req, res) => {
      res.json({ departments: service.org.listDepartments(req.user!.id) });
    }),
  );

  router.post(
    '/departments',
    asyncHandler((req, res) => {
      const body = (req.body ?? {}) as { name?: string; description?: string };
      const department = service.org.createDepartment(req.user!, { name: body.name ?? '', description: body.description });
      res.status(201).json({ department });
    }),
  );

  router.patch(
    '/departments/:id',
    asyncHandler((req, res) => {
      const deptId = intParam(req.params.id, 'departmentId');
      const body = (req.body ?? {}) as { name?: string; description?: string };
      res.json({ department: service.org.updateDepartment(req.user!, deptId, body) });
    }),
  );

  router.post(
    '/departments/:id/disable',
    asyncHandler((req, res) => {
      const deptId = intParam(req.params.id, 'departmentId');
      res.json({ department: service.org.disableDepartment(req.user!, deptId) });
    }),
  );

  router.post(
    '/departments/:id/enable',
    asyncHandler((req, res) => {
      const deptId = intParam(req.params.id, 'departmentId');
      res.json({ department: service.org.enableDepartment(req.user!, deptId) });
    }),
  );

  router.get(
    '/users',
    asyncHandler((req, res) => {
      res.json({ users: service.org.listUsers(req.user!.id) });
    }),
  );

  router.post(
    '/users',
    asyncHandler((req, res) => {
      const body = (req.body ?? {}) as { username?: string; displayName?: string; role?: UserRole };
      // H3：一次性明文初始密码仅在本次成功响应返回
      res.status(201).json(
        service.org.createUser(req.user!, {
          username: body.username ?? '',
          displayName: body.displayName ?? '',
          role: body.role,
        }),
      );
    }),
  );

  router.patch(
    '/users/:id',
    asyncHandler((req, res) => {
      const userId = intParam(req.params.id, 'userId');
      const body = (req.body ?? {}) as { displayName?: string; role?: UserRole };
      const user = service.org.updateUserAtomic(req.user!, userId, {
        displayName: body.displayName,
        role: body.role,
      });
      res.json({ user });
    }),
  );

  router.post(
    '/users/:id/disable',
    asyncHandler((req, res) => {
      const userId = intParam(req.params.id, 'userId');
      res.json({ user: service.org.disableUser(req.user!, userId) });
    }),
  );

  router.post(
    '/users/:id/enable',
    asyncHandler((req, res) => {
      const userId = intParam(req.params.id, 'userId');
      res.json({ user: service.org.enableUser(req.user!, userId) });
    }),
  );

  router.post(
    '/users/:id/reset-password',
    asyncHandler(async (req, res) => {
      const userId = intParam(req.params.id, 'userId');
      res.json(await service.org.resetUserPassword(req.user!, userId));
    }),
  );

  router.get(
    '/users/:id/permissions',
    asyncHandler((req, res) => {
      const userId = intParam(req.params.id, 'userId');
      if (userId !== req.user!.id) {
        service.policy.requireAdminOrBoss(req.user!, '查看员工有效权限');
      }
      const target = service.policy.getUser(userId);
      if (!target) {
        res.status(404).json({ error: '员工不存在。' });
        return;
      }
      res.json({
        user: service.org.hydrateUser(target),
        permissions: service.policy.listEffectivePermissionsForUser(userId),
        nasPermissions: service.nas.listEffectiveNasPermissionsForUser(userId),
      });
    }),
  );

  router.post(
    '/memberships',
    asyncHandler((req, res) => {
      const body = (req.body ?? {}) as {
        userId?: number;
        departmentId?: number;
        positionTitle?: string;
        isDeptHead?: boolean;
      };
      const membership = service.org.assignMembership(req.user!, {
        userId: Number(body.userId),
        departmentId: Number(body.departmentId),
        positionTitle: body.positionTitle ?? '',
        isDeptHead: body.isDeptHead,
      });
      res.status(201).json({ membership });
    }),
  );

  router.patch(
    '/memberships/:id/head',
    asyncHandler((req, res) => {
      const membershipId = intParam(req.params.id, 'membershipId');
      res.json({ membership: service.org.updateMembershipHead(req.user!, membershipId, !!req.body?.isDeptHead) });
    }),
  );

  router.post(
    '/memberships/:id/end',
    asyncHandler((req, res) => {
      const membershipId = intParam(req.params.id, 'membershipId');
      res.json({ membership: service.org.endMembership(req.user!, membershipId) });
    }),
  );

  router.put(
    '/memberships/:id/scopes',
    asyncHandler((req, res) => {
      const membershipId = intParam(req.params.id, 'membershipId');
      const scopes = Array.isArray(req.body?.scopes)
        ? (req.body.scopes as { dimension: ScopeDimension; value: string }[])
        : [];
      res.json({ membership: service.org.setMembershipScopes(req.user!, membershipId, scopes) });
    }),
  );

  // -------------------------------------------------------------------------
  // P35 安全限制（Guard G1–G10）、P36 操作记录（只追加审计）、P37 系统设置
  // -------------------------------------------------------------------------

  router.get(
    '/limits',
    asyncHandler((_req, res) => {
      res.json({ limits: service.chat.getGlobalLimits(), global: service.chat.getGlobalState() });
    }),
  );

  router.patch(
    '/limits',
    asyncHandler((req, res) => {
      const limits = service.chat.updateGlobalLimits(req.user!, req.body ?? {});
      res.json({ limits });
    }),
  );

  router.post(
    '/global/pause',
    asyncHandler((req, res) => {
      const { reason } = (req.body ?? {}) as { reason?: string };
      res.json({ global: service.chat.setGlobalPause(req.user!, true, reason) });
    }),
  );

  router.post(
    '/global/resume',
    asyncHandler((req, res) => {
      res.json({ global: service.chat.setGlobalPause(req.user!, false) });
    }),
  );

  router.get(
    '/events',
    asyncHandler((req, res) => {
      const limit = req.query.limit ? Number(req.query.limit) : 50;
      res.json({ events: service.chat.listGuardEvents(req.user!.id, limit) });
    }),
  );

  router.get(
    '/audit',
    asyncHandler((req, res) => {
      const q = req.query;
      res.json(
        service.audit.list(req.user!.id, service.policy, {
          action: typeof q.action === 'string' ? q.action : undefined,
          actorUserId: q.actorUserId ? Number(q.actorUserId) : undefined,
          onlyAgent: q.onlyAgent === '1' || q.onlyAgent === 'true',
          search: typeof q.search === 'string' ? q.search : undefined,
          fromTs: q.fromTs ? Number(q.fromTs) : undefined,
          toTs: q.toTs ? Number(q.toTs) : undefined,
          limit: q.limit ? Number(q.limit) : 50,
          offset: q.offset ? Number(q.offset) : 0,
        }),
      );
    }),
  );

  router.get(
    '/system/health',
    asyncHandler((req, res) => {
      res.json(service.org.getSystemHealth(req.user!.id));
    }),
  );

  router.patch(
    '/system/brand',
    asyncHandler((req, res) => {
      const body = (req.body ?? {}) as { name?: string; subtitle?: string };
      res.json({ brand: service.org.updateBrandConfig(req.user!, { name: body.name ?? '', subtitle: body.subtitle ?? '' }) });
    }),
  );

  router.post(
    '/system/backup',
    asyncHandler(async (req, res) => {
      res.json(await service.org.runOnlineBackup(req.user!));
    }),
  );

  router.post(
    '/system/disable-builtin-admin',
    asyncHandler((req, res) => {
      const adminRow = service.db
        .prepare('SELECT id FROM users WHERE is_builtin_admin = 1 LIMIT 1')
        .get() as { id: number } | undefined;
      if (!adminRow) {
        res.status(404).json({ error: '内置管理员账号不存在。' });
        return;
      }
      res.json({ user: service.org.disableUser(req.user!, adminRow.id) });
    }),
  );

  // -------------------------------------------------------------------------
  // CodeDeck 云端工作台对接（员工 AI 工作台 + 老板/管理员/部门负责人治理接口）
  // -------------------------------------------------------------------------

  router.get(
    '/codedeck/my/workspaces',
    asyncHandler((req, res) => {
      res.json({ workspaces: service.codedeck.listMyWorkspaces(req.user!.id) });
    }),
  );

  router.post(
    '/codedeck/my/workspaces/:id/launch',
    asyncHandler(async (req, res) => {
      const workspaceId = intParam(req.params.id, 'workspaceId');
      const base = service.config.publicUrl || getBaseUrl();
      let oaOrigin: string | undefined;
      try {
        oaOrigin = new URL(base).origin;
      } catch {
        oaOrigin = undefined;
      }
      res.json(await service.codedeck.launchMyWorkspace(req.user!.id, workspaceId, oaOrigin));
    }),
  );

  router.get(
    '/codedeck/connections',
    asyncHandler((req, res) => {
      res.json({ connections: service.codedeck.listConnections(req.user!) });
    }),
  );

  router.post(
    '/codedeck/connections/platform/start',
    asyncHandler(async (req, res) => {
      const body = (req.body ?? {}) as { name?: string; portalBaseUrl?: string; manualMode?: boolean };
      const oaBaseUrl = service.config.publicUrl || getBaseUrl();
      res.json(
        await service.codedeck.startPlatformOAuth(
          req.user!,
          {
            name: body.name ?? '',
            portalBaseUrl: body.portalBaseUrl ?? '',
            manualMode: body.manualMode === true,
          },
          oaBaseUrl,
        ),
      );
    }),
  );

  router.post(
    '/codedeck/connections/platform/complete',
    asyncHandler(async (req, res) => {
      const body = (req.body ?? {}) as { state?: string; code?: string };
      res.status(201).json(
        await service.codedeck.completePlatformOAuth(req.user!, {
          state: body.state ?? '',
          code: body.code ?? '',
        }),
      );
    }),
  );

  router.post(
    '/codedeck/connections/direct',
    asyncHandler(async (req, res) => {
      const body = (req.body ?? {}) as {
        name?: string;
        instanceUrl?: string;
        bridgeSecret?: string;
        sandboxMode?: CodeDeckSandboxMode;
      };
      res.status(201).json(
        await service.codedeck.createDirectConnection(req.user!, {
          name: body.name ?? '',
          instanceUrl: body.instanceUrl ?? '',
          bridgeSecret: body.bridgeSecret ?? '',
          sandboxMode: body.sandboxMode,
        }),
      );
    }),
  );

  router.post(
    '/codedeck/connections/:id/sync',
    asyncHandler(async (req, res) => {
      const connectionId = intParam(req.params.id, 'connectionId');
      res.json(await service.codedeck.syncConnectionInstances(req.user!, connectionId));
    }),
  );

  router.delete(
    '/codedeck/connections/:id',
    asyncHandler(async (req, res) => {
      const connectionId = intParam(req.params.id, 'connectionId');
      await service.codedeck.deleteConnection(req.user!, connectionId);
      res.json({ ok: true });
    }),
  );

  router.get(
    '/codedeck/instances',
    asyncHandler((req, res) => {
      res.json({ instances: service.codedeck.listInstances(req.user!) });
    }),
  );

  router.patch(
    '/codedeck/instances/:id/sandbox',
    asyncHandler(async (req, res) => {
      const instanceId = intParam(req.params.id, 'instanceId');
      const { sandboxMode } = (req.body ?? {}) as { sandboxMode?: CodeDeckSandboxMode };
      const instance = await service.codedeck.updateInstanceSandboxMode(
        req.user!,
        instanceId,
        sandboxMode as CodeDeckSandboxMode,
      );
      res.json({ instance });
    }),
  );

  router.get(
    '/codedeck/instances/:id/directories',
    asyncHandler(async (req, res) => {
      const instanceId = intParam(req.params.id, 'instanceId');
      res.json(await service.codedeck.listRemoteDirectories(req.user!, instanceId));
    }),
  );

  router.post(
    '/codedeck/instances/:id/directories',
    asyncHandler(async (req, res) => {
      const instanceId = intParam(req.params.id, 'instanceId');
      const body = (req.body ?? {}) as {
        folderName?: string;
        parentSubdir?: '' | 'workspaces' | 'shared';
        label?: string;
      };
      const directory = await service.codedeck.createRemoteDirectory(req.user!, instanceId, {
        folderName: body.folderName ?? '',
        parentSubdir: body.parentSubdir,
        label: body.label,
      });
      res.status(201).json({ directory });
    }),
  );

  router.get(
    '/codedeck/user-workspaces',
    asyncHandler((req, res) => {
      const instanceId = req.query.instanceId ? intParam(req.query.instanceId, 'instanceId') : undefined;
      const includeRevoked = req.query.includeRevoked === '1' || req.query.includeRevoked === 'true';
      res.json({ workspaces: service.codedeck.listUserWorkspaces(req.user!, { instanceId, includeRevoked }) });
    }),
  );

  router.post(
    '/codedeck/user-workspaces',
    asyncHandler((req, res) => {
      const body = (req.body ?? {}) as {
        userId?: number;
        instanceId?: number;
        directoryPath?: string;
        label?: string;
        allowedProviders?: CodeDeckProviderId[];
        allowTerminal?: boolean;
        allowCreateProject?: boolean;
      };
      const workspace = service.codedeck.assignUserWorkspace(req.user!, {
        userId: Number(body.userId),
        instanceId: Number(body.instanceId),
        directoryPath: body.directoryPath ?? '',
        label: body.label,
        allowedProviders: body.allowedProviders,
        allowTerminal: body.allowTerminal,
        allowCreateProject: body.allowCreateProject,
      });
      res.status(201).json({ workspace });
    }),
  );

  router.patch(
    '/codedeck/user-workspaces/:id',
    asyncHandler(async (req, res) => {
      const workspaceId = intParam(req.params.id, 'workspaceId');
      const body = (req.body ?? {}) as {
        directoryPath?: string;
        label?: string;
        allowedProviders?: CodeDeckProviderId[];
        allowTerminal?: boolean;
        allowCreateProject?: boolean;
      };
      const workspace = await service.codedeck.updateUserWorkspace(req.user!, workspaceId, body);
      res.json({ workspace });
    }),
  );

  router.delete(
    '/codedeck/user-workspaces/:id',
    asyncHandler(async (req, res) => {
      const workspaceId = intParam(req.params.id, 'workspaceId');
      await service.codedeck.revokeUserWorkspace(req.user!, workspaceId);
      res.json({ ok: true });
    }),
  );

  router.get(
    '/codedeck/dept-shared-dirs',
    asyncHandler((req, res) => {
      const departmentId = req.query.departmentId ? intParam(req.query.departmentId, 'departmentId') : undefined;
      const instanceId = req.query.instanceId ? intParam(req.query.instanceId, 'instanceId') : undefined;
      const includeRevoked = req.query.includeRevoked === '1' || req.query.includeRevoked === 'true';
      res.json({
        sharedDirs: service.codedeck.listDeptSharedDirs(req.user!, { departmentId, instanceId, includeRevoked }),
      });
    }),
  );

  router.post(
    '/codedeck/dept-shared-dirs',
    asyncHandler(async (req, res) => {
      const body = (req.body ?? {}) as {
        departmentId?: number;
        instanceId?: number;
        directoryPath?: string;
        label?: string;
        accessMode?: CodeDeckSharedAccessMode;
      };
      const sharedDir = await service.codedeck.createDeptSharedDir(req.user!, {
        departmentId: Number(body.departmentId),
        instanceId: Number(body.instanceId),
        directoryPath: body.directoryPath ?? '',
        label: body.label,
        accessMode: body.accessMode,
      });
      res.status(201).json({ sharedDir });
    }),
  );

  router.patch(
    '/codedeck/dept-shared-dirs/:id',
    asyncHandler(async (req, res) => {
      const sharedDirId = intParam(req.params.id, 'sharedDirId');
      const body = (req.body ?? {}) as {
        directoryPath?: string;
        label?: string;
        accessMode?: CodeDeckSharedAccessMode;
      };
      const sharedDir = await service.codedeck.updateDeptSharedDir(req.user!, sharedDirId, body);
      res.json({ sharedDir });
    }),
  );

  router.delete(
    '/codedeck/dept-shared-dirs/:id',
    asyncHandler(async (req, res) => {
      const sharedDirId = intParam(req.params.id, 'sharedDirId');
      await service.codedeck.revokeDeptSharedDir(req.user!, sharedDirId);
      res.json({ ok: true });
    }),
  );

  router.post(
    '/codedeck/revocations/flush',
    asyncHandler(async (req, res) => {
      service.policy.requireAdminOrBoss(req.user!, '刷新待补偿的 CodeDeck 撤销队列');
      res.json(await service.codedeck.flushPendingRevocations());
    }),
  );

  // -------------------------------------------------------------------------
  // NAS 文件权限网关（挂载卷/动态目录空间/跨部门授权与拒绝/受控文件浏览预览上传下载）
  // -------------------------------------------------------------------------

  router.get(
    '/nas/status',
    asyncHandler((req, res) => {
      res.json(service.nas.getStatus(req.user!));
    }),
  );

  router.get(
    '/nas/mounts',
    asyncHandler(async (req, res) => {
      res.json({ mounts: await service.nas.listMounts(req.user!) });
    }),
  );

  router.get(
    '/nas/mounts/discover',
    asyncHandler(async (req, res) => {
      res.json(await service.nas.discoverMountCandidates(req.user!));
    }),
  );

  router.post(
    '/nas/mounts/batch',
    asyncHandler(async (req, res) => {
      const body = (req.body ?? {}) as { items?: NasBatchMountItemInput[] };
      const result = await service.nas.batchCreateMounts(req.user!, body.items ?? []);
      res.status(201).json(result);
    }),
  );

  router.post(
    '/nas/mounts',
    asyncHandler(async (req, res) => {
      const body = (req.body ?? {}) as {
        name?: string;
        rootPath?: string;
        protocol?: NasProtocol;
        nasHost?: string;
        shareName?: string;
      };
      const mount = await service.nas.createMount(req.user!, {
        name: body.name ?? '',
        rootPath: body.rootPath ?? '',
        protocol: body.protocol,
        nasHost: body.nasHost,
        shareName: body.shareName,
      });
      res.status(201).json({ mount });
    }),
  );

  router.patch(
    '/nas/mounts/:id',
    asyncHandler(async (req, res) => {
      const mountId = intParam(req.params.id, 'mountId');
      const body = (req.body ?? {}) as {
        name?: string;
        status?: 'active' | 'disabled';
        nasHost?: string;
        shareName?: string;
      };
      const mount = await service.nas.updateMount(req.user!, mountId, body);
      res.json({ mount });
    }),
  );

  router.get(
    '/nas/mounts/:id/browse',
    asyncHandler(async (req, res) => {
      const mountId = intParam(req.params.id, 'mountId');
      const relPath = typeof req.query.path === 'string' ? req.query.path : '';
      res.json(await service.nas.browseMountDirectories(req.user!, mountId, relPath));
    }),
  );

  router.get(
    '/nas/spaces',
    asyncHandler(async (req, res) => {
      const mode = req.query.mode === 'manage' ? 'manage' : 'accessible';
      res.json({ spaces: await service.nas.listSpaces(req.user!, mode) });
    }),
  );

  router.post(
    '/nas/spaces/batch',
    asyncHandler(async (req, res) => {
      const body = (req.body ?? {}) as { items?: NasBatchSpaceItemInput[] };
      const result = await service.nas.batchCreateSpaces(req.user!, body.items ?? []);
      res.status(201).json(result);
    }),
  );

  router.post(
    '/nas/spaces',
    asyncHandler(async (req, res) => {
      const body = (req.body ?? {}) as {
        mountId?: number;
        slug?: string;
        name?: string;
        relativePath?: string;
        spaceType?: NasSpaceType;
        departmentId?: number | null;
        defaultAccess?: NasAccessLevel;
        isSensitive?: boolean;
        autoApproveRoByBrain?: boolean;
        description?: string;
        createDirIfMissing?: boolean;
      };
      const space = await service.nas.createSpace(req.user!, {
        mountId: Number(body.mountId),
        slug: body.slug ?? '',
        name: body.name ?? '',
        relativePath: body.relativePath ?? '',
        spaceType: body.spaceType ?? 'shared',
        departmentId: body.departmentId ?? null,
        defaultAccess: body.defaultAccess,
        isSensitive: body.isSensitive,
        autoApproveRoByBrain: body.autoApproveRoByBrain,
        description: body.description,
        createDirIfMissing: body.createDirIfMissing,
      });
      res.status(201).json({ space });
    }),
  );

  router.patch(
    '/nas/spaces/:id',
    asyncHandler(async (req, res) => {
      const spaceId = intParam(req.params.id, 'spaceId');
      const body = (req.body ?? {}) as {
        name?: string;
        spaceType?: NasSpaceType;
        departmentId?: number | null;
        defaultAccess?: NasAccessLevel;
        isSensitive?: boolean;
        autoApproveRoByBrain?: boolean;
        description?: string;
        status?: 'active' | 'archived';
      };
      const space = await service.nas.updateSpace(req.user!, spaceId, body);
      res.json({ space });
    }),
  );

  router.get(
    '/nas/spaces/:id/grants',
    asyncHandler((req, res) => {
      const spaceId = intParam(req.params.id, 'spaceId');
      res.json({ grants: service.nas.listGrants(req.user!, spaceId) });
    }),
  );

  router.post(
    '/nas/spaces/:id/grants',
    asyncHandler((req, res) => {
      const spaceId = intParam(req.params.id, 'spaceId');
      const body = (req.body ?? {}) as {
        subjectType?: NasGrantSubjectType;
        subjectId?: number;
        accessLevel?: NasAccessLevel;
        expiresAt?: number | null;
        reason?: string;
      };
      const grant = service.nas.grantAccess(req.user!, {
        spaceId,
        subjectType: body.subjectType as NasGrantSubjectType,
        subjectId: Number(body.subjectId ?? 0),
        accessLevel: body.accessLevel,
        expiresAt: body.expiresAt ?? null,
        reason: body.reason,
      });
      res.status(201).json({ grant });
    }),
  );

  router.post(
    '/nas/grants/:id/revoke',
    asyncHandler((req, res) => {
      const grantId = intParam(req.params.id, 'grantId');
      res.json(service.nas.revokeGrant(req.user!, grantId));
    }),
  );

  router.get(
    '/nas/spaces/:id/denies',
    asyncHandler((req, res) => {
      const spaceId = intParam(req.params.id, 'spaceId');
      res.json({ denies: service.nas.listDenies(req.user!, spaceId) });
    }),
  );

  router.post(
    '/nas/spaces/:id/denies',
    asyncHandler((req, res) => {
      const spaceId = intParam(req.params.id, 'spaceId');
      const body = (req.body ?? {}) as {
        subjectType?: NasDenySubjectType;
        subjectId?: number;
        reason?: string;
      };
      const deny = service.nas.createDeny(req.user!, {
        spaceId,
        subjectType: body.subjectType as NasDenySubjectType,
        subjectId: Number(body.subjectId),
        reason: body.reason,
      });
      res.status(201).json({ deny });
    }),
  );

  router.post(
    '/nas/denies/:id/lift',
    asyncHandler((req, res) => {
      const denyId = intParam(req.params.id, 'denyId');
      res.json(service.nas.liftDeny(req.user!, denyId));
    }),
  );

  router.get(
    '/nas/spaces/:id/files',
    asyncHandler(async (req, res) => {
      const spaceId = intParam(req.params.id, 'spaceId');
      const relPath = typeof req.query.path === 'string' ? req.query.path : '';
      res.json(await service.nas.listFilesForUserDto(req.user!, spaceId, relPath));
    }),
  );

  const NAS_IO_IDLE_TIMEOUT_MS = 120_000;

  router.get(
    '/nas/spaces/:id/preview',
    asyncHandler(async (req, res) => {
      const spaceId = intParam(req.params.id, 'spaceId');
      const relPath = typeof req.query.path === 'string' ? req.query.path : '';
      const result = await service.nas.resolvePreviewForUser(req.user!, spaceId, relPath);
      if (result.mode === 'image') {
        // P0-6：仅内联白名单光栅图，强制严格 CSP + nosniff；显式 dotfiles:'allow' 兼容合法点目录
        res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self'");
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Content-Type', result.mime);
        res.setHeader('Content-Disposition', 'inline');
        res.sendFile(result.realFile, { dotfiles: 'allow' }, (err) => {
          if (err && !res.headersSent) {
            res.status(500).json({ error: '图片预览加载失败，请稍后重试。' });
          }
        });
        return;
      }
      if (result.mode === 'pdf') {
        // 仅允许同源页面内嵌预览 PDF，严格禁止跨站嵌套与外部资源加载
        req.setTimeout(NAS_IO_IDLE_TIMEOUT_MS, () => req.destroy(new Error('PDF 预览连接空闲超时')));
        res.setTimeout(NAS_IO_IDLE_TIMEOUT_MS);
        res.removeHeader('Pragma');
        res.setHeader('X-Frame-Options', 'SAMEORIGIN');
        res.setHeader('Content-Security-Policy', "default-src 'none'; object-src 'self'; frame-ancestors 'self'");
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cache-Control', 'private, no-cache');
        res.setHeader('Content-Type', result.mime);
        res.setHeader('Content-Disposition', 'inline');
        res.sendFile(result.realFile, { dotfiles: 'allow' }, (err) => {
          if (err && !res.headersSent) {
            res.status(500).json({ error: 'PDF 预览加载失败，请稍后重试。' });
          }
        });
        return;
      }
      if (result.mode === 'video' || result.mode === 'audio') {
        // 流式音视频预览（sendFile 原生支持 HTTP Range 206 拖拽进度播放）
        req.setTimeout(NAS_IO_IDLE_TIMEOUT_MS, () => req.destroy(new Error('音视频预览连接空闲超时')));
        res.setTimeout(NAS_IO_IDLE_TIMEOUT_MS);
        res.removeHeader('Pragma');
        res.setHeader('Content-Security-Policy', "default-src 'none'; media-src 'self'");
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cache-Control', 'private, no-cache');
        res.setHeader('Content-Type', result.mime);
        res.setHeader('Content-Disposition', 'inline');
        res.sendFile(result.realFile, { dotfiles: 'allow' }, (err) => {
          if (err && !res.headersSent) {
            res.status(500).json({ error: '音视频预览加载失败，请稍后重试。' });
          }
        });
        return;
      }
      res.json(result);
    }),
  );

  router.get(
    '/nas/spaces/:id/download',
    asyncHandler(async (req, res) => {
      const spaceId = intParam(req.params.id, 'spaceId');
      const relPath = typeof req.query.path === 'string' ? req.query.path : '';
      const { realFile, filename } = await service.nas.resolveDownloadForUser(req.user!, spaceId, relPath);
      req.setTimeout(NAS_IO_IDLE_TIMEOUT_MS, () => req.destroy(new Error('文件下载连接空闲超时')));
      res.setTimeout(NAS_IO_IDLE_TIMEOUT_MS);
      res.removeHeader('Pragma');
      res.setHeader('Cache-Control', 'private, no-cache');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.download(realFile, filename, { dotfiles: 'allow' }, (err) => {
        if (err && !res.headersSent) {
          res.status(500).json({ error: '文件下载传输中断，请稍后重试。' });
        }
      });
    }),
  );

  router.post(
    '/nas/spaces/:id/upload',
    asyncHandler(async (req, res) => {
      if (req.readableEnded) {
        throw invalid('上传请求须使用 application/octet-stream 原始二进制流，不可使用 JSON 请求体。');
      }
      const spaceId = intParam(req.params.id, 'spaceId');
      const dir = typeof req.query.dir === 'string' ? req.query.dir : '';
      const name = typeof req.query.name === 'string' ? req.query.name : '';
      req.setTimeout(NAS_IO_IDLE_TIMEOUT_MS, () => req.destroy(new Error('文件上传连接空闲超时')));
      res.setTimeout(NAS_IO_IDLE_TIMEOUT_MS);
      try {
        const result = await service.nas.saveUploadedStream(req.user!, spaceId, dir, name, req);
        res.status(201).json(result);
      } catch (e) {
        if (e instanceof HubError && e.httpStatus === 413) {
          res.setHeader('Connection', 'close');
        }
        throw e;
      }
    }),
  );

  router.post(
    '/nas/spaces/:id/uploads/init',
    asyncHandler(async (req, res) => {
      const spaceId = intParam(req.params.id, 'spaceId');
      const body = (req.body ?? {}) as {
        dir?: string;
        name?: string;
        totalSize?: number;
        lastModified?: number | null;
        chunkSize?: number;
      };
      const result = await service.nas.initChunkedUpload(req.user!, spaceId, {
        dir: body.dir,
        name: body.name ?? '',
        totalSize: Number(body.totalSize),
        lastModified: body.lastModified ?? null,
        chunkSize: body.chunkSize,
      });
      res.status(201).json(result);
    }),
  );

  router.put(
    '/nas/spaces/:id/uploads/:uploadId/chunk',
    asyncHandler(async (req, res) => {
      if (req.readableEnded) {
        throw invalid('分片上传须使用 application/octet-stream 原始二进制流，不可使用 JSON 请求体。');
      }
      const spaceId = intParam(req.params.id, 'spaceId');
      const uploadId = String(req.params.uploadId ?? '');
      const rawOffset = typeof req.query.offset === 'string' ? req.query.offset : '';
      if (!/^\d+$/.test(rawOffset)) {
        throw invalid('缺少有效的分片偏移量 offset。');
      }
      const offset = Number(rawOffset);
      req.setTimeout(NAS_IO_IDLE_TIMEOUT_MS, () => req.destroy(new Error('分片上传连接空闲超时')));
      res.setTimeout(NAS_IO_IDLE_TIMEOUT_MS);
      try {
        const result = await service.nas.appendUploadChunk(req.user!, spaceId, uploadId, offset, req);
        res.json(result);
      } catch (e) {
        if (e instanceof HubError && e.httpStatus === 413) {
          res.setHeader('Connection', 'close');
        }
        throw e;
      }
    }),
  );

  router.post(
    '/nas/spaces/:id/uploads/:uploadId/complete',
    asyncHandler(async (req, res) => {
      const spaceId = intParam(req.params.id, 'spaceId');
      const uploadId = String(req.params.uploadId ?? '');
      const result = await service.nas.completeChunkedUpload(req.user!, spaceId, uploadId);
      res.status(201).json(result);
    }),
  );

  router.delete(
    '/nas/spaces/:id/uploads/:uploadId',
    asyncHandler(async (req, res) => {
      const spaceId = intParam(req.params.id, 'spaceId');
      const uploadId = String(req.params.uploadId ?? '');
      res.json(await service.nas.abortChunkedUpload(req.user!, spaceId, uploadId));
    }),
  );

  router.post(
    '/nas/spaces/:id/mkdir',
    asyncHandler(async (req, res) => {
      const spaceId = intParam(req.params.id, 'spaceId');
      const body = (req.body ?? {}) as { dir?: string; name?: string };
      const result = await service.nas.createDirectory(req.user!, spaceId, body.dir, body.name ?? '');
      res.status(201).json(result);
    }),
  );

  router.post(
    '/nas/spaces/:id/rename',
    asyncHandler(async (req, res) => {
      const spaceId = intParam(req.params.id, 'spaceId');
      const body = (req.body ?? {}) as { path?: string; newName?: string };
      const result = await service.nas.renameEntry(req.user!, spaceId, body.path ?? '', body.newName ?? '');
      res.json(result);
    }),
  );

  router.delete(
    '/nas/spaces/:id/entry',
    asyncHandler(async (req, res) => {
      const spaceId = intParam(req.params.id, 'spaceId');
      const relPath = typeof req.query.path === 'string' ? req.query.path : '';
      res.json(await service.nas.deleteEntry(req.user!, spaceId, relPath));
    }),
  );

  // 统一错误处理中间件（绝不向客户端泄露堆栈或敏感凭据）
  router.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof HubError) {
      res.status(err.httpStatus).json({
        code: err.code,
        rule: err.rule,
        error: err.message,
        advice: err.advice,
      });
      return;
    }
    console.error('[api] 未处理异常:', err instanceof Error ? err.message : String(err));
    res.status(500).json({ error: '服务端内部错误，请稍后重试。' });
  });

  return router;
}
