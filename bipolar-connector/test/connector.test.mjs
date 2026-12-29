import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { classifyStopReason, ConnectorEngine } from '../src/connector.mjs';
import { parseInboxThreads, parseJoinPendingInfo } from '../src/mcp-client.mjs';
import { buildSafeChildEnv, prepareSpawnTarget, validateSessionId } from '../src/runners.mjs';
import { redactSecrets, SecretStore } from '../src/secret-store.mjs';
import { createConnectorServer } from '../src/server.mjs';

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'bipolar-conn-test-'));
}

describe('SecretStore & 日志脱敏（P1-4 / P2-3）', () => {
  it('自动迁移旧明文 oaToken 为加密落盘，且纯 Node 模式不破坏既有密文', () => {
    const dir = makeTmpDir();
    const fp = path.join(dir, 'bindings.json');
    fs.writeFileSync(
      fp,
      JSON.stringify([{ id: 'b1', label: '设计', oaUrl: 'http://127.0.0.1:8787', oaToken: 'tok_secret_1234567890', projectSlug: 'p1', tool: 'codex' }]),
      'utf8',
    );

    const mockAdapter = {
      isAvailable: () => true,
      encrypt: (plain) => Buffer.from(`ENC:${plain}`, 'utf8').toString('base64'),
      decrypt: (b64) => {
        const s = Buffer.from(b64, 'base64').toString('utf8');
        if (!s.startsWith('ENC:')) throw new Error('bad cipher');
        return s.slice(4);
      },
    };

    const store = new SecretStore(fp, mockAdapter);
    const loaded = store.loadBindings();
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0].oaToken, 'tok_secret_1234567890');
    assert.equal(loaded[0].tokenLocked, false);

    // 确认磁盘上已无明文 oaToken
    const diskRaw = fs.readFileSync(fp, 'utf8');
    assert.equal(diskRaw.includes('tok_secret_1234567890'), false);
    assert.equal(diskRaw.includes('"tokenScheme": "safeStorage"'), true);

    // 模拟在无 safeStorage 的纯 Node 模式下加载并新增另一条绑定
    const headlessStore = new SecretStore(fp, null);
    const headlessLoaded = headlessStore.loadBindings();
    assert.equal(headlessLoaded[0].tokenLocked, true);
    assert.equal(headlessLoaded[0].oaToken, '');

    headlessLoaded.push({
      id: 'b2',
      label: '运营',
      oaUrl: 'http://127.0.0.1:8787',
      oaToken: 'tok_plain_999999',
      projectSlug: 'p1',
      tool: 'agy',
    });
    headlessStore.saveBindings(headlessLoaded);

    // 回到带 safeStorage 的桌面端：原 b1 密文必须完好无损可解密，b2 自动升级加密
    const restored = store.loadBindings();
    assert.equal(restored.length, 2);
    assert.equal(restored.find((x) => x.id === 'b1').oaToken, 'tok_secret_1234567890');
    assert.equal(restored.find((x) => x.id === 'b2').oaToken, 'tok_plain_999999');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('redactSecrets 完整剥离 Bearer / tok_ / oa_ / listen key (lk_ & alk_) / X-Connector-Secret', () => {
    const raw =
      'Authorization: Bearer my_secret_token_abc123; tok_a1_abcdef12345; oa_agent_secret_987654; http://127.0.0.1:8787/listen/lk_abc1234567890; http://127.0.0.1:8787/listen-agent/alk_xyz9876543210; X-Connector-Secret: deadbeef123456';
    const clean = redactSecrets(raw);
    assert.equal(clean.includes('my_secret_token_abc123'), false);
    assert.equal(clean.includes('tok_a1_abcdef12345'), false);
    assert.equal(clean.includes('oa_agent_secret_987654'), false);
    assert.equal(clean.includes('lk_abc1234567890'), false);
    assert.equal(clean.includes('alk_xyz9876543210'), false);
    assert.equal(clean.includes('deadbeef123456'), false);
  });
});

describe('CLI 安全校验与环境隔离（P0-1 / P1-3）', () => {
  it('validateSessionId 拦截短横线开头和命令注入字符', () => {
    assert.equal(validateSessionId('01a2a240-1fa6-7210-8c26-6b80d9780a64'), '01a2a240-1fa6-7210-8c26-6b80d9780a64');
    assert.equal(validateSessionId('video_promo.01'), 'video_promo.01');
    assert.throws(() => validateSessionId('--exec=evil'));
    assert.throws(() => validateSessionId('abc; rm -rf /'));
    assert.throws(() => validateSessionId('abc def'));
  });

  it('buildSafeChildEnv 剥离 CONNECTOR_SECRET 与 ELECTRON_* 内部变量', () => {
    const env = buildSafeChildEnv({
      PATH: '/usr/bin',
      CONNECTOR_SECRET: 'super_secret',
      ELECTRON_RUN_AS_NODE: '1',
      CHROME_CRASHPAD_PIPE_NAME: '/tmp/cp',
      CUSTOM_KEEP: 'ok',
    });
    assert.equal(env.CONNECTOR_SECRET, undefined);
    assert.equal(env.ELECTRON_RUN_AS_NODE, undefined);
    assert.equal(env.CHROME_CRASHPAD_PIPE_NAME, undefined);
    assert.equal(env.CUSTOM_KEEP, 'ok');
    assert.equal(typeof env.PATH, 'string');
  });

  it('prepareSpawnTarget 兼容 npm %dp0%、pnpm/agy %~dp0 并排除 node.exe（P1-2）', () => {
    const dir = makeTmpDir();
    fs.mkdirSync(path.join(dir, 'node_modules', 'demo'), { recursive: true });
    const cliJs = path.join(dir, 'node_modules', 'demo', 'cli.js');
    fs.writeFileSync(cliJs, '// cli', 'utf8');
    fs.writeFileSync(path.join(dir, 'node.exe'), 'fake-node', 'utf8');

    // 1. 标准 npm shim（同时含 node.exe 与 %dp0%\cli.js）
    const npmCmd = path.join(dir, 'codex.cmd');
    fs.writeFileSync(npmCmd, 'IF EXIST "%dp0%\\node.exe" (\r\n  "%dp0%\\node.exe" "%dp0%\\node_modules\\demo\\cli.js" %*\r\n)', 'utf8');
    const r1 = prepareSpawnTarget(npmCmd, ['exec'], { PATH: '' }, 'win32');
    assert.equal(r1.command, process.execPath);
    assert.equal(r1.args[0], cliJs);

    // 2. pnpm / 无尾 % 的 %~dp0 格式
    const pnpmCmd = path.join(dir, 'claude.cmd');
    fs.writeFileSync(pnpmCmd, '@node "%~dp0\\node_modules\\demo\\cli.js" %*', 'utf8');
    const r2 = prepareSpawnTarget(pnpmCmd, ['-p'], { PATH: '' }, 'win32');
    assert.equal(r2.command, process.execPath);
    assert.equal(r2.args[0], cliJs);

    // 3. 仅有 node.exe 且无真实业务脚本时必须拒绝，不得把 node.exe 当成目标 CLI
    const badCmd = path.join(dir, 'broken.cmd');
    fs.writeFileSync(badCmd, 'IF EXIST "%dp0%\\node.exe" ("%dp0%\\node.exe" %*)', 'utf8');
    assert.throws(() => prepareSpawnTarget(badCmd, ['-p'], { PATH: '' }, 'win32'));

    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('classifyStopReason 精准区分 G10/暂停、撤权移出与凭证轮换（P1-1）', () => {
    assert.equal(classifyStopReason('STOP：1 小时内自动唤醒已达上限（12 次）。'), 'paused_or_limited');
    assert.equal(classifyStopReason('STOP：系统已全局暂停'), 'paused_or_limited');
    assert.equal(classifyStopReason('STOP：你已被禁言'), 'paused_or_limited');
    assert.equal(classifyStopReason('STOP：你已失去该项目访问权限'), 'fatal_auth');
    assert.equal(classifyStopReason('STOP：你已被移出全部聊天室'), 'fatal_auth');
    assert.equal(classifyStopReason('STOP：监听凭证无效或已轮换'), 'key_expired');
  });
});

describe('OA MCP 文本精准解析（P1-1）', () => {
  it('parseInboxThreads 仅提取进行中且需要回复的多话题，忽略无需回复与已暂停话题', () => {
    const sample = [
      '未读 4 条：',
      '— t10「设计初稿」进行中 · AI连续 1/24 —',
      '[m20] 总大脑（需要你回复）：',
      '请出羽绒服初稿',
      '— t11「普通抄送」进行中 · AI连续 1/24 —',
      '[m21] 运营助手（无需回复）：',
      '同步一下进度',
      '— t12「已暂停话题」已暂停·需人工介入（管理员暂停），只读，不要回复 —',
      '[m22] 总大脑（需要你回复）：',
      '不要回复我',
      '— t13「实名员工指派」进行中 · AI连续 0/24 —',
      '[m23] 张三（实名员工·高级设计师·需要你回复）：',
      '帮我改一下颜色',
      '还有 3 条未读，再次 check_inbox 获取。',
    ].join('\n');

    const res = parseInboxThreads(sample);
    assert.deepEqual(res.replyThreadIds, ['t10', 't13']);
    assert.deepEqual(res.allOpenThreadIds, ['t10', 't11', 't13']);
    assert.equal(res.remaining, 3);
  });

  it('parseJoinPendingInfo 正确提取离线积压的进行中待回复话题', () => {
    const joinText = [
      '已加入 down-jacket-26w/默认（r2）。你是 p6 = 设计助手。',
      '等你回复的话题（2）：',
      '- t3「设计确认」进行中 · AI连续 1/24 · 发起人 沈明远',
      '  最后一条 [m9] 沈明远：请回复',
      '- t4「旧已停话题」已暂停·需人工介入（G1），只读，不要回复 · 发起人 总大脑',
      '用 reply(thread_id) 回复；需要完整历史用 read_thread。',
      '你有 2 条未读，用 check_inbox 查看。',
    ].join('\n');

    const info = parseJoinPendingInfo(joinText);
    assert.deepEqual(info.pendingThreadIds, ['t3']);
    assert.equal(info.unreadCount, 2);
  });
});

describe('ConnectorEngine 互斥队列与草稿保护（P1-1 / P1-2）', () => {
  it('并行多话题顺序消费，运行期新唤醒合并排队不重叠，待审草稿绝不被新唤醒覆盖', async () => {
    const dir = makeTmpDir();
    let inboxStep = 0;
    const repliesSent = [];
    let activeRuns = 0;
    let maxConcurrency = 0;

    const fakeMcp = {
      joinOaRoom: async () => ({ participantId: 'p9', listenUrl: null, pendingThreadIds: [], unreadCount: 0 }),
      mcpCall: async (_url, _tok, tool, args) => {
        if (tool === 'check_inbox') {
          inboxStep += 1;
          if (inboxStep === 1) {
            return [
              '未读 2 条：',
              '— t1「话题一」进行中 · AI连续 0/24 —',
              '[m1] 总大脑（需要你回复）：',
              '任务1',
              '— t2「话题二」进行中 · AI连续 0/24 —',
              '[m2] 总大脑（需要你回复）：',
              '任务2',
            ].join('\n');
          }
          return '没有未读消息。';
        }
        if (tool === 'read_thread') {
          return `上下文 ${args.thread_id}`;
        }
        if (tool === 'reply') {
          repliesSent.push({ threadId: args.thread_id, body: args.body });
          return '已回复';
        }
        return '';
      },
    };

    const fakeRunner = async ({ prompt }) => {
      activeRuns += 1;
      maxConcurrency = Math.max(maxConcurrency, activeRuns);
      await new Promise((r) => setTimeout(r, 30));
      activeRuns -= 1;
      const tid = /上下文\s+(t\d+)/.exec(prompt)?.[1] || 'unknown';
      return { sessionId: 'sess-fixed-01', replyText: `完成 ${tid}`, exitCode: 0 };
    };

    const engine = new ConnectorEngine(dir, { mcpClient: fakeMcp, sessionRunner: fakeRunner });
    const created = engine.upsertBinding({
      label: '审核模式助手',
      oaUrl: 'http://127.0.0.1:8787',
      oaToken: 'tok_demo_abcdef123456',
      projectSlug: 'down-jacket-26w',
      tool: 'codex',
      autoReply: false,
      enabled: false,
    });

    // 触发首次唤醒：生成 t1 草稿并停在 pending_review（t2 留在队列）
    const p1 = engine.enqueueWake(created.id);
    // 在运行中途再发一次并发唤醒：必须入队不并发
    const p2 = engine.enqueueWake(created.id);
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r2.queued, true);
    assert.equal(maxConcurrency, 1);
    assert.equal(r1.threadId, 't1');

    let state = engine.getPublicState()[0];
    assert.equal(state.runtime.status, 'pending_review');
    assert.equal(state.runtime.pendingDraft.threadId, 't1');
    assert.equal(state.runtime.pendingDraft.body, '完成 t1');

    // 待审期间再来一次新唤醒：绝不能覆盖 t1 草稿
    const r3 = await engine.enqueueWake(created.id);
    assert.equal(r3.queued, true);
    state = engine.getPublicState()[0];
    assert.equal(state.runtime.pendingDraft.threadId, 't1');

    // 审核放行 t1 后，自动接续处理队里的 t2 并生成 t2 草稿
    await engine.approveDraftAndSend(created.id, '员工润色版 t1');
    await new Promise((r) => setTimeout(r, 120));
    assert.deepEqual(repliesSent, [{ threadId: 't1', body: '员工润色版 t1' }]);
    state = engine.getPublicState()[0];
    assert.equal(state.runtime.pendingDraft.threadId, 't2');
    assert.equal(state.runtime.pendingDraft.body, '完成 t2');

    // 丢弃 t2 草稿后回到 stopped
    engine.discardDraft(created.id);
    state = engine.getPublicState()[0];
    assert.equal(state.runtime.pendingDraft, null);
    assert.equal(state.runtime.status, 'stopped');

    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('全项目模式（scopeMode=all）跨项目串行接活、待审草稿绑定原 participantId 不串群、带意见重跑锁定原项目、同令牌双全局绑定拦截', async () => {
    const dir = makeTmpDir();
    let pendingCall = 0;
    const repliesSent = [];
    const runnerPrompts = [];

    const fakeMcp = {
      connectOaAgentGlobal: async () => ({
        agent: { id: 3, name: '自动出图专职', departmentName: '设计部' },
        sessionName: 'worker-3',
        role: '视觉出图',
        listenKey: 'alk_demo_123456',
        listenUrl: 'http://127.0.0.1:8787/listen-agent/alk_demo_123456',
        globalPaused: false,
        authorizedProjectCount: 2,
        pendingTasks: [],
      }),
      fetchOaAgentPending: async () => {
        pendingCall += 1;
        if (pendingCall === 1) {
          return {
            authorizedProjectCount: 2,
            tasks: [
              { projectSlug: 'proj-a', projectName: '羽绒服项目', roomId: 1, roomName: '默认', participantId: 'p11', threadId: 't10', threadTitle: '主图出图', latestMessageId: 100 },
              { projectSlug: 'proj-b', projectName: '卫衣项目', roomId: 2, roomName: '默认', participantId: 'p22', threadId: 't20', threadTitle: '海报出图', latestMessageId: 101 },
            ],
          };
        }
        return { authorizedProjectCount: 2, tasks: [] };
      },
      mcpCall: async (_url, _tok, tool, args) => {
        if (tool === 'read_thread') {
          return `来自 ${args.participant_id} 的 ${args.thread_id} 上下文`;
        }
        if (tool === 'reply') {
          repliesSent.push({ participantId: args.participant_id, threadId: args.thread_id, body: args.body });
          return '已回复';
        }
        return '';
      },
    };

    const fakeRunner = async ({ prompt }) => {
      runnerPrompts.push(prompt);
      const tid = /话题：(t\d+)/.exec(prompt)?.[1] || 'unknown';
      const hasGuide = prompt.includes('改为极简黑白风格');
      return { sessionId: 'codex-global-01', replyText: hasGuide ? `黑白版 ${tid}` : `初版 ${tid}`, exitCode: 0 };
    };

    const engine = new ConnectorEngine(dir, { mcpClient: fakeMcp, sessionRunner: fakeRunner });

    // 1. 不传 projectSlug 默认推导为 scopeMode='all'
    const b1 = engine.upsertBinding({
      label: '自动出图专职',
      oaUrl: 'http://127.0.0.1:8787',
      oaToken: 'oa_global_secret_111111',
      tool: 'codex',
      autoReply: false,
      enabled: true,
    });
    assert.equal(b1.scopeMode, 'all');
    assert.equal(b1.projectSlug, '');

    // 2. 同机同令牌再建第二条启用的全项目绑定 -> 必须拦截防互踢
    assert.throws(
      () =>
        engine.upsertBinding({
          label: '重复绑定',
          oaUrl: 'http://127.0.0.1:8787',
          oaToken: 'oa_global_secret_111111',
          scopeMode: 'all',
          tool: 'codex',
          enabled: true,
        }),
      /同一张 OA 令牌/,
    );

    // 2b. 即使以 enabled=false 保存第二条同令牌全项目绑定，手动 startListener 也必须拦截（P1-2）
    const bDupDisabled = engine.upsertBinding({
      label: '禁用态同令牌绑定',
      oaUrl: 'http://127.0.0.1:8787',
      oaToken: 'oa_global_secret_111111',
      scopeMode: 'all',
      tool: 'codex',
      enabled: false,
    });
    await assert.rejects(() => engine.startListener(bDupDisabled.id), /同一张 OA 令牌/);

    // 3. 拉起唤醒：应先处理 proj-a(p11, t10) 生成待审草稿，proj-b(p22, t20) 留在队列
    await engine.enqueueWake(b1.id);
    let pub = engine.getPublicState()[0];
    assert.equal(pub.runtime.status, 'pending_review');
    assert.equal(pub.runtime.pendingDraft.projectSlug, 'proj-a');
    assert.equal(pub.runtime.pendingDraft.participantId, 'p11');
    assert.equal(pub.runtime.pendingDraft.threadId, 't10');
    assert.equal(runnerPrompts[0].includes('羽绒服项目'), true);

    // 4. 针对 proj-a 草稿补充人工指导意见重跑：必须锁定 proj-a(p11, t10) 绝不串到队列里的 proj-b
    await engine.enqueueWake(b1.id, { guidanceNote: '改为极简黑白风格', manual: true });
    pub = engine.getPublicState()[0];
    assert.equal(pub.runtime.pendingDraft.projectSlug, 'proj-a');
    assert.equal(pub.runtime.pendingDraft.participantId, 'p11');
    assert.equal(pub.runtime.pendingDraft.body, '黑白版 t10');

    // 5. 审核放行 proj-a 后，原路发回 p11/t10，并自动消费队里的 proj-b(p22, t20)
    await engine.approveDraftAndSend(b1.id);
    await new Promise((r) => setTimeout(r, 80));
    assert.deepEqual(repliesSent, [{ participantId: 'p11', threadId: 't10', body: '黑白版 t10' }]);
    pub = engine.getPublicState()[0];
    assert.equal(pub.runtime.pendingDraft.projectSlug, 'proj-b');
    assert.equal(pub.runtime.pendingDraft.participantId, 'p22');
    assert.equal(pub.runtime.pendingDraft.threadId, 't20');

    // 6. 放行 proj-b -> 严格发回 p22/t20
    await engine.approveDraftAndSend(b1.id);
    assert.deepEqual(repliesSent[1], { participantId: 'p22', threadId: 't20', body: '初版 t20' });

    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('本地 HTTP 安全边界（P0-2）', () => {
  it('拦截无密钥、错误 Host、跨站 Origin/Sec-Fetch-Site，且 POST /api/bindings 绝不回显明文令牌', async () => {
    const dir = makeTmpDir();
    const srv = await createConnectorServer({
      dataDir: dir,
      port: 0,
      secret: 'unit_test_secret_0123456789abcdef',
      autoStartListeners: false,
    });

    try {
      // 1. 缺密钥 -> 401（包含 /api/stream）
      const rNoSecret = await fetch(`${srv.url}/api/state`);
      assert.equal(rNoSecret.status, 401);
      const rStreamNoSecret = await fetch(`${srv.url}/api/stream`);
      assert.equal(rStreamNoSecret.status, 401);

      // 2. 跨站 Origin -> 403
      const rCrossOrigin = await fetch(`${srv.url}/api/state`, {
        headers: { 'X-Connector-Secret': srv.secret, Origin: 'https://evil.example.com' },
      });
      assert.equal(rCrossOrigin.status, 403);

      // 3. Sec-Fetch-Site: cross-site -> 403
      const rCrossSite = await fetch(`${srv.url}/api/state`, {
        headers: { 'X-Connector-Secret': srv.secret, 'Sec-Fetch-Site': 'cross-site' },
      });
      assert.equal(rCrossSite.status, 403);

      // 4. 正确密钥新建绑定 -> 201 且响应绝不回显明文 oaToken
      const rawToken = 'tok_super_secret_should_never_echo_999';
      const rCreate = await fetch(`${srv.url}/api/bindings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Connector-Secret': srv.secret },
        body: JSON.stringify({
          label: '安全测试助手',
          oaUrl: 'http://127.0.0.1:8787',
          oaToken: rawToken,
          projectSlug: 'demo',
          tool: 'codex',
          enabled: false,
        }),
      });
      assert.equal(rCreate.status, 201);
      const bodyText = await rCreate.text();
      assert.equal(bodyText.includes(rawToken), false);
      const parsed = JSON.parse(bodyText);
      assert.equal(parsed.binding.oaToken, undefined);
      assert.equal(parsed.binding.tokenMasked.startsWith('tok_su'), true);
    } finally {
      await srv.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('POST /api/oa/projects 支持编辑态严格同地址复用令牌，拦截跨源/跨子路径/锁态并彻底脱敏 oa_ 令牌', async () => {
    const dir = makeTmpDir();
    const fetchedCalls = [];
    let shouldFailWithSecret = false;
    const rawToken = 'oa_saved_binding_secret_88888';

    // 预置一条 safeStorage 锁态绑定（无 cryptoAdapter 时处于 tokenLocked）
    fs.writeFileSync(
      path.join(dir, 'bindings.json'),
      JSON.stringify([
        {
          id: 'bind_locked',
          label: '锁态绑定',
          oaUrl: 'https://corp.example.com/oa-prod',
          tokenEnc: 'ZHVtbXk=',
          tokenScheme: 'safeStorage',
          projectSlug: 'demo',
          tool: 'codex',
          enabled: false,
        },
      ]),
      'utf8',
    );

    const srv = await createConnectorServer({
      dataDir: dir,
      port: 0,
      secret: 'unit_test_secret_projects_123456',
      autoStartListeners: false,
      projectsFetcher: async (oaUrl, token) => {
        fetchedCalls.push({ oaUrl, token });
        if (shouldFailWithSecret) {
          throw new Error(`Upstream rejected token=${token}`);
        }
        return {
          projects: [{ slug: 'down-jacket-26w', name: '羽绒服', typeLabel: '协作项目' }],
          rawText: `debug rawText leaking ${token}`,
        };
      },
    });

    try {
      const rCreate = await fetch(`${srv.url}/api/bindings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Connector-Secret': srv.secret },
        body: JSON.stringify({
          label: '拉取测试',
          oaUrl: 'https://corp.example.com/oa-prod/',
          oaToken: rawToken,
          projectSlug: 'demo',
          tool: 'codex',
          enabled: false,
        }),
      });
      const created = (await rCreate.json()).binding;

      // 1. 缺令牌且无 bindingId -> 400 + needToken
      const rMissing = await fetch(`${srv.url}/api/oa/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Connector-Secret': srv.secret },
        body: JSON.stringify({ oaUrl: 'https://corp.example.com/oa-prod' }),
      });
      assert.equal(rMissing.status, 400);
      assert.equal((await rMissing.json()).needToken, true);

      // 2. 非法端口 / 查询串地址 -> 400 且不带 needToken
      const rBadUrl = await fetch(`${srv.url}/api/oa/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Connector-Secret': srv.secret },
        body: JSON.stringify({ oaUrl: 'http://127.0.0.1:8787a', bindingId: created.id }),
      });
      assert.equal(rBadUrl.status, 400);
      assert.equal((await rBadUrl.json()).needToken, undefined);

      // 3. 不存在的 bindingId -> 404 + needToken
      const rNotFound = await fetch(`${srv.url}/api/oa/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Connector-Secret': srv.secret },
        body: JSON.stringify({ oaUrl: 'https://corp.example.com/oa-prod', bindingId: 'bind_missing' }),
      });
      assert.equal(rNotFound.status, 404);
      assert.equal((await rNotFound.json()).needToken, true);

      // 4. 锁态 bindingId -> 400 + needToken
      const rLocked = await fetch(`${srv.url}/api/oa/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Connector-Secret': srv.secret },
        body: JSON.stringify({ oaUrl: 'https://corp.example.com/oa-prod', bindingId: 'bind_locked' }),
      });
      assert.equal(rLocked.status, 400);
      assert.equal((await rLocked.json()).needToken, true);

      // 5. 同源但不同子路径 / 协议降级 -> 400 + needToken 且严禁外发令牌
      for (const badTarget of ['https://corp.example.com/oa-staging', 'http://corp.example.com/oa-prod', 'https://evil.example.com/oa-prod']) {
        const rDiff = await fetch(`${srv.url}/api/oa/projects`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Connector-Secret': srv.secret },
          body: JSON.stringify({ oaUrl: badTarget, bindingId: created.id }),
        });
        assert.equal(rDiff.status, 400);
        assert.equal((await rDiff.json()).needToken, true);
      }
      assert.equal(fetchedCalls.length, 0);

      // 6. 编辑态严格同基础地址 -> 200 复用已保存令牌，且响应剥离 rawText、绝不回显明文令牌
      const rReuse = await fetch(`${srv.url}/api/oa/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Connector-Secret': srv.secret },
        body: JSON.stringify({ oaUrl: 'https://corp.example.com/oa-prod', bindingId: created.id }),
      });
      assert.equal(rReuse.status, 200);
      const reuseText = await rReuse.text();
      assert.equal(reuseText.includes(rawToken), false);
      const reuseData = JSON.parse(reuseText);
      assert.equal(reuseData.rawText, undefined);
      assert.equal(reuseData.projects.length, 1);
      assert.equal(fetchedCalls.length, 1);
      assert.equal(fetchedCalls[0].oaUrl, 'https://corp.example.com/oa-prod');
      assert.equal(fetchedCalls[0].token, rawToken);

      // 7. 上游报错包含 oa_ 原始令牌时 -> 错误响应彻底脱敏，绝不回显明文令牌
      shouldFailWithSecret = true;
      const rErr = await fetch(`${srv.url}/api/oa/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Connector-Secret': srv.secret },
        body: JSON.stringify({ oaUrl: 'https://corp.example.com/oa-prod', bindingId: created.id }),
      });
      assert.equal(rErr.status, 400);
      const errText = await rErr.text();
      assert.equal(errText.includes(rawToken), false);
      assert.equal(errText.includes('[已脱敏]'), true);
    } finally {
      await srv.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('POST /api/oa/agent-profile 支持身份识别、编辑态同地址复用与异常脱敏', async () => {
    const dir = makeTmpDir();
    const rawToken = 'oa_profile_secret_777777';
    let failMode = false;
    const srv = await createConnectorServer({
      dataDir: dir,
      port: 0,
      secret: 'unit_test_secret_profile_123456',
      autoStartListeners: false,
      profileFetcher: async (_oaUrl, token) => {
        if (failMode) throw new Error(`Auth failed for ${token}`);
        return {
          legacyOaServer: false,
          legacyTokenUnsupported: false,
          agent: {
            id: 5,
            name: '自动出图专职',
            dutySummary: '负责视觉出图',
            isBrain: false,
            departmentName: '设计部',
            positionTitle: '视觉设计师',
            ownerDisplayName: '林晚',
          },
          defaultSessionName: 'worker-5',
          authorizedProjects: [{ slug: 'proj-a', name: '冬季羽绒服', typeLabel: '跨部门' }],
        };
      },
    });

    try {
      const rCreate = await fetch(`${srv.url}/api/bindings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Connector-Secret': srv.secret },
        body: JSON.stringify({
          label: '出图',
          oaUrl: 'https://oa.corp.local/hub',
          oaToken: rawToken,
          scopeMode: 'all',
          tool: 'codex',
          enabled: false,
        }),
      });
      assert.equal(rCreate.status, 201);
      const created = (await rCreate.json()).binding;

      // 1. 编辑态同地址复用令牌成功识别身份
      const rOk = await fetch(`${srv.url}/api/oa/agent-profile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Connector-Secret': srv.secret },
        body: JSON.stringify({ oaUrl: 'https://oa.corp.local/hub/', bindingId: created.id }),
      });
      assert.equal(rOk.status, 200);
      const okJson = await rOk.json();
      assert.equal(okJson.agent.name, '自动出图专职');
      assert.equal(okJson.authorizedProjects.length, 1);

      // 2. 跨子路径拒绝复用
      const rCross = await fetch(`${srv.url}/api/oa/agent-profile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Connector-Secret': srv.secret },
        body: JSON.stringify({ oaUrl: 'https://oa.corp.local/other', bindingId: created.id }),
      });
      assert.equal(rCross.status, 400);
      assert.equal((await rCross.json()).needToken, true);

      // 3. 异常响应彻底脱敏 oa_ 令牌
      failMode = true;
      const rFail = await fetch(`${srv.url}/api/oa/agent-profile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Connector-Secret': srv.secret },
        body: JSON.stringify({ oaUrl: 'https://oa.corp.local/hub', bindingId: created.id }),
      });
      assert.equal(rFail.status, 400);
      const failText = await rFail.text();
      assert.equal(failText.includes(rawToken), false);
      assert.equal(failText.includes('[已脱敏]'), true);
    } finally {
      await srv.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

import http from 'node:http';
import vm from 'node:vm';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { OaAccountStore, OaHttpClient, normalizeOaBaseUrl } from '../src/oa-account.mjs';
import { MediaTicketStore } from '../src/oa-nas-proxy.mjs';
import { McpInstaller } from '../src/mcp-installer.mjs';
import { parseThreadContextText } from '../src/mcp-client.mjs';
import { buildAndSyncManifest } from '../scripts/generate-manifest.mjs';

const MB = 1024 ** 2;
const employee = {
  id: 8, username: 'staff', displayName: '员工甲',
  memberships: [
    { departmentId: 1, departmentName: '设计', positionTitle: '主管', status: 'active', isDeptHead: 1 },
    { departmentId: 2, departmentName: '研发', status: 'ended' },
  ],
};
const base = 'https://oa.example.test/hub';
const credentials = { oaUrl: base + '/', username: 'staff', password: 'only-in-transit' };
function loginResponse(extra = {}) {
  const response = Response.json({ user: employee, ...extra });
  response.headers.append('Set-Cookie', 'other=abc; HttpOnly');
  response.headers.append('Set-Cookie', 'bipolar_oa_session=; Max-Age=0');
  response.headers.append('Set-Cookie', 'bipolar_oa_session=demo-session; Path=/; HttpOnly');
  return response;
}

function temp(t) {
  const dir = makeTmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function fixture(t, remote, options = {}) {
  const dir = temp(t);
  const srv = await createConnectorServer({
    port: 0, dataDir: dir, homeDir: dir, autoStartListeners: false, ...options,
    fetchImpl: async (url, opts) => {
      assert.equal(opts.redirect, 'manual');
      assert.equal(opts.headers?.Origin, undefined);
      if (url.endsWith('/api/login')) return loginResponse();
      assert.equal(opts.headers.Cookie, 'bipolar_oa_session=demo-session');
      if (url.endsWith('/api/logout')) return Response.json({});
      return remote(url, opts);
    },
  });
  t.after(() => srv.close());
  const call = (route, method = 'GET', data, headers = {}) => fetch(srv.url + '/api/' + route, {
    method, headers: { 'X-Connector-Secret': srv.secret, 'Content-Type': 'application/json', ...headers },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  assert.equal((await call('oa/auth/login', 'POST', credentials)).status, 200);
  return { dir, srv, call, proxy: srv.nasProxy };
}

async function until(fn) {
  for (let i = 0; i < 300; i++) {
    const value = fn();
    if (value) return value;
    await delay(10);
  }
  assert.fail('等待异步状态超时');
}

const taskState = (proxy, task) => proxy.getTransfers().find(v => v.taskId === task.taskId);
const finished = (proxy, task) => until(() => {
  const item = taskState(proxy, task);
  return item && ['completed', 'failed', 'canceled'].includes(item.status) && item;
});

describe('员工 OA 会话', () => {
  it('加密会话、锁态不可覆写、部门映射、首次改密与手动重定向', async t => {
    const fp = path.join(temp(t), 'oa-account.json');
    const adapter = {
      isAvailable: () => true,
      encrypt: s => Buffer.from('test:' + s).toString('base64'),
      decrypt: s => Buffer.from(s, 'base64').toString().slice(5),
    };
    const store = new OaAccountStore(fp, adapter);
    let session = { user: employee, loggedIn: true };
    const client = new OaHttpClient(store, { fetchImpl: async (url, opts) => {
      assert.equal(opts.redirect, 'manual');
      assert.ok(url.startsWith(base + '/api/'));
      if (url.endsWith('/login')) return loginResponse({ mustChangePassword: true });
      assert.equal(opts.headers.Cookie, 'bipolar_oa_session=demo-session');
      if (url.endsWith('/session')) return Response.json(session);
      return Response.json({ code: 'must_change_password' }, { status: 403 });
    } });
    const account = await client.login(credentials);
    assert.equal(account.mustChangePassword, true);
    assert.deepEqual(account.departments, [{ id: 1, name: '设计', positionTitle: '主管', isDeptHead: true }]);
    const disk = fs.readFileSync(fp, 'utf8');
    assert.match(disk, /safeStorage/);
    assert.doesNotMatch(disk + JSON.stringify(account), /demo-session|only-in-transit/);
    if (process.platform !== 'win32') assert.equal(fs.statSync(fp).mode & 0o777, 0o600);
    const locked = new OaAccountStore(fp);
    assert.equal(locked.getPublicState().cookieLocked, true);
    assert.throws(() => locked.clear(), /锁定/);
    assert.equal(fs.readFileSync(fp, 'utf8'), disk);
    assert.equal(new OaAccountStore(fp, adapter).getCredentials().cookie, 'bipolar_oa_session=demo-session');
    assert.equal((await client.refreshSession()).mustChangePassword, false);
    await assert.rejects(client.requestJson('/api/nas/status'), { statusCode: 403 });
    assert.ok(store.getPublicState().mustChangePassword);
    session = { loggedIn: false, user: null };
    assert.equal((await client.refreshSession()).sessionExpired, true);
    for (const bad of ['https://a:b@test', 'https://test?a', 'https://test#', 'file:///tmp']) assert.equal(normalizeOaBaseUrl(bad), null);
    const secret = 'f'.repeat(64);
    for (const prefix of ['Cookie: ', 'Set-Cookie: ', 'X-Desktop-Internal-Secret: ', 'bipolar_oa_session=', '/media/']) {
      assert.ok(!redactSecrets(prefix + secret).includes(secret));
    }
  });

  it('401 过期、Headless 权限、状态事件及跨账号迟到响应', async t => {
    let finish;
    const { srv, call, dir } = await fixture(t, async url => url.endsWith('session')
      ? new Promise(resolve => { finish = resolve; }) : Response.json({}, { status: 401 }));
    const account = srv.oaAccountStore;
    const changes = [];
    account.subscribe(state => changes.push(state));
    const state = await (await call('state')).json();
    assert.equal(state.capabilities.isDesktop, false);
    assert.deepEqual(state.transfers, []);
    assert.ok(state.oaAccount.loggedIn);
    assert.doesNotMatch(JSON.stringify(state), /demo-session/);
    if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dir, 'oa-account.json')).mode & 0o777, 0o600);
    const stale = srv.oaClient.refreshSession();
    await srv.oaClient.login(credentials);
    finish(Response.json({ user: null, loggedIn: false }));
    await assert.rejects(stale, /会话已变更/);
    assert.ok(account.getPublicState().loggedIn);
    assert.equal((await call('nas/status')).status, 401);
    assert.equal(changes.at(-1).sessionExpired, true);
  });
});

describe('媒体票据与独立响应头', () => {
  it('300 秒滑动、1 小时硬上限、120 秒下载、撤销与容量淘汰', async () => {
    let now = 0;
    const store = new MediaTicketStore(() => now);
    const issue = mode => store.issue({ mode, spaceId: 1, relPath: 'a', accountEpoch: 3, oaUrl: base });
    const key = issue('preview');
    assert.match(key, /^[a-f0-9]{64}$/);
    const download = issue('download');
    now = 120_000;
    assert.equal(store.resolve(download, 3), null);
    for (now = 200_000; now < 3_600_000; now += 200_000) assert.ok(store.resolve(key, 3));
    assert.equal(store.resolve(key, 3), null);
    const old = issue('preview');
    for (let i = 0; i < 256; i++) issue('preview');
    assert.equal(store.resolve(old, 3), null);
    assert.equal(store.resolve(issue('preview'), 4), null);
    const retry = issue('download');
    store.scheduleRevoke(retry, 5);
    await delay(10);
    assert.equal(store.resolve(retry, 3), null);
  });

  it('实际 GET、HEAD、重复 Range、拒绝活动内容、下载沙箱、登出失效', async t => {
    let type = 'application/pdf';
    let status = 200;
    const { srv, call } = await fixture(t, async (_, opts) => {
      const range = opts.headers.Range;
      return new Response('ab', { status: range ? 206 : status, headers: {
        'Content-Type': type + '; charset=utf-8', 'Content-Range': 'bytes 0-1/2',
        'Set-Cookie': 'leak=123', 'X-Untrusted': 'no', 'Content-Length': '2', 'Accept-Ranges': 'bytes',
      } });
    });
    const issue = async mode => (await (await call('nas/spaces/2/media-ticket', 'POST', { path: "测试'1", mode })).json());
    const { url, ticket } = await issue('preview');
    const media = opts => fetch(srv.url + url, opts);
    const page = await fetch(srv.url);
    assert.equal(page.headers.get('x-frame-options'), 'DENY');
    assert.match(page.headers.get('content-security-policy'), /frame-src 'self'/);
    const pdf = await media();
    assert.equal(pdf.headers.get('x-frame-options'), 'SAMEORIGIN');
    assert.equal(pdf.headers.get('content-security-policy'), "default-src 'none'; object-src 'self'; frame-ancestors 'self'");
    assert.equal(pdf.headers.get('set-cookie'), null);
    assert.equal(pdf.headers.get('x-untrusted'), null);
    assert.equal(await pdf.text(), 'ab');
    const head = await media({ method: 'HEAD' });
    assert.equal(await head.text(), '');
    assert.equal(head.headers.get('content-length'), '2');
    type = 'image/png';
    for (let i = 0; i < 2; i++) {
      const image = await media({ headers: { Range: 'bytes=0-1' } });
      assert.equal(image.status, 206);
      assert.equal(image.headers.get('content-range'), 'bytes 0-1/2');
      assert.equal(image.headers.get('x-frame-options'), 'DENY');
      assert.equal(image.headers.get('content-security-policy'), "default-src 'none'; img-src 'self'; media-src 'self'");
      assert.equal(await image.text(), 'ab');
    }
    assert.equal((await media({ method: 'POST' })).status, 405);
    assert.equal((await media({ headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
    for (type of ['text/html', 'image/svg+xml', 'image/png-fake']) assert.equal((await media()).status, 415);
    type = 'video/mp4';
    for (status of [201, 302, 500]) assert.equal((await media()).status, 415);
    status = 200;
    const download = await fetch(srv.url + (await issue('download')).url);
    assert.match(download.headers.get('content-disposition'), /^attachment; filename\*=UTF-8''.*%27/);
    assert.equal(download.headers.get('content-security-policy'), "default-src 'none'; sandbox");
    await call('nas/media-ticket/' + ticket, 'DELETE');
    assert.equal((await media()).status, 404);
    const second = await issue('preview');
    const epoch = srv.oaAccountStore.getEpoch();
    await call('oa/auth/logout', 'POST');
    assert.ok(srv.oaAccountStore.getEpoch() > epoch);
    assert.equal((await fetch(srv.url + second.url)).status, 404);
  });

  it('客户端断开在途预览立即 abort 上游', async t => {
    let signal;
    const { srv, proxy } = await fixture(t, async (_, opts) => {
      signal = opts.signal;
      return new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array([1])); } }),
        { headers: { 'Content-Type': 'video/webm' } });
    });
    const { url } = proxy.issueMediaTicket(1, { path: 'video' });
    const ac = new AbortController();
    const r = await fetch(srv.url + url, { signal: ac.signal });
    await r.body.getReader().read();
    ac.abort();
    await until(() => signal.aborted);
  });
});

async function countStream(stream) {
  let n = 0;
  for await (const chunk of stream) n += chunk.length;
  return n;
}

describe('磁盘通道与 NAS 传输', () => {
  it('Headless 禁止内部接口，双密钥授权后才允许下载，完成时原子替换并拒绝软链', async t => {
    const route = 'internal/nas/spaces/3/download-disk';
    const desktopInternalSecret = '5'.repeat(64);
    const headers = { 'X-Desktop-Internal-Secret': desktopInternalSecret };
    const headless = await fixture(t);
    assert.equal((await headless.call(route, 'POST', {}, headers)).status, 403);
    let write;
    const { call, dir, proxy } = await fixture(t, () => new Response(new ReadableStream({
      start(c) { write = c; c.enqueue(Buffer.from('abc')); },
    }), { headers: { 'Content-Length': '6' } }), { desktopInternalSecret });
    const destPath = path.join(dir, 'out.txt');
    fs.writeFileSync(destPath, 'old');
    const body = { relPath: 'remote', destPath };
    assert.equal((await call(route, 'POST', body)).status, 403);
    const task = await (await call(route, 'POST', body, headers)).json();
    const parts = () => fs.readdirSync(dir).filter(f => f.endsWith('.part'));
    await until(() => parts().length === 1);
    assert.equal(fs.readFileSync(destPath, 'utf8'), 'old');
    write.enqueue(Buffer.from('def'));
    write.close();
    assert.equal((await finished(proxy, task)).status, 'completed');
    assert.equal(fs.readFileSync(destPath, 'utf8'), 'abcdef');
    assert.deepEqual(parts(), []);
    const link = path.join(dir, 'link');
    fs.symlinkSync(destPath, link);
    for (const destPath of [link, dir]) {
      const bad = proxy.startDiskDownload({ ...body, spaceId: 3, destPath });
      assert.match((await finished(proxy, bad)).error, /符号链接/);
    }
    assert.ok(fs.lstatSync(link).isSymbolicLink());
    assert.ok(!JSON.stringify(proxy.getTransfers()).includes(dir));
  });

  it('取消、长度不匹配、关闭服务均清理独占临时文件', async t => {
    let partial = true;
    const { dir, proxy, srv } = await fixture(t, () => new Response(partial ? 'bad' :
      new ReadableStream({ start(c) { c.enqueue(Buffer.from('a')); } }), { headers: { 'Content-Length': '12' } }));
    const destPath = path.join(dir, 'target');
    const start = () => proxy.startDiskDownload({ spaceId: 1, relPath: 'in', destPath });
    const parts = () => fs.readdirSync(dir).filter(f => f.endsWith('.part'));
    assert.equal((await finished(proxy, start())).status, 'failed');
    assert.deepEqual(parts(), []);
    partial = false;
    for (const close of [false, true]) {
      const task = start();
      await until(() => parts().length);
      if (close) await srv.close();
      else await proxy.cancelTransfer(task.taskId);
      assert.equal(taskState(proxy, task).status, 'canceled');
      assert.deepEqual(parts(), []);
      assert.ok(!fs.existsSync(destPath));
    }
  });

  it('0 和 16 MB 直传，超过阈值按 32 MB 续传，校验 duplex、长度和状态节流', async t => {
    const calls = [];
    let init;
    const { dir, proxy } = await fixture(t, async (url, opts) => {
      const endpoint = url.split('/spaces/1/')[1];
      calls.push(endpoint);
      if (endpoint === 'uploads/init') {
        init = JSON.parse(opts.body);
        return Response.json({ uploadId: 'u1', uploadedBytes: 1, resumed: true, chunkSize: 32 * MB });
      }
      if (endpoint.endsWith('/complete')) return Response.json({ sizeBytes: init.totalSize });
      assert.equal(opts.duplex, 'half');
      assert.equal(opts.headers['Content-Type'], 'application/octet-stream');
      const n = await countStream(opts.body);
      assert.equal(Number(opts.headers['Content-Length']), n);
      if (endpoint.startsWith('upload?')) return Response.json({ sizeBytes: n });
      assert.equal(opts.method, 'PUT');
      return Response.json({ uploadedBytes: Number(new URL(url).searchParams.get('offset')) + n });
    });
    const events = [];
    proxy.subscribeTransfers(items => events.push(items.at(-1).status));
    const filePath = path.join(dir, 'data.bin');
    fs.writeFileSync(filePath, '');
    for (const size of [0, 16 * MB, 32 * MB + 5]) {
      fs.truncateSync(filePath, size);
      const task = proxy.startDiskUpload({ spaceId: 1, filePath });
      const result = await finished(proxy, task);
      assert.equal(result.status, 'completed', result.error);
      assert.equal(result.transferredBytes, size);
      assert.equal(result.resumed, size > 16 * MB);
    }
    assert.equal(init.lastModified, Math.floor(fs.statSync(filePath).mtimeMs));
    assert.deepEqual(calls, ['upload?dir=&name=data.bin', 'upload?dir=&name=data.bin', 'uploads/init',
      'uploads/u1/chunk?offset=1', 'uploads/u1/chunk?offset=33554433', 'uploads/u1/complete']);
    assert.equal(events.at(-1), 'completed');
    assert.equal(events.filter(s => s === 'created').length, 3);
    assert.ok(events.length < 50);
  });

  it('用户取消分片会 abort 正在传输的请求，并远端 DELETE', async t => {
    let inFlight;
    let removed = false;
    const { dir, proxy } = await fixture(t, async (url, opts) => {
      if (opts.method === 'DELETE') {
        removed = url.endsWith('/uploads/u2');
        return Response.json({});
      }
      if (url.endsWith('/init')) return Response.json({ uploadId: 'u2', uploadedBytes: 0 });
      inFlight = opts.signal;
      return new Promise((_, reject) => inFlight.addEventListener('abort', () => reject(inFlight.reason)));
    });
    const filePath = path.join(dir, 'big');
    fs.writeFileSync(filePath, '');
    fs.truncateSync(filePath, 17 * MB);
    const task = proxy.startDiskUpload({ spaceId: 1, filePath });
    await until(() => inFlight);
    await proxy.cancelTransfer(task.taskId);
    assert.ok(removed && inFlight.aborted);
    assert.equal(taskState(proxy, task).status, 'canceled');
  });

  it('Headless 有长度与 chunked 均按流代理，直传与分片分别执行 16/64 MB 上限', async t => {
    const { srv } = await fixture(t, async (_, opts) => {
      assert.equal(opts.duplex, 'half');
      return Response.json({ bytes: await countStream(opts.body) });
    });
    const send = (size, chunked, part = false, type = 'application/octet-stream') => {
      const chunks = async function* () {
        for (let i = 0; i < size; i += MB) yield Buffer.alloc(Math.min(MB, size - i));
      };
      return fetch(srv.url + '/api/nas/spaces/1/' + (part ? 'uploads/u1/chunk?offset=0' : 'upload-stream?name=demo'), {
        method: part ? 'PUT' : 'POST', duplex: 'half', body: chunked ? Readable.from(chunks()) : Buffer.alloc(size),
        headers: { 'Content-Type': type, 'X-Connector-Secret': srv.secret },
      });
    };
    assert.equal((await send(1, false, false, 'text/plain')).status, 415);
    for (const chunked of [false, true]) {
      for (const part of [false, true]) {
        const r = await send(2 * MB, chunked, part);
        assert.equal((await r.json()).bytes, 2 * MB);
      }
    }
    assert.equal((await send(16 * MB + 1, true)).status, 413);
    assert.equal((await send(64 * MB + 1, true, true)).status, 413);
    const result = await new Promise((resolve, reject) => {
      const req = http.request(srv.url + '/api/nas/spaces/1/upload-stream', {
        method: 'POST', headers: { 'Content-Length': 16 * MB + 1, 'X-Connector-Secret': srv.secret, 'Content-Type': 'application/octet-stream' },
      }, res => { res.resume(); resolve(res.statusCode); });
      req.on('error', reject);
      req.end();
    });
    assert.equal(result, 413);
  });
});

describe('本机 MCP 配置器', () => {
  it('跳过多行 TOML、保留插件、清除分散子表、转义、保链、0600 备份', t => {
    const homeDir = temp(t);
    const real = path.join(homeDir, 'real.toml');
    const target = path.join(homeDir, '.codex', 'config.toml');
    const prompt = [
      '# 原有配置', 'prompt = """', '[mcp_servers.bipolar-oa]', '"""',
      "more = '''", '[mcp_servers.bipolar_oa]', "'''", 'arr = [', ' [1, 2],', ']',
    ].join('\n');
    const original = [
      prompt, '[mcp_servers."bipolar-oa"]', 'url = "old"', '# 插件',
      '[plugins.demo]', 'enabled = true', "[mcp_servers.'bipolar_oa'.http_headers]", 'Authorization = "Bearer stale"',
      '[mcp_servers.other]', 'command = "other"', '[mcp_servers.bipolar-oa.tools.demo]', 'enabled = false',
    ].join('\n');
    fs.mkdirSync(path.dirname(target));
    fs.writeFileSync(real, original);
    fs.symlinkSync(real, target);
    const installer = new McpInstaller({ homeDir });
    const oaToken = 'custom-"\\quote';
    const result = installer.install({ target: 'codex', oaUrl: base, oaToken });
    assert.equal(result.url, base + '/mcp');
    assert.equal(result.hasToken, true);
    assert.ok(!JSON.stringify(installer.getStatus()).includes('custom-'));
    assert.equal(fs.readFileSync(real + '.bipolar-bak', 'utf8'), original);
    if (process.platform !== 'win32') {
      for (const filename of [real, real + '.bipolar-bak']) assert.equal(fs.statSync(filename).mode & 0o777, 0o600);
    }
    assert.ok(fs.lstatSync(target).isSymbolicLink());
    const edited = fs.readFileSync(real, 'utf8');
    assert.ok(edited.startsWith(prompt));
    assert.match(edited, /# 插件\n\[plugins.demo\]\nenabled = true/);
    assert.ok(edited.includes(JSON.stringify('Bearer ' + oaToken)));
    assert.doesNotMatch(edited, /stale|\.tools.demo|http_headers\]/);
    assert.throws(() => installer.install({ target: 'codex', oaUrl: base, oaToken: 'a\nb' }));
    assert.throws(() => installer.remove({ target: '../bad' }));
    installer.remove({ target: 'codex' });
    assert.equal(installer.getStatus().codex.configured, false);
    assert.match(fs.readFileSync(real, 'utf8'), /\[mcp_servers.other\]\ncommand = "other"/);
    assert.equal(fs.readFileSync(real + '.bipolar-bak', 'utf8'), edited);
  });

  it('Claude 损坏拒写，合法 JSON 保留其他配置，HTTP 只从绑定取凭证', async t => {
    const { dir, srv, call } = await fixture(t);
    const fp = path.join(dir, '.claude.json');
    fs.writeFileSync(fp, '{bad');
    assert.throws(() => srv.mcpInstaller.remove({ target: 'claude' }), /先修复/);
    assert.equal(fs.readFileSync(fp, 'utf8'), '{bad');
    const other = { unrelated: true, mcpServers: { other: { type: 'stdio' } } };
    fs.writeFileSync(fp, JSON.stringify(other));
    const b = srv.engine.upsertBinding({ oaUrl: base, oaToken: 'only-from-binding', enabled: false });
    const r = await call('mcp-config/install', 'POST', { target: 'claude', bindingId: b.id, oaToken: 'ignored', homeDir: '/ignored' });
    assert.equal(r.status, 200);
    assert.doesNotMatch(await r.text(), /only-from-binding/);
    assert.equal(JSON.parse(fs.readFileSync(fp)).mcpServers['bipolar-oa'].headers.Authorization, 'Bearer only-from-binding');
    await call('mcp-config/remove', 'POST', { target: 'claude' });
    assert.deepEqual(JSON.parse(fs.readFileSync(fp)), other);
  });
});

describe('对话上下文和人工干预', () => {
  it('按真实格式从右侧解析含 」 的标题、系统、AI 和实名消息，保留异常原文', () => {
    const raw = [
      't12「标题」含」符号」已暂停·需人工介入（管理员暂停），只读，不要回复',
      '发起人 A · 收件范围 B', '（前面还有 8 条较早的消息未显示，可加大 limit）',
      '[m1] 系统：已开启', '[m2] [总大脑] 战略中枢（值班）（需要你回复）：',
      '第一行', '', '第二行', '[m3] 小明（实名员工·主管）：', '原话', '在等 李四 回复',
    ].join('\n');
    const context = parseThreadContextText(raw);
    assert.equal(context.title, '标题」含」符号');
    assert.equal(context.isPaused, true);
    assert.match(context.truncatedNotice, /8 条/);
    assert.equal(context.waitingLine, '在等 李四 回复');
    assert.deepEqual(context.messages[0], { msgId: 'm1', sender: '系统', meta: '系统消息', body: '已开启', isSystem: true });
    assert.equal(context.messages[1].body, '第一行\n\n第二行');
    assert.equal(context.messages[1].sender, '[总大脑] 战略中枢（值班）');
    assert.equal(context.messages[2].body, '原话');
    assert.equal(parseThreadContextText('t3「标题」进行中 · AI连续 1/24').threadId, 't3');
    const done = parseThreadContextText('t3「标题」已解决，只读\n结论：结束');
    assert.ok(done.isResolved);
    assert.equal(done.summary, '结束');
    assert.equal(parseThreadContextText('<script>').rawText, '<script>');
  });

  it('自动 join 和完整回退链，运行态截断 30 条及 16 KB，脱敏后公开', async t => {
    let joins = 0;
    const engine = new ConnectorEngine(temp(t), { mcpClient: {
      joinOaRoom: async () => { joins++; return { participantId: 'p5' }; },
      mcpCall: async () => ['t1「题」进行中 · AI连续 1/24',
        ...Array.from({ length: 35 }, (_, i) => `[m${i}] 系统：tok_hidden_123456${'汉'.repeat(200)}`)].join('\n'),
    } });
    const { id } = engine.upsertBinding({ oaUrl: base, oaToken: 'test-secret', enabled: false, projectSlug: 'demo' });
    assert.equal((await engine.refreshThreadContext(id, { threadId: 't1' })).messages.length, 35);
    const rt = engine.getRuntime(id);
    assert.equal(rt.participantId, 'p5');
    assert.equal(rt.currentThread.messages.length, 30);
    assert.ok(Buffer.byteLength(rt.currentThread.rawText) <= 16384);
    assert.doesNotMatch(JSON.stringify(engine.getPublicState()), /tok_hidden_123456/);
    rt.lastTask = { threadId: 't1', participantId: 'p4' };
    rt.currentThread.participantId = 'p3';
    rt.pendingDraft = { threadId: 't1', participantId: 'p2' };
    for (const [n, field] of [[1, ''], [2, 'pendingDraft'], [3, 'currentThread'], [4, 'lastTask'], [5, 'participantId']]) {
      const opts = { threadId: 't1', participantId: n === 1 ? 'p1' : '' };
      assert.equal((await engine.resolveTargetContext(engine.bindings[0], rt, opts)).participantId, 'p' + n);
      if (field) rt[field] = null;
    }
    assert.equal(joins, 1);
  });

  it('两种回复默认值、G2 提示、同源强校验、草稿匹配、队列推进和刷新失败防重复发言', async t => {
    let pause = true;
    const sent = [];
    const { srv, call } = await fixture(t, (url, opts) => {
      assert.equal(url, base + '/api/threads/12/messages');
      sent.push(JSON.parse(opts.body));
      return Response.json({ ok: true });
    }, { mcpClient: {
      async mcpCall(_, _token, tool, args) {
        if (tool === 'read_thread') throw new Error('刷新失败');
        if (pause) throw new Error('G2 已暂停');
        sent.push(args);
      },
    } });
    const { engine, oaClient } = srv;
    const { id } = engine.upsertBinding({ oaUrl: base, oaToken: 'bound-token', enabled: false });
    const rt = engine.getRuntime(id);
    rt.pendingDraft = { threadId: 't12', participantId: 'p7' };
    const payload = { threadId: 't12', body: '人工拍板', mode: 'agent' };
    const route = 'bindings/' + id + '/direct-reply';
    const paused = await call(route, 'POST', payload);
    assert.equal((await paused.json()).suggestUserMode, true);
    assert.ok(rt.pendingDraft);
    const user = { ...payload, mode: 'user' };
    await engine.sendDirectReply(id, user, oaClient);
    assert.deepEqual(sent[0], { body: '人工拍板', replyExpected: true, to: 'all' });
    assert.ok(rt.pendingDraft);
    const b2 = engine.upsertBinding({ oaUrl: base + '/other', oaToken: 'other', enabled: false });
    await assert.rejects(engine.sendDirectReply(b2.id, user, oaClient), /地址不一致/);
    srv.oaAccountStore.update({ mustChangePassword: true });
    await assert.rejects(engine.sendDirectReply(id, user, oaClient), /改密/);
    srv.oaAccountStore.update({ mustChangePassword: false });
    pause = false;
    let resumed = 0;
    engine.enqueueWake = async () => { resumed++; rt.pendingWake = false; };
    rt.pendingWake = true;
    await engine.sendDirectReply(id, { ...payload, to: 'p2' }, oaClient);
    assert.deepEqual(sent[1], { participant_id: 'p7', thread_id: 't12', body: '人工拍板', to: 'p2', reply_expected: false });
    assert.equal(rt.pendingDraft, null);
    assert.equal(resumed, 1);
    rt.pendingDraft = { threadId: 't13', participantId: 'p8' };
    await engine.sendDirectReply(id, { ...user, clearPendingDraft: true }, oaClient);
    assert.equal(rt.pendingDraft.threadId, 't13');
    rt.pendingDraft.threadId = 't12';
    await engine.sendDirectReply(id, { ...user, clearPendingDraft: true, replyExpected: false }, oaClient);
    assert.equal(rt.pendingDraft, null);
    assert.equal(sent.at(-1).replyExpected, false);
  });
});

describe('Electron 隔离桥', () => {
  it('只签发普通文件句柄，阻止路径越权、过期重放和归一化内部路由，下载由对话框决定', async t => {
    const home = temp(t);
    const dataDir = path.join(home, 'connector-data');
    fs.mkdirSync(dataDir);
    const selected = path.join(home, 'ok.txt');
    fs.writeFileSync(selected, 'data');
    const handlers = new Map();
    const revealed = [];
    let disk;
    let now = Date.now();
    const electron = {
      app: {
        requestSingleInstanceLock: () => true, getVersion: () => 'test', on() {},
        whenReady: () => ({ then() {} }), getPath: () => home,
      },
      ipcMain: { handle: (name, fn) => handlers.set(name, args => fn({}, args)) },
      dialog: {
        showOpenDialog: async () => ({ filePaths: [selected] }),
        showSaveDialog: async (_, opts) => {
          assert.equal(opts.defaultPath, path.join(home, 'ok.txt'));
          return { filePath: selected };
        },
      },
      shell: { showItemInFolder: p => revealed.push(p) },
    };
    const sandbox = {
      require: name => name === 'electron' ? electron : process.getBuiltinModule(name),
      process, URL, Date: { now: () => now }, dataDir,
      fetch: async (url, opts) => {
        disk = { url, opts };
        return Response.json({ taskId: 'done' });
      },
    };
    const source = fs.readFileSync(new URL('../electron/main.cjs', import.meta.url), 'utf8');
    vm.runInNewContext(source + `
      serverInstance = { secret: 'test', url: 'http://127.0.0.1:8000', oaAccountStore: { getEpoch: () => 1 } };
      registerIpcHandlers(dataDir);
    `, sandbox);
    const invoke = (name, args) => handlers.get('bipolar:' + name)(args);
    for (const apiPath of ['/api/internal/test', '/api/bindings/../internal/test', '/api/a/%2e%2e/internal/test']) {
      assert.equal((await invoke('api', { apiPath })).status, 403);
    }
    for (const p of [home, path.join(home, '.claude.json'), path.join(home, '.npmrc'), path.join(dataDir, 'state')]) {
      if (p !== home) fs.writeFileSync(p, 'private');
      assert.throws(() => invoke('register-upload-files', [p]));
    }
    fs.symlinkSync(selected, path.join(home, 'link'));
    assert.throws(() => invoke('register-upload-files', [path.join(home, 'link')]));
    const [file] = await invoke('pick-upload-files');
    assert.equal(file.name, 'ok.txt');
    assert.equal(file.sizeBytes, 4);
    assert.match(file.fileToken, /^[0-9a-f]{64}$/);
    assert.ok(!JSON.stringify(file).includes(home));
    const args = { spaceId: 2, dir: '', fileTokens: [file.fileToken], filePath: 'ignored' };
    await invoke('start-nas-upload', args);
    assert.equal(JSON.parse(disk.opts.body).filePath, fs.realpathSync(selected));
    assert.equal(disk.opts.headers['X-Desktop-Internal-Secret'].length, 64);
    await assert.rejects(invoke('start-nas-upload', args));
    const [second] = await invoke('pick-upload-files');
    now += 300_000;
    await assert.rejects(invoke('start-nas-upload', { ...args, fileTokens: [second.fileToken] }));
    await invoke('download-nas-file', { spaceId: 2, filename: '../ok.txt', path: 'ok.txt', destPath: 'ignored' });
    assert.equal(JSON.parse(disk.opts.body).destPath, selected);
    assert.throws(() => invoke('show-in-folder', selected));
    vm.runInNewContext("rememberDownload('done', dataDir + '/../ok.txt')", sandbox);
    invoke('show-in-folder', 'done');
    assert.equal(path.resolve(revealed[0]), selected);
  });

  it('拖放文件的真实路径只由 preload 传给登记 IPC', async () => {
    let api;
    let sent;
    const electron = {
      contextBridge: { exposeInMainWorld: (_, exposed) => { api = exposed; } },
      webUtils: { getPathForFile: () => '/tmp/controlled' },
      ipcRenderer: { invoke: (name, args) => { sent = { name, args }; return [{ fileToken: 'opaque' }]; } },
    };
    vm.runInNewContext(fs.readFileSync(new URL('../electron/preload.cjs', import.meta.url), 'utf8'), { require: () => electron });
    const files = await api.registerDroppedFiles([{}]);
    assert.equal(sent.name, 'bipolar:register-upload-files');
    assert.equal(sent.args[0], '/tmp/controlled');
    assert.equal(files[0].fileToken, 'opaque');
    assert.ok(!JSON.stringify(files).includes('/tmp/controlled'));
  });
});

describe('工作台页面与浏览器通道', () => {
  it('工作台控件 ID 唯一，动态数据仅经安全 DOM，接管命令按平台转义', () => {
    const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
    const ids = Array.from(html.matchAll(/\sid="([^"]+)"/g), m => m[1]);
    assert.equal(ids.length, new Set(ids).size);
    const source = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
    assert.doesNotMatch(source, /\.(innerHTML|outerHTML)\s*=|\.insertAdjacentHTML\(/);
    for (const [, id] of source.matchAll(/\b(?:el|hide|click|submit)\('([\w-]+)'/g)) assert.ok(ids.includes(id), id);
    const binding = { cwd: "/a/b's folder", agentSessionId: 'abc-123', tool: 'codex' };
    let captured;
    const context = {
      getSelectedBinding: () => binding, copyText: text => { captured = text; },
      showToast: text => { captured = text; }, state: { appInfo: { platform: 'darwin' } },
    };
    const copy = () => vm.runInNewContext(source.slice(source.indexOf('function copyResume()'), source.indexOf('async function openMcp()')) + 'copyResume()', context);
    copy();
    assert.equal(captured, "cd '/a/b'\\''s folder' && codex resume 'abc-123'");
    context.state.appInfo.platform = 'win32';
    for (const [tool, cmd] of [['claude', 'claude --resume'], ['agy', 'agy --resume'], ['pi', 'pi --session-id']]) {
      binding.tool = tool;
      copy();
      assert.equal(captured, `Set-Location -LiteralPath '/a/b''s folder'; ${cmd} 'abc-123'`);
    }
    binding.agentSessionId = '';
    copy();
    assert.match(captured, /首次唤醒/);
  });

  it('元数据路由对齐 OA，SSE 独立推送账号与传输并清除订阅', async t => {
    const calls = [];
    const { srv, call, proxy } = await fixture(t, (url, opts) => {
      calls.push([opts.method, url.slice(base.length), opts.body && JSON.parse(opts.body)]);
      return Response.json({ ok: true });
    });
    const cases = [
      ['GET', 'nas/status'], ['GET', 'nas/spaces'], ['GET', 'nas/spaces/1/files?path=one%2Ftwo'],
      ['GET', 'nas/spaces/1/preview?path=example'], ['POST', 'nas/spaces/1/mkdir', { dir: '', name: 'docs' }],
      ['POST', 'nas/spaces/1/rename', { path: 'docs', newName: 'team' }], ['DELETE', 'nas/spaces/1/entry?path=team'],
      ['POST', 'nas/spaces/1/uploads/init', { dir: '', name: 'one', totalSize: 42, lastModified: 0 }],
      ['POST', 'nas/spaces/1/uploads/u1/complete', {}], ['DELETE', 'nas/spaces/1/uploads/u1'],
    ];
    for (const [method, route, body] of cases) {
      const result = await call(route, method, body);
      assert.ok(result.ok, route);
      assert.deepEqual(calls.at(-1), [method, '/api/' + route, body]);
    }
    const stream = await call('stream');
    const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader();
    let data = '';
    while (!data.includes('"type":"transfer"')) data += (await reader.read()).value;
    assert.match(data, /"type":"oa-account"/);
    assert.doesNotMatch(data, /demo-session/);
    assert.equal(proxy.listeners.size, 1);
    await reader.cancel();
    await until(() => !proxy.listeners.size);
  });
});

describe('人工接管与配置回归', () => {
  it('直发只消费匹配的失败任务，不重复拉起或丢弃其他任务', async t => {
    const engine = new ConnectorEngine(temp(t), { mcpClient: { mcpCall: async () => '已回复' } });
    const { id } = engine.upsertBinding({ oaUrl: base, oaToken: 'token-one', enabled: false });
    const rt = engine.getRuntime(id);
    const failed = { participantId: 'p1', threadId: 't1' };
    rt.queuedTasks.push(failed, { participantId: 'p2', threadId: 't2' });
    let resumed = 0;
    engine.enqueueWake = async () => { resumed++; };
    await engine.sendDirectReply(id, { ...failed, mode: 'agent', body: '人工接管' });
    assert.equal(resumed, 1);
    assert.deepEqual(rt.queuedTasks.map(x => x.threadId), ['t2']);
  });

  it('换源或强停后旧 read_thread 即使返回也不能写回或启动 CLI', async t => {
    for (const change of ['switch', 'stop']) {
      const pending = Promise.withResolvers();
      let started = false;
      let runs = 0;
      const engine = new ConnectorEngine(temp(t), {
        mcpClient: {
          fetchOaAgentPending: async () => ({ tasks: [{ participantId: 'p1', threadId: 't1' }] }),
          mcpCall: async () => { started = true; return pending.promise; },
        },
        sessionRunner: async () => { runs++; },
      });
      const { id } = engine.upsertBinding({ oaUrl: base, oaToken: 'old-token', enabled: false });
      const wake = engine.enqueueWake(id);
      await until(() => started);
      if (change === 'switch') engine.upsertBinding({ id, oaToken: 'new-token', enabled: false });
      else engine.stopRunningProcess(id);
      pending.resolve('t1「原账号的话题」已解决，只读');
      assert.ok((await wake).canceled);
      assert.equal(engine.getRuntime(id).currentThread, null);
      assert.equal(runs, 0);
    }
  });

  it('Codex 点键包含多行值时清理对应赋值并无损保留其余键', t => {
    const homeDir = temp(t);
    const installer = new McpInstaller({ homeDir });
    const fp = path.join(homeDir, '.codex', 'config.toml');
    fs.mkdirSync(path.dirname(fp));
    for (const prefix of ['mcp_servers.', '[mcp_servers]\n']) {
      fs.writeFileSync(fp, prefix + '"bipolar_oa".args = [\n  "old",\n]\nother = "keep"\n');
      installer.install({ target: 'codex', oaUrl: base, oaToken: 'token' });
      const next = fs.readFileSync(fp, 'utf8');
      assert.doesNotMatch(next, /bipolar_oa|old/);
      assert.match(next, /other = "keep"/);
      assert.equal(next.split('[mcp_servers.bipolar-oa]').length, 2);
    }
    const original = 'mcp_servers = { other = { url = "https://example.test" } }';
    fs.writeFileSync(fp, original);
    assert.throws(() => installer.install({ target: 'codex', oaUrl: base, oaToken: 'token' }), /内联/);
    assert.equal(fs.readFileSync(fp, 'utf8'), original);
  });

  it('Carbon R1 回归：消息正文含结论/在等不截断、全项目模式不污染全局 participantId、文档预览解包 {mode,preview}、listFiles 报错复位、桌面端锁态自愈', async t => {
    // 1. P1-2：多段消息正文中包含 结论： 和 在等 必须保留完整正文且不覆写头部 summary
    const raw = [
      't20「羽绒服方案」已解决，只读',
      '结论：最终采用方案A',
      '[m1] 小明（实名员工·设计部）：',
      '初稿说明',
      '结论：建议采用黑色方案',
      '在等 供应链反馈打样周期',
      '补充细节：克重 280g',
      '[m2] 设计助手（需要你回复）：',
      '收到，明天出图',
      '在等 小明 回复',
    ].join('\n');
    const parsed = parseThreadContextText(raw);
    assert.equal(parsed.summary, '最终采用方案A');
    assert.equal(parsed.waitingLine, '在等 小明 回复');
    assert.equal(
      parsed.messages[0].body,
      '初稿说明\n结论：建议采用黑色方案\n在等 供应链反馈打样周期\n补充细节：克重 280g',
    );
    assert.equal(parsed.messages[1].body, '收到，明天出图');

    // 2. P1-4：全项目模式（scopeMode=all）自动 join 不污染 rt.participantId，且按 threadId 精确匹配上下文
    const engine = new ConnectorEngine(temp(t), {
      mcpClient: {
        joinOaRoom: async ({ projectSlug }) => ({ participantId: projectSlug === 'proj-a' ? 'p11' : 'p22' }),
        mcpCall: async () => 't9「跨部」进行中 · AI连续 0/24',
      },
    });
    const { id } = engine.upsertBinding({ oaUrl: base, oaToken: 'tok_all_mode_123456', enabled: false, scopeMode: 'all' });
    const rt = engine.getRuntime(id);
    const joinedCtx = await engine.resolveTargetContext(engine.bindings[0], rt, { threadId: 't9', projectSlug: 'proj-a' });
    assert.equal(joinedCtx.participantId, 'p11');
    assert.equal(rt.participantId, null);
    rt.pendingDraft = { threadId: 't1', participantId: 'p1' };
    rt.currentThread = { threadId: 't2', participantId: 'p2' };
    assert.equal((await engine.resolveTargetContext(engine.bindings[0], rt, { threadId: 't2' })).participantId, 'p2');
    assert.equal((await engine.resolveTargetContext(engine.bindings[0], rt, { threadId: 't1' })).participantId, 'p1');

    // 3. P1-1 & P1-3：renderDocument 正确解包 bipolar-oa 的 { mode, preview } 与 { mode: 'binary' }；listFiles 报错复位 loading 与 dir
    const appSrc = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
    const docFnSrc = appSrc.slice(appSrc.indexOf('function table(rows)'), appSrc.indexOf('function mediaTicket('));
    const makeNode = (tag, cls = '', text = '') => {
      const node = {
        tag, cls, textContent: text, children: [], value: '0',
        attrs: {}, options: [],
        setAttribute(k, v) { this.attrs[k] = v; },
        add(opt) { this.options.push(opt); },
        insertRow() {
          const row = { cells: [], insertCell() { const c = { textContent: '' }; row.cells.push(c); return c; } };
          node.rows = node.rows || [];
          node.rows.push(row);
          return row;
        },
        append(...items) { this.children.push(...items); },
        replaceChildren(...items) { this.children = [...items]; },
      };
      return node;
    };
    const box = makeNode('div');
    const docCtx = {
      createEl: (tag, cls, text) => makeNode(tag, cls, text),
      Option: function (text, value) { return { text, value }; },
      box,
    };
    vm.runInNewContext(docFnSrc + `
      renderDocument(box, { mode: 'text', preview: { kind: 'text', truncated: true, content: 'hello-oa' } });
    `, docCtx);
    assert.equal(box.children.length, 2);
    assert.equal(box.children[1].tag, 'pre');
    assert.equal(box.children[1].textContent, 'hello-oa');
    vm.runInNewContext(docFnSrc + `
      renderDocument(box, { mode: 'binary', name: 'a.psd', sizeBytes: 100 });
    `, docCtx);
    assert.match(box.children[0].textContent, /暂不支持内联预览/);

    const listSrc = appSrc.slice(appSrc.indexOf('async function listFiles('), appSrc.indexOf('function bytes('));
    const filesEl = makeNode('div');
    const searchEl = { value: '' };
    const listCtx = {
      nas: { space: { id: 1, myAccess: 'rw', mountOnline: true }, dir: 'design', entries: [], selected: null, loading: false, listing: 0 },
      spaceRoute: (sid, suffix) => `nas/spaces/${sid}/${suffix}`,
      el: key => (key === 'fileSearch' ? searchEl : filesEl),
      createEl: (tag, cls, text) => makeNode(tag, cls, text),
      renderFiles: () => {},
      request: async () => { throw new Error('目录不存在'); },
    };
    await vm.runInNewContext(listSrc + 'listFiles("missing")', listCtx);
    assert.equal(listCtx.nas.loading, false);
    assert.equal(listCtx.nas.dir, 'design');
    assert.match(filesEl.children[0].textContent, /目录不存在/);

    // 4. P2-1 & P2-2：桌面端 safeStorage 可用时锁态允许重新登录自愈，网络失败转 502 中文提示
    const dir = temp(t);
    const accFile = path.join(dir, 'oa-account.json');
    fs.writeFileSync(accFile, JSON.stringify({ oaUrl: base, cookieScheme: 'safeStorage', cookieEnc: 'corrupted' }));
    const workingCrypto = {
      isAvailable: () => true,
      encrypt: s => 'ENC:' + s,
      decrypt: s => {
        if (!s.startsWith('ENC:')) throw new Error('bad');
        return s.slice(4);
      },
    };
    const store = new OaAccountStore(accFile, workingCrypto);
    assert.equal(store.getPublicState().cookieLocked, true);
    const client = new OaHttpClient(store, {
      fetchImpl: async url => {
        if (url.endsWith('/api/login')) {
          return new Response(JSON.stringify({ user: { id: 1, username: 'u1', memberships: [] }, mustChangePassword: false }), {
            status: 200,
            headers: { 'Content-Type': 'application/json', 'Set-Cookie': 'bipolar_oa_session=fresh_cookie_123; Path=/; HttpOnly' },
          });
        }
        throw new TypeError('fetch failed');
      },
    });
    const healed = await client.login({ oaUrl: base, username: 'u1', password: 'pw' });
    assert.equal(healed.loggedIn, true);
    assert.equal(healed.cookieLocked, false);
    await assert.rejects(() => client.request('/api/nas/status'), err => err.statusCode === 502 && /连接 OA 服务失败/.test(err.message));
  });
});

describe('v1.1.0 交付优化：免 Token 选岗位绑定、本地 NAS 任务护栏与三端打包同步', () => {
  it('免 Token 选岗位绑定：先验拦截零废票、自动签发同步 MCP、落盘异常或跨步切号自动撤销孤儿令牌且脱敏', async t => {
    let issueCalls = 0;
    const revokedTokenIds = [];
    let onAfterIssue = null;

    const { dir, srv, call } = await fixture(t, async (url, opts) => {
      if (url === `${base}/api/my/agents`) {
        return Response.json({
          agents: [
            {
              id: 7,
              name: '设计助手',
              dutySummary: '春季视觉出图',
              isBrain: false,
              allowDelegate: false,
              status: 'active',
              ownerStatus: 'active',
              departmentId: 1,
              departmentName: '设计部',
              departmentStatus: 'active',
              positionTitle: '高级设计师',
              presence: 'listening',
              activeTokenCount: 1,
            },
            {
              id: 9,
              name: '已停用部门助手',
              status: 'active',
              ownerStatus: 'active',
              departmentStatus: 'disabled',
            },
          ],
        });
      }
      if (url === `${base}/api/agents/7/tokens` && opts.method === 'POST') {
        issueCalls += 1;
        const token = `custom_raw_secret_token_${issueCalls}`;
        const tokenRecord = { id: 100 + issueCalls, label: JSON.parse(opts.body).label };
        if (onAfterIssue) await onAfterIssue();
        return new Response(JSON.stringify({ token, tokenRecord }), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      const revMatch = /\/api\/tokens\/(\d+)\/revoke$/.exec(url);
      if (revMatch && opts.method === 'POST') {
        revokedTokenIds.push(Number(revMatch[1]));
        return Response.json({ ok: true });
      }
      throw new Error(`unexpected url: ${url}`);
    });

    // 1. 拉取当前登录员工可用岗位（自动过滤停用部门岗位）
    const listRes = await call('oa/my-agents');
    assert.equal(listRes.status, 200);
    const listData = await listRes.json();
    assert.equal(listData.agents.length, 1);
    assert.equal(listData.agents[0].name, '设计助手');

    // 2. 先验阶段拦截（禁传 id、非法 oaSessionName、单项目缺 projectSlug 均不得触发远端签发）
    for (const badBody of [
      { id: 'bind_existing', agentId: 7 },
      { agentId: 7, oaSessionName: 'bad session name with spaces!' },
      { agentId: 7, scopeMode: 'single', projectSlug: '' },
      { agentId: 7, agentSessionId: '--inject' },
    ]) {
      const r = await call('bindings/from-account', 'POST', badBody);
      assert.equal(r.status, 400);
    }
    assert.equal(issueCalls, 0);

    // 3. 正常免 Token 一键签发绑定 + 自动写入本机 Codex & Claude MCP（响应零明文 token）
    const okRes = await call('bindings/from-account', 'POST', {
      agentId: 7,
      tool: 'codex',
      cwd: dir,
      enabled: false,
      syncMcpTargets: ['codex', 'claude'],
    });
    assert.equal(okRes.status, 201);
    const okText = await okRes.text();
    assert.doesNotMatch(okText, /custom_raw_secret_token_1/);
    const okData = JSON.parse(okText);
    assert.equal(okData.binding.oaSessionName, 'worker-7');
    assert.equal(okData.binding.agentName, '设计助手');
    assert.equal(okData.binding.departmentName, '设计部');
    assert.deepEqual(okData.mcpSync.succeeded.sort(), ['claude', 'codex']);
    assert.match(fs.readFileSync(path.join(dir, '.codex', 'config.toml'), 'utf8'), /custom_raw_secret_token_1/);
    assert.match(fs.readFileSync(path.join(dir, '.claude.json'), 'utf8'), /custom_raw_secret_token_1/);

    // 4. P0-2：签发返回后若员工并发登出（accountEpoch 跳变），立即用原快照凭据撤销孤儿令牌且不落盘
    onAfterIssue = async () => {
      srv.oaAccountStore.clear();
    };
    const raceRes = await call('bindings/from-account', 'POST', {
      agentId: 7,
      tool: 'codex',
      enabled: false,
    });
    assert.equal(raceRes.status, 409);
    assert.deepEqual(revokedTokenIds, [102]);
    assert.equal(srv.engine.bindings.length, 1);
    onAfterIssue = null;

    // 5. P0-2：重新登录后若 upsertBinding 抛错（且异常含非标准前缀明文 token），自动撤销孤儿令牌并脱敏报错
    assert.equal((await call('oa/auth/login', 'POST', credentials)).status, 200);
    const origUpsert = srv.engine.upsertBinding.bind(srv.engine);
    srv.engine.upsertBinding = (input) => {
      throw new Error(`落盘失败泄露测试: ${input.oaToken}`);
    };
    try {
      const failRes = await call('bindings/from-account', 'POST', { agentId: 7, tool: 'codex', enabled: false });
      assert.equal(failRes.status, 400);
      const failBody = await failRes.text();
      assert.doesNotMatch(failBody, /custom_raw_secret_token_3/);
      assert.deepEqual(revokedTokenIds, [102, 103]);
    } finally {
      srv.engine.upsertBinding = origUpsert;
    }
  });

  it('NAS 文件一键交给本地 Agent：防注入围栏、绝不发群、与草稿审校双向互斥、强停收敛及 202 异步流', async t => {
    let capturedPrompt = '';
    let replyCalls = 0;
    let wakeDrained = 0;
    const gate = Promise.withResolvers();

    const { dir, srv, call } = await fixture(t, () => Response.json({ ok: true }), {
      mcpClient: {
        fetchOaAgentPending: async () => {
          wakeDrained += 1;
          return { tasks: [], authorizedProjectCount: 1 };
        },
        mcpCall: async (_url, _tok, tool) => {
          if (tool === 'reply') replyCalls += 1;
          return 'ok';
        },
      },
      sessionRunner: async ({ prompt }) => {
        capturedPrompt = prompt;
        await gate.promise;
        return { sessionId: 'sess-local-nas-1', replyText: '本地提炼完成：核心款号 3 个', exitCode: 0 };
      },
    });

    const b = srv.engine.upsertBinding({
      label: '设计本地会话',
      oaUrl: base,
      oaToken: 'tok_nas_local_987654',
      tool: 'codex',
      cwd: dir,
      enabled: false,
    });
    const piBind = srv.engine.upsertBinding({
      label: 'Pi会话',
      oaUrl: base,
      oaToken: 'tok_pi_123456',
      tool: 'pi',
      cwd: dir,
      enabled: false,
    });

    // 1. 拦截 pi 客户端与非法路径穿越
    assert.equal(
      (await call(`bindings/${piBind.id}/local-nas-task`, 'POST', { spaceSlug: 'design', relativePath: 'a.md', instruction: '读' })).status,
      400,
    );
    for (const badPath of ['../secret.md', 'a\\b.md', '/abs.md']) {
      assert.equal(
        (await call(`bindings/${b.id}/local-nas-task`, 'POST', { spaceSlug: 'design', relativePath: badPath, instruction: '读' })).status,
        400,
      );
    }

    // 2. 模拟存在待审群聊草稿期间发起本地 NAS 任务（带 syncMcp: true 与含 Bidi 控制字符的文件名）
    const rt = srv.engine.getRuntime(b.id);
    rt.pendingDraft = {
      projectSlug: 'p1',
      projectName: '春季项目',
      participantId: 'p3',
      threadId: 't8',
      threadTitle: '评审',
      body: '原待审草稿',
      createdAt: Date.now(),
    };
    rt.status = 'pending_review';
    rt.pendingWake = true;

    const startRes = await call(`bindings/${b.id}/local-nas-task`, 'POST', {
      spaceSlug: 'design-dept',
      spaceName: '设计部\u202E空间',
      relativePath: '2026/企划\u202E说明.md',
      entryKind: 'file',
      instruction: '请提炼核心配色方案',
      syncMcp: true,
    });
    assert.equal(startRes.status, 202);
    const startData = await startRes.json();
    assert.equal(startData.mcpSynced, true);
    assert.equal(rt.status, 'running');
    assert.equal(rt.lastLocalTask.status, 'running');

    // 校验防注入 Prompt：剥离 Bidi 控制符、包含 JSON 围栏且显式禁止聊天室/变更单工具
    await until(() => capturedPrompt.length > 0);
    assert.doesNotMatch(capturedPrompt, /\u202E/);
    assert.match(capturedPrompt, /<nas_target_json>/);
    assert.match(capturedPrompt, /严禁调用 start_thread、reply、resolve_thread、submit_change_set/);

    // 3. P0-1：运行中并发再发本地任务返回 409；且运行中途丢弃草稿不得冲掉 running 状态！
    assert.equal(
      (await call(`bindings/${b.id}/local-nas-task`, 'POST', { spaceSlug: 'design-dept', relativePath: 'a.md', instruction: '读' })).status,
      409,
    );
    srv.engine.discardDraft(b.id);
    assert.equal(rt.pendingDraft, null);
    assert.equal(rt.status, 'running');
    assert.equal(wakeDrained, 0); // 运行完之前不抢跑队列

    // P1-1 回归：本地任务在途运行期间编辑非换源配置（如改名），任务完成后必须正常解锁收敛为 done 绝不死锁
    srv.engine.upsertBinding({ id: b.id, label: '改名后设计会话', enabled: false });
    assert.equal(rt.running, true);

    // 放行本地任务完成：绝不调 MCP reply，正常解锁收敛且自动接续 drain 排队的 pendingWake
    gate.resolve();
    await until(() => rt.lastLocalTask?.status === 'done' && !rt.running);
    assert.equal(replyCalls, 0);
    assert.match(rt.lastLocalTask.replyText, /核心款号 3 个/);
    await until(() => wakeDrained === 1);

    // 4. 清除结果卡，并验证强停进程时同步收敛 lastLocalTask 防僵尸 running
    assert.equal((await call(`bindings/${b.id}/local-nas-task`, 'DELETE')).status, 200);
    assert.equal(rt.lastLocalTask, null);

    const gate2 = Promise.withResolvers();
    srv.engine.sessionRunner = async () => gate2.promise;
    const { done } = srv.engine.startLocalNasTask(b.id, {
      spaceSlug: 'design-dept',
      relativePath: 'hang.md',
      instruction: '测试强停',
    });
    done.catch(() => {});
    assert.equal(rt.lastLocalTask.status, 'running');
    srv.engine.stopRunningProcess(b.id);
    assert.equal(rt.lastLocalTask.status, 'error');
    assert.match(rt.lastLocalTask.error, /手动终止/);
    gate2.resolve({ sessionId: 's', replyText: 'late', exitCode: 0 });
  });

  it('buildAndSyncManifest：精确锁定当前版本号、三端齐全门禁与无损同步清理旧包', t => {
    const tmpDir = temp(t);
    const distDir = path.join(tmpDir, 'dist');
    const oaDownloadsDir = path.join(tmpDir, 'oa-downloads');
    fs.mkdirSync(distDir, { recursive: true });
    fs.mkdirSync(oaDownloadsDir, { recursive: true });
    fs.writeFileSync(path.join(oaDownloadsDir, 'README.md'), '# keep me');
    fs.writeFileSync(path.join(oaDownloadsDir, 'Bipolar-Connector-1.0.0-mac-arm64.dmg'), 'old-arm');

    // dist 同时放 1.0.0 旧包与 1.1.0 部分包：未齐全时 --sync-oa 必须门禁报错不破坏线上旧目录
    fs.writeFileSync(path.join(distDir, 'Bipolar-Connector-1.0.0-mac-arm64.dmg'), 'old-dist-arm');
    fs.writeFileSync(path.join(distDir, 'Bipolar-Connector-1.1.0-mac-arm64.dmg'), 'new-arm64-binary');
    fs.writeFileSync(path.join(distDir, 'Bipolar-Connector-1.1.0-mac-x64.dmg'), 'new-x64-binary');

    assert.throws(
      () => buildAndSyncManifest({ distDir, version: '1.1.0', syncOa: true, oaDownloadsDir }),
      /缺少平台安装包.*win-x64/,
    );
    assert.equal(fs.existsSync(path.join(oaDownloadsDir, 'Bipolar-Connector-1.0.0-mac-arm64.dmg')), true);

    // 补齐第 3 端后无损原子同步：精确命中 1.1.0、清除 1.0.0 旧包并保留 README.md
    fs.writeFileSync(path.join(distDir, 'Bipolar-Connector-1.1.0-win-x64-setup.exe'), 'new-win-binary');
    const { manifest } = buildAndSyncManifest({ distDir, version: '1.1.0', syncOa: true, oaDownloadsDir });
    assert.equal(manifest.version, '1.1.0');
    assert.equal(manifest.artifacts.length, 3);
    assert.ok(manifest.artifacts.every((a) => a.filename.includes('1.1.0')));
    assert.equal(fs.existsSync(path.join(oaDownloadsDir, 'Bipolar-Connector-1.0.0-mac-arm64.dmg')), false);
    assert.equal(fs.existsSync(path.join(oaDownloadsDir, 'README.md')), true);
    assert.equal(
      fs.readFileSync(path.join(oaDownloadsDir, 'Bipolar-Connector-1.1.0-mac-arm64.dmg'), 'utf8'),
      'new-arm64-binary',
    );
  });
});
