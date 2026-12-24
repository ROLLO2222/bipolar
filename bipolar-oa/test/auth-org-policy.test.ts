/**
 * T11 测试组 2：多账号防爆破、四维权限矩阵、sysadmin 分权、兼岗隔离、敏感双授权、
 * 分支停用、移出防恢复、双令牌共享 Agent 身份与只追加审计防篡改（B1/B3/B4/H2/H4）。
 */
import { describe, expect, it } from 'vitest';
import { createTestEnv, activateTestUser } from './helpers.js';

describe('多账号认证、防爆破与最后老板保护（H2）', () => {
  it('连续 5 次输错锁定 15 分钟且同形错误提示，期满自动解锁', async () => {
    const env = createTestEnv();
    try {
      // 不存在用户与密码错误返回完全一致文案
      const rMissing = await env.service.auth.login('nobody', 'wrong', '10.0.0.1');
      const rWrong = await env.service.auth.login('admin', 'wrong1', '10.0.0.1');
      expect(rMissing.status).toBe(401);
      expect(rWrong.status).toBe(401);
      expect(rMissing.error).toBe(rWrong.error);

      for (let i = 0; i < 4; i++) {
        await env.service.auth.login('admin', `wrong_${i}`, '10.0.0.1');
      }
      // 第 6 次即便输入正确密码也应被 429 锁定
      const rLocked = await env.service.auth.login('admin', env.config.adminPassword, '10.0.0.1');
      expect(rLocked.status).toBe(429);

      // 假时钟推进 15 分钟后解锁成功
      env.clock.advance(15 * 60 * 1000 + 1000);
      const rOk = await env.service.auth.login('admin', env.config.adminPassword, '10.0.0.1');
      expect(rOk.ok).toBe(true);
      expect(rOk.cookieToken).toBeTruthy();
    } finally {
      env.close();
    }
  });

  it('最后一名活跃已改密老板不可降级或停用；首次改密用户其 Agent 被阻断直至改密完成', async () => {
    const env = createTestEnv();
    try {
      // 新建一名还未改密的老板，不可用于替代最后一名已改密老板
      const { user: pendingBoss } = env.service.org.createUser(env.adminUser, {
        username: 'boss_pending',
        displayName: '待改密老板',
        role: 'boss',
      });
      expect(pendingBoss.mustChangePassword).toBe(true);
      expect(() => env.service.org.updateUserRole(env.adminUser, env.adminUser.id, 'employee')).toThrow();
      expect(() =>
        env.service.org.disableUser(env.service.policy.getUser(pendingBoss.id)!, env.adminUser.id),
      ).toThrow();

      // 给普通员工建账号并激活后重置密码，重置瞬间阻断其既有 Agent
      const dept = env.service.org.createDepartment(env.adminUser, { name: '设计部' });
      const { user: emp } = env.service.org.createUser(env.adminUser, { username: 'zhangsan', displayName: '张三' });
      const empRow = activateTestUser(env, emp.id, 'OldPass#123');
      const mem = env.service.org.assignMembership(env.adminUser, {
        userId: emp.id,
        departmentId: dept.id,
        positionTitle: '设计师',
      });
      const ag = env.service.agents.createAgent(empRow, { membershipId: mem.id, name: '设计助手' });
      const { token } = env.service.agents.issueToken(empRow, ag.id, { label: 'mac' });
      expect(env.service.agents.authenticateBearerToken(token).actor?.kind).toBe('agent');

      // 老板重置张三密码后，令牌立刻被阻断（must_change_password=1）
      const { initialPassword } = await env.service.org.resetUserPassword(env.adminUser, emp.id);
      expect(env.service.agents.authenticateBearerToken(token).actor).toBeNull();

      // 张三完成自助改密后，Agent 令牌恢复正常
      await env.service.org.changeOwnPassword(emp.id, initialPassword, 'NewStrong#456');
      expect(env.service.agents.authenticateBearerToken(token).actor?.kind).toBe('agent');
    } finally {
      env.close();
    }
  });
});

describe('四维权限矩阵、sysadmin 内容分权、兼岗隔离、敏感双授权与分支停用（B1/B3/B4）', () => {
  it('sysadmin 不自动读取全公司/部门项目内容，必须由老板显式授权，且不可自授或重置敏感成员密码', () => {
    const env = createTestEnv();
    try {
      const dDesign = env.service.org.createDepartment(env.adminUser, { name: '设计部' });
      const { user: sys } = env.service.org.createUser(env.adminUser, {
        username: 'sys1',
        displayName: '系统管理员',
        role: 'sysadmin',
      });
      const sysRow = activateTestUser(env, sys.id);
      // 即使 sysadmin 也在设计部任职且是部门负责人，也不得自动看项目对话（B3）
      env.service.org.assignMembership(env.adminUser, {
        userId: sys.id,
        departmentId: dDesign.id,
        positionTitle: 'IT负责人',
        isDeptHead: true,
      });

      const { project: companyProj } = env.service.chat.createProject(env.adminUser, {
        slug: 'all-staff',
        name: '全公司公告群',
        projectType: 'company',
      });
      const { project: deptProj } = env.service.chat.createProject(env.adminUser, {
        slug: 'design-space',
        name: '设计部空间',
        projectType: 'department',
        departmentId: dDesign.id,
        accessMode: 'department_default',
      });

      expect(env.service.policy.evaluateUserProjectAccess(sysRow, env.service.policy.getProject(companyProj.id)!).allowed).toBe(false);
      expect(env.service.policy.evaluateUserProjectAccess(sysRow, env.service.policy.getProject(deptProj.id)!).allowed).toBe(false);

      // sysadmin 试图给自己授权：拒绝！
      expect(() =>
        env.service.chat.grantProjectAccess(sysRow, {
          projectId: companyProj.id,
          subjectType: 'user',
          subjectId: sysRow.id,
        }),
      ).toThrow();

      // 老板显式授权后，sysadmin 方可查看该项目对话
      env.service.chat.grantProjectAccess(env.adminUser, {
        projectId: companyProj.id,
        subjectType: 'user',
        subjectId: sysRow.id,
      });
      expect(env.service.policy.evaluateUserProjectAccess(sysRow, env.service.policy.getProject(companyProj.id)!).allowed).toBe(true);

      // 敏感项目成员密码重置：管理员无权，老板有权
      const { user: finUser } = env.service.org.createUser(env.adminUser, { username: 'fin1', displayName: '财务专员' });
      const finRow = activateTestUser(env, finUser.id);
      const { project: sensProj } = env.service.chat.createProject(env.adminUser, {
        slug: 'salary-2026',
        name: '薪酬机密',
        projectType: 'cross_department',
        isSensitive: true,
      });
      env.service.chat.grantProjectAccess(env.adminUser, {
        projectId: sensProj.id,
        subjectType: 'user',
        subjectId: finRow.id,
      });
      expect(env.service.policy.canResetPassword(sysRow, finRow).allowed).toBe(false);
      expect(env.service.policy.canResetPassword(env.adminUser, finRow).allowed).toBe(true);
      // 管理员在 P30 列表看不到未授权的敏感项目
      expect(env.service.chat.listProjectsForAdmin(sysRow.id).some((p) => p.id === sensProj.id)).toBe(false);
    } finally {
      env.close();
    }
  });

  it('兼岗隔离：同一员工在设计部与运营部兼岗，设计部 Agent 绝不能访问运营部项目；敏感项目需主人+Agent双授权', () => {
    const env = createTestEnv();
    try {
      const dDesign = env.service.org.createDepartment(env.adminUser, { name: '设计部' });
      const dOps = env.service.org.createDepartment(env.adminUser, { name: '运营部' });
      const { user: dual } = env.service.org.createUser(env.adminUser, { username: 'dual', displayName: '兼岗员工' });
      const dualRow = activateTestUser(env, dual.id);
      const mDesign = env.service.org.assignMembership(env.adminUser, {
        userId: dual.id,
        departmentId: dDesign.id,
        positionTitle: '设计师',
      });
      const mOps = env.service.org.assignMembership(env.adminUser, {
        userId: dual.id,
        departmentId: dOps.id,
        positionTitle: '运营师',
      });

      const agDesign = env.service.agents.createAgent(dualRow, { membershipId: mDesign.id, name: '设计助手' });
      const agOps = env.service.agents.createAgent(dualRow, { membershipId: mOps.id, name: '运营助手' });
      const tokDesign = env.service.agents.issueToken(dualRow, agDesign.id, { label: 'd' }).token;
      const tokOps = env.service.agents.issueToken(dualRow, agOps.id, { label: 'o' }).token;

      const { project: opsProj } = env.service.chat.createProject(env.adminUser, {
        slug: 'ops-only',
        name: '运营部专属',
        projectType: 'department',
        departmentId: dOps.id,
        accessMode: 'department_default',
      });

      const designActor = env.service.agents.authenticateBearerToken(tokDesign).actor!;
      const opsActor = env.service.agents.authenticateBearerToken(tokOps).actor!;

      // 主人本人可见运营部项目，运营助手可见，但设计助手严格不可见！
      expect(env.service.policy.evaluateUserProjectAccess(dualRow, env.service.policy.getProject(opsProj.id)!).allowed).toBe(true);
      expect(env.service.policy.evaluateMcpProjectAccess(opsActor, env.service.policy.getProject(opsProj.id)!).allowed).toBe(true);
      expect(env.service.policy.evaluateMcpProjectAccess(designActor, env.service.policy.getProject(opsProj.id)!).allowed).toBe(false);

      // 敏感项目双授权：仅授主人不够，仅授 Agent 不够，必须同时授权主人与 Agent
      const { project: sensProj } = env.service.chat.createProject(env.adminUser, {
        slug: 'vip-cost',
        name: '机密成本',
        projectType: 'cross_department',
        isSensitive: true,
      });
      const sensRow = env.service.policy.getProject(sensProj.id)!;

      // 1) 仅授 Agent 不授主人 -> 拒绝
      const gAgent = env.service.chat.grantProjectAccess(env.adminUser, {
        projectId: sensProj.id,
        subjectType: 'agent',
        subjectId: agDesign.id,
      });
      expect(env.service.policy.evaluateMcpProjectAccess(designActor, sensRow).allowed).toBe(false);
      // 2) 补授主人 -> 允许
      const gUser = env.service.chat.grantProjectAccess(env.adminUser, {
        projectId: sensProj.id,
        subjectType: 'user',
        subjectId: dualRow.id,
      });
      expect(env.service.policy.evaluateMcpProjectAccess(designActor, sensRow).allowed).toBe(true);
      // 3) 撤掉 Agent 授权 -> 再次拒绝
      env.service.chat.revokeProjectAccess(env.adminUser, gAgent.id);
      expect(env.service.policy.evaluateMcpProjectAccess(designActor, sensRow).allowed).toBe(false);
      // 4) 总大脑进敏感项目也必须老板显式授 agent 权
      const brain = env.service.agents.createAgent(env.adminUser, { name: '总大脑', isBrain: true, allowDelegate: true });
      const brainActor = env.service.agents.authenticateBearerToken(
        env.service.agents.issueToken(env.adminUser, brain.id, { label: 'b' }).token,
      ).actor!;
      expect(env.service.policy.evaluateMcpProjectAccess(brainActor, sensRow).allowed).toBe(false);
      env.service.chat.grantProjectAccess(env.adminUser, {
        projectId: sensProj.id,
        subjectType: 'agent',
        subjectId: brain.id,
      });
      expect(env.service.policy.evaluateMcpProjectAccess(brainActor, sensRow).allowed).toBe(true);
      expect(gUser.id).toBeGreaterThan(0);
    } finally {
      env.close();
    }
  });

  it('B1双令牌共享参与者 + B4移出防join自恢复 + B4分支停用双阻断 + M14审计触发器防改删', () => {
    const env = createTestEnv();
    try {
      const dDesign = env.service.org.createDepartment(env.adminUser, { name: '设计部' });
      const { user: emp } = env.service.org.createUser(env.adminUser, { username: 'lin', displayName: '林知夏' });
      const lin = activateTestUser(env, emp.id);
      const mem = env.service.org.assignMembership(env.adminUser, {
        userId: lin.id,
        departmentId: dDesign.id,
        positionTitle: '设计师',
      });
      const ag = env.service.agents.createAgent(lin, { membershipId: mem.id, name: '设计助手' });
      const t1 = env.service.agents.issueToken(lin, ag.id, { label: 'MacBook' });
      const t2 = env.service.agents.issueToken(lin, ag.id, { label: 'iMac' });

      const { project, defaultRoomId } = env.service.chat.createProject(env.adminUser, {
        slug: 'design-hub',
        name: '设计协作',
        projectType: 'department',
        departmentId: dDesign.id,
        accessMode: 'department_default',
      });

      // B1：两张不同令牌以同一 Agent + 同会话名 join，必须复用同一个 participant 行
      const a1 = env.service.agents.authenticateBearerToken(t1.token).actor!;
      const a2 = env.service.agents.authenticateBearerToken(t2.token).actor!;
      const j1 = env.service.chat.join(a1, { project: project.slug, session_name: 'main', role: '设计' });
      const j2 = env.service.chat.join(a2, { project: project.slug, session_name: 'main', role: '设计' });
      expect(j2.participant.id).toBe(j1.participant.id);
      expect(j2.created).toBe(false);

      // B1：撤销第一张令牌后，第二张令牌仍能正常以同一 participant_id 操作！
      env.service.agents.revokeToken(lin, t1.tokenRecord.id);
      expect(env.service.agents.authenticateBearerToken(t1.token).actor).toBeNull();
      const status = env.service.chat.roomStatus(a2, `p${j1.participant.id}`);
      expect(status.me).toBe(j1.participant.id);

      // B4：移出聊天室写入 access_denies，原会话名与换新会话名 join 均被拒绝
      env.service.chat.removeRoomMember(env.adminUser, defaultRoomId, j1.participant.id, '暂停接入');
      expect(() => env.service.chat.join(a2, { project: project.slug, session_name: 'main', role: '设计' })).toThrow();
      expect(() => env.service.chat.join(a2, { project: project.slug, session_name: 'sneaky_new', role: '设计' })).toThrow();

      // 管理员显式解除 access_denies 后方可重新加入
      const { denies } = env.service.chat.listProjectGrantsAndDenies(env.adminUser.id, project.id);
      expect(denies.length).toBe(1);
      env.service.chat.liftAccessDeny(env.adminUser, denies[0].id);
      const j3 = env.service.chat.join(a2, { project: project.slug, session_name: 'main', role: '设计' });
      expect(j3.participant.id).toBe(j1.participant.id);

      // B4：停用部门分支 -> 本部门 Agent 全入口封禁 + 总大脑禁止在该部门项目写入，人类仍可查看
      const brain = env.service.agents.createAgent(env.adminUser, { name: '总大脑', isBrain: true, allowDelegate: true });
      const brainTok = env.service.agents.issueToken(env.adminUser, brain.id, { label: 'b' }).token;
      const brainActor = env.service.agents.authenticateBearerToken(brainTok).actor!;
      const jb = env.service.chat.join(brainActor, { project: project.slug, session_name: 'brain', role: '统筹' });

      env.service.org.disableDepartment(env.adminUser, dDesign.id);
      expect(env.service.agents.authenticateBearerToken(t2.token).actor).toBeNull();
      expect(() =>
        env.service.chat.startThread(brainActor, `p${jb.participant.id}`, {
          to: 'all',
          title: '停用后发帖',
          body: '应当被禁止写入',
        }),
      ).toThrow();
      // 人类员工仍可查看
      expect(env.service.chat.getRoomDetail(lin.id, defaultRoomId).room.id).toBe(defaultRoomId);

      // M14：数据库层触发器严格禁止 UPDATE 与 DELETE audit_log
      const auditCount = (env.db.prepare('SELECT COUNT(*) AS c FROM audit_log').get() as { c: number }).c;
      expect(auditCount).toBeGreaterThan(0);
      expect(() => env.db.prepare("UPDATE audit_log SET detail = 'tampered' WHERE id = 1").run()).toThrow(/append-only/);
      expect(() => env.db.prepare('DELETE FROM audit_log WHERE id = 1').run()).toThrow(/append-only/);
    } finally {
      env.close();
    }
  });
});
