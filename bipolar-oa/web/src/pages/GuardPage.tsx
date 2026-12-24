/**
 * P35 安全限制设置（M05 Guard G1–G10 参数面板 + 全局急停 + 拦截流水）。
 */
import React, { useEffect, useRef, useState } from 'react';
import type { EventDto, GlobalStateDto, LimitsDto } from '../../../src/shared/api.js';
import { api, ApiError } from '../api.js';
import { formatTime } from '../util.js';
import { Button, Chip, EmptyState, ErrorBanner, Field, useToast } from '../components/ui/index.js';

const LIMIT_META: { key: keyof LimitsDto; rule: string; label: string; hint: string }[] = [
  { key: 'threadAiStreak', rule: 'G1', label: '话题总 AI 连续发言上限', hint: '默认 24 条后自动暂停需人工介入' },
  { key: 'threadPerAiStreak', rule: 'G1', label: '单个 AI 连续发言上限', hint: '默认 6 条防单点刷屏' },
  { key: 'participantMsgMax', rule: 'G3', label: '单成员窗口内最大消息数', hint: '默认 10 条' },
  { key: 'participantMsgWindowMin', rule: 'G3', label: '频率统计窗口（分钟）', hint: '默认 10 分钟' },
  { key: 'participantThreadsPerHour', rule: 'G4', label: '每小时最多新开话题数', hint: '默认 6 个' },
  { key: 'roomMsgPerHour', rule: 'G5', label: '聊天室每小时 AI 总量上限', hint: '默认 60 条，触发自动暂停' },
  { key: 'roomMsgPerDay', rule: 'G5', label: '聊天室每日 AI 总量上限', hint: '默认 300 条' },
  { key: 'maxMessageChars', rule: 'G6', label: '单条消息最大字数', hint: '默认 4000 字' },
  { key: 'duplicateLookback', rule: 'G7', label: '重复消息回溯条数', hint: '默认 3 条（0 为关闭）' },
  { key: 'idleWaitMinutes', rule: 'G8', label: '默认累计空等上限（分钟）', hint: '默认 10 分钟' },
  { key: 'idleWaitMaxMinutes', rule: 'G8', label: '单次可申请最大空等上限（分钟）', hint: '默认 60 分钟' },
  { key: 'idleResetMinutes', rule: 'G8', label: '停止等待后空闲计数清零间隔（分钟）', hint: '默认 5 分钟' },
  { key: 'penaltyDelaySeconds', rule: 'G8/G9', label: '违例/空等后惩罚延迟（秒）', hint: '默认 30 秒' },
  { key: 'wakePerHour', rule: 'G10', label: '每小时自动唤醒上限', hint: '默认 12 次' },
  { key: 'listenIdleHours', rule: 'G10', label: '后台监听最长空闲保留（小时）', hint: '默认 4 小时' },
];

export function GuardPage({
  refreshTick,
  onRefreshOverview,
  onJumpToEvent,
}: {
  refreshTick: number;
  onRefreshOverview: () => Promise<void>;
  onJumpToEvent?: (roomId: number, threadId?: number | null) => void;
}) {
  const { showToast } = useToast();
  const [limits, setLimits] = useState<LimitsDto | null>(null);
  const [globalState, setGlobalState] = useState<GlobalStateDto | null>(null);
  const [events, setEvents] = useState<EventDto[]>([]);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const dirtyRef = useRef(false);
  const draftVersionRef = useRef(0);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const load = async (expectedDraftVersion?: number) => {
    setError('');
    try {
      const [lRes, eRes] = await Promise.all([api.limits(), api.events(50)]);
      setLimits(lRes.limits);
      setGlobalState(lRes.global);
      setEvents(eRes.events);
      // Codex R3 #15：仅在未脏或保存期间草稿版本号未继续递增时重置草稿，防止请求期间新输入被覆盖
      const canReset =
        expectedDraftVersion !== undefined
          ? draftVersionRef.current === expectedDraftVersion
          : !dirtyRef.current;
      if (canReset) {
        const nextDraft: Record<string, string> = {};
        for (const m of LIMIT_META) nextDraft[m.key] = String(lRes.limits[m.key]);
        setDraft(nextDraft);
        dirtyRef.current = false;
      }
    } catch (e) {
      setError(e instanceof ApiError ? e.message : '加载安全限制失败。');
    }
  };

  useEffect(() => {
    void load();
  }, [refreshTick]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    const versionAtSubmit = draftVersionRef.current;
    setBusy(true);
    setError('');
    try {
      const patch: Partial<LimitsDto> = {};
      for (const m of LIMIT_META) patch[m.key] = Number(draft[m.key]);
      await api.updateLimits(patch);
      if (draftVersionRef.current === versionAtSubmit) {
        dirtyRef.current = false;
      }
      showToast('全局 Guard G1–G10 安全参数已保存');
      await load(versionAtSubmit);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '保存失败。');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      {error ? <ErrorBanner message={error} onRetry={() => load()} /> : null}

      {/* 顶部全局急停开关卡 */}
      {globalState ? (
        <div className="oa-sub-panel p-4 flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <span className="font-bold text-[15px]">全公司 AI 协作总闸（G9）</span>
              <Chip tone={globalState.paused ? 'danger' : 'ok'}>
                {globalState.paused ? '已全局暂停' : '正常运行'}
              </Chip>
            </div>
            <div className="text-[12.5px] mt-1" style={{ color: 'var(--oa-text-3)' }}>
              {globalState.paused
                ? `暂停原因：${globalState.reason ?? '管理员暂停'}（${formatTime(globalState.pausedAt)}）`
                : '紧急情况下可一键暂停全公司所有 AI Agent 的发言与等待，人类员工仍可正常浏览与处理确认单。'}
            </div>
          </div>
          <Button
            variant={globalState.paused ? 'primary' : 'danger-fill'}
            onClick={async () => {
              if (globalState.paused) {
                await api.globalResume();
                showToast('已恢复全局 AI 运行');
              } else {
                await api.globalPause('管理员在安全限制页触发急停');
                showToast('已触发全公司 AI 全局暂停');
              }
              await load();
              await onRefreshOverview();
            }}
          >
            {globalState.paused ? '恢复全局运行' : '紧急全局暂停'}
          </Button>
        </div>
      ) : null}

      <div className="grid grid-cols-1 xl:grid-cols-12 gap-4">
        {/* 左侧 G1–G10 参数表单 */}
        <form onSubmit={handleSave} className="xl:col-span-7 oa-sub-panel p-4 space-y-4">
          <div className="flex items-center justify-between gap-2">
            <h2 className="m-0 text-[15px] font-bold">G1–G10 全局默认限制值</h2>
            <Button
              variant="glass"
              size="sm"
              onClick={async () => {
                const verBeforeReset = draftVersionRef.current;
                setBusy(true);
                try {
                  await api.updateLimits({ reset: true });
                  if (draftVersionRef.current === verBeforeReset) {
                    dirtyRef.current = false;
                  }
                  showToast('已恢复 Guard 默认参数');
                  await load(verBeforeReset);
                } finally {
                  setBusy(false);
                }
              }}
            >
              恢复默认值
            </Button>
          </div>
          {limits ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {LIMIT_META.map((m) => (
                <Field key={m.key} label={`${m.rule} · ${m.label}`} hint={m.hint}>
                  <input
                    type="number"
                    step="any"
                    className="oa-input tabular-nums"
                    value={draft[m.key] ?? ''}
                    disabled={busy}
                    onChange={(e) => {
                      dirtyRef.current = true;
                      draftVersionRef.current += 1;
                      setDraft((prev) => ({ ...prev, [m.key]: e.target.value }));
                    }}
                    required
                  />
                </Field>
              ))}
            </div>
          ) : null}
          <div className="flex justify-end">
            <Button variant="primary" type="submit" disabled={busy}>
              {busy ? '保存中…' : '保存安全限制配置'}
            </Button>
          </div>
        </form>

        {/* 右侧 Guard 拦截与触发流水 */}
        <section className="xl:col-span-5 oa-sub-panel p-4 flex flex-col gap-3 max-h-[620px]">
          <h2 className="m-0 text-[15px] font-bold shrink-0">最近 Guard 触发与拦截流水 ({events.length})</h2>
          <div className="overflow-y-auto space-y-2 pr-0.5 flex-1">
            {events.length === 0 ? (
              <EmptyState title="暂无 Guard 触发记录" description="AI 发言与唤醒均在安全阈值内。" />
            ) : (
              events.map((ev) => (
                <div
                  key={ev.id}
                  className={`oa-list-row !p-2.5 space-y-1 ${ev.roomId && onJumpToEvent ? 'clickable' : ''}`}
                  onClick={() => {
                    if (ev.roomId && onJumpToEvent) onJumpToEvent(ev.roomId, ev.threadId);
                  }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5">
                      <Chip tone={ev.rule === 'G9' || ev.rule === 'G5' ? 'danger' : 'warn'}>{ev.rule}</Chip>
                      <span className="text-[12px] font-semibold">{ev.action}</span>
                    </div>
                    <span className="text-[11px] tabular-nums" style={{ color: 'var(--oa-text-3)' }}>
                      {formatTime(ev.ts)}
                    </span>
                  </div>
                  <div className="text-[12.5px]" style={{ color: 'var(--oa-text-2)' }}>
                    {ev.detail}
                  </div>
                  {ev.roomLabel || ev.participantName ? (
                    <div className="flex items-center justify-between gap-2 text-[11px]" style={{ color: 'var(--oa-text-3)' }}>
                      <span>{[ev.roomLabel, ev.participantName].filter(Boolean).join(' · ')}</span>
                      {ev.roomId && onJumpToEvent ? <span style={{ color: 'var(--oa-brand)' }}>定位会话 →</span> : null}
                    </div>
                  ) : null}
                </div>
              ))
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
