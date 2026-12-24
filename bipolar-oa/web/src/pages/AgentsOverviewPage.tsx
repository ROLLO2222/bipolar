/**
 * P31 Agent 总览（M03 / M09）：
 * - 老板/管理员看全公司（含旧迁移令牌），部门负责人仅看本部门；
 * - 老板专属「指定/切换为总大脑」（高危具名弹窗，自动撤销原总大脑令牌并作废待批单）；
 * - 按角色分级撤销异常 Agent 令牌或停用/启用 Agent（管理员禁撤老板名下令牌）。
 */
import React, { useEffect, useMemo, useState } from 'react';
import type { AgentDto, AgentTokenDto, UserDto } from '../../../src/shared/api.js';
import { PRESENCE_LABEL } from '../../../src/shared/agent.js';
import { api, ApiError } from '../api.js';
import { formatTime } from '../util.js';
import {
  Button,
  Chip,
  ConfirmModal,
  Drawer,
  EmptyState,
  ErrorBanner,
  useToast,
} from '../components/ui/index.js';

export function AgentsOverviewPage({ user, refreshTick }: { user: UserDto; refreshTick: number }) {
  const { showToast } = useToast();
  const [agents, setAgents] = useState<AgentDto[]>([]);
  const [legacyTokens, setLegacyTokens] = useState<AgentTokenDto[]>([]);
  const [selected, setSelected] = useState<AgentDto | null>(null);
  const [error, setError] = useState('');
  const [switchTarget, setSwitchTarget] = useState<AgentDto | null>(null);
  const [deptFilter, setDeptFilter] = useState('all');
  const [presenceFilter, setPresenceFilter] = useState('all');
  const [delegateFilter, setDelegateFilter] = useState<'all' | 'on' | 'off'>('all');

  const load = async () => {
    setError('');
    try {
      const res = await api.agentsOverview();
      setAgents(res.agents);
      setLegacyTokens(res.legacyTokens);
      setSelected((prev) => (prev ? res.agents.find((a) => a.id === prev.id) ?? null : null));
    } catch (e) {
      setError(e instanceof ApiError ? e.message : '加载 Agent 总览失败。');
    }
  };

  useEffect(() => {
    void load();
  }, [refreshTick]);

  const canManageAgent = (ag: AgentDto) => {
    if (user.role === 'boss') return true;
    if (user.role === 'sysadmin') return ag.ownerRole !== 'boss' && !ag.isBrain;
    return ag.ownerRole === 'employee';
  };

  const deptNames = useMemo(
    () => [...new Set(agents.map((a) => a.departmentName).filter((x): x is string => !!x))],
    [agents],
  );

  const filteredAgents = useMemo(
    () =>
      agents.filter((ag) => {
        if (deptFilter !== 'all' && (ag.departmentName ?? '总大脑') !== deptFilter) return false;
        if (presenceFilter !== 'all' && ag.presence !== presenceFilter) return false;
        if (delegateFilter === 'on' && !ag.allowDelegate) return false;
        if (delegateFilter === 'off' && ag.allowDelegate) return false;
        return true;
      }),
    [agents, deptFilter, presenceFilter, delegateFilter],
  );

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <select
            className="oa-select !w-auto !h-[34px] !py-0 !text-[12.5px]"
            aria-label="按部门筛选 Agent"
            value={deptFilter}
            onChange={(e) => setDeptFilter(e.target.value)}
          >
            <option value="all">全部部门</option>
            <option value="总大脑">总大脑</option>
            {deptNames.map((d) => (
              <option key={d} value={d}>
                {d}
              </option>
            ))}
          </select>
          <select
            className="oa-select !w-auto !h-[34px] !py-0 !text-[12.5px]"
            aria-label="按在线状态筛选"
            value={presenceFilter}
            onChange={(e) => setPresenceFilter(e.target.value)}
          >
            <option value="all">全部在线态</option>
            <option value="listening">监听中</option>
            <option value="active">活跃</option>
            <option value="idle">空闲</option>
            <option value="offline">离线</option>
          </select>
          <select
            className="oa-select !w-auto !h-[34px] !py-0 !text-[12.5px]"
            aria-label="按代办开关筛选"
            value={delegateFilter}
            onChange={(e) => setDelegateFilter(e.target.value as 'all' | 'on' | 'off')}
          >
            <option value="all">全部代办态</option>
            <option value="on">代办已开启</option>
            <option value="off">代办关闭</option>
          </select>
        </div>
        <span className="text-[12px] tabular-nums" style={{ color: 'var(--oa-text-3)' }}>
          显示 {filteredAgents.length} / {agents.length}
        </span>
      </div>

      {error ? <ErrorBanner message={error} onRetry={load} /> : null}

      {filteredAgents.length === 0 ? (
        <EmptyState title="暂无符合条件的 Agent" description="可调整筛选条件或让员工在「我的 Agent」创建岗位 Agent。" />
      ) : (
        <div className="oa-table-wrap">
          <table className="oa-table">
            <thead>
              <tr>
                <th>Agent 名称 / 身份</th>
                <th>所属员工与部门</th>
                <th>基础职责说明</th>
                <th>在线态 / 有效令牌</th>
                <th>代办 / 状态</th>
              </tr>
            </thead>
            <tbody>
              {filteredAgents.map((ag) => (
                <tr key={ag.id} onClick={() => setSelected(ag)}>
                  <td>
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="font-semibold text-[14px]">{ag.name}</span>
                      {ag.isBrain ? <Chip tone="brain">总大脑</Chip> : null}
                    </div>
                  </td>
                  <td>
                    <div className="text-[13px] font-medium">{ag.ownerDisplayName}</div>
                    <div className="text-[11.5px]" style={{ color: 'var(--oa-text-3)' }}>
                      {ag.departmentName ? `${ag.departmentName} · ${ag.positionTitle}` : '无单一部门限制'}
                    </div>
                  </td>
                  <td className="max-w-[260px]">
                    <div className="text-[12.5px] truncate" style={{ color: 'var(--oa-text-2)' }}>
                      {ag.dutySummary || '—'}
                    </div>
                  </td>
                  <td>
                    <div className="flex items-center gap-2">
                      <Chip tone={ag.presence === 'listening' ? 'ok' : ag.presence === 'active' ? 'brand' : 'neutral'}>
                        {PRESENCE_LABEL[ag.presence]}
                      </Chip>
                      <span className="text-[12px] tabular-nums" style={{ color: 'var(--oa-text-3)' }}>
                        {ag.activeTokenCount} 令牌
                      </span>
                    </div>
                  </td>
                  <td>
                    <div className="flex items-center gap-1.5">
                      {ag.allowDelegate ? <Chip tone="brand">代办开</Chip> : null}
                      {ag.status === 'disabled' ? <Chip tone="danger">已停用</Chip> : <span className="text-[12px]">正常</span>}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {legacyTokens.length > 0 ? (
        <section className="oa-sub-panel p-4 space-y-2">
          <div className="text-[13px] font-bold">旧 aiConnection 兼容令牌 ({legacyTokens.length})</div>
          <div className="text-[12px]" style={{ color: 'var(--oa-text-3)' }}>
            仅在内置 admin 活跃期间允许访问旧迁移项目；停用内置 admin 后将全部自动永久撤销。
          </div>
          {legacyTokens.map((t) => (
            <div key={t.id} className="oa-list-row flex items-center justify-between gap-2 !py-2">
              <div>
                <div className="oa-mono text-[13px] font-semibold">{t.name}</div>
                <div className="text-[11.5px]" style={{ color: 'var(--oa-text-3)' }}>
                  最近活跃：{formatTime(t.lastSeenAt)}
                </div>
              </div>
              {t.revokedAt ? (
                <Chip tone="neutral">已撤销</Chip>
              ) : user.role === 'boss' ? (
                <Button
                  variant="danger-glass"
                  size="sm"
                  onClick={async () => {
                    await api.revokeToken(t.id);
                    showToast('旧兼容令牌已永久撤销');
                    await load();
                  }}
                >
                  撤销旧令牌
                </Button>
              ) : null}
            </div>
          ))}
        </section>
      ) : null}

      {/* 右侧 Agent 检查器与分级操作抽屉 */}
      <Drawer
        open={!!selected}
        onClose={() => setSelected(null)}
        title={selected?.name ?? ''}
        subtitle={selected ? `${selected.ownerDisplayName} · ${selected.departmentName ?? '老板总大脑'}` : undefined}
      >
        {selected ? (
          <div className="space-y-4">
            <div className="flex flex-wrap gap-1.5">
              <Chip tone={selected.isBrain ? 'brain' : 'agent'}>{selected.isBrain ? '公司总大脑' : '岗位 Agent'}</Chip>
              <Chip tone={selected.status === 'active' ? 'ok' : 'danger'}>
                {selected.status === 'active' ? '启用中' : '已停用'}
              </Chip>
              <Chip tone="neutral">最近活跃：{formatTime(selected.lastSeenAt)}</Chip>
            </div>

            <div className="rounded-[12px] p-3 text-[12.5px]" style={{ background: 'var(--oa-surface-soft)' }}>
              <div className="font-semibold mb-1">基础职责说明</div>
              <div style={{ color: 'var(--oa-text-2)' }}>{selected.dutySummary || '未填写'}</div>
            </div>

            {canManageAgent(selected) ? (
              <div className="flex flex-wrap gap-2">
                {user.role === 'boss' && selected.ownerRole === 'boss' && !selected.isBrain && selected.status === 'active' ? (
                  <Button variant="tonal" size="sm" onClick={() => setSwitchTarget(selected)}>
                    指定为公司总大脑
                  </Button>
                ) : null}
                {selected.status === 'active' ? (
                  <Button
                    variant="danger-glass"
                    size="sm"
                    onClick={async () => {
                      await api.disableAgent(selected.id);
                      showToast(`已停用 Agent「${selected.name}」并撤销其全部令牌`);
                      await load();
                    }}
                  >
                    停用此 Agent
                  </Button>
                ) : (
                  <Button
                    variant="primary"
                    size="sm"
                    onClick={async () => {
                      try {
                        await api.enableAgent(selected.id);
                        showToast(`已重新启用 Agent「${selected.name}」`);
                        await load();
                      } catch (e) {
                        showToast(e instanceof ApiError ? e.message : '启用失败');
                      }
                    }}
                  >
                    重新启用
                  </Button>
                )}
              </div>
            ) : (
              <div className="text-[12px]" style={{ color: 'var(--oa-text-3)' }}>
                系统管理员无权撤销或停用老板名下 / 总大脑 Agent 令牌。
              </div>
            )}

            <div className="space-y-2 pt-2" style={{ borderTop: '1px solid var(--oa-hairline)' }}>
              <div className="text-[12px] font-semibold" style={{ color: 'var(--oa-text-3)' }}>
                已签发令牌 ({selected.tokens.length})
              </div>
              {selected.tokens.map((t) => (
                <div key={t.id} className="oa-list-row flex items-center justify-between gap-2 !py-2">
                  <div className="min-w-0">
                    <div className="text-[12.5px] font-semibold truncate">{t.label}</div>
                    <div className="oa-mono text-[11px]" style={{ color: 'var(--oa-text-3)' }}>
                      {t.name}
                    </div>
                  </div>
                  {t.revokedAt ? (
                    <Chip tone="neutral">已撤销</Chip>
                  ) : canManageAgent(selected) ? (
                    <Button
                      variant="danger-glass"
                      size="sm"
                      onClick={async () => {
                        await api.revokeToken(t.id);
                        showToast('令牌已撤销');
                        await load();
                      }}
                    >
                      撤销
                    </Button>
                  ) : null}
                </div>
              ))}
            </div>
          </div>
        ) : null}
      </Drawer>

      <ConfirmModal
        open={!!switchTarget}
        onClose={() => setSwitchTarget(null)}
        title={`将「${switchTarget?.name ?? ''}」切换为公司总大脑`}
        impact="切换后原总大脑的全部接入令牌将立刻永久撤销，原总大脑尚未审批的变更单将自动作废。"
        confirmLabel="确认切换总大脑"
        onConfirm={async () => {
          if (!switchTarget) return;
          await api.switchBrain(switchTarget.id);
          setSwitchTarget(null);
          showToast(`已将「${switchTarget.name}」设为公司总大脑`);
          await load();
        }}
      />
    </div>
  );
}
