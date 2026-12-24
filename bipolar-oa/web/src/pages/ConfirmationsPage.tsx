/**
 * P24 确认中心 & P25 确认页（M06 AI 代办安全阀）。
 * - List-Detail 双栏审批 + 服务端独立中文明细 + 高风险红标提醒 + 吸底审批栏；
 * - 支持通过确认链接 #/confirm/:token 定位（GET 无副作用，仍须合法审批人登录并手动点击批准）；
 * - 批准含建账号项的变更单后，弹出一次性 SecretCard 展示初始密码（绝不返回给 AI）。
 */
import React, { useEffect, useMemo, useState } from 'react';
import { CheckCircle2, ShieldAlert, XCircle } from 'lucide-react';
import type { ChangeSetDto, CreatedUserSecretDto, UserDto } from '../../../src/shared/api.js';
import { api, ApiError } from '../api.js';
import { formatTime } from '../util.js';
import {
  Button,
  Chip,
  EmptyState,
  ErrorBanner,
  Field,
  Modal,
  SecretCard,
  SegmentedControl,
  useToast,
} from '../components/ui/index.js';

function statusMeta(status: ChangeSetDto['status']) {
  switch (status) {
    case 'pending':
      return { label: '待确认', tone: 'warn' as const };
    case 'approved':
    case 'executed':
      return { label: status === 'approved' ? '已批准执行' : '已直执', tone: 'ok' as const };
    case 'rejected':
      return { label: '已拒绝', tone: 'danger' as const };
    case 'expired':
      return { label: '已过期', tone: 'neutral' as const };
    default:
      return { label: status, tone: 'neutral' as const };
  }
}

export function ConfirmationsPage({
  user,
  initialChangeSetId,
  confirmLinkToken,
  refreshTick,
  onClearConfirmToken,
  onRefreshOverview,
}: {
  user: UserDto;
  initialChangeSetId?: number | null;
  confirmLinkToken?: string | null;
  refreshTick: number;
  onClearConfirmToken: () => void;
  onRefreshOverview: () => Promise<void>;
}) {
  const { showToast } = useToast();
  const [tab, setTab] = useState<'pending' | 'submitted' | 'history'>('pending');
  const [list, setList] = useState<ChangeSetDto[]>([]);
  const [selectedId, setSelectedId] = useState<number | null>(initialChangeSetId ?? null);
  const [tokenFocused, setTokenFocused] = useState<ChangeSetDto | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  // Codex Blocking #2 & #12：打开弹窗时锁定目标 ID/单号/标题，绝不随 SSE 列表变动漂移到另一张单
  const [rejectTarget, setRejectTarget] = useState<{ id: number; code: string; title: string } | null>(null);
  const [approveTarget, setApproveTarget] = useState<ChangeSetDto | null>(null);
  const [rejectReason, setRejectReason] = useState('');
  const [createdSecrets, setCreatedSecrets] = useState<CreatedUserSecretDto[]>([]);

  const loadList = async () => {
    setError('');
    try {
      const res = await api.listChangeSets(tab);
      setList(res.changeSets);
      if (!confirmLinkToken) {
        setSelectedId((prev) =>
          prev && res.changeSets.some((x) => x.id === prev) ? prev : res.changeSets[0]?.id ?? null,
        );
      }
      // Codex Blocking #2：若当前打开的弹窗目标变更单在刷新后已不再处于 pending，立即关闭并提醒
      if (rejectTarget) {
        const stillPending = res.changeSets.find((x) => x.id === rejectTarget.id && x.status === 'pending');
        if (!stillPending && tab === 'pending') {
          showToast(`变更单 ${rejectTarget.code} 状态已变化，已关闭拒绝确认框`);
          setRejectTarget(null);
          setRejectReason('');
        }
      }
      if (approveTarget) {
        const stillPending = res.changeSets.find((x) => x.id === approveTarget.id && x.status === 'pending');
        if (!stillPending && tab === 'pending') {
          showToast(`变更单 ${approveTarget.code} 状态已变化，已关闭批准确认框`);
          setApproveTarget(null);
        }
      }
    } catch (e) {
      setError(e instanceof ApiError ? e.message : '加载变更单列表失败。');
    }
  };

  useEffect(() => {
    void loadList();
  }, [tab, refreshTick]);

  useEffect(() => {
    if (initialChangeSetId) setSelectedId(initialChangeSetId);
  }, [initialChangeSetId]);

  useEffect(() => {
    if (!confirmLinkToken) {
      setTokenFocused(null);
      return;
    }
    void api
      .changeSetByToken(confirmLinkToken)
      .then((res) => {
        setTokenFocused(res.changeSet);
        setSelectedId(res.changeSet.id);
      })
      .catch((e) => setError(e instanceof ApiError ? e.message : '确认链接无效或无权访问。'));
  }, [confirmLinkToken]);

  const active = useMemo(() => {
    if (tokenFocused && tokenFocused.id === selectedId) return tokenFocused;
    return list.find((c) => c.id === selectedId) ?? list[0] ?? null;
  }, [list, selectedId, tokenFocused]);

  const canApprove =
    !!active &&
    active.status === 'pending' &&
    (active.approverRole === 'boss' ? user.role === 'boss' : active.approverUserId === user.id);

  const executeApprove = async (target: ChangeSetDto) => {
    setBusy(true);
    setError('');
    try {
      const res = await api.approveChangeSet(target.id, confirmLinkToken ? 'confirm_link' : 'web_direct');
      if (res.createdUserSecrets.length > 0) {
        setCreatedSecrets(res.createdUserSecrets);
      }
      setApproveTarget(null);
      showToast(`变更单 ${res.changeSet.code} 已原子执行`);
      if (confirmLinkToken) onClearConfirmToken();
      await loadList();
      await onRefreshOverview();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : '批准执行失败。');
    } finally {
      setBusy(false);
    }
  };

  const handleApproveClick = () => {
    if (!active) return;
    if (active.hasHighRisk) {
      setApproveTarget(active);
      return;
    }
    void executeApprove(active);
  };

  const handleReject = async () => {
    if (!rejectTarget) return;
    const locked = rejectTarget;
    setBusy(true);
    setError('');
    try {
      await api.rejectChangeSet(locked.id, rejectReason.trim() || '审批人拒绝执行');
      setRejectTarget(null);
      setRejectReason('');
      showToast(`已拒绝变更单 ${locked.code}`);
      if (confirmLinkToken) onClearConfirmToken();
      await loadList();
      await onRefreshOverview();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : '拒绝失败。');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="h-full flex flex-col gap-3 min-h-0">
      <div className="flex flex-wrap items-center justify-between gap-2 shrink-0">
        <SegmentedControl<'pending' | 'submitted' | 'history'>
          value={tab}
          onChange={(v) => {
            setTab(v);
            onClearConfirmToken();
          }}
          options={[
            { value: 'pending', label: '待我确认' },
            { value: 'submitted', label: '我发起待他人批' },
            { value: 'history', label: '已处理历史' },
          ]}
        />
        {confirmLinkToken ? (
          <Chip tone="brand">已通过确认链接定位 · 请核对服务端真实变更明细后拍板</Chip>
        ) : null}
      </div>

      {error ? <ErrorBanner message={error} onRetry={loadList} /> : null}

      {createdSecrets.length > 0 ? (
        <SecretCard
          title="新创建员工的一次性初始密码（仅展示一次）"
          items={createdSecrets.map((s) => ({
            label: `${s.displayName}（${s.username}）`,
            secret: s.initialPassword,
            meta: '首次登录强制改密',
          }))}
          onClose={() => setCreatedSecrets([])}
        />
      ) : null}

      <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* 左侧变更单列表 */}
        <div className="lg:col-span-5 overflow-y-auto space-y-2 pr-0.5">
          {list.length === 0 ? (
            <EmptyState
              title={tab === 'pending' ? '当前没有待确认变更单' : '暂无历史处理记录'}
              description="当总大脑或员工开启代办的 Agent 提交管理变更时，会集中出现在这里等待人工拍板。"
            />
          ) : (
            list.map((cs) => {
              const sm = statusMeta(cs.status);
              return (
                <div
                  key={cs.id}
                  className={`oa-list-row clickable ${active?.id === cs.id ? 'selected' : ''}`}
                  onClick={() => {
                    onClearConfirmToken();
                    setSelectedId(cs.id);
                  }}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="oa-mono text-[11.5px]" style={{ color: 'var(--oa-text-3)' }}>
                          {cs.code}
                        </span>
                        {cs.hasHighRisk ? <Chip tone="danger">高风险</Chip> : null}
                      </div>
                      <div className="font-semibold text-[13.5px] mt-1">{cs.title}</div>
                    </div>
                    <Chip tone={sm.tone}>{sm.label}</Chip>
                  </div>
                  <div
                    className="flex items-center justify-between text-[11.5px] mt-2 tabular-nums"
                    style={{ color: 'var(--oa-text-3)' }}
                  >
                    <span>
                      {cs.proposerAgentName} · {cs.items.length} 项
                    </span>
                    <span>{formatTime(cs.createdAt)}</span>
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* 右侧 P25 决策详情 + 吸底审批栏 */}
        <div className="lg:col-span-7 oa-sub-panel flex flex-col min-h-0 overflow-hidden">
          {active ? (
            <>
              <div className="p-4 overflow-y-auto flex-1 space-y-4">
                <div className="flex flex-wrap items-start justify-between gap-2 pb-3" style={{ borderBottom: '1px solid var(--oa-hairline)' }}>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="oa-mono text-[12px]" style={{ color: 'var(--oa-text-3)' }}>
                        {active.code}
                      </span>
                      <Chip tone={statusMeta(active.status).tone}>{statusMeta(active.status).label}</Chip>
                      {active.proposerIsBrain ? <Chip tone="brain">总大脑提交</Chip> : <Chip tone="agent">岗位 Agent 提交</Chip>}
                      {active.hasHighRisk ? <Chip tone="danger">含高风险权限/安全变更</Chip> : null}
                    </div>
                    <h2 className="m-0 mt-1.5 text-[16px] font-bold">{active.title}</h2>
                    <div className="text-[12px] mt-1 tabular-nums" style={{ color: 'var(--oa-text-3)' }}>
                      发起主体：{active.proposerAgentName}（所属：{active.ownerDisplayName}） · 需审批：
                      {active.approverRole === 'boss' ? '老板' : active.ownerDisplayName} · 有效至 {formatTime(active.expiresAt)}
                    </div>
                  </div>
                </div>

                {active.hasHighRisk ? (
                  <div
                    className="rounded-[13px] px-3.5 py-2.5 text-[12.5px] flex items-start gap-2"
                    style={{ background: 'var(--oa-danger-soft)', color: 'var(--oa-danger)' }}
                  >
                    <ShieldAlert size={15} strokeWidth={2} className="shrink-0 mt-0.5" />
                    <span>
                      高风险提醒：本变更单包含敏感项目、放宽安全限制、角色变更或恢复操作，请逐项核对以下服务端独立生成的真实影响摘要。
                    </span>
                  </div>
                ) : null}

                <div className="space-y-2.5">
                  <div className="text-[12px] font-semibold" style={{ color: 'var(--oa-text-3)' }}>
                    服务端独立校验变更明细（共 {active.items.length} 项）
                  </div>
                  {active.items.map((it) => (
                    <details
                      key={it.itemId}
                      className="rounded-[14px] p-3.5"
                      style={{ background: 'var(--oa-glass-card)', border: '1px solid var(--oa-hairline)' }}
                    >
                      <summary className="cursor-pointer list-none flex items-start justify-between gap-2">
                        <div className="text-[13.5px] font-semibold leading-snug">
                          <span className="oa-pill-eyebrow mr-2 oa-mono">{it.itemId}</span>
                          {it.highRisk ? <Chip tone="danger" className="mr-1.5">高风险</Chip> : null}
                          {it.serverSummary}
                        </div>
                        <Chip tone={it.status === 'executed' ? 'ok' : it.status === 'rejected' ? 'danger' : 'neutral'}>
                          {it.status === 'executed' ? '已执行' : it.status === 'rejected' ? '已拒绝' : '待执行'}
                        </Chip>
                      </summary>
                      <pre className="oa-terminal mt-3 mb-0 !py-2.5 !px-3 !text-[11.5px]">
                        {JSON.stringify({ op: it.op, params: it.paramsPreview, outputIds: it.outputIds }, null, 2)}
                      </pre>
                    </details>
                  ))}
                </div>

                {active.confirmedByDisplayName ? (
                  <div className="text-[12.5px] pt-2" style={{ color: 'var(--oa-text-2)' }}>
                    审批记录：由 <strong>{active.confirmedByDisplayName}</strong> 于 {formatTime(active.confirmedAt)} 处理
                    {active.rejectReason ? `（拒绝理由：${active.rejectReason}）` : ''}
                  </div>
                ) : null}
              </div>

              {/* 吸底审批栏 */}
              {canApprove ? (
                <div
                  className="px-4 py-3 flex flex-wrap items-center justify-between gap-2 shrink-0"
                  style={{ borderTop: '1px solid var(--oa-hairline)', background: 'var(--oa-glass-panel)' }}
                >
                  <span className="text-[12px]" style={{ color: 'var(--oa-text-3)' }}>
                    批准后将在单事务内原子执行并写入只追加审计
                  </span>
                  <div className="flex items-center gap-2">
                    <Button
                      variant="danger-glass"
                      pill
                      onClick={() => setRejectTarget({ id: active.id, code: active.code, title: active.title })}
                      disabled={busy}
                    >
                      <XCircle size={14} strokeWidth={1.9} />
                      <span>拒绝变更单</span>
                    </Button>
                    <Button
                      variant={active.hasHighRisk ? 'danger-fill' : 'primary'}
                      pill
                      onClick={handleApproveClick}
                      disabled={busy}
                    >
                      <CheckCircle2 size={14} strokeWidth={2} />
                      <span>{busy ? '正在原子执行…' : `批准执行 (${active.items.length} 项)`}</span>
                    </Button>
                  </div>
                </div>
              ) : null}
            </>
          ) : (
            <EmptyState title="选择左侧变更单核对详情" description="所有变更说明均由服务端独立生成，防止 AI 标题诱导。" />
          )}
        </div>
      </div>

      {/* 高风险变更单具名二次确认弹框（Codex #12） */}
      <Modal
        open={!!approveTarget}
        onClose={() => setApproveTarget(null)}
        title={`高风险批准确认 · ${approveTarget?.code ?? ''}`}
        subtitle={approveTarget?.title}
        danger
        wide
      >
        {approveTarget ? (
          <div className="space-y-3.5">
            <div className="text-[13px]" style={{ color: 'var(--oa-text-2)' }}>
              以下待执行操作包含高风险权限或安全配置变更，请最终核对无误后点击具名按钮原子执行：
            </div>
            <div className="space-y-1.5 max-h-[240px] overflow-y-auto">
              {approveTarget.items.map((it) => (
                <div
                  key={it.itemId}
                  className="rounded-[10px] px-3 py-2 text-[12.5px]"
                  style={{ background: 'var(--oa-surface-soft)' }}
                >
                  <span className="oa-mono font-semibold mr-1.5">[{it.itemId}]</span>
                  {it.highRisk ? <Chip tone="danger" className="mr-1.5">高风险</Chip> : null}
                  {it.serverSummary}
                </div>
              ))}
            </div>
            <div className="flex justify-end gap-2 pt-1">
              <Button variant="glass" onClick={() => setApproveTarget(null)} disabled={busy}>
                取消
              </Button>
              <Button variant="danger-fill" onClick={() => executeApprove(approveTarget)} disabled={busy}>
                {busy ? '执行中…' : `确认批准 ${approveTarget.code}`}
              </Button>
            </div>
          </div>
        ) : null}
      </Modal>

      {/* 拒绝理由弹框（固定锁定 rejectTarget.id / code / title，杜绝 SSE 漂移误拒其他单） */}
      <Modal
        open={!!rejectTarget}
        onClose={() => setRejectTarget(null)}
        title={`拒绝变更单 · ${rejectTarget?.code ?? ''}`}
        subtitle={rejectTarget?.title}
        danger
      >
        <div className="space-y-3.5">
          <Field label="拒绝理由（将记入只追加审计并反馈给发起 Agent）">
            <textarea
              rows={3}
              className="oa-textarea"
              placeholder="例如：本次协作不需要财务部参与，请调整授权名单后重提。"
              value={rejectReason}
              onChange={(e) => setRejectReason(e.target.value)}
            />
          </Field>
          <div className="flex justify-end gap-2">
            <Button variant="glass" onClick={() => setRejectTarget(null)}>
              取消
            </Button>
            <Button variant="danger-fill" onClick={handleReject} disabled={busy}>
              确认拒绝 {rejectTarget?.code ?? ''}
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
