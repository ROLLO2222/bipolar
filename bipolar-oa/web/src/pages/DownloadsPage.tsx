/**
 * 客户端下载中心（Bipolar Connector 跨平台安装包分发页）：
 * - 自动探测员工电脑系统与芯片架构（优先通过 userAgentData + WebGL 识别 Apple Silicon M 芯片，
 *   无法精确区分的 macOS 默认优先推荐 M 芯片版，并并列展示 Intel 版与 Windows 64 位版）；
 * - 展示真实版本号、包体积、SHA-256 校验值与一键复制、以及三步快速绑定与 macOS 首次打开指引。
 */
import React, { useEffect, useState } from 'react';
import {
  Check,
  CheckCircle2,
  Copy,
  Cpu,
  Download,
  Laptop,
  Monitor,
  ShieldCheck,
  Terminal,
} from 'lucide-react';
import type { DownloadArtifactDto, DownloadsCatalogDto } from '../../../src/shared/api.js';
import { api, ApiError } from '../api.js';
import { copyText, formatTime } from '../util.js';
import { Button, Chip, ErrorBanner, useToast } from '../components/ui/index.js';
import type { NavRoute } from '../components/ui/index.js';

type DetectedTarget = 'mac-arm64' | 'mac-x64' | 'win-x64';

/** P2-1：综合 userAgentData 高熵架构与 WebGL 渲染器识别 Apple Silicon M 芯片 / Intel / Windows */
async function detectClientTarget(): Promise<{ target: DetectedTarget; label: string }> {
  const ua = navigator.userAgent || '';
  if (/Windows|Win64|Win32/i.test(ua)) {
    return { target: 'win-x64', label: 'Windows 64 位' };
  }

  if (/Macintosh|Mac OS X/i.test(ua)) {
    try {
      const navAny = navigator as Navigator & {
        userAgentData?: { getHighEntropyValues?: (hints: string[]) => Promise<{ architecture?: string }> };
      };
      const hints = await navAny.userAgentData?.getHighEntropyValues?.(['architecture']);
      if (hints?.architecture) {
        const arch = hints.architecture.toLowerCase();
        if (arch.includes('arm')) return { target: 'mac-arm64', label: 'macOS Apple Silicon (M 芯片)' };
        if (arch.includes('x86')) return { target: 'mac-x64', label: 'macOS Intel 芯片' };
      }
    } catch {
      /* ignore */
    }

    try {
      const canvas = document.createElement('canvas');
      const gl = (canvas.getContext('webgl') || canvas.getContext('experimental-webgl')) as WebGLRenderingContext | null;
      if (gl) {
        const ext = gl.getExtension('WEBGL_debug_renderer_info');
        if (ext) {
          const renderer = String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) || '');
          if (/Apple\s+M\d|Apple\s+GPU/i.test(renderer)) {
            return { target: 'mac-arm64', label: 'macOS Apple Silicon (M 芯片)' };
          }
          if (/Intel|AMD|Radeon/i.test(renderer)) {
            return { target: 'mac-x64', label: 'macOS Intel 芯片' };
          }
        }
      }
    } catch {
      /* ignore */
    }

    // Safari / Firefox 无法读底层架构时，默认优先推荐 Apple Silicon M 芯片版
    return { target: 'mac-arm64', label: 'macOS（默认优先推荐 M 芯片版）' };
  }

  return { target: 'mac-arm64', label: '推荐优先下载 macOS M 芯片版' };
}

function formatBytes(bytes: number | null): string {
  if (!bytes || bytes <= 0) return '—';
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${Math.round(bytes / 1024)} KB`;
}

export function DownloadsPage({
  onNavigate,
}: {
  onNavigate: (r: NavRoute) => void;
}) {
  const { showToast } = useToast();
  const [catalog, setCatalog] = useState<DownloadsCatalogDto | null>(null);
  const [detected, setDetected] = useState<{ target: DetectedTarget; label: string }>({
    target: 'mac-arm64',
    label: '正在识别当前设备…',
  });
  const [error, setError] = useState('');
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const load = async () => {
    setError('');
    try {
      const res = await api.downloads();
      setCatalog(res);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : '加载客户端安装包清单失败。');
    }
  };

  useEffect(() => {
    void load();
    void detectClientTarget().then(setDetected);
  }, []);

  const handleCopy = async (key: string, text: string, msg: string) => {
    await copyText(text);
    setCopiedId(key);
    showToast(msg);
    setTimeout(() => setCopiedId((prev) => (prev === key ? null : prev)), 1800);
  };

  const recommended = catalog?.artifacts.find((a) => a.id === detected.target) ?? catalog?.artifacts[0] ?? null;

  return (
    <div className="space-y-4">
      {error ? <ErrorBanner message={error} onRetry={load} /> : null}

      {/* 顶部 Hero 推荐下载横幅 */}
      <section className="oa-sub-panel p-5 sm:p-6">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-5">
          <div className="space-y-2.5 min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="oa-pill-eyebrow ink">Bipolar Connector v{catalog?.version ?? '1.0.0'}</span>
              <Chip tone="brand">检测到设备：{detected.label}</Chip>
              <Chip tone="ok">24h 托盘常驻 · 零 Token 监听</Chip>
            </div>
            <h2 className="m-0 text-[20px] font-bold tracking-tight" style={{ color: 'var(--oa-text)' }}>
              下载桌面 Agent 连接器，让员工电脑上的指定会话随时待命
            </h2>
            <p className="m-0 text-[13.5px] leading-relaxed max-w-[740px]" style={{ color: 'var(--oa-text-2)' }}>
              安装在员工的 Mac 或 Windows 电脑后，托盘 24 小时静默监听 Bipolar OA 协作通知。总大脑或其他部门点名时，
              精准唤醒对应电脑上绑定好的那一个专职 Session（Codex / Claude Code / Antigravity / Pi Agent），员工可全程查看日志、补充指导意见或先审稿再回群。
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5 shrink-0">
            {recommended?.available && recommended.downloadUrl ? (
              <a
                href={recommended.downloadUrl}
                download={recommended.filename ?? undefined}
                className="oa-btn oa-btn-primary oa-btn-pill h-10 px-5 text-[13.5px] no-underline inline-flex items-center gap-2"
              >
                <Download size={16} strokeWidth={2.2} />
                <span>下载 {recommended.shortLabel}（{formatBytes(recommended.sizeBytes)}）</span>
              </a>
            ) : (
              <Button variant="primary" pill disabled>
                <Download size={15} />
                <span>当前平台安装包待上传</span>
              </Button>
            )}
            <Button variant="glass" pill onClick={() => onNavigate('my-agents')}>
              <Cpu size={14} strokeWidth={2} />
              <span>去「我的 Agent」复制配置</span>
            </Button>
          </div>
        </div>
      </section>

      {/* 三端安装包卡片（M 芯片置顶优先） */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        {(catalog?.artifacts ?? []).map((item: DownloadArtifactDto) => {
          const isMatch = item.id === detected.target;
          const isMac = item.platform === 'macos';
          return (
            <section
              key={item.id}
              className="oa-sub-panel p-5 flex flex-col gap-3.5"
              style={
                isMatch
                  ? {
                      borderColor: 'var(--oa-brand)',
                      boxShadow: '0 0 0 2px color-mix(in srgb, var(--oa-brand) 16%, transparent)',
                    }
                  : undefined
              }
            >
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-center gap-2.5 min-w-0">
                  <div
                    className="w-10 h-10 rounded-[12px] grid place-items-center shrink-0"
                    style={{
                      background: isMatch ? 'var(--oa-brand-soft)' : 'var(--oa-surface-soft)',
                      color: isMatch ? 'var(--oa-brand)' : 'var(--oa-text-2)',
                    }}
                  >
                    {isMac ? <Laptop size={19} strokeWidth={1.9} /> : <Monitor size={19} strokeWidth={1.9} />}
                  </div>
                  <div className="min-w-0">
                    <div className="font-bold text-[15px] truncate">{item.label}</div>
                    <div className="text-[12px] mt-0.5 truncate" style={{ color: 'var(--oa-text-3)' }}>
                      {item.minOs}
                    </div>
                  </div>
                </div>
                <Chip tone={isMatch ? 'brand' : item.available ? 'ok' : 'neutral'}>
                  {isMatch ? '适配当前设备' : item.badge}
                </Chip>
              </div>

              <div
                className="rounded-[12px] p-3 text-[12px] space-y-1.5 tabular-nums"
                style={{ background: 'var(--oa-surface-soft)' }}
              >
                <div className="flex items-center justify-between gap-2">
                  <span style={{ color: 'var(--oa-text-3)' }}>安装包文件</span>
                  <span className="oa-mono font-medium truncate max-w-[200px]" title={item.filename ?? ''}>
                    {item.filename ?? '尚未构建/上传'}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span style={{ color: 'var(--oa-text-3)' }}>体积 / 更新</span>
                  <span>
                    {formatBytes(item.sizeBytes)}
                    {item.builtAt ? ` · ${formatTime(Date.parse(item.builtAt))}` : ''}
                  </span>
                </div>
                {item.sha256 ? (
                  <div className="flex items-center justify-between gap-2 pt-1" style={{ borderTop: '1px solid var(--oa-hairline)' }}>
                    <span style={{ color: 'var(--oa-text-3)' }}>SHA-256</span>
                    <button
                      type="button"
                      className="oa-mono text-[11px] inline-flex items-center gap-1 cursor-pointer bg-transparent border-0 p-0"
                      style={{ color: 'var(--oa-brand)' }}
                      onClick={() => handleCopy(item.id, item.sha256!, `已复制 ${item.shortLabel} 的 SHA-256`)}
                    >
                      <span>{item.sha256.slice(0, 12)}…</span>
                      {copiedId === item.id ? <Check size={12} /> : <Copy size={12} />}
                    </button>
                  </div>
                ) : null}
              </div>

              <p className="m-0 text-[12px] leading-relaxed flex-1" style={{ color: 'var(--oa-text-2)' }}>
                {item.installNote}
              </p>

              <div className="pt-1">
                {item.available && item.downloadUrl ? (
                  <a
                    href={item.downloadUrl}
                    download={item.filename ?? undefined}
                    className={`oa-btn ${isMatch ? 'oa-btn-primary' : 'oa-btn-glass'} w-full justify-center no-underline inline-flex items-center gap-2`}
                  >
                    <Download size={14} strokeWidth={2.1} />
                    <span>下载 {item.shortLabel}</span>
                  </a>
                ) : (
                  <Button variant="glass" className="w-full" disabled>
                    暂未上传该平台安装包
                  </Button>
                )}
              </div>
            </section>
          );
        })}
      </div>

      {/* 下方双栏：3 步上手指引 + macOS 首次放行与版本特性 */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        <section className="lg:col-span-7 oa-sub-panel p-5 space-y-3.5">
          <div className="flex items-center gap-2">
            <ShieldCheck size={16} strokeWidth={1.9} style={{ color: 'var(--oa-brand)' }} />
            <h3 className="m-0 text-[15px] font-bold">员工 3 步完成 24 小时精准唤醒配置</h3>
          </div>
          <ol className="m-0 pl-5 space-y-2.5 text-[13px] leading-relaxed" style={{ color: 'var(--oa-text-2)' }}>
            <li>
              <strong style={{ color: 'var(--oa-text)' }}>安装并启动连接器</strong>：下载上方适配您电脑芯片的安装包，打开后点击左栏底部开启「开机自动启动」（关闭窗口将最小化至顶部菜单栏 / 右下角托盘持续值守）。
            </li>
            <li>
              <strong style={{ color: 'var(--oa-text)' }}>一键导入本岗位令牌</strong>：在 Bipolar OA 左侧进入{' '}
              <button
                type="button"
                className="bg-transparent border-0 p-0 font-semibold cursor-pointer underline"
                style={{ color: 'var(--oa-brand)' }}
                onClick={() => onNavigate('my-agents')}
              >
                我的 Agent
              </button>
              ，点击对应岗位卡片的「复制连接器配置」，回到桌面连接器点击「新增会话绑定 → 粘贴导入 JSON」即可自动填充 OA 地址与加密令牌。
            </li>
            <li>
              <strong style={{ color: 'var(--oa-text)' }}>锁定专职干活 Session</strong>：在连接器里选择授权项目，从本机已有列表勾选专职会话（或留空由首次唤醒自动创建），开启监听即可。如需人工把关，可切换为「先出草稿待我确认再发群」。
            </li>
          </ol>

          <div className="pt-2 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-[12.5px] font-semibold">
                <Terminal size={13.5} style={{ color: 'var(--oa-text-3)' }} />
                <span>macOS 首次打开如提示「无法验证开发者」一行放行命令</span>
              </div>
              <button
                type="button"
                className="oa-ink-copy-btn"
                onClick={() =>
                  handleCopy(
                    'quarantine',
                    'xattr -dr com.apple.quarantine "/Applications/Bipolar Connector.app"',
                    '已复制 macOS 首次放行命令',
                  )
                }
              >
                {copiedId === 'quarantine' ? <Check size={12} /> : <Copy size={12} />}
                <span>{copiedId === 'quarantine' ? '已复制' : '复制命令'}</span>
              </button>
            </div>
            <pre className="oa-terminal m-0 select-all whitespace-pre-wrap break-all">
              xattr -dr com.apple.quarantine "/Applications/Bipolar Connector.app"
            </pre>
          </div>
        </section>

        <section className="lg:col-span-5 oa-sub-panel p-5 space-y-3.5">
          <div className="flex items-center gap-2">
            <CheckCircle2 size={16} strokeWidth={1.9} style={{ color: 'var(--oa-brand)' }} />
            <h3 className="m-0 text-[15px] font-bold">v{catalog?.version ?? '1.0.0'} 生产级特性清单</h3>
          </div>
          <ul className="m-0 pl-5 space-y-2 text-[13px] leading-relaxed" style={{ color: 'var(--oa-text-2)' }}>
            {(catalog?.releaseNotes ?? []).map((note, idx) => (
              <li key={idx}>{note}</li>
            ))}
          </ul>
          <div
            className="rounded-[12px] p-3.5 text-[12px] leading-relaxed"
            style={{ background: 'var(--oa-surface-soft)', color: 'var(--oa-text-3)' }}
          >
            安全边界提示：桌面连接器仅绑定本机 <span className="oa-mono">127.0.0.1</span> 并使用操作系统钥匙串（macOS Keychain / Windows DPAPI）加密保存您的 Agent 令牌；所有唤醒提示词均经 stdin 安全管道传输，绝不向任意网页暴露本地控制接口。
          </div>
        </section>
      </div>
    </div>
  );
}
