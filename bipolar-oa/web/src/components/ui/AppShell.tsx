import React, { useState } from 'react';
import {
  BadgeCheck,
  Building2,
  Cloud,
  Cpu,
  Download,
  FolderLock,
  HardDrive,
  History,
  KeyRound,
  Layers,
  LayoutGrid,
  LogOut,
  Menu,
  MessageSquareText,
  Moon,
  Network,
  PanelLeft,
  Pause,
  Play,
  ShieldCheck,
  SlidersHorizontal,
  Sun,
  TerminalSquare,
  Users,
  Workflow,
  type LucideIcon,
} from 'lucide-react';
import type { BrandConfigDto, GlobalStateDto, UserDto } from '../../../../src/shared/api.js';
import { isDeptHead, roleLabel } from '../../util.js';
import { Button } from './Button.js';
import { Chip } from './Chip.js';
import { Drawer } from './Drawer.js';

export type NavRoute =
  | 'workbench'
  | 'ai-workspace'
  | 'nas-files'
  | 'rooms'
  | 'flow'
  | 'confirmations'
  | 'my-agents'
  | 'downloads'
  | 'profile'
  | 'departments'
  | 'users'
  | 'permissions'
  | 'projects'
  | 'nas-admin'
  | 'codedeck-admin'
  | 'agents'
  | 'guard'
  | 'audit'
  | 'settings';

interface NavEntry {
  id: NavRoute;
  label: string;
  Icon: LucideIcon;
  group: 'office' | 'org' | 'security';
  badge?: number;
  badgeTone?: 'brand' | 'subtle';
  visible: boolean;
}

/** 官方 BIPOLAR 品牌图标（裁剪自客户官方无穷双环标识） */
function BrandMark() {
  return <img src="/brand-logo.png" alt="BIPOLAR" className="w-full h-full object-cover select-none" draggable={false} />;
}

export function AppShell({
  route,
  onNavigate,
  user,
  brand,
  globalState,
  sseConnected,
  pendingConfirmations,
  needsHumanTotal,
  theme,
  onToggleTheme,
  onToggleGlobalPause,
  onLogout,
  title,
  subtitle,
  primaryAction,
  fullBleed = false,
  children,
}: {
  route: NavRoute;
  onNavigate: (r: NavRoute) => void;
  user: UserDto;
  brand: BrandConfigDto;
  globalState: GlobalStateDto;
  sseConnected: boolean;
  pendingConfirmations: number;
  needsHumanTotal: number;
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
  onToggleGlobalPause?: () => void;
  onLogout: () => void;
  title: string;
  subtitle?: string;
  primaryAction?: React.ReactNode;
  fullBleed?: boolean;
  children: React.ReactNode;
}) {
  const [collapsed, setCollapsed] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const isBossOrAdmin = user.role === 'boss' || user.role === 'sysadmin';
  const head = isDeptHead(user);

  const navItems: NavEntry[] = [
    { id: 'workbench', label: '工作台', Icon: LayoutGrid, group: 'office', visible: true },
    { id: 'ai-workspace', label: 'AI 工作台', Icon: TerminalSquare, group: 'office', visible: true },
    { id: 'nas-files', label: 'NAS 资料库', Icon: HardDrive, group: 'office', visible: true },
    {
      id: 'rooms',
      label: '协作聊天室',
      Icon: MessageSquareText,
      group: 'office',
      badge: needsHumanTotal > 0 ? needsHumanTotal : undefined,
      badgeTone: 'subtle',
      visible: true,
    },
    { id: 'flow', label: '实时流转看板', Icon: Workflow, group: 'office', visible: true },
    {
      id: 'confirmations',
      label: '确认中心',
      Icon: BadgeCheck,
      group: 'office',
      badge: pendingConfirmations > 0 ? pendingConfirmations : undefined,
      badgeTone: 'brand',
      visible: true,
    },
    { id: 'my-agents', label: '我的 Agent', Icon: Cpu, group: 'office', visible: true },
    { id: 'downloads', label: '客户端下载', Icon: Download, group: 'office', visible: true },

    { id: 'departments', label: '部门管理', Icon: Building2, group: 'org', visible: isBossOrAdmin },
    { id: 'users', label: '账号管理', Icon: Users, group: 'org', visible: isBossOrAdmin },
    { id: 'permissions', label: '岗位与权限', Icon: KeyRound, group: 'org', visible: isBossOrAdmin },
    { id: 'projects', label: '项目管理', Icon: Layers, group: 'org', visible: true },
    { id: 'nas-admin', label: 'NAS 权限管理', Icon: FolderLock, group: 'org', visible: isBossOrAdmin || head },
    { id: 'codedeck-admin', label: '云端工作区', Icon: Cloud, group: 'org', visible: isBossOrAdmin || head },
    { id: 'agents', label: 'Agent 总览', Icon: Network, group: 'org', visible: isBossOrAdmin || head },

    { id: 'guard', label: '安全限制', Icon: ShieldCheck, group: 'security', visible: isBossOrAdmin },
    { id: 'audit', label: '操作记录', Icon: History, group: 'security', visible: true },
    { id: 'settings', label: '系统设置', Icon: SlidersHorizontal, group: 'security', visible: isBossOrAdmin },
  ];

  const groups: { key: 'office' | 'org' | 'security'; label: string }[] = [
    { key: 'office', label: '日常办公' },
    { key: 'org', label: '组织与权限' },
    { key: 'security', label: '安全与系统' },
  ];

  return (
    <>
      <div className="oa-shell">
        {/* 左侧悬浮玻璃侧栏（精致线性矢量图标 + 固定 232px / 折 68px） */}
        <aside className={`oa-sidebar ${collapsed ? 'collapsed' : ''}`}>
          <div className="oa-sidebar-brand">
            <div className="oa-brand-logo" aria-hidden="true">
              <BrandMark />
            </div>
            {!collapsed ? (
              <div className="oa-brand-text">
                <div className="oa-brand-title" title={brand.name}>
                  {brand.name}
                </div>
                <div className="oa-brand-sub" title={brand.subtitle}>
                  {brand.subtitle}
                </div>
              </div>
            ) : null}
            <button
              type="button"
              className="oa-icon-btn shrink-0"
              onClick={() => setCollapsed((v) => !v)}
              title={collapsed ? '展开侧栏' : '折叠侧栏'}
              aria-label={collapsed ? '展开侧栏' : '折叠侧栏'}
            >
              <PanelLeft size={16} strokeWidth={1.7} />
            </button>
          </div>

          <nav className="oa-nav-scroll" aria-label="主导航">
            {groups.map((g, gi) => {
              const items = navItems.filter((i) => i.group === g.key && i.visible);
              if (items.length === 0) return null;
              return (
                <div
                  key={g.key}
                  className={gi > 0 ? 'mt-2 pt-2' : 'mb-1'}
                  style={gi > 0 ? { borderTop: '1px solid var(--oa-hairline)' } : undefined}
                >
                  {!collapsed ? <div className="oa-nav-group">{g.label}</div> : null}
                  {items.map((item) => {
                    const active = route === item.id;
                    const IconComp = item.Icon;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        className={`oa-nav-item ${active ? 'active' : ''}`}
                        onClick={() => onNavigate(item.id)}
                        title={item.label}
                      >
                        <span className="oa-nav-icon" aria-hidden="true">
                          <IconComp size={16} strokeWidth={active ? 2 : 1.65} />
                        </span>
                        {!collapsed ? <span className="oa-nav-label">{item.label}</span> : null}
                        {!collapsed && item.badge ? (
                          <span
                            className={`oa-nav-badge tabular-nums ${item.badgeTone === 'subtle' ? 'subtle' : ''}`}
                          >
                            {item.badge}
                          </span>
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              );
            })}
          </nav>

          {/* 底部员工档案入口与登出 */}
          <div className="pt-2.5 mt-2" style={{ borderTop: '1px solid var(--oa-hairline)' }}>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                className={`oa-nav-item !mb-0 flex-1 ${route === 'profile' ? 'active' : ''}`}
                onClick={() => onNavigate('profile')}
                title="个人设置与权限来源"
              >
                <span
                  className="w-7 h-7 rounded-full shrink-0 grid place-items-center text-[12px] font-bold"
                  style={{
                    background: 'linear-gradient(135deg, #0F172A 0%, #334155 100%)',
                    color: '#F8FAFC',
                  }}
                >
                  {user.displayName.slice(0, 1)}
                </span>
                {!collapsed ? (
                  <div className="min-w-0 flex-1 text-left">
                    <div className="text-[12.5px] font-semibold truncate" style={{ color: 'var(--oa-text)' }}>
                      {user.displayName}
                    </div>
                    <div className="text-[11px] truncate" style={{ color: 'var(--oa-text-3)' }}>
                      {roleLabel(user.role)}
                    </div>
                  </div>
                ) : null}
              </button>
              {!collapsed ? (
                <button
                  type="button"
                  className="oa-icon-btn shrink-0"
                  onClick={onLogout}
                  title="退出登录"
                  aria-label="退出登录"
                >
                  <LogOut size={15} strokeWidth={1.7} />
                </button>
              ) : null}
            </div>
          </div>
        </aside>

        {/* 右侧悬浮玻璃主工作舱 */}
        <main className="oa-main-island">
          <header className="oa-topbar">
            <div className="oa-topbar-title">
              <button
                type="button"
                className="oa-icon-btn md:!hidden shrink-0"
                aria-label="打开完整菜单"
                onClick={() => setMobileMenuOpen(true)}
              >
                <Menu size={17} strokeWidth={1.75} />
              </button>
              <h1>{title}</h1>
              {subtitle ? <span className="oa-topbar-sub hidden sm:inline">{subtitle}</span> : null}
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <Chip tone={globalState.paused ? 'danger' : sseConnected ? 'ok' : 'neutral'}>
                <span
                  className="w-1.5 h-1.5 rounded-full"
                  style={{
                    background: globalState.paused
                      ? 'var(--oa-danger)'
                      : sseConnected
                        ? 'var(--oa-ok)'
                        : 'var(--oa-text-3)',
                  }}
                />
                <span>{globalState.paused ? '全局已暂停' : sseConnected ? '运行中' : '重连中'}</span>
              </Chip>

              {isBossOrAdmin && onToggleGlobalPause ? (
                <Button
                  variant={globalState.paused ? 'tonal' : 'glass'}
                  size="sm"
                  pill
                  className="hidden md:inline-flex"
                  onClick={onToggleGlobalPause}
                >
                  {globalState.paused ? <Play size={13} strokeWidth={2} /> : <Pause size={13} strokeWidth={2} />}
                  <span>{globalState.paused ? '恢复全局运行' : '全局暂停'}</span>
                </Button>
              ) : null}

              <Button
                variant="glass"
                size="sm"
                pill
                onClick={onToggleTheme}
                title="切换浅色液态玻璃 / 暗夜指挥台"
              >
                {theme === 'light' ? <Moon size={13.5} strokeWidth={1.8} /> : <Sun size={13.5} strokeWidth={1.8} />}
                <span>{theme === 'light' ? '暗夜指挥台' : '浅色液态玻璃'}</span>
              </Button>

              {primaryAction}
            </div>
          </header>

          <div className={fullBleed ? 'oa-content !p-0 !overflow-hidden flex flex-col' : 'oa-content'}>{children}</div>
        </main>
      </div>

      {/* 手机端完整导航抽屉（Codex #7：提供我的 Agent、后台全部页面、个人设置与退出入口） */}
      <Drawer
        open={mobileMenuOpen}
        onClose={() => setMobileMenuOpen(false)}
        title={brand.name}
        subtitle={`${user.displayName} · ${roleLabel(user.role)}`}
        footer={
          <div className="w-full flex items-center justify-between gap-2">
            <Button
              variant="glass"
              size="sm"
              onClick={() => {
                setMobileMenuOpen(false);
                onNavigate('profile');
              }}
            >
              个人设置 (P02)
            </Button>
            <Button
              variant="danger-glass"
              size="sm"
              onClick={() => {
                setMobileMenuOpen(false);
                onLogout();
              }}
            >
              <LogOut size={13.5} strokeWidth={1.8} />
              退出登录
            </Button>
          </div>
        }
      >
        <div className="space-y-2">
          {groups.map((g, gi) => {
            const items = navItems.filter((i) => i.group === g.key && i.visible);
            if (items.length === 0) return null;
            return (
              <div
                key={g.key}
                className={gi > 0 ? 'pt-2' : undefined}
                style={gi > 0 ? { borderTop: '1px solid var(--oa-hairline)' } : undefined}
              >
                <div className="oa-nav-group">{g.label}</div>
                {items.map((item) => {
                  const active = route === item.id;
                  const IconComp = item.Icon;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      className={`oa-nav-item ${active ? 'active' : ''}`}
                      onClick={() => {
                        setMobileMenuOpen(false);
                        onNavigate(item.id);
                      }}
                    >
                      <span className="oa-nav-icon" aria-hidden="true">
                        <IconComp size={16} strokeWidth={active ? 2 : 1.65} />
                      </span>
                      <span className="oa-nav-label">{item.label}</span>
                      {item.badge ? (
                        <span
                          className={`oa-nav-badge tabular-nums ${item.badgeTone === 'subtle' ? 'subtle' : ''}`}
                        >
                          {item.badge}
                        </span>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            );
          })}
        </div>
      </Drawer>

      {/* 手机端底部 ≤ 4 项悬浮玻璃 Dock（< 768px） */}
      <nav className="oa-mobile-dock" aria-label="移动端主导航">
        {(
          [
            { id: 'workbench', label: '工作台', Icon: LayoutGrid },
            { id: 'rooms', label: '聊天室', Icon: MessageSquareText },
            { id: 'flow', label: '流转看板', Icon: Workflow },
            { id: 'confirmations', label: '确认中心', Icon: BadgeCheck, badge: pendingConfirmations },
          ] as { id: NavRoute; label: string; Icon: LucideIcon; badge?: number }[]
        ).map((m) => {
          const active = route === m.id;
          const IconComp = m.Icon;
          return (
            <button
              key={m.id}
              type="button"
              className="flex flex-col items-center justify-center gap-0.5 border-none bg-transparent cursor-pointer px-3 py-1 rounded-[12px] relative"
              style={{ color: active ? 'var(--oa-brand)' : 'var(--oa-text-2)' }}
              onClick={() => onNavigate(m.id)}
            >
              <IconComp size={18} strokeWidth={active ? 2 : 1.65} />
              <span className="text-[11px] font-semibold whitespace-nowrap">{m.label}</span>
              {m.badge && m.badge > 0 ? (
                <span
                  className="absolute top-0 right-1 text-[10px] font-bold px-1.5 rounded-full text-white"
                  style={{ background: 'var(--oa-danger)' }}
                >
                  {m.badge}
                </span>
              ) : null}
            </button>
          );
        })}
      </nav>
    </>
  );
}
