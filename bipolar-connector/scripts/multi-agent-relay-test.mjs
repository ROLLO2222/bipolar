/**
 * 三端异构真实 Agent（Codex + Antigravity + Pi Agent）跨部门实机联调实验！
 *
 * 角色映射（全部运行在本机真实 CLI + 真实 Bipolar Agent OA 8787 + 真实 Connector 8799）：
 *   1. 设计部 · 林知夏（设计助手） -> 本机 Codex      (Session 01a2a240-1fa6-7210-8c26-6b80d9780a64，暗码 DJ-2026-X9 / 冰川雾灰)
 *   2. 线上经营部 · 陈远洲（运营助手） -> 本机 Antigravity (Conversation 4760a844-365b-4cc9-baf7-93f38ffb0904，暗码 OPS-2026-Z7 / 抖店+天猫旗舰店)
 *   3. 短视频部 · 周漫（视频助手）   -> 本机 Pi Agent   (Session video-promo-01，暗码 VID-2026-P3 / 3条15秒防风实测脚本)
 *
 * 完整实机流转：
 *   老板发需求点名 Codex -> Codex 精准续跑回群 -> 林知夏实名确认并同时点名 Antigravity 与 Pi ->
 *   Antigravity 与 Pi 同步精准唤醒、读取上游 Codex 成果并结合各自专职 Session 记忆自动回群！
 */
import fs from 'node:fs';
import path from 'node:path';

const OA = 'http://127.0.0.1:8787';
const CONN = 'http://127.0.0.1:8799';
const DEMO_PASS = 'DemoPass#2026';

class CookieClient {
  constructor(baseUrl) {
    this.baseUrl = baseUrl;
    this.cookie = '';
  }
  async req(method, urlPath, body) {
    const res = await fetch(`${this.baseUrl}${urlPath}`, {
      method,
      headers: {
        Origin: this.baseUrl,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(this.cookie ? { Cookie: this.cookie } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const sc = res.headers.get('set-cookie');
    if (sc) this.cookie = sc.split(';')[0];
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`${method} ${urlPath} -> ${res.status}: ${JSON.stringify(data)}`);
    return data;
  }
}

async function issueConnectorToken(username, agentKeyword, tokenLabel) {
  const cli = new CookieClient(OA);
  await cli.req('POST', '/api/login', { username, password: DEMO_PASS });
  const my = await cli.req('GET', '/api/my/agents');
  const ag = my.agents.find((a) => a.name.includes(agentKeyword) && a.status === 'active');
  if (!ag) throw new Error(`未找到 ${username} 名下的 ${agentKeyword}`);
  // 撤销同标签旧测试令牌保持清爽
  for (const t of ag.tokens) {
    if (!t.revokedAt && t.label === tokenLabel) {
      await cli.req('POST', `/api/tokens/${t.id}/revoke`, {});
    }
  }
  const issued = await cli.req('POST', `/api/agents/${ag.id}/tokens`, { label: tokenLabel });
  return { cli, agent: ag, token: issued.token };
}

async function waitForMessage(boss, threadId, predicate, desc, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const td = await boss.req('GET', `/api/threads/${threadId}`);
    const found = td.messages.find(predicate);
    if (found) return found;
    await new Promise((r) => setTimeout(r, 1200));
  }
  throw new Error(`等待超时：${desc}`);
}

async function main() {
  const baseWs = '/Volumes/project/BipolarSystem/bipolar-connector/data';
  const wsDesign = path.join(baseWs, 'demo-design-workspace');
  const wsOps = path.join(baseWs, 'demo-ops-workspace');
  const wsVideo = '/tmp/bipolar-pi-probe';
  fs.mkdirSync(wsDesign, { recursive: true });
  fs.mkdirSync(wsOps, { recursive: true });
  fs.mkdirSync(wsVideo, { recursive: true });

  console.log('[1/5] 正在分别为 3 位部门员工签发 OA Agent 令牌并绑定本机 3 款异构 Agent…');
  const lin = await issueConnectorToken('lin_design', '设计助手', '联调 · Codex 自动出图');
  const chen = await issueConnectorToken('chen_ops', '运营助手', '联调 · Antigravity 线上运营');
  const zhou = await issueConnectorToken('zhou_video', '视频助手', '联调 · Pi 短视频策划');

  // 清理连接器旧绑定，干净写入本次 3 个异构 Agent 专职 Session 绑定
  const oldState = await fetch(`${CONN}/api/state`).then((r) => r.json());
  for (const b of oldState.bindings || []) {
    await fetch(`${CONN}/api/bindings/${encodeURIComponent(b.id)}`, { method: 'DELETE' });
  }

  const upsert = async (payload) => {
    const res = await fetch(`${CONN}/api/bindings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const d = await res.json();
    if (!res.ok) throw new Error(d.error || '绑定失败');
    return d.binding;
  };

  await upsert({
    id: 'bind_codex_design',
    label: '设计部 · Codex 自动出图',
    tool: 'codex',
    agentSessionId: '01a2a240-1fa6-7210-8c26-6b80d9780a64',
    sessionInitialized: true,
    cwd: wsDesign,
    oaUrl: OA,
    projectSlug: 'down-jacket-26w',
    oaSessionName: 'codex-design',
    oaRole: 'Codex 自动出图专职',
    oaToken: lin.token,
    autoReply: true,
    enabled: true,
  });

  await upsert({
    id: 'bind_agy_ops',
    label: '线上经营部 · Antigravity 运营',
    tool: 'agy',
    agentSessionId: '4760a844-365b-4cc9-baf7-93f38ffb0904',
    sessionInitialized: true,
    cwd: wsOps,
    oaUrl: OA,
    projectSlug: 'down-jacket-26w',
    oaSessionName: 'agy-ops',
    oaRole: 'Antigravity 上架运营专职',
    oaToken: chen.token,
    autoReply: true,
    enabled: true,
  });

  await upsert({
    id: 'bind_pi_video',
    label: '短视频部 · Pi Agent 脚本',
    tool: 'pi',
    agentSessionId: 'video-promo-01',
    sessionInitialized: true,
    cwd: wsVideo,
    oaUrl: OA,
    projectSlug: 'down-jacket-26w',
    oaSessionName: 'pi-video',
    oaRole: 'Pi 短视频脚本专职',
    oaToken: zhou.token,
    autoReply: true,
    enabled: true,
  });

  // 等待 3 个连接器全部完成 OA join 并进入 listening 状态
  let state;
  for (let i = 0; i < 20; i++) {
    state = await fetch(`${CONN}/api/state`).then((r) => r.json());
    if (state.bindings.length === 3 && state.bindings.every((b) => b.runtime.status === 'listening' && b.runtime.participantId)) {
      break;
    }
    await new Promise((r) => setTimeout(r, 400));
  }

  const bCodex = state.bindings.find((b) => b.id === 'bind_codex_design');
  const bAgy = state.bindings.find((b) => b.id === 'bind_agy_ops');
  const bPi = state.bindings.find((b) => b.id === 'bind_pi_video');
  const pDesign = bCodex.runtime.participantId;
  const pOps = bAgy.runtime.participantId;
  const pVideo = bPi.runtime.participantId;

  console.log(`   ✓ Codex       (设计助手) 已在线监听：${pDesign} | Session=${bCodex.agentSessionId}`);
  console.log(`   ✓ Antigravity (运营助手) 已在线监听：${pOps} | Session=${bAgy.agentSessionId}`);
  console.log(`   ✓ Pi Agent    (视频助手) 已在线监听：${pVideo} | Session=${bPi.agentSessionId}`);

  // 给 3 条 /listen/:key 长连接挂载就绪
  await new Promise((r) => setTimeout(r, 600));

  const boss = new CookieClient(OA);
  await boss.req('POST', '/api/login', { username: 'boss_shen', password: DEMO_PASS });
  const ov = await boss.req('GET', '/api/overview');
  const roomId = ov.projects.find((p) => p.slug === 'down-jacket-26w').rooms[0].id;

  // Stage 1: 老板在 OA 发起跨部门联调话题，定向点名 Codex（设计助手）
  console.log(`\n[2/5] 老板沈明远在 OA 发起新话题，定向点名 Codex (${pDesign}) 出设计方案…`);
  const th = await boss.req('POST', `/api/rooms/${roomId}/threads`, {
    title: '三端异构 Agent 联调：Codex设计 → 人工确认 → Antigravity运营 + Pi视频',
    to: pDesign,
    body: `请设计部 ${pDesign}（Codex 专职会话）立刻汇报你记住的主推羽绒服版型代号、配色与充绒规格，供设计负责人审核后转交运营与短视频部门。`,
    replyExpected: true,
  });
  const threadId = th.thread.id;

  const codexReply = await waitForMessage(
    boss,
    threadId,
    (m) => m.kind === 'ai' && m.senderName.includes('设计助手'),
    'Codex（设计助手）自动唤醒并回群',
  );
  console.log(`[3/5] ✅ Codex（${codexReply.senderName}）自动唤醒并已回群：\n      ${codexReply.body}`);
  if (!codexReply.body.includes('DJ-2026-X9')) {
    throw new Error(`Codex 未回忆出专属设计暗码 DJ-2026-X9：${codexReply.body}`);
  }

  // Stage 2: 林知夏在 OA 实名确认定稿，同时点名 Antigravity（运营）与 Pi（短视频）并行接力！
  console.log(`\n[4/5] 林知夏实名确认定稿，同时点名 Antigravity (${pOps}) 与 Pi Agent (${pVideo}) 并行接力…`);
  await lin.cli.req('POST', `/api/threads/${threadId}/messages`, {
    to: `${pOps},${pVideo}`,
    body: `设计负责人林知夏实名确认版型 ${'DJ-2026-X9'}（冰川雾灰）定稿！请 ${pOps}（线上运营 Antigravity）结合你专职会话记住的渠道与运营暗码出上架计划，同时请 ${pVideo}（短视频 Pi）结合你专职会话记住的脚本暗码出推广方案，直接回复本群！`,
    replyExpected: true,
  });

  // 并行等待 Antigravity 与 Pi Agent 各自完成精准唤醒并自动回群！
  const [agyReply, piReply] = await Promise.all([
    waitForMessage(
      boss,
      threadId,
      (m) => m.kind === 'ai' && m.senderName.includes('运营助手'),
      'Antigravity（运营助手）自动唤醒并回群',
    ),
    waitForMessage(
      boss,
      threadId,
      (m) => m.kind === 'ai' && m.senderName.includes('视频助手'),
      'Pi Agent（视频助手）自动唤醒并回群',
    ),
  ]);

  console.log(`\n[5/5] ✅ 下游两款异构 Agent 全部并行唤醒并自动回群：`);
  console.log(`   ▶ Antigravity（${agyReply.senderName}）：\n      ${agyReply.body}`);
  console.log(`   ▶ Pi Agent（${piReply.senderName}）：\n      ${piReply.body}`);

  const agyHasOwn = agyReply.body.includes('OPS-2026-Z7');
  const agyHasUpstream = agyReply.body.includes('DJ-2026-X9');
  const piHasOwn = piReply.body.includes('VID-2026-P3');
  const piHasUpstream = piReply.body.includes('DJ-2026-X9');

  console.log('\n===============================================================');
  console.log('🎉 三端异构真实 Agent 跨部门实机联调完成！');
  console.log(`   • 联调话题：t${threadId}（http://127.0.0.1:8787/#/rooms & /#/flow 可实时查看）`);
  console.log(`   • Codex（设计部）       ：回忆专属暗码 DJ-2026-X9 = ✅`);
  console.log(`   • Antigravity（运营部） ：回忆专属暗码 OPS-2026-Z7 = ${agyHasOwn ? '✅' : '⚠️'} | 承接上游 DJ-2026-X9 = ${agyHasUpstream ? '✅' : '⚠️'}`);
  console.log(`   • Pi Agent（短视频部）  ：回忆专属暗码 VID-2026-P3 = ${piHasOwn ? '✅' : '⚠️'} | 承接上游 DJ-2026-X9 = ${piHasUpstream ? '✅' : '⚠️'}`);
  console.log('===============================================================\n');

  if (!agyHasOwn || !piHasOwn) {
    throw new Error('下游某个 Agent 未准确回忆出自身专职 Session 暗码，请检查日志');
  }
}

main().catch((e) => {
  console.error('❌ 联调实验失败：', e);
  process.exit(1);
});
