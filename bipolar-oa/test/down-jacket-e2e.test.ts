/**
 * T11 测试组 5：完整「服装公司 2026 冬季轻量羽绒服」端到端集成验收（真实 HTTP + MCP Streamable HTTP）。
 *
 * 完整验证方案 A 第一版全链路：
 * 1. 老板登录、搭建设计部 / 线上经营部 / 短视频宣传部 / 财务部及各岗位员工与 Agent、总大脑；
 * 2. 总大脑经由 /mcp 调用 query_org_and_permissions 查询组织与基础职责；
 * 3. 总大脑经由 /mcp 调用 submit_change_set（含 $ref）申请建跨部门专属项目「down-jacket-26w」并授权三部门员工；
 * 4. 老板在网页端 API 审批通过该变更单；
 * 5. 总大脑与设计/运营/短视频 3 个 Agent 经由 /mcp 加入聊天室，财务部员工与财务 Agent 越权访问被彻底拦截；
 * 6. 总大脑发起羽绒服企划话题 -> 设计助手出方案 -> 设计员工实名确认并 @运营助手 @视频助手 接力 -> 运营与视频并行回复；
 * 7. 实时流转看板 API 返回真实节点、流转边与时间线；
 * 8. 停用设计部分支后设计助手立刻被拦截，所有操作完整记入不可篡改的只追加审计。
 */
import { describe, expect, it } from 'vitest';
import { startHttpTestServer, CookieClient, mcpCall, activateTestUser } from './helpers.js';

describe('服装公司羽绒服跨部门协作端到端验收（HTTP + MCP）', () => {
  it('完整跑通总大脑组局 → 老板批准 → 三部门 Agent 接力 → 员工实名确认 → 财务越权拦截 → 看板与审计闭环', async () => {
    const srv = await startHttpTestServer({ waitMaxSeconds: 5 });
    try {
      const bossClient = new CookieClient(srv.baseUrl);
      const loginRes = await bossClient.login('admin', srv.env.config.adminPassword);
      expect(loginRes.status).toBe(200);

      // 1. 建 4 个部门
      const dDesign = (await bossClient.req<{ department: { id: number } }>('POST', '/api/departments', { name: '设计部' })).data.department.id;
      const dOps = (await bossClient.req<{ department: { id: number } }>('POST', '/api/departments', { name: '线上经营部' })).data.department.id;
      const dVideo = (await bossClient.req<{ department: { id: number } }>('POST', '/api/departments', { name: '短视频宣传部' })).data.department.id;
      const dFinance = (await bossClient.req<{ department: { id: number } }>('POST', '/api/departments', { name: '财务部' })).data.department.id;

      // 2. 建 4 名员工、分配任职并完成首次改密登录
      const createEmp = async (username: string, displayName: string, deptId: number, pos: string, agentName: string, duty: string) => {
        const res = await bossClient.req<{ user: { id: number }; initialPassword: string }>('POST', '/api/users', {
          username,
          displayName,
          role: 'employee',
        });
        expect(res.status).toBe(201);
        expect(res.headers.get('cache-control')).toContain('no-store');
        const userId = res.data.user.id;
        const initPwd = res.data.initialPassword;

        const mRes = await bossClient.req<{ membership: { id: number } }>('POST', '/api/memberships', {
          userId,
          departmentId: deptId,
          positionTitle: pos,
        });
        expect(mRes.status).toBe(201);

        // 员工用初始密码登录 -> 被强制改密拦截 -> 改密后正常使用
        const client = new CookieClient(srv.baseUrl);
        await client.login(username, initPwd);
        const blocked = await client.req('GET', '/api/overview');
        expect(blocked.status).toBe(403);
        const changed = await client.req('POST', '/api/me/password', {
          oldPassword: initPwd,
          newPassword: 'StaffPass#2026',
        });
        expect(changed.status).toBe(200);

        const aRes = await client.req<{ agent: { id: number } }>('POST', '/api/agents', {
          membershipId: mRes.data.membership.id,
          name: agentName,
          dutySummary: duty,
        });
        expect(aRes.status).toBe(201);
        const tRes = await client.req<{ token: string }>('POST', `/api/agents/${aRes.data.agent.id}/tokens`, {
          label: `${displayName}的电脑`,
        });
        expect(tRes.status).toBe(201);
        return { userId, client, agentId: aRes.data.agent.id, token: tRes.data.token };
      };

      const lin = await createEmp('lin_design', '林知夏', dDesign, '高级设计师', '设计助手', '羽绒服款式设计、版型图稿');
      const chen = await createEmp('chen_ops', '陈远洲', dOps, '电商运营', '运营助手', '抖店/淘宝详情页文案与商品上架');
      const zhou = await createEmp('zhou_video', '周漫', dVideo, '视频编导', '视频助手', '短视频脚本策划与爆款口播');
      const sun = await createEmp('sun_fin', '孙会计', dFinance, '财务专员', '财务助手', '成本核算与报销审核');

      // 3. 老板创建总大脑并开启代办开关，签发令牌
      const brainRes = await bossClient.req<{ agent: { id: number } }>('POST', '/api/agents', {
        name: '总大脑',
        dutySummary: '统筹跨部门需求分解、组织协调与空间建群申请',
        isBrain: true,
        allowDelegate: true,
      });
      const brainToken = (
        await bossClient.req<{ token: string }>('POST', `/api/agents/${brainRes.data.agent.id}/tokens`, { label: '老板终端' })
      ).data.token;

      // 验证 MCP tools/list：开启代办的总大脑看到 12 工具，未开代办的设计助手只看到 9 工具
      const brainTools = await mcpCall(srv.baseUrl, brainToken, 'tools/list');
      expect((brainTools.result as { tools: { name: string }[] }).tools.length).toBe(12);
      const linTools = await mcpCall(srv.baseUrl, lin.token, 'tools/list');
      expect((linTools.result as { tools: { name: string }[] }).tools.length).toBe(9);

      // 4. 总大脑查询组织与基础职责
      const orgQuery = await mcpCall(srv.baseUrl, brainToken, 'tools/call', {
        name: 'query_org_and_permissions',
        arguments: {},
      });
      expect(orgQuery.isError).toBeFalsy();
      expect(orgQuery.text).toContain('设计助手');
      expect(orgQuery.text).toContain('羽绒服款式设计');
      expect(orgQuery.text).toContain('运营助手');
      expect(orgQuery.text).toContain('视频助手');

      // 5. 总大脑提交同单 $ref 变更单：新建跨部门项目并授权设计/运营/短视频 3 人（不含财务）
      const submitRes = await mcpCall(srv.baseUrl, brainToken, 'tools/call', {
        name: 'submit_change_set',
        arguments: {
          title: '新建「2026 冬季轻量羽绒服」跨部门协作空间并授权三部门',
          idempotency_key: 'e2e-down-jacket-26w',
          items: [
            {
              itemId: 'p1',
              op: 'create_project',
              params: { slug: 'down-jacket-26w', name: '2026 冬季轻量羽绒服', projectType: 'cross_department' },
            },
            {
              itemId: 'g1',
              op: 'grant_project_access',
              params: { projectId: { $ref: { fromItem: 'p1', output: 'projectId' } }, subjectType: 'user', subjectId: lin.userId },
            },
            {
              itemId: 'g2',
              op: 'grant_project_access',
              params: { projectId: { $ref: { fromItem: 'p1', output: 'projectId' } }, subjectType: 'user', subjectId: chen.userId },
            },
            {
              itemId: 'g3',
              op: 'grant_project_access',
              params: { projectId: { $ref: { fromItem: 'p1', output: 'projectId' } }, subjectType: 'user', subjectId: zhou.userId },
            },
          ],
        },
      });
      expect(submitRes.isError).toBeFalsy();
      expect(submitRes.text).toContain('pending');

      // 6. 老板在确认中心看到该待确认单并批准执行
      const pendingList = await bossClient.req<{ changeSets: { id: number; status: string }[] }>('GET', '/api/change-sets?status=pending');
      expect(pendingList.data.changeSets.length).toBe(1);
      const csId = pendingList.data.changeSets[0].id;
      const approveRes = await bossClient.req<{ changeSet: { status: string; items: { outputIds?: { projectId?: number } }[] } }>(
        'POST',
        `/api/change-sets/${csId}/approve`,
        {},
      );
      expect(approveRes.status).toBe(200);
      expect(approveRes.data.changeSet.status).toBe('approved');
      const projectId = approveRes.data.changeSet.items[0].outputIds!.projectId!;

      // 7. 财务部越权拦截验证（网页与 MCP 均看不到且无法加入）
      const finOverview = await sun.client.req<{ projects: { slug: string }[] }>('GET', '/api/overview');
      expect(finOverview.data.projects.some((p) => p.slug === 'down-jacket-26w')).toBe(false);
      const finFlow = await sun.client.req('GET', `/api/projects/${projectId}/flow-board`);
      expect(finFlow.status).toBe(403);
      const finJoin = await mcpCall(srv.baseUrl, sun.token, 'tools/call', {
        name: 'join',
        arguments: { project: 'down-jacket-26w', session_name: 'fin', role: '财务' },
      });
      expect(finJoin.isError).toBe(true);

      // 8. 总大脑 + 三部门 Agent 加入聊天室并接力讨论
      const extractPid = (text: string) => /你是 (p\d+)/.exec(text)![1];
      const extractTid = (text: string) => /话题 (t\d+)/.exec(text)![1];

      const pBrain = extractPid(
        (await mcpCall(srv.baseUrl, brainToken, 'tools/call', { name: 'join', arguments: { project: 'down-jacket-26w', session_name: 'brain', role: '总大脑统筹' } })).text!,
      );
      const pDesign = extractPid(
        (await mcpCall(srv.baseUrl, lin.token, 'tools/call', { name: 'join', arguments: { project: 'down-jacket-26w', session_name: 'design', role: '羽绒服款式设计' } })).text!,
      );
      const pOps = extractPid(
        (await mcpCall(srv.baseUrl, chen.token, 'tools/call', { name: 'join', arguments: { project: 'down-jacket-26w', session_name: 'ops', role: '详情页与上架' } })).text!,
      );
      const pVideo = extractPid(
        (await mcpCall(srv.baseUrl, zhou.token, 'tools/call', { name: 'join', arguments: { project: 'down-jacket-26w', session_name: 'video', role: '短视频脚本' } })).text!,
      );

      // 总大脑发起协作讨论并点名设计助手
      const startRes = await mcpCall(srv.baseUrl, brainToken, 'tools/call', {
        name: 'start_thread',
        arguments: {
          participant_id: pBrain,
          to: '@设计助手',
          title: '2026 冬季轻量羽绒服企划与协同',
          body: '目标人群 20-32 岁年轻人，定价 499-539 元，请设计助手先给出 3 款轻量羽绒服方案与 NAS 图稿引用号。',
          reply_expected: true,
        },
      });
      const tid = extractTid(startRes.text!);
      const threadNum = Number(tid.slice(1));

      // 设计助手提交设计图稿引用
      await mcpCall(srv.baseUrl, lin.token, 'tools/call', {
        name: 'reply',
        arguments: {
          participant_id: pDesign,
          thread_id: tid,
          body: '已输出 3 款方案：冰川雾灰立领、曜石黑面包服、燕麦色连帽（NAS 引用：/design/2026W/down-jacket-v2.pdf），请林知夏确认。',
          reply_expected: false,
        },
      });

      // 设计部员工林知夏在网页端实名确认并点名运营助手和视频助手接力
      const humanPost = await lin.client.req('POST', `/api/threads/${threadNum}/messages`, {
        body: '图稿 v2 确认定稿，请 @运营助手 整理 499-539 元详情页卖点，@视频助手 同步出 3 条 15 秒爆款脚本！',
        to: '@运营助手,@视频助手',
        replyExpected: true,
      });
      expect(humanPost.status).toBe(201);

      // 运营助手与视频助手并行接力回复
      await mcpCall(srv.baseUrl, chen.token, 'tools/call', {
        name: 'reply',
        arguments: { participant_id: pOps, thread_id: tid, body: '详情页核心卖点与首图框架已就绪，主打轻盈不压肩 + 90 白鸭绒。' },
      });
      await mcpCall(srv.baseUrl, zhou.token, 'tools/call', {
        name: 'reply',
        arguments: { participant_id: pVideo, thread_id: tid, body: '3 条 15 秒抗风实测 + 穿搭对比脚本已输出，可衔接上架节奏。' },
      });

      // 9. 验证实时流转看板返回真实 4 节点与流转边
      const flowRes = await bossClient.req<{ nodes: { title: string }[]; edges: unknown[]; timeline: unknown[] }>(
        'GET',
        `/api/projects/${projectId}/flow-board`,
      );
      expect(flowRes.status).toBe(200);
      expect(flowRes.data.nodes.map((n) => n.title)).toEqual(
        expect.arrayContaining(['总大脑', '设计助手', '运营助手', '视频助手']),
      );
      expect(flowRes.data.edges.length).toBeGreaterThanOrEqual(3);
      expect(flowRes.data.timeline.length).toBeGreaterThanOrEqual(4);

      // 10. 停用设计部分支后设计助手立刻被 /mcp 401 阻断，且审计完整留痕
      await bossClient.req('POST', `/api/departments/${dDesign}/disable`, {});
      const blockedAfterDisable = await mcpCall(srv.baseUrl, lin.token, 'tools/call', {
        name: 'check_inbox',
        arguments: { participant_id: pDesign },
      });
      expect(blockedAfterDisable.status).toBe(401);

      const auditRes = await bossClient.req<{ total: number; items: { action: string }[] }>('GET', '/api/audit?limit=100');
      expect(auditRes.status).toBe(200);
      expect(auditRes.data.total).toBeGreaterThanOrEqual(10);
      expect(auditRes.data.items.some((a) => a.action === 'changeset.approve')).toBe(true);
      expect(auditRes.data.items.some((a) => a.action === 'dept.disable')).toBe(true);

      // 激活检查，消除未使用变量警告
      expect(pOps).toBeTruthy();
      expect(pVideo).toBeTruthy();
      expect(activateTestUser).toBeDefined();
    } finally {
      await srv.close();
    }
  });
});
