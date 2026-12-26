/**
 * Bipolar OA 主前端路由与应用装配（覆盖全部 18 标准页面 + 实时流转看板 + 客户端下载中心）。
 * - 统一管理登录会话、首次强制改密拦截、SSE 实时事件订阅（含权限变更立即清空本地视图并重载）、
 *   浅色液态玻璃 / 暗夜指挥台双主题切换、以及 #/confirm/:token 确认链接直达定位。
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { OverviewDto, SessionInfo } from '../../src/shared/api.js';
import { api, subscribeStream } from './api.js';
import { AppShell, ToastProvider, useToast, type NavRoute } from './components/ui/index.js';
import { LoginPage } from './pages/LoginPage.js';
import { ProfilePage } from './pages/ProfilePage.js';
import { WorkbenchPage } from './pages/WorkbenchPage.js';
import { CloudWorkspacePage } from './pages/CloudWorkspacePage.js';
import { RoomsPage } from './pages/RoomsPage.js';
import { FlowBoard } from './pages/FlowBoard.js';
import { ConfirmationsPage } from './pages/ConfirmationsPage.js';
import { MyAgentsPage } from './pages/MyAgentsPage.js';
import { DownloadsPage } from './pages/DownloadsPage.js';
import { DepartmentsPage } from './pages/DepartmentsPage.js';
import { UsersPage } from './pages/UsersPage.js';
import { PermissionsPage } from './pages/PermissionsPage.js';
import { ProjectsPage } from './pages/ProjectsPage.js';
import { NasFilesPage } from './pages/NasFilesPage.js';
import { NasAdminPage } from './pages/NasAdminPage.js';
import { CodeDeckAdminPage, type CodeDeckOAuthCallbackResult } from './pages/CodeDeckAdminPage.js';
import { AgentsOverviewPage } from './pages/AgentsOverviewPage.js';
import { GuardPage } from './pages/GuardPage.js';
import { AuditPage } from './pages/AuditPage.js';
import { SettingsPage } from './pages/SettingsPage.js';

const ROUTE_TITLES: Record<NavRoute, { title: string; subtitle: string }> = {
  workbench: { title: '工作台', subtitle: '待确认变更单与跨部门协作一览' },
  'ai-workspace': { title: 'AI 工作台', subtitle: '已分配个人目录与部门共享资料的隔离云端开发环境' },
  'nas-files': { title: 'NAS 资料库', subtitle: '受控浏览、预览、下载与上传公司群晖 NAS 共享资料' },
  rooms: { title: '协作聊天室', subtitle: '跨部门人机协作、实名插话与防死循环控制' },
  flow: { title: '实时流转看板', subtitle: '基于真实会话成员、在线态与点名接力的拓扑追踪' },
  confirmations: { title: '确认中心', subtitle: 'AI 代办变更单核对、原子审批与一次性凭证闭环' },
  'my-agents': { title: '我的 Agent', subtitle: '岗位 Agent 职责、代办开关与 MCP 令牌自助管理' },
  downloads: { title: '客户端下载', subtitle: '下载 macOS (M 芯片 / Intel) 与 Windows 桌面连接器，实现 24h 精准唤醒' },
  profile: { title: '个人设置', subtitle: '任职档案、有效权限来源与登录密码修改' },
  departments: { title: '部门管理', subtitle: '组织架构与分支总闸（停用分支即时封禁）' },
  users: { title: '账号管理', subtitle: '员工花名册、初始密码、分级重置与账号启停' },
  permissions: { title: '岗位与权限', subtitle: '兼岗任职、部门负责人、业务范围与生效权限核查' },
  projects: { title: '项目管理', subtitle: '协作空间成员授权、敏感项目双授权与重新准入' },
  'nas-admin': { title: 'NAS 权限管理', subtitle: '群晖 NAS 挂载卷、动态目录空间绑定、跨部门授权与拒绝名单治理' },
  'codedeck-admin': { title: '云端工作区', subtitle: 'CodeDeck 平台/VPS 连接、员工目录隔离分配与部门共享资料治理' },
  agents: { title: 'Agent 总览', subtitle: '全局/本部门 Agent 监控、总大脑切换与分级撤权' },
  guard: { title: '安全限制', subtitle: 'G1–G10 防 AI 死循环参数、全局急停与拦截流水' },
  audit: { title: '操作记录', subtitle: '数据库层防篡改只追加安全审计日志' },
  settings: { title: '系统设置', subtitle: '系统健康自检、品牌定制、在线备份与内置 admin 收尾' },
};

function parseHashRoute(): {
  route: NavRoute;
  confirmToken: string | null;
  hashQuery: string;
} {
  const raw = window.location.hash.replace(/^#\/?/, '');
  const qIdx = raw.indexOf('?');
  const pathPart = qIdx >= 0 ? raw.slice(0, qIdx) : raw;
  const hashQuery = qIdx >= 0 ? raw.slice(qIdx + 1) : '';
  if (pathPart.startsWith('confirm/')) {
    return { route: 'confirmations', confirmToken: decodeURIComponent(pathPart.slice('confirm/'.length)), hashQuery };
  }
  const key = pathPart.split('/')[0] as NavRoute;
  if (key in ROUTE_TITLES) return { route: key, confirmToken: null, hashQuery };
  return { route: 'workbench', confirmToken: null, hashQuery };
}

function parseOAuthResult(query: string): CodeDeckOAuthCallbackResult | null {
  if (!query) return null;
  const sp = new URLSearchParams(query);
  const oauth = sp.get('oauth');
  if (oauth === 'ok') {
    const cid = sp.get('connectionId');
    return { status: 'ok', connectionId: cid ? Number(cid) : undefined };
  }
  if (oauth === 'error') {
    return { status: 'error', reason: sp.get('reason') || '完成 CodeDeck 平台授权失败' };
  }
  return null;
}

function AppInner() {
  const { showToast } = useToast();
  const [session, setSession] = useState<SessionInfo | null>(null);
  const [overview, setOverview] = useState<OverviewDto | null>(null);
  const [sseConnected, setSseConnected] = useState(false);
  const [refreshTick, setRefreshTick] = useState(0);

  const initHash = parseHashRoute();
  const [route, setRoute] = useState<NavRoute>(initHash.route);
  const [confirmToken, setConfirmToken] = useState<string | null>(initHash.confirmToken);
  const [codeDeckOAuthResult, setCodeDeckOAuthResult] = useState<CodeDeckOAuthCallbackResult | null>(() =>
    initHash.route === 'codedeck-admin' ? parseOAuthResult(initHash.hashQuery) : null,
  );
  // AI 工作台保活与安全销毁状态：首次切入后挂载，登出/权限变更/切换账号时递增 epoch 立即销毁 iframe
  const [aiWorkspaceMounted, setAiWorkspaceMounted] = useState<boolean>(initHash.route === 'ai-workspace');
  const [aiWorkspaceEpoch, setAiWorkspaceEpoch] = useState<number>(0);
  // 权限变更世代号：每次 SSE 收到 authz_changed 时递增，通知 NAS 资料库/管理台立即回收预览抽屉
  const [authzEpoch, setAuthzEpoch] = useState<number>(0);
  // 首次加载文档时冻结生效的 CSP frame-src Origin 集合，若后续新增了新 VPS 实例则自动刷新文档以载入新 CSP（P1-2）
  const initialDocFrameOriginsRef = useRef<Set<string> | null>(null);
  const routeRef = useRef<NavRoute>(route);
  routeRef.current = route;

  const [focusedProjectId, setFocusedProjectId] = useState<number | null>(null);
  const [focusedRoomId, setFocusedRoomId] = useState<number | null>(null);
  const [focusedThreadId, setFocusedThreadId] = useState<number | null>(null);
  const [focusedChangeSetId, setFocusedChangeSetId] = useState<number | null>(null);

  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    try {
      return localStorage.getItem('bipolar_oa_theme') === 'dark' ? 'dark' : 'light';
    } catch {
      return 'light';
    }
  });

  useEffect(() => {
    document.documentElement.dataset.theme = theme === 'dark' ? 'dark' : '';
    try {
      localStorage.setItem('bipolar_oa_theme', theme);
    } catch {
      /* ignore */
    }
  }, [theme]);

  useEffect(() => {
    const onHash = () => {
      const parsed = parseHashRoute();
      setRoute(parsed.route);
      setConfirmToken(parsed.confirmToken);
      if (parsed.route === 'codedeck-admin') {
        const oauthRes = parseOAuthResult(parsed.hashQuery);
        if (oauthRes) setCodeDeckOAuthResult(oauthRes);
      }
      if (parsed.route === 'ai-workspace') {
        setAiWorkspaceMounted(true);
      }
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  useEffect(() => {
    if (route === 'ai-workspace') {
      setAiWorkspaceMounted(true);
    }
  }, [route]);

  const navigate = useCallback((next: NavRoute) => {
    setRoute(next);
    setConfirmToken(null);
    if (next === 'ai-workspace') {
      setAiWorkspaceMounted(true);
    }
    window.location.hash = `#/${next}`;
  }, []);

  const loadSession = useCallback(async () => {
    try {
      const s = await api.session();
      if (!initialDocFrameOriginsRef.current) {
        initialDocFrameOriginsRef.current = new Set(s.allowedFrameOrigins ?? []);
      }
      setSession(s);
      if (s.brand?.name) {
        document.title = `${s.brand.name} · ${s.brand.subtitle}`;
      }
      if (s.loggedIn && s.user && !s.user.mustChangePassword) {
        const ov = await api.overview();
        setOverview(ov);
      } else {
        setOverview(null);
      }
    } catch {
      setSession({
        loggedIn: false,
        user: null,
        publicUrl: window.location.origin,
        waitMaxSeconds: 50,
        roomOverridable: [],
        brand: { name: 'Bipolar OA', subtitle: '智能协同办公平台' },
      });
    }
  }, []);

  const refreshOverview = useCallback(async () => {
    try {
      const ov = await api.overview();
      setOverview(ov);
    } catch {
      /* ignore */
    }
  }, []);

  useEffect(() => {
    void loadSession();
  }, [loadSession]);

  // 登录后挂载逐用户裁剪的 SSE 实时流
  useEffect(() => {
    if (!session?.loggedIn || !session.user || session.user.mustChangePassword) return;
    const unsub = subscribeStream(
      (ev) => {
        if (ev.type === 'authz_changed') {
          // B5：权限变化立即清空视图缓存、销毁 AI 工作台 iframe、递增 authzEpoch 并重拉会话与概览
          setOverview(null);
          setAiWorkspaceEpoch((e) => e + 1);
          setAuthzEpoch((e) => e + 1);
          if (routeRef.current !== 'ai-workspace') {
            setAiWorkspaceMounted(false);
          }
          void loadSession();
        } else if (ev.type !== 'nas') {
          void refreshOverview();
        }
        setRefreshTick((t) => t + 1);
      },
      (ok) => setSseConnected(ok),
    );
    return unsub;
  }, [session?.loggedIn, session?.user?.id, session?.user?.mustChangePassword, loadSession, refreshOverview]);

  const handleLogout = async () => {
    await api.logout().catch(() => {});
    setAiWorkspaceMounted(false);
    setAiWorkspaceEpoch((e) => e + 1);
    setOverview(null);
    setConfirmToken(null);
    setCodeDeckOAuthResult(null);
    await loadSession();
  };

  const handleToggleGlobalPause = async () => {
    if (!overview) return;
    try {
      if (overview.global.paused) {
        await api.globalResume();
        showToast('已恢复全公司 AI 运行');
      } else {
        await api.globalPause('从顶部状态栏触发全局暂停');
        showToast('已触发全公司 AI 全局暂停');
      }
      await refreshOverview();
    } catch (e) {
      showToast(e instanceof Error ? e.message : '操作失败');
    }
  };

  if (!session) {
    return (
      <div className="h-screen w-full grid place-items-center text-[13.5px]" style={{ color: 'var(--oa-text-2)' }}>
        正在连接 Bipolar OA…
      </div>
    );
  }

  // P01 未登录或处于首次强制改密状态
  if (!session.loggedIn || !session.user || session.user.mustChangePassword) {
    return (
      <LoginPage
        brand={session.brand}
        mustChangeUser={session.loggedIn && session.user?.mustChangePassword ? session.user : null}
        onSuccess={loadSession}
        onLogout={handleLogout}
      />
    );
  }

  const user = session.user;
  const meta = ROUTE_TITLES[route];

  return (
    <AppShell
      route={route}
      onNavigate={navigate}
      user={user}
      brand={session.brand}
      globalState={overview?.global ?? { paused: false, reason: null, pausedAt: null }}
      sseConnected={sseConnected}
      pendingConfirmations={overview?.pendingConfirmations ?? 0}
      needsHumanTotal={overview?.needsHumanTotal ?? 0}
      theme={theme}
      onToggleTheme={() => setTheme((t) => (t === 'light' ? 'dark' : 'light'))}
      onToggleGlobalPause={handleToggleGlobalPause}
      onLogout={handleLogout}
      title={meta.title}
      subtitle={meta.subtitle}
      fullBleed={route === 'ai-workspace'}
    >
      {/* AI 工作台保活容器：切换 OA 页面时保留会话，登出/权限变更/账号切换时立即销毁重建 */}
      {aiWorkspaceMounted ? (
        <div className={route === 'ai-workspace' ? 'h-full flex flex-col min-h-0' : 'hidden'}>
          <CloudWorkspacePage
            key={`${user.id}-${aiWorkspaceEpoch}`}
            user={user}
            initialDocFrameOrigins={initialDocFrameOriginsRef.current}
            onNavigate={navigate}
          />
        </div>
      ) : null}

      {route === 'nas-files' ? (
        <NasFilesPage user={user} refreshTick={refreshTick} authzEpoch={authzEpoch} onNavigate={navigate} />
      ) : null}

      {route === 'workbench' ? (
        <WorkbenchPage
          overview={overview}
          refreshTick={refreshTick}
          onNavigate={navigate}
          onOpenProjectRoom={(pid, rid) => {
            setFocusedProjectId(pid);
            setFocusedRoomId(rid);
            setFocusedThreadId(null);
            navigate('rooms');
          }}
          onOpenFlow={(pid) => {
            setFocusedProjectId(pid);
            navigate('flow');
          }}
          onOpenChangeSet={(id) => {
            setFocusedChangeSetId(id);
            navigate('confirmations');
          }}
        />
      ) : null}

      {route === 'rooms' ? (
        <RoomsPage
          user={user}
          overview={overview}
          initialProjectId={focusedProjectId}
          initialRoomId={focusedRoomId}
          initialThreadId={focusedThreadId}
          onConsumeInitialFocus={() => {
            setFocusedProjectId(null);
            setFocusedRoomId(null);
            setFocusedThreadId(null);
          }}
          refreshTick={refreshTick}
          onRefreshOverview={refreshOverview}
        />
      ) : null}

      {route === 'flow' ? (
        <FlowBoard
          overview={overview}
          projectId={focusedProjectId}
          refreshTick={refreshTick}
          onSelectProject={(pid) => setFocusedProjectId(pid)}
          onJumpToChat={(pid, rid, tid) => {
            setFocusedProjectId(pid);
            setFocusedRoomId(rid);
            setFocusedThreadId(tid ?? null);
            navigate('rooms');
          }}
        />
      ) : null}

      {route === 'confirmations' ? (
        <ConfirmationsPage
          user={user}
          initialChangeSetId={focusedChangeSetId}
          confirmLinkToken={confirmToken}
          refreshTick={refreshTick}
          onClearConfirmToken={() => {
            setConfirmToken(null);
            if (window.location.hash.startsWith('#/confirm/')) window.location.hash = '#/confirmations';
          }}
          onRefreshOverview={refreshOverview}
        />
      ) : null}

      {route === 'my-agents' ? (
        <MyAgentsPage user={user} publicUrl={session.publicUrl} refreshTick={refreshTick} onNavigate={navigate} />
      ) : null}

      {route === 'downloads' ? <DownloadsPage onNavigate={navigate} /> : null}

      {route === 'profile' ? <ProfilePage onRefreshSession={loadSession} /> : null}
      {route === 'departments' ? <DepartmentsPage user={user} refreshTick={refreshTick} /> : null}
      {route === 'users' ? <UsersPage user={user} refreshTick={refreshTick} /> : null}
      {route === 'permissions' ? <PermissionsPage refreshTick={refreshTick} /> : null}
      {route === 'projects' ? (
        <ProjectsPage user={user} refreshTick={refreshTick} onRefreshOverview={refreshOverview} />
      ) : null}
      {route === 'nas-admin' ? (
        <NasAdminPage user={user} refreshTick={refreshTick} authzEpoch={authzEpoch} onNavigate={navigate} />
      ) : null}
      {route === 'codedeck-admin' ? (
        <CodeDeckAdminPage
          user={user}
          refreshTick={refreshTick}
          oauthResult={codeDeckOAuthResult}
          onClearOAuthResult={() => {
            setCodeDeckOAuthResult(null);
            if (window.location.hash.includes('?')) {
              window.location.hash = '#/codedeck-admin';
            }
          }}
        />
      ) : null}
      {route === 'agents' ? <AgentsOverviewPage user={user} refreshTick={refreshTick} /> : null}
      {route === 'guard' ? (
        <GuardPage
          refreshTick={refreshTick}
          onRefreshOverview={refreshOverview}
          onJumpToEvent={(roomId, threadId) => {
            setFocusedProjectId(null);
            setFocusedRoomId(roomId);
            setFocusedThreadId(threadId ?? null);
            navigate('rooms');
          }}
        />
      ) : null}
      {route === 'audit' ? <AuditPage refreshTick={refreshTick} /> : null}
      {route === 'settings' ? <SettingsPage user={user} onRefreshSession={loadSession} /> : null}
    </AppShell>
  );
}

export function App() {
  return (
    <ToastProvider>
      <AppInner />
    </ToastProvider>
  );
}
