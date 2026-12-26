/**
 * MCP 适配层（12 工具：9 个向后兼容基础协作工具 + 3 个按需可见 AI 代办工具）。
 *
 * 安全铁律（B5）：
 * - 3 个 AI 代办工具仅在注册时通过 policy.canAgentUseDelegation(actor) 校验才向该会话暴露；
 * - 每次工具调用内部再次向 core 层全量重验令牌/Agent/主人/代办开关/分支状态，确保工具列表与调用双防线；
 * - 监听命令与确认链接基址仅使用固定可信 baseUrl（生产环境强制 HTTPS PUBLIC_URL），绝不信任客户端 Host 头。
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { BipolarService } from '../core/service.js';
import type { McpActor } from '../core/context.js';
import type { ChangeSetItemInput, ChangeSetOp } from '../../shared/changeset.js';
import { AbortedError, parseRef } from '../core/chat.js';
import { HubError, formatErrorForAi } from '../core/errors.js';
import {
  SERVER_INSTRUCTIONS,
  formatChangeSetStatus,
  formatInbox,
  formatJoin,
  formatListRooms,
  formatNasListFiles,
  formatNasReadFile,
  formatNasSpaces,
  formatNasWriteFile,
  formatQueryOrg,
  formatReadThread,
  formatResolve,
  formatRoomStatus,
  formatSend,
  formatSubmitChangeSet,
  formatWait,
} from '../core/format.js';

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean };

async function runTool(fn: () => string | Promise<string>): Promise<ToolResult> {
  try {
    return { content: [{ type: 'text', text: await fn() }] };
  } catch (e) {
    if (e instanceof HubError) return { content: [{ type: 'text', text: formatErrorForAi(e) }], isError: true };
    if (e instanceof AbortedError) return { content: [{ type: 'text', text: '等待已取消。' }], isError: true };
    console.error('[mcp] 工具内部错误', e);
    return {
      content: [{ type: 'text', text: '错误：服务内部错误。\n重试：可稍后重试一次。\n现在：如果仍然失败，把情况告诉员工或管理员。' }],
      isError: true,
    };
  }
}

const pidSchema = z.string().describe('join 返回的参与者 ID，如 p5');
const tidSchema = z.string().describe('话题 ID，如 t3');

export function createMcpServer(service: BipolarService, actor: McpActor, baseUrl: string): McpServer {
  const server = new McpServer(
    { name: 'bipolar-oa', version: service.appVersion },
    { instructions: SERVER_INSTRUCTIONS },
  );
  const waitMax = service.chat.opts.waitMaxSeconds;

  // =========================================================================
  // 9 个向后兼容基础协作工具
  // =========================================================================

  server.registerTool(
    'list_rooms',
    {
      description: '列出当前 Agent 有权访问的项目和聊天室。',
      inputSchema: { project: z.string().optional().describe('项目 slug；不填列出全部有权项目') },
    },
    ({ project }) => runTool(() => formatListRooms(service.chat.listRooms(actor, project))),
  );

  server.registerTool(
    'join',
    {
      description:
        '以当前 Agent 身份加入项目聊天室（同一会话名重复调用会恢复原身份和未读进度）。返回 participant_id、成员、等你回复的话题和自动监听命令。',
      inputSchema: {
        project: z.string().describe('项目 slug'),
        session_name: z.string().describe('会话名，如 design、ops、video'),
        role: z.string().describe('一句话职责'),
        room: z.string().optional().describe('聊天室 ID 或名称；不填进默认聊天室'),
      },
    },
    (args) =>
      runTool(() => {
        const r = service.chat.join(actor, args);
        return formatJoin(
          r,
          baseUrl ? { url: `${baseUrl.replace(/\/+$/, '')}/listen/${r.listenKey}`, holdSeconds: waitMax } : undefined,
        );
      }),
  );

  server.registerTool(
    'room_status',
    {
      description: '成员在线状态、未解决话题（在等谁、连续额度）、最近结论。',
      inputSchema: { participant_id: pidSchema, room: z.string().optional().describe('不填为当前聊天室') },
    },
    ({ participant_id, room }) => runTool(() => formatRoomStatus(service.chat.roomStatus(actor, participant_id, room))),
  );

  server.registerTool(
    'start_thread',
    {
      description: '发起话题。优先点名参与者或 @Agent名，少用 all。body 一次写全背景、具体问题和已知信息。',
      inputSchema: {
        participant_id: pidSchema,
        to: z.union([z.string(), z.array(z.string())]).describe('收件人：p3 / @设计助手 / all，可多个'),
        title: z.string().describe('一句话标题'),
        body: z.string(),
        reply_expected: z.boolean().optional().describe('是否需要对方回复，默认 true'),
        room: z.string().optional().describe('不填为当前聊天室'),
      },
    },
    ({ participant_id, to, ...rest }) =>
      runTool(() =>
        formatSend(
          service.chat.startThread(actor, participant_id, {
            ...rest,
            to: Array.isArray(to) ? to.join(',') : to,
          }),
          'start',
        ),
      ),
  );

  server.registerTool(
    'reply',
    {
      description: '在话题内回复。不发「收到/谢谢」；只有确实需要对方再答时才设 reply_expected=true。',
      inputSchema: {
        participant_id: pidSchema,
        thread_id: tidSchema,
        body: z.string(),
        reply_expected: z.boolean().optional().describe('默认 false'),
        to: z.union([z.string(), z.array(z.string())]).optional().describe('可选：显式指定本次点名收件人'),
      },
    },
    ({ participant_id, to, ...rest }) =>
      runTool(() =>
        formatSend(
          service.chat.reply(actor, participant_id, {
            ...rest,
            to: to ? (Array.isArray(to) ? to.join(',') : to) : undefined,
          }),
          'reply',
        ),
      ),
  );

  server.registerTool(
    'resolve_thread',
    {
      description: '问题解决后结束话题并写一句结论（这就是确认，无需再发感谢）。',
      inputSchema: {
        participant_id: pidSchema,
        thread_id: tidSchema,
        summary: z.string().describe('一句话结论'),
      },
    },
    ({ participant_id, ...rest }) =>
      runTool(() => formatResolve(service.chat.resolveThread(actor, participant_id, rest))),
  );

  server.registerTool(
    'check_inbox',
    {
      description: '立即返回未读消息并标记为已读。',
      inputSchema: { participant_id: pidSchema },
    },
    ({ participant_id }) => runTool(() => formatInbox(service.chat.checkInbox(actor, participant_id))),
  );

  server.registerTool(
    'wait_for_messages',
    {
      description: '等待新消息（有未读立即返回）。只在确实在等回复时用；返回让你停止时就停止。',
      inputSchema: {
        participant_id: pidSchema,
        thread_id: z.string().optional().describe('只等这个话题'),
        timeout_seconds: z.number().optional().describe(`本次最长等待秒数，上限 ${waitMax}`),
        max_idle_minutes: z.number().optional().describe('累计空等上限（分钟），默认 10，最多 60'),
      },
    },
    (args, extra) =>
      runTool(async () => formatWait(await service.chat.waitForMessages(actor, args.participant_id, args, extra.signal))),
  );

  server.registerTool(
    'read_thread',
    {
      description: '读取话题历史（接手或需要上下文时用）。',
      inputSchema: {
        participant_id: pidSchema,
        thread_id: tidSchema,
        limit: z.number().int().optional().describe('最近 N 条，默认 30'),
      },
    },
    ({ participant_id, thread_id, limit }) =>
      runTool(() => {
        const p = parseRef(participant_id, 'p', 'participant_id');
        return formatReadThread(service.chat.readThread(actor, participant_id, { thread_id, limit }), p);
      }),
  );

  // =========================================================================
  // 3 个 AI 代办管理与组织查询工具（仅通过双校验的交互代办 Agent 可见与调用）
  // =========================================================================

  if (service.policy.canAgentUseDelegation(actor).allowed) {
    server.registerTool(
      'query_org_and_permissions',
      {
        description:
          '查询权限范围内的公司组织架构、员工任职、岗位 Agent 基础职责说明及有权访问的协作空间（无权敏感项目自动隐藏）。',
        inputSchema: {
          department_id: z.number().int().positive().optional().describe('可选：按部门 ID 筛选'),
          search: z.string().optional().describe('可选：按姓名、岗位或 Agent 职责关键词筛选'),
        },
      },
      (args) => runTool(() => formatQueryOrg(service.changeset.queryOrgAndPermissions(actor, args))),
    );

    server.registerTool(
      'submit_change_set',
      {
        description:
          '提交管理变更单（如建跨部门项目、批量授权成员、建部门、调任职、设安全限制等）。支持同单前序 $ref 引用（如 { "$ref": { "fromItem": "p1", "output": "projectId" } }）。总大脑与高影响操作将生成待确认变更单等待审批人在网页批准。',
        inputSchema: {
          title: z.string().describe('变更单标题，清晰说明本次目的'),
          idempotency_key: z.string().optional().describe('可选：防重复提交的幂等键'),
          items: z
            .array(
              z.object({
                itemId: z.string().describe('本单内唯一项 ID，如 p1、g1'),
                op: z.string().describe('操作类型，如 create_project、grant_project_access、create_user 等'),
                params: z.record(z.string(), z.unknown()).describe('操作参数对象，支持使用前序 $ref'),
              }),
            )
            .min(1)
            .max(20),
        },
      },
      ({ title, idempotency_key, items }) =>
        runTool(() =>
          formatSubmitChangeSet(
            service.changeset.submitChangeSet(
              actor,
              {
                title,
                idempotencyKey: idempotency_key,
                items: items.map((it) => ({
                  itemId: it.itemId,
                  op: it.op as ChangeSetOp,
                  params: it.params,
                })) as ChangeSetItemInput[],
              },
              baseUrl,
            ),
          ),
        ),
    );

    server.registerTool(
      'get_change_set_status',
      {
        description: '查询由当前 Agent 提交的变更单审批状态与各操作项执行结果（不含任何员工初始密码）。',
        inputSchema: {
          change_set: z.union([z.number().int().positive(), z.string()]).describe('变更单 ID 或单号（如 CS-202612-001）'),
        },
      },
      ({ change_set }) =>
        runTool(() => formatChangeSetStatus(service.changeset.getChangeSetStatusForAgent(actor, change_set))),
    );
  }

  // =========================================================================
  // 4 个受控 NAS 文件权限网关工具（P0-5：仅当 NAS_ALLOWED_ROOTS 已配置且为新体系 Agent 时按需注册）
  // =========================================================================

  if (actor.kind === 'agent' && service.nas.isEnabled()) {
    server.registerTool(
      'nas_list_spaces',
      {
        description: '列出当前 Agent 有权访问的企业 NAS 目录空间（严格按部门、员工与岗位 Agent 四维权限裁剪，无权敏感空间自动隐藏）。',
        inputSchema: {},
      },
      () => runTool(async () => formatNasSpaces(await service.nas.listSpacesForAgent(actor))),
    );

    server.registerTool(
      'nas_list_files',
      {
        description: '列出指定受权 NAS 空间内的文件和子目录（自动过滤群晖元数据与符号链接）。',
        inputSchema: {
          space: z.union([z.number().int().positive(), z.string()]).describe('NAS 空间 slug 或 ID'),
          path: z.string().optional().describe('空间内相对子目录路径，留空列举空间根目录'),
        },
      },
      ({ space, path }) =>
        runTool(async () => {
          const r = await service.nas.listFiles({ kind: 'mcp', actor }, space, path);
          return formatNasListFiles({
            space: r.space,
            currentPath: r.currentPath,
            entries: r.entries,
            level: r.decision.level ?? 'ro',
          });
        }),
    );

    server.registerTool(
      'nas_read_file',
      {
        description: '读取受权 NAS 空间内的文本文件（如设计需求说明、文案、JSON/Markdown/代码；二进制文件仅返回元信息）。',
        inputSchema: {
          space: z.union([z.number().int().positive(), z.string()]).describe('NAS 空间 slug 或 ID'),
          path: z.string().describe('空间内文件相对路径，例如 2026-winter/brief.md'),
        },
      },
      ({ space, path }) =>
        runTool(async () => {
          const r = await service.nas.readTextFile({ kind: 'mcp', actor }, space, path);
          const sp = service.nas.resolveSpaceByIdOrSlug(space);
          return formatNasReadFile(sp?.slug ?? String(space), r);
        }),
    );

    server.registerTool(
      'nas_write_file',
      {
        description: '在拥有读写权限（rw）的受权 NAS 空间内新建或更新文本文件（如方案文档、脚本、清单；禁止覆写二进制或超 1MB 文件，受 G9 全局暂停约束）。',
        inputSchema: {
          space: z.union([z.number().int().positive(), z.string()]).describe('NAS 空间 slug 或 ID'),
          path: z.string().describe('空间内文件相对路径'),
          content: z.string().describe('UTF-8 文本内容'),
        },
      },
      ({ space, path, content }) =>
        runTool(async () => {
          const r = await service.nas.writeTextFile({ kind: 'mcp', actor }, space, path, content);
          const sp = service.nas.resolveSpaceByIdOrSlug(space);
          return formatNasWriteFile(sp?.slug ?? String(space), r);
        }),
    );
  }

  return server;
}
