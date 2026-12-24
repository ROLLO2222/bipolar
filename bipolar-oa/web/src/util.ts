/**
 * 前端通用工具：时间格式化、角色文案、剪贴板复制与三大客户端（Claude Code / Codex / Antigravity）MCP 接入命令生成。
 */
import type { UserDto, UserRole } from '../../src/shared/org.js';

export function formatTime(ts: number | null | undefined): string {
  if (!ts) return '—';
  const d = new Date(ts);
  const now = new Date();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  if (d.toDateString() === now.toDateString()) return `今天 ${hh}:${mm}`;
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  const da = String(d.getDate()).padStart(2, '0');
  return `${mo}-${da} ${hh}:${mm}`;
}

export function roleLabel(role: UserRole): string {
  if (role === 'boss') return '老板';
  if (role === 'sysadmin') return '系统管理员';
  return '普通员工';
}

export function projectTypeLabel(t: string): string {
  if (t === 'department') return '部门项目';
  if (t === 'company') return '全公司';
  return '跨部门项目';
}

export function isDeptHead(user: UserDto | null | undefined): boolean {
  if (!user) return false;
  return user.memberships.some((m) => m.status === 'active' && m.isDeptHead);
}

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export function buildMcpSnippets(publicUrl: string, rawToken: string) {
  const mcpUrl = `${(publicUrl || window.location.origin).replace(/\/+$/, '')}/mcp`;
  const token = rawToken || '<在此填入刚刚签发的_Bearer_令牌>';
  return {
    mcpUrl,
    claudeCode: `claude mcp add --transport http bipolar-oa "${mcpUrl}" --header "Authorization: Bearer ${token}"`,
    claudeJson: JSON.stringify(
      {
        mcpServers: {
          'bipolar-oa': {
            type: 'http',
            url: mcpUrl,
            headers: { Authorization: `Bearer ${token}` },
          },
        },
      },
      null,
      2,
    ),
    codexCli: `codex mcp add bipolar-oa --url "${mcpUrl}" --bearer-token-env-var BIPOLAR_OA_TOKEN`,
    codexToml: `[mcp_servers.bipolar-oa]\nurl = "${mcpUrl}"\nhttp_headers = { Authorization = "Bearer ${token}" }`,
    antigravityCli: `curl -sS -X POST "${mcpUrl}" -H "Authorization: Bearer ${token}" -H "Content-Type: application/json" -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'`,
    antigravityJson: JSON.stringify(
      {
        mcpServers: {
          'bipolar-oa': {
            serverUrl: mcpUrl,
            headers: { Authorization: `Bearer ${token}` },
          },
        },
      },
      null,
      2,
    ),
  };
}
