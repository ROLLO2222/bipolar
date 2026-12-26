/**
 * 扫描本机已存在的 Codex 与 Claude Code 本地 Session 会话列表（只读安全元数据：Session ID、工作目录、最近活跃时间与真实对话标题）。
 *
 * 标题来源与官方客户端保持一致：
 * - Codex：session_index.jsonl (thread_name) > state_*.sqlite threads 表 (name/title/first_user_message，且自动过滤 archived=1)
 *          > history.jsonl 首条提问 > rollout .jsonl 内容解析；
 * - Claude Code：~/.claude/projects/<proj>/sessions-index.json (customTitle/firstPrompt/summary) > .jsonl 首条真实用户提问。
 *
 * 零第三方依赖（基于 Node 22 / Electron 35 内置只读 node:sqlite，失败自动优雅降级为纯文本扫描），跨 macOS / Windows / Linux 通用。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

function loadBuiltinSqlite() {
  try {
    return require('node:sqlite');
  } catch {
    return null;
  }
}

function walkJsonl(dir, maxDepth, out = [], depth = 0) {
  if (depth > maxDepth || !fs.existsSync(dir)) return out;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      // 跳过 Claude 子代理目录，避免把临时子会话混进主会话列表
      if (ent.name === 'subagents') continue;
      walkJsonl(full, maxDepth, out, depth + 1);
    } else if (ent.isFile() && ent.name.endsWith('.jsonl')) {
      try {
        const st = fs.statSync(full);
        out.push({ full, mtimeMs: st.mtimeMs });
      } catch {
        /* ignore */
      }
    }
  }
  return out;
}

function readFirstChunk(filePath, maxBytes = 64_000) {
  try {
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(maxBytes);
    const bytes = fs.readSync(fd, buf, 0, maxBytes, 0);
    fs.closeSync(fd);
    return buf.toString('utf8', 0, bytes);
  } catch {
    return '';
  }
}

function readTailChunk(filePath, maxBytes = 2 * 1024 * 1024) {
  try {
    const st = fs.statSync(filePath);
    const size = st.size;
    const toRead = Math.min(size, maxBytes);
    const start = Math.max(0, size - toRead);
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(toRead);
    const bytes = fs.readSync(fd, buf, 0, toRead, start);
    fs.closeSync(fd);
    const str = buf.toString('utf8', 0, bytes);
    return start > 0 ? str.slice(str.indexOf('\n') + 1) : str;
  } catch {
    return '';
  }
}

function extractTextFromContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    for (const part of content) {
      if (typeof part === 'string') return part;
      if (part && typeof part.text === 'string' && part.text.trim()) return part.text;
    }
  }
  return '';
}

function cleanSnippet(raw) {
  return String(raw || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 72);
}

function isSystemPromptNoise(txt) {
  if (!txt) return true;
  const trimmed = txt.trim();
  const lower = trimmed.toLowerCase();
  return (
    trimmed.startsWith('# AGENTS.md') ||
    trimmed.startsWith('You are') ||
    lower.startsWith('you are ') ||
    lower.startsWith('<environment_context') ||
    lower.startsWith('<permissions') ||
    lower.startsWith('<instructions') ||
    lower.startsWith('<collaboration_mode') ||
    lower.startsWith('<local-command') ||
    lower.startsWith('<command-name') ||
    lower.startsWith('environment_context') ||
    lower.startsWith('agents.md instructions')
  );
}

function normalizeTimestampMs(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n < 1e12 ? Math.floor(n * 1000) : Math.floor(n);
}

/** 读取 ~/.codex/session_index.jsonl（id -> 最新 thread_name） */
function loadCodexSessionIndexNames(codexHome) {
  const map = new Map();
  const fp = path.join(codexHome, 'session_index.jsonl');
  if (!fs.existsSync(fp)) return map;
  try {
    const raw = fs.readFileSync(fp, 'utf8');
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line);
        const id = String(obj.id || '').trim();
        const name = cleanSnippet(obj.thread_name || obj.name || '');
        if (id && name) map.set(id, name);
      } catch {
        /* ignore malformed line */
      }
    }
  } catch {
    /* ignore */
  }
  return map;
}

/** 读取 ~/.codex/history.jsonl 尾部 2MB，获取每个 session_id 的首条用户输入作为标题兜底 */
function loadCodexHistoryFirstPrompts(codexHome) {
  const map = new Map();
  const fp = path.join(codexHome, 'history.jsonl');
  if (!fs.existsSync(fp)) return map;
  const raw = readTailChunk(fp, 2 * 1024 * 1024);
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line);
      const id = String(obj.session_id || obj.id || '').trim();
      if (!id || map.has(id)) continue;
      const txt = cleanSnippet(obj.text || '');
      if (txt && !isSystemPromptNoise(txt)) map.set(id, txt);
    } catch {
      /* ignore */
    }
  }
  return map;
}

/** 找到 ~/.codex 下最新版本号的 state_*.sqlite 并只读查询 threads 表（与 codex resume / Codex App 同源） */
function loadCodexFromStateSqlite(codexHome, limit, indexNames) {
  const sqlite = loadBuiltinSqlite();
  if (!sqlite?.DatabaseSync) return null;

  let entries;
  try {
    entries = fs.readdirSync(codexHome);
  } catch {
    return null;
  }
  const candidates = entries
    .map((name) => {
      const m = /^state_(\d+)\.sqlite$/.exec(name);
      return m ? { name, ver: Number(m[1]), full: path.join(codexHome, name) } : null;
    })
    .filter(Boolean)
    .sort((a, b) => b.ver - a.ver);
  if (!candidates.length) return null;

  let db;
  try {
    db = new sqlite.DatabaseSync(candidates[0].full, { readOnly: true });
    const cols = db.prepare('PRAGMA table_info(threads)').all().map((c) => c.name);
    if (!cols.includes('id') || !cols.includes('cwd')) return null;

    const hasName = cols.includes('name');
    const hasTitle = cols.includes('title');
    const hasFirstMsg = cols.includes('first_user_message');
    const hasPreview = cols.includes('preview');
    const hasArchived = cols.includes('archived');
    const hasUpdatedMs = cols.includes('updated_at_ms');
    const hasRecencyMs = cols.includes('recency_at_ms');
    const hasUpdated = cols.includes('updated_at');

    const selectParts = [
      'id',
      'cwd',
      hasName ? 'name' : "'' AS name",
      hasTitle ? 'title' : "'' AS title",
      hasFirstMsg ? 'first_user_message' : "'' AS first_user_message",
      hasPreview ? 'preview' : "'' AS preview",
      hasRecencyMs
        ? 'COALESCE(recency_at_ms, updated_at_ms, updated_at * 1000, 0) AS sort_ts'
        : hasUpdatedMs
          ? 'COALESCE(updated_at_ms, updated_at * 1000, 0) AS sort_ts'
          : hasUpdated
            ? 'COALESCE(updated_at * 1000, 0) AS sort_ts'
            : '0 AS sort_ts',
    ];
    const whereClause = hasArchived ? 'WHERE COALESCE(archived, 0) = 0' : '';
    const sql = `SELECT ${selectParts.join(', ')} FROM threads ${whereClause} ORDER BY sort_ts DESC LIMIT ?`;
    const rows = db.prepare(sql).all(limit);

    const out = [];
    for (const r of rows) {
      const id = String(r.id || '').trim();
      if (!id) continue;
      const picked =
        indexNames.get(id) ||
        cleanSnippet(r.name) ||
        cleanSnippet(r.title) ||
        cleanSnippet(r.first_user_message) ||
        cleanSnippet(r.preview);
      out.push({
        tool: 'codex',
        sessionId: id,
        cwd: String(r.cwd || '').trim() || os.homedir(),
        title: (picked && !isSystemPromptNoise(picked) ? picked : '') || `Codex 会话 ${id.slice(0, 8)}`,
        updatedAt: normalizeTimestampMs(r.sort_ts),
      });
    }
    return out;
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore */
    }
  }
}

export function scanCodexSessions(limit = 120) {
  const codexHome = path.join(os.homedir(), '.codex');
  if (!fs.existsSync(codexHome)) return [];

  const indexNames = loadCodexSessionIndexNames(codexHome);

  // 1. 优先直读 Codex 官方 state_*.sqlite（与 codex resume / Codex App 标题及目录 100% 对齐，且自动排除归档会话）
  const fromDb = loadCodexFromStateSqlite(codexHome, limit, indexNames);
  if (fromDb && fromDb.length > 0) {
    return fromDb;
  }

  // 2. 兜底：无 state_*.sqlite 时扫描 sessions/**/*.jsonl 并合并 session_index.jsonl 与 history.jsonl
  const historyNames = loadCodexHistoryFirstPrompts(codexHome);
  const root = path.join(codexHome, 'sessions');
  const files = walkJsonl(root, 4).sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, limit * 2);
  const results = [];

  for (const f of files) {
    const chunk = readFirstChunk(f.full, 128_000);
    const lines = chunk.split('\n').filter(Boolean);
    let sessionId = '';
    let cwd = '';
    let title = '';

    for (const line of lines.slice(0, 60)) {
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (obj.type === 'session_meta' && obj.payload) {
        sessionId = obj.payload.id || obj.payload.session_id || sessionId;
        cwd = obj.payload.cwd || cwd;
      } else if (!title && obj.type === 'event_msg' && obj.payload?.type === 'user_message' && obj.payload?.message) {
        const txt = cleanSnippet(obj.payload.message);
        if (txt && !isSystemPromptNoise(txt)) title = txt;
      } else if (!title && obj.type === 'response_item' && obj.payload?.role === 'user') {
        const raw = extractTextFromContent(obj.payload.content);
        if (raw && !isSystemPromptNoise(raw.trim())) {
          const txt = cleanSnippet(raw);
          if (txt && !isSystemPromptNoise(txt)) title = txt;
        }
      }
      if (sessionId && cwd && title) break;
    }

    if (!sessionId) continue;
    const finalTitle =
      indexNames.get(sessionId) ||
      historyNames.get(sessionId) ||
      title ||
      `Codex 会话 ${sessionId.slice(0, 8)}`;

    results.push({
      tool: 'codex',
      sessionId,
      cwd: cwd || os.homedir(),
      title: finalTitle,
      updatedAt: Math.floor(f.mtimeMs),
    });
    if (results.length >= limit) break;
  }
  return results;
}

/** 读取 ~/.claude/projects/<project>/sessions-index.json 元数据索引 */
function loadClaudeSessionsIndex(claudeProjectsDir) {
  const map = new Map();
  if (!fs.existsSync(claudeProjectsDir)) return map;
  let dirs;
  try {
    dirs = fs.readdirSync(claudeProjectsDir, { withFileTypes: true });
  } catch {
    return map;
  }
  for (const ent of dirs) {
    if (!ent.isDirectory()) continue;
    const idxPath = path.join(claudeProjectsDir, ent.name, 'sessions-index.json');
    if (!fs.existsSync(idxPath)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(idxPath, 'utf8'));
      const entries = Array.isArray(parsed?.entries) ? parsed.entries : [];
      for (const item of entries) {
        const sid = String(item?.sessionId || '').trim();
        if (!sid) continue;
        const customTitle = cleanSnippet(item.customTitle || '');
        const firstPrompt = cleanSnippet(item.firstPrompt || '');
        const summary = cleanSnippet(item.summary || '');
        const title =
          (customTitle && !isSystemPromptNoise(customTitle) ? customTitle : '') ||
          (firstPrompt && !isSystemPromptNoise(firstPrompt) ? firstPrompt : '') ||
          (summary && !isSystemPromptNoise(summary) ? summary : '');
        const mtime =
          normalizeTimestampMs(item.fileMtime) ||
          (item.modified ? Date.parse(item.modified) : 0) ||
          0;
        map.set(sid, {
          title,
          cwd: String(item.projectPath || '').trim(),
          updatedAt: Number.isFinite(mtime) ? mtime : 0,
        });
      }
    } catch {
      /* ignore */
    }
  }
  return map;
}

export function scanClaudeSessions(limit = 120) {
  const root = path.join(os.homedir(), '.claude', 'projects');
  if (!fs.existsSync(root)) return [];

  const indexMap = loadClaudeSessionsIndex(root);
  const files = walkJsonl(root, 2).sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, limit * 2);
  const results = [];
  const seen = new Set();

  for (const f of files) {
    const baseId = path.basename(f.full, '.jsonl');
    const indexed = indexMap.get(baseId);
    const chunk = readFirstChunk(f.full, 64_000);
    const lines = chunk.split('\n').filter(Boolean);
    let sessionId = baseId;
    let cwd = indexed?.cwd || '';
    let title = indexed?.title || '';

    for (const line of lines.slice(0, 35)) {
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (obj.sessionId) sessionId = obj.sessionId;
      if (obj.cwd && !cwd) cwd = obj.cwd;
      if (!title && obj.type === 'user' && !obj.isMeta && obj.message) {
        const raw = extractTextFromContent(obj.message.content);
        if (raw && !isSystemPromptNoise(raw.trim())) {
          const txt = cleanSnippet(raw);
          if (txt && !isSystemPromptNoise(txt)) title = txt;
        }
      }
      if (sessionId && cwd && title) break;
    }

    if (!sessionId || seen.has(sessionId)) continue;
    seen.add(sessionId);
    const idxBySid = indexMap.get(sessionId);
    results.push({
      tool: 'claude',
      sessionId,
      cwd: cwd || idxBySid?.cwd || os.homedir(),
      title: title || idxBySid?.title || `Claude 会话 ${sessionId.slice(0, 8)}`,
      updatedAt: Math.max(Math.floor(f.mtimeMs), idxBySid?.updatedAt || 0),
    });
    if (results.length >= limit) break;
  }
  return results;
}

export function scanAllLocalSessions(limitPerTool = 120) {
  return {
    codex: scanCodexSessions(limitPerTool),
    claude: scanClaudeSessions(limitPerTool),
  };
}
