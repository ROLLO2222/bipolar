/**
 * P03 工作台（F-Pattern + List-Detail）：
 * 顶部紧凑可点击分段筛选条 + 首屏真实待处理事项队列（待确认变更单 / Guard 暂停待介入话题 / 活跃协作空间）+ 右侧即时速览。
 */
import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  BadgeCheck,
  Cpu,
  Layers,
  MessageSquareText,
  Radio,
  UserCheck,
  Workflow,
} from 'lucide-react';
import type { ChangeSetDto, OverviewDto, ProjectDto, StatsDto } from '../../../src/shared/api.js';
import { api } from '../api.js';
import { formatTime, projectTypeLabel } from '../util.js';
import { Button, Chip, EmptyState, SegmentedControl, type NavRoute } from '../components/ui/index.js';

type FilterTab = 'all' | 'confirm' | 'paused' | 'projects';

interface QueueItem {
  id: string;
  kind: 'confirm' | 'paused' | 'project';
  code: string;
  title: string;
  summary: string;
  metaLeft: string;
  metaRight: string;
  tone: 'warn' | 'danger' | 'brand' | 'neutral';
  statusLabel: string;
  changeSet?: ChangeSetDto;
  project?: ProjectDto;
  roomId?: number;
}

export function WorkbenchPage({
  overview,
  refreshTick,
  onNavigate,
  onOpenProjectRoom,
  onOpenFlow,
  onOpenChangeSet,
}: {
  overview: OverviewDto | null;
  refreshTick: number;
  onNavigate: (r: NavRoute) => void;
  onOpenProjectRoom: (projectId: number, roomId: number) => void;
  onOpenFlow: (projectId: number) => void;
  onOpenChangeSet: (id: number) => void;
}) {
  const [filter, setFilter] = useState<FilterTab>('all');
  const [changeSets, setChangeSets] = useState<ChangeSetDto[]>([]);
  const [stats, setStats] = useState<StatsDto | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  useEffect(() => {
    void Promise.all([api.listChangeSets('pending'), api.stats()])
      .then(([cs, st]) => {
        setChangeSets(cs.changeSets);
        setStats(st);
      })
      .catch(() => {});
  }, [refreshTick]);

  const queue = useMemo<QueueItem[]>(() => {
    const out: QueueItem[] = [];
    for (const cs of changeSets) {
      out.push({
        id: `cs-${cs.id}`,
        kind: 'confirm',
        code: cs.code,
        title: cs.title,
        summary: cs.items.map((i) => i.serverSummary).join('；'),
        metaLeft: `${cs.proposerAgentName}${cs.proposerIsBrain && !cs.proposerAgentName.includes('总大脑') ? ' · 总大脑' : ''} · ${cs.items.length} 项操作`,
        metaRight: formatTime(cs.createdAt),
        tone: cs.hasHighRisk ? 'danger' : 'warn',
        statusLabel: cs.hasHighRisk ? '高风险 · 待确认' : '待确认',
        changeSet: cs,
      });
    }
    for (const p of overview?.projects ?? []) {
      for (const r of p.rooms) {
        if (r.needsHuman > 0 || r.paused) {
          out.push({
            id: `rm-${r.id}`,
            kind: 'paused',
            code: p.slug,
            title: `${p.name} / ${r.name}`,
            summary: r.paused
              ? `聊天室已暂停（${r.pauseReason ?? '人工暂停'}），恢复后 Agent 才可继续协作`
              : `有 ${r.needsHuman} 个话题触发连续 AI 上限或需人工定夺`,
            metaLeft: `${projectTypeLabel(p.projectType)} · 成员 ${r.memberCount}`,
            metaRight: `待介入 ${r.needsHuman}`,
            tone: 'danger',
            statusLabel: '需人工介入',
            project: p,
            roomId: r.id,
          });
        }
      }
      out.push({
        id: `pj-${p.id}`,
        kind: 'project',
        code: p.slug,
        title: p.name,
        summary: `${p.rooms.length} 个聊天室 · ${p.rooms.reduce((s, r) => s + r.openThreads, 0)} 个进行中话题 · ${p.rooms.reduce((s, r) => s + r.memberCount, 0)} 位接入成员`,
        metaLeft: `${p.isSensitive ? '敏感项目' : projectTypeLabel(p.projectType)}${p.departmentName ? ` · ${p.departmentName}` : ''}`,
        metaRight: formatTime(p.createdAt),
        tone: p.isSensitive ? 'danger' : 'neutral',
        statusLabel: p.isSensitive ? '敏感空间' : '协作中',
        project: p,
        roomId: p.rooms[0]?.id,
      });
    }
    return out;
  }, [changeSets, overview]);

  const filtered = useMemo(() => {
    if (filter === 'all') return queue;
    if (filter === 'confirm') return queue.filter((q) => q.kind === 'confirm');
    if (filter === 'paused') return queue.filter((q) => q.kind === 'paused');
    return queue.filter((q) => q.kind === 'project');
  }, [queue, filter]);

  const selected = useMemo(
    () => filtered.find((q) => q.id === selectedId) ?? filtered[0] ?? null,
    [filtered, selectedId],
  );

  const confirmCount = queue.filter((q) => q.kind === 'confirm').length;
  const pausedCount = queue.filter((q) => q.kind === 'paused').length;
  const projectCount = queue.filter((q) => q.kind === 'project').length;

  return (
    <div className="h-full flex flex-col gap-3.5 min-h-0">
      {/* 紧凑可点击筛选指标条（无假 KPI 卡片墙） */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <SegmentedControl<FilterTab>
          value={filter}
          onChange={setFilter}
          options={[
            { value: 'all', label: '全部事项', count: queue.length },
            { value: 'confirm', label: '待确认', count: confirmCount },
            { value: 'paused', label: '需介入', count: pausedCount },
            { value: 'projects', label: '协作空间', count: projectCount },
          ]}
        />
        {stats ? (
          <div className="flex flex-wrap items-center gap-2 tabular-nums">
            <span className="oa-metric-pill">
              <Cpu size={13} strokeWidth={1.8} style={{ color: 'var(--oa-agent)' }} />
              <span>今日 AI 发言</span>
              <strong style={{ color: 'var(--oa-text)' }}>{stats.aiMessagesToday}</strong>
            </span>
            <span className="oa-metric-pill">
              <UserCheck size={13} strokeWidth={1.8} style={{ color: 'var(--oa-brand)' }} />
              <span>实名发言</span>
              <strong style={{ color: 'var(--oa-text)' }}>{stats.userMessagesToday}</strong>
            </span>
            <span className="oa-metric-pill">
              <Radio size={13} strokeWidth={1.9} style={{ color: stats.listening > 0 ? 'var(--oa-ok)' : 'var(--oa-text-3)' }} />
              <span>在线监听</span>
              <strong style={{ color: 'var(--oa-text)' }}>{stats.listening}</strong>
            </span>
          </div>
        ) : null}
      </div>

      {/* F-Pattern + List-Detail 双栏 */}
      <div className="flex-1 min-h-0 grid grid-cols-1 xl:grid-cols-12 gap-4">
        <div className="xl:col-span-7 overflow-y-auto space-y-2 pr-0.5">
          {filtered.length === 0 ? (
            <EmptyState
              title="当前没有待处理事项"
              description="所有变更单与协作空间均运行平稳，可前往「协作聊天室」或「实时流转看板」查看动态。"
              action={
                <Button variant="primary" onClick={() => onNavigate('rooms')}>
                  进入协作聊天室
                </Button>
              }
            />
          ) : (
            filtered.map((item) => {
              const IconComp = item.kind === 'confirm' ? BadgeCheck : item.kind === 'paused' ? AlertTriangle : Layers;
              const iconBg =
                item.kind === 'confirm'
                  ? item.tone === 'danger'
                    ? 'var(--oa-danger-soft)'
                    : 'var(--oa-warn-soft)'
                  : item.kind === 'paused'
                    ? 'var(--oa-danger-soft)'
                    : 'var(--oa-brand-soft)';
              const iconColor =
                item.kind === 'confirm'
                  ? item.tone === 'danger'
                    ? 'var(--oa-danger)'
                    : 'var(--oa-warn)'
                  : item.kind === 'paused'
                    ? 'var(--oa-danger)'
                    : 'var(--oa-brand)';
              return (
                <div
                  key={item.id}
                  className={`oa-list-row clickable ${selected?.id === item.id ? 'selected' : ''}`}
                  onClick={() => setSelectedId(item.id)}
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-start gap-3 min-w-0">
                      <span
                        className="w-8 h-8 rounded-[10px] shrink-0 grid place-items-center mt-0.5"
                        style={{ background: iconBg, color: iconColor }}
                        aria-hidden="true"
                      >
                        <IconComp size={15} strokeWidth={1.9} />
                      </span>
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="oa-mono text-[11px] px-1.5 py-0.5 rounded-[6px]" style={{ background: 'var(--oa-surface-soft)', color: 'var(--oa-text-3)' }}>
                            {item.code}
                          </span>
                          <span className="font-semibold text-[14px]">{item.title}</span>
                        </div>
                        <p
                          className="m-0 mt-1 text-[12.5px] line-clamp-2 leading-relaxed"
                          style={{ color: 'var(--oa-text-2)' }}
                        >
                          {item.summary}
                        </p>
                      </div>
                    </div>
                    <Chip tone={item.tone}>{item.statusLabel}</Chip>
                  </div>
                  <div
                    className="flex items-center justify-between gap-2 mt-2.5 pl-11 text-[11.5px] tabular-nums"
                    style={{ color: 'var(--oa-text-3)' }}
                  >
                    <span>{item.metaLeft}</span>
                    <span>{item.metaRight}</span>
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* 右侧内嵌玻璃即时速览 */}
        <aside className="xl:col-span-5 oa-sub-panel p-4 flex flex-col justify-between gap-4 min-h-[260px]">
          {selected ? (
            <>
              <div className="space-y-3 overflow-y-auto">
                <div className="flex items-center justify-between gap-2 pb-2" style={{ borderBottom: '1px solid var(--oa-hairline)' }}>
                  <span className="text-[12px] font-semibold" style={{ color: 'var(--oa-text-3)' }}>
                    事项速览
                  </span>
                  <span className="oa-mono text-[12px]" style={{ color: 'var(--oa-text-3)' }}>
                    {selected.code}
                  </span>
                </div>
                <Chip tone={selected.tone}>{selected.statusLabel}</Chip>
                <h3 className="m-0 text-[16px] font-bold leading-snug">{selected.title}</h3>
                <p className="m-0 text-[13px] leading-relaxed" style={{ color: 'var(--oa-text-2)' }}>
                  {selected.summary}
                </p>

                {selected.changeSet ? (
                  <div className="space-y-1.5 pt-2" style={{ borderTop: '1px solid var(--oa-hairline)' }}>
                    <div className="text-[12px] font-semibold" style={{ color: 'var(--oa-text-3)' }}>
                      服务端独立校验明细（共 {selected.changeSet.items.length} 项）
                    </div>
                    {selected.changeSet.items.map((it) => (
                      <div
                        key={it.itemId}
                        className="rounded-[10px] px-3 py-2 text-[12.5px]"
                        style={{ background: 'var(--oa-surface-soft)' }}
                      >
                        <span className="oa-mono font-semibold mr-1.5">[{it.itemId}]</span>
                        {it.highRisk ? <Chip tone="danger" className="mr-1.5">高风险</Chip> : null}
                        <span>{it.serverSummary}</span>
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>

              <div className="flex flex-wrap items-center justify-end gap-2 pt-3" style={{ borderTop: '1px solid var(--oa-hairline)' }}>
                {selected.changeSet ? (
                  <Button variant="primary" pill onClick={() => onOpenChangeSet(selected.changeSet!.id)}>
                    <span>去确认页审批</span>
                    <ArrowUpRight size={14} strokeWidth={2} />
                  </Button>
                ) : selected.project ? (
                  <>
                    <Button variant="glass" pill onClick={() => onOpenFlow(selected.project!.id)}>
                      <Workflow size={13.5} strokeWidth={1.9} />
                      <span>打开实时流转看板</span>
                    </Button>
                    {selected.roomId ? (
                      <Button variant="primary" pill onClick={() => onOpenProjectRoom(selected.project!.id, selected.roomId!)}>
                        <MessageSquareText size={13.5} strokeWidth={1.9} />
                        <span>进入聊天室插话</span>
                      </Button>
                    ) : null}
                  </>
                ) : null}
              </div>
            </>
          ) : (
            <EmptyState title="点击左侧事项即时预览" description="选择任意变更单、需介入会话或跨部门项目快速处理。" />
          )}
        </aside>
      </div>
    </div>
  );
}
