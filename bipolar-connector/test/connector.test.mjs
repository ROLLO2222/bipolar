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

  it('redactSecrets 完整剥离 Bearer / tok_ / listen key / X-Connector-Secret', () => {
    const raw =
      'Authorization: Bearer my_secret_token_abc123; tok_a1_abcdef12345; http://127.0.0.1:8787/listen/lk_abc1234567890; X-Connector-Secret: deadbeef123456';
    const clean = redactSecrets(raw);
    assert.equal(clean.includes('my_secret_token_abc123'), false);
    assert.equal(clean.includes('tok_a1_abcdef12345'), false);
    assert.equal(clean.includes('lk_abc1234567890'), false);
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
});
