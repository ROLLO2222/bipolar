/**
 * P26 我的 Agent（M03 员工自助工作台）：
 * - 维护本人各岗位 Agent 名称与基础职责说明（第一版上限 200 字）；
 * - 仅本人可切换「允许代办管理操作」iOS 开关；
 * - 借鉴 ScreenBench「接入 AI Agent」双栏深色终端卡：顶部切换 Claude Code / Codex / Antigravity，
 *   左卡展示「方式 A · 一行命令接入」、右卡展示「方式 B · 手动配置文件参考」并配一键复制；
 * - 一键签发令牌后自动回填真实 Bearer 令牌到接入卡，随时可撤销单张令牌。
 */
import React, { useEffect, useState } from 'react';
import {
  Check,
  Command,
  Copy,
  Cpu,
  Download,
  FileCode2,
  KeyRound,
  Pencil,
  Plus,
  Terminal,
  Trash2,
} from 'lucide-react';
import type { AgentDto, TokenCreatedDto, UserDto } from '../../../src/shared/api.js';
import { PRESENCE_LABEL } from '../../../src/shared/agent.js';
import { api, ApiError } from '../api.js';
import { buildMcpSnippets, copyText, formatTime } from '../util.js';
import {
  Button,
  Chip,
  ConfirmModal,
  EmptyState,
  ErrorBanner,
  Field,
  Modal,
  SecretCard,
  SegmentedControl,
  Switch,
  useToast,
} from '../components/ui/index.js';

import type { NavRoute } from '../components/ui/index.js';

type ClientKind = 'claude' | 'codex' | 'agy';

export function MyAgentsPage({
  user,
  publicUrl,
  refreshTick,
  onNavigate,
}: {
  user: UserDto;
  publicUrl: string;
  refreshTick: number;
  onNavigate?: (r: NavRoute) => void;
}) {
  const { showToast } = useToast();
  const [agents, setAgents] = useState<AgentDto[]>([]);
  const [error, setError] = useState('');

  // 新建 Agent 弹窗
  const [createOpen, setCreateOpen] = useState(false);
  const [cName, setCName] = useState('');
  const [cDuty, setCDuty] = useState('');
  const [cMembershipId, setCMembershipId] = useState<string>('');
  const [cIsBrain, setCIsBrain] = useState(false);

  // 编辑 Agent 弹窗
  const [editTarget, setEditTarget] = useState<AgentDto | null>(null);
  const [eName, setEName] = useState('');
  const [eDuty, setEDuty] = useState('');

  // 签发令牌弹窗与一次性凭证卡
  const [issueFor, setIssueFor] = useState<AgentDto | null>(null);
  const [tokLabel, setTokLabel] = useState('');
  const [issuedSecret, setIssuedSecret] = useState<{ agentId: number; agentName: string; data: TokenCreatedDto } | null>(null);
  const [clientTab, setClientTab] = useState<ClientKind>('claude');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [copyingConnectorId, setCopyingConnectorId] = useState<number | null>(null);

  const [revokeTarget, setRevokeTarget] = useState<{ id: number; label: string } | null>(null);

  const activeMemberships = user.memberships.filter((m) => m.status === 'active' && m.departmentStatus === 'active');

  const load = async () => {
    setError('');
    try {
      const res = await api.myAgents();
      setAgents(res.agents);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : '加载我的 Agent 失败。');
    }
  };

  useEffect(() => {
    void load();
  }, [refreshTick]);

  const handleCopyBlock = async (key: string, text: string, msg: string) => {
    await copyText(text);
    setCopiedKey(key);
    showToast(msg);
    setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1800);
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await api.createAgent({
        name: cName.trim(),
        dutySummary: cDuty.trim(),
        isBrain: cIsBrain,
        membershipId: cIsBrain ? null : cMembershipId ? Number(cMembershipId) : null,
      });
      setCreateOpen(false);
      setCName('');
      setCDuty('');
      setCIsBrain(false);
      showToast('已创建 Agent 身份');
      await load();
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '创建失败');
    }
  };

  const handleUpdate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editTarget) return;
    try {
      await api.updateAgent(editTarget.id, { name: eName.trim(), dutySummary: eDuty.trim() });
      setEditTarget(null);
      showToast('Agent 信息已更新');
      await load();
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '更新失败');
    }
  };

  const handleIssueToken = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!issueFor) return;
    try {
      const data = await api.issueToken(issueFor.id, { label: tokLabel.trim() || undefined });
      setIssuedSecret({ agentId: issueFor.id, agentName: issueFor.name, data });
      setIssueFor(null);
      setTokLabel('');
      showToast('新令牌已签发，已自动填入下方 MCP 接入命令');
      await load();
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '签发失败');
    }
  };

  // P1-6：一键复制桌面连接器导入 JSON（若当前已持有该 Agent 刚签发的明文令牌则直接复用，否则签发专用令牌并复制）
  const handleCopyConnectorConfig = async (ag: AgentDto) => {
    setCopyingConnectorId(ag.id);
    try {
      let tokenValue = issuedSecret?.agentId === ag.id ? issuedSecret.data.token : '';
      if (!tokenValue) {
        const created = await api.issueToken(ag.id, { label: `${ag.name} · 桌面连接器` });
        setIssuedSecret({ agentId: ag.id, agentName: ag.name, data: created });
        tokenValue = created.token;
        await load();
      }
      const configJson = JSON.stringify(
        {
          label: ag.name,
          oaUrl: publicUrl.replace(/\/+$/, ''),
          oaToken: tokenValue,
          oaSessionName: ag.isBrain ? 'brain' : `worker-${ag.id}`,
          oaRole: ag.dutySummary || ag.positionTitle || ag.name,
        },
        null,
        2,
      );
      await copyText(configJson);
      showToast(`已复制「${ag.name}」桌面连接器配置 JSON，打开桌面连接器直接粘贴导入即可`);
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '生成连接器配置失败');
    } finally {
      setCopyingConnectorId(null);
    }
  };

  const snippets = buildMcpSnippets(publicUrl, issuedSecret?.data.token ?? '');

  const clientMeta: Record<
    ClientKind,
    {
      cliTitle: string;
      cliHint: string;
      cliCmd: string;
      cfgTitle: string;
      cfgPath: string;
      cfgHint: string;
      cfgCode: string;
    }
  > = {
    claude: {
      cliTitle: '方式 A · 一行命令自动接入',
      cliHint: '在员工本机终端直接运行，自动写入 Claude Code MCP 配置。',
      cliCmd: snippets.claudeCode,
      cfgTitle: '方式 B · 手动配置文件参考',
      cfgPath: '~/.claude.json',
      cfgHint: '如需手动检查或写入项目级 .mcp.json，可直接参考此结构。',
      cfgCode: snippets.claudeJson,
    },
    codex: {
      cliTitle: '方式 A · CLI 命令注册',
      cliHint: '执行前在环境变量中导出 BIPOLAR_OA_TOKEN，或在右侧直接写 config.toml。',
      cliCmd: snippets.codexCli,
      cfgTitle: '方式 B · 手动配置文件参考',
      cfgPath: '~/.codex/config.toml',
      cfgHint: '写入后重启 Codex 会话即可生效，立即获得协作与代办 MCP 工具。',
      cfgCode: snippets.codexToml,
    },
    agy: {
      cliTitle: '方式 A · 连通性一键自检',
      cliHint: '在终端验证本机到 OA 内网 /mcp 端点的 Bearer 鉴权与工具列表。',
      cliCmd: snippets.antigravityCli,
      cfgTitle: '方式 B · Antigravity MCP 配置',
      cfgPath: 'mcp_config.json',
      cfgHint: '粘贴至 Antigravity MCP 设置文件后刷新即可连接企业协作空间。',
      cfgCode: snippets.antigravityJson,
    },
  };

  const activeClient = clientMeta[clientTab];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-[13px]" style={{ color: 'var(--oa-text-2)' }}>
          每个在职岗位最多绑定 1 个活跃岗位 Agent；签发令牌后可在下方一键复制 Claude Code / Codex / Antigravity 接入配置。
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {onNavigate ? (
            <Button variant="glass" pill onClick={() => onNavigate('downloads')}>
              <Download size={14} strokeWidth={2} />
              <span>下载桌面连接器</span>
            </Button>
          ) : null}
          <Button
            variant="primary"
            pill
            onClick={() => {
              setCMembershipId(activeMemberships[0] ? String(activeMemberships[0].id) : '');
              setCreateOpen(true);
            }}
          >
            <Plus size={14} strokeWidth={2.2} />
            <span>创建我的 Agent</span>
          </Button>
        </div>
      </div>

      {error ? <ErrorBanner message={error} onRetry={load} /> : null}

      {/* 新签发令牌的一次性保险箱卡 */}
      {issuedSecret ? (
        <SecretCard
          title={`「${issuedSecret.agentName}」新接入令牌已签发`}
          items={[
            {
              label: issuedSecret.data.tokenRecord.label,
              secret: issuedSecret.data.token,
              meta: `技术名 ${issuedSecret.data.tokenRecord.name}`,
            },
          ]}
          onClose={() => setIssuedSecret(null)}
        />
      ) : null}

      {/* ScreenBench 风格：1 · 挂载 MCP 双栏深色终端工作台 */}
      <section className="oa-sub-panel p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <span className="oa-pill-eyebrow ink">MCP</span>
            <h2 className="m-0 text-[15.5px] font-bold tracking-tight">挂载 MCP 到本机 AI 客户端</h2>
            {issuedSecret ? (
              <Chip tone="ok">已填入「{issuedSecret.agentName}」新令牌</Chip>
            ) : (
              <span className="text-[12px] hidden sm:inline" style={{ color: 'var(--oa-text-3)' }}>
                点击下方任意 Agent「签发令牌」自动注入真实密钥
              </span>
            )}
          </div>
          <SegmentedControl<ClientKind>
            value={clientTab}
            onChange={setClientTab}
            options={[
              { value: 'claude', label: 'Claude Code CLI' },
              { value: 'codex', label: 'Codex' },
              { value: 'agy', label: 'Antigravity' },
            ]}
          />
        </div>

        <div className="grid grid-cols-1 xl:grid-cols-2 gap-3.5">
          {/* 左卡：方式 A 一行命令 */}
          <div
            className="rounded-[15px] p-4 flex flex-col gap-3"
            style={{ background: 'var(--oa-glass-card)', border: '1px solid var(--oa-hairline)' }}
          >
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <Terminal size={14} strokeWidth={1.9} style={{ color: 'var(--oa-text-2)' }} />
                  <span className="font-bold text-[13.5px]">{activeClient.cliTitle}</span>
                </div>
                <div className="text-[11.5px] mt-0.5" style={{ color: 'var(--oa-text-3)' }}>
                  Terminal / Agent
                </div>
              </div>
              <button
                type="button"
                className="oa-ink-copy-btn"
                onClick={() => handleCopyBlock('cli', activeClient.cliCmd, '已复制终端接入命令')}
              >
                {copiedKey === 'cli' ? <Check size={12.5} strokeWidth={2.4} /> : <Copy size={12.5} strokeWidth={2} />}
                <span>{copiedKey === 'cli' ? '已复制' : '一键复制'}</span>
              </button>
            </div>
            <pre className="oa-terminal m-0 select-all whitespace-pre-wrap break-all">{activeClient.cliCmd}</pre>
            <div className="text-[11.5px] mt-auto" style={{ color: 'var(--oa-text-3)' }}>
              {activeClient.cliHint}
            </div>
          </div>

          {/* 右卡：方式 B 手动配置文件 */}
          <div
            className="rounded-[15px] p-4 flex flex-col gap-3"
            style={{ background: 'var(--oa-glass-card)', border: '1px solid var(--oa-hairline)' }}
          >
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 flex-wrap">
                  <FileCode2 size={14} strokeWidth={1.9} style={{ color: 'var(--oa-text-2)' }} />
                  <span className="font-bold text-[13.5px]">{activeClient.cfgTitle}</span>
                  <span className="oa-mono text-[11px] px-1.5 py-0.5 rounded-[6px]" style={{ background: 'var(--oa-surface-soft)', color: 'var(--oa-text-3)' }}>
                    {activeClient.cfgPath}
                  </span>
                </div>
                <div className="text-[11.5px] mt-0.5" style={{ color: 'var(--oa-text-3)' }}>
                  MCP Endpoint：{snippets.mcpUrl}
                </div>
              </div>
              <button
                type="button"
                className="oa-ink-copy-btn"
                onClick={() => handleCopyBlock('cfg', activeClient.cfgCode, '已复制配置文件片段')}
              >
                {copiedKey === 'cfg' ? <Check size={12.5} strokeWidth={2.4} /> : <Copy size={12.5} strokeWidth={2} />}
                <span>{copiedKey === 'cfg' ? '已复制' : '一键复制'}</span>
              </button>
            </div>
            <pre className="oa-terminal m-0 select-all">{activeClient.cfgCode}</pre>
            <div className="text-[11.5px]" style={{ color: 'var(--oa-text-3)' }}>
              {activeClient.cfgHint}
            </div>
          </div>
        </div>
      </section>

      {/* 我的 Agent 身份卡网格 */}
      {agents.length === 0 ? (
        <EmptyState
          title="您尚未创建岗位 Agent"
          description="点击右上角「创建我的 Agent」绑定到您的在职岗位，签发令牌即可让本机 Claude Code / Codex / Antigravity 加入跨部门协作。"
        />
      ) : (
        <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
          {agents.map((ag) => (
            <div key={ag.id} className="oa-sub-panel p-5 space-y-4">
              <div className="flex items-start justify-between gap-3">
                <div className="flex items-start gap-3 min-w-0">
                  <span
                    className="w-10 h-10 rounded-[12px] shrink-0 grid place-items-center"
                    style={{
                      background: ag.isBrain ? 'var(--oa-brain-soft)' : 'var(--oa-agent-soft)',
                      color: ag.isBrain ? 'var(--oa-brain)' : 'var(--oa-agent)',
                    }}
                    aria-hidden="true"
                  >
                    {ag.isBrain ? <Command size={17} strokeWidth={1.9} /> : <Cpu size={17} strokeWidth={1.9} />}
                  </span>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-bold text-[15.5px]">{ag.name}</span>
                      <Chip tone={ag.isBrain ? 'brain' : 'agent'}>{ag.isBrain ? '总大脑' : '岗位 Agent'}</Chip>
                      <Chip tone={ag.presence === 'listening' ? 'ok' : ag.presence === 'active' ? 'brand' : 'neutral'}>
                        {PRESENCE_LABEL[ag.presence]}
                      </Chip>
                      {ag.status === 'disabled' ? <Chip tone="danger">已停用</Chip> : null}
                    </div>
                    <div className="text-[12px] mt-1" style={{ color: 'var(--oa-text-3)' }}>
                      {ag.departmentName ? `${ag.departmentName} · ${ag.positionTitle}` : '老板总大脑（无单部门局限）'}
                    </div>
                  </div>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <Button
                    variant="glass"
                    size="sm"
                    onClick={() => {
                      setEditTarget(ag);
                      setEName(ag.name);
                      setEDuty(ag.dutySummary);
                    }}
                  >
                    <Pencil size={12.5} strokeWidth={1.9} />
                    <span>编辑</span>
                  </Button>
                  {ag.status === 'active' ? (
                    <>
                      <Button
                        variant="glass"
                        size="sm"
                        disabled={copyingConnectorId === ag.id}
                        onClick={() => void handleCopyConnectorConfig(ag)}
                        title="复制含真实令牌的桌面连接器 JSON（若尚未签发将自动签发专用令牌）"
                      >
                        <Copy size={12.5} strokeWidth={2} />
                        <span>{copyingConnectorId === ag.id ? '生成中…' : '复制连接器配置'}</span>
                      </Button>
                      <Button
                        variant="primary"
                        size="sm"
                        onClick={() => {
                          setIssueFor(ag);
                          setTokLabel(`${ag.name} · 办公电脑`);
                        }}
                      >
                        <KeyRound size={12.5} strokeWidth={2} />
                        <span>签发令牌</span>
                      </Button>
                    </>
                  ) : null}
                </div>
              </div>

              <div className="rounded-[12px] px-3.5 py-2.5 text-[12.5px]" style={{ background: 'var(--oa-surface-soft)' }}>
                <span className="font-semibold mr-1.5">基础职责：</span>
                <span style={{ color: 'var(--oa-text-2)' }}>{ag.dutySummary || '未填写（可在编辑中补充 200 字以内职责）'}</span>
              </div>

              <div className="flex items-center justify-between gap-3 py-1">
                <div>
                  <div className="text-[13px] font-semibold">允许代办管理操作</div>
                  <div className="text-[11.5px] mt-0.5" style={{ color: 'var(--oa-text-3)' }}>
                    开启后该 Agent 可调用 3 个代办 MCP 工具；高影响操作与总大脑全部写入仍须人工确认。
                  </div>
                </div>
                <Switch
                  checked={ag.allowDelegate}
                  disabled={ag.status !== 'active'}
                  label={`切换 ${ag.name} 允许代办`}
                  onChange={async (next) => {
                    try {
                      await api.updateAgent(ag.id, { allowDelegate: next });
                      showToast(next ? '已开启 AI 代办权限' : '已关闭 AI 代办权限（未批变更单已作废）');
                      await load();
                    } catch (err) {
                      showToast(err instanceof ApiError ? err.message : '操作失败');
                    }
                  }}
                />
              </div>

              {/* 令牌列表 */}
              <div className="space-y-2 pt-3" style={{ borderTop: '1px solid var(--oa-hairline)' }}>
                <div className="flex items-center justify-between text-[12px] font-semibold" style={{ color: 'var(--oa-text-3)' }}>
                  <span>已签发接入令牌</span>
                  <span className="tabular-nums">
                    {ag.activeTokenCount} 有效 / {ag.tokens.length} 总计
                  </span>
                </div>
                {ag.tokens.length === 0 ? (
                  <div className="text-[12px]" style={{ color: 'var(--oa-text-3)' }}>
                    尚未签发令牌，点击上方「签发令牌」自动生成客户端接入配置。
                  </div>
                ) : (
                  ag.tokens.map((t) => (
                    <div
                      key={t.id}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-[12px] px-3 py-2"
                      style={{ background: 'var(--oa-glass-card)', border: '1px solid var(--oa-hairline)' }}
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <KeyRound size={13.5} strokeWidth={1.8} className="shrink-0 opacity-60" />
                        <div className="min-w-0">
                          <div className="text-[12.5px] font-semibold truncate">{t.label}</div>
                          <div className="oa-mono text-[11px] tabular-nums" style={{ color: 'var(--oa-text-3)' }}>
                            {t.name} · 最近活跃 {formatTime(t.lastSeenAt)}
                          </div>
                        </div>
                      </div>
                      {t.revokedAt ? (
                        <Chip tone="neutral">已撤销</Chip>
                      ) : (
                        <Button
                          variant="danger-glass"
                          size="sm"
                          onClick={() => setRevokeTarget({ id: t.id, label: t.label })}
                        >
                          <Trash2 size={12} strokeWidth={1.9} />
                          <span>撤销</span>
                        </Button>
                      )}
                    </div>
                  ))
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {/* 创建 Agent 弹窗 */}
      <Modal open={createOpen} onClose={() => setCreateOpen(false)} title="创建我的 Agent 身份">
        <form onSubmit={handleCreate} className="space-y-3.5">
          {user.role === 'boss' ? (
            <label className="flex items-center gap-2 text-[13px] cursor-pointer">
              <input type="checkbox" checked={cIsBrain} onChange={(e) => setCIsBrain(e.target.checked)} />
              创建为「公司总大脑」（全公司仅允许 1 个活跃总大脑）
            </label>
          ) : null}
          {!cIsBrain ? (
            <Field label="绑定在职岗位">
              <select
                className="oa-select"
                value={cMembershipId}
                onChange={(e) => setCMembershipId(e.target.value)}
                required
              >
                <option value="">请选择岗位任职</option>
                {activeMemberships.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.departmentName} · {m.positionTitle}
                  </option>
                ))}
              </select>
            </Field>
          ) : null}
          <Field label="Agent 名称">
            <input
              className="oa-input"
              placeholder={cIsBrain ? '例如：总大脑' : '例如：设计助手 / 运营助手 / 视频助手'}
              value={cName}
              onChange={(e) => setCName(e.target.value)}
              required
            />
          </Field>
          <Field label="基础职责说明" hint="最多 200 字，供总大脑与跨部门查询">
            <textarea
              rows={3}
              className="oa-textarea"
              maxLength={200}
              placeholder="例如：负责羽绒服款式设计、版型图稿输出与修改建议整理"
              value={cDuty}
              onChange={(e) => setCDuty(e.target.value)}
            />
          </Field>
          <div className="flex justify-end gap-2 pt-1">
            <Button variant="glass" onClick={() => setCreateOpen(false)}>
              取消
            </Button>
            <Button variant="primary" type="submit">
              创建 Agent
            </Button>
          </div>
        </form>
      </Modal>

      {/* 编辑 Agent 弹窗 */}
      <Modal open={!!editTarget} onClose={() => setEditTarget(null)} title={`编辑 Agent「${editTarget?.name ?? ''}」`}>
        <form onSubmit={handleUpdate} className="space-y-3.5">
          <Field label="Agent 名称">
            <input className="oa-input" value={eName} onChange={(e) => setEName(e.target.value)} required />
          </Field>
          <Field label="基础职责说明" hint="最多 200 字">
            <textarea rows={3} className="oa-textarea" maxLength={200} value={eDuty} onChange={(e) => setEDuty(e.target.value)} />
          </Field>
          <div className="flex justify-end gap-2">
            <Button variant="glass" onClick={() => setEditTarget(null)}>
              取消
            </Button>
            <Button variant="primary" type="submit">
              保存修改
            </Button>
          </div>
        </form>
      </Modal>

      {/* 签发新令牌弹窗 */}
      <Modal open={!!issueFor} onClose={() => setIssueFor(null)} title={`为「${issueFor?.name ?? ''}」签发新令牌`}>
        <form onSubmit={handleIssueToken} className="space-y-3.5">
          <Field label="设备 / 令牌显示名" hint="便于日后识别与单独撤销">
            <input className="oa-input" value={tokLabel} onChange={(e) => setTokLabel(e.target.value)} required />
          </Field>
          <div className="flex justify-end gap-2">
            <Button variant="glass" onClick={() => setIssueFor(null)}>
              取消
            </Button>
            <Button variant="primary" type="submit">
              立即签发
            </Button>
          </div>
        </form>
      </Modal>

      {/* 撤销单张令牌确认弹框 */}
      <ConfirmModal
        open={!!revokeTarget}
        onClose={() => setRevokeTarget(null)}
        title={`撤销令牌「${revokeTarget?.label ?? ''}」`}
        impact="撤销后该令牌立即失效、正在挂起的等待与后台监听将立刻终止，但不影响同 Agent 的其他有效设备令牌。"
        confirmLabel="永久撤销此令牌"
        onConfirm={async () => {
          if (!revokeTarget) return;
          await api.revokeToken(revokeTarget.id);
          setRevokeTarget(null);
          showToast('令牌已永久撤销');
          await load();
        }}
      />
    </div>
  );
}
