import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeOaBaseUrl } from './oa-account.mjs';
import { writeFileAtomic } from './secret-store.mjs';

const KEY = 'bipolar-oa';
const SECTION = /^\[\[?\s*(?:mcp_servers|"mcp_servers"|'mcp_servers')\s*\.\s*(?:bipolar[-_]oa|"bipolar[-_]oa"|'bipolar[-_]oa')\s*(?:\.|\])/;

const ROOT_KEY = /^(?:mcp_servers|"mcp_servers"|'mcp_servers')\s*\.\s*/;
const SERVER_KEY = /^(?:bipolar[-_]oa|"bipolar[-_]oa"|'bipolar[-_]oa')\s*(?:\.|=)/;

// 只在顶层识别表头。数组内部的 [..]、引号里的 # 和多行提示词中的伪节头均属于原值。
function scanToml(text) {
  let quote = '';
  let depth = 0;
  let removing = false;
  let scope = 'root';
  let removingValue = false;
  let configured = false;
  let hasToken = false;
  let url = null;
  const kept = [];
  for (const line of text.split(/(?<=\n)/)) {
    const top = !quote && depth === 0;
    const trimmed = line.trimStart();
    let key = trimmed;
    if (top) {
      removingValue = false;
      if (trimmed.startsWith('[')) {
        scope = /^\[\s*(?:mcp_servers|"mcp_servers"|'mcp_servers')\s*\]/.test(trimmed) ? 'servers' : 'other';
        removing = SECTION.test(trimmed);
      } else {
        // 点键只跳过本次赋值（含跨行数组/字符串），不能吞掉紧接的其他配置。
        if (scope === 'root' && /^(?:mcp_servers|"mcp_servers"|'mcp_servers')\s*=/.test(trimmed)) {
          throw new Error('请先将内联 mcp_servers 改为独立 TOML 表，原文件未改动');
        }
        if (scope === 'servers' || (scope === 'root' && ROOT_KEY.test(trimmed))) {
          if (scope === 'root') key = key.replace(ROOT_KEY, '');
          removingValue = SERVER_KEY.test(key);
          if (removingValue) key = key.replace(SERVER_KEY, '').trimStart();
        }
      }
      configured ||= removing || removingValue;
    }
    if ((!removing && !removingValue) || (top && (!trimmed || trimmed.startsWith('#')))) kept.push(line);
    else if (top) {
      const match = /^url\s*=\s*("(?:\\.|[^"\\])*"|'[^']*')/.exec(key);
      if (match) {
        try {
          url = normalizeOaBaseUrl(match[1][0] === '"' ? JSON.parse(match[1]) : match[1].slice(1, -1));
        } catch { /* 非标准转义不回显 */ }
      }
      hasToken ||= /Authorization["']?\s*=\s*["']Bearer\s+[^"'\s]/i.test(trimmed);
    }
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (quote) {
        if (quote[0] === '"' && c === '\\') { i++; continue; }
        if (line.startsWith(quote, i)) {
          i += quote.length - 1;
          if (quote.length === 3) while (line[i + 1] === c) i++;
          quote = '';
        }
      } else if (c === '#') break;
      else if (c === '"' || c === "'") {
        quote = line.startsWith(c.repeat(3), i) ? c.repeat(3) : c;
        i += quote.length - 1;
      } else if (c === '[' || c === '{') depth++;
      else if (c === ']' || c === '}') depth--;
    }
    if (quote.length === 1 || depth < 0) throw new Error('请先修复 Codex TOML 的引号或括号');
  }
  if (quote || depth) throw new Error('请先修复 Codex TOML 未闭合的字符串或数组');
  return { kept: kept.join(''), configured, url, hasToken };
}

function parseClaude(raw) {
  try {
    const obj = JSON.parse(raw);
    const object = x => x && typeof x === 'object' && !Array.isArray(x);
    if (!object(obj) || ('mcpServers' in obj && !object(obj.mcpServers))) throw new Error();
    return obj;
  } catch {
    throw new Error('请先修复 ~/.claude.json 的 JSON 语法或 mcpServers 结构，原文件未改动');
  }
}

export class McpInstaller {
  constructor({ homeDir = os.homedir() } = {}) {
    this.paths = { codex: path.join(homeDir, '.codex', 'config.toml'), claude: path.join(homeDir, '.claude.json') };
  }

  read(target) {
    if (!Object.hasOwn(this.paths, target)) throw new Error('请选择 Codex 或 Claude');
    const filename = this.paths[target];
    const st = fs.lstatSync(filename, { throwIfNoEntry: false });
    const realPath = st?.isSymbolicLink() ? fs.realpathSync(filename) : filename;
    if (st && !fs.statSync(realPath).isFile()) throw new Error('MCP 配置必须是普通文件');
    const raw = st ? fs.readFileSync(realPath, 'utf8') : '';
    const status = { path: filename, exists: !!st };
    if (target === 'codex') {
      const { kept, configured, url, hasToken } = scanToml(raw);
      return { realPath, raw, kept, status: { ...status, configured, url, hasToken } };
    }
    const obj = st ? parseClaude(raw) : {};
    const conf = obj.mcpServers?.[KEY];
    return {
      realPath, raw, obj, status: {
        ...status, configured: Object.hasOwn(obj.mcpServers || {}, KEY),
        url: normalizeOaBaseUrl(conf?.url), hasToken: !!conf?.headers?.Authorization,
      },
    };
  }

  getStatus() {
    const result = {};
    for (const target of Object.keys(this.paths)) {
      try {
        result[target] = this.read(target).status;
      } catch (err) {
        result[target] = { path: this.paths[target], exists: true, error: err.code ? '无法读取配置文件' : err.message };
      }
    }
    return result;
  }

  install({ target, oaUrl, oaToken }) {
    const base = normalizeOaBaseUrl(oaUrl);
    if (!base || typeof oaToken !== 'string' || !oaToken.trim() || /[\x00-\x1f\x7f]/.test(oaToken)) {
      throw new Error('无效的 OA 地址或令牌');
    }
    return this.write(target, { url: base + '/mcp', authorization: 'Bearer ' + oaToken });
  }

  remove({ target }) { return this.write(target, null); }

  write(target, config) {
    const { realPath, raw, obj, kept, status } = this.read(target);
    if (!config && !status.configured) return status;
    const nl = raw.includes('\r\n') ? '\r\n' : '\n';
    let next;
    if (target === 'codex') {
      next = kept;
      if (config) {
        if (next && !next.endsWith('\n')) next += nl;
        next += [
          '[mcp_servers.bipolar-oa]',
          'url = ' + JSON.stringify(config.url),
          'http_headers = { Authorization = ' + JSON.stringify(config.authorization) + ' }', '',
        ].join(nl);
      }
    } else {
      if (!config) delete obj.mcpServers[KEY];
      else {
        obj.mcpServers ??= {};
        obj.mcpServers[KEY] = { type: 'http', url: config.url, headers: { Authorization: config.authorization } };
      }
      next = JSON.stringify(obj, null, 2).replaceAll('\n', nl) + nl;
    }
    // 备份也原子替换，防止沿旧 .bipolar-bak 软链写到别处。
    if (status.exists) writeFileAtomic(realPath + '.bipolar-bak', raw);
    writeFileAtomic(realPath, next);
    return this.read(target).status;
  }
}
