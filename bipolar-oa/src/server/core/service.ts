/**
 * 单一核心业务门面（BipolarService）。
 * 统一装配数据库、时钟、事件通知、只追加审计、四维权限引擎、组织服务、Agent 服务、协作空间服务、AI 代办与多账号认证。
 */
import type { DB } from '../db.js';
import type { Clock } from '../clock.js';
import type { Config } from '../config.js';
import { Notifier } from './notifier.js';
import { AuditService } from './audit.js';
import { PolicyEngine } from './policy.js';
import { OrgService } from './org.js';
import { AgentService } from './agents.js';
import { ChatService } from './chat.js';
import { ChangeSetService } from './changeset.js';
import { CodeDeckService, type CodeDeckServiceOptions } from './codedeck.js';
import { NasService } from './nas.js';
import { AuthService } from '../http/auth.js';

export class BipolarService {
  readonly notifier: Notifier;
  readonly audit: AuditService;
  readonly policy: PolicyEngine;
  readonly org: OrgService;
  readonly agents: AgentService;
  readonly chat: ChatService;
  readonly nas: NasService;
  readonly changeset: ChangeSetService;
  readonly codedeck: CodeDeckService;
  readonly auth: AuthService;

  constructor(
    readonly db: DB,
    readonly clock: Clock,
    readonly config: Config,
    readonly appVersion: string,
    opts?: { codeDeck?: CodeDeckServiceOptions },
  ) {
    this.notifier = new Notifier();
    this.audit = new AuditService(db, clock, this.notifier);
    this.policy = new PolicyEngine(db, clock);
    this.org = new OrgService(db, clock, config, this.notifier, this.audit, this.policy, appVersion);
    this.agents = new AgentService(db, clock, this.notifier, this.audit, this.policy);
    this.chat = new ChatService(db, clock, this.notifier, this.audit, this.policy, this.agents, {
      waitMaxSeconds: config.waitMaxSeconds,
    });
    this.nas = new NasService(
      db,
      clock,
      config,
      this.notifier,
      this.audit,
      this.policy,
      () => this.chat.getGlobalState().paused,
    );
    this.changeset = new ChangeSetService(
      db,
      clock,
      this.notifier,
      this.audit,
      this.policy,
      this.org,
      this.agents,
      this.chat,
      this.nas,
    );
    this.codedeck = new CodeDeckService(db, clock, config, this.notifier, this.audit, this.policy, {
      ...opts?.codeDeck,
      getBrandName: () => this.org.getBrandConfig().name,
    });
    const revocationHooks = {
      revokeUsers: (userIds: number[], reason: string) => {
        void this.codedeck.revokeUsersOnAllInstances(userIds, reason).catch(() => {});
      },
      revokeDepartmentMembers: (departmentId: number, reason: string) => {
        void this.codedeck.revokeDepartmentMembersOnAllInstances(departmentId, reason).catch(() => {});
      },
    };
    this.org.setCodeDeckRevocationHooks(revocationHooks);
    this.changeset.setCodeDeckRevocationHooks(revocationHooks);
    this.auth = new AuthService(db, clock, this.audit);
  }

  dispose(): void {
    this.codedeck.dispose();
  }
}
