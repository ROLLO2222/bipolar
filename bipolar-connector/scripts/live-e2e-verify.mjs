/**
 * 100% 真实端到端实测脚本（不造假、不 Mock）：
 * 验证「在存在多个本机 Session 的情况下，OA 聊天室 @ 点名只精准唤醒绑定的那个专职 Session，
 * 保留其专属上下文记忆并自动回复进真实 Bipolar Agent OA 聊天室，同时绝不打扰无关 Session」。
 *
 * 实测步骤：
 * 1. 用真实本机 Codex CLI 创建两个完全独立的会话：
 *    - Session A（设计部·自动出图专职会话）：告诉它一条只有它知道的版型暗码「DJ-2026-X9 · 冰川雾灰 90 白鸭绒」；
 *    - Session B（员工日常无关聊天会话）：告诉它「日常写周报」，记录其文件 mtime；
 * 2. 登录运行中的 Bipolar Agent OA (http://127.0.0.1:8787)，以林知夏身份给「设计助手」签发真实令牌；
 * 3. 启动 ConnectorEngine，仅把 Session A 的 UUID 绑定到 OA 项目 down-jacket-26w 的专属会话 auto-design，并启动 /listen/:key 实时监听；
 * 4. 以老板沈明远身份在 OA 网页接口新建一条话题并 @点名该专职 participant（如 pN），询问版型暗码与配色；
 * 5. 等待 Connector 通过 /listen/:key 自动捕捉 WAKE → 精准调用 `codex exec resume <Session A UUID>` → 自动把回复通过 MCP reply 发回 OA 聊天室；
 * 6. 校验：① OA 聊天室里真的收到了来自设计助手的新回复，且包含只有 Session A 知道的「DJ-2026-X9」与「冰川雾灰」；
 *         ② 无关的 Session B 文件 mtime 100% 未变动（证明零误触）！
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ConnectorEngine } from '../src/connector.mjs';
import { runAgentSession } from '../src/runners.mjs';

const OA_URL = process.env.OA_URL || 'http://127.0.0.1:8787';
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
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) this.cookie = setCookie.split(';')[0];
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`${method} ${urlPath} -> ${res.status}: ${JSON.stringify(data)}`);
    return data;
  }
}

function findCodexSessionFile(sessionId) {
  const root = path.join(os.homedir(), '.codex', 'sessions');
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    if (!fs.existsSync(dir)) continue;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) stack.push(full);
      else if (ent.name.includes(sessionId) && ent.name.endsWith('.jsonl')) return full;
    }
  }
  return null;
}

async function main() {
  // 检查 OA 是否运行
  const hz = await fetch(`${OA_URL}/healthz`).then((r) => r.json());
  if (!hz.ok) throw new Error('bipolar-oa 未运行');
  console.log('[1/6] 已确认 Bipolar Agent OA 在线：', OA_URL);

  const workA = fs.mkdtempSync(path.join(os.tmpdir(), 'bipolar-session-A-design-'));
  const workB = fs.mkdtempSync(path.join(os.tmpdir(), 'bipolar-session-B-unrelated-'));
  const connDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bipolar-connector-e2e-'));

  const SECRET_CODE = 'DJ-2026-X9';

  console.log('[2/6] 正在用本机真实 Codex CLI 创建 2 个独立 Session（A=自动出图专职，B=无关日常聊天）…');
  const [sessA, sessB] = await Promise.all([
    runAgentSession({
      tool: 'codex',
      sessionId: '',
      cwd: workA,
      prompt: `请记住这条只属于本专职自动出图会话的内部设定：主推羽绒服版型代号是 ${SECRET_CODE}，主打配色是「冰川雾灰」，充绒为 90% 白鸭绒。现在只需回复“已记住 ${SECRET_CODE}”即可，不要执行任何命令。`,
    }),
    runAgentSession({
      tool: 'codex',
      sessionId: '',
      cwd: workB,
      prompt: '这是一个员工平时的无关闲聊会话（讨论周五聚餐）。现在只需回复“好的”即可，不要执行任何命令。',
    }),
  ]);
  if (!sessA.sessionId || !sessB.sessionId || sessA.sessionId === sessB.sessionId) {
    throw new Error(`创建双独立 Session 失败: A=${sessA.sessionId}, B=${sessB.sessionId}`);
  }
  const fileB = findCodexSessionFile(sessB.sessionId);
  const mtimeBBefore = fileB ? fs.statSync(fileB).mtimeMs : null;
  console.log(`   ✓ Session A（自动出图专职）UUID: ${sessA.sessionId}`);
  console.log(`   ✓ Session B（无关日常会话）UUID: ${sessB.sessionId}（基准 mtime=${mtimeBBefore}）`);

  // 3. 登录林知夏签发「设计助手」真实令牌，并拿到项目 down-jacket-26w 的默认房间 ID
  const lin = new CookieClient(OA_URL);
  await lin.req('POST', '/api/login', { username: 'lin_design', password: DEMO_PASS });
  const myAgents = await lin.req('GET', '/api/my/agents');
  const designAgent = myAgents.agents.find((a) => a.name.includes('设计助手') && a.status === 'active');
  if (!designAgent) throw new Error('未找到林知夏名下活跃的「设计助手」Agent');
  const tokRes = await lin.req('POST', `/api/agents/${designAgent.id}/tokens`, { label: '桌面连接器实测专用' });
  const designToken = tokRes.token;

  const boss = new CookieClient(OA_URL);
  await boss.req('POST', '/api/login', { username: 'boss_shen', password: DEMO_PASS });
  const ov = await boss.req('GET', '/api/overview');
  const proj = ov.projects.find((p) => p.slug === 'down-jacket-26w');
  if (!proj || !proj.rooms[0]) throw new Error('未找到项目 down-jacket-26w');
  const roomId = proj.rooms[0].id;
  console.log(`[3/6] 已为林知夏「${designAgent.name}」签发真实令牌，目标项目 ${proj.name} (room #${roomId})`);

  // 4. 启动 ConnectorEngine，仅绑定 Session A，开启实时 /listen/:key 监听
  const engine = new ConnectorEngine(connDataDir);
  const binding = engine.upsertBinding({
    label: '设计部 · 自动出图专职会话',
    oaUrl: OA_URL,
    oaToken: designToken,
    projectSlug: 'down-jacket-26w',
    oaSessionName: 'auto-design',
    oaRole: '自动出图专职 Session',
    tool: 'codex',
    agentSessionId: sessA.sessionId,
    sessionInitialized: true,
    cwd: workA,
    autoReply: true,
    enabled: true,
  });

  try {
    const started = await engine.startListener(binding.id);
    console.log(`[4/6] 连接器已上线并长轮询 /listen/:key：OA 身份=${started.participantId}，精准绑定 Session A (${sessA.sessionId})`);

    // 给 /listen 长轮询 400ms 挂载就绪
    await new Promise((r) => setTimeout(r, 400));

    // 5. 老板在 OA 聊天室发真实消息 @点名该专职 participant
    const thRes = await boss.req('POST', `/api/rooms/${roomId}/threads`, {
      title: '桌面连接器定向唤醒实测：提取自动出图版型代号',
      to: started.participantId,
      body: `请 ${started.participantId}（自动出图专职会话）立刻把你之前记住的羽绒服版型代号和主打配色发回本群，方便运营部与短视频部接力。`,
      replyExpected: true,
    });
    const threadId = thRes.thread.id;
    console.log(`[5/6] 老板已在 OA 聊天室发起真实话题 t${threadId} 并定向 @${started.participantId}，等待自动唤醒与回群…`);

    // 轮询等待 OA 聊天室里出现来自设计助手的新回复（最长 90s）
    const deadline = Date.now() + 90_000;
    let aiReply = null;
    while (Date.now() < deadline) {
      const td = await boss.req('GET', `/api/threads/${threadId}`);
      aiReply = td.messages.find((m) => m.kind === 'ai');
      if (aiReply) break;
      const rt = engine.getRuntime(binding.id);
      if (rt.status === 'error') {
        throw new Error(`连接器报错：${rt.logs.map((l) => l.message).join(' | ')}`);
      }
      await new Promise((r) => setTimeout(r, 1000));
    }

    if (!aiReply) throw new Error('等待超时：OA 聊天室未收到自动回复');
    console.log(`[6/6] ✅ OA 聊天室已自动收到回复（发送者：${aiReply.senderName}）：\n      "${aiReply.body}"`);

    // 强断言 1：必须准确回忆出只有 Session A 知道的暗码与配色
    if (!aiReply.body.includes(SECRET_CODE) || !aiReply.body.includes('冰川雾灰')) {
      throw new Error(`回复未包含 Session A 的专属记忆（期望 ${SECRET_CODE} + 冰川雾灰），实际：${aiReply.body}`);
    }

    // 强断言 2：无关的 Session B 必须丝毫未动
    const mtimeBAfter = fileB ? fs.statSync(fileB).mtimeMs : null;
    if (mtimeBBefore !== null && mtimeBAfter !== mtimeBBefore) {
      throw new Error(`无关 Session B 文件发生了变动（${mtimeBBefore} -> ${mtimeBAfter}）！`);
    }

    // 清理测试签发的临时令牌（保留真实回群记录供用户在 OA 里直接查看！）
    await lin.req('POST', `/api/tokens/${tokRes.tokenRecord.id}/revoke`, {});

    console.log('\n======================================================');
    console.log('🎉 实机端到端精准唤醒验证 100% 通过！');
    console.log(`   • 精准唤醒 Session A：${sessA.sessionId}（成功回忆专属暗码 ${SECRET_CODE} + 冰川雾灰）`);
    console.log(`   • 无关 Session B：${sessB.sessionId}（文件零改动，完全未被打扰）`);
    console.log(`   • OA 聊天室话题：t${threadId}（已自动回群，可在网页端直接查看！）`);
    console.log('======================================================\n');
  } finally {
    engine.stopListener(binding.id);
    fs.rmSync(workA, { recursive: true, force: true });
    fs.rmSync(workB, { recursive: true, force: true });
    fs.rmSync(connDataDir, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error('❌ 实机端到端验证失败：', e);
  process.exit(1);
});
