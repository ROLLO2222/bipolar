/**
 * 实时协作流转看板（第一版亮点视图 · 阶段链路 & 圆环轨道双视图）：
 * - 默认「仅本话题参与节点」过滤掉与当前话题无关的离线幽灵会话，画布干净聚焦；一键可切「全部成员」；
 * - 支持「流转链路（左→右步骤泳道，带 1/2/3/4 序号徽章）」与「圆环拓扑（响应容器宽屏自适应，总大脑/发起人居中枢）」双视图一键切换；
 * - 支持话题下拉切换（如 t3 / t2 / t1），宽敞 208×96 卡片零截断标题 + 单行最新进展预览；
 * - 100% 由第一版真实房间成员、在线态、话题消息与 @ 收件关系、Guard 连续额度与 SSE 驱动；
 * - 完整保留零剧透渐进回放（Codex #10）与同 Agent 多会话唯一坐标（Codex #6）。
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowRight,
  Command,
  Cpu,
  Eye,
  Focus,
  GitBranch,
  MessageSquareText,
  Orbit,
  Pause,
  Play,
  UserCheck,
  Users,
} from 'lucide-react';
import type { FlowBoardDto, FlowNodeDto, OverviewDto } from '../../../src/shared/api.js';
import { PRESENCE_LABEL } from '../../../src/shared/agent.js';
import { api, ApiError } from '../api.js';
import { formatTime } from '../util.js';
import { Button, Chip, Drawer, EmptyState, ErrorBanner, SegmentedControl, useToast } from '../components/ui/index.js';

function statusTone(status: FlowNodeDto['status']) {
  switch (status) {
    case 'working':
      return 'brand' as const;
    case 'review':
      return 'warn' as const;
    case 'done':
      return 'ok' as const;
    case 'paused':
      return 'danger' as const;
    default:
      return 'neutral' as const;
  }
}

function statusDotColor(status: FlowNodeDto['status']) {
  switch (status) {
    case 'working':
      return 'var(--oa-brand)';
    case 'review':
      return 'var(--oa-warn)';
    case 'done':
      return 'var(--oa-ok)';
    case 'paused':
      return 'var(--oa-danger)';
    default:
      return 'var(--oa-text-3)';
  }
}

function shortEdgeLabel(raw: string): string {
  if (raw.includes('转派')) return '实名转派';
  if (raw.includes('待回复') || raw.includes('点名')) return '点名接力';
  if (raw.includes('协同') || raw.includes('进展')) return '协同回报';
  if (raw.includes('待协作')) return '已授权';
  return raw.length > 5 ? `${raw.slice(0, 4)}…` : raw;
}

/** 拆分「设计助手 (codex-design)」为主标题 + 会话子标签，避免标题被截断成 code... */
function splitNodeTitle(title: string): { main: string; subTag: string | null } {
  const m = /^(.+?)\s*\(([^()]+)\)$/.exec(title);
  if (m) return { main: m[1].trim(), subTag: m[2].trim() };
  return { main: title, subTag: null };
}

/** 射线与外扩矩形边界求交点，保证任意角度箭头精确切入卡片外沿 */
function rectAnchor(
  cx: number,
  cy: number,
  w: number,
  h: number,
  tx: number,
  ty: number,
  pad = 7,
): { x: number; y: number } {
  const dx = tx - cx;
  const dy = ty - cy;
  if (Math.abs(dx) < 0.001 && Math.abs(dy) < 0.001) return { x: cx, y: cy };
  const hw = w / 2 + pad;
  const hh = h / 2 + pad;
  const scaleX = Math.abs(dx) > 0.001 ? hw / Math.abs(dx) : Number.POSITIVE_INFINITY;
  const scaleY = Math.abs(dy) > 0.001 ? hh / Math.abs(dy) : Number.POSITIVE_INFINITY;
  const t = Math.min(scaleX, scaleY);
  return { x: cx + dx * t, y: cy + dy * t };
}

interface PlacedNode {
  x: number;
  y: number;
  cx: number;
  cy: number;
  w: number;
  h: number;
  isHub: boolean;
  col: number;
}

export function FlowBoard({
  overview,
  projectId,
  roomId,
  refreshTick,
  onSelectProject,
  onJumpToChat,
}: {
  overview: OverviewDto | null;
  projectId: number | null;
  roomId?: number;
  refreshTick: number;
  onSelectProject?: (pid: number) => void;
  onJumpToChat: (projectId: number, roomId: number, threadId?: number | null) => void;
}) {
  const { showToast } = useToast();
  const projects = overview?.projects ?? [];
  const activeProjectId = projectId ?? projects[0]?.id ?? null;

  const [board, setBoard] = useState<FlowBoardDto | null>(null);
  const [selectedThreadId, setSelectedThreadId] = useState<number | undefined>(undefined);
  const [error, setError] = useState('');
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);

  const [layoutMode, setLayoutMode] = useState<'flow' | 'ring'>('flow');
  const [activeOnly, setActiveOnly] = useState(true);
  const [mode, setMode] = useState<'live' | 'replay'>('live');
  const [replayStep, setReplayStep] = useState(0);
  const [replaying, setReplaying] = useState(false);
  const [focusOnly, setFocusOnly] = useState(false);

  // 响应容器尺寸，动态拉伸画布间距避免大屏缩成一团或小屏裁切
  const canvasWrapRef = useRef<HTMLDivElement>(null);
  const [wrapSize, setWrapSize] = useState<{ w: number; h: number }>({ w: 920, h: 520 });

  useEffect(() => {
    const el = canvasWrapRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (rect && rect.width > 0 && rect.height > 0) {
        setWrapSize({ w: Math.floor(rect.width), h: Math.floor(rect.height) });
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const boardReqSeqRef = useRef(0);
  const activeQueryKeyRef = useRef('');

  // 切换项目或房间时重置显式话题选择
  useEffect(() => {
    setSelectedThreadId(undefined);
  }, [activeProjectId, roomId]);

  const load = async () => {
    if (!activeProjectId) {
      boardReqSeqRef.current += 1;
      activeQueryKeyRef.current = '';
      setBoard(null);
      return;
    }
    const queryKey = `${activeProjectId}:${roomId ?? ''}:${selectedThreadId ?? ''}`;
    activeQueryKeyRef.current = queryKey;
    const seq = ++boardReqSeqRef.current;
    setError('');
    try {
      const data = await api.flowBoard(activeProjectId, roomId, selectedThreadId);
      // 丢弃快速切换项目/房间/话题后迟到的旧响应（Codex R3）
      if (seq !== boardReqSeqRef.current || activeQueryKeyRef.current !== queryKey) return;
      setBoard(data);
      setSelectedNodeId((prev) => (prev && data.nodes.some((n) => n.id === prev) ? prev : data.nodes[0]?.id ?? null));
    } catch (e) {
      if (seq !== boardReqSeqRef.current || activeQueryKeyRef.current !== queryKey) return;
      setError(e instanceof ApiError ? e.message : '加载实时流转看板失败。');
    }
  };

  useEffect(() => {
    void load();
  }, [activeProjectId, roomId, selectedThreadId, refreshTick]);

  // 渐进回放定时器（Codex #10）
  useEffect(() => {
    if (!replaying || !board) return;
    const maxSteps = Math.max(board.timeline.length, 1);
    if (replayStep >= maxSteps) {
      setReplaying(false);
      return;
    }
    const t = setTimeout(() => setReplayStep((s) => s + 1), 950);
    return () => clearTimeout(t);
  }, [replaying, replayStep, board]);

  const startReplay = () => {
    setMode('replay');
    setReplayStep(1);
    setReplaying(true);
    setFocusOnly(false);
  };

  // 计算本话题真实参与的节点 ID 集合（用于「仅本话题参与」过滤掉无关离线幽灵会话）
  const participatingIds = useMemo(() => {
    const ids = new Set<string>();
    if (!board) return ids;
    for (const ev of board.timeline) {
      if (ev.fromNodeId) ids.add(ev.fromNodeId);
      for (const tid of ev.toNodeIds) ids.add(tid);
    }
    for (const e of board.edges) {
      if (e.state !== 'idle') {
        ids.add(e.fromNodeId);
        ids.add(e.toNodeId);
      }
    }
    return ids;
  }, [board]);

  // 按当前模式与过滤条件计算可见节点、边、时间线与每条边的顺序号
  const replayView = useMemo(() => {
    if (!board) {
      return {
        visibleNodes: [] as FlowNodeDto[],
        visibleEdges: [] as (FlowBoardDto['edges'][number] & { stepNum: number | null })[],
        visibleTimeline: [] as FlowBoardDto['timeline'],
      };
    }

    if (mode === 'live' || board.timeline.length === 0) {
      const useFiltered = activeOnly && participatingIds.size > 0;
      const visibleNodes = useFiltered ? board.nodes.filter((n) => participatingIds.has(n.id)) : board.nodes;
      const visSet = new Set(visibleNodes.map((n) => n.id));

      // 为每条边匹配它在时间线里首次出现的步骤序号（1, 2, 3...）
      const edgeStepMap = new Map<string, number>();
      let stepIdx = 0;
      for (const ev of board.timeline) {
        if (!ev.fromNodeId || ev.toNodeIds.length === 0) continue;
        stepIdx += 1;
        for (const tid of ev.toNodeIds) {
          const key = `${ev.fromNodeId}->${tid}`;
          if (!edgeStepMap.has(key)) edgeStepMap.set(key, stepIdx);
        }
      }

      const visibleEdges = board.edges
        .filter((e) => visSet.has(e.fromNodeId) && visSet.has(e.toNodeId))
        .map((e) => ({ ...e, stepNum: edgeStepMap.get(e.id) ?? null }));

      return { visibleNodes, visibleEdges, visibleTimeline: board.timeline };
    }

    // 回放模式：按当前切片严格推导节点状态与最新消息（Codex #10 零剧透）
    const slice = board.timeline.slice(0, Math.max(1, Math.min(board.timeline.length, replayStep)));
    const revealedNodeIds = new Set<string>();
    const revealedEdgeMap = new Map<string, FlowBoardDto['edges'][number] & { stepNum: number | null }>();
    const lastSentByNode = new Map<string, FlowBoardDto['timeline'][number]>();
    const lastEv = slice[slice.length - 1];

    let stepIdx = 0;
    for (const ev of slice) {
      if (ev.fromNodeId) {
        revealedNodeIds.add(ev.fromNodeId);
        lastSentByNode.set(ev.fromNodeId, ev);
      }
      if (ev.fromNodeId && ev.toNodeIds.length > 0) stepIdx += 1;
      for (const tid of ev.toNodeIds) {
        revealedNodeIds.add(tid);
        if (ev.fromNodeId) {
          const key = `${ev.fromNodeId}->${tid}`;
          const existingEdge = board.edges.find((e) => e.id === key);
          revealedEdgeMap.set(key, {
            id: key,
            fromNodeId: ev.fromNodeId,
            toNodeId: tid,
            label: existingEdge?.label ?? (ev.actorKind === 'user' ? '实名转派' : '点名接力'),
            state: ev.id === lastEv.id ? 'active' : 'done',
            threadId: ev.threadId,
            lastMessageAt: ev.ts,
            stepNum: stepIdx,
          });
        }
      }
    }

    const baseVisible =
      revealedNodeIds.size > 0 ? board.nodes.filter((n) => revealedNodeIds.has(n.id)) : board.nodes.slice(0, 1);

    const visibleNodes: FlowNodeDto[] = baseVisible.map((node) => {
      const sentEv = lastSentByNode.get(node.id) ?? null;
      const isCurrentSender = lastEv.fromNodeId === node.id;
      const isCurrentReceiver = lastEv.toNodeIds.includes(node.id);
      let status: FlowNodeDto['status'] = 'waiting';
      let statusLabel = '等待中';
      let currentSummary = '尚未轮到此节点处理';
      if (isCurrentSender) {
        status = lastEv.actorKind === 'user' ? 'done' : 'working';
        statusLabel = lastEv.actorKind === 'user' ? '实名确认' : '当前发送';
        currentSummary = lastEv.summary;
      } else if (isCurrentReceiver) {
        status = 'review';
        statusLabel = '收到点名';
        currentSummary = `收到「${lastEv.actorName}」传递，准备处理`;
      } else if (sentEv) {
        status = 'done';
        statusLabel = node.id.startsWith('user-') ? '实名确认' : '已响应';
        currentSummary = '已在本阶段完成发言与协同';
      }
      return {
        ...node,
        status,
        statusLabel,
        currentSummary,
        latestMessage: sentEv ? sentEv.summary : null,
        latestMessageAt: sentEv ? sentEv.ts : null,
      };
    });

    return {
      visibleNodes,
      visibleEdges: [...revealedEdgeMap.values()],
      visibleTimeline: slice,
    };
  }, [board, mode, replayStep, activeOnly, participatingIds]);

  // 布局引擎：同时支持「阶段流转链路（左→右）」与「宽屏自适应圆环拓扑」，确保 100% 清晰无缩团
  const layout = useMemo(() => {
    const shown = replayView.visibleNodes;
    const positions = new Map<string, PlacedNode>();
    const stageHeaders: { col: number; x: number; label: string }[] = [];

    const availW = Math.max(680, wrapSize.w - 36);
    const availH = Math.max(380, wrapSize.h - 40);

    if (shown.length === 0) {
      return { width: availW, height: availH, cx: availW / 2, cy: availH / 2, rx: 0, ry: 0, showOrbit: false, positions, stageHeaders };
    }

    // 记录每个节点在时间线首次出现的顺序
    const firstSeenOrder = new Map<string, number>();
    let seenIdx = 0;
    for (const ev of board?.timeline ?? []) {
      if (ev.fromNodeId && !firstSeenOrder.has(ev.fromNodeId)) firstSeenOrder.set(ev.fromNodeId, seenIdx++);
      for (const tid of ev.toNodeIds) {
        if (!firstSeenOrder.has(tid)) firstSeenOrder.set(tid, seenIdx++);
      }
    }

    // ==================== 模式 1：阶段流转链路（默认，左→右清晰泳道） ====================
    if (layoutMode === 'flow') {
      const cardW = 214;
      const cardH = 98;

      // 按时间线与连线计算每个节点的阶段深度 col（0=发起 -> 1=首轮执行 -> 2=确认/中转 -> 3=并行下游）
      const colOf = new Map<string, number>();
      const timeline = board?.timeline ?? [];
      const firstSenderId = timeline.find((e) => e.fromNodeId)?.fromNodeId ?? null;

      // 若有总大脑且参与了，或有首条发起人，固定在 col 0
      const brains = shown.filter((n) => n.isBrain);
      if (brains.length > 0 && (!firstSenderId || brains.some((b) => b.id === firstSenderId))) {
        brains.forEach((b) => colOf.set(b.id, 0));
      } else if (firstSenderId && shown.some((n) => n.id === firstSenderId)) {
        colOf.set(firstSenderId, 0);
      }

      // 沿时间线事件顺序递增分配阶段列（遇到新节点放到 senderCol + 1，同一次点名多个目标自动并列同一列！）
      for (const ev of timeline) {
        const fromId = ev.fromNodeId;
        if (fromId && shown.some((n) => n.id === fromId) && !colOf.has(fromId)) {
          // 实名员工插话若此前未出现，放在当前最大列 + 1（形成清晰的「人工确认」阶段列）
          const maxC = colOf.size > 0 ? Math.max(...colOf.values()) : -1;
          colOf.set(fromId, maxC + 1);
        }
        const senderCol = fromId !== null && colOf.has(fromId) ? colOf.get(fromId)! : 0;
        for (const tid of ev.toNodeIds) {
          if (shown.some((n) => n.id === tid) && !colOf.has(tid)) {
            colOf.set(tid, senderCol + 1);
          }
        }
      }

      // 兜底：尚未分列的节点（如展示全部成员时的离线/待接入节点）归入尾列，避免重叠
      const maxAssigned = colOf.size > 0 ? Math.max(...colOf.values()) : 0;
      const unplaced = shown.filter((n) => !colOf.has(n.id));
      if (unplaced.length > 0) {
        const tailCol = colOf.size > 0 ? maxAssigned + 1 : 0;
        unplaced.forEach((n) => colOf.set(n.id, tailCol));
      }

      // 压缩列号为连续 0..K-1
      const uniqueCols = [...new Set(colOf.values())].sort((a, b) => a - b);
      const colGroups: FlowNodeDto[][] = uniqueCols.map((c) =>
        shown
          .filter((n) => colOf.get(n.id) === c)
          .sort((a, b) => (firstSeenOrder.get(a.id) ?? 999) - (firstSeenOrder.get(b.id) ?? 999)),
      );

      const numCols = colGroups.length;
      const maxRows = Math.max(1, ...colGroups.map((g) => g.length));
      // 充分利用可用宽屏空间，同时限制最大列间距保持视觉紧凑优雅
      const idealGapX = numCols > 1 ? Math.min(115, Math.max(66, Math.floor((availW - numCols * cardW - 64) / (numCols - 1)))) : 0;
      const colStep = cardW + idealGapX;
      const rowGap = maxRows >= 4 ? 18 : 28;
      const rowStep = cardH + rowGap;

      const contentW = numCols * cardW + Math.max(0, numCols - 1) * idealGapX;
      const width = Math.max(availW, contentW + 64);
      const headerTop = 44;
      const contentH = maxRows * cardH + Math.max(0, maxRows - 1) * rowGap;
      const height = Math.max(availH, headerTop + contentH + 48);

      const startX = Math.max(32, Math.round((width - contentW) / 2));

      const stageNames = (colIdx: number, nodesInCol: FlowNodeDto[]): string => {
        if (colIdx === 0) return '01 · 任务发起';
        if (nodesInCol.every((n) => n.status === 'offline' || n.status === 'waiting')) return `0${colIdx + 1} · 待命/未参与`;
        if (nodesInCol.every((n) => n.id.startsWith('user-'))) return `0${colIdx + 1} · 员工实名确认`;
        if (nodesInCol.length >= 2) return `0${colIdx + 1} · 并行协同接力`;
        return `0${colIdx + 1} · 部门执行`;
      };

      colGroups.forEach((group, cIdx) => {
        const x = startX + cIdx * colStep;
        stageHeaders.push({ col: cIdx, x: x + cardW / 2, label: stageNames(cIdx, group) });
        const groupH = group.length * cardH + Math.max(0, group.length - 1) * rowGap;
        const startY = headerTop + Math.max(16, Math.round((height - headerTop - 24 - groupH) / 2));
        group.forEach((node, rIdx) => {
          const y = startY + rIdx * rowStep;
          positions.set(node.id, {
            x,
            y,
            cx: x + cardW / 2,
            cy: y + cardH / 2,
            w: cardW,
            h: cardH,
            isHub: cIdx === 0,
            col: cIdx,
          });
        });
      });

      return { width, height, cx: width / 2, cy: height / 2, rx: 0, ry: 0, showOrbit: false, positions, stageHeaders };
    }

    // ==================== 模式 2：宽屏自适应圆环拓扑 ====================
    const cardW = 198;
    const cardH = 88;
    const hubW = 204;
    const hubH = 92;

    // 智能选中心枢纽：优先活跃总大脑；若总大脑不在当前视图，且有 >=4 个节点，则选话题发起人居中枢，平衡圆环！
    const brains = shown.filter((n) => n.isBrain);
    const firstSenderId = (board?.timeline ?? []).find((e) => e.fromNodeId)?.fromNodeId ?? null;
    const hubs =
      brains.length > 0
        ? brains
        : shown.length >= 4 && firstSenderId && shown.some((n) => n.id === firstSenderId)
          ? shown.filter((n) => n.id === firstSenderId)
          : [];
    const hubIdSet = new Set(hubs.map((h) => h.id));
    const outerNodes = shown
      .filter((n) => !hubIdSet.has(n.id))
      .sort((a, b) => (firstSeenOrder.get(a.id) ?? 999) - (firstSeenOrder.get(b.id) ?? 999));

    const nOuter = outerNodes.length;

    if (hubs.length > 0 && nOuter > 0) {
      // 响应容器宽高自适应设定椭圆半径：大屏充分舒展（100% 不缩水），节点多时平滑扩张防碰卡
      const maxFitRx = Math.max(255, Math.floor((availW - cardW - 60) / 2));
      const maxFitRy = Math.max(165, Math.floor((availH - cardH - 52) / 2));
      const minPerimeterRx = Math.ceil((nOuter * (cardW + 30)) / (2 * Math.PI));
      const rx = nOuter <= 4 ? Math.min(340, maxFitRx) : Math.max(Math.min(380, maxFitRx), Math.min(440, minPerimeterRx));
      const ry = nOuter <= 4 ? Math.min(205, maxFitRy) : Math.max(Math.min(245, maxFitRy), Math.min(310, Math.round(rx * 0.66)));
      const hubExtraH = Math.max(0, (hubs.length - 1) * (hubH + 20));
      const effRy = Math.max(ry, Math.round(hubExtraH / 2 + hubH + 62));

      const width = Math.max(availW, (rx + cardW / 2 + 32) * 2);
      const height = Math.max(availH, (effRy + cardH / 2 + 28) * 2);
      const cx = Math.round(width / 2);
      const cy = Math.round(height / 2);

      const totalHubH = hubs.length * hubH + Math.max(0, hubs.length - 1) * 18;
      const hubStartY = cy - totalHubH / 2;
      hubs.forEach((h, i) => {
        const x = Math.round(cx - hubW / 2);
        const y = Math.round(hubStartY + i * (hubH + 18));
        positions.set(h.id, { x, y, cx: x + hubW / 2, cy: y + hubH / 2, w: hubW, h: hubH, isHub: true, col: 0 });
      });

      const startAngle = nOuter === 1 ? 0 : nOuter === 2 ? Math.PI : nOuter === 4 ? (-3 * Math.PI) / 4 : -Math.PI / 2;
      outerNodes.forEach((node, idx) => {
        const angle = nOuter === 2 ? (idx === 0 ? Math.PI : 0) : startAngle + (2 * Math.PI * idx) / nOuter;
        const ncx = Math.round(cx + rx * Math.cos(angle));
        const ncy = Math.round(cy + effRy * Math.sin(angle));
        positions.set(node.id, {
          x: Math.round(ncx - cardW / 2),
          y: Math.round(ncy - cardH / 2),
          cx: ncx,
          cy: ncy,
          w: cardW,
          h: cardH,
          isHub: false,
          col: idx + 1,
        });
      });

      return { width, height, cx, cy, rx, ry: effRy, showOrbit: nOuter >= 2, positions, stageHeaders };
    }

    // 纯圆环排列（无中心枢纽）
    const count = shown.length;
    if (count === 1) {
      const cx = Math.round(availW / 2);
      const cy = Math.round(availH / 2);
      const n = shown[0];
      positions.set(n.id, { x: cx - hubW / 2, y: cy - hubH / 2, cx, cy, w: hubW, h: hubH, isHub: true, col: 0 });
      return { width: availW, height: availH, cx, cy, rx: 0, ry: 0, showOrbit: false, positions, stageHeaders };
    }

    const rx = Math.min(340, Math.max(210, Math.floor((availW - cardW - 60) / 2)));
    const ry = Math.min(210, Math.max(150, Math.floor((availH - cardH - 52) / 2)));
    const width = Math.max(availW, (rx + cardW / 2 + 32) * 2);
    const height = Math.max(availH, (ry + cardH / 2 + 28) * 2);
    const cx = Math.round(width / 2);
    const cy = Math.round(height / 2);
    const startAngle = count === 4 ? (-3 * Math.PI) / 4 : -Math.PI / 2;
    shown.forEach((n, idx) => {
      const angle = startAngle + (2 * Math.PI * idx) / count;
      const ncx = Math.round(cx + rx * Math.cos(angle));
      const ncy = Math.round(cy + ry * Math.sin(angle));
      positions.set(n.id, { x: Math.round(ncx - cardW / 2), y: Math.round(ncy - cardH / 2), cx: ncx, cy: ncy, w: cardW, h: cardH, isHub: false, col: idx });
    });
    return { width, height, cx, cy, rx, ry, showOrbit: count >= 3, positions, stageHeaders };
  }, [replayView.visibleNodes, board?.timeline, layoutMode, wrapSize]);

  // 仅当内容真正超出视口时才轻微缩放，常规 5 节点永远保持 100% 锐利比例
  const fitScale = useMemo(() => {
    const availW = Math.max(360, wrapSize.w - 16);
    const availH = Math.max(280, wrapSize.h - 16);
    const s = Math.min(1, availW / layout.width, availH / layout.height);
    return Math.max(0.72, Number(s.toFixed(3)));
  }, [wrapSize, layout.width, layout.height]);

  // 回放模式下严禁回退到未经切片的 board.nodes，彻底杜绝先选后续节点再回放第 1 步泄露终态（Codex R3 High）
  const selectedNode = useMemo(() => {
    if (mode === 'replay') {
      return replayView.visibleNodes.find((n) => n.id === selectedNodeId) ?? replayView.visibleNodes[0] ?? null;
    }
    return (
      replayView.visibleNodes.find((n) => n.id === selectedNodeId) ??
      replayView.visibleNodes[0] ??
      board?.nodes.find((n) => n.id === selectedNodeId) ??
      board?.nodes[0] ??
      null
    );
  }, [mode, replayView.visibleNodes, board, selectedNodeId]);

  // 切入回放模式且原选中节点在当前步尚不可见时，自动落焦到当前步首个可见节点
  useEffect(() => {
    if (mode !== 'replay') return;
    if (selectedNodeId && !replayView.visibleNodes.some((n) => n.id === selectedNodeId)) {
      setSelectedNodeId(replayView.visibleNodes[0]?.id ?? null);
    }
  }, [mode, replayView.visibleNodes, selectedNodeId]);

  const activeFocusId = hoveredNodeId ?? (focusOnly ? selectedNode?.id ?? null : null);

  // 计算每条连线的平滑路径、方向箭头与步骤编号徽章
  const renderedEdges = useMemo(() => {
    const edgeSet = new Set(replayView.visibleEdges.map((e) => `${e.fromNodeId}->${e.toNodeId}`));
    const hubCenter = { x: layout.cx, y: layout.cy };

    return replayView.visibleEdges
      .map((edge) => {
        const from = layout.positions.get(edge.fromNodeId);
        const to = layout.positions.get(edge.toNodeId);
        if (!from || !to) return null;

        const hasReverse = edgeSet.has(`${edge.toNodeId}->${edge.fromNodeId}`);
        let d = '';
        let lx = 0;
        let ly = 0;

        if (layoutMode === 'flow') {
          const sameCol = from.col === to.col;
          const isBack = to.col < from.col;
          if (sameCol) {
            // 同列并行节点横向通信（如运营 ↔ 视频）：从卡片右侧优雅拱出连接，绝不穿透卡片
            const goDown = to.cy > from.cy;
            const side = hasReverse && !goDown ? -1 : 1;
            const x1 = side > 0 ? from.x + from.w + 6 : from.x - 6;
            const y1 = from.cy + (goDown ? 10 : -10);
            const x2 = side > 0 ? to.x + to.w + 9 : to.x - 9;
            const y2 = to.cy + (goDown ? -10 : 10);
            const bulge = side * 46;
            const cx1 = x1 + bulge;
            const cyMid = (y1 + y2) / 2;
            d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} Q ${cx1.toFixed(1)} ${cyMid.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;
            lx = 0.25 * x1 + 0.5 * cx1 + 0.25 * x2;
            ly = cyMid;
          } else if (isBack) {
            // 反向汇报边：走下方平滑弧线返回，与正向边彻底分离
            const x1 = from.cx;
            const y1 = from.y + from.h + 6;
            const x2 = to.cx;
            const y2 = to.y + to.h + 9;
            const ctrlX = (x1 + x2) / 2;
            const ctrlY = Math.max(y1, y2) + 52;
            d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} Q ${ctrlX.toFixed(1)} ${ctrlY.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;
            lx = ctrlX;
            ly = 0.25 * y1 + 0.5 * ctrlY + 0.25 * y2;
          } else {
            // 正向跨列流转：经典丝滑 S 形三次贝塞尔光纤
            const x1 = from.x + from.w + 5;
            const y1 = from.cy;
            const x2 = to.x - 9;
            const y2 = to.cy;
            const dx = Math.max(40, (x2 - x1) * 0.48);
            d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${(x1 + dx).toFixed(1)} ${y1.toFixed(1)}, ${(x2 - dx).toFixed(1)} ${y2.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;
            lx = (x1 + x2) / 2;
            ly = (y1 + y2) / 2;
          }
        } else {
          // 圆环模式：精确矩形边界锚定 + 双向分离 + 中心枢纽自动绕行
          const bothOuter = !from.isHub && !to.isHub;
          const dx = to.cx - from.cx;
          const dy = to.cy - from.cy;
          const dist = Math.hypot(dx, dy) || 1;
          const nx = -dy / dist;
          const ny = dx / dist;
          const midX = (from.cx + to.cx) / 2;
          const midY = (from.cy + to.cy) / 2;

          let bend = 0;
          if (hasReverse) {
            bend = 34;
          } else if (bothOuter) {
            const distToHub = Math.hypot(midX - hubCenter.x, midY - hubCenter.y);
            const outDot = (midX - hubCenter.x) * nx + (midY - hubCenter.y) * ny;
            const outwardSign = outDot >= 0 ? 1 : -1;
            bend = distToHub < 105 ? outwardSign * 245 : outwardSign * 26;
          } else {
            bend = 12;
          }

          const ctrlX = midX + nx * bend;
          const ctrlY = midY + ny * bend;
          const start = rectAnchor(from.cx, from.cy, from.w, from.h, ctrlX, ctrlY, 6);
          const end = rectAnchor(to.cx, to.cy, to.w, to.h, ctrlX, ctrlY, 9);
          d = `M ${start.x.toFixed(1)} ${start.y.toFixed(1)} Q ${ctrlX.toFixed(1)} ${ctrlY.toFixed(1)}, ${end.x.toFixed(1)} ${end.y.toFixed(1)}`;
          lx = 0.25 * start.x + 0.5 * ctrlX + 0.25 * end.x;
          ly = 0.25 * start.y + 0.5 * ctrlY + 0.25 * end.y;
        }

        const connectedToFocus =
          activeFocusId !== null && (edge.fromNodeId === activeFocusId || edge.toNodeId === activeFocusId);
        const isDimmed = activeFocusId !== null && !connectedToFocus;
        const isHidden = focusOnly && isDimmed;
        const showFullPill = !isDimmed && (edge.state === 'active' || connectedToFocus || (layoutMode === 'flow' && replayView.visibleEdges.length <= 6));

        return {
          edge,
          d,
          lx,
          ly,
          label: shortEdgeLabel(edge.label),
          isDimmed,
          isHidden,
          connectedToFocus,
          showFullPill,
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null && !x.isHidden);
  }, [replayView.visibleEdges, layout, layoutMode, activeFocusId, focusOnly]);

  const handleToggleMute = async (node: FlowNodeDto) => {
    if (!node.participantId) return;
    try {
      await api.muteParticipant(node.participantId, !node.muted);
      showToast(node.muted ? `已解除 ${node.title} 禁言` : `已暂停/禁言 ${node.title}`);
      await load();
    } catch (e) {
      showToast(e instanceof ApiError ? e.message : '操作失败');
    }
  };

  if (projects.length === 0) {
    return (
      <EmptyState
        title="暂无可查看的协作空间"
        description="由老板或总大脑创建跨部门协作项目并授权后，即可在此实时追踪各部门 Agent 的协同流转。"
      />
    );
  }

  const renderInspector = (node: FlowNodeDto) => {
    const activeEdges = replayView.visibleEdges;
    const incoming = activeEdges.filter((e) => e.toNodeId === node.id);
    const outgoing = activeEdges.filter((e) => e.fromNodeId === node.id);
    const nameOf = (nid: string) =>
      replayView.visibleNodes.find((x) => x.id === nid)?.title ?? board?.nodes.find((x) => x.id === nid)?.title ?? nid;

    return (
      <div className="flex flex-col h-full justify-between gap-4">
        <div className="space-y-3.5">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="font-bold text-[15px] leading-snug">{node.title}</div>
              <div className="text-[12px] mt-0.5" style={{ color: 'var(--oa-text-3)' }}>
                {node.departmentName} · 归属：{node.ownerDisplayName}
              </div>
            </div>
            <Chip tone={statusTone(node.status)}>{node.statusLabel}</Chip>
          </div>

          <div className="flex flex-wrap gap-1.5">
            <Chip tone={node.isBrain ? 'brain' : node.id.startsWith('user-') ? 'brand' : 'agent'}>
              {node.isBrain ? '总大脑枢纽' : node.id.startsWith('user-') ? '实名员工' : '岗位 Agent'}
            </Chip>
            <Chip tone={node.presence === 'listening' ? 'ok' : 'neutral'}>在线态：{PRESENCE_LABEL[node.presence]}</Chip>
            {!node.id.startsWith('user-') ? (
              <Chip tone="neutral" className="tabular-nums">
                Guard 连续 {node.streakUsed}/{node.streakLimit}
              </Chip>
            ) : null}
          </div>

          <div className="rounded-[12px] p-3 space-y-1" style={{ background: 'var(--oa-surface-soft)' }}>
            <div className="text-[11.5px] font-semibold" style={{ color: 'var(--oa-text-3)' }}>
              当前状态与职责
            </div>
            <div className="text-[13px] font-medium">{node.currentSummary}</div>
            <div className="text-[12px]" style={{ color: 'var(--oa-text-2)' }}>
              基础职责：{node.dutySummary}
            </div>
          </div>

          {node.latestMessage ? (
            <div className="rounded-[12px] p-3 space-y-1" style={{ background: 'var(--oa-surface-soft)' }}>
              <div className="flex items-center justify-between text-[11.5px]" style={{ color: 'var(--oa-text-3)' }}>
                <span className="font-semibold">最新传递内容</span>
                <span className="tabular-nums">{formatTime(node.latestMessageAt)}</span>
              </div>
              <div className="text-[12.5px] leading-relaxed">{node.latestMessage}</div>
            </div>
          ) : null}

          <div className="grid grid-cols-2 gap-2 text-[12px]">
            <div className="rounded-[10px] p-2.5" style={{ background: 'var(--oa-surface-soft)' }}>
              <div style={{ color: 'var(--oa-text-3)' }}>上游来源 ({incoming.length})</div>
              <div className="font-semibold mt-1 leading-snug">
                {incoming.length ? incoming.map((e) => nameOf(e.fromNodeId)).join('、') : '起点 / 老板发起'}
              </div>
            </div>
            <div className="rounded-[10px] p-2.5" style={{ background: 'var(--oa-surface-soft)' }}>
              <div style={{ color: 'var(--oa-text-3)' }}>传递去向 ({outgoing.length})</div>
              <div className="font-semibold mt-1 leading-snug">
                {outgoing.length ? outgoing.map((e) => nameOf(e.toNodeId)).join('、') : '等待下游接力'}
              </div>
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2 pt-3" style={{ borderTop: '1px solid var(--oa-hairline)' }}>
          {board?.project.canManage && node.participantId ? (
            <Button variant="danger-glass" size="sm" pill onClick={() => handleToggleMute(node)}>
              <Pause size={13} strokeWidth={2} />
              <span>{node.muted ? '解除暂停' : '暂停此 Agent'}</span>
            </Button>
          ) : null}
          {board ? (
            <Button
              variant="primary"
              size="sm"
              pill
              onClick={() => onJumpToChat(board.project.id, board.room.id, board.activeThreadId)}
            >
              <MessageSquareText size={13.5} strokeWidth={2} />
              <span>进聊天室实名插话</span>
            </Button>
          ) : null}
        </div>
      </div>
    );
  };

  const totalNodesCount = board?.nodes.length ?? 0;
  const activeNodesCount = participatingIds.size;

  return (
    <div className="h-full flex flex-col gap-3 min-h-0">
      {/* 顶部控制条：项目 / 话题切换 / 布局模式 / 参与节点过滤 / 渐进回放 */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          {onSelectProject && projects.length > 1 ? (
            <select
              className="oa-select !w-auto !h-[34px] !py-0 !text-[12.5px] font-semibold"
              value={activeProjectId ?? ''}
              onChange={(e) => onSelectProject(Number(e.target.value))}
              aria-label="选择协作空间"
            >
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          ) : null}

          {board?.threads && board.threads.length > 1 ? (
            <select
              className="oa-select !w-auto !max-w-[260px] !h-[34px] !py-0 !text-[12.5px]"
              value={board.activeThreadId ?? ''}
              onChange={(e) => {
                setSelectedThreadId(Number(e.target.value));
                setMode('live');
                setReplaying(false);
              }}
              aria-label="切换协作话题"
            >
              {board.threads.map((t) => (
                <option key={t.id} value={t.id}>
                  t{t.id} · {t.title}
                </option>
              ))}
            </select>
          ) : null}

          <SegmentedControl<'flow' | 'ring'>
            value={layoutMode}
            onChange={setLayoutMode}
            options={[
              { value: 'flow', label: '流转链路' },
              { value: 'ring', label: '圆环拓扑' },
            ]}
          />

          <Button
            variant="primary"
            size="sm"
            pill
            onClick={startReplay}
          >
            <Play size={12.5} strokeWidth={2.2} />
            <span>{replaying ? '正在渐进演示…' : '渐进回放流转'}</span>
          </Button>

          {activeNodesCount > 0 && totalNodesCount > activeNodesCount ? (
            <Button
              variant={activeOnly ? 'tonal' : 'glass'}
              size="sm"
              pill
              onClick={() => setActiveOnly((v) => !v)}
              title="默认仅展示本话题真实参与的节点，屏蔽无关离线会话"
            >
              {activeOnly ? <Eye size={13} strokeWidth={1.9} /> : <Users size={13} strokeWidth={1.9} />}
              <span>{activeOnly ? `本话题参与 (${activeNodesCount})` : `全部成员 (${totalNodesCount})`}</span>
            </Button>
          ) : null}

          <Button
            variant={focusOnly ? 'tonal' : 'glass'}
            size="sm"
            pill
            onClick={() => setFocusOnly((v) => !v)}
            title="开启后仅显示当前选中/悬停节点的上下游连线"
          >
            <Focus size={13} strokeWidth={1.9} />
            <span>{focusOnly ? '聚焦当前节点' : '全部联动'}</span>
          </Button>
        </div>

        {/* 图例 */}
        <div className="flex items-center gap-3 text-[12px]" style={{ color: 'var(--oa-text-2)' }}>
          <span className="inline-flex items-center gap-1.5 whitespace-nowrap shrink-0">
            <span className="w-2 h-2 rounded-full" style={{ background: 'var(--oa-brand)' }} />
            执行中
          </span>
          <span className="inline-flex items-center gap-1.5 whitespace-nowrap shrink-0">
            <span className="w-2 h-2 rounded-full" style={{ background: 'var(--oa-warn)' }} />
            待确认
          </span>
          <span className="inline-flex items-center gap-1.5 whitespace-nowrap shrink-0">
            <span className="w-2 h-2 rounded-full" style={{ background: 'var(--oa-ok)' }} />
            已响应
          </span>
          <span className="inline-flex items-center gap-1.5 whitespace-nowrap shrink-0">
            <span className="w-2 h-2 rounded-full" style={{ background: 'var(--oa-text-3)' }} />
            等待中
          </span>
        </div>
      </div>

      {error ? <ErrorBanner message={error} onRetry={load} /> : null}

      {board ? (
        <div className="flex-1 min-h-0 flex gap-4">
          {/* 主拓扑画布 + 底部时间线 */}
          <div className="flex-1 min-w-0 flex flex-col gap-3 min-h-0">
            <div
              ref={canvasWrapRef}
              className="hidden md:flex flex-1 min-h-0 oa-flow-canvas items-center justify-center p-2 relative overflow-hidden"
            >
              {board.nodes.length === 0 ? (
                <EmptyState
                  title="该协作空间尚未有 Agent 接入"
                  description="成员 Agent 调用 MCP join 加入聊天室后，节点与实时传递链路将自动点亮。"
                />
              ) : (
                <>
                  {/* 左上角轻标识：展示当前视图模式与话题 */}
                  <div
                    className="absolute top-3 left-3.5 z-10 inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] pointer-events-none"
                    style={{
                      background: 'var(--oa-glass-card)',
                      border: '1px solid var(--oa-hairline)',
                      color: 'var(--oa-text-2)',
                    }}
                  >
                    {layoutMode === 'flow' ? <GitBranch size={12} strokeWidth={1.9} /> : <Orbit size={12} strokeWidth={1.9} />}
                    <span>
                      {layoutMode === 'flow' ? '阶段流转链路' : '圆环协作拓扑'}
                      {mode === 'replay' ? ` · 回放 ${replayView.visibleTimeline.length}/${board.timeline.length}` : ' · 悬停节点聚焦关系'}
                    </span>
                  </div>

                  {mode === 'replay' ? (
                    <div className="absolute top-3 right-3.5 z-10">
                      <Button
                        variant="glass"
                        size="sm"
                        pill
                        onClick={() => {
                          setMode('live');
                          setReplaying(false);
                        }}
                      >
                        返回实时同步
                      </Button>
                    </div>
                  ) : null}

                  <div
                    className="relative shrink-0"
                    style={{
                      width: layout.width,
                      height: layout.height,
                      transform: fitScale < 0.99 ? `scale(${fitScale})` : undefined,
                      transformOrigin: 'center center',
                    }}
                  >
                    {/* 阶段流转模式：顶部轻盈列头标签 */}
                    {layoutMode === 'flow'
                      ? layout.stageHeaders.map((sh) => (
                          <div
                            key={sh.col}
                            className="absolute top-2.5 -translate-x-1/2 px-2.5 py-0.5 rounded-full text-[11px] font-semibold tracking-wide pointer-events-none whitespace-nowrap"
                            style={{
                              left: sh.x,
                              background: 'var(--oa-surface-soft)',
                              color: 'var(--oa-text-3)',
                              border: '1px solid var(--oa-hairline)',
                            }}
                          >
                            {sh.label}
                          </div>
                        ))
                      : null}

                    {/* SVG 轨道与高对比流转连线层 */}
                    <svg
                      width={layout.width}
                      height={layout.height}
                      className="absolute inset-0 pointer-events-none"
                      style={{ overflow: 'visible' }}
                    >
                      <defs>
                        <linearGradient id="oaFiberGrad" x1="0%" y1="0%" x2="100%" y2="0%">
                          <stop offset="0%" stopColor="var(--oa-brand)" />
                          <stop offset="100%" stopColor="var(--oa-agent)" />
                        </linearGradient>
                        <radialGradient id="oaHubGlow" cx="50%" cy="50%" r="50%">
                          <stop offset="0%" stopColor="var(--oa-brand)" stopOpacity="0.12" />
                          <stop offset="100%" stopColor="var(--oa-brand)" stopOpacity="0" />
                        </radialGradient>
                        <marker
                          id="oaArrowActive"
                          viewBox="0 0 10 10"
                          refX="8.5"
                          refY="5"
                          markerWidth="7"
                          markerHeight="7"
                          orient="auto-start-reverse"
                        >
                          <path d="M 1 1.6 L 8.8 5 L 1 8.4 z" fill="var(--oa-brand)" />
                        </marker>
                        <marker
                          id="oaArrowDone"
                          viewBox="0 0 10 10"
                          refX="8.5"
                          refY="5"
                          markerWidth="6.5"
                          markerHeight="6.5"
                          orient="auto-start-reverse"
                        >
                          <path d="M 1 1.8 L 8.5 5 L 1 8.2 z" fill="var(--oa-brand)" fillOpacity="0.72" />
                        </marker>
                        <marker
                          id="oaArrowDim"
                          viewBox="0 0 10 10"
                          refX="8.5"
                          refY="5"
                          markerWidth="5.5"
                          markerHeight="5.5"
                          orient="auto-start-reverse"
                        >
                          <path d="M 1 2 L 8 5 L 1 8 z" fill="var(--oa-text-3)" fillOpacity="0.4" />
                        </marker>
                      </defs>

                      {layout.showOrbit ? (
                        <g>
                          <circle cx={layout.cx} cy={layout.cy} r={116} fill="url(#oaHubGlow)" />
                          <ellipse
                            cx={layout.cx}
                            cy={layout.cy}
                            rx={layout.rx}
                            ry={layout.ry}
                            fill="none"
                            stroke="var(--oa-stroke)"
                            strokeWidth="1.25"
                            strokeDasharray="4 7"
                            opacity="0.7"
                          />
                        </g>
                      ) : null}

                      {renderedEdges.map(({ edge, d, lx, ly, label, isDimmed, connectedToFocus, showFullPill }) => {
                        const isActive = edge.state === 'active';
                        const isIdle = edge.state === 'idle';
                        const stroke = isDimmed
                          ? 'var(--oa-text-3)'
                          : isIdle
                            ? 'var(--oa-stroke)'
                            : isActive || connectedToFocus
                              ? 'url(#oaFiberGrad)'
                              : 'var(--oa-brand)';
                        const markerEnd = isDimmed
                          ? 'url(#oaArrowDim)'
                          : isActive || connectedToFocus
                            ? 'url(#oaArrowActive)'
                            : 'url(#oaArrowDone)';
                        const stepText = edge.stepNum ? `${edge.stepNum} · ${label}` : label;
                        const pillW = Math.max(54, stepText.length * 9.5 + 16);

                        return (
                          <g key={edge.id} style={{ transition: 'opacity 180ms ease' }} opacity={isDimmed ? 0.16 : 1}>
                            <path
                              d={d}
                              fill="none"
                              stroke={stroke}
                              strokeWidth={isActive || connectedToFocus ? 2.4 : 1.85}
                              strokeOpacity={isDimmed ? 0.45 : isActive || connectedToFocus ? 0.95 : 0.62}
                              markerEnd={markerEnd}
                              className={isActive ? 'oa-fiber-active' : undefined}
                            />
                            {showFullPill ? (
                              <g>
                                <rect
                                  x={lx - pillW / 2}
                                  y={ly - 10}
                                  width={pillW}
                                  height={20}
                                  rx={10}
                                  fill={isActive ? 'var(--oa-ink-pill-bg)' : 'var(--oa-glass-card)'}
                                  stroke={isActive ? 'transparent' : 'var(--oa-stroke)'}
                                  strokeWidth={1}
                                />
                                <text
                                  x={lx}
                                  y={ly + 3.5}
                                  textAnchor="middle"
                                  fontSize="10.5"
                                  fontWeight="600"
                                  fill={isActive ? 'var(--oa-ink-pill-text)' : 'var(--oa-text-2)'}
                                >
                                  {stepText}
                                </text>
                              </g>
                            ) : edge.stepNum && !isDimmed ? (
                              <g>
                                <circle
                                  cx={lx}
                                  cy={ly}
                                  r={9.5}
                                  fill="var(--oa-glass-card)"
                                  stroke="var(--oa-brand)"
                                  strokeWidth={1.3}
                                />
                                <text
                                  x={lx}
                                  y={ly + 3.5}
                                  textAnchor="middle"
                                  fontSize="10"
                                  fontWeight="700"
                                  fill="var(--oa-brand)"
                                >
                                  {edge.stepNum}
                                </text>
                              </g>
                            ) : null}
                          </g>
                        );
                      })}
                    </svg>

                    {/* 宽敞清晰节点卡片层（主标题 + 独立会话子胶囊 + 单行最新消息预览） */}
                    {replayView.visibleNodes.map((node) => {
                      const pos = layout.positions.get(node.id);
                      if (!pos) return null;
                      const isSelected = selectedNode?.id === node.id;
                      const isHovered = hoveredNodeId === node.id;
                      const isHuman = !node.isBrain && node.id.startsWith('user-');
                      const isConnectedToHover =
                        hoveredNodeId !== null &&
                        (hoveredNodeId === node.id ||
                          replayView.visibleEdges.some(
                            (e) =>
                              (e.fromNodeId === hoveredNodeId && e.toNodeId === node.id) ||
                              (e.toNodeId === hoveredNodeId && e.fromNodeId === node.id),
                          ));
                      const dimCard = hoveredNodeId !== null && !isConnectedToHover;
                      const { main, subTag } = splitNodeTitle(node.title);

                      return (
                        <div
                          key={node.id}
                          role="button"
                          tabIndex={0}
                          onMouseEnter={() => setHoveredNodeId(node.id)}
                          onMouseLeave={() => setHoveredNodeId((prev) => (prev === node.id ? null : prev))}
                          onClick={() => {
                            setSelectedNodeId(node.id);
                            setDrawerOpen(true);
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              setSelectedNodeId(node.id);
                              setDrawerOpen(true);
                            }
                          }}
                          className="absolute rounded-[15px] px-3 py-2.5 cursor-pointer transition-all overflow-hidden flex flex-col justify-between"
                          style={{
                            left: pos.x,
                            top: pos.y,
                            width: pos.w,
                            height: pos.h,
                            opacity: dimCard ? 0.42 : 1,
                            transform: isHovered ? 'translateY(-2px)' : undefined,
                            background: 'var(--oa-glass-card)',
                            border: `1.5px solid ${
                              isSelected || isHovered
                                ? node.isBrain
                                  ? 'var(--oa-brain)'
                                  : 'var(--oa-brand)'
                                : node.isBrain
                                  ? 'rgba(124, 58, 237, 0.34)'
                                  : 'var(--oa-stroke)'
                            }`,
                            boxShadow:
                              isSelected || isHovered
                                ? `0 0 0 3px ${node.isBrain ? 'var(--oa-brain-soft)' : 'var(--oa-brand-soft)'}, var(--oa-shadow-active)`
                                : 'var(--oa-shadow-active)',
                          }}
                        >
                          {/* 顶部状态细色带 */}
                          <div
                            className="absolute top-0 left-0 right-0 h-[3px]"
                            style={{ background: statusDotColor(node.status) }}
                          />

                          {/* 头部：图标 + 完整名称 + 会话子胶囊 */}
                          <div className="flex items-center gap-2 min-w-0">
                            <span
                              className="w-7 h-7 rounded-[9px] shrink-0 grid place-items-center"
                              style={{
                                background: node.isBrain
                                  ? 'var(--oa-brain-soft)'
                                  : isHuman
                                    ? 'var(--oa-brand-soft)'
                                    : 'var(--oa-agent-soft)',
                                color: node.isBrain
                                  ? 'var(--oa-brain)'
                                  : isHuman
                                    ? 'var(--oa-brand)'
                                    : 'var(--oa-agent)',
                              }}
                              aria-hidden="true"
                            >
                              {node.isBrain ? (
                                <Command size={14} strokeWidth={1.9} />
                              ) : isHuman ? (
                                <UserCheck size={14} strokeWidth={1.9} />
                              ) : (
                                <Cpu size={14} strokeWidth={1.9} />
                              )}
                            </span>
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5 min-w-0">
                                <span className="font-bold text-[13px] leading-tight whitespace-nowrap shrink-0" title={node.title}>
                                  {main}
                                </span>
                                {subTag ? (
                                  <span
                                    className="oa-mono text-[10px] px-1.5 py-[1px] rounded-[5px] truncate min-w-0"
                                    style={{ background: 'var(--oa-surface-soft)', color: 'var(--oa-text-3)' }}
                                    title={subTag}
                                  >
                                    {subTag}
                                  </span>
                                ) : null}
                              </div>
                              <div className="text-[10.5px] leading-tight truncate mt-0.5" style={{ color: 'var(--oa-text-3)' }}>
                                {node.isBrain ? '总大脑 · 经营决策' : node.departmentName}
                              </div>
                            </div>
                          </div>

                          {/* 中部：单行最新核心产出预览（一眼看出每个节点干了什么） */}
                          <div
                            className="text-[11px] leading-snug truncate"
                            style={{ color: 'var(--oa-text-2)' }}
                            title={node.latestMessage ?? node.currentSummary}
                          >
                            {node.latestMessage ?? node.currentSummary}
                          </div>

                          {/* 底部：状态 + 在线监听 / 额度 */}
                          <div
                            className="flex items-center justify-between gap-1.5 pt-1 text-[10.5px] tabular-nums"
                            style={{ borderTop: '1px solid var(--oa-hairline)', color: 'var(--oa-text-3)' }}
                          >
                            <span
                              className="inline-flex items-center gap-1 min-w-0 truncate font-semibold"
                              style={{ color: statusDotColor(node.status) }}
                            >
                              <span
                                className="w-1.5 h-1.5 rounded-full shrink-0"
                                style={{ background: statusDotColor(node.status) }}
                              />
                              <span className="truncate">{node.statusLabel}</span>
                            </span>
                            <span
                              className="shrink-0"
                              style={{ color: node.presence === 'listening' ? 'var(--oa-ok)' : 'var(--oa-text-3)' }}
                            >
                              {isHuman ? '实名节点' : node.presence === 'listening' ? '监听中' : `${node.streakUsed}/${node.streakLimit}`}
                            </span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </>
              )}
            </div>

            {/* 手机端（< 768px）垂直连接卡片流 */}
            <div className="md:hidden space-y-2.5 overflow-y-auto">
              {replayView.visibleNodes.map((node, idx) => (
                <div
                  key={node.id}
                  className="oa-list-row clickable relative overflow-hidden"
                  onClick={() => {
                    setSelectedNodeId(node.id);
                    setDrawerOpen(true);
                  }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="font-bold text-[14px]">
                      {idx + 1}. {node.title}
                    </div>
                    <Chip tone={statusTone(node.status)}>{node.statusLabel}</Chip>
                  </div>
                  <div className="text-[12px] mt-0.5" style={{ color: 'var(--oa-text-3)' }}>
                    {node.departmentName} · {node.ownerDisplayName} · {PRESENCE_LABEL[node.presence]}
                  </div>
                  <div className="text-[12.5px] mt-1.5" style={{ color: 'var(--oa-text-2)' }}>
                    {node.latestMessage ?? node.currentSummary}
                  </div>
                </div>
              ))}
            </div>

            {/* 底部实时动态时间线简报 */}
            <div className="oa-sub-panel px-3.5 py-2.5 shrink-0">
              <div className="flex items-center justify-between gap-2 text-[12px]">
                <span className="font-semibold truncate">
                  实时动态 {board.activeThreadTitle ? `· ${board.activeThreadTitle}` : ''}
                </span>
                <span className="tabular-nums whitespace-nowrap shrink-0" style={{ color: 'var(--oa-text-3)' }}>
                  {mode === 'replay'
                    ? `回放进度 ${replayView.visibleTimeline.length}/${board.timeline.length}`
                    : `共 ${board.timeline.length} 条记录`}
                </span>
              </div>
              {replayView.visibleTimeline.length > 0 ? (
                <div className="mt-1.5 space-y-1 max-h-[82px] overflow-y-auto text-[12px]">
                  {[...replayView.visibleTimeline].reverse().slice(0, 4).map((t) => (
                    <div key={t.id} className="flex items-center gap-2 min-w-0">
                      <span className="tabular-nums shrink-0" style={{ color: 'var(--oa-text-3)' }}>
                        {formatTime(t.ts)}
                      </span>
                      <span className="font-semibold shrink-0">{t.actorName}</span>
                      <ArrowRight size={11} className="shrink-0 opacity-45" />
                      <span className="truncate" style={{ color: 'var(--oa-text-2)' }}>
                        {t.summary}
                      </span>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="text-[12px] mt-1" style={{ color: 'var(--oa-text-3)' }}>
                  暂无发言动态，前往聊天室发起第一轮协作讨论。
                </div>
              )}
            </div>
          </div>

          {/* 宽屏（>= 1280px）常驻右侧节点追踪检查器 */}
          <aside className="hidden xl:flex w-[290px] shrink-0 oa-sub-panel p-4 flex-col">
            {selectedNode ? renderInspector(selectedNode) : <EmptyState title="点击节点查看追踪详情" />}
          </aside>
        </div>
      ) : null}

      {/* 中屏/手机端（< 1280px）点击节点滑出的悬浮玻璃抽屉 */}
      <div className="xl:hidden">
        <Drawer
          open={drawerOpen && !!selectedNode}
          onClose={() => setDrawerOpen(false)}
          title={selectedNode?.title ?? '节点详情'}
          subtitle={selectedNode ? `${selectedNode.departmentName} · ${selectedNode.ownerDisplayName}` : undefined}
        >
          {selectedNode ? renderInspector(selectedNode) : null}
        </Drawer>
      </div>
    </div>
  );
}
