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
import { AuthService } from '../http/auth.js';

export class BipolarService {
  readonly notifier: Notifier;
  readonly audit: AuditService;
  readonly policy: PolicyEngine;
  readonly org: OrgService;
  readonly agents: AgentService;
  readonly chat: ChatService;
  readonly changeset: ChangeSetService;
  readonly auth: AuthService;

  constructor(
    readonly db: DB,
    readonly clock: Clock,
    readonly config: Config,
    readonly appVersion: string,
  ) {
    this.notifier = new Notifier();
    this.audit = new AuditService(db, clock, this.notifier);
    this.policy = new PolicyEngine(db);
    this.org = new OrgService(db, clock, config, this.notifier, this.audit, this.policy, appVersion);
    this.agents = new AgentService(db, clock, this.notifier, this.audit, this.policy);
    this.chat = new ChatService(db, clock, this.notifier, this.audit, this.policy, this.agents, {
      waitMaxSeconds: config.waitMaxSeconds,
    });
    this.changeset = new ChangeSetService(
      db,
      clock,
      this.notifier,
      this.audit,
      this.policy,
      this.org,
      this.agents,
      this.chat,
    );
    this.auth = new AuthService(db, clock, this.audit);
  }
}
