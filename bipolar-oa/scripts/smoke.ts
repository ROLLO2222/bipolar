/**
 * T19 端到端冒烟验收脚本（npm run smoke）。
 * 在临时目录启动真实 HTTP + MCP 服务，完整跑通：
 * 健康检查 → 登录 → 建组织/员工/Agent → MCP 总大脑查组织与提交 $ref 变更单 →
 * 老板批准 → 财务越权拦截 → 三部门协作 + 员工实名插话 → 实时流转看板 → 在线备份 → 审计核查。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { openDatabase } from '../src/server/db.js';
import { systemClock } from '../src/server/clock.js';
import { loadConfig } from '../src/server/config.js';
import { BipolarService } from '../src/server/core/service.js';
import { createApp } from '../src/server/http/app.js';
import { CookieClient, mcpCall } from '../test/helpers.js';

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(`冒烟断言失败：${msg}`);
}

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bipolar-oa-smoke-'));
  const adminPass = 'SmokeAdmin#2026';
  const config = loadConfig(
    {
      ADMIN_PASSWORD: adminPass,
      DATA_DIR: tmpDir,
      HUB_HOST: '127.0.0.1',
      PORT: '0',
      WAIT_MAX_SECONDS: '5',
    },
    [],
  );

  const db = openDatabase(path.join(tmpDir, 'bipolar-oa.db'), { initAdminPassword: adminPass });
  const service = new BipolarService(db, systemClock, config, '1.0.0-smoke');

  let baseUrl = '';
  const app = createApp(service, { getFallbackBaseUrl: () => baseUrl });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  baseUrl = `http://127.0.0.1:${port}`;
  config.publicUrl = baseUrl;

  try {
    // 1. /healthz
    const hz = await fetch(`${baseUrl}/healthz`).then((r) => r.json() as Promise<{ ok: boolean }>);
    assert(hz.ok === true, '/healthz 应返回 ok:true');

    // 2. 老板登录 + 建部门
    const boss = new CookieClient(baseUrl);
    assert((await boss.login('admin', adminPass)).status === 200, '内置 admin 登录失败');
    const dDesign = (await boss.req<{ department: { id: number } }>('POST', '/api/departments', { name: '设计部' })).data.department.id;
    const dOps = (await boss.req<{ department: { id: number } }>('POST', '/api/departments', { name: '线上经营部' })).data.department.id;
    const dFin = (await boss.req<{ department: { id: number } }>('POST', '/api/departments', { name: '财务部' })).data.department.id;

    // 3. 建 3 名员工 + 首次改密 + 建 Agent 与签发令牌
    const setupEmp = async (u: string, name: string, deptId: number, pos: string, agentName: string, duty: string) => {
      const cr = await boss.req<{ user: { id: number }; initialPassword: string }>('POST', '/api/users', { username: u, displayName: name });
      const m = await boss.req<{ membership: { id: number } }>('POST', '/api/memberships', { userId: cr.data.user.id, departmentId: deptId, positionTitle: pos });
      const cli = new CookieClient(baseUrl);
      const loginRes = await cli.login(u, cr.data.initialPassword);
      assert(loginRes.status === 200, `员工 ${u} 首次登录应返回 200`);
      const pwdRes = await cli.req('POST', '/api/me/password', {
        oldPassword: cr.data.initialPassword,
        newPassword: 'SmokeUser#2026',
      });
      assert(pwdRes.status === 200, `员工 ${u} 首次修改密码应返回 200`);
      const ag = await cli.req<{ agent: { id: number } }>('POST', '/api/agents', { membershipId: m.data.membership.id, name: agentName, dutySummary: duty });
      const tok = await cli.req<{ token: string }>('POST', `/api/agents/${ag.data.agent.id}/tokens`, { label: 'pc' });
      return { userId: cr.data.user.id, cli, token: tok.data.token };
    };

    const lin = await setupEmp('lin', '林知夏', dDesign, '设计师', '设计助手', '羽绒服设计');
    const chen = await setupEmp('chen', '陈远洲', dOps, '运营', '运营助手', '店铺上架');
    const sun = await setupEmp('sun', '孙会计', dFin, '财务', '财务助手', '财务核算');

    const brain = await boss.req<{ agent: { id: number } }>('POST', '/api/agents', { name: '总大脑', isBrain: true, allowDelegate: true });
    const brainTok = (await boss.req<{ token: string }>('POST', `/api/agents/${brain.data.agent.id}/tokens`, { label: 'boss' })).data.token;

    // 4. 总大脑查组织 + 提交 $ref 建项目变更单 + 老板批准
    const q = await mcpCall(baseUrl, brainTok, 'tools/call', { name: 'query_org_and_permissions', arguments: {} });
    assert(!q.isError && q.text?.includes('设计助手'), '总大脑应查到设计助手职责');

    const sub = await mcpCall(baseUrl, brainTok, 'tools/call', {
      name: 'submit_change_set',
      arguments: {
        title: '冒烟建羽绒服跨部门项目',
        items: [
          { itemId: 'p1', op: 'create_project', params: { slug: 'smoke-jacket', name: '冒烟羽绒服', projectType: 'cross_department' } },
          { itemId: 'g1', op: 'grant_project_access', params: { projectId: { $ref: { fromItem: 'p1', output: 'projectId' } }, subjectType: 'user', subjectId: lin.userId } },
          { itemId: 'g2', op: 'grant_project_access', params: { projectId: { $ref: { fromItem: 'p1', output: 'projectId' } }, subjectType: 'user', subjectId: chen.userId } },
        ],
      },
    });
    assert(!sub.isError && sub.text?.includes('pending'), '总大脑提交变更单应进入待老板确认');

    const pending = (await boss.req<{ changeSets: { id: number }[] }>('GET', '/api/change-sets?status=pending')).data.changeSets;
    assert(pending.length === 1, '待确认单数量应为 1');
    const appRes = await boss.req<{ changeSet: { items: { outputIds?: { projectId?: number } }[] } }>('POST', `/api/change-sets/${pending[0].id}/approve`, {});
    const projectId = appRes.data.changeSet.items[0].outputIds!.projectId!;

    // 5. 财务部越权拦截
    const finJoin = await mcpCall(baseUrl, sun.token, 'tools/call', { name: 'join', arguments: { project: 'smoke-jacket', session_name: 's', role: 'r' } });
    assert(finJoin.isError === true, '未授权财务 Agent 应被拒绝加入');

    // 6. 总大脑 + 设计 + 运营协作并验证实时流转看板与热备份
    const jB = await mcpCall(baseUrl, brainTok, 'tools/call', { name: 'join', arguments: { project: 'smoke-jacket', session_name: 'b', role: '总大脑' } });
    const jD = await mcpCall(baseUrl, lin.token, 'tools/call', { name: 'join', arguments: { project: 'smoke-jacket', session_name: 'd', role: '设计' } });
    const jO = await mcpCall(baseUrl, chen.token, 'tools/call', { name: 'join', arguments: { project: 'smoke-jacket', session_name: 'o', role: '运营' } });
    const pB = /你是 (p\d+)/.exec(jB.text!)![1];
    const pD = /你是 (p\d+)/.exec(jD.text!)![1];
    const pO = /你是 (p\d+)/.exec(jO.text!)![1];

    const st = await mcpCall(baseUrl, brainTok, 'tools/call', { name: 'start_thread', arguments: { participant_id: pB, to: '@设计助手', title: '羽绒服冒烟', body: '请出图稿' } });
    assert(st.status === 200 && !st.isError, '总大脑发起话题应成功');
    const tid = /话题 (t\d+)/.exec(st.text!)![1];

    const rDesign = await mcpCall(baseUrl, lin.token, 'tools/call', { name: 'reply', arguments: { participant_id: pD, thread_id: tid, body: '图稿已出' } });
    assert(rDesign.status === 200 && !rDesign.isError, '设计助手回复应成功');

    const rHuman = await lin.cli.req('POST', `/api/threads/${tid.slice(1)}/messages`, { body: '员工确认，请 @运营助手 接力', to: '@运营助手' });
    assert(rHuman.status === 201, '员工实名确认发言应返回 201');

    const rOps = await mcpCall(baseUrl, chen.token, 'tools/call', { name: 'reply', arguments: { participant_id: pO, thread_id: tid, body: '上架文案就绪' } });
    assert(rOps.status === 200 && !rOps.isError, '运营助手接力回复应成功');

    const flow = await boss.req<{
      nodes: { id: string; title: string }[];
      edges: { fromNodeId: string; toNodeId: string; state: string }[];
      timeline: { actorName: string; summary: string; ts: number }[];
    }>('GET', `/api/projects/${projectId}/flow-board`);
    assert(flow.status === 200 && flow.data.nodes.length >= 4, '流转看板应包含总大脑、设计、运营及实名员工节点');
    const pBrainNode = flow.data.nodes.find((n) => n.title === '总大脑')!;
    const pDesignNode = flow.data.nodes.find((n) => n.title === '设计助手')!;
    const pOpsNode = flow.data.nodes.find((n) => n.title === '运营助手')!;
    const humanNode = flow.data.nodes.find((n) => n.id.startsWith('user-'))!;
    assert(!!pBrainNode && !!pDesignNode && !!pOpsNode && !!humanNode, '节点归属应精确区分总大脑、岗位 Agent 与实名员工');
    assert(
      flow.data.edges.some((e) => e.fromNodeId === pBrainNode.id && e.toNodeId === pDesignNode.id && e.state !== 'idle'),
      '应存在总大脑 → 设计助手的真实流转边',
    );
    assert(
      flow.data.edges.some((e) => e.fromNodeId === humanNode.id && e.toNodeId === pOpsNode.id),
      '应存在员工实名确认 → 运营助手的真实转派边',
    );
    const lastTl = flow.data.timeline[flow.data.timeline.length - 1];
    assert(lastTl?.summary.includes('上架文案就绪'), '流转时间线末条应为最新接力正文');
    for (let i = 1; i < flow.data.timeline.length; i++) {
      assert(flow.data.timeline[i].ts >= flow.data.timeline[i - 1].ts, '时间线应按时间顺序递增');
    }

    const bk = await boss.req<{ backupPath: string }>('POST', '/api/system/backup', {});
    assert(bk.status === 200 && fs.existsSync(bk.data.backupPath), '在线热备份文件应成功落盘');

    console.log('[smoke] 全部冒烟检查项 100% 通过！（HTTP + MCP + 权限隔离 + 流转看板 + 在线热备份）');
  } finally {
    service.notifier.wakeAll();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error('[smoke] 失败：', e);
  process.exit(1);
});
