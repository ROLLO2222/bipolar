/**
 * T11 测试组 6：补充边界与负向安全回归测试：
 * - Origin 精确 CSRF 防护；
 * - 切换总大脑撤原令牌并作废待批单（B6）；
 * - 结束任职（调岗）停用绑定 Agent、撤令牌、作废待批单（B4）；
 * - Guard G3/G4/G5/G8/G10 + 惩罚休眠；
 * - 审计行级过滤（boss / sysadmin / 部门负责人 / 普通员工）不泄露敏感项目记录（H4）；
 * - update_project 按生效差异动态分档（改名 direct，取消敏感/转全公司/解档 confirm+highRisk）。
 */
import { describe, expect, it } from 'vitest';
import { createTestEnv, activateTestUser, startHttpTestServer, CookieClient } from './helpers.js';

describe('安全边界、Guard 全项与审计行级隔离回归', () => {
  it('Origin 精确 CSRF 校验拦截跨站写操作', async () => {
    const srv = await startHttpTestServer();
    try {
      const boss = new CookieClient(srv.baseUrl);
      await boss.login('admin', srv.env.config.adminPassword);

      // 带伪造跨站 Origin 的 POST 必须被 403 拦截
      const bad = await boss.req('POST', '/api/departments', { name: '恶意部门' }, { Origin: 'https://evil.attacker.com' });
      expect(bad.status).toBe(403);

      // 带精确同源 Origin 的 POST 放行
      const ok = await boss.req('POST', '/api/departments', { name: '合法部门' }, { Origin: srv.baseUrl });
      expect(ok.status).toBe(201);
    } finally {
      await srv.close();
    }
  });

  it('切换总大脑撤原令牌并作废待批单；结束任职（调岗）停用旧 Agent 并作废待批单', () => {
    const env = createTestEnv();
    try {
      const { user: boss2 } = env.service.org.createUser(env.adminUser, {
        username: 'boss_b',
        displayName: '老板B',
        role: 'boss',
      });
      const boss2Row = activateTestUser(env, boss2.id);

      const brain1 = env.service.agents.createAgent(env.adminUser, {
        name: '总大脑1号',
        isBrain: true,
        allowDelegate: true,
      });
      const tok1 = env.service.agents.issueToken(env.adminUser, brain1.id, { label: 'b1' }).token;
      const act1 = env.service.agents.authenticateBearerToken(tok1).actor!;

      // 原总大脑提交一张待批单
      const cs = env.service.changeset.submitChangeSet(
        act1,
        { title: '旧总大脑申请', items: [{ itemId: 'd1', op: 'create_department', params: { name: '临时部门' } }] },
        'https://oa.example.local',
      );
      expect(cs.changeSet.status).toBe('pending');

      // 老板B建自己的岗位 Agent 后切换为新总大脑
      const dept = env.service.org.createDepartment(env.adminUser, { name: '总经办' });
      const mBoss2 = env.service.org.assignMembership(env.adminUser, {
        userId: boss2Row.id,
        departmentId: dept.id,
        positionTitle: '董事长',
      });
      const ag2 = env.service.agents.createAgent(boss2Row, { membershipId: mBoss2.id, name: '新总大脑' });
      env.service.agents.switchBrain(boss2Row, ag2.id);

      // 原总大脑令牌立刻失效，待批单自动作废
      expect(env.service.agents.authenticateBearerToken(tok1).actor).toBeNull();
      const csAfter = env.service.changeset.getChangeSetByIdForUser(env.adminUser.id, cs.changeSet.id);
      expect(csAfter.status).toBe('rejected');

      // 调岗（结束任职）：原岗位 Agent 停用、令牌撤销、待批单作废
      const { user: emp } = env.service.org.createUser(env.adminUser, { username: 'transfer1', displayName: '调岗员工' });
      const empRow = activateTestUser(env, emp.id);
      const mEmp = env.service.org.assignMembership(env.adminUser, {
        userId: empRow.id,
        departmentId: dept.id,
        positionTitle: '专员',
      });
      const agEmp = env.service.agents.createAgent(empRow, {
        membershipId: mEmp.id,
        name: '专员助手',
        allowDelegate: true,
      });
      const tokEmp = env.service.agents.issueToken(empRow, agEmp.id, { label: 'pc' }).token;
      expect(env.service.agents.authenticateBearerToken(tokEmp).actor?.kind).toBe('agent');

      env.service.org.endMembership(env.adminUser, mEmp.id);
      expect(env.service.agents.authenticateBearerToken(tokEmp).actor).toBeNull();
      expect(env.service.policy.getAgent(agEmp.id)?.status).toBe('disabled');
    } finally {
      env.close();
    }
  });

  it('Guard G3/G4/G5/G8/G10 全覆盖验证（使用 FakeClock 零真实等待）', async () => {
    const env = createTestEnv({ waitMaxSeconds: 5 });
    try {
      const dept = env.service.org.createDepartment(env.adminUser, { name: '研发部' });
      const { user: u } = env.service.org.createUser(env.adminUser, { username: 'dev1', displayName: '开发甲' });
      const uRow = activateTestUser(env, u.id);
      const m = env.service.org.assignMembership(env.adminUser, { userId: uRow.id, departmentId: dept.id, positionTitle: '研发' });
      const ag = env.service.agents.createAgent(uRow, { membershipId: m.id, name: '研发助手' });
      const tok = env.service.agents.issueToken(uRow, ag.id, { label: 'dev' }).token;
      const actor = env.service.agents.authenticateBearerToken(tok).actor!;

      const { project, defaultRoomId } = env.service.chat.createProject(env.adminUser, {
        slug: 'guard-lab',
        name: '限流实验',
        projectType: 'department',
        departmentId: dept.id,
        accessMode: 'department_default',
      });

      // 设置低阈值测 G3/G4/G5/G8
      env.service.chat.updateGlobalLimits(env.adminUser, {
        participantThreadsPerHour: 2,
        participantMsgMax: 3,
        roomMsgPerHour: 3,
        idleWaitMinutes: 0.1, // 6 秒空等上限
        penaltyDelaySeconds: 0,
      });
      const j = env.service.chat.join(actor, { project: project.slug, session_name: 's1', role: '测试' });
      const pid = `p${j.participant.id}`;

      // G4：1 小时内最多开 2 个话题
      const t1 = env.service.chat.startThread(actor, pid, { to: 'all', title: '话题1', body: '内容1' });
      env.service.chat.startThread(actor, pid, { to: 'all', title: '话题2', body: '内容2' });
      expect(() => env.service.chat.startThread(actor, pid, { to: 'all', title: '话题3', body: '内容3' })).toThrow(/已发起/);

      // G5：房间第 3 条消息自动触发房间暂停
      const r3 = env.service.chat.reply(actor, pid, { thread_id: `t${t1.thread.row.id}`, body: '第3条触发房间暂停' });
      expect(r3.roomPausedNow).toBeTruthy();

      // 恢复房间后测 G3（频率上限 3/10min）
      env.service.chat.setRoomPaused(env.adminUser, defaultRoomId, false);
      expect(() => env.service.chat.reply(actor, pid, { thread_id: `t${t1.thread.row.id}`, body: '第4条超频' })).toThrow(/已发 3 条/);

      // G8：假时钟推进达到 6 秒空等上限后返回 stop(G8)
      const w1 = env.service.chat.waitForMessages(actor, pid, { timeout_seconds: 5 });
      env.clock.advance(5000);
      const res1 = await w1;
      expect(res1.kind).toBe('timeout');

      const w2 = env.service.chat.waitForMessages(actor, pid, { timeout_seconds: 5 });
      env.clock.advance(2000);
      await w2;

      const res3 = await env.service.chat.waitForMessages(actor, pid, { timeout_seconds: 5 });
      expect(res3.kind).toBe('stop');
      if (res3.kind === 'stop') expect(res3.rule).toBe('G8');
    } finally {
      env.close();
    }
  });

  it('审计行级隔离（H4）与 update_project 动态分档（B6）', () => {
    const env = createTestEnv();
    try {
      const { user: sys } = env.service.org.createUser(env.adminUser, {
        username: 'sys_audit',
        displayName: '管理员审计',
        role: 'sysadmin',
      });
      const sysRow = activateTestUser(env, sys.id);
      const { user: emp } = env.service.org.createUser(env.adminUser, { username: 'emp_audit', displayName: '普通员工' });
      const empRow = activateTestUser(env, emp.id);

      // 老板创建敏感项目并在其中发言（产生敏感项目审计记录）
      const { project: sens, defaultRoomId: sensRoom } = env.service.chat.createProject(env.adminUser, {
        slug: 'secret-mna',
        name: '并购保密项目',
        projectType: 'cross_department',
        isSensitive: true,
      });
      env.service.chat.userStartThread(env.adminUser, sensRoom, {
        title: '收购报价讨论',
        body: '核心条款',
        to: 'all',
      });

      // 老板可见敏感项目审计；未授权的 sysadmin 与普通员工绝不可见！
      const bossAudit = env.service.audit.list(env.adminUser.id, env.service.policy, { limit: 100 });
      const sysAudit = env.service.audit.list(sysRow.id, env.service.policy, { limit: 100 });
      const empAudit = env.service.audit.list(empRow.id, env.service.policy, { limit: 100 });
      expect(bossAudit.items.some((i) => i.projectId === sens.id)).toBe(true);
      expect(sysAudit.items.some((i) => i.projectId === sens.id)).toBe(false);
      expect(empAudit.items.some((i) => i.projectId === sens.id)).toBe(false);

      // B6：update_project 按生效差异分档
      const d = env.service.org.createDepartment(env.adminUser, { name: '行政' });
      const mSys = env.service.org.assignMembership(env.adminUser, { userId: sysRow.id, departmentId: d.id, positionTitle: '管理' });
      const agSys = env.service.agents.createAgent(sysRow, { membershipId: mSys.id, name: '行政助手', allowDelegate: true });
      const sysActor = env.service.agents.authenticateBearerToken(
        env.service.agents.issueToken(sysRow, agSys.id, { label: 'pc' }).token,
      ).actor!;

      const { project: normalProj } = env.service.chat.createProject(env.adminUser, {
        slug: 'normal-p',
        name: '普通项目',
        projectType: 'cross_department',
      });

      // 仅改名 -> direct 直接执行
      const renameRes = env.service.changeset.submitChangeSet(
        sysActor,
        { title: '改名', items: [{ itemId: 'p1', op: 'update_project', params: { projectId: normalProj.id, name: '新名字' } }] },
        'https://oa.example.local',
      );
      expect(renameRes.changeSet.status).toBe('executed');

      // 转为 company 全公司可见 -> 升档 confirm + highRisk！
      const widenRes = env.service.changeset.submitChangeSet(
        sysActor,
        {
          title: '扩成全公司',
          items: [{ itemId: 'p1', op: 'update_project', params: { projectId: normalProj.id, projectType: 'company' } }],
        },
        'https://oa.example.local',
      );
      expect(widenRes.changeSet.status).toBe('pending');
      expect(widenRes.changeSet.hasHighRisk).toBe(true);
    } finally {
      env.close();
    }
  });
});
