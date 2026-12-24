/**
 * T11 测试组 1：配置校验与旧 aiConnection 数据库兼容升级契约（B2 / H2 / H6）。
 */
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { loadConfig, ConfigError } from '../src/server/config.js';
import { migrateDatabase, openDatabase, CURRENT_SCHEMA_VERSION } from '../src/server/db.js';
import { sha256Hex } from '../src/server/crypto.js';
import { FakeClock, activateTestUser } from './helpers.js';
import { BipolarService } from '../src/server/core/service.js';

describe('配置加载与安全校验', () => {
  it('缺少或过短的 ADMIN_PASSWORD 拒绝启动', () => {
    expect(() => loadConfig({}, [])).toThrow(ConfigError);
    expect(() => loadConfig({ ADMIN_PASSWORD: 'short' }, [])).toThrow(ConfigError);
  });

  it('生产环境未配置 https:// PUBLIC_URL 时拒绝启动', () => {
    expect(() =>
      loadConfig({ NODE_ENV: 'production', ADMIN_PASSWORD: 'StrongPassword123', PUBLIC_URL: 'http://oa.local' }, []),
    ).toThrow(ConfigError);
    const cfg = loadConfig(
      { NODE_ENV: 'production', ADMIN_PASSWORD: 'StrongPassword123', PUBLIC_URL: 'https://oa.corp.local/' },
      [],
    );
    expect(cfg.publicUrl).toBe('https://oa.corp.local');
    expect(cfg.isProduction).toBe(true);
  });

  it('监听地址仅读 HUB_HOST 并忽略全局 HOST', () => {
    const cfg = loadConfig({ ADMIN_PASSWORD: 'StrongPassword123', HOST: '0.0.0.0', HUB_HOST: '127.0.0.1' }, []);
    expect(cfg.host).toBe('127.0.0.1');
    expect(cfg.warnings.length).toBeGreaterThan(0);
  });
});

describe('旧 aiConnection 库无损升级与双次迁移幂等性（B2 / H2 / H6）', () => {
  it('模拟旧库升级：清空旧 sessions、标记 is_legacy、升级 G1、二次迁移幂等且不覆盖 admin 密码', async () => {
    const rawDb = new Database(':memory:');
    rawDb.pragma('foreign_keys = ON');
    const now = Date.UTC(2026, 11, 1, 10, 0, 0);

    // 构造原 aiConnection 旧版 12 张基础表与存量数据
    rawDb.exec(`
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE machines (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, token_hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, revoked_at INTEGER, last_seen_at INTEGER);
      CREATE TABLE projects (id INTEGER PRIMARY KEY, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL, created_at INTEGER NOT NULL, archived_at INTEGER);
      CREATE TABLE rooms (id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL REFERENCES projects(id), name TEXT NOT NULL, is_default INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, archived_at INTEGER, paused INTEGER NOT NULL DEFAULT 0, pause_reason TEXT, paused_at INTEGER, budget_reset_at INTEGER NOT NULL DEFAULT 0, limits_json TEXT NOT NULL DEFAULT '{}', UNIQUE(project_id, name));
      CREATE TABLE participants (id INTEGER PRIMARY KEY, machine_id INTEGER NOT NULL REFERENCES machines(id), project_id INTEGER NOT NULL REFERENCES projects(id), session_name TEXT NOT NULL, role TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, last_seen_at INTEGER, muted INTEGER NOT NULL DEFAULT 0, current_room_id INTEGER, idle_ms INTEGER NOT NULL DEFAULT 0, last_wait_end_at INTEGER, UNIQUE(machine_id, project_id, session_name));
      CREATE TABLE room_members (room_id INTEGER NOT NULL REFERENCES rooms(id), participant_id INTEGER NOT NULL REFERENCES participants(id), joined_at INTEGER NOT NULL, base_read_id INTEGER NOT NULL DEFAULT 0, removed_at INTEGER, PRIMARY KEY(room_id, participant_id));
      CREATE TABLE threads (id INTEGER PRIMARY KEY, room_id INTEGER NOT NULL REFERENCES rooms(id), title TEXT NOT NULL, creator_pid INTEGER REFERENCES participants(id), status TEXT NOT NULL DEFAULT 'open', pause_reason TEXT, ai_streak INTEGER NOT NULL DEFAULT 0, audience_all INTEGER NOT NULL DEFAULT 0, summary TEXT, resolved_at INTEGER, resolved_by TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_message_id INTEGER);
      CREATE TABLE thread_audience (thread_id INTEGER NOT NULL REFERENCES threads(id), kind TEXT NOT NULL, ref_id INTEGER NOT NULL, PRIMARY KEY(thread_id, kind, ref_id));
      CREATE TABLE messages (id INTEGER PRIMARY KEY, thread_id INTEGER NOT NULL REFERENCES threads(id), room_id INTEGER NOT NULL REFERENCES rooms(id), kind TEXT NOT NULL, subtype TEXT, sender_pid INTEGER REFERENCES participants(id), body TEXT NOT NULL, norm_body TEXT, reply_expected INTEGER NOT NULL DEFAULT 0, to_json TEXT NOT NULL DEFAULT '{"all":false,"p":[],"m":[]}', created_at INTEGER NOT NULL);
      CREATE TABLE thread_reads (participant_id INTEGER NOT NULL, thread_id INTEGER NOT NULL, last_read_id INTEGER NOT NULL, PRIMARY KEY(participant_id, thread_id));
      CREATE TABLE events (id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, rule TEXT NOT NULL, action TEXT NOT NULL, detail TEXT NOT NULL, participant_id INTEGER, thread_id INTEGER, room_id INTEGER);
      CREATE TABLE sessions (id_hash TEXT PRIMARY KEY, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
    `);

    const legacyRawToken = 'legacy_tok_abc123';
    rawDb.prepare("INSERT INTO settings(key, value) VALUES('limits', ?)").run(JSON.stringify({ threadAiStreak: 8 }));
    rawDb.prepare('INSERT INTO sessions(id_hash, created_at, expires_at) VALUES (?, ?, ?)').run(sha256Hex('old_sess'), now, now + 9999999);
    rawDb.prepare('INSERT INTO machines(name, token_hash, created_at) VALUES (?, ?, ?)').run('old-mac', sha256Hex(legacyRawToken), now);
    rawDb.prepare('INSERT INTO projects(slug, name, created_at) VALUES (?, ?, ?)').run('legacy-proj', '存量旧项目', now);
    rawDb.prepare("INSERT INTO rooms(project_id, name, is_default, created_at) VALUES (1, '默认', 1, ?)").run(now);

    // 第一次迁移
    migrateDatabase(rawDb, { initAdminPassword: 'FirstPassword#123', now: () => now });
    expect((rawDb.prepare("SELECT value FROM settings WHERE key = 'schema_version'").get() as { value: string }).value).toBe(
      String(CURRENT_SCHEMA_VERSION),
    );
    // B2：旧 sessions 必须被全部清空，绝不允许 NULL 回退老板
    expect((rawDb.prepare('SELECT COUNT(*) AS c FROM sessions').get() as { c: number }).c).toBe(0);
    // B2：存量机器与存量项目打上 is_legacy = 1
    expect((rawDb.prepare("SELECT is_legacy FROM machines WHERE name = 'old-mac'").get() as { is_legacy: number }).is_legacy).toBe(1);
    expect((rawDb.prepare("SELECT is_legacy FROM projects WHERE slug = 'legacy-proj'").get() as { is_legacy: number }).is_legacy).toBe(1);
    // H6：旧默认 threadAiStreak=8 已被升级清理
    const limitsJson = JSON.parse(
      (rawDb.prepare("SELECT value FROM settings WHERE key = 'limits'").get() as { value: string }).value,
    );
    expect(limitsJson.threadAiStreak).toBeUndefined();

    // H2：第二次重复迁移使用不同 ADMIN_PASSWORD，绝不覆盖已有 admin 密码
    const adminBefore = rawDb.prepare("SELECT password_hash FROM users WHERE username = 'admin'").get() as { password_hash: string };
    migrateDatabase(rawDb, { initAdminPassword: 'AnotherPassword#999', now: () => now + 1000 });
    const adminAfter = rawDb.prepare("SELECT password_hash FROM users WHERE username = 'admin'").get() as { password_hash: string };
    expect(adminAfter.password_hash).toBe(adminBefore.password_hash);

    // B2：测试旧令牌隔离边界：可访问旧项目、不可访问新项目、不可用代办、停用内置 admin 后永久失效
    const clock = new FakeClock(now + 2000);
    const cfg = loadConfig({ ADMIN_PASSWORD: 'FirstPassword#123' }, []);
    const service = new BipolarService(rawDb, clock, cfg, '1.0.0');
    const admin = rawDb.prepare("SELECT * FROM users WHERE username = 'admin'").get() as any;

    const { project: newProj } = service.chat.createProject(admin, {
      slug: 'new-proj',
      name: '新项目',
      projectType: 'company',
    });
    const legAuth = service.agents.authenticateBearerToken(legacyRawToken);
    expect(legAuth.actor?.kind).toBe('legacy_token');

    // 旧令牌 list_rooms 只见旧项目，不见新项目（哪怕新项目是 company 类型！）
    const listed = service.chat.listRooms(legAuth.actor!);
    expect(listed.projects.map((p) => p.project.slug)).toEqual(['legacy-proj']);
    expect(() => service.chat.join(legAuth.actor!, { project: newProj.slug, session_name: 's1', role: 'r' })).toThrow();
    // 旧令牌禁止调用代办
    expect(service.policy.canAgentUseDelegation(legAuth.actor!).allowed).toBe(false);

    // 总大脑不会自动访问旧迁移项目（B2）
    const brain = service.agents.createAgent(admin, { name: '总大脑', isBrain: true, allowDelegate: true });
    const { token: brainToken } = service.agents.issueToken(admin, brain.id, { label: 'boss' });
    const brainActor = service.agents.authenticateBearerToken(brainToken).actor!;
    expect(service.chat.listRooms(brainActor).projects.map((p) => p.project.slug)).toEqual(['new-proj']);

    // 创建另一名正式老板并安全停用内置 admin，旧兼容令牌必须同事务永久撤销
    const { user: boss2 } = service.org.createUser(admin, { username: 'boss2', displayName: '正式老板', role: 'boss' });
    const boss2Row = activateTestUser({ db: rawDb, clock, config: cfg, service, adminUser: admin, close: () => {} }, boss2.id);
    service.org.disableUser(boss2Row, admin.id);

    expect(service.agents.authenticateBearerToken(legacyRawToken).actor).toBeNull();
    // 再次重启迁移也不会复活已停用的内置 admin（H2）
    migrateDatabase(rawDb, { initAdminPassword: 'FirstPassword#123', now: () => now + 5000 });
    expect((rawDb.prepare("SELECT status FROM users WHERE username = 'admin'").get() as { status: string }).status).toBe('disabled');

    rawDb.close();
  });

  it('全新打开内存库通过外键校验且正常创建内置 admin', () => {
    const db = openDatabase(':memory:', { initAdminPassword: 'InitPass#2026' });
    const admin = db.prepare("SELECT username, role, is_builtin_admin FROM users WHERE username = 'admin'").get() as any;
    expect(admin).toEqual({ username: 'admin', role: 'boss', is_builtin_admin: 1 });
    db.close();
  });
});
