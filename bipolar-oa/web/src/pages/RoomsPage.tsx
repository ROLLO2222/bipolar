/**
 * P04 协作聊天室（含实时流转看板一键切换）、P05 话题详情与人类实名发言、P06 发起话题弹窗、P07 新建项目/聊天室弹窗。
 * 采用 Holy Grail 三栏布局（项目与聊天室树 / 正文限宽 740px 消息流 / 成员与 Guard 检查器），
 * 清晰区分总大脑（紫罗兰）、岗位 Agent（海蓝）、实名员工（带当时姓名+部门岗位快照）与系统消息。
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Lock } from 'lucide-react';
import type {
  DepartmentDto,
  OverviewDto,
  ProjectAccessMode,
  ProjectType,
  RoomDetailDto,
  ThreadDetailDto,
  ThreadSummaryDto,
  UserDto,
} from '../../../src/shared/api.js';
import { PRESENCE_LABEL } from '../../../src/shared/agent.js';
import { api, ApiError } from '../api.js';
import { formatTime, isDeptHead, projectTypeLabel } from '../util.js';
import {
  Button,
  Chip,
  ConfirmModal,
  Drawer,
  EmptyState,
  ErrorBanner,
  Field,
  MessageBody,
  Modal,
  SegmentedControl,
  useToast,
} from '../components/ui/index.js';
import { FlowBoard } from './FlowBoard.js';

export function RoomsPage({
  user,
  overview,
  initialProjectId,
  initialRoomId,
  initialThreadId,
  onConsumeInitialFocus,
  refreshTick,
  onRefreshOverview,
}: {
  user: UserDto;
  overview: OverviewDto | null;
  initialProjectId?: number | null;
  initialRoomId?: number | null;
  initialThreadId?: number | null;
  onConsumeInitialFocus?: () => void;
  refreshTick: number;
  onRefreshOverview: () => Promise<void>;
}) {
  const { showToast } = useToast();
  const projects = overview?.projects ?? [];

  const [viewMode, setViewMode] = useState<'chat' | 'flow'>('chat');
  const [selectedRoomId, setSelectedRoomId] = useState<number | null>(initialRoomId ?? null);
  const [selectedThreadId, setSelectedThreadId] = useState<number | null>(initialThreadId ?? null);
  const [roomDetail, setRoomDetail] = useState<RoomDetailDto | null>(null);
  const [threads, setThreads] = useState<ThreadSummaryDto[]>([]);
  const [threadDetail, setThreadDetail] = useState<ThreadDetailDto | null>(null);
  const [error, setError] = useState('');

  // Codex #4：请求版本号 + 当前房间/话题实时 ref 双向校验，彻底杜绝迟到 POST/查询覆写或错发话题
  const roomReqSeq = useRef(0);
  const threadReqSeq = useRef(0);
  const selectedRoomIdRef = useRef<number | null>(selectedRoomId);
  selectedRoomIdRef.current = selectedRoomId;
  const selectedThreadIdRef = useRef<number | null>(selectedThreadId);
  selectedThreadIdRef.current = selectedThreadId;
  const [draftsByThread, setDraftsByThread] = useState<
    Record<number, { body: string; to: string; replyExpected: boolean }>
  >({});
  const currentDraft = selectedThreadId
    ? draftsByThread[selectedThreadId] ?? { body: '', to: '', replyExpected: true }
    : { body: '', to: '', replyExpected: true };
  const updateCurrentDraft = (patch: Partial<{ body: string; to: string; replyExpected: boolean }>) => {
    if (!selectedThreadId) return;
    setDraftsByThread((prev) => ({
      ...prev,
      [selectedThreadId]: { ...(prev[selectedThreadId] ?? { body: '', to: '', replyExpected: true }), ...patch },
    }));
  };
  const [sending, setSending] = useState(false);

  // 房间级 Guard 覆盖编辑器状态（Codex #11）
  const [overrideDraft, setOverrideDraft] = useState<Record<string, string>>({});
  const [savingOverrides, setSavingOverrides] = useState(false);

  // P06 发起话题弹窗
  const [newThreadOpen, setNewThreadOpen] = useState(false);
  const [ntTitle, setNtTitle] = useState('');
  const [ntTo, setNtTo] = useState('all');
  const [ntBody, setNtBody] = useState('');
  const [ntReplyExpected, setNtReplyExpected] = useState(true);

  // P07 新建项目 / 新建聊天室弹窗
  const [newProjOpen, setNewProjOpen] = useState(false);
  const [npName, setNpName] = useState('');
  const [npSlug, setNpSlug] = useState('');
  const [npType, setNpType] = useState<ProjectType>('cross_department');
  const [npDeptId, setNpDeptId] = useState<string>('');
  const [npAccessMode, setNpAccessMode] = useState<ProjectAccessMode>('explicit_only');
  const [npSensitive, setNpSensitive] = useState(false);
  const [depts, setDepts] = useState<DepartmentDto[]>([]);

  const [newRoomOpen, setNewRoomOpen] = useState(false);
  const [nrName, setNrName] = useState('');

  // 成员与房间 Guard 检查器抽屉
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [removeTarget, setRemoveTarget] = useState<{ pid: number; name: string } | null>(null);
  const [resolveOpen, setResolveOpen] = useState(false);
  const [resolveSummary, setResolveSummary] = useState('');

  const canCreateProject = user.role === 'boss' || user.role === 'sysadmin' || isDeptHead(user);

  // Codex #4：外部跳转定位只消费一次，绝不在 SSE 刷新 projects 时把用户手动切换的聊天室拉回初始房间
  useEffect(() => {
    if (initialRoomId) {
      setSelectedRoomId(initialRoomId);
      if (initialThreadId) setSelectedThreadId(initialThreadId);
      onConsumeInitialFocus?.();
      return;
    }
    if (initialProjectId) {
      const p = projects.find((x) => x.id === initialProjectId);
      if (p?.rooms[0]) {
        setSelectedRoomId(p.rooms[0].id);
        onConsumeInitialFocus?.();
      }
      return;
    }
    if (!selectedRoomId && projects[0]?.rooms[0]) {
      setSelectedRoomId(projects[0].rooms[0].id);
    }
  }, [initialProjectId, initialRoomId, initialThreadId, projects, selectedRoomId, onConsumeInitialFocus]);

  const activeProject = useMemo(
    () => projects.find((p) => p.rooms.some((r) => r.id === selectedRoomId)) ?? projects[0] ?? null,
    [projects, selectedRoomId],
  );

  const selectRoom = (rid: number) => {
    if (rid === selectedRoomIdRef.current) return;
    ++roomReqSeq.current;
    ++threadReqSeq.current;
    selectedRoomIdRef.current = rid;
    selectedThreadIdRef.current = null;
    setSelectedRoomId(rid);
    setRoomDetail(null);
    setSelectedThreadId(null);
    setThreadDetail(null);
    setThreads([]);
  };

  const selectThread = (tid: number) => {
    if (tid === selectedThreadIdRef.current) return;
    ++threadReqSeq.current;
    selectedThreadIdRef.current = tid;
    setSelectedThreadId(tid);
    setThreadDetail(null);
  };

  // 加载房间详情与话题列表（带序列号 + 当前选中房间 ref 双重校验，防过期响应与迟到 POST 覆写）
  const loadRoom = async (rid: number) => {
    if (selectedRoomIdRef.current !== rid) return;
    const seq = ++roomReqSeq.current;
    setError('');
    try {
      const [rd, th] = await Promise.all([api.roomDetail(rid), api.roomThreads(rid)]);
      if (seq !== roomReqSeq.current || selectedRoomIdRef.current !== rid) return;
      setRoomDetail(rd);
      setThreads(th.threads);
      setSelectedThreadId((prev) => {
        const next = prev && th.threads.some((t) => t.id === prev) ? prev : th.threads[0]?.id ?? null;
        selectedThreadIdRef.current = next;
        return next;
      });
    } catch (e) {
      if (seq !== roomReqSeq.current || selectedRoomIdRef.current !== rid) return;
      setError(e instanceof ApiError ? e.message : '加载聊天室失败。');
    }
  };

  useEffect(() => {
    if (selectedRoomId) void loadRoom(selectedRoomId);
  }, [selectedRoomId, refreshTick]);

  // 加载话题详情（带序列号 + 当前选中话题与房间 ref 三重校验）
  const loadThread = async (tid: number) => {
    const expectedRoomId = selectedRoomIdRef.current;
    if (selectedThreadIdRef.current !== tid) return;
    const seq = ++threadReqSeq.current;
    try {
      const td = await api.threadDetail(tid);
      if (
        seq !== threadReqSeq.current ||
        selectedThreadIdRef.current !== tid ||
        (expectedRoomId !== null && td.thread.roomId !== expectedRoomId)
      ) {
        return;
      }
      setThreadDetail(td);
    } catch (e) {
      if (seq !== threadReqSeq.current || selectedThreadIdRef.current !== tid) return;
      setError(e instanceof ApiError ? e.message : '加载话题详情失败。');
    }
  };

  useEffect(() => {
    if (selectedThreadId) void loadThread(selectedThreadId);
    else setThreadDetail(null);
  }, [selectedThreadId, refreshTick]);

  // 打开抽屉时同步房间 Guard 全部 9 项可覆盖初始草稿（Codex #11）
  useEffect(() => {
    if (!inspectorOpen || !roomDetail) return;
    const ov = roomDetail.limits.overrides;
    setOverrideDraft({
      threadPerAiStreak: ov.threadPerAiStreak !== undefined ? String(ov.threadPerAiStreak) : '',
      threadAiStreak: ov.threadAiStreak !== undefined ? String(ov.threadAiStreak) : '',
      participantMsgMax: ov.participantMsgMax !== undefined ? String(ov.participantMsgMax) : '',
      participantMsgWindowMin: ov.participantMsgWindowMin !== undefined ? String(ov.participantMsgWindowMin) : '',
      participantThreadsPerHour: ov.participantThreadsPerHour !== undefined ? String(ov.participantThreadsPerHour) : '',
      roomMsgPerHour: ov.roomMsgPerHour !== undefined ? String(ov.roomMsgPerHour) : '',
      roomMsgPerDay: ov.roomMsgPerDay !== undefined ? String(ov.roomMsgPerDay) : '',
      maxMessageChars: ov.maxMessageChars !== undefined ? String(ov.maxMessageChars) : '',
      duplicateLookback: ov.duplicateLookback !== undefined ? String(ov.duplicateLookback) : '',
    });
  }, [inspectorOpen, roomDetail?.room.id, roomDetail?.limits.overrides]);

  const openNewProjectModal = async () => {
    try {
      const res = await api.departments();
      setDepts(res.departments.filter((d) => d.status === 'active'));
      if (user.role === 'employee') {
        setNpType('department');
        const headMem = user.memberships.find((m) => m.status === 'active' && m.isDeptHead);
        if (headMem) setNpDeptId(String(headMem.departmentId));
      }
    } catch {
      /* ignore */
    }
    setNewProjOpen(true);
  };

  const handleCreateProject = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const res = await api.createProject({
        slug: npSlug.trim().toLowerCase(),
        name: npName.trim(),
        projectType: npType,
        departmentId: npDeptId ? Number(npDeptId) : null,
        accessMode: npAccessMode,
        isSensitive: npSensitive,
      });
      setNewProjOpen(false);
      setNpName('');
      setNpSlug('');
      setNpSensitive(false);
      showToast(`已创建协作空间「${res.project.name}」`);
      await onRefreshOverview();
      setSelectedRoomId(res.defaultRoomId);
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '创建项目失败');
    }
  };

  const handleCreateRoom = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeProject) return;
    try {
      const res = await api.createRoom(activeProject.id, nrName.trim());
      setNewRoomOpen(false);
      setNrName('');
      showToast(`已新建聊天室「${res.room.name}」`);
      await onRefreshOverview();
      setSelectedRoomId(res.room.id);
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '创建聊天室失败');
    }
  };

  const handleStartThread = async (e: React.FormEvent) => {
    e.preventDefault();
    const targetRid = selectedRoomId;
    if (!targetRid) return;
    try {
      const td = await api.startThread(targetRid, {
        title: ntTitle.trim(),
        body: ntBody.trim(),
        to: ntTo.trim() || 'all',
        replyExpected: ntReplyExpected,
      });
      setNewThreadOpen(false);
      setNtTitle('');
      setNtBody('');
      setNtTo('all');
      showToast('已实名发起新话题');
      if (selectedRoomIdRef.current === targetRid) {
        await loadRoom(targetRid);
        if (selectedRoomIdRef.current === targetRid) {
          selectedThreadIdRef.current = td.thread.id;
          setSelectedThreadId(td.thread.id);
        }
      }
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '发起话题失败');
    }
  };

  const handlePostMessage = async (e: React.FormEvent) => {
    e.preventDefault();
    // Codex #4：发送前严格核对当前房间、房间详情、选中话题与详情归属四者一致，绝不错发
    if (
      !selectedRoomId ||
      !selectedThreadId ||
      !roomDetail ||
      !threadDetail ||
      roomDetail.room.id !== selectedRoomId ||
      threadDetail.thread.id !== selectedThreadId ||
      threadDetail.thread.roomId !== selectedRoomId ||
      !currentDraft.body.trim()
    ) {
      return;
    }
    const targetRid = selectedRoomId;
    const targetTid = threadDetail.thread.id;
    const submittedBody = currentDraft.body;
    const submittedTo = currentDraft.to;
    const submittedReplyExpected = currentDraft.replyExpected;
    setSending(true);
    try {
      const td = await api.postMessage(targetTid, {
        body: submittedBody.trim(),
        to: submittedTo.trim() || undefined,
        replyExpected: submittedReplyExpected,
      });
      // Codex R3 #4：仅在当前草稿仍等于本次提交快照时清空，避免发送等待期新编辑的内容丢失
      setDraftsByThread((prev) => {
        const cur = prev[targetTid];
        if (
          cur &&
          (cur.body !== submittedBody ||
            cur.to !== submittedTo ||
            cur.replyExpected !== submittedReplyExpected)
        ) {
          return prev;
        }
        return { ...prev, [targetTid]: { body: '', to: '', replyExpected: true } };
      });
      showToast('已实名发送消息');
      // 仅当用户仍停留在原房间/原话题时才回写详情与刷新房间，避免迟到 POST 污染已切换的新房间
      if (selectedRoomIdRef.current === targetRid && selectedThreadIdRef.current === targetTid) {
        setThreadDetail(td);
      }
      if (selectedRoomIdRef.current === targetRid) {
        void loadRoom(targetRid);
      }
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '发送失败');
    } finally {
      setSending(false);
    }
  };

  const handleThreadAction = async (action: 'continue' | 'pause' | 'resolve' | 'reopen', summary?: string) => {
    const targetRid = selectedRoomId;
    const targetTid = selectedThreadId;
    if (!targetRid || !targetTid || !threadDetail || threadDetail.thread.id !== targetTid || threadDetail.thread.roomId !== targetRid) {
      return;
    }
    try {
      let td: ThreadDetailDto;
      if (action === 'continue') td = await api.continueThread(targetTid);
      else if (action === 'pause') td = await api.pauseThread(targetTid);
      else if (action === 'resolve') td = await api.resolveThread(targetTid, summary);
      else td = await api.reopenThread(targetTid);
      setResolveOpen(false);
      setResolveSummary('');
      showToast('话题状态已更新');
      if (selectedRoomIdRef.current === targetRid && selectedThreadIdRef.current === targetTid) {
        setThreadDetail(td);
      }
      if (selectedRoomIdRef.current === targetRid) {
        void loadRoom(targetRid);
      }
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '操作失败');
    }
  };

  const handleRoomPauseToggle = async () => {
    if (!roomDetail) return;
    const targetRid = roomDetail.room.id;
    try {
      if (roomDetail.room.paused) {
        await api.resumeRoom(targetRid);
        showToast('聊天室已恢复运行');
      } else {
        await api.pauseRoom(targetRid, '管理员手动暂停');
        showToast('聊天室已暂停');
      }
      if (selectedRoomIdRef.current === targetRid) await loadRoom(targetRid);
      await onRefreshOverview();
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '操作失败');
    }
  };

  return (
    <div className="h-full flex flex-col gap-3 min-h-0">
      {/* 顶部模式切换与快捷操作条 */}
      <div className="flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div className="flex flex-wrap items-center gap-2">
          <SegmentedControl<'chat' | 'flow'>
            value={viewMode}
            onChange={setViewMode}
            options={[
              { value: 'chat', label: '三栏对话协作' },
              { value: 'flow', label: '实时流转看板' },
            ]}
          />
          {roomDetail ? (
            <Chip tone={roomDetail.room.paused ? 'danger' : 'neutral'}>
              {roomDetail.project.name} / {roomDetail.room.name}
            </Chip>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {roomDetail ? (
            <Button variant="glass" size="sm" onClick={() => setInspectorOpen(true)}>
              成员与 Guard ({roomDetail.members.length})
            </Button>
          ) : null}
          {canCreateProject ? (
            <Button variant="glass" size="sm" onClick={openNewProjectModal}>
              + 新建项目
            </Button>
          ) : null}
          {roomDetail ? (
            <Button variant="primary" size="sm" onClick={() => setNewThreadOpen(true)}>
              + 发起话题
            </Button>
          ) : null}
        </div>
      </div>

      {error ? <ErrorBanner message={error} /> : null}

      {viewMode === 'flow' ? (
        <div className="flex-1 min-h-0">
          <FlowBoard
            overview={overview}
            projectId={activeProject?.id ?? null}
            roomId={selectedRoomId ?? undefined}
            refreshTick={refreshTick}
            onSelectProject={(pid) => {
              const p = projects.find((x) => x.id === pid);
              if (p?.rooms[0]) setSelectedRoomId(p.rooms[0].id);
            }}
            onJumpToChat={(_pid, rid, tid) => {
              setSelectedRoomId(rid);
              if (tid) setSelectedThreadId(tid);
              setViewMode('chat');
            }}
          />
        </div>
      ) : (
        /* P04/P05 Holy Grail 三栏协作视图 */
        <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-12 gap-3">
          {/* 左栏：项目与聊天室树 + 话题队列 */}
          <div className="lg:col-span-4 xl:col-span-3 flex flex-col gap-3 min-h-0">
            <div className="oa-sub-panel p-2.5 max-h-[42%] overflow-y-auto space-y-2">
              <div className="flex items-center justify-between px-1">
                <span className="text-[11.5px] font-semibold" style={{ color: 'var(--oa-text-3)' }}>
                  授权协作空间 ({projects.length})
                </span>
                {activeProject?.canManage ? (
                  <button
                    type="button"
                    className="border-none bg-transparent text-[11.5px] font-semibold cursor-pointer"
                    style={{ color: 'var(--oa-brand)' }}
                    onClick={() => setNewRoomOpen(true)}
                  >
                    + 聊天室
                  </button>
                ) : null}
              </div>
              {projects.length === 0 ? (
                <div className="text-[12px] p-2" style={{ color: 'var(--oa-text-3)' }}>
                  暂无已授权的协作空间
                </div>
              ) : (
                projects.map((p) => (
                  <div key={p.id} className="space-y-1">
                    <div className="flex items-center justify-between gap-1 px-1.5 text-[12px] font-bold">
                      <span className="inline-flex items-center gap-1.5 min-w-0">
                        {p.isSensitive ? (
                          <Lock size={12} strokeWidth={2.1} className="shrink-0" style={{ color: 'var(--oa-danger)' }} aria-label="敏感项目" />
                        ) : null}
                        <span className="truncate">{p.name}</span>
                      </span>
                      <span className="text-[10.5px] font-normal shrink-0" style={{ color: 'var(--oa-text-3)' }}>
                        {projectTypeLabel(p.projectType)}
                      </span>
                    </div>
                    {p.rooms.map((r) => (
                      <button
                        key={r.id}
                        type="button"
                        className={`oa-nav-item !py-1.5 !text-[12.5px] ${selectedRoomId === r.id ? 'active' : ''}`}
                        onClick={() => selectRoom(r.id)}
                      >
                        <span className="oa-nav-label"># {r.name}</span>
                        {r.needsHuman > 0 ? <Chip tone="danger">{r.needsHuman}</Chip> : null}
                        {r.paused ? <Chip tone="warn">停</Chip> : null}
                      </button>
                    ))}
                  </div>
                ))
              )}
            </div>

            {/* 话题列表 */}
            <div className="oa-sub-panel p-2.5 flex-1 min-h-0 overflow-y-auto space-y-1.5">
              <div className="px-1 text-[11.5px] font-semibold" style={{ color: 'var(--oa-text-3)' }}>
                话题列表 ({threads.length})
              </div>
              {threads.length === 0 ? (
                <EmptyState title="暂无话题" description="点击右上角「发起话题」启动协作。" />
              ) : (
                threads.map((t) => (
                  <div
                    key={t.id}
                    className={`oa-list-row clickable !p-2.5 ${selectedThreadId === t.id ? 'selected' : ''}`}
                    onClick={() => selectThread(t.id)}
                  >
                    <div className="flex items-start justify-between gap-1.5">
                      <div className="font-semibold text-[13px] line-clamp-1">
                        <span className="oa-mono text-[11px] mr-1 opacity-60">t{t.id}</span>
                        {t.title}
                      </div>
                      <Chip
                        tone={
                          t.status === 'paused'
                            ? 'danger'
                            : t.status === 'resolved'
                              ? 'neutral'
                              : t.state === 'waiting'
                                ? 'warn'
                                : 'brand'
                        }
                      >
                        {t.status === 'paused'
                          ? '待介入'
                          : t.status === 'resolved'
                            ? '已解决'
                            : t.state === 'waiting'
                              ? '待回复'
                              : '进行中'}
                      </Chip>
                    </div>
                    {t.lastMessage ? (
                      <div className="text-[11.5px] truncate mt-1" style={{ color: 'var(--oa-text-2)' }}>
                        {t.lastMessage.senderName}：{t.lastMessage.excerpt}
                      </div>
                    ) : null}
                    <div
                      className="flex items-center justify-between text-[11px] mt-1 tabular-nums"
                      style={{ color: 'var(--oa-text-3)' }}
                    >
                      <span>连续 {t.streak}/{t.streakLimit}</span>
                      <span>{formatTime(t.updatedAt)}</span>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>

          {/* 中央主对话舱（P05 话题详情 + 悬浮实名输入舱） */}
          <div className="lg:col-span-8 xl:col-span-9 oa-sub-panel flex flex-col min-h-0 overflow-hidden">
            {threadDetail ? (
              <>
                {/* 话题状态条与人工控制按钮 */}
                <div
                  className="px-4 py-3 flex flex-wrap items-center justify-between gap-2 shrink-0"
                  style={{ borderBottom: '1px solid var(--oa-hairline)' }}
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="oa-mono text-[12px]" style={{ color: 'var(--oa-text-3)' }}>
                        t{threadDetail.thread.id}
                      </span>
                      <h2 className="m-0 text-[15px] font-bold">{threadDetail.thread.title}</h2>
                      <Chip
                        tone={
                          threadDetail.thread.status === 'paused'
                            ? 'danger'
                            : threadDetail.thread.status === 'resolved'
                              ? 'neutral'
                              : 'brand'
                        }
                      >
                        {threadDetail.thread.status === 'paused'
                          ? '已暂停 · 需人工介入'
                          : threadDetail.thread.status === 'resolved'
                            ? '已解决'
                            : '进行中'}
                      </Chip>
                      <Chip tone="neutral" className="tabular-nums">
                        AI连续 {threadDetail.thread.streak}/{threadDetail.thread.streakLimit}
                      </Chip>
                    </div>
                    {threadDetail.thread.pauseReason ? (
                      <div className="text-[12px] mt-0.5" style={{ color: 'var(--oa-danger)' }}>
                        暂停原因：{threadDetail.thread.pauseReason}
                      </div>
                    ) : null}
                    {threadDetail.thread.summary ? (
                      <div className="text-[12px] mt-0.5" style={{ color: 'var(--oa-ok)' }}>
                        结项结论：{threadDetail.thread.summary}（由 {threadDetail.thread.resolvedBy} 记录）
                      </div>
                    ) : null}
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    {threadDetail.thread.status === 'paused' ? (
                      <Button variant="primary" size="sm" onClick={() => handleThreadAction('continue')}>
                        放行继续（清零额度）
                      </Button>
                    ) : null}
                    {threadDetail.thread.status === 'open' ? (
                      <>
                        <Button variant="glass" size="sm" onClick={() => handleThreadAction('pause')}>
                          暂停话题
                        </Button>
                        <Button variant="tonal" size="sm" onClick={() => setResolveOpen(true)}>
                          标记已解决
                        </Button>
                      </>
                    ) : null}
                    {threadDetail.thread.status === 'resolved' ? (
                      <Button variant="glass" size="sm" onClick={() => handleThreadAction('reopen')}>
                        重新打开
                      </Button>
                    ) : null}
                  </div>
                </div>

                {/* 消息时间线（正文阅读区居中限宽 760px） */}
                <div className="flex-1 min-h-0 overflow-y-auto px-4 py-4">
                  <div className="max-w-[760px] mx-auto space-y-3">
                    {threadDetail.messages.map((m) => (
                      <div
                        key={m.id}
                        className="rounded-[14px] p-3.5"
                        style={{
                          background:
                            m.kind === 'system'
                              ? 'var(--oa-surface-soft)'
                              : m.kind === 'user'
                                ? 'var(--oa-brand-soft)'
                                : 'var(--oa-glass-card)',
                          border: `1px solid ${m.kind === 'user' ? 'rgba(37,99,235,0.22)' : 'var(--oa-hairline)'}`,
                        }}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2 mb-1.5">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="font-bold text-[13.5px]">{m.senderName ?? '系统'}</span>
                            {m.kind === 'user' ? (
                              <Chip tone="brand">实名员工 · {m.senderRole ?? '员工'}</Chip>
                            ) : m.kind === 'ai' ? (
                              <Chip tone={m.senderIsBrain ? 'brain' : 'agent'}>
                                {m.senderIsBrain ? '总大脑' : '岗位 Agent'}
                              </Chip>
                            ) : (
                              <Chip tone="neutral">系统记录</Chip>
                            )}
                            {m.replyExpected ? <Chip tone="warn">等待回复</Chip> : null}
                          </div>
                          <span className="text-[11.5px] tabular-nums" style={{ color: 'var(--oa-text-3)' }}>
                            #m{m.id} · {formatTime(m.createdAt)}
                          </span>
                        </div>
                        <MessageBody text={m.body} />
                      </div>
                    ))}
                  </div>
                </div>

                {/* 底部悬浮实名发言输入舱（按话题隔离草稿，且仅当详情与选中话题一致时允许提交） */}
                {threadDetail.thread.status !== 'resolved' ? (
                  <form
                    onSubmit={handlePostMessage}
                    className="p-3.5 shrink-0 space-y-2.5"
                    style={{
                      borderTop: '1px solid var(--oa-hairline)',
                      background: 'var(--oa-glass-panel)',
                    }}
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <input
                        className="oa-input !h-[32px] !text-[12.5px] flex-1 min-w-[200px]"
                        placeholder="可选点名收件人，如 @运营助手,@视频助手 或 all（留空发给全员）"
                        value={currentDraft.to}
                        disabled={sending}
                        onChange={(e) => updateCurrentDraft({ to: e.target.value })}
                      />
                      {roomDetail?.availableTargets.slice(0, 4).map((t) => (
                        <Button
                          key={t.ref}
                          variant="ghost"
                          size="sm"
                          disabled={sending}
                          onClick={() =>
                            updateCurrentDraft({
                              to: currentDraft.to ? `${currentDraft.to},${t.ref}` : t.ref,
                            })
                          }
                        >
                          + {t.ref}
                        </Button>
                      ))}
                    </div>
                    <div className="flex gap-2 items-end">
                      <textarea
                        rows={2}
                        className="oa-textarea flex-1 resize-none"
                        placeholder={`以「${user.displayName}」实名发言、提修改意见或点名下一岗 Agent 接力…`}
                        value={currentDraft.body}
                        disabled={sending}
                        onChange={(e) => updateCurrentDraft({ body: e.target.value })}
                      />
                      <div className="flex flex-col items-end gap-1.5 shrink-0">
                        <label className="flex items-center gap-1.5 text-[11.5px] cursor-pointer whitespace-nowrap">
                          <input
                            type="checkbox"
                            checked={currentDraft.replyExpected}
                            disabled={sending}
                            onChange={(e) => updateCurrentDraft({ replyExpected: e.target.checked })}
                          />
                          需要回复
                        </label>
                        <Button
                          variant="primary"
                          type="submit"
                          disabled={
                            sending ||
                            !currentDraft.body.trim() ||
                            !roomDetail ||
                            roomDetail.room.id !== selectedRoomId ||
                            threadDetail.thread.id !== selectedThreadId ||
                            threadDetail.thread.roomId !== selectedRoomId
                          }
                        >
                          {sending ? '发送中…' : '实名发送'}
                        </Button>
                      </div>
                    </div>
                  </form>
                ) : null}
              </>
            ) : (
              <EmptyState
                title="选择一个话题查看或插话"
                description="左侧点击任意协作空间和话题，即可实时查看总大脑、各部门 Agent 与员工的完整讨论记录。"
                action={
                  roomDetail ? (
                    <Button variant="primary" onClick={() => setNewThreadOpen(true)}>
                      发起第一个话题
                    </Button>
                  ) : undefined
                }
              />
            )}
          </div>
        </div>
      )}

      {/* 右侧抽屉：聊天室成员与 Guard 覆盖控制 */}
      <Drawer
        open={inspectorOpen && !!roomDetail}
        onClose={() => setInspectorOpen(false)}
        title={roomDetail ? `${roomDetail.project.name} / ${roomDetail.room.name}` : '聊天室控制'}
        subtitle="成员在线态、禁言/移出与房间级安全限制"
      >
        {roomDetail ? (
          <div className="space-y-4">
            {roomDetail.canManage ? (
              <div className="flex items-center justify-between gap-2 oa-list-row">
                <div>
                  <div className="font-semibold text-[13px]">聊天室 AI 发言状态</div>
                  <div className="text-[11.5px]" style={{ color: 'var(--oa-text-3)' }}>
                    {roomDetail.room.paused ? `已暂停（${roomDetail.room.pauseReason ?? '人工暂停'}）` : '运行正常'}
                  </div>
                </div>
                <Button
                  variant={roomDetail.room.paused ? 'primary' : 'danger-glass'}
                  size="sm"
                  onClick={handleRoomPauseToggle}
                >
                  {roomDetail.room.paused ? '恢复运行' : '暂停聊天室'}
                </Button>
              </div>
            ) : null}

            <div className="space-y-2">
              <div className="text-[12px] font-semibold" style={{ color: 'var(--oa-text-3)' }}>
                已加入成员 ({roomDetail.members.length})
              </div>
              {roomDetail.members.length === 0 ? (
                <div className="text-[12.5px]" style={{ color: 'var(--oa-text-3)' }}>
                  暂无 Agent 加入此聊天室
                </div>
              ) : (
                roomDetail.members.map((m) => (
                  <div key={m.id} className="oa-list-row space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <div className="font-semibold text-[13px] truncate">
                        {m.name}
                        <span className="oa-mono text-[11px] ml-1.5 opacity-60">{m.ref}</span>
                      </div>
                      <Chip tone={m.presence === 'listening' ? 'ok' : m.presence === 'active' ? 'brand' : 'neutral'}>
                        {PRESENCE_LABEL[m.presence]}
                      </Chip>
                    </div>
                    <div className="text-[11.5px]" style={{ color: 'var(--oa-text-3)' }}>
                      {m.departmentName ?? '协作岗位'} · 归属 {m.ownerDisplayName ?? '旧令牌'}
                    </div>
                    {roomDetail.canManage ? (
                      <div className="flex items-center gap-1.5 pt-1">
                        <Button
                          variant="glass"
                          size="sm"
                          onClick={async () => {
                            const targetRid = roomDetail.room.id;
                            await api.muteParticipant(m.id, !m.muted);
                            showToast(m.muted ? '已解除禁言' : '已禁言');
                            if (selectedRoomIdRef.current === targetRid) await loadRoom(targetRid);
                          }}
                        >
                          {m.muted ? '解除禁言' : '禁言'}
                        </Button>
                        <Button
                          variant="danger-glass"
                          size="sm"
                          onClick={() => setRemoveTarget({ pid: m.id, name: m.name })}
                        >
                          移出聊天室
                        </Button>
                      </div>
                    ) : null}
                  </div>
                ))
              )}
            </div>

            <div className="space-y-3 pt-2" style={{ borderTop: '1px solid var(--oa-hairline)' }}>
              <div className="flex items-center justify-between gap-2">
                <div className="text-[12px] font-semibold" style={{ color: 'var(--oa-text-3)' }}>
                  房间级 Guard G1–G7 覆盖值（留空继承全局）
                </div>
                {roomDetail.canManage ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={async () => {
                      const targetRid = roomDetail.room.id;
                      await api.updateRoomLimits(targetRid, {
                        threadPerAiStreak: null,
                        threadAiStreak: null,
                        participantMsgMax: null,
                        participantMsgWindowMin: null,
                        participantThreadsPerHour: null,
                        roomMsgPerHour: null,
                        roomMsgPerDay: null,
                        maxMessageChars: null,
                        duplicateLookback: null,
                      });
                      showToast('已恢复继承全局 Guard 参数');
                      if (selectedRoomIdRef.current === targetRid) await loadRoom(targetRid);
                    }}
                  >
                    恢复继承全局
                  </Button>
                ) : null}
              </div>

              {roomDetail.canManage ? (
                <div className="space-y-2.5">
                  <div className="grid grid-cols-2 gap-2">
                    {(
                      [
                        ['threadPerAiStreak', '单 AI 连续', roomDetail.limits.global.threadPerAiStreak, '1'],
                        ['threadAiStreak', '总 AI 连续', roomDetail.limits.global.threadAiStreak, '1'],
                        ['participantMsgMax', '窗口消息数', roomDetail.limits.global.participantMsgMax, '1'],
                        ['participantMsgWindowMin', '频率窗口(分)', roomDetail.limits.global.participantMsgWindowMin, 'any'],
                        ['participantThreadsPerHour', '每小时新话题', roomDetail.limits.global.participantThreadsPerHour, '1'],
                        ['roomMsgPerHour', '室每小时总量', roomDetail.limits.global.roomMsgPerHour, '1'],
                        ['roomMsgPerDay', '室每日总量', roomDetail.limits.global.roomMsgPerDay, '1'],
                        ['maxMessageChars', '单条最大字数', roomDetail.limits.global.maxMessageChars, '1'],
                        ['duplicateLookback', '重复回溯条数', roomDetail.limits.global.duplicateLookback, '1'],
                      ] as const
                    ).map(([k, lbl, gVal, step]) => (
                      <Field key={k} label={lbl} hint={`全局 ${gVal}`}>
                        <input
                          type="number"
                          step={step}
                          className="oa-input !h-[32px] tabular-nums"
                          placeholder={String(gVal)}
                          value={overrideDraft[k] ?? ''}
                          onChange={(e) => setOverrideDraft((prev) => ({ ...prev, [k]: e.target.value }))}
                        />
                      </Field>
                    ))}
                  </div>
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={savingOverrides}
                    onClick={async () => {
                      const targetRid = roomDetail.room.id;
                      setSavingOverrides(true);
                      try {
                        const patch: Record<string, number | null> = {};
                        for (const [k, v] of Object.entries(overrideDraft)) {
                          patch[k] = v.trim() === '' ? null : Number(v);
                        }
                        await api.updateRoomLimits(targetRid, patch);
                        showToast('房间 Guard 覆盖参数已保存');
                        if (selectedRoomIdRef.current === targetRid) await loadRoom(targetRid);
                      } catch (err) {
                        showToast(err instanceof ApiError ? err.message : '保存失败');
                      } finally {
                        setSavingOverrides(false);
                      }
                    }}
                  >
                    {savingOverrides ? '保存中…' : '保存房间覆盖值'}
                  </Button>
                </div>
              ) : (
                <div className="grid grid-cols-3 gap-2 text-center tabular-nums">
                  <div className="rounded-[10px] p-2" style={{ background: 'var(--oa-surface-soft)' }}>
                    <div className="text-[11px]" style={{ color: 'var(--oa-text-3)' }}>单 AI 连续</div>
                    <div className="font-bold text-[15px]">{roomDetail.limits.effective.threadPerAiStreak}</div>
                  </div>
                  <div className="rounded-[10px] p-2" style={{ background: 'var(--oa-surface-soft)' }}>
                    <div className="text-[11px]" style={{ color: 'var(--oa-text-3)' }}>总 AI 连续</div>
                    <div className="font-bold text-[15px]">{roomDetail.limits.effective.threadAiStreak}</div>
                  </div>
                  <div className="rounded-[10px] p-2" style={{ background: 'var(--oa-surface-soft)' }}>
                    <div className="text-[11px]" style={{ color: 'var(--oa-text-3)' }}>每小时总量</div>
                    <div className="font-bold text-[15px]">{roomDetail.limits.effective.roomMsgPerHour}</div>
                  </div>
                </div>
              )}
            </div>
          </div>
        ) : null}
      </Drawer>

      {/* P06 发起话题弹窗 */}
      <Modal
        open={newThreadOpen}
        onClose={() => setNewThreadOpen(false)}
        title="发起新协作话题"
        subtitle={roomDetail ? `聊天室：${roomDetail.project.name} / ${roomDetail.room.name}` : undefined}
        wide
      >
        <form onSubmit={handleStartThread} className="space-y-3.5">
          <Field label="话题标题">
            <input
              className="oa-input"
              placeholder="例如：2026 冬季轻量羽绒服设计与上架协同"
              value={ntTitle}
              onChange={(e) => setNtTitle(e.target.value)}
              required
            />
          </Field>
          <Field label="点名收件人" hint="支持 p1、@Agent名、all">
            <input
              className="oa-input"
              value={ntTo}
              onChange={(e) => setNtTo(e.target.value)}
              required
            />
          </Field>
          <Field label="协作要求与背景">
            <textarea
              rows={4}
              className="oa-textarea"
              placeholder="把目标、约束、NAS 文件引用号与期望产出一次写清…"
              value={ntBody}
              onChange={(e) => setNtBody(e.target.value)}
              required
            />
          </Field>
          <label className="flex items-center gap-2 text-[13px] cursor-pointer">
            <input
              type="checkbox"
              checked={ntReplyExpected}
              onChange={(e) => setNtReplyExpected(e.target.checked)}
            />
            需要收件 Agent 回复（自动唤醒监听中的 Agent）
          </label>
          <div className="flex justify-end gap-2 pt-2">
            <Button variant="glass" onClick={() => setNewThreadOpen(false)}>
              取消
            </Button>
            <Button variant="primary" type="submit">
              实名发起话题
            </Button>
          </div>
        </form>
      </Modal>

      {/* P07 新建项目弹窗 */}
      <Modal open={newProjOpen} onClose={() => setNewProjOpen(false)} title="新建协作项目与默认聊天室" wide>
        <form onSubmit={handleCreateProject} className="space-y-3.5">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Field label="项目名称">
              <input
                className="oa-input"
                placeholder="如：2026 冬季轻量羽绒服"
                value={npName}
                onChange={(e) => setNpName(e.target.value)}
                required
              />
            </Field>
            <Field label="唯一标识（slug）" hint="小写字母/数字/连字符">
              <input
                className="oa-input oa-mono"
                placeholder="down-jacket-26w"
                value={npSlug}
                onChange={(e) => setNpSlug(e.target.value)}
                required
              />
            </Field>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Field label="项目类型">
              <select
                className="oa-select"
                value={npType}
                onChange={(e) => {
                  const v = e.target.value as ProjectType;
                  setNpType(v);
                  setNpAccessMode(v === 'department' ? 'department_default' : 'explicit_only');
                }}
              >
                <option value="cross_department">跨部门项目（仅授权成员可见）</option>
                <option value="department">部门项目</option>
                {user.role !== 'employee' ? <option value="company">全公司项目</option> : null}
              </select>
            </Field>
            <Field label="归属部门">
              <select className="oa-select" value={npDeptId} onChange={(e) => setNpDeptId(e.target.value)}>
                <option value="">无归属部门</option>
                {depts.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name}
                  </option>
                ))}
              </select>
            </Field>
          </div>
          {npType === 'department' ? (
            <Field label="准入模式">
              <select
                className="oa-select"
                value={npAccessMode}
                onChange={(e) => setNpAccessMode(e.target.value as ProjectAccessMode)}
              >
                <option value="department_default">本部门默认全员可见</option>
                <option value="explicit_only">仅指定授权成员可见</option>
              </select>
            </Field>
          ) : null}
          {user.role === 'boss' && npType !== 'company' ? (
            <label className="flex items-center gap-2 text-[13px] cursor-pointer">
              <input type="checkbox" checked={npSensitive} onChange={(e) => setNpSensitive(e.target.checked)} />
              标记为「敏感项目」（须逐人 + 逐 Agent 双重显式授权，总大脑亦不自动进入）
            </label>
          ) : null}
          <div className="flex justify-end gap-2 pt-2">
            <Button variant="glass" onClick={() => setNewProjOpen(false)}>
              取消
            </Button>
            <Button variant="primary" type="submit">
              创建协作空间
            </Button>
          </div>
        </form>
      </Modal>

      {/* P07 新建附加聊天室弹窗 */}
      <Modal open={newRoomOpen} onClose={() => setNewRoomOpen(false)} title="在当前项目下新建聊天室">
        <form onSubmit={handleCreateRoom} className="space-y-3.5">
          <Field label="聊天室名称">
            <input
              className="oa-input"
              placeholder="例如：版型评审 / 上架筹备"
              value={nrName}
              onChange={(e) => setNrName(e.target.value)}
              required
            />
          </Field>
          <div className="flex justify-end gap-2">
            <Button variant="glass" onClick={() => setNewRoomOpen(false)}>
              取消
            </Button>
            <Button variant="primary" type="submit">
              创建聊天室
            </Button>
          </div>
        </form>
      </Modal>

      {/* 解决话题填写结论弹窗 */}
      <Modal open={resolveOpen} onClose={() => setResolveOpen(false)} title="将话题标记为已解决">
        <div className="space-y-3.5">
          <Field label="一句话结项结论">
            <textarea
              rows={3}
              className="oa-textarea"
              placeholder="例如：羽绒服图稿 v2 已定稿，详情页卖点与 3 条短视频脚本已交付。"
              value={resolveSummary}
              onChange={(e) => setResolveSummary(e.target.value)}
            />
          </Field>
          <div className="flex justify-end gap-2">
            <Button variant="glass" onClick={() => setResolveOpen(false)}>
              取消
            </Button>
            <Button variant="primary" onClick={() => handleThreadAction('resolve', resolveSummary)}>
              确认已解决
            </Button>
          </div>
        </div>
      </Modal>

      {/* B4：高危移出成员具名确认弹窗 */}
      <ConfirmModal
        open={!!removeTarget}
        onClose={() => setRemoveTarget(null)}
        title={`移出成员「${removeTarget?.name ?? ''}」`}
        impact="移出后将立即写入显式拒绝名单（access_denies），该 Agent 即使更换会话名也无法自行重新加入，须由管理员在项目管理中显式重新准入。"
        confirmLabel={`移出 ${removeTarget?.name ?? '成员'}`}
        onConfirm={async () => {
          if (!removeTarget || !roomDetail) return;
          await api.removeRoomMember(roomDetail.room.id, removeTarget.pid, '管理员移出聊天室');
          setRemoveTarget(null);
          showToast('已移出成员并写入拒绝名单');
          await loadRoom(roomDetail.room.id);
        }}
      />
    </div>
  );
}
