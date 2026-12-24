/**
 * Codex Review 发现项全量回归测试（覆盖 #1、#3、#5、#6、#8、#9、#10、#12、#13、#17）。
 */
import { describe, expect, it } from 'vitest';
import { createTestEnv, activateTestUser, startHttpTestServer, CookieClient } from './helpers.js';

describe('Codex 评审阻塞项与高/中风险专项回归', () => {
  it('#1 同项目混合单（改名 direct + 改类型 confirm）整体延至审批事务，不部分落库且无自致版本冲突', () => {
    const env = createTestEnv();
    try {
      const dept = env.service.org.createDepartment(env.adminUser, { name: '运营部' });
      const { user: sys } = env.service.org.createUser(env.adminUser, {
        username: 'sys_mix',
        displayName: '管理员甲',
        role: 'sysadmin',
      });
      const sysRow = activateTestUser(env, sys.id);
      const mSys = env.service.org.assignMembership(env.adminUser, {
        userId: sysRow.id,
        departmentId: dept.id,
        positionTitle: '管理员',
      });
      const agSys = env.service.agents.createAgent(sysRow, {
        membershipId: mSys.id,
        name: '管理助手',
        allowDelegate: true,
      });
      const sysActor = env.service.agents.authenticateBearerToken(
        env.service.agents.issueToken(sysRow, agSys.id, { label: 'pc' }).token,
      ).actor!;

      const { project } = env.service.chat.createProject(env.adminUser, {
        slug: 'mix-proj',
        name: '原始项目名',
        projectType: 'cross_department',
      });

      // 提交混合单：先改名（原本 direct）再改全公司类型（confirm + highRisk）
      const sub = env.service.changeset.submitChangeSet(
        sysActor,
        {
          title: '同项目改名并转全公司',
          items: [
            { itemId: 'i1', op: 'update_project', params: { projectId: project.id, name: '改后项目名' } },
            { itemId: 'i2', op: 'update_project', params: { projectId: project.id, projectType: 'company' } },
          ],
        },
        'https://oa.example.local',
      );
      expect(sub.changeSet.status).toBe('pending');
      // 审批前项目名与版本绝对不能已被部分落库
      const beforeApprove = env.service.policy.getProject(project.id)!;
      expect(beforeApprove.name).toBe('原始项目名');
      expect(beforeApprove.version).toBe(1);

      // 批准时两项同事务原子成功
      const approved = env.service.changeset.approveChangeSet(sysRow, sub.changeSet.id, 'web_direct');
      expect(approved.changeSet.status).toBe('approved');
      const afterApprove = env.service.policy.getProject(project.id)!;
      expect(afterApprove.name).toBe('改后项目名');
      expect(afterApprove.project_type).toBe('company');
    } finally {
      env.close();
    }
  });

  it('#3 变更单执行 pause_room 与 set_global_pause 提交后立即唤醒挂起等待者', async () => {
    const env = createTestEnv({ waitMaxSeconds: 20 });
    try {
      const dept = env.service.org.createDepartment(env.adminUser, { name: '研发部' });
      const { user: emp } = env.service.org.createUser(env.adminUser, { username: 'dev_w', displayName: '开发甲' });
      const empRow = activateTestUser(env, emp.id);
      const m = env.service.org.assignMembership(env.adminUser, { userId: empRow.id, departmentId: dept.id, positionTitle: '开发' });
      const ag = env.service.agents.createAgent(empRow, { membershipId: m.id, name: '研发助手' });
      const act = env.service.agents.authenticateBearerToken(
        env.service.agents.issueToken(empRow, ag.id, { label: 'pc' }).token,
      ).actor!;

      const brain = env.service.agents.createAgent(env.adminUser, { name: '总大脑', isBrain: true, allowDelegate: true });
      const brainAct = env.service.agents.authenticateBearerToken(
        env.service.agents.issueToken(env.adminUser, brain.id, { label: 'boss' }).token,
      ).actor!;

      const { project, defaultRoomId } = env.service.chat.createProject(env.adminUser, {
        slug: 'wake-proj',
        name: '唤醒测试',
        projectType: 'department',
        departmentId: dept.id,
        accessMode: 'department_default',
      });
      const joined = env.service.chat.join(act, { project: project.slug, session_name: 's1', role: '研发' });

      // 1) 通过变更单审批 pause_room，挂起中的 wait_for_messages 必须立刻被唤醒并返回 stop(G9)
      const wait1 = env.service.chat.waitForMessages(act, `p${joined.participant.id}`, { timeout_seconds: 15 });
      const csPause = env.service.changeset.submitChangeSet(
        brainAct,
        { title: '暂停房间', items: [{ itemId: 'p1', op: 'pause_room', params: { roomId: defaultRoomId, reason: '变更单暂停' } }] },
        'https://oa.example.local',
      );
      env.service.changeset.approveChangeSet(env.adminUser, csPause.changeSet.id, 'web_direct');
      const res1 = await wait1;
      expect(res1.kind).toBe('stop');
      if (res1.kind === 'stop') expect(res1.rule).toBe('G9');

      // 2) 恢复房间后，通过变更单审批 set_global_pause(true)，挂起等待者立刻唤醒
      env.service.chat.setRoomPaused(env.adminUser, defaultRoomId, false);
      const wait2 = env.service.chat.waitForMessages(act, `p${joined.participant.id}`, { timeout_seconds: 15 });
      const csGlobal = env.service.changeset.submitChangeSet(
        brainAct,
        { title: '全局暂停', items: [{ itemId: 'g1', op: 'set_global_pause', params: { paused: true, reason: '紧急全局急停' } }] },
        'https://oa.example.local',
      );
      env.service.changeset.approveChangeSet(env.adminUser, csGlobal.changeSet.id, 'web_direct');
      const res2 = await wait2;
      expect(res2.kind).toBe('stop');
      if (res2.kind === 'stop') expect(res2.rule).toBe('G9');
    } finally {
      env.close();
    }
  });

  it('#5/#6/#10 看板支持 85 条长话题、12 条已解决后的更早开放话题、同 Agent 多会话唯一 ID 与员工实名节点归因', () => {
    const env = createTestEnv();
    try {
      const dept = env.service.org.createDepartment(env.adminUser, { name: '设计部' });
      const { user: u } = env.service.org.createUser(env.adminUser, { username: 'lin_flow', displayName: '林知夏' });
      const lin = activateTestUser(env, u.id);
      const m = env.service.org.assignMembership(env.adminUser, { userId: lin.id, departmentId: dept.id, positionTitle: '主设计' });
      const ag = env.service.agents.createAgent(lin, { membershipId: m.id, name: '设计助手' });
      const act = env.service.agents.authenticateBearerToken(
        env.service.agents.issueToken(lin, ag.id, { label: 'pc' }).token,
      ).actor!;

      const { project, defaultRoomId } = env.service.chat.createProject(env.adminUser, {
        slug: 'flow-edge',
        name: '看板边界测试',
        projectType: 'department',
        departmentId: dept.id,
        accessMode: 'department_default',
      });
      // 调高房间限额便于造 85 条消息
      env.service.chat.updateRoomLimits(env.adminUser, defaultRoomId, {
        threadAiStreak: 200,
        threadPerAiStreak: 200,
        participantMsgMax: 200,
        roomMsgPerHour: 500,
        roomMsgPerDay: 500,
        duplicateLookback: 0,
      });

      // 同 Agent 以两个不同会话名加入，节点 ID 必须唯一不重叠（#6）
      const jA = env.service.chat.join(act, { project: project.slug, session_name: 'sketch', role: '草图' });
      const jB = env.service.chat.join(act, { project: project.slug, session_name: 'pattern', role: '制版' });

      // 先开 1 个长期开放的话题并写入 82 条消息，再新开并立刻解决 12 个更新的话题（#5）
      const openThread = env.service.chat.startThread(act, `p${jA.participant.id}`, {
        to: `p${jB.participant.id}`,
        title: '长期未解决主话题',
        body: '消息 1',
      });
      for (let i = 2; i <= 81; i++) {
        env.service.chat.reply(act, `p${i % 2 === 0 ? jB.participant.id : jA.participant.id}`, {
          thread_id: `t${openThread.thread.row.id}`,
          body: `进度消息 #${i}`,
        });
      }
      // 员工实名发言（第 82 条）指向 pB，绝不能归因给总大脑（#10）
      env.service.chat.userPostMessage(lin, openThread.thread.row.id, {
        body: '第 82 条：林知夏实名确认最终版型',
        to: `p${jB.participant.id}`,
        replyExpected: true,
      });

      for (let k = 1; k <= 12; k++) {
        const resT = env.service.chat.userStartThread(env.adminUser, defaultRoomId, {
          title: `已完成小话题 ${k}`,
          body: '内容',
          to: 'all',
        });
        env.service.chat.userControlThread(env.adminUser, resT.thread.id, 'resolve', { summary: '完结' });
      }

      const board = env.service.chat.getFlowBoard(lin.id, project.id, defaultRoomId);
      // 必须仍然选中未解决的长期主话题（#5）
      expect(board.activeThreadId).toBe(openThread.thread.row.id);
      // 必须包含第 82 条最新消息（#5）
      expect(board.timeline[board.timeline.length - 1].summary).toContain('第 82 条');
      // 同 Agent 两会话产出两个互不相同的节点 ID（#6）
      const ids = board.nodes.map((n) => n.id);
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids).toContain(`part-${jA.participant.id}`);
      expect(ids).toContain(`part-${jB.participant.id}`);
      // 实名员工拥有独立 user 节点，且连线起点是该员工节点而非总大脑（#10）
      expect(ids).toContain(`user-${lin.id}`);
      expect(board.edges.some((e) => e.fromNodeId === `user-${lin.id}` && e.toNodeId === `part-${jB.participant.id}`)).toBe(true);
    } finally {
      env.close();
    }
  });

  it('#8 并发双批准 HTTP 竞争只允许成功一次；#9 列表过滤口径一致；#13 员工 PATCH 原子校验；#17 今日统计按自然日零点', async () => {
    const srv = await startHttpTestServer();
    try {
      const boss = new CookieClient(srv.baseUrl);
      await boss.login('admin', srv.env.config.adminPassword);

      // #13：空补丁 400、不存在用户 404、同时传新姓名+非法角色原子失败不落姓名
      const uRes = await boss.req<{ user: { id: number } }>('POST', '/api/users', { username: 'atom1', displayName: '原名' });
      const uid = uRes.data.user.id;
      expect((await boss.req('PATCH', `/api/users/${uid}`, {})).status).toBe(400);
      expect((await boss.req('PATCH', '/api/users/999999', { displayName: '无此人' })).status).toBe(404);
      const badPatch = await boss.req('PATCH', `/api/users/${uid}`, { displayName: '半成品名', role: 'supergod' });
      expect(badPatch.status).toBe(400);
      expect(srv.env.service.policy.getUser(uid)?.display_name).toBe('原名');

      // #8 并发 HTTP 双批准
      const brain = srv.env.service.agents.createAgent(srv.env.adminUser, { name: '总大脑', isBrain: true, allowDelegate: true });
      const brainAct = srv.env.service.agents.authenticateBearerToken(
        srv.env.service.agents.issueToken(srv.env.adminUser, brain.id, { label: 'b' }).token,
      ).actor!;
      const cs = srv.env.service.changeset.submitChangeSet(
        brainAct,
        { title: '并发建部门', items: [{ itemId: 'd1', op: 'create_department', params: { name: '并发测试部' } }] },
        srv.baseUrl,
      );
      const [r1, r2] = await Promise.all([
        boss.req('POST', `/api/change-sets/${cs.changeSet.id}/approve`, {}),
        boss.req('POST', `/api/change-sets/${cs.changeSet.id}/approve`, {}),
      ]);
      const statuses = [r1.status, r2.status].sort();
      expect(statuses).toEqual([200, 409]);

      // #9 管理员发起需老板批的变更单不落入管理员自己的 pending 审批列表，且落入 submitted
      const d2 = srv.env.service.org.createDepartment(srv.env.adminUser, { name: '停用测试部' });
      srv.env.service.org.disableDepartment(srv.env.adminUser, d2.id);
      const { user: sys } = srv.env.service.org.createUser(srv.env.adminUser, { username: 'sys_tab', displayName: '管理员乙', role: 'sysadmin' });
      const sysRow = activateTestUser(srv.env, sys.id);
      const dAct = srv.env.service.org.createDepartment(srv.env.adminUser, { name: '活跃部门' });
      const mSys = srv.env.service.org.assignMembership(srv.env.adminUser, { userId: sysRow.id, departmentId: dAct.id, positionTitle: '管理' });
      const agSys = srv.env.service.agents.createAgent(sysRow, { membershipId: mSys.id, name: '管助', allowDelegate: true });
      const sysAct = srv.env.service.agents.authenticateBearerToken(
        srv.env.service.agents.issueToken(sysRow, agSys.id, { label: 's' }).token,
      ).actor!;
      srv.env.service.changeset.submitChangeSet(
        sysAct,
        { title: '请老板恢复分支', items: [{ itemId: 'e1', op: 'enable_department', params: { departmentId: d2.id } }] },
        srv.baseUrl,
      );
      expect(srv.env.service.changeset.listChangeSetsForUser(sysRow.id, 'pending').length).toBe(0);
      expect(srv.env.service.changeset.listChangeSetsForUser(sysRow.id, 'submitted').length).toBe(1);
      expect(srv.env.service.changeset.listChangeSetsForUser(srv.env.adminUser.id, 'pending').length).toBe(1);

      // #17 今日统计按本地自然日零点统计（跨午夜后不计入昨日 23:55 消息）
      const { defaultRoomId } = srv.env.service.chat.createProject(srv.env.adminUser, {
        slug: 'day-stat',
        name: '跨日统计',
        projectType: 'company',
      });
      // 把时钟设到 23:55 发一条消息，再推进 10 分钟到次日 00:05
      const baseDate = new Date(srv.env.clock.now());
      baseDate.setHours(23, 55, 0, 0);
      srv.env.clock.advance(Math.max(0, baseDate.getTime() - srv.env.clock.now()));
      srv.env.service.chat.userStartThread(srv.env.adminUser, defaultRoomId, { title: '昨晚消息', body: '内容', to: 'all' });
      expect(srv.env.service.chat.getStats(srv.env.adminUser.id).userMessagesToday).toBe(1);

      srv.env.clock.advance(10 * 60 * 1000); // 次日 00:05
      expect(srv.env.service.chat.getStats(srv.env.adminUser.id).userMessagesToday).toBe(0);
    } finally {
      await srv.close();
    }
  });

  it('#11/#12/#16 房间全 9 项覆盖与干净重置、变更单旧→新值摘要、网页手动备份不误标为定时脚本', async () => {
    const env = createTestEnv();
    try {
      const d1 = env.service.org.createDepartment(env.adminUser, { name: '设计部' });
      const d2 = env.service.org.createDepartment(env.adminUser, { name: '生产部' });
      const { user: emp } = env.service.org.createUser(env.adminUser, { username: 'lin_r2', displayName: '林知夏' });
      const lin = activateTestUser(env, emp.id);
      const mem = env.service.org.assignMembership(env.adminUser, {
        userId: lin.id,
        departmentId: d1.id,
        positionTitle: '主设计师',
      });
      env.service.org.setMembershipScopes(env.adminUser, mem.id, [{ dimension: 'brand', value: '极地羽绒' }]);

      const brain = env.service.agents.createAgent(env.adminUser, { name: '总大脑', isBrain: true, allowDelegate: true });
      const brainAct = env.service.agents.authenticateBearerToken(
        env.service.agents.issueToken(env.adminUser, brain.id, { label: 'boss' }).token,
      ).actor!;

      const { project, defaultRoomId } = env.service.chat.createProject(env.adminUser, {
        slug: 'r2-proj',
        name: '冬季企划',
        projectType: 'department',
        departmentId: d1.id,
        accessMode: 'department_default',
      });

      // #11：覆盖含 participantMsgWindowMin / participantThreadsPerHour 在内的全部 9 项，然后恢复继承
      const updated = env.service.chat.updateRoomLimits(env.adminUser, defaultRoomId, {
        threadAiStreak: 30,
        threadPerAiStreak: 8,
        participantMsgMax: 15,
        participantMsgWindowMin: 20,
        participantThreadsPerHour: 9,
        roomMsgPerHour: 80,
        roomMsgPerDay: 400,
        maxMessageChars: 5000,
        duplicateLookback: 4,
      });
      expect(Object.keys(updated.overrides).length).toBe(9);
      expect(updated.effective.participantMsgWindowMin).toBe(20);
      expect(updated.effective.participantThreadsPerHour).toBe(9);

      const reset = env.service.chat.updateRoomLimits(env.adminUser, defaultRoomId, { reset: true });
      expect(Object.keys(reset.overrides).length).toBe(0);
      expect(reset.effective.participantMsgWindowMin).toBe(reset.global.participantMsgWindowMin);
      expect(reset.effective.participantThreadsPerHour).toBe(reset.global.participantThreadsPerHour);

      // #12：set_membership_scopes 与 update_project 的服务端摘要必须明确包含旧值 → 新值
      const csDiff = env.service.changeset.submitChangeSet(
        brainAct,
        {
          title: '核对旧新值摘要',
          items: [
            {
              itemId: 's1',
              op: 'set_membership_scopes',
              params: { membershipId: mem.id, scopes: [{ dimension: 'brand', value: '轻风防晒' }] },
            },
            {
              itemId: 'p1',
              op: 'update_project',
              params: {
                projectId: project.id,
                departmentId: d2.id,
                projectType: 'cross_department',
                accessMode: 'explicit_only',
              },
            },
          ],
        },
        'https://oa.example.local',
      );
      const s1Summary = csDiff.changeSet.items.find((i) => i.itemId === 's1')!.serverSummary;
      const p1Summary = csDiff.changeSet.items.find((i) => i.itemId === 'p1')!.serverSummary;
      expect(s1Summary).toContain('brand=极地羽绒');
      expect(s1Summary).toContain('brand=轻风防晒');
      expect(p1Summary).toContain('设计部');
      expect(p1Summary).toContain('生产部');
      expect(p1Summary).toContain('department → cross_department');
      expect(p1Summary).toContain('department_default → explicit_only');

      // #16：网页手动热备份后，即使文件 mtime 略晚于备份开始时间，getSystemHealth 仍必须报告「网页手动」而非「定时脚本」，且忽略未校验孤立文件
      await env.service.org.runOnlineBackup(env.adminUser);
      const health1 = env.service.org.getSystemHealth();
      expect(health1.backupHint).toContain('网页手动');
      expect(health1.backupHint).not.toContain('定时脚本');

      // 在 backups 目录塞入一个损坏/未校验的 .db 文件，不应污染 lastBackupPath 或来源
      const fs = await import('node:fs');
      const path = await import('node:path');
      const rogueFile = path.join(env.config.dataDir, 'backups', 'bipolar-oa-rogue.db');
      fs.writeFileSync(rogueFile, 'not a sqlite file');
      const health2 = env.service.org.getSystemHealth();
      expect(health2.lastBackupPath).toBe(health1.lastBackupPath);
      expect(health2.backupHint).toContain('网页手动');
    } finally {
      env.close();
    }
  });
});
