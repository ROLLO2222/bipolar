/**
 * P36 操作记录（M14 不可篡改只追加审计黑匣子）：
 * - 全员按角色权限范围行级过滤查询（老板全量、管理员配置类+授权项目、负责人本部门有权项目、员工本人）；
 * - 点击任意行右侧滑出抽屉对比 before_json / after_json，绝不包含密码或令牌明文。
 */
import React, { useEffect, useState } from 'react';
import type { AuditLogDto } from '../../../src/shared/api.js';
import { api, ApiError } from '../api.js';
import { formatTime } from '../util.js';
import { Button, Chip, Drawer, EmptyState, ErrorBanner, SegmentedControl } from '../components/ui/index.js';

export function AuditPage({ refreshTick }: { refreshTick: number }) {
  const PAGE_SIZE = 50;
  const [items, setItems] = useState<AuditLogDto[]>([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [search, setSearch] = useState('');
  const [actionFilter, setActionFilter] = useState('');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [scope, setScope] = useState<'all' | 'agent'>('all');
  const [selected, setSelected] = useState<AuditLogDto | null>(null);
  const [error, setError] = useState('');

  const load = async (targetOffset = offset) => {
    setError('');
    try {
      const fromTs = fromDate ? new Date(`${fromDate}T00:00:00`).getTime() : undefined;
      const toTs = toDate ? new Date(`${toDate}T23:59:59.999`).getTime() : undefined;
      const res = await api.audit({
        action: actionFilter || undefined,
        search: search.trim() || undefined,
        onlyAgent: scope === 'agent',
        fromTs: Number.isFinite(fromTs) ? fromTs : undefined,
        toTs: Number.isFinite(toTs) ? toTs : undefined,
        limit: PAGE_SIZE,
        offset: targetOffset,
      });
      setItems(res.items);
      setTotal(res.total);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : '加载审计记录失败。');
    }
  };

  useEffect(() => {
    void load(offset);
  }, [scope, actionFilter, fromDate, toDate, offset, refreshTick]);

  const applyFilterReset = () => {
    setOffset(0);
    void load(0);
  };

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const currentPage = Math.floor(offset / PAGE_SIZE) + 1;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <SegmentedControl<'all' | 'agent'>
            value={scope}
            onChange={(v) => {
              setScope(v);
              setOffset(0);
            }}
            options={[
              { value: 'all', label: '全部记录', count: total },
              { value: 'agent', label: '仅 Agent 代办' },
            ]}
          />
          <select
            className="oa-select !w-auto !h-[34px] !py-0 !text-[12.5px]"
            aria-label="按动作类别筛选"
            value={actionFilter}
            onChange={(e) => {
              setActionFilter(e.target.value);
              setOffset(0);
            }}
          >
            <option value="">全部动作</option>
            <option value="changeset.">AI 代办与审批</option>
            <option value="dept.">部门与分支</option>
            <option value="user.">员工账号</option>
            <option value="membership.">岗位任职</option>
            <option value="project.">协作项目</option>
            <option value="grant.">项目授权</option>
            <option value="deny.">拒绝与重新准入</option>
            <option value="agent.">Agent 身份</option>
            <option value="token.">接入令牌</option>
            <option value="guard.">安全限制</option>
            <option value="auth.">登录与改密</option>
            <option value="system.">系统与备份</option>
          </select>
          <input
            type="date"
            aria-label="开始日期"
            className="oa-input !w-auto !h-[34px] !text-[12px]"
            value={fromDate}
            onChange={(e) => {
              setFromDate(e.target.value);
              setOffset(0);
            }}
          />
          <input
            type="date"
            aria-label="结束日期"
            className="oa-input !w-auto !h-[34px] !text-[12px]"
            value={toDate}
            onChange={(e) => {
              setToDate(e.target.value);
              setOffset(0);
            }}
          />
          <input
            className="oa-input !w-[200px] !h-[34px]"
            placeholder="搜索操作内容或目标…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') applyFilterReset();
            }}
          />
          <Button variant="glass" size="sm" onClick={applyFilterReset}>
            查询
          </Button>
        </div>
        <Chip tone="neutral">数据库层只追加保护（禁修改/删除）</Chip>
      </div>

      {error ? <ErrorBanner message={error} onRetry={() => load(offset)} /> : null}

      {items.length === 0 ? (
        <EmptyState title="暂无符合条件的操作记录" />
      ) : (
        <>
          <div className="oa-table-wrap">
            <table className="oa-table">
              <thead>
                <tr>
                  <th>时间</th>
                  <th>操作主体</th>
                  <th>动作</th>
                  <th>说明摘要</th>
                  <th>确认人 / 方式</th>
                </tr>
              </thead>
              <tbody>
                {items.map((a) => (
                  <tr key={a.id} onClick={() => setSelected(a)}>
                    <td className="tabular-nums text-[12px] whitespace-nowrap" style={{ color: 'var(--oa-text-3)' }}>
                      {formatTime(a.ts)}
                    </td>
                    <td className="whitespace-nowrap">
                      <div className="font-semibold text-[13px]">{a.actorUserDisplayName ?? a.actorType}</div>
                      {a.actorAgentName ? (
                        <Chip tone="agent" className="mt-0.5">
                          代办：{a.actorAgentName}
                        </Chip>
                      ) : null}
                    </td>
                    <td>
                      <span className="oa-mono text-[12px] font-semibold">{a.action}</span>
                    </td>
                    <td className="max-w-[360px]">
                      <div className="text-[12.5px] truncate">{a.detail}</div>
                    </td>
                    <td className="text-[12px] whitespace-nowrap" style={{ color: 'var(--oa-text-2)' }}>
                      {a.confirmedByDisplayName
                        ? `${a.confirmedByDisplayName} (${a.confirmMethod ?? 'web'})`
                        : a.confirmMethod === 'agent_direct'
                          ? '低风险直执'
                          : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {total > PAGE_SIZE ? (
            <div className="flex items-center justify-between gap-2 text-[12.5px] tabular-nums">
              <span style={{ color: 'var(--oa-text-3)' }}>
                第 {currentPage} / {totalPages} 页 · 共 {total} 条
              </span>
              <div className="flex items-center gap-2">
                <Button variant="glass" size="sm" disabled={offset === 0} onClick={() => setOffset((o) => Math.max(0, o - PAGE_SIZE))}>
                  上一页
                </Button>
                <Button
                  variant="glass"
                  size="sm"
                  disabled={offset + PAGE_SIZE >= total}
                  onClick={() => setOffset((o) => o + PAGE_SIZE)}
                >
                  下一页
                </Button>
              </div>
            </div>
          ) : null}
        </>
      )}

      <Drawer
        open={!!selected}
        onClose={() => setSelected(null)}
        title={selected ? `审计记录 #${selected.id}` : ''}
        subtitle={selected ? `${selected.action} · ${formatTime(selected.ts)}` : undefined}
      >
        {selected ? (
          <div className="space-y-4">
            <div className="text-[13.5px] font-semibold leading-relaxed">{selected.detail}</div>
            <div className="grid grid-cols-2 gap-2 text-[12px]">
              <div className="rounded-[10px] p-2.5" style={{ background: 'var(--oa-surface-soft)' }}>
                <div style={{ color: 'var(--oa-text-3)' }}>操作人</div>
                <div className="font-semibold mt-0.5">
                  {selected.actorUserDisplayName ?? selected.actorType}
                  {selected.actorAgentName ? ` / ${selected.actorAgentName}` : ''}
                </div>
              </div>
              <div className="rounded-[10px] p-2.5" style={{ background: 'var(--oa-surface-soft)' }}>
                <div style={{ color: 'var(--oa-text-3)' }}>目标对象</div>
                <div className="oa-mono font-semibold mt-0.5">
                  {selected.targetType} #{selected.targetId ?? '—'}
                </div>
              </div>
            </div>
            {selected.beforeJson ? (
              <div>
                <div className="text-[12px] font-semibold mb-1" style={{ color: 'var(--oa-text-3)' }}>
                  变更前快照（before）
                </div>
                <pre
                  className="oa-mono text-[11.5px] p-3 rounded-[11px] overflow-x-auto m-0"
                  style={{ background: 'var(--oa-surface-soft)' }}
                >
                  {JSON.stringify(JSON.parse(selected.beforeJson), null, 2)}
                </pre>
              </div>
            ) : null}
            {selected.afterJson ? (
              <div>
                <div className="text-[12px] font-semibold mb-1" style={{ color: 'var(--oa-text-3)' }}>
                  变更后快照（after）
                </div>
                <pre
                  className="oa-mono text-[11.5px] p-3 rounded-[11px] overflow-x-auto m-0"
                  style={{ background: 'var(--oa-surface-soft)' }}
                >
                  {JSON.stringify(JSON.parse(selected.afterJson), null, 2)}
                </pre>
              </div>
            ) : null}
          </div>
        ) : null}
      </Drawer>
    </div>
  );
}
