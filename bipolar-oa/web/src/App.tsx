/**
 * Bipolar OA 主前端路由与应用装配（覆盖全部 18 标准页面 + 实时流转看板 + 客户端下载中心）。
 * - 统一管理登录会话、首次强制改密拦截、SSE 实时事件订阅（含权限变更立即清空本地视图并重载）、
 *   浅色液态玻璃 / 暗夜指挥台双主题切换、以及 #/confirm/:token 确认链接直达定位。
 */
import React, { useCallback, useEffect, useState } from 'react';
import type { OverviewDto, SessionInfo } from '../../src/shared/api.js';
import { api, subscribeStream } from './api.js';
import { AppShell, ToastProvider, useToast, type NavRoute } from './components/ui/index.js';
import { LoginPage } from './pages/LoginPage.js';
import { ProfilePage } from './pages/ProfilePage.js';
import { WorkbenchPage } from './pages/WorkbenchPage.js';
import { RoomsPage } from './pages/RoomsPage.js';
import { FlowBoard } from './pages/FlowBoard.js';
import { ConfirmationsPage } from './pages/ConfirmationsPage.js';
import { MyAgentsPage } from './pages/MyAgentsPage.js';
import { DownloadsPage } from './pages/DownloadsPage.js';
import { DepartmentsPage } from './pages/DepartmentsPage.js';
import { UsersPage } from './pages/UsersPage.js';
import { PermissionsPage } from './pages/PermissionsPage.js';
import { ProjectsPage } from './pages/ProjectsPage.js';
import { AgentsOverviewPage } from './pages/AgentsOverviewPage.js';
import { GuardPage } from './pages/GuardPage.js';
import { AuditPage } from './pages/AuditPage.js';
import { SettingsPage } from './pages/SettingsPage.js';

const ROUTE_TITLES: Record<NavRoute, { title: string; subtitle: string }> = {
  workbench: { title: '工作台', subtitle: '待确认变更单与跨部门协作一览' },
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
  agents: { title: 'Agent 总览', subtitle: '全局/本部门 Agent 监控、总大脑切换与分级撤权' },
  guard: { title: '安全限制', subtitle: 'G1–G10 防 AI 死循环参数、全局急停与拦截流水' },
  audit: { title: '操作记录', subtitle: '数据库层防篡改只追加安全审计日志' },
  settings: { title: '系统设置', subtitle: '系统健康自检、品牌定制、在线备份与内置 admin 收尾' },
};

function parseHashRoute(): { route: NavRoute; confirmToken: string | null } {
  const hash = window.location.hash.replace(/^#\/?/, '');
  if (hash.startsWith('confirm/')) {
    return { route: 'confirmations', confirmToken: decodeURIComponent(hash.slice('confirm/'.length)) };
  }
  const key = hash.split('/')[0] as NavRoute;
  if (key in ROUTE_TITLES) return { route: key, confirmToken: null };
  return { route: 'workbench', confirmToken: null };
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
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const navigate = useCallback((next: NavRoute) => {
    setRoute(next);
    setConfirmToken(null);
    window.location.hash = `#/${next}`;
  }, []);

  const loadSession = useCallback(async () => {
    try {
      const s = await api.session();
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
          // B5：权限变化立即清空视图缓存并重拉会话与概览
          setOverview(null);
          void loadSession();
        } else {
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
    setOverview(null);
    setConfirmToken(null);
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
    >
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
