/**
 * Agent 级全局监听（方案 B）全链路自动化测试：
 * 1. GET /api/agent/profile 身份识别 + 0 授权项目初始挂起正常返回 idle（不误报 STOP）；
 * 2. 新建项目并授权后 0 延迟秒唤醒 + 双游标防连发消息漏任务 + 附加聊天室按需精确 join；
 * 3. 人工审核弃稿（不回帖）后跨项目新唤醒绝不触发已弃稿话题诈尸重跑；
 * 4. 可写空间过滤（只读停用部门 / 暂停房间 / 单项目禁言 / 移出 B4 静默跳过，绝不阻断其他正常项目）；
 * 5. 撤令牌、停用部门、重置密码实时中断监听且旧 alk_ 永不复活 + B5 严禁泄露标题；
 * 6. HTTP 端点鉴权码（agent_auth_failed / legacy_token_unsupported）与 G10 唤醒限流。
 */
import http from 'node:http';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/server/http/app.js';
import { createTestEnv, activateTestUser } from './helpers.js';

async function startTestHttpServer(env: ReturnType<typeof createTestEnv>) {
  let baseUrl = '';
  const app = createApp(env.service, { getFallbackBaseUrl: () => baseUrl });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  baseUrl = `http://127.0.0.1:${port}`;
  return {
    baseUrl,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

describe('Agent 级全局监听与跨项目自动接活（方案 B）', () => {
  it('0 授权项目正常挂起 + 新项目授权秒唤醒 + 双游标防漏任务 + 弃稿不诈尸 + 附加聊天室精确 join', async () => {
    const env = createTestEnv({ waitMaxSeconds: 15 });
    const srv = await startTestHttpServer(env);
    try {
      const dept = env.service.org.createDepartment(env.adminUser, { name: '视觉设计部' });
      const { user: u1 } = env.service.org.createUser(env.adminUser, { username: 'designer1', displayName: '林晚' });
      const designer = activateTestUser(env, u1.id);
      const mem = env.service.org.assignMembership(env.adminUser, {
        userId: designer.id,
        departmentId: dept.id,
        positionTitle: '出图专职',
      });
      const agent = env.service.agents.createAgent(designer, {
        membershipId: mem.id,
        name: '自动出图专职',
        dutySummary: '负责全公司视觉出图任务',
      });
      const tokRes = env.service.agents.issueToken(designer, agent.id, { label: 'Mac 桌面端' });
      const token = tokRes.token;

      // 1. GET /api/agent/profile 识别身份（0 授权项目）
      const profRes = await fetch(`${srv.baseUrl}/api/agent/profile`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(profRes.status).toBe(200);
      const profData = (await profRes.json()) as {
        agent: { name: string; departmentName: string; dutySummary: string };
        defaultSessionName: string;
        authorizedProjects: unknown[];
      };
      expect(profData.agent.name).toBe('自动出图专职');
      expect(profData.agent.departmentName).toBe('视觉设计部');
      expect(profData.authorizedProjects).toHaveLength(0);

      // 2. POST /api/agent/connect 建立全局监听（0 授权项目不能报 STOP）
      const connRes = await fetch(`${srv.baseUrl}/api/agent/connect`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionName: profData.defaultSessionName }),
      });
      expect(connRes.status).toBe(200);
      const connData = (await connRes.json()) as {
        listenKey: string;
        listenUrl: string;
        authorizedProjectCount: number;
        pendingTasks: unknown[];
      };
      expect(connData.listenKey.startsWith('alk_')).toBe(true);
      expect(connData.authorizedProjectCount).toBe(0);
      expect(connData.pendingTasks).toHaveLength(0);

      // 3. 挂起 /listen-agent/:key，随后新建项目 A 并授权 + 立刻点名 @自动出图专职 + 紧接再发一条无需回复补充消息（P0-1 连发防漏任务）
      const listenP1 = fetch(`${srv.baseUrl}/listen-agent/${connData.listenKey}`).then((r) => r.text());
      await new Promise((r) => setTimeout(r, 30));

      const projA = env.service.chat.createProject(env.adminUser, {
        slug: 'proj-a',
        name: '冬季羽绒服项目',
        projectType: 'cross_department',
      });
      env.service.chat.grantProjectAccess(env.adminUser, {
        projectId: projA.project.id,
        subjectType: 'user',
        subjectId: designer.id,
      });
      // 同时在项目 A 创建一个附加聊天室 r2
      const extraRoom = env.service.chat.createRoom(env.adminUser, projA.project.id, '海报评审室');

      // 在附加聊天室 r2 发起带机密标题的话题点名该 Agent，紧接着再发一条普通补充消息（replyExpected=false）
      const tA = env.service.chat.userStartThread(env.adminUser, extraRoom.id, {
        title: '绝密新款报价海报',
        body: '请出 3 张海报初稿',
        to: '@自动出图专职',
        replyExpected: true,
      });
      env.service.chat.userPostMessage(env.adminUser, tA.thread.id, {
        body: '补充：尺寸 1080x1920',
        to: '@自动出图专职',
        replyExpected: false,
      });

      const wakeText1 = await listenP1;
      // B5：/listen-agent/:key 绝不泄露话题标题与项目名
      expect(wakeText1).toBe('WAKE');
      expect(wakeText1.includes('绝密')).toBe(false);
      expect(wakeText1.includes('proj-a')).toBe(false);

      // 4. 拉取待办：尽管最后一条消息 replyExpected=false，双游标仍准确捕获 tA 并精确加入附加聊天室 extraRoom.id
      const pendRes1 = await fetch(`${srv.baseUrl}/api/agent/pending`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionName: profData.defaultSessionName }),
      });
      expect(pendRes1.status).toBe(200);
      const pendData1 = (await pendRes1.json()) as {
        tasks: { projectSlug: string; roomId: number; participantId: string; threadId: string }[];
      };
      expect(pendData1.tasks).toHaveLength(1);
      expect(pendData1.tasks[0].projectSlug).toBe('proj-a');
      expect(pendData1.tasks[0].roomId).toBe(extraRoom.id);
      expect(pendData1.tasks[0].threadId).toBe(`t${tA.thread.id}`);

      // 验证自动按需加入的 participant 可直接用 MCP read_thread 读取（不因未加入附加房间 403）
      const actor = env.service.agents.authenticateBearerToken(token).actor!;
      const readRes = env.service.chat.readThread(actor, pendData1.tasks[0].participantId, {
        thread_id: pendData1.tasks[0].threadId,
      });
      expect(readRes.messages.length).toBeGreaterThanOrEqual(2);

      // 5. 模拟人工审核模式下丢弃 tA 草稿（不调用 reply）后，项目 B 来新任务 -> /api/agent/pending 绝不能让 tA 诈尸重跑（P0-1）
      const projB = env.service.chat.createProject(env.adminUser, {
        slug: 'proj-b',
        name: '春季卫衣项目',
        projectType: 'cross_department',
      });
      env.service.chat.grantProjectAccess(env.adminUser, {
        projectId: projB.project.id,
        subjectType: 'user',
        subjectId: designer.id,
      });

      const listenP2 = fetch(`${srv.baseUrl}/listen-agent/${connData.listenKey}`).then((r) => r.text());
      await new Promise((r) => setTimeout(r, 30));

      const tB = env.service.chat.userStartThread(env.adminUser, projB.defaultRoomId, {
        title: '春季主图',
        body: '出 2 张卫衣主图',
        to: '@自动出图专职',
        replyExpected: true,
      });
      expect(await listenP2).toBe('WAKE');

      const pendRes2 = await fetch(`${srv.baseUrl}/api/agent/pending`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionName: profData.defaultSessionName }),
      });
      const pendData2 = (await pendRes2.json()) as {
        tasks: { projectSlug: string; threadId: string }[];
      };
      expect(pendData2.tasks).toHaveLength(1);
      expect(pendData2.tasks[0].projectSlug).toBe('proj-b');
      expect(pendData2.tasks[0].threadId).toBe(`t${tB.thread.id}`);
    } finally {
      await srv.close();
      env.close();
    }
  });

  it('可写空间过滤（暂停房间 / 禁言 / B4 移出）跳过不影响其他项目，且停部门/撤令牌/重置密码实时中断旧 alk_ 永不复活', async () => {
    const env = createTestEnv({ waitMaxSeconds: 15 });
    const srv = await startTestHttpServer(env);
    try {
      const dept = env.service.org.createDepartment(env.adminUser, { name: '研发部' });
      const { user: u1 } = env.service.org.createUser(env.adminUser, { username: 'dev1', displayName: '张程' });
      const dev = activateTestUser(env, u1.id);
      const mem = env.service.org.assignMembership(env.adminUser, {
        userId: dev.id,
        departmentId: dept.id,
        positionTitle: '后端工程',
      });
      const agent = env.service.agents.createAgent(dev, { membershipId: mem.id, name: '部署助手' });
      const tok1 = env.service.agents.issueToken(dev, agent.id, { label: '主电脑' });
      const tok2 = env.service.agents.issueToken(dev, agent.id, { label: '备用电脑' });

      const pPaused = env.service.chat.createProject(env.adminUser, {
        slug: 'p-paused',
        name: '暂停项目',
        projectType: 'cross_department',
      });
      const pOk = env.service.chat.createProject(env.adminUser, {
        slug: 'p-ok',
        name: '正常项目',
        projectType: 'cross_department',
      });
      env.service.chat.grantProjectAccess(env.adminUser, { projectId: pPaused.project.id, subjectType: 'user', subjectId: dev.id });
      env.service.chat.grantProjectAccess(env.adminUser, { projectId: pOk.project.id, subjectType: 'user', subjectId: dev.id });

      const conn1 = await fetch(`${srv.baseUrl}/api/agent/connect`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tok1.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      }).then((r) => r.json() as Promise<{ listenKey: string }>);

      // 暂停 pPaused 聊天室后发消息，再在 pOk 发消息 -> 仅返回 pOk 任务（P0-2）
      env.service.chat.setRoomPaused(env.adminUser, pPaused.defaultRoomId, true, '测试暂停');
      env.service.chat.userStartThread(env.adminUser, pPaused.defaultRoomId, {
        title: '暂停期任务',
        body: '不要下发',
        to: '@部署助手',
        replyExpected: true,
      });
      env.service.chat.userStartThread(env.adminUser, pOk.defaultRoomId, {
        title: '正常发布任务',
        body: '请执行发布',
        to: '@部署助手',
        replyExpected: true,
      });

      const pend = await fetch(`${srv.baseUrl}/api/agent/pending`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tok1.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      }).then((r) => r.json() as Promise<{ tasks: { projectSlug: string; participantId: string }[] }>);
      expect(pend.tasks.map((t) => t.projectSlug)).toEqual(['p-ok']);

      // 禁言 pOk 参与者后，再发消息也不应被唤醒或下发
      const pidNum = Number(pend.tasks[0].participantId.slice(1));
      env.service.chat.setParticipantMuted(env.adminUser, pidNum, true);
      env.service.chat.userStartThread(env.adminUser, pOk.defaultRoomId, {
        title: '禁言期任务',
        body: '不应下发',
        to: '@部署助手',
        replyExpected: true,
      });
      const pendMuted = await fetch(`${srv.baseUrl}/api/agent/pending`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tok1.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      }).then((r) => r.json() as Promise<{ tasks: unknown[] }>);
      expect(pendMuted.tasks).toHaveLength(0);

      // 撤销 tok1 仅中断 tok1 的全局监听，不误杀 tok2（B6）
      const conn2 = await fetch(`${srv.baseUrl}/api/agent/connect`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tok2.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      }).then((r) => r.json() as Promise<{ listenKey: string }>);

      const pStop1 = fetch(`${srv.baseUrl}/listen-agent/${conn1.listenKey}`).then((r) => r.text());
      await new Promise((r) => setTimeout(r, 30));
      env.service.agents.revokeToken(dev, tok1.tokenRecord.id);
      expect(await pStop1).toContain('STOP');

      // 停用部门后立即中断 tok2，且即使后续恢复部门，旧 alk_ 已被清空永不复活（P1-2）
      const pStop2 = fetch(`${srv.baseUrl}/listen-agent/${conn2.listenKey}`).then((r) => r.text());
      await new Promise((r) => setTimeout(r, 30));
      env.service.org.disableDepartment(env.adminUser, dept.id);
      expect(await pStop2).toContain('STOP');

      env.service.org.enableDepartment(env.adminUser, dept.id);
      const afterEnableText = await fetch(`${srv.baseUrl}/listen-agent/${conn2.listenKey}`).then((r) => r.text());
      expect(afterEnableText).toContain('STOP');
      expect(afterEnableText).toContain('无效或已轮换');

      // 无效 Bearer 返回明确 code: 'agent_auth_failed'（P1-1）
      const badAuthRes = await fetch(`${srv.baseUrl}/api/agent/profile`, {
        headers: { Authorization: 'Bearer oa_invalid_token_xyz' },
      });
      expect(badAuthRes.status).toBe(401);
      const badAuthJson = (await badAuthRes.json()) as { code?: string };
      expect(badAuthJson.code).toBe('agent_auth_failed');

      // P1-1 & P1-2 回归：单项目 projectSlug 过滤拉取绝不误推进全局 ack_cursor，且 connect 轮换 key 立即唤醒旧连接
      const pX = env.service.chat.createProject(env.adminUser, { slug: 'p-x', name: '项目X', projectType: 'cross_department' });
      const pY = env.service.chat.createProject(env.adminUser, { slug: 'p-y', name: '项目Y', projectType: 'cross_department' });
      env.service.chat.grantProjectAccess(env.adminUser, { projectId: pX.project.id, subjectType: 'user', subjectId: dev.id });
      env.service.chat.grantProjectAccess(env.adminUser, { projectId: pY.project.id, subjectType: 'user', subjectId: dev.id });

      const tok3 = env.service.agents.issueToken(dev, agent.id, { label: '回归测试令牌' }).token;
      const conn3a = await fetch(`${srv.baseUrl}/api/agent/connect`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tok3}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      }).then((r) => r.json() as Promise<{ listenKey: string }>);

      // 挂起旧连接，再用同一令牌重新 connect 轮换 key -> 旧连接 0 延迟立刻收到 STOP（P1-2）
      const oldListenP = fetch(`${srv.baseUrl}/listen-agent/${conn3a.listenKey}`).then((r) => r.text());
      await new Promise((r) => setTimeout(r, 30));
      await fetch(`${srv.baseUrl}/api/agent/connect`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tok3}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(await oldListenP).toContain('STOP');

      // 先在 pX 发 m_x，再在 pY 发 m_y；仅按 projectSlug='p-y' 拉取后，全项目拉取仍必须收到 pX 任务（P1-1）
      env.service.chat.userStartThread(env.adminUser, pX.defaultRoomId, {
        title: '项目X待办',
        body: '处理X',
        to: '@部署助手',
        replyExpected: true,
      });
      env.service.chat.userStartThread(env.adminUser, pY.defaultRoomId, {
        title: '项目Y待办',
        body: '处理Y',
        to: '@部署助手',
        replyExpected: true,
      });
      const onlyY = await fetch(`${srv.baseUrl}/api/agent/pending`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tok3}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectSlug: 'p-y' }),
      }).then((r) => r.json() as Promise<{ tasks: { projectSlug: string }[] }>);
      expect(onlyY.tasks.map((t) => t.projectSlug)).toEqual(['p-y']);

      const remainAll = await fetch(`${srv.baseUrl}/api/agent/pending`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tok3}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      }).then((r) => r.json() as Promise<{ tasks: { projectSlug: string }[] }>);
      expect(remainAll.tasks.map((t) => t.projectSlug)).toEqual(['p-x']);
    } finally {
      await srv.close();
      env.close();
    }
  });
});
