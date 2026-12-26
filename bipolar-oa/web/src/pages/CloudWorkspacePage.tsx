/**
 * 员工「AI 工作台」页面（内嵌隔离 CodeDeck 云端开发环境）。
 *
 * 安全设计红线：
 * 1. launchUrl 仅保存在组件内存 state 中，严禁写入 localStorage / sessionStorage，
 *    严禁提供任何暴露 #handoff= 的外部新标签链接；
 * 2. 严格校验 iframe postMessage 的 event.origin === launchData.instanceOrigin
 *    且 event.source === iframeRef.current?.contentWindow；
 * 3. codedeck:ready 返回的 memberHash 必须与 expectedMemberHash 完全一致，
 *    否则立刻销毁 iframe 并告警拦截；
 * 4. codedeck:reauth-needed 带 10 秒节流（10s 内最多自动重签 1 次），
 *    重签返回 403/404/409 或失败时立即销毁 iframe 并给出清晰中文引导。
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CloudOff,
  FolderGit2,
  FolderLock,
  Loader2,
  RefreshCw,
  Server,
  ShieldAlert,
  ShieldCheck,
  TerminalSquare,
} from 'lucide-react';
import type {
  CodeDeckLaunchResponseDto,
  MyCodeDeckWorkspaceDto,
  UserDto,
} from '../../../src/shared/api.js';
import { api, ApiError } from '../api.js';
import { Button, Chip, ErrorBanner, useToast, type NavRoute } from '../components/ui/index.js';
import { isDeptHead } from '../util.js';

const REAUTH_THROTTLE_MS = 10_000;
const READY_TIMEOUT_MS = 15_000;

function sandboxModeLabel(mode: MyCodeDeckWorkspaceDto['sandboxMode']): string {
  if (mode === 'strict') return '严格隔离';
  if (mode === 'off') return '未启用沙箱';
  return '自动隔离';
}

export function CloudWorkspacePage({
  user,
  initialDocFrameOrigins,
  onNavigate,
}: {
  user: UserDto;
  initialDocFrameOrigins?: Set<string> | null;
  onNavigate: (r: NavRoute) => void;
}) {
  const { showToast } = useToast();
  const [workspaces, setWorkspaces] = useState<MyCodeDeckWorkspaceDto[]>([]);
  const [loadingList, setLoadingList] = useState(true);
  const [listError, setListError] = useState('');

  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [launchData, setLaunchData] = useState<CodeDeckLaunchResponseDto | null>(null);
  const [iframeKey, setIframeKey] = useState(0);
  const [launching, setLaunching] = useState(false);
  const [frameReady, setFrameReady] = useState(false);
  const [frameSlow, setFrameSlow] = useState(false);
  const [launchError, setLaunchError] = useState<{ title: string; detail: string; status?: number } | null>(null);

  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const launchSeqRef = useRef(0);
  const lastAutoReauthRef = useRef(0);

  const canOpenAdmin = user.role === 'boss' || user.role === 'sysadmin' || isDeptHead(user);
  const selectedWs = workspaces.find((w) => w.id === selectedId) ?? null;

  const destroyIframe = useCallback(() => {
    setLaunchData(null);
    setFrameReady(false);
    setFrameSlow(false);
  }, []);

  const launchWorkspace = useCallback(
    async (workspaceId: number, options?: { isAutoReauth?: boolean }) => {
      const seq = ++launchSeqRef.current;
      setLaunching(true);
      setFrameReady(false);
      setFrameSlow(false);
      setLaunchError(null);

      try {
        const res = await api.codeDeckLaunchWorkspace(workspaceId);
        if (seq !== launchSeqRef.current) return;
        // P1-2: 若该 VPS Origin 在本次打开 OA 页面后才新增，当前文档的初始 CSP frame-src 尚未包含它，
        // 执行一次带防循环守卫的页面刷新以拉取包含最新 frame-src 的文档响应头。
        if (initialDocFrameOrigins && !initialDocFrameOrigins.has(res.instanceOrigin)) {
          try {
            const guardKey = 'oa_csp_reloaded_origin';
            if (window.sessionStorage.getItem(guardKey) !== res.instanceOrigin) {
              window.sessionStorage.setItem(guardKey, res.instanceOrigin);
              window.location.hash = '#/ai-workspace';
              window.location.reload();
              return;
            }
          } catch {
            /* ignore storage restriction */
          }
        } else {
          try {
            window.sessionStorage.removeItem('oa_csp_reloaded_origin');
          } catch {
            /* ignore */
          }
        }
        setIframeKey((k) => k + 1);
        setLaunchData(res);
      } catch (err) {
        if (seq !== launchSeqRef.current) return;
        // 任何签发失败（尤其 403/404/409）均立刻销毁已有 iframe
        destroyIframe();
        if (err instanceof ApiError) {
          const title =
            err.status === 403
              ? '无权访问该云端工作区'
              : err.status === 404
                ? '工作区不存在或已被撤销'
                : err.status === 409
                  ? '云端工作区当前不可用'
                  : options?.isAutoReauth
                    ? '工作台会话自动重连失败'
                    : '启动 AI 工作台失败';
          const detail = err.advice ? `${err.message} ${err.advice}` : err.message;
          setLaunchError({ title, detail, status: err.status });
        } else {
          setLaunchError({
            title: '启动 AI 工作台失败',
            detail: err instanceof Error ? err.message : '网络异常，请稍后重试。',
          });
        }
      } finally {
        if (seq === launchSeqRef.current) {
          setLaunching(false);
        }
      }
    },
    [destroyIframe, initialDocFrameOrigins],
  );

  const loadWorkspaces = useCallback(async () => {
    setLoadingList(true);
    setListError('');
    try {
      const res = await api.codeDeckMyWorkspaces();
      setWorkspaces(res.workspaces);
      setSelectedId((prev) => {
        if (prev && res.workspaces.some((w) => w.id === prev)) return prev;
        return res.workspaces[0]?.id ?? null;
      });
    } catch (err) {
      setListError(err instanceof ApiError ? err.message : '加载云端工作区列表失败。');
    } finally {
      setLoadingList(false);
    }
  }, []);

  useEffect(() => {
    void loadWorkspaces();
    return () => {
      // 组件卸载时递增序号并清空敏感 launchUrl 引用
      launchSeqRef.current += 1;
      setLaunchData(null);
    };
  }, [loadWorkspaces]);

  // 选中工作区变化时自动发起启动
  useEffect(() => {
    if (!selectedWs) {
      destroyIframe();
      setLaunchError(null);
      return;
    }
    if (!selectedWs.workspaceScopeSupported) {
      destroyIframe();
      setLaunchError({
        title: '实例协议版本过旧',
        detail: `实例「${selectedWs.instanceName}」尚未升级支持多员工隔离协议（workspaceScopeV1），请联系老板升级 VPS 上的 CodeDeck 实例。`,
        status: 409,
      });
      return;
    }
    lastAutoReauthRef.current = 0;
    void launchWorkspace(selectedWs.id);
  }, [selectedWs?.id, selectedWs?.workspaceScopeSupported, selectedWs?.instanceName, launchWorkspace, destroyIframe]);

  // iframe 加载超过 15 秒未收到 codedeck:ready 时提示用户可重试
  useEffect(() => {
    if (!launchData || frameReady) {
      setFrameSlow(false);
      return;
    }
    const timer = window.setTimeout(() => setFrameSlow(true), READY_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [launchData, frameReady]);

  // 严格 postMessage 来源与成员哈希校验监听
  useEffect(() => {
    if (!launchData) return;
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== launchData.instanceOrigin) return;
      if (event.source !== iframeRef.current?.contentWindow) return;
      const data = event.data as { type?: unknown; memberHash?: unknown; reason?: unknown } | null;
      if (!data || typeof data !== 'object' || typeof data.type !== 'string') return;

      if (data.type === 'codedeck:ready') {
        const returnedHash = typeof data.memberHash === 'string' ? data.memberHash : '';
        if (!returnedHash || returnedHash !== launchData.expectedMemberHash) {
          launchSeqRef.current += 1;
          destroyIframe();
          setLaunchError({
            title: '安全拦截：工作台身份校验不匹配',
            detail: '远端 CodeDeck 返回的成员隔离标识与当前登录账号不一致，已立即断开连接。请点击重试或联系系统管理员排查。',
          });
          showToast('已拦截异常的云端工作台身份响应');
          return;
        }
        setFrameReady(true);
        setFrameSlow(false);
        return;
      }

      if (data.type === 'codedeck:reauth-needed') {
        const now = Date.now();
        const reasonText = typeof data.reason === 'string' && data.reason.trim() ? data.reason.trim() : '会话凭证已过期';
        if (now - lastAutoReauthRef.current < REAUTH_THROTTLE_MS) {
          launchSeqRef.current += 1;
          destroyIframe();
          setLaunchError({
            title: '工作台会话需要重新连接',
            detail: `远端提示「${reasonText}」，已达到 10 秒内自动重连上限（避免循环刷新）。请手动点击重试连接。`,
          });
          return;
        }
        lastAutoReauthRef.current = now;
        if (selectedId) {
          showToast('工作台会话已过期，正在自动续签连接…');
          void launchWorkspace(selectedId, { isAutoReauth: true });
        }
      }
    };

    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [launchData, selectedId, destroyIframe, launchWorkspace, showToast]);

  const handleManualReconnect = () => {
    if (!selectedWs) return;
    lastAutoReauthRef.current = 0;
    void launchWorkspace(selectedWs.id);
  };

  if (loadingList) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center gap-3 p-8" style={{ color: 'var(--oa-text-2)' }}>
        <Loader2 size={22} className="animate-spin" style={{ color: 'var(--oa-brand)' }} />
        <div className="text-[13px]">正在获取已分配的云端工作区…</div>
      </div>
    );
  }

  if (listError) {
    return (
      <div className="p-5 max-w-[680px] mx-auto w-full">
        <ErrorBanner message={listError} onRetry={loadWorkspaces} />
      </div>
    );
  }

  if (workspaces.length === 0) {
    return (
      <div className="flex-1 flex items-center justify-center p-6">
        <div className="oa-sub-panel max-w-[480px] w-full p-7 text-center space-y-4">
          <div
            className="w-12 h-12 mx-auto rounded-[16px] grid place-items-center"
            style={{ background: 'var(--oa-brand-soft)', color: 'var(--oa-brand)' }}
          >
            <TerminalSquare size={22} strokeWidth={1.8} />
          </div>
          <div className="space-y-1.5">
            <h2 className="m-0 text-[16px] font-bold" style={{ color: 'var(--oa-text)' }}>
              暂未分配云端 AI 工作区
            </h2>
            <p className="m-0 text-[13px] leading-relaxed" style={{ color: 'var(--oa-text-2)' }}>
              请联系老板或系统管理员前往「云端工作区」页面，为您绑定专属个人目录与部门共享资料目录后即可在此直接开启隔离开发环境。
            </p>
          </div>
          <div className="flex items-center justify-center gap-2 pt-1">
            <Button variant="glass" pill onClick={() => void loadWorkspaces()}>
              <RefreshCw size={14} strokeWidth={1.8} />
              <span>刷新状态</span>
            </Button>
            {canOpenAdmin ? (
              <Button variant="primary" pill onClick={() => onNavigate('codedeck-admin')}>
                前往云端工作区管理
              </Button>
            ) : null}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex-1 flex flex-col min-h-0 h-full overflow-hidden">
      {/* 顶部精简悬浮工具条（单行、严格防折行） */}
      <div
        className="shrink-0 flex items-center justify-between gap-2.5 px-3.5 py-2 overflow-x-auto"
        style={{
          borderBottom: '1px solid var(--oa-hairline)',
          background: 'var(--oa-glass-sub)',
        }}
      >
        <div className="flex items-center gap-2 min-w-0 shrink-0">
          {workspaces.length > 1 ? (
            <div className="flex items-center gap-1.5 shrink-0">
              <Server size={14} strokeWidth={1.8} style={{ color: 'var(--oa-text-3)' }} />
              <select
                aria-label="切换云端工作区"
                className="oa-select !h-[30px] !py-0 !px-2.5 !text-[12.5px] !w-auto max-w-[260px]"
                value={selectedId ?? ''}
                onChange={(e) => setSelectedId(Number(e.target.value))}
              >
                {workspaces.map((ws) => (
                  <option key={ws.id} value={ws.id}>
                    {ws.instanceName} · {ws.label}
                    {ws.instanceOnline ? '' : '（离线）'}
                  </option>
                ))}
              </select>
            </div>
          ) : selectedWs ? (
            <div className="oa-metric-pill shrink-0">
              <Server size={13} strokeWidth={1.8} style={{ color: 'var(--oa-brand)' }} />
              <span className="font-semibold" style={{ color: 'var(--oa-text)' }}>
                {selectedWs.instanceName}
              </span>
              <span style={{ color: 'var(--oa-text-3)' }}>/</span>
              <span className="truncate max-w-[180px]" title={selectedWs.directoryPath}>
                {selectedWs.label}
              </span>
            </div>
          ) : null}

          {selectedWs && !selectedWs.instanceOnline ? (
            <Chip tone="warn">
              <CloudOff size={12} strokeWidth={2} />
              <span>实例离线</span>
            </Chip>
          ) : null}

          {/* 当前可见部门共享目录胶囊列表 */}
          {selectedWs && selectedWs.sharedDirs.length > 0 ? (
            <div className="flex items-center gap-1.5 pl-1 shrink-0" style={{ borderLeft: '1px solid var(--oa-hairline)' }}>
              {selectedWs.sharedDirs.map((sd) => {
                const isRw = sd.mode === 'rw';
                return (
                  <span
                    key={`${sd.departmentId ?? 'd'}-${sd.path}`}
                    className={`oa-chip ${isRw ? 'oa-chip-agent' : 'oa-chip-neutral'}`}
                    title={`${sd.departmentName ? `${sd.departmentName} · ` : ''}${sd.path}（${isRw ? '读写' : '只读'}）`}
                  >
                    {isRw ? <FolderGit2 size={12} strokeWidth={1.8} /> : <FolderLock size={12} strokeWidth={1.8} />}
                    <span className="max-w-[120px] truncate">{sd.departmentName || sd.label}</span>
                    <span className="opacity-70">{isRw ? '读写' : '只读'}</span>
                  </span>
                );
              })}
            </div>
          ) : null}
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {selectedWs ? (
            selectedWs.bwrapAvailable ? (
              <span
                className="oa-chip oa-chip-neutral"
                title={`沙箱策略：${sandboxModeLabel(selectedWs.sandboxMode)}（bwrap 内核命名空间隔离已启用）`}
              >
                <ShieldCheck size={12} strokeWidth={1.9} style={{ color: 'var(--oa-ok)' }} />
                <span>内核隔离已启用</span>
              </span>
            ) : (
              <span
                className="oa-chip oa-chip-warn"
                title={selectedWs.bwrapReason || `bwrap 不可用，当前策略：${sandboxModeLabel(selectedWs.sandboxMode)}`}
              >
                <ShieldAlert size={12} strokeWidth={1.9} />
                <span>{sandboxModeLabel(selectedWs.sandboxMode)} · 无 bwrap</span>
              </span>
            )
          ) : null}

          <Button
            variant="glass"
            size="sm"
            pill
            onClick={handleManualReconnect}
            disabled={launching || !selectedWs || !selectedWs.workspaceScopeSupported}
          >
            <RefreshCw size={13} strokeWidth={1.9} className={launching ? 'animate-spin' : ''} />
            <span>重新连接</span>
          </Button>
        </div>
      </div>

      {/* 主内嵌工作台区域 */}
      <div className="relative flex-1 min-h-0 flex flex-col overflow-hidden">
        {launchError ? (
          <div className="flex-1 flex items-center justify-center p-6">
            <div className="oa-sub-panel max-w-[480px] w-full p-6 text-center space-y-3.5">
              <div
                className="w-11 h-11 mx-auto rounded-full grid place-items-center"
                style={{ background: 'var(--oa-danger-soft)', color: 'var(--oa-danger)' }}
              >
                <AlertTriangle size={20} strokeWidth={2} />
              </div>
              <div className="space-y-1.5">
                <h3 className="m-0 text-[15.5px] font-bold" style={{ color: 'var(--oa-text)' }}>
                  {launchError.title}
                </h3>
                <p className="m-0 text-[13px] leading-relaxed" style={{ color: 'var(--oa-text-2)' }}>
                  {launchError.detail}
                </p>
              </div>
              <div className="flex items-center justify-center gap-2 pt-1">
                <Button variant="primary" pill onClick={handleManualReconnect} disabled={launching}>
                  <RefreshCw size={14} strokeWidth={1.9} className={launching ? 'animate-spin' : ''} />
                  <span>重试连接</span>
                </Button>
                <Button variant="glass" pill onClick={() => void loadWorkspaces()}>
                  刷新工作区列表
                </Button>
              </div>
            </div>
          </div>
        ) : (
          <>
            {launchData ? (
              <iframe
                key={iframeKey}
                ref={iframeRef}
                src={launchData.launchUrl}
                title={`AI 工作台 · ${selectedWs?.label ?? ''}`}
                allow="clipboard-read; clipboard-write"
                className="w-full h-full flex-1 border-0 bg-transparent"
              />
            ) : null}

            {/* 启动与握手等待遮罩（收到 codedeck:ready 且 memberHash 校验通过后消失） */}
            {launching || (launchData && !frameReady) ? (
              <div
                className="absolute inset-0 flex flex-col items-center justify-center gap-3 p-6 z-10"
                style={{
                  background: 'var(--oa-glass-panel)',
                }}
              >
                <Loader2 size={24} className="animate-spin" style={{ color: 'var(--oa-brand)' }} />
                <div className="text-[14px] font-semibold" style={{ color: 'var(--oa-text)' }}>
                  {launching ? '正在签发隔离会话并连接云端 VPS…' : '正在校验工作台身份并初始化界面…'}
                </div>
                <div className="text-[12px]" style={{ color: 'var(--oa-text-3)' }}>
                  {frameSlow
                    ? '连接耗时较长，请确认 VPS 实例网络可达或点击下方按钮重试。'
                    : '个人目录与部门共享目录将在隔离上下文中加载'}
                </div>
                {frameSlow ? (
                  <Button variant="glass" size="sm" pill onClick={handleManualReconnect}>
                    <RefreshCw size={13} strokeWidth={1.9} />
                    <span>重新连接</span>
                  </Button>
                ) : null}
              </div>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}
