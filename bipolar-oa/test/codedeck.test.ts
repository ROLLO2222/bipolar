/**
 * CodeDeck 云端工作台对接（Stage D）核心安全与业务测试：
 * - Schema v3 迁移与 AES-256-GCM 凭据加密落库
 * - SSRF 防护（私有/回环/元数据 IP、IPv4-mapped IPv6、DNS 解析复核、凭据 URL）
 * - 模式 A（平台 OAuth PKCE + 防钓鱼配对码）与模式 B（直连 HMAC-SHA256 桥接）
 * - 权限边界（仅老板连接、sysadmin 防自提权/防碰老板、部门负责人路径白名单与仅本部门）
 * - 目录冲突与父子嵌套校验（跨个人目录与部门共享目录）、旧实例 409 拒绝
 * - 动态共享目录聚合、停用/调岗即时回收、离线补偿重试队列、动态 CSP frame-src 与审计零泄密
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { openDatabase } from '../src/server/db.js';
import { BipolarService } from '../src/server/core/service.js';
import { createApp } from '../src/server/http/app.js';
import type { Config } from '../src/server/config.js';
import type { UserRow } from '../src/server/core/context.js';
import {
  computeOaPairDigest,
  computePkceChallengeS256,
  loadOrCreateSealKey,
  sealSecret,
  sha256Hex,
  unsealSecret,
} from '../src/server/crypto.js';
import { FakeClock, activateTestUser, CookieClient } from './helpers.js';

interface MockCodeDeckServer {
  url: string;
  revokedMemberKeys: string[][];
  lastLaunchScope: Record<string, unknown> | null;
  lastOAuthTokenBody: Record<string, unknown> | null;
  setOffline(offline: boolean): void;
  setLegacyMode(legacy: boolean): void;
  close(): Promise<void>;
}

/** 启动真实的本地模拟 CodeDeck（同时模拟 Portal `/api/portal/oa/*` 与 Instance `/api/instance/*` + `/api/workspace-admin/*`） */
async function startMockCodeDeck(opts: { bridgeSecret: string; workspacesRoot?: string }): Promise<MockCodeDeckServer> {
  const workspacesRoot = opts.workspacesRoot ?? '/root';
  const revokedMemberKeys: string[][] = [];
  let lastLaunchScope: Record<string, unknown> | null = null;
  let lastOAuthTokenBody: Record<string, unknown> | null = null;
  let offline = false;
  let legacyMode = false;
  const directories = [
    { path: `${workspacesRoot}/张明的工作区`, name: '张明的工作区', registered: true, projectId: 'p1', sessionCount: 4, isArchived: false },
    { path: `${workspacesRoot}/李华工作区`, name: '李华工作区', registered: true, projectId: 'p2', sessionCount: 7, isArchived: false },
    { path: `${workspacesRoot}/shared/销售部资料`, name: '销售部资料', registered: true, projectId: 'p3', sessionCount: 0, isArchived: false },
  ];
  const validHandoffCodes = new Map<string, Record<string, unknown>>();

  const readJson = async (req: http.IncomingMessage): Promise<Record<string, unknown>> => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const raw = Buffer.concat(chunks).toString('utf8');
    (req as http.IncomingMessage & { rawBody?: string }).rawBody = raw;
    return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  };

  let baseUrl = '';
  const server = http.createServer(async (req, res) => {
    const urlPath = (req.url ?? '/').split('?')[0];
    res.setHeader('Content-Type', 'application/json');

    if (offline) {
      res.statusCode = 503;
      res.end(JSON.stringify({ success: false, error: { code: 'OFFLINE', message: '实例暂时离线' } }));
      return;
    }

    // 1. Portal OA Token Exchange
    if (req.method === 'POST' && urlPath === '/api/portal/oa/token') {
      const body = await readJson(req);
      lastOAuthTokenBody = body;
      if (body.code !== 'oa_auth_code_ok' || typeof body.verifier !== 'string') {
        res.statusCode = 400;
        res.end(JSON.stringify({ success: false, error: { code: 'INVALID_CODE', message: '授权码无效' } }));
        return;
      }
      res.end(
        JSON.stringify({
          success: true,
          token: 'portal_oa_bearer_secret_token_123456',
          expiresAt: new Date(Date.now() + 365 * 86400_000).toISOString(),
          user: { id: 42, email: 'boss@customer.com', username: 'customer_boss', displayName: '客户老板' },
        }),
      );
      return;
    }

    // 2. Portal List Instances
    if (req.method === 'GET' && urlPath === '/api/portal/oa/instances') {
      if (req.headers.authorization !== 'Bearer portal_oa_bearer_secret_token_123456') {
        res.statusCode = 401;
        res.end(JSON.stringify({ success: false, error: { code: 'UNAUTHORIZED', message: 'invalid oa token' } }));
        return;
      }
      res.end(
        JSON.stringify({
          success: true,
          instances: [
            {
              id: 'inst-vps-1',
              name: '生产主力 VPS',
              url: baseUrl,
              online: true,
              status: 'active',
              version: '1.38.0',
            },
          ],
        }),
      );
      return;
    }

    // 3. Portal Issue Handoff
    if (req.method === 'POST' && urlPath === '/api/portal/oa/instances/inst-vps-1/handoff') {
      if (req.headers.authorization !== 'Bearer portal_oa_bearer_secret_token_123456') {
        res.statusCode = 401;
        res.end(JSON.stringify({ success: false, error: { code: 'UNAUTHORIZED', message: 'invalid oa token' } }));
        return;
      }
      const body = await readJson(req);
      const scope = (body.scope ?? {}) as Record<string, unknown>;
      if (scope.kind === 'workspace_member') {
        lastLaunchScope = scope;
      }
      const code = `portal_handoff_${crypto.randomBytes(16).toString('base64url')}`;
      validHandoffCodes.set(code, scope);
      const memberHash = typeof scope.memberHash === 'string' ? scope.memberHash : '';
      const url =
        scope.kind === 'workspace_member'
          ? `${baseUrl}/?embed=1&expectedMember=${encodeURIComponent(memberHash)}#handoff=${code}`
          : `${baseUrl}/#handoff=${code}`;
      res.end(JSON.stringify({ success: true, code, baseUrl, url, expiresInSeconds: 300 }));
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/portal/oa/logout') {
      res.end(JSON.stringify({ success: true }));
      return;
    }

    // 4. Instance Handoff Redeem (platform mode)
    if (req.method === 'POST' && urlPath === '/api/instance/handoff') {
      const body = await readJson(req);
      const code = String(body.code ?? '');
      const scope = validHandoffCodes.get(code);
      validHandoffCodes.delete(code);
      if (!scope) {
        res.statusCode = 401;
        res.end(JSON.stringify({ success: false, error: { code: 'INVALID_CODE', message: 'invalid code' } }));
        return;
      }
      if (legacyMode) {
        res.statusCode = 409;
        res.end(JSON.stringify({ success: false, error: { code: 'INSTANCE_UPGRADE_REQUIRED', message: '需升级实例' } }));
        return;
      }
      res.end(JSON.stringify({ success: true, token: 'mock_admin_jwt_token', user: { id: 1, username: 'owner' } }));
      return;
    }

    // 5. Instance Direct Bridge HMAC Handoff (mode B)
    if (req.method === 'POST' && urlPath === '/api/instance/oa-handoff') {
      const body = await readJson(req);
      const rawBody = (req as http.IncomingMessage & { rawBody?: string }).rawBody ?? '';
      const ts = String(req.headers['x-oa-timestamp'] ?? '');
      const nonce = String(req.headers['x-oa-nonce'] ?? '');
      const sig = String(req.headers['x-oa-signature'] ?? '');
      const expected = crypto
        .createHmac('sha256', opts.bridgeSecret)
        .update(`${ts}.${nonce}.POST./api/instance/oa-handoff.${sha256Hex(rawBody)}`, 'utf8')
        .digest('hex');
      if (sig !== expected) {
        res.statusCode = 401;
        res.end(JSON.stringify({ success: false, error: { code: 'SIGNATURE_MISMATCH', message: 'HMAC 签名无效' } }));
        return;
      }
      const scope = (body.scope ?? {}) as Record<string, unknown>;
      if (scope.kind === 'workspace_admin') {
        res.end(JSON.stringify({ success: true, token: 'mock_admin_jwt_token', user: { id: 1, username: 'owner' } }));
        return;
      }
      lastLaunchScope = scope;
      res.end(JSON.stringify({ success: true, code: `direct_${crypto.randomBytes(16).toString('base64url')}`, expiresInSeconds: 60 }));
      return;
    }

    // 6. Instance Workspace Admin APIs
    if (urlPath.startsWith('/api/workspace-admin/')) {
      if (req.headers.authorization !== 'Bearer mock_admin_jwt_token') {
        res.statusCode = 401;
        res.end(JSON.stringify({ success: false, error: { code: 'UNAUTHORIZED', message: 'missing admin jwt' } }));
        return;
      }
      if (req.method === 'GET' && urlPath === '/api/workspace-admin/info') {
        res.end(
          JSON.stringify({
            success: true,
            data: {
              version: '1.38.0',
              workspacesRoot,
              capabilities: { workspaceScopeV1: !legacyMode },
              bwrapAvailable: true,
              bwrapReason: null,
            },
          }),
        );
        return;
      }
      if (req.method === 'GET' && urlPath === '/api/workspace-admin/directories') {
        res.end(JSON.stringify({ success: true, data: { workspacesRoot, directories } }));
        return;
      }
      if (req.method === 'POST' && urlPath === '/api/workspace-admin/directories') {
        const body = await readJson(req);
        const dirPath = String(body.path ?? '');
        const label = String(body.label ?? path.posix.basename(dirPath));
        const entry = { path: dirPath, name: label, registered: true, projectId: `p_${directories.length + 1}`, sessionCount: 0, isArchived: false };
        directories.push(entry);
        res.statusCode = 201;
        res.end(JSON.stringify({ success: true, data: { directory: entry } }));
        return;
      }
      if (req.method === 'POST' && urlPath === '/api/workspace-admin/revoke') {
        const body = await readJson(req);
        const keys = Array.isArray(body.memberKeys) ? (body.memberKeys as string[]) : [];
        revokedMemberKeys.push(keys);
        res.end(JSON.stringify({ success: true, data: { revokedCount: keys.length } }));
        return;
      }
    }

    res.statusCode = 404;
    res.end(JSON.stringify({ success: false, error: { code: 'NOT_FOUND', message: 'not found' } }));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  baseUrl = `http://127.0.0.1:${port}`;

  return {
    url: baseUrl,
    revokedMemberKeys,
    get lastLaunchScope() {
      return lastLaunchScope;
    },
    get lastOAuthTokenBody() {
      return lastOAuthTokenBody;
    },
    setOffline(val: boolean) {
      offline = val;
    },
    setLegacyMode(val: boolean) {
      legacyMode = val;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('CodeDeck 云端工作台治理与安全测试', () => {
  let tmpDir: string;
  let mockCd: MockCodeDeckServer;
  const bridgeSecret = 'direct-bridge-super-secret-key-2026';

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bipolar-oa-cd-test-'));
    mockCd = await startMockCodeDeck({ bridgeSecret });
  });

  afterEach(async () => {
    await mockCd.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeService(
    overrides: Partial<Config> = {},
    lookupImpl?: (host: string) => Promise<{ address: string; family: number }[]>,
    fetchImpl?: typeof fetch,
  ) {
    const clock = new FakeClock();
    const db = openDatabase(':memory:', { initAdminPassword: 'AdminPass#2026', now: () => clock.now() });
    const config: Config = {
      adminPassword: 'AdminPass#2026',
      host: '127.0.0.1',
      warnings: [],
      port: 0,
      publicUrl: 'https://oa.example.com',
      dataDir: tmpDir,
      downloadsDir: tmpDir,
      waitMaxSeconds: 30,
      dev: false,
      isProduction: false,
      trustProxy: false,
      brandName: 'Bipolar OA',
      brandSubtitle: '智能协同办公平台',
      codedeckAllowPrivateHosts: true,
      codedeckAllowedHosts: [],
      nasAllowedRoots: [],
      nasMaxUploadBytes: 100 * 1024 * 1024,
      nasMaxAgentReadBytes: 256 * 1024,
      nasMaxAgentWriteBytes: 1024 * 1024,
      ...overrides,
    };
    const service = new BipolarService(db, clock, config, '1.0.0-test', {
      codeDeck: { disableRetryTimer: true, lookupImpl, fetchImpl },
    });
    const boss = db.prepare("SELECT * FROM users WHERE username = 'admin'").get() as UserRow;
    return { db, clock, config, service, boss };
  }

  it('AES-256-GCM 密钥生成（0600）、加解密与环境变量覆盖工作正常', () => {
    const key1 = loadOrCreateSealKey(tmpDir);
    const key2 = loadOrCreateSealKey(tmpDir);
    expect(key1.equals(key2)).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, '.codedeck-seal.key'))).toBe(true);

    const sealed = sealSecret('my-super-secret-token', key1);
    expect(sealed).not.toContain('my-super-secret-token');
    expect(unsealSecret(sealed, key1)).toBe('my-super-secret-token');

    const envKey = loadOrCreateSealKey(tmpDir, 'env-master-key-at-least-16-chars');
    expect(envKey.equals(key1)).toBe(false);
    expect(() => unsealSecret(sealed, envKey)).toThrow();
  });

  it('生产模式 SSRF 防护：拦截回环/私网/云元数据 IP、IPv4-mapped IPv6、凭据 URL 与私有 DNS 解析，放行白名单主机', async () => {
    const { service, db } = makeService(
      {
        isProduction: true,
        codedeckAllowPrivateHosts: false,
        codedeckAllowedHosts: ['vps.internal.lan'],
      },
      async (host) => {
        if (host === 'evil-meta.example.com') return [{ address: '169.254.169.254', family: 4 }];
        if (host === 'evil-lan.example.com') return [{ address: '10.1.2.3', family: 4 }];
        if (host === 'ok.codedeck.top') return [{ address: '8.8.8.8', family: 4 }];
        return [];
      },
    );
    try {
      await expect(service.codedeck.assertSafeExternalUrl('http://169.254.169.254/latest/meta-data')).rejects.toThrow(/SSRF|私有/);
      await expect(service.codedeck.assertSafeExternalUrl('http://127.0.0.1:3001')).rejects.toThrow(/SSRF|私有/);
      await expect(service.codedeck.assertSafeExternalUrl('http://10.0.0.1:3001')).rejects.toThrow(/SSRF|私有/);
      await expect(service.codedeck.assertSafeExternalUrl('http://192.168.1.5:3001')).rejects.toThrow(/SSRF|私有/);
      await expect(service.codedeck.assertSafeExternalUrl('http://172.16.0.9:3001')).rejects.toThrow(/SSRF|私有/);
      await expect(service.codedeck.assertSafeExternalUrl('http://[::1]:3001')).rejects.toThrow(/SSRF|私有/);
      await expect(service.codedeck.assertSafeExternalUrl('http://[::ffff:127.0.0.1]:3001')).rejects.toThrow(/SSRF|私有/);
      await expect(service.codedeck.assertSafeExternalUrl('http://localhost:3001')).rejects.toThrow(/本机|局域网/);
      await expect(service.codedeck.assertSafeExternalUrl('https://user:pass@codedeck.top')).rejects.toThrow(/内嵌用户名/);
      await expect(service.codedeck.assertSafeExternalUrl('https://evil-meta.example.com')).rejects.toThrow(/受限私有/);
      await expect(service.codedeck.assertSafeExternalUrl('https://evil-lan.example.com')).rejects.toThrow(/受限私有/);

      // 公网地址与显式白名单均放行
      const pub = await service.codedeck.assertSafeExternalUrl('https://ok.codedeck.top');
      expect(pub.origin).toBe('https://ok.codedeck.top');
      const allowed = await service.codedeck.assertSafeExternalUrl('http://vps.internal.lan:3001');
      expect(allowed.origin).toBe('http://vps.internal.lan:3001');
    } finally {
      service.dispose();
      db.close();
    }
  });

  it('模式 A（平台 OAuth PKCE + 防钓鱼配对码）：绑定、单次消费 state、同步实例、屏蔽旧实例', async () => {
    const { service, boss, db } = makeService();
    try {
      const start = await service.codedeck.startPlatformOAuth(
        boss,
        { name: '官方平台账号', portalBaseUrl: mockCd.url },
        'https://oa.example.com',
      );
      expect(start.pairCode).toMatch(/^\d{4}$/);
      expect(start.authorizeUrl).toContain('/portal/#/oa-authorize?');
      const parsedAuth = new URL(start.authorizeUrl.replace('/portal/#/', '/portal/'));
      expect(parsedAuth.searchParams.get('pairDigest')).toBe(computeOaPairDigest(start.state, start.pairCode));
      expect(parsedAuth.searchParams.get('redirectUri')).toBe('https://oa.example.com/api/codedeck/oauth/callback');

      // 读取数据库里的 verifier 核对 challenge
      const stRow = db.prepare('SELECT code_verifier FROM codedeck_oauth_states WHERE state = ?').get(start.state) as {
        code_verifier: string;
      };
      expect(parsedAuth.searchParams.get('challenge')).toBe(computePkceChallengeS256(stRow.code_verifier));

      const completed = await service.codedeck.completePlatformOAuth(boss, {
        state: start.state,
        code: 'oa_auth_code_ok',
      });
      expect(completed.connection.mode).toBe('platform');
      expect(completed.connection.accountEmail).toBe('boss@customer.com');
      expect(completed.instances).toHaveLength(1);
      expect(completed.instances[0].workspaceScopeSupported).toBe(true);
      expect(completed.instances[0].bwrapAvailable).toBe(true);
      expect(mockCd.lastOAuthTokenBody?.verifier).toBe(stRow.code_verifier);

      // 重放同一个 state 必须失败
      await expect(
        service.codedeck.completePlatformOAuth(boss, { state: start.state, code: 'oa_auth_code_ok' }),
      ).rejects.toThrow(/不存在或已被使用/);

      // 密文存储校验：数据库不存明文 token，审计日志也不含明文 token
      const connRow = db.prepare('SELECT encrypted_secret FROM codedeck_connections WHERE id = ?').get(completed.connection.id) as {
        encrypted_secret: string;
      };
      expect(connRow.encrypted_secret).not.toContain('portal_oa_bearer_secret_token_123456');
      const audits = db.prepare('SELECT detail, after_json FROM audit_log').all() as { detail: string; after_json: string | null }[];
      for (const a of audits) {
        expect(a.detail).not.toContain('portal_oa_bearer_secret_token_123456');
        expect(a.after_json ?? '').not.toContain('portal_oa_bearer_secret_token_123456');
        expect(a.after_json ?? '').not.toContain(stRow.code_verifier);
      }
    } finally {
      service.dispose();
      db.close();
    }
  });

  it('模式 B 直连、权限分级（sysadmin 防自提权 / 部门负责人路径限制）、目录防冲突嵌套、共享目录动态聚合与即时回收', async () => {
    const env = makeService();
    const { service, boss, db, clock } = env;
    try {
      // 创建部门与员工：sysadmin、deptHead（销售部负责人）、alice（销售部员工）、bob（财务部员工）
      const salesDept = service.org.createDepartment(boss, { name: '销售部' });
      const finDept = service.org.createDepartment(boss, { name: '财务部' });
      const sysadminCreated = service.org.createUser(boss, { username: 'sysop', displayName: '运维管理员', role: 'sysadmin' });
      const headCreated = service.org.createUser(boss, { username: 'head_sales', displayName: '销售主管', role: 'employee' });
      const aliceCreated = service.org.createUser(boss, { username: 'alice', displayName: '张明', role: 'employee' });
      const bobCreated = service.org.createUser(boss, { username: 'bob', displayName: '李华', role: 'employee' });

      const sysadmin = activateTestUser({ db, clock, config: env.config, service, adminUser: boss, close: () => {} }, sysadminCreated.user.id);
      const deptHead = activateTestUser({ db, clock, config: env.config, service, adminUser: boss, close: () => {} }, headCreated.user.id);
      const alice = activateTestUser({ db, clock, config: env.config, service, adminUser: boss, close: () => {} }, aliceCreated.user.id);
      const bob = activateTestUser({ db, clock, config: env.config, service, adminUser: boss, close: () => {} }, bobCreated.user.id);

      const headMem = service.org.assignMembership(boss, {
        userId: deptHead.id,
        departmentId: salesDept.id,
        positionTitle: '销售总监',
        isDeptHead: true,
      });
      const aliceMem = service.org.assignMembership(boss, {
        userId: alice.id,
        departmentId: salesDept.id,
        positionTitle: '销售专员',
      });
      service.org.assignMembership(boss, {
        userId: bob.id,
        departmentId: finDept.id,
        positionTitle: '财务专员',
      });
      expect(headMem.isDeptHead).toBe(true);

      // 非老板禁止添加直连 VPS
      await expect(
        service.codedeck.createDirectConnection(sysadmin, { name: 'VPS', instanceUrl: mockCd.url, bridgeSecret }),
      ).rejects.toThrow(/仅老板/);
      await expect(
        service.codedeck.createDirectConnection(alice, { name: 'VPS', instanceUrl: mockCd.url, bridgeSecret }),
      ).rejects.toThrow(/仅老板/);

      // 老板添加直连 VPS
      const { instance } = await service.codedeck.createDirectConnection(boss, {
        name: '公司主力 VPS',
        instanceUrl: mockCd.url,
        bridgeSecret,
      });
      expect(instance.workspaceScopeSupported).toBe(true);
      expect(instance.workspacesRoot).toBe('/root');

      // sysadmin 不能给自己或老板分配工作区
      expect(() =>
        service.codedeck.assignUserWorkspace(sysadmin, {
          userId: sysadmin.id,
          instanceId: instance.id,
          directoryPath: '/root/sysop',
        }),
      ).toThrow(/不能对自身/);
      expect(() =>
        service.codedeck.assignUserWorkspace(sysadmin, {
          userId: boss.id,
          instanceId: instance.id,
          directoryPath: '/root/boss',
        }),
      ).toThrow(/老板/);

      // 禁止绑定 /、workspacesRoot (/root) 自身、隐藏目录 (.codedeck / .ssh) 与容器父目录 (/root/shared)（P1-1）
      expect(() =>
        service.codedeck.assignUserWorkspace(boss, {
          userId: alice.id,
          instanceId: instance.id,
          directoryPath: '/root',
        }),
      ).toThrow(/总根目录/);
      expect(() =>
        service.codedeck.assignUserWorkspace(sysadmin, {
          userId: alice.id,
          instanceId: instance.id,
          directoryPath: '/root/.codedeck',
        }),
      ).toThrow(/隐藏目录/);
      expect(() =>
        service.codedeck.assignUserWorkspace(sysadmin, {
          userId: alice.id,
          instanceId: instance.id,
          directoryPath: '/root/.ssh',
        }),
      ).toThrow(/隐藏目录/);
      expect(() =>
        service.codedeck.assignUserWorkspace(boss, {
          userId: alice.id,
          instanceId: instance.id,
          directoryPath: '/root/shared',
        }),
      ).toThrow(/容器父目录/);
      // P0-4: 禁止分配未支持工作区隔离的模型供应商（cursor / opencode）
      expect(() =>
        service.codedeck.assignUserWorkspace(boss, {
          userId: alice.id,
          instanceId: instance.id,
          directoryPath: '/root/张明的工作区',
          allowedProviders: ['cursor'],
        }),
      ).toThrow(/不支持的模型供应商/);

      // sysadmin 给普通员工 alice 与 bob 分别绑定 VPS 已有历史目录
      const aliceWs = service.codedeck.assignUserWorkspace(sysadmin, {
        userId: alice.id,
        instanceId: instance.id,
        directoryPath: '/root/张明的工作区',
        label: '张明的工作区',
      });
      const bobWs = service.codedeck.assignUserWorkspace(sysadmin, {
        userId: bob.id,
        instanceId: instance.id,
        directoryPath: '/root/李华工作区',
        label: '李华工作区',
      });

      // 目录独占与父子嵌套冲突检查（含个人与共享目录交叉）
      expect(() =>
        service.codedeck.assignUserWorkspace(boss, {
          userId: deptHead.id,
          instanceId: instance.id,
          directoryPath: '/root/张明的工作区/子目录',
        }),
      ).toThrow(/冲突/);
      await expect(
        service.codedeck.createDeptSharedDir(boss, {
          departmentId: salesDept.id,
          instanceId: instance.id,
          directoryPath: '/root/张明的工作区',
        }),
      ).rejects.toThrow(/冲突/);

      // 部门负责人禁止配置其他部门，也禁止手输未验证的原始路径
      await expect(
        service.codedeck.createDeptSharedDir(deptHead, {
          departmentId: finDept.id,
          instanceId: instance.id,
          directoryPath: '/root/shared/销售部资料',
        }),
      ).rejects.toThrow(/无权/);
      await expect(
        service.codedeck.createDeptSharedDir(deptHead, {
          departmentId: salesDept.id,
          instanceId: instance.id,
          directoryPath: '/root/arbitrary_unverified_dir',
        }),
      ).rejects.toThrow(/已存在的目录/);

      // 部门负责人可以绑定远端已验证的共享目录
      const sharedDir = await service.codedeck.createDeptSharedDir(deptHead, {
        departmentId: salesDept.id,
        instanceId: instance.id,
        directoryPath: '/root/shared/销售部资料',
        label: '销售部共享资料',
        accessMode: 'ro',
      });
      expect(sharedDir.accessMode).toBe('ro');

      // 员工自助查看与启动：Alice（销售部）看到个人目录 + 销售部只读共享目录；Bob（财务部）仅看到个人目录
      const aliceMyList = service.codedeck.listMyWorkspaces(alice.id);
      expect(aliceMyList).toHaveLength(1);
      expect(aliceMyList[0].sharedDirs).toHaveLength(1);
      expect(aliceMyList[0].sharedDirs[0].path).toBe('/root/shared/销售部资料');

      const bobMyList = service.codedeck.listMyWorkspaces(bob.id);
      expect(bobMyList).toHaveLength(1);
      expect(bobMyList[0].sharedDirs).toHaveLength(0);

      const launchRes = await service.codedeck.launchMyWorkspace(alice.id, aliceWs.id, 'https://oa.example.com');
      expect(launchRes.launchUrl).toContain('embed=1');
      expect(launchRes.launchUrl).toContain(`expectedMember=${launchRes.expectedMemberHash}`);
      expect(launchRes.launchUrl).toContain('#handoff=direct_');
      expect(launchRes.roots).toHaveLength(2);
      expect(mockCd.lastLaunchScope?.oaOrigin).toBe('https://oa.example.com');
      expect(mockCd.lastLaunchScope?.memberKey).toBe(`bipolar-oa:u${alice.id}`);

      // 审计日志绝不记录 launchUrl 或 bridgeSecret
      const auditRows = db.prepare('SELECT detail, after_json FROM audit_log').all() as { detail: string; after_json: string | null }[];
      for (const a of auditRows) {
        expect(a.detail).not.toContain(bridgeSecret);
        expect(a.after_json ?? '').not.toContain(bridgeSecret);
        expect(a.after_json ?? '').not.toContain('#handoff=');
      }

      // 调岗（结束销售部任职）：立即撤掉销售部共享目录权限并触发远端 revoke
      mockCd.revokedMemberKeys.length = 0;
      service.org.endMembership(boss, aliceMem.id);
      await new Promise((r) => setTimeout(r, 30));
      expect(mockCd.revokedMemberKeys.flat()).toContain(`bipolar-oa:u${alice.id}`);
      expect(service.codedeck.listMyWorkspaces(alice.id)[0].sharedDirs).toHaveLength(0);

      // 模拟 VPS 离线时停用 Bob：写入离线补偿队列，VPS 恢复在线后补偿成功并清空队列
      mockCd.setOffline(true);
      mockCd.revokedMemberKeys.length = 0;
      service.org.disableUser(boss, bob.id);
      await new Promise((r) => setTimeout(r, 40));
      const pendingBefore = db.prepare('SELECT * FROM codedeck_pending_revocations').all() as { member_key: string }[];
      expect(pendingBefore.map((p) => p.member_key)).toContain(`bipolar-oa:u${bob.id}`);

      mockCd.setOffline(false);
      clock.advance(20_000);
      const flushRes = await service.codedeck.flushPendingRevocations();
      expect(flushRes.succeeded).toBe(1);
      expect(mockCd.revokedMemberKeys.flat()).toContain(`bipolar-oa:u${bob.id}`);
      const pendingAfter = db.prepare('SELECT * FROM codedeck_pending_revocations').all();
      expect(pendingAfter).toHaveLength(0);

      // 防止未升级旧实例启动（workspace_scope_supported = 0）
      db.prepare('UPDATE codedeck_instances SET workspace_scope_supported = 0 WHERE id = ?').run(instance.id);
      await expect(service.codedeck.launchMyWorkspace(alice.id, aliceWs.id)).rejects.toThrow(/workspaceScopeV1/);
      expect(bobWs.id).toBeGreaterThan(0);
    } finally {
      service.dispose();
      db.close();
    }
  });

  it('HTTP 端到端：动态 CSP frame-src 注入已授权实例 Origin，且 OAuth 回调与 REST 接口鉴权生效', async () => {
    const env = makeService();
    let baseUrl = '';
    const app = createApp(env.service, { getFallbackBaseUrl: () => baseUrl });
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    baseUrl = `http://127.0.0.1:${port}`;
    env.config.publicUrl = baseUrl;

    try {
      const client = new CookieClient(baseUrl);
      const loginRes = await client.login('admin', 'AdminPass#2026');
      expect(loginRes.status).toBe(200);

      // 未接入前 frame-src 仅为 'self'
      const sessBefore = await client.req('GET', '/api/session');
      expect(sessBefore.headers.get('content-security-policy')).toContain("frame-src 'self';");
      expect(sessBefore.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");

      // 接入直连 VPS 后，CSP 动态放行该实例 origin
      const addRes = await client.req<{ instance: { id: number } }>('POST', '/api/codedeck/connections/direct', {
        name: '测试 VPS',
        instanceUrl: mockCd.url,
        bridgeSecret,
      });
      expect(addRes.status).toBe(201);

      const sessAfter = await client.req<{ allowedFrameOrigins?: string[] }>('GET', '/api/session');
      const cspAfter = sessAfter.headers.get('content-security-policy') ?? '';
      expect(cspAfter).toContain(`frame-src 'self' ${new URL(mockCd.url).origin};`);
      expect(cspAfter).toContain("frame-ancestors 'none'");
      expect(sessAfter.data.allowedFrameOrigins).toContain(new URL(mockCd.url).origin);

      // 远端目录列表与安全新建目录接口工作正常
      const dirsRes = await client.req<{ directories: { path: string }[] }>(
        'GET',
        `/api/codedeck/instances/${addRes.data.instance.id}/directories`,
      );
      expect(dirsRes.status).toBe(200);
      expect(dirsRes.data.directories.some((d) => d.path === '/root/张明的工作区')).toBe(true);

      const mkDirRes = await client.req<{ directory: { path: string } }>(
        'POST',
        `/api/codedeck/instances/${addRes.data.instance.id}/directories`,
        { folderName: '新员工测试区', parentSubdir: 'workspaces', label: '新员工测试区' },
      );
      expect(mkDirRes.status).toBe(201);
      expect(mkDirRes.data.directory.path).toBe('/root/workspaces/新员工测试区');
    } finally {
      env.service.dispose();
      env.service.notifier.wakeAll();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      env.db.close();
    }
  });

  it('CodeDeck 平台端收回企业 OA 集成权限（403 OA_INTEGRATION_NOT_ENABLED）时自动标记连接断开', async () => {
    let allowOa = true;
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/api/portal/oa/token')) {
        return new Response(
          JSON.stringify({
            success: true,
            token: 'oa-platform-bearer-token-test',
            expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
            user: { id: 1, email: 'boss@example.com' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/portal/oa/instances')) {
        if (allowOa) {
          return new Response(JSON.stringify({ success: true, instances: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify({
            success: false,
            error: {
              code: 'OA_INTEGRATION_NOT_ENABLED',
              message: '该账号的企业 OA 集成权限未开通或已被关闭，请联系 CodeDeck 平台管理员',
            },
          }),
          { status: 403, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ error: 'unexpected' }), { status: 404 });
    };
    const env = makeService({}, undefined, mockFetch);
    const { db, service, boss } = env;
    try {
      const start = await service.codedeck.startPlatformOAuth(
        boss,
        { name: 'CodeDeck 平台', portalBaseUrl: 'https://portal.example.com', manualMode: true },
        '',
      );
      const { connection } = await service.codedeck.completePlatformOAuth(boss, {
        state: start.state,
        code: 'oa-auth-code-ok',
      });
      expect(connection.status).toBe('active');

      // 模拟 CodeDeck 平台管理员收回该客户的企业 OA 集成权限
      allowOa = false;
      await expect(service.codedeck.syncConnectionInstances(boss, connection.id)).rejects.toThrow(
        /企业 OA 集成权限未开通或已被关闭/,
      );
      const after = service.codedeck.listConnections(boss).find((c) => c.id === connection.id);
      expect(after?.status).toBe('disconnected');
      expect(after?.lastError).toContain('企业 OA 集成权限未开通或已被关闭');
    } finally {
      service.dispose();
      db.close();
    }
  });
});
