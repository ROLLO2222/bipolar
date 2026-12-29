/**
 * 进程内通知中心：
 * 1. 管理挂起中的 wait_for_messages 与 /listen 等待者（按参与者/令牌/房间精确唤醒）；
 * 2. 管理带权限元数据的内部事件总线，供 HTTP SSE 层逐用户、逐字段裁剪后推送；
 * 3. 管理账号会话强制断开钩子（账号停用、改密、重设密码时立即断开活跃 SSE）。
 */

export interface Waiter {
  participantId: number;
  tokenId: number | null;
  agentId: number | null;
  roomIds: Set<number>;
  wake: () => void;
}

export interface AgentWaiter {
  agentId: number;
  tokenId: number;
  userId?: number;
  departmentId?: number | null;
  roomIds?: Set<number>;
  wake: () => void;
}

export type InternalEvent =
  | { type: 'room'; roomId: number; projectId: number; threadId?: number }
  | { type: 'presence'; roomIds: number[] }
  | { type: 'global' }
  | { type: 'structure'; projectId?: number }
  | { type: 'org' }
  | { type: 'agents'; userId?: number; departmentId?: number | null }
  | { type: 'changeset'; changeSetId: number; ownerUserId: number; approverUserId: number | null; approverRole: 'owner' | 'boss' }
  | { type: 'events'; projectId?: number | null; roomId?: number | null }
  | { type: 'audit'; projectId?: number | null; departmentId?: number | null; actorUserId?: number | null; nasSpaceId?: number | null }
  | { type: 'nas'; spaceId?: number | null }
  | { type: 'authz_changed'; userIds?: number[] };

export class Notifier {
  private waiters = new Map<number, Set<Waiter>>();
  private agentWaiters = new Map<number, Set<AgentWaiter>>();
  private listeners = new Set<(e: InternalEvent) => void>();
  private userDisconnectHooks = new Set<(userId: number) => void>();

  addWaiter(w: Waiter): void {
    let set = this.waiters.get(w.participantId);
    const wasListening = !!set && set.size > 0;
    if (!set) {
      set = new Set();
      this.waiters.set(w.participantId, set);
    }
    set.add(w);
    if (!wasListening && w.roomIds.size > 0) {
      this.emit({ type: 'presence', roomIds: [...w.roomIds] });
    }
  }

  removeWaiter(w: Waiter): void {
    const set = this.waiters.get(w.participantId);
    if (!set) return;
    set.delete(w);
    if (set.size === 0) {
      this.waiters.delete(w.participantId);
      if (w.roomIds.size > 0) {
        this.emit({ type: 'presence', roomIds: [...w.roomIds] });
      }
    }
  }

  addAgentWaiter(w: AgentWaiter): void {
    let set = this.agentWaiters.get(w.agentId);
    const wasListening = !!set && set.size > 0;
    if (!set) {
      set = new Set();
      this.agentWaiters.set(w.agentId, set);
    }
    set.add(w);
    if (!wasListening) {
      this.emit({ type: 'agents', userId: w.userId, departmentId: w.departmentId });
      if (w.roomIds && w.roomIds.size > 0) {
        this.emit({ type: 'presence', roomIds: [...w.roomIds] });
      }
    }
  }

  removeAgentWaiter(w: AgentWaiter): void {
    const set = this.agentWaiters.get(w.agentId);
    if (!set) return;
    set.delete(w);
    if (set.size === 0) {
      this.agentWaiters.delete(w.agentId);
      this.emit({ type: 'agents', userId: w.userId, departmentId: w.departmentId });
      if (w.roomIds && w.roomIds.size > 0) {
        this.emit({ type: 'presence', roomIds: [...w.roomIds] });
      }
    }
  }

  isListening(participantId: number): boolean {
    return (this.waiters.get(participantId)?.size ?? 0) > 0;
  }

  isAgentListening(agentId: number): boolean {
    return (this.agentWaiters.get(agentId)?.size ?? 0) > 0;
  }

  listeningIds(): number[] {
    return [...this.waiters.keys()];
  }

  listeningAgentIds(): number[] {
    return [...this.agentWaiters.keys()];
  }

  waiterCount(): number {
    let n = 0;
    for (const s of this.waiters.values()) n += s.size;
    for (const s of this.agentWaiters.values()) n += s.size;
    return n;
  }

  wakeParticipant(participantId: number): void {
    for (const w of [...(this.waiters.get(participantId) ?? [])]) w.wake();
  }

  /** 仅唤醒指定令牌关联的等待者（撤销单张令牌不误杀同 Agent 的其他有效令牌） */
  wakeToken(tokenId: number): void {
    for (const set of [...this.waiters.values()]) {
      for (const w of [...set]) {
        if (w.tokenId === tokenId) w.wake();
      }
    }
    for (const set of [...this.agentWaiters.values()]) {
      for (const w of [...set]) {
        if (w.tokenId === tokenId) w.wake();
      }
    }
  }

  /** 唤醒指定 Agent 的所有等待者（停用 Agent、停用分支、停用账号、移出项目或定向点名） */
  wakeAgent(agentId: number): void {
    for (const set of [...this.waiters.values()]) {
      for (const w of [...set]) {
        if (w.agentId === agentId) w.wake();
      }
    }
    for (const w of [...(this.agentWaiters.get(agentId) ?? [])]) w.wake();
  }

  /** 唤醒全部全局 Agent 监听等待者（用于 @all 广播或权限结构变化；各 waiter 醒来后强制重验权限） */
  wakeAllAgents(): void {
    for (const set of [...this.agentWaiters.values()]) {
      for (const w of [...set]) w.wake();
    }
  }

  wakeRoom(roomId: number): void {
    for (const set of [...this.waiters.values()]) {
      for (const w of [...set]) {
        if (w.roomIds.has(roomId)) w.wake();
      }
    }
  }

  wakeAll(): void {
    for (const set of [...this.waiters.values()]) {
      for (const w of [...set]) w.wake();
    }
    this.wakeAllAgents();
  }

  subscribe(fn: (e: InternalEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(e: InternalEvent): void {
    for (const fn of [...this.listeners]) {
      try {
        fn(e);
      } catch {
        /* 单个订阅者异常不影响其他订阅者 */
      }
    }
  }

  onUserDisconnect(fn: (userId: number) => void): () => void {
    this.userDisconnectHooks.add(fn);
    return () => this.userDisconnectHooks.delete(fn);
  }

  disconnectUser(userId: number): void {
    for (const fn of [...this.userDisconnectHooks]) {
      try {
        fn(userId);
      } catch {
        /* ignore */
      }
    }
  }
}
