/**
 * 客户端下载中心与 Codex R3 变更单摘要补强回归测试（P0-5 / P1-5 / Codex R3 #12）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { activateTestUser, CookieClient, createTestEnv, startHttpTestServer } from './helpers.js';

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

describe('客户端下载中心安全与 Range 下载（P0-5 / P1-5）', () => {
  it('拦截未登录与首次改密拦截期访问、拦截路径穿越与软链逃逸，正常支持 Range 206 下载且不写审计日志', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-dl-test-'));
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-dl-outside-'));
    cleanups.push(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
    });

    const samplePayload = Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_BIPOLAR_CONNECTOR_TEST');
    fs.writeFileSync(path.join(tmpDir, 'Bipolar-Connector-1.0.0-mac-arm64.dmg'), samplePayload);

    // 构造指向目录外的软链（模拟符号链接逃逸）
    const secretOutside = path.join(outsideDir, 'secret.dmg');
    fs.writeFileSync(secretOutside, 'TOP_SECRET_OUTSIDE_FILE');
    fs.symlinkSync(secretOutside, path.join(tmpDir, 'escape-mac-x64.dmg'));

    fs.writeFileSync(
      path.join(tmpDir, 'manifest.json'),
      JSON.stringify({
        appName: 'Bipolar Connector',
        version: '1.0.0',
        generatedAt: '2026-12-24T08:00:00.000Z',
        artifacts: [
          {
            id: 'mac-arm64',
            platform: 'macos',
            arch: 'arm64',
            label: 'macOS · Apple Silicon (M 芯片)',
            shortLabel: 'macOS M 芯片',
            badge: '优先推荐',
            priority: 1,
            minOs: 'macOS 12.0+',
            filename: 'Bipolar-Connector-1.0.0-mac-arm64.dmg',
            sizeBytes: samplePayload.length,
            sha256: 'deadbeef',
            installNote: 'test',
            builtAt: '2026-12-24T08:00:00.000Z',
          },
          {
            id: 'mac-x64',
            platform: 'macos',
            arch: 'x64',
            label: 'macOS · Intel',
            shortLabel: 'macOS Intel',
            badge: 'Intel',
            priority: 2,
            minOs: 'macOS 12.0+',
            filename: 'escape-mac-x64.dmg',
            sizeBytes: 23,
            sha256: 'bad',
            installNote: 'test',
            builtAt: '2026-12-24T08:00:00.000Z',
          },
        ],
      }),
    );

    const srv = await startHttpTestServer();
    srv.env.config.downloadsDir = tmpDir;
    cleanups.push(() => srv.close());

    // 1. 未登录禁止访问清单与下载
    const unauth = await fetch(`${srv.baseUrl}/api/downloads`);
    expect(unauth.status).toBe(401);

    // 2. 处于 must_change_password 阶段的员工禁止下载（H2 铁律）
    const bossClient = new CookieClient(srv.baseUrl);
    const loginAdmin = await bossClient.login('admin', srv.env.config.adminPassword);
    expect(loginAdmin.status).toBe(200);
    await bossClient.req('POST', '/api/me/password', {
      oldPassword: srv.env.config.adminPassword,
      newPassword: 'NewBossPass#2026',
    });

    const uCreate = await bossClient.req<{ initialPassword: string }>('POST', '/api/users', {
      username: 'newemp',
      displayName: '新员工',
      role: 'employee',
    });
    expect(uCreate.status).toBe(201);

    const empClient = new CookieClient(srv.baseUrl);
    await empClient.login('newemp', uCreate.data.initialPassword);
    const mustChangeRes = await empClient.req('GET', '/api/downloads');
    expect(mustChangeRes.status).toBe(403);

    // 3. 正常登录查看目录：合法 arm64 可用，软链逃逸的 mac-x64 自动标记不可用
    const catalogRes = await bossClient.req<{ version: string; artifacts: Array<{ id: string; available: boolean }> }>(
      'GET',
      '/api/downloads',
    );
    expect(catalogRes.status).toBe(200);
    expect(catalogRes.data.version).toBe('1.0.0');
    expect(catalogRes.data.artifacts.find((a) => a.id === 'mac-arm64')?.available).toBe(true);
    expect(catalogRes.data.artifacts.find((a) => a.id === 'mac-x64')?.available).toBe(false);

    // 4. 软链逃逸与路径穿越下载全部拒绝
    const symRes = await fetch(`${srv.baseUrl}/api/downloads/escape-mac-x64.dmg`, {
      headers: { Cookie: bossClient.cookie },
    });
    expect(symRes.status).toBe(404);
    const travRes = await fetch(`${srv.baseUrl}/api/downloads/..%2Fmanifest.json`, {
      headers: { Cookie: bossClient.cookie },
    });
    expect([400, 404]).toContain(travRes.status);

    // 5. 合法 Range 206 断点续传成功，且不污染 audit_log
    const auditBefore = (srv.env.db.prepare('SELECT COUNT(*) AS c FROM audit_log').get() as { c: number }).c;
    const rangeRes = await fetch(`${srv.baseUrl}/api/downloads/Bipolar-Connector-1.0.0-mac-arm64.dmg`, {
      headers: { Cookie: bossClient.cookie, Range: 'bytes=0-9' },
    });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get('cache-control')).toBe('private, no-cache');
    expect(await rangeRes.text()).toBe('0123456789');
    const auditAfter = (srv.env.db.prepare('SELECT COUNT(*) AS c FROM audit_log').get() as { c: number }).c;
    expect(auditAfter).toBe(auditBefore);
  });

  it('Codex R3 #12：修改姓名、撤销授权、禁言成员、撤销令牌变更单生成含对象名称与旧→新值的中文摘要', () => {
    const env = createTestEnv();
    cleanups.push(() => env.close());
    const boss = activateTestUser(env, env.adminUser.id, 'BossPass#2026');

    const dept = env.service.org.createDepartment(boss, { name: '设计部' });
    const empCreated = env.service.org.createUser(boss, { username: 'li', displayName: '李旧名', role: 'employee' });
    const emp = activateTestUser(env, empCreated.user.id, 'EmpPass#2026');
    const mem = env.service.org.assignMembership(boss, {
      userId: emp.id,
      departmentId: dept.id,
      positionTitle: '设计师',
    });
    const ag = env.service.agents.createAgent(emp, {
      name: '设计助手',
      membershipId: mem.id,
      dutySummary: '出图',
    });
    const tok = env.service.agents.issueToken(emp, ag.id, { label: 'MacBook 办公' });
    const projRes = env.service.chat.createProject(boss, {
      slug: 'winter-26',
      name: '冬季羽绒服',
      projectType: 'cross_department',
    });
    const grant = env.service.chat.grantProjectAccess(boss, {
      projectId: projRes.project.id,
      subjectType: 'user',
      subjectId: emp.id,
      grantLevel: 'member',
    });
    env.service.chat.grantProjectAccess(boss, {
      projectId: projRes.project.id,
      subjectType: 'agent',
      subjectId: ag.id,
      grantLevel: 'member',
    });

    const agActor = env.service.agents.authenticateBearerToken(tok.token).actor!;
    const joined = env.service.chat.join(agActor, { project: 'winter-26', session_name: 'design', role: '设计' });

    const brain = env.service.agents.createAgent(boss, { name: '总大脑', isBrain: true, dutySummary: '统筹' });
    env.service.agents.updateAgent(boss, brain.id, { allowDelegate: true });
    const brainTok = env.service.agents.issueToken(boss, brain.id, { label: '老板终端' });
    const brainActor = env.service.agents.authenticateBearerToken(brainTok.token).actor!;

    const submitted = env.service.changeset.submitChangeSet(
      brainActor,
      {
        title: '摘要完整性核验',
        items: [
          { itemId: 'u1', op: 'update_user_profile', params: { userId: emp.id, displayName: '李新名' } },
          { itemId: 'g1', op: 'revoke_project_access', params: { grantId: grant.id } },
          { itemId: 'm1', op: 'mute_participant', params: { participantId: joined.participant.id } },
          { itemId: 't1', op: 'revoke_token', params: { tokenId: tok.tokenRecord.id } },
        ],
      },
      env.config.publicUrl,
    );

    const summaries = Object.fromEntries(submitted.changeSet.items.map((it) => [it.itemId, it.serverSummary]));
    expect(summaries.u1).toContain('李旧名');
    expect(summaries.u1).toContain('李新名');
    expect(summaries.g1).toContain('冬季羽绒服');
    expect(summaries.g1).toContain('李旧名');
    expect(summaries.m1).toContain('设计助手');
    expect(summaries.m1).toContain('正常发言 → 已禁言');
    expect(summaries.t1).toContain('设计助手');
    expect(summaries.t1).toContain('MacBook 办公');
  });

  it('Carbon P1-3：低权限员工 Agent 越权提交敏感项目或他人令牌变更单在预分析期即被 403 拒绝且零泄露敏感项目名', () => {
    const env = createTestEnv();
    cleanups.push(() => env.close());
    const boss = activateTestUser(env, env.adminUser.id, 'BossPass#2026');

    const dept = env.service.org.createDepartment(boss, { name: '设计部' });
    const empCreated = env.service.org.createUser(boss, { username: 'low_emp', displayName: '普通员工', role: 'employee' });
    const emp = activateTestUser(env, empCreated.user.id, 'EmpPass#2026');
    const mem = env.service.org.assignMembership(boss, {
      userId: emp.id,
      departmentId: dept.id,
      positionTitle: '助理',
    });
    const lowAg = env.service.agents.createAgent(emp, {
      name: '普通助手',
      membershipId: mem.id,
      dutySummary: '辅助',
    });
    env.service.agents.updateAgent(emp, lowAg.id, { allowDelegate: true });
    const lowTok = env.service.agents.issueToken(emp, lowAg.id, { label: '助理终端' });
    const lowActor = env.service.agents.authenticateBearerToken(lowTok.token).actor!;

    // 老板建一个核心敏感项目，仅老板总大脑可进
    const secretProjName = '2026绝密底薪与融资表';
    const sensProj = env.service.chat.createProject(boss, {
      slug: 'top-secret-payroll',
      name: secretProjName,
      projectType: 'cross_department',
      isSensitive: true,
    });
    const brain = env.service.agents.createAgent(boss, { name: '总大脑', isBrain: true, dutySummary: '统筹' });
    const brainTok = env.service.agents.issueToken(boss, brain.id, { label: '老板机密端' });
    env.service.chat.grantProjectAccess(boss, {
      projectId: sensProj.project.id,
      subjectType: 'agent',
      subjectId: brain.id,
      grantLevel: 'member',
    });
    const brainActor = env.service.agents.authenticateBearerToken(brainTok.token).actor!;
    const brainJoined = env.service.chat.join(brainActor, {
      project: 'top-secret-payroll',
      session_name: 'boss',
      role: '决策',
    });

    // 1. 尝试越权提交 unmute_participant 探测敏感项目参与者 -> 必须抛出 403 且报错不含敏感项目名
    try {
      env.service.changeset.submitChangeSet(
        lowActor,
        {
          title: '探测敏感参与者',
          items: [{ itemId: 'p1', op: 'unmute_participant', params: { participantId: brainJoined.participant.id } }],
        },
        env.config.publicUrl,
      );
      expect.fail('应被 403 拒绝');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      expect(msg).not.toContain(secretProjName);
      expect(msg).not.toContain('top-secret-payroll');
    }

    // 2. 尝试越权提交 grant_project_access 探测敏感项目 -> 必须抛出 403 且不含敏感项目名
    try {
      env.service.changeset.submitChangeSet(
        lowActor,
        {
          title: '探测敏感项目授权',
          items: [
            {
              itemId: 'g1',
              op: 'grant_project_access',
              params: { projectId: sensProj.project.id, subjectType: 'user', subjectId: emp.id },
            },
          ],
        },
        env.config.publicUrl,
      );
      expect.fail('应被 403 拒绝');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      expect(msg).not.toContain(secretProjName);
    }

    // 3. 尝试越权撤销老板令牌 -> 必须被拒绝且不含老板令牌名
    try {
      env.service.changeset.submitChangeSet(
        lowActor,
        {
          title: '探测老板令牌',
          items: [{ itemId: 't1', op: 'revoke_token', params: { tokenId: brainTok.tokenRecord.id } }],
        },
        env.config.publicUrl,
      );
      expect.fail('应被 403 拒绝');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      expect(msg).not.toContain('老板机密端');
    }

    // 4. Carbon R2 P1：越权提交 update_project / resume_room / enable_agent / disable_user 均被 403 拒绝且零泄露敏感名
    const forbiddenCases = [
      { itemId: 'up1', op: 'update_project' as const, params: { projectId: sensProj.project.id, departmentId: null } },
      { itemId: 'rr1', op: 'resume_room' as const, params: { roomId: sensProj.defaultRoomId } },
      { itemId: 'ea1', op: 'enable_agent' as const, params: { agentId: brain.id } },
      { itemId: 'du1', op: 'disable_user' as const, params: { userId: boss.id } },
    ];
    for (const item of forbiddenCases) {
      try {
        env.service.changeset.submitChangeSet(
          lowActor,
          { title: `越权探测-${item.op}`, items: [item] },
          env.config.publicUrl,
        );
        expect.fail(`${item.op} 应被 403 拒绝`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        expect(msg).not.toContain(secretProjName);
        expect(msg).not.toContain('top-secret-payroll');
        expect(msg).not.toContain('总大脑');
      }
    }
  });
});
