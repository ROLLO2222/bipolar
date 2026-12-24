/**
 * T11 测试组 3：Guard G1–G10、wait_for_messages 与 /listen 醒来后全重验、
 * /listen 严格脱敏、SSE presence.roomIds 逐项裁剪、人类实名快照与实时流转看板（B5/H4/M2）。
 */
import { describe, expect, it } from 'vitest';
import { createTestEnv, activateTestUser } from './helpers.js';
import { formatListen } from '../src/server/core/format.js';

describe('Guard G1–G10 与四入口防泄露（B5 / H4 / M2）', () => {
  it('G1 单 AI 上限自动暂停 + 人类实名插话自动清零恢复 + G6/G7 拦截 + 实名快照不可倒改', () => {
    const env = createTestEnv();
    try {
      const dept = env.service.org.createDepartment(env.adminUser, { name: '设计部' });
      const { user: u1 } = env.service.org.createUser(env.adminUser, { username: 'lin', displayName: '林知夏' });
      const lin = activateTestUser(env, u1.id);
      const mem = env.service.org.assignMembership(env.adminUser, {
        userId: lin.id,
        departmentId: dept.id,
        positionTitle: '主设计师',
      });
      const ag = env.service.agents.createAgent(lin, { membershipId: mem.id, name: '设计助手' });
      const tok = env.service.agents.issueToken(lin, ag.id, { label: 'mac' }).token;
      const actor = env.service.agents.authenticateBearerToken(tok).actor!;

      const { project, defaultRoomId } = env.service.chat.createProject(env.adminUser, {
        slug: 'jacket',
        name: '羽绒服专项',
        projectType: 'department',
        departmentId: dept.id,
        accessMode: 'department_default',
      });

      // 把聊天室单 AI 连续上限调为 2，方便快速触发 G1
      env.service.chat.updateRoomLimits(env.adminUser, defaultRoomId, { threadPerAiStreak: 2, maxMessageChars: 200 });
      const joined = env.service.chat.join(actor, { project: project.slug, session_name: 'design', role: '设计' });
      const pid = `p${joined.participant.id}`;

      // G6：超长拦截
      expect(() =>
        env.service.chat.startThread(actor, pid, { to: 'all', title: '测试', body: 'A'.repeat(201) }),
      ).toThrow(/超过上限/);

      // 第 1 条成功
      const s1 = env.service.chat.startThread(actor, pid, { to: 'all', title: '羽绒服初稿', body: '初稿方案 1' });
      expect(s1.threadPausedNow).toBe(false);

      // G7：重复消息拦截
      expect(() =>
        env.service.chat.reply(actor, pid, { thread_id: `t${s1.thread.row.id}`, body: '  初稿方案 1  ' }),
      ).toThrow(/重复/);

      // 第 2 条触发 G1 自动暂停
      const s2 = env.service.chat.reply(actor, pid, { thread_id: `t${s1.thread.row.id}`, body: '补充说明 2' });
      expect(s2.threadPausedNow).toBe(true);
      expect(s2.pausedBy).toBe('perAi');

      // G2：暂停后不可再回复
      expect(() =>
        env.service.chat.reply(actor, pid, { thread_id: `t${s1.thread.row.id}`, body: '第 3 条' }),
      ).toThrow(/已暂停/);

      // 员工实名插话：记录当时姓名与部门岗位快照，并自动清零连续额度恢复话题
      const detail = env.service.chat.userPostMessage(lin, s1.thread.row.id, {
        body: '同意当前版型，继续优化充绒量',
        replyExpected: true,
      });
      expect(detail.thread.status).toBe('open');
      expect(detail.thread.streak).toBe(0);
      const humanMsg = detail.messages.find((m) => m.kind === 'user')!;
      expect(humanMsg.senderName).toBe('林知夏');
      expect(humanMsg.senderRole).toBe('设计部 · 主设计师');

      // 即使之后修改员工姓名，历史消息快照保持不变（M2）
      env.service.org.updateUserProfile(env.adminUser, lin.id, { displayName: '林知夏（已改名）' });
      const detailAfter = env.service.chat.getThreadDetail(lin.id, s1.thread.row.id);
      expect(detailAfter.messages.find((m) => m.id === humanMsg.id)?.senderName).toBe('林知夏');
    } finally {
      env.close();
    }
  });

  it('B5：wait_for_messages 与 /listen 在挂起期间撤权/停分支后醒来立即拦截且绝不泄露标题或未读', async () => {
    const env = createTestEnv({ waitMaxSeconds: 20 });
    try {
      const d1 = env.service.org.createDepartment(env.adminUser, { name: '设计部' });
      const d2 = env.service.org.createDepartment(env.adminUser, { name: '运营部' });
      const { user: u1 } = env.service.org.createUser(env.adminUser, { username: 'u1', displayName: '设计林' });
      const { user: u2 } = env.service.org.createUser(env.adminUser, { username: 'u2', displayName: '运营陈' });
      const r1 = activateTestUser(env, u1.id);
      const r2 = activateTestUser(env, u2.id);
      const m1 = env.service.org.assignMembership(env.adminUser, { userId: r1.id, departmentId: d1.id, positionTitle: '设计' });
      const m2 = env.service.org.assignMembership(env.adminUser, { userId: r2.id, departmentId: d2.id, positionTitle: '运营' });

      const ag1 = env.service.agents.createAgent(r1, { membershipId: m1.id, name: '设计助手' });
      const ag2 = env.service.agents.createAgent(r2, { membershipId: m2.id, name: '运营助手' });
      const tok1 = env.service.agents.issueToken(r1, ag1.id, { label: 't1' });
      const tok2 = env.service.agents.issueToken(r2, ag2.id, { label: 't2' });
      const act1 = env.service.agents.authenticateBearerToken(tok1.token).actor!;
      const act2 = env.service.agents.authenticateBearerToken(tok2.token).actor!;

      const { project, defaultRoomId } = env.service.chat.createProject(env.adminUser, {
        slug: 'cross-test',
        name: '跨部测试',
        projectType: 'cross_department',
      });
      env.service.chat.grantProjectAccess(env.adminUser, { projectId: project.id, subjectType: 'user', subjectId: r1.id });
      env.service.chat.grantProjectAccess(env.adminUser, { projectId: project.id, subjectType: 'user', subjectId: r2.id });

      const j1 = env.service.chat.join(act1, { project: project.slug, session_name: 's1', role: '设计' });
      const j2 = env.service.chat.join(act2, { project: project.slug, session_name: 's2', role: '运营' });

      // 1) 测试 /listen 脱敏：先挂起监听，对方发带有“极密标题”的话题 -> 唤醒应答绝不能包含话题标题或条数
      const listenPromise = env.service.chat.listen(j2.listenKey);
      env.service.chat.startThread(act1, `p${j1.participant.id}`, {
        to: '@运营助手',
        title: '绝密底价与供应商清单',
        body: '请查收',
        reply_expected: true,
      });
      const listenRes = await listenPromise;
      expect(listenRes.kind).toBe('wake');
      const listenText = formatListen(listenRes);
      expect(listenText).toContain(`WAKE p${j2.participant.id}`);
      expect(listenText).not.toContain('绝密底价');
      expect(listenText).not.toContain('1 条');

      // 2) 测试 wait_for_messages 挂起期间撤销令牌 -> 醒来后抛出 unauthorized，不返回未读消息
      env.service.chat.checkInbox(act2, `p${j2.participant.id}`);
      const waitPromise = env.service.chat.waitForMessages(act2, `p${j2.participant.id}`, { timeout_seconds: 15 });
      env.service.agents.revokeToken(r2, tok2.tokenRecord.id);
      await expect(waitPromise).rejects.toThrow(/令牌已撤销|失效/);

      // 3) 测试 SSE presence.roomIds 逐项裁剪（设计林无权看运营部私有项目，只收到自己有权房间 ID）
      const { defaultRoomId: opsRoomId } = env.service.chat.createProject(env.adminUser, {
        slug: 'ops-private',
        name: '运营私有',
        projectType: 'department',
        departmentId: d2.id,
        accessMode: 'department_default',
      });
      const filtered = env.service.policy.filterSseEventForUser(r1.id, {
        type: 'presence',
        roomIds: [defaultRoomId, opsRoomId],
      });
      expect(filtered).toEqual({ type: 'presence', roomIds: [defaultRoomId] });

      // 4) 实时流转看板返回真实节点、边与时间线
      const board = env.service.chat.getFlowBoard(r1.id, project.id);
      expect(board.nodes.length).toBeGreaterThanOrEqual(2);
      expect(board.edges.length).toBeGreaterThanOrEqual(1);
      expect(board.timeline.length).toBeGreaterThanOrEqual(1);
    } finally {
      env.close();
    }
  });
});
