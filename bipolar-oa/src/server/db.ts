/**
 * SQLite 数据库初始化、版本化增量迁移与安全触发器。
 *
 * 兼容升级契约（基于 Codex 评审 B1/B2/H2/H6 修订）：
 * 1. 保留并向后兼容原 aiConnection 的 12 张基础表与 G1 旧默认转换逻辑；
 * 2. 新增 9 张企业 OA 核心表与必要可空列，所有迁移包裹在带 schema_version 的单事务内，支持多次重复执行幂等；
 * 3. 迁移旧 aiConnection 库时：
 *    - 全部旧 sessions 清空失效（严禁 user_id IS NULL 回退成老板），强制重新账号密码登录；
 *    - 存量 machines 与 projects 标记 is_legacy = 1；升级后禁止新建 agent_id IS NULL 的令牌；
 * 4. 内置 admin 仅在库内不存在 is_builtin_admin = 1 记录时按 ADMIN_PASSWORD 初始化一次，
 *    重启绝不覆盖已修改密码或复活已停用的 admin；
 * 5. 数据库层触发器强制保障：
 *    - audit_log 严格只追加（禁止 UPDATE 与 DELETE）；
 *    - agents 任职归属一致性（绑定 membership 必属同一 user，无 membership 仅允许活跃老板的总大脑）；
 * 6. 迁移后强制执行 PRAGMA foreign_key_check。
 */
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { LEGACY_THREAD_AI_STREAK } from './core/limits.js';
import { hashPasswordSync } from './crypto.js';

export type DB = Database.Database;
export const CURRENT_SCHEMA_VERSION = 5;

const BASE_SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS machines (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  token_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER,
  last_seen_at INTEGER
);

CREATE TABLE IF NOT EXISTS projects (
  id INTEGER PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  archived_at INTEGER
);

CREATE TABLE IF NOT EXISTS rooms (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id),
  name TEXT NOT NULL,
  is_default INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  archived_at INTEGER,
  paused INTEGER NOT NULL DEFAULT 0,
  pause_reason TEXT,
  paused_at INTEGER,
  budget_reset_at INTEGER NOT NULL DEFAULT 0,
  limits_json TEXT NOT NULL DEFAULT '{}',
  UNIQUE(project_id, name)
);

CREATE TABLE IF NOT EXISTS participants (
  id INTEGER PRIMARY KEY,
  machine_id INTEGER NOT NULL REFERENCES machines(id),
  project_id INTEGER NOT NULL REFERENCES projects(id),
  session_name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER,
  muted INTEGER NOT NULL DEFAULT 0,
  current_room_id INTEGER,
  idle_ms INTEGER NOT NULL DEFAULT 0,
  last_wait_end_at INTEGER,
  listen_key TEXT,
  wake_cursor INTEGER NOT NULL DEFAULT 0,
  UNIQUE(machine_id, project_id, session_name)
);

CREATE TABLE IF NOT EXISTS room_members (
  room_id INTEGER NOT NULL REFERENCES rooms(id),
  participant_id INTEGER NOT NULL REFERENCES participants(id),
  joined_at INTEGER NOT NULL,
  base_read_id INTEGER NOT NULL DEFAULT 0,
  removed_at INTEGER,
  PRIMARY KEY(room_id, participant_id)
);

CREATE TABLE IF NOT EXISTS threads (
  id INTEGER PRIMARY KEY,
  room_id INTEGER NOT NULL REFERENCES rooms(id),
  title TEXT NOT NULL,
  creator_pid INTEGER REFERENCES participants(id),
  status TEXT NOT NULL DEFAULT 'open',
  pause_reason TEXT,
  ai_streak INTEGER NOT NULL DEFAULT 0,
  streak_base_id INTEGER NOT NULL DEFAULT 0,
  audience_all INTEGER NOT NULL DEFAULT 0,
  summary TEXT,
  resolved_at INTEGER,
  resolved_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_message_id INTEGER
);
CREATE INDEX IF NOT EXISTS idx_threads_room ON threads(room_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_threads_creator ON threads(creator_pid, created_at);

CREATE TABLE IF NOT EXISTS thread_audience (
  thread_id INTEGER NOT NULL REFERENCES threads(id),
  kind TEXT NOT NULL,
  ref_id INTEGER NOT NULL,
  PRIMARY KEY(thread_id, kind, ref_id)
);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY,
  thread_id INTEGER NOT NULL REFERENCES threads(id),
  room_id INTEGER NOT NULL REFERENCES rooms(id),
  kind TEXT NOT NULL,
  subtype TEXT,
  sender_pid INTEGER REFERENCES participants(id),
  body TEXT NOT NULL,
  norm_body TEXT,
  reply_expected INTEGER NOT NULL DEFAULT 0,
  to_json TEXT NOT NULL DEFAULT '{"all":false,"p":[],"m":[]}',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_id, id);
CREATE INDEX IF NOT EXISTS idx_messages_room ON messages(room_id, kind, created_at);
CREATE INDEX IF NOT EXISTS idx_messages_sender ON messages(sender_pid, kind, created_at);
CREATE INDEX IF NOT EXISTS idx_messages_created ON messages(kind, created_at);

CREATE TABLE IF NOT EXISTS thread_reads (
  participant_id INTEGER NOT NULL,
  thread_id INTEGER NOT NULL,
  last_read_id INTEGER NOT NULL,
  PRIMARY KEY(participant_id, thread_id)
);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY,
  ts INTEGER NOT NULL,
  rule TEXT NOT NULL,
  action TEXT NOT NULL,
  detail TEXT NOT NULL,
  participant_id INTEGER,
  thread_id INTEGER,
  room_id INTEGER
);
CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts);

CREATE TABLE IF NOT EXISTS sessions (
  id_hash TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
`;

const OA_SCHEMA = `
CREATE TABLE IF NOT EXISTS departments (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'disabled')),
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  disabled_at INTEGER
);

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'employee' CHECK(role IN ('boss', 'sysadmin', 'employee')),
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'disabled')),
  must_change_password INTEGER NOT NULL DEFAULT 1,
  is_builtin_admin INTEGER NOT NULL DEFAULT 0,
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  disabled_at INTEGER
);

CREATE TABLE IF NOT EXISTS memberships (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  department_id INTEGER NOT NULL REFERENCES departments(id),
  position_title TEXT NOT NULL,
  is_dept_head INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'ended')),
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memberships_user ON memberships(user_id, status);
CREATE INDEX IF NOT EXISTS idx_memberships_dept ON memberships(department_id, status);

CREATE TABLE IF NOT EXISTS membership_scopes (
  id INTEGER PRIMARY KEY,
  membership_id INTEGER NOT NULL REFERENCES memberships(id),
  dimension TEXT NOT NULL CHECK(dimension IN ('brand', 'region', 'store', 'shop', 'factory', 'entity')),
  value TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(membership_id, dimension, value)
);

CREATE TABLE IF NOT EXISTS agents (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  membership_id INTEGER REFERENCES memberships(id),
  name TEXT NOT NULL,
  duty_summary TEXT NOT NULL DEFAULT '',
  is_brain INTEGER NOT NULL DEFAULT 0,
  allow_delegate INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'disabled')),
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_agents_active_brain
  ON agents(is_brain) WHERE is_brain = 1 AND status = 'active';
CREATE UNIQUE INDEX IF NOT EXISTS idx_agents_active_membership
  ON agents(membership_id) WHERE membership_id IS NOT NULL AND status = 'active';
CREATE INDEX IF NOT EXISTS idx_agents_user ON agents(user_id, status);

CREATE TABLE IF NOT EXISTS agent_listeners (
  token_id INTEGER PRIMARY KEY REFERENCES machines(id),
  agent_id INTEGER NOT NULL REFERENCES agents(id),
  session_name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT '',
  listen_key TEXT UNIQUE,
  listen_key_expires_at INTEGER,
  wake_cursor INTEGER NOT NULL DEFAULT 0,
  ack_cursor INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_listeners_agent ON agent_listeners(agent_id);

CREATE TABLE IF NOT EXISTS access_grants (
  id INTEGER PRIMARY KEY,
  resource_type TEXT NOT NULL CHECK(resource_type IN ('project', 'tool', 'dataset', 'dashboard', 'page')),
  resource_id INTEGER NOT NULL,
  subject_type TEXT NOT NULL CHECK(subject_type IN ('user', 'membership', 'department', 'agent', 'company')),
  subject_id INTEGER NOT NULL,
  grant_level TEXT NOT NULL DEFAULT 'member' CHECK(grant_level IN ('member', 'manager')),
  created_by_user_id INTEGER REFERENCES users(id),
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_access_grants_active
  ON access_grants(resource_type, resource_id, subject_type, subject_id) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_access_grants_resource ON access_grants(resource_type, resource_id, revoked_at);
CREATE INDEX IF NOT EXISTS idx_access_grants_subject ON access_grants(subject_type, subject_id, revoked_at);

CREATE TABLE IF NOT EXISTS access_denies (
  id INTEGER PRIMARY KEY,
  resource_type TEXT NOT NULL CHECK(resource_type IN ('project', 'room')),
  resource_id INTEGER NOT NULL,
  subject_type TEXT NOT NULL CHECK(subject_type IN ('user', 'agent')),
  subject_id INTEGER NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  created_by_user_id INTEGER REFERENCES users(id),
  created_at INTEGER NOT NULL,
  lifted_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_access_denies_active
  ON access_denies(resource_type, resource_id, subject_type, subject_id) WHERE lifted_at IS NULL;

CREATE TABLE IF NOT EXISTS change_sets (
  id INTEGER PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  idempotency_key TEXT,
  confirm_token_hash TEXT NOT NULL UNIQUE,
  proposer_agent_id INTEGER NOT NULL REFERENCES agents(id),
  proposer_token_id INTEGER NOT NULL REFERENCES machines(id),
  owner_user_id INTEGER NOT NULL REFERENCES users(id),
  approver_user_id INTEGER REFERENCES users(id),
  approver_role TEXT NOT NULL DEFAULT 'owner' CHECK(approver_role IN ('owner', 'boss')),
  title TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('executed', 'pending', 'approving', 'partially_executed', 'approved', 'rejected', 'expired', 'failed')),
  items_json TEXT NOT NULL,
  has_high_risk INTEGER NOT NULL DEFAULT 0,
  confirmed_by_user_id INTEGER REFERENCES users(id),
  confirmed_at INTEGER,
  reject_reason TEXT,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_change_sets_idem
  ON change_sets(proposer_agent_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_change_sets_owner ON change_sets(owner_user_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_change_sets_approver ON change_sets(approver_user_id, approver_role, status, created_at);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY,
  ts INTEGER NOT NULL,
  actor_type TEXT NOT NULL CHECK(actor_type IN ('user', 'agent', 'legacy_token', 'system')),
  actor_user_id INTEGER REFERENCES users(id),
  actor_agent_id INTEGER REFERENCES agents(id),
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT,
  project_id INTEGER,
  department_id INTEGER,
  membership_id INTEGER,
  before_json TEXT,
  after_json TEXT,
  change_set_id INTEGER REFERENCES change_sets(id),
  confirmed_by_user_id INTEGER REFERENCES users(id),
  confirmed_at INTEGER,
  confirm_method TEXT CHECK(confirm_method IS NULL OR confirm_method IN ('web_direct', 'confirm_link', 'agent_direct')),
  detail TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_log(ts DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_audit_project ON audit_log(project_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_audit_dept ON audit_log(department_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_audit_actor ON audit_log(actor_user_id, id DESC);

-- 数据库层强制审计只追加（拒绝任何 UPDATE 或 DELETE）
CREATE TRIGGER IF NOT EXISTS trg_audit_log_no_update
BEFORE UPDATE ON audit_log
BEGIN
  SELECT RAISE(ABORT, 'audit_log is append-only');
END;

CREATE TRIGGER IF NOT EXISTS trg_audit_log_no_delete
BEFORE DELETE ON audit_log
BEGIN
  SELECT RAISE(ABORT, 'audit_log is append-only');
END;

-- 数据库层强制 Agent 身份不变量：
-- 1) 绑定任职时，任职必须归属同一用户；
-- 2) 不绑定任职时，仅允许老板角色的 is_brain = 1；
-- 3) is_brain = 1 仅允许 boss 角色用户。
CREATE TRIGGER IF NOT EXISTS trg_agents_validate_insert
BEFORE INSERT ON agents
BEGIN
  SELECT CASE
    WHEN NEW.membership_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM memberships m WHERE m.id = NEW.membership_id AND m.user_id = NEW.user_id
    )
    THEN RAISE(ABORT, 'agent membership must belong to the same user')
    WHEN NEW.status = 'active' AND NEW.membership_id IS NULL AND (
      NEW.is_brain != 1 OR NOT EXISTS (
        SELECT 1 FROM users u WHERE u.id = NEW.user_id AND u.role = 'boss'
      )
    )
    THEN RAISE(ABORT, 'non-membership agent is only allowed for boss brain')
    WHEN NEW.is_brain = 1 AND NOT EXISTS (
      SELECT 1 FROM users u WHERE u.id = NEW.user_id AND u.role = 'boss'
    )
    THEN RAISE(ABORT, 'only boss user can own brain agent')
  END;
END;

CREATE TRIGGER IF NOT EXISTS trg_agents_validate_update
BEFORE UPDATE ON agents
BEGIN
  SELECT CASE
    WHEN NEW.membership_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM memberships m WHERE m.id = NEW.membership_id AND m.user_id = NEW.user_id
    )
    THEN RAISE(ABORT, 'agent membership must belong to the same user')
    WHEN NEW.status = 'active' AND NEW.membership_id IS NULL AND (
      NEW.is_brain != 1 OR NOT EXISTS (
        SELECT 1 FROM users u WHERE u.id = NEW.user_id AND u.role = 'boss'
      )
    )
    THEN RAISE(ABORT, 'non-membership agent is only allowed for boss brain')
    WHEN NEW.is_brain = 1 AND NOT EXISTS (
      SELECT 1 FROM users u WHERE u.id = NEW.user_id AND u.role = 'boss'
    )
    THEN RAISE(ABORT, 'only boss user can own brain agent')
  END;
END;
`;

const CODEDECK_SCHEMA = `
CREATE TABLE IF NOT EXISTS codedeck_connections (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  mode TEXT NOT NULL CHECK(mode IN ('platform', 'direct')),
  portal_base_url TEXT,
  direct_instance_url TEXT,
  encrypted_secret TEXT NOT NULL,
  account_email TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'disconnected', 'error')),
  last_error TEXT,
  last_synced_at INTEGER,
  created_by_user_id INTEGER NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS codedeck_instances (
  id INTEGER PRIMARY KEY,
  connection_id INTEGER NOT NULL REFERENCES codedeck_connections(id) ON DELETE CASCADE,
  remote_instance_id TEXT NOT NULL,
  name TEXT NOT NULL,
  base_url TEXT NOT NULL,
  online INTEGER NOT NULL DEFAULT 0,
  version TEXT,
  workspace_scope_supported INTEGER NOT NULL DEFAULT 0,
  bwrap_available INTEGER NOT NULL DEFAULT 0,
  bwrap_reason TEXT,
  workspaces_root TEXT,
  sandbox_mode TEXT NOT NULL DEFAULT 'auto' CHECK(sandbox_mode IN ('auto', 'strict', 'off')),
  last_synced_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(connection_id, remote_instance_id)
);
CREATE INDEX IF NOT EXISTS idx_cd_instances_conn ON codedeck_instances(connection_id);

CREATE TABLE IF NOT EXISTS codedeck_user_workspaces (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  instance_id INTEGER NOT NULL REFERENCES codedeck_instances(id) ON DELETE CASCADE,
  directory_path TEXT NOT NULL,
  label TEXT NOT NULL,
  allowed_providers_json TEXT NOT NULL DEFAULT '["claude","codex","antigravity"]',
  allow_terminal INTEGER NOT NULL DEFAULT 1,
  allow_create_project INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'revoked')),
  assigned_by_user_id INTEGER NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_cd_user_ws_active_user_inst
  ON codedeck_user_workspaces(user_id, instance_id) WHERE status = 'active';
CREATE UNIQUE INDEX IF NOT EXISTS idx_cd_user_ws_active_path
  ON codedeck_user_workspaces(instance_id, directory_path) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_cd_user_ws_user ON codedeck_user_workspaces(user_id, status);

CREATE TABLE IF NOT EXISTS codedeck_dept_shared_dirs (
  id INTEGER PRIMARY KEY,
  department_id INTEGER NOT NULL REFERENCES departments(id),
  instance_id INTEGER NOT NULL REFERENCES codedeck_instances(id) ON DELETE CASCADE,
  directory_path TEXT NOT NULL,
  label TEXT NOT NULL,
  access_mode TEXT NOT NULL DEFAULT 'ro' CHECK(access_mode IN ('ro', 'rw')),
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'revoked')),
  assigned_by_user_id INTEGER NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_cd_dept_shared_active_path
  ON codedeck_dept_shared_dirs(instance_id, directory_path) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_cd_dept_shared_dept ON codedeck_dept_shared_dirs(department_id, status);

CREATE TABLE IF NOT EXISTS codedeck_oauth_states (
  state TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  connection_name TEXT NOT NULL,
  portal_base_url TEXT NOT NULL,
  code_verifier TEXT NOT NULL,
  pair_code TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS codedeck_pending_revocations (
  id INTEGER PRIMARY KEY,
  instance_id INTEGER NOT NULL REFERENCES codedeck_instances(id) ON DELETE CASCADE,
  member_key TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_retry_at INTEGER NOT NULL,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE(instance_id, member_key)
);
CREATE INDEX IF NOT EXISTS idx_cd_pending_rev_retry ON codedeck_pending_revocations(next_retry_at);
`;

const NAS_SCHEMA = `
CREATE TABLE IF NOT EXISTS nas_mounts (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  root_path TEXT NOT NULL UNIQUE,
  protocol TEXT NOT NULL DEFAULT 'local' CHECK(protocol IN ('local', 'smb', 'nfs')),
  nas_host TEXT NOT NULL DEFAULT '',
  share_name TEXT NOT NULL DEFAULT '',
  sentinel_id TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'disabled')),
  version INTEGER NOT NULL DEFAULT 1,
  created_by_user_id INTEGER NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS nas_spaces (
  id INTEGER PRIMARY KEY,
  mount_id INTEGER NOT NULL REFERENCES nas_mounts(id),
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  relative_path TEXT NOT NULL,
  space_type TEXT NOT NULL CHECK(space_type IN ('department', 'company', 'shared')),
  department_id INTEGER REFERENCES departments(id),
  default_access TEXT NOT NULL DEFAULT 'rw' CHECK(default_access IN ('ro', 'rw')),
  is_sensitive INTEGER NOT NULL DEFAULT 0,
  auto_approve_ro_by_brain INTEGER NOT NULL DEFAULT 0,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'archived')),
  version INTEGER NOT NULL DEFAULT 1,
  created_by_user_id INTEGER NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(mount_id, relative_path),
  CHECK(
    (space_type = 'department' AND department_id IS NOT NULL)
    OR (space_type IN ('company', 'shared') AND department_id IS NULL)
  )
);
CREATE INDEX IF NOT EXISTS idx_nas_spaces_mount ON nas_spaces(mount_id, status);
CREATE INDEX IF NOT EXISTS idx_nas_spaces_dept ON nas_spaces(department_id, status);

CREATE TABLE IF NOT EXISTS nas_access_grants (
  id INTEGER PRIMARY KEY,
  space_id INTEGER NOT NULL REFERENCES nas_spaces(id),
  subject_type TEXT NOT NULL CHECK(subject_type IN ('user', 'department', 'agent', 'company')),
  subject_id INTEGER NOT NULL,
  access_level TEXT NOT NULL DEFAULT 'ro' CHECK(access_level IN ('ro', 'rw')),
  expires_at INTEGER,
  reason TEXT NOT NULL DEFAULT '',
  created_by_user_id INTEGER REFERENCES users(id),
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_nas_grants_active
  ON nas_access_grants(space_id, subject_type, subject_id) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_nas_grants_subject ON nas_access_grants(subject_type, subject_id, revoked_at);

CREATE TABLE IF NOT EXISTS nas_access_denies (
  id INTEGER PRIMARY KEY,
  space_id INTEGER NOT NULL REFERENCES nas_spaces(id),
  subject_type TEXT NOT NULL CHECK(subject_type IN ('user', 'agent')),
  subject_id INTEGER NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  created_by_user_id INTEGER REFERENCES users(id),
  created_at INTEGER NOT NULL,
  lifted_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_nas_denies_active
  ON nas_access_denies(space_id, subject_type, subject_id) WHERE lifted_at IS NULL;
`;

export interface OpenDbOptions {
  /** 用于首次初始化内置 admin 的初始密码（不传则仅执行结构迁移，不创建内置 admin） */
  initAdminPassword?: string;
  now?: () => number;
}

export function openDatabase(file: string, opts: OpenDbOptions = {}): DB {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  db.pragma('synchronous = NORMAL');
  migrateDatabase(db, opts);
  return db;
}

function getSchemaVersion(db: DB): number {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'schema_version'").get() as { value: string } | undefined;
  if (!row) return 0;
  const n = Number(row.value);
  return Number.isFinite(n) ? n : 0;
}

function setSchemaVersion(db: DB, ver: number): void {
  db.prepare("INSERT INTO settings(key, value) VALUES('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(
    String(ver),
  );
}

function ensureColumn(db: DB, table: string, column: string, ddl: string): boolean {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (cols.some((c) => c.name === column)) return false;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
  return true;
}

/**
 * 在单事务内执行幂等版本化迁移，并验证外键完整性。
 */
export function migrateDatabase(db: DB, opts: OpenDbOptions = {}): void {
  const now = opts.now ? opts.now() : Date.now();
  db.transaction(() => {
    // 1. 先确保原 12 张基础表存在
    db.exec(BASE_SCHEMA);

    // 保留原 aiConnection 的早期列补丁与 G1 迁移逻辑
    ensureColumn(db, 'participants', 'listen_key', 'TEXT');
    ensureColumn(db, 'participants', 'wake_cursor', 'INTEGER NOT NULL DEFAULT 0');
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_participants_listen_key ON participants(listen_key)');
    if (ensureColumn(db, 'threads', 'streak_base_id', 'INTEGER NOT NULL DEFAULT 0')) {
      upgradeLegacyThreadStreaks(db);
    }

    const prevVersion = getSchemaVersion(db);

    // 2. 创建 9 张 OA 核心表及触发器
    db.exec(OA_SCHEMA);
    // 2.5 创建 6 张 CodeDeck 云端工作台对接表（v3）
    db.exec(CODEDECK_SCHEMA);
    // 2.6 创建 4 张 NAS 文件权限网关表（v4）与 audit_log.nas_space_id 行级过滤列
    db.exec(NAS_SCHEMA);
    ensureColumn(db, 'audit_log', 'nas_space_id', 'INTEGER REFERENCES nas_spaces(id)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_audit_nas_space ON audit_log(nas_space_id, id DESC)');

    // 3. 给现有 12 张基础表补齐可空/带安全默认值的新列
    const addedMachineLegacy = ensureColumn(db, 'machines', 'is_legacy', 'INTEGER NOT NULL DEFAULT 0');
    ensureColumn(db, 'machines', 'agent_id', 'INTEGER REFERENCES agents(id)');
    ensureColumn(db, 'machines', 'label', "TEXT NOT NULL DEFAULT ''");
    ensureColumn(db, 'machines', 'purpose', "TEXT NOT NULL DEFAULT 'interactive'");
    db.exec('CREATE INDEX IF NOT EXISTS idx_machines_agent ON machines(agent_id, revoked_at)');

    const addedProjectLegacy = ensureColumn(db, 'projects', 'is_legacy', 'INTEGER NOT NULL DEFAULT 0');
    ensureColumn(db, 'projects', 'department_id', 'INTEGER REFERENCES departments(id)');
    ensureColumn(db, 'projects', 'project_type', "TEXT NOT NULL DEFAULT 'cross_department'");
    ensureColumn(db, 'projects', 'access_mode', "TEXT NOT NULL DEFAULT 'explicit_only'");
    ensureColumn(db, 'projects', 'is_sensitive', 'INTEGER NOT NULL DEFAULT 0');
    ensureColumn(db, 'projects', 'version', 'INTEGER NOT NULL DEFAULT 1');

    ensureColumn(db, 'participants', 'agent_id', 'INTEGER REFERENCES agents(id)');
    ensureColumn(db, 'participants', 'listen_token_id', 'INTEGER REFERENCES machines(id)');
    ensureColumn(db, 'participants', 'listen_key_expires_at', 'INTEGER');
    // B1 关键修复：新体系下同一 Agent 在同项目同会话名全局唯一（脱离首次 machine_id）
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_participants_agent_proj_sess
             ON participants(agent_id, project_id, session_name) WHERE agent_id IS NOT NULL`);

    ensureColumn(db, 'threads', 'creator_user_id', 'INTEGER REFERENCES users(id)');
    ensureColumn(db, 'threads', 'creator_display_name_snapshot', 'TEXT');
    ensureColumn(db, 'messages', 'sender_user_id', 'INTEGER REFERENCES users(id)');
    ensureColumn(db, 'messages', 'sender_display_name_snapshot', 'TEXT');
    ensureColumn(db, 'messages', 'sender_dept_position_snapshot', 'TEXT');

    ensureColumn(db, 'events', 'actor_user_id', 'INTEGER REFERENCES users(id)');
    ensureColumn(db, 'events', 'project_id', 'INTEGER');
    ensureColumn(db, 'events', 'department_id', 'INTEGER');

    const addedSessionUser = ensureColumn(db, 'sessions', 'user_id', 'INTEGER REFERENCES users(id)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id)');

    // 4. 从旧 aiConnection 库升级到 v2 时的安全一次性迁移
    if (prevVersion < 2) {
      // B2：旧 sessions 无 user_id，升级时必须全部失效清空，禁止 NULL 回退成老板
      if (addedSessionUser) {
        db.prepare('DELETE FROM sessions WHERE user_id IS NULL').run();
      }
      // B2：仅将升级前已存在的存量机器令牌与存量项目打上持久 is_legacy = 1 标记
      if (addedMachineLegacy) {
        db.prepare("UPDATE machines SET is_legacy = 1, label = name WHERE agent_id IS NULL").run();
      }
      if (addedProjectLegacy) {
        db.prepare("UPDATE projects SET is_legacy = 1, project_type = 'cross_department', access_mode = 'explicit_only'").run();
      }
      // 给未绑定 agent_id 的旧参与者补充 listen_token_id = machine_id
      db.prepare('UPDATE participants SET listen_token_id = machine_id WHERE listen_token_id IS NULL').run();
    }

    // 5. 内置 admin 初始化（H2：仅在尚无任何 is_builtin_admin = 1 记录时创建一次，绝不覆盖密码或复活已停用账号）
    if (opts.initAdminPassword) {
      const existingAdmin = db.prepare('SELECT id FROM users WHERE is_builtin_admin = 1').get() as { id: number } | undefined;
      if (!existingAdmin) {
        const hash = hashPasswordSync(opts.initAdminPassword);
        db.prepare(
          `INSERT INTO users(username, display_name, password_hash, role, status, must_change_password, is_builtin_admin, version, created_at, updated_at)
           VALUES('admin', '内置管理员', ?, 'boss', 'active', 0, 1, 1, ?, ?)`,
        ).run(hash, now, now);
      }
    }

    if (prevVersion < CURRENT_SCHEMA_VERSION) {
      setSchemaVersion(db, CURRENT_SCHEMA_VERSION);
    }
  })();

  // 6. H6：迁移后校验外键完整性
  const fkErrors = db.pragma('foreign_key_check') as unknown[];
  if (fkErrors.length > 0) {
    throw new Error(`数据库外键完整性校验失败：${JSON.stringify(fkErrors.slice(0, 5))}`);
  }
}

function upgradeLegacyThreadStreaks(db: DB): void {
  const threads = db.prepare('SELECT id, ai_streak FROM threads').all() as { id: number; ai_streak: number }[];
  const nthLatestAi = db.prepare("SELECT id FROM messages WHERE thread_id = ? AND kind = 'ai' ORDER BY id DESC LIMIT 1 OFFSET ?");
  const setBase = db.prepare('UPDATE threads SET streak_base_id = ? WHERE id = ?');
  for (const t of threads) {
    const row = nthLatestAi.get(t.id, Math.max(0, t.ai_streak)) as { id: number } | undefined;
    if (row) setBase.run(row.id, t.id);
  }
  const saved = db.prepare("SELECT value FROM settings WHERE key = 'limits'").get() as { value: string } | undefined;
  if (!saved) return;
  try {
    const limits = JSON.parse(saved.value) as Record<string, unknown>;
    if (limits && typeof limits === 'object' && limits.threadAiStreak === LEGACY_THREAD_AI_STREAK) {
      delete limits.threadAiStreak;
      db.prepare("UPDATE settings SET value = ? WHERE key = 'limits'").run(JSON.stringify(limits));
    }
  } catch {
    /* ignore */
  }
}
