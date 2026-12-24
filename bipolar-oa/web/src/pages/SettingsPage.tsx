/**
 * P37 系统设置与运维面板（M15）：
 * - 系统健康状态、数据库 Schema 版本与 HTTPS PUBLIC_URL 安全自检；
 * - 自定义企业品牌名称与副标题配置；
 * - 在线 SQLite 热备份触发与 30 天备份保留指引；
 * - 建好正式老板账号后一键安全停用内置 admin（同事务永久撤销旧兼容令牌）。
 */
import React, { useEffect, useState } from 'react';
import { Activity, Check, Copy, HardDrive, Palette, ShieldAlert, Terminal } from 'lucide-react';
import type { SystemHealthDto, UserDto } from '../../../src/shared/api.js';
import { api, ApiError } from '../api.js';
import { copyText, formatTime } from '../util.js';
import { Button, Chip, ConfirmModal, ErrorBanner, Field, useToast } from '../components/ui/index.js';

export function SettingsPage({
  user,
  onRefreshSession,
}: {
  user: UserDto;
  onRefreshSession: () => Promise<void>;
}) {
  const { showToast } = useToast();
  const [health, setHealth] = useState<SystemHealthDto | null>(null);
  const [brandName, setBrandName] = useState('');
  const [brandSub, setBrandSub] = useState('');
  const [error, setError] = useState('');
  const [busyBackup, setBusyBackup] = useState(false);
  const [disableAdminOpen, setDisableAdminOpen] = useState(false);
  const [copiedCron, setCopiedCron] = useState(false);

  const load = async () => {
    setError('');
    try {
      const h = await api.systemHealth();
      setHealth(h);
      setBrandName(h.brand.name);
      setBrandSub(h.brand.subtitle);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : '加载系统状态失败。');
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const handleSaveBrand = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await api.updateBrand({ name: brandName.trim(), subtitle: brandSub.trim() });
      showToast('系统品牌名称已更新');
      await onRefreshSession();
      await load();
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '保存失败');
    }
  };

  const handleBackup = async () => {
    setBusyBackup(true);
    try {
      const res = await api.runBackup();
      showToast(`在线备份成功：${res.backupPath.split('/').pop()}`);
      await load();
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '备份失败');
    } finally {
      setBusyBackup(false);
    }
  };

  return (
    <div className="space-y-4">
      {error ? <ErrorBanner message={error} onRetry={load} /> : null}

      {health ? (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
          {/* 左侧：健康与安全自检 + 内置 admin 治理 */}
          <div className="lg:col-span-7 space-y-4">
            <section className="oa-sub-panel p-5 space-y-3.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Activity size={16} strokeWidth={1.9} style={{ color: 'var(--oa-brand)' }} />
                  <h2 className="m-0 text-[15px] font-bold">系统运行与安全自检</h2>
                </div>
                <Chip tone="ok">服务正常 · v{health.version}</Chip>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 text-[13px] tabular-nums">
                <div className="rounded-[12px] p-3" style={{ background: 'var(--oa-surface-soft)' }}>
                  <div className="text-[11.5px]" style={{ color: 'var(--oa-text-3)' }}>运行时长</div>
                  <div className="font-bold text-[15px] mt-0.5">{health.uptimeSec} 秒</div>
                </div>
                <div className="rounded-[12px] p-3" style={{ background: 'var(--oa-surface-soft)' }}>
                  <div className="text-[11.5px]" style={{ color: 'var(--oa-text-3)' }}>数据库 Schema</div>
                  <div className="font-bold text-[15px] mt-0.5">v{health.schemaVersion} (WAL)</div>
                </div>
                <div className="rounded-[12px] p-3" style={{ background: 'var(--oa-surface-soft)' }}>
                  <div className="text-[11.5px]" style={{ color: 'var(--oa-text-3)' }}>活跃正式老板</div>
                  <div className="font-bold text-[15px] mt-0.5">{health.activeBossCount} 名</div>
                </div>
              </div>

              <div className="rounded-[13px] p-3.5 text-[12.5px] space-y-2" style={{ background: 'var(--oa-surface-soft)' }}>
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold">对外访问基址（PUBLIC_URL）</span>
                  <Chip tone={health.httpsReady ? 'ok' : 'warn'}>
                    {health.httpsReady ? 'HTTPS 已就绪' : '非 HTTPS（仅限本地/内网演示）'}
                  </Chip>
                </div>
                <div className="oa-terminal !py-2 !px-3 !text-[12px] select-all">
                  {health.publicUrl || '未显式配置（生产环境须配置 https:// PUBLIC_URL）'}
                </div>
              </div>
            </section>

            <section className="oa-sub-panel p-5 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <ShieldAlert size={16} strokeWidth={1.9} style={{ color: 'var(--oa-warn)' }} />
                  <h2 className="m-0 text-[15px] font-bold">内置管理员（admin）安全收尾</h2>
                </div>
                <Chip tone={health.builtinAdminActive ? 'warn' : 'ok'}>
                  {health.builtinAdminActive ? '内置 admin 仍启用' : '内置 admin 已安全停用'}
                </Chip>
              </div>
              <p className="m-0 text-[12.5px] leading-relaxed" style={{ color: 'var(--oa-text-2)' }}>
                初始化完成并创建好正式老板账号（且完成首次改密登录）后，建议在此一键停用内置 admin 账号。停用后不可恢复，并会同步永久撤销所有升级遗留的旧兼容令牌。
              </p>
              {health.builtinAdminActive && user.role === 'boss' ? (
                <Button
                  variant="danger-glass"
                  disabled={!health.canDisableBuiltinAdmin}
                  onClick={() => setDisableAdminOpen(true)}
                >
                  {health.canDisableBuiltinAdmin
                    ? '安全停用内置 admin'
                    : '请先新建另一名老板账号并完成改密后方可停用'}
                </Button>
              ) : null}
            </section>
          </div>

          {/* 右侧：品牌定制 + 在线备份 */}
          <div className="lg:col-span-5 space-y-4">
            <form onSubmit={handleSaveBrand} className="oa-sub-panel p-5 space-y-3.5">
              <div className="flex items-center gap-2">
                <Palette size={16} strokeWidth={1.9} style={{ color: 'var(--oa-brain)' }} />
                <h2 className="m-0 text-[15px] font-bold">企业系统名称定制</h2>
              </div>
              <Field label="左上角系统主名称">
                <input className="oa-input" value={brandName} onChange={(e) => setBrandName(e.target.value)} required />
              </Field>
              <Field label="副标题">
                <input className="oa-input" value={brandSub} onChange={(e) => setBrandSub(e.target.value)} required />
              </Field>
              <Button variant="primary" size="sm" pill type="submit">
                保存品牌名称
              </Button>
            </form>

            <section className="oa-sub-panel p-5 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <HardDrive size={16} strokeWidth={1.9} style={{ color: 'var(--oa-ok)' }} />
                  <h2 className="m-0 text-[15px] font-bold">SQLite 在线热备份与恢复</h2>
                </div>
                <span className="oa-pill-eyebrow">30 天保留</span>
              </div>
              <p className="m-0 text-[12.5px] leading-relaxed" style={{ color: 'var(--oa-text-2)' }}>
                {health.backupHint}
              </p>
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2 text-[11.5px]" style={{ color: 'var(--oa-text-3)' }}>
                  <span className="inline-flex items-center gap-1">
                    <Terminal size={12} strokeWidth={1.8} />
                    每日定时备份脚本（cron）
                  </span>
                  <button
                    type="button"
                    className="oa-ink-copy-btn !h-[24px] !px-2.5 !text-[11px]"
                    onClick={async () => {
                      await copyText('bash scripts/backup.sh');
                      setCopiedCron(true);
                      showToast('已复制定时备份命令');
                      setTimeout(() => setCopiedCron(false), 1800);
                    }}
                  >
                    {copiedCron ? <Check size={11.5} strokeWidth={2.4} /> : <Copy size={11.5} strokeWidth={2} />}
                    <span>{copiedCron ? '已复制' : '复制'}</span>
                  </button>
                </div>
                <div className="oa-terminal !py-2 !px-3 !text-[12px] select-all">bash scripts/backup.sh</div>
              </div>
              {health.lastBackupAt ? (
                <div className="rounded-[12px] p-3 text-[12px]" style={{ background: 'var(--oa-surface-soft)' }}>
                  <div className="font-semibold">最近备份：{formatTime(health.lastBackupAt)}</div>
                  <div className="oa-mono text-[11px] truncate mt-0.5" style={{ color: 'var(--oa-text-3)' }}>
                    {health.lastBackupPath}
                  </div>
                </div>
              ) : null}
              <Button variant="tonal" size="sm" pill onClick={handleBackup} disabled={busyBackup}>
                {busyBackup ? '正在执行热备份…' : '立即触发一次在线热备份'}
              </Button>
              <details className="text-[12px] pt-1" style={{ color: 'var(--oa-text-2)' }}>
                <summary className="cursor-pointer font-semibold">查看备份恢复操作指引</summary>
                <ol className="mt-2 pl-4 space-y-1 leading-relaxed">
                  <li>停止 bipolar-oa 服务；</li>
                  <li>移走损坏库并清理残留 <code className="oa-mono">bipolar-oa.db-wal / -shm</code>；</li>
                  <li>将校验通过的 <code className="oa-mono">bipolar-oa-YYYYMMDD-*.db</code> 拷回 <code className="oa-mono">DATA_DIR/bipolar-oa.db</code>；</li>
                  <li>重启服务并核对 <code className="oa-mono">/healthz</code> 与「操作记录」。</li>
                </ol>
              </details>
            </section>
          </div>
        </div>
      ) : null}

      <ConfirmModal
        open={disableAdminOpen}
        onClose={() => setDisableAdminOpen(false)}
        title="安全停用内置 admin 账号"
        impact="停用后内置 admin 将永久不可登录且不可恢复，同时所有旧 aiConnection 遗留兼容令牌也会被立刻永久撤销。请确保您当前已登录的是正式老板账号。"
        confirmLabel="永久停用内置 admin"
        onConfirm={async () => {
          try {
            await api.disableBuiltinAdmin();
            setDisableAdminOpen(false);
            showToast('内置 admin 已安全停用，旧兼容令牌已全部撤销');
            await load();
          } catch (e) {
            showToast(e instanceof ApiError ? e.message : '操作失败');
            setDisableAdminOpen(false);
          }
        }}
      />
    </div>
  );
}
