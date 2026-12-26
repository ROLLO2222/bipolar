/**
 * 扫描本机已存在的 Codex 与 Claude Code 本地 Session 会话列表（只读安全元数据：Session ID、工作目录、最近活跃时间与标题摘要）。
 * 让员工可以在桌面连接器里直接勾选“某一个专职干活的 Session”进行精准绑定，绝不干扰日常其他会话。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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

function readFirstChunk(filePath, maxBytes = 24_000) {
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
    .slice(0, 64);
}

function isSystemPromptNoise(txt) {
  if (!txt) return true;
  const lower = txt.toLowerCase();
  return (
    txt.startsWith('# AGENTS.md') ||
    txt.startsWith('You are') ||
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

export function scanCodexSessions(limit = 120) {
  const root = path.join(os.homedir(), '.codex', 'sessions');
  const files = walkJsonl(root, 4).sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, limit * 2);
  const results = [];

  for (const f of files) {
    const chunk = readFirstChunk(f.full, 32_000);
    const lines = chunk.split('\n').filter(Boolean);
    let sessionId = '';
    let cwd = '';
    let title = '';

    for (const line of lines.slice(0, 45)) {
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (obj.type === 'session_meta' && obj.payload) {
        sessionId = obj.payload.id || obj.payload.session_id || sessionId;
        cwd = obj.payload.cwd || cwd;
      } else if (!title && obj.type === 'response_item' && obj.payload?.role === 'user') {
        const raw = extractTextFromContent(obj.payload.content);
        if (raw && !isSystemPromptNoise(raw.trim())) {
          const txt = cleanSnippet(raw);
          if (txt && !isSystemPromptNoise(txt)) {
            title = txt;
          }
        }
      } else if (!title && obj.type === 'event_msg' && obj.payload?.type === 'user_message' && obj.payload?.message) {
        const txt = cleanSnippet(obj.payload.message);
        if (txt && !isSystemPromptNoise(txt)) {
          title = txt;
        }
      }
      if (sessionId && cwd && title) break;
    }

    if (!sessionId) continue;
    results.push({
      tool: 'codex',
      sessionId,
      cwd: cwd || os.homedir(),
      title: title || `Codex 会话 ${sessionId.slice(0, 8)}`,
      updatedAt: Math.floor(f.mtimeMs),
    });
    if (results.length >= limit) break;
  }
  return results;
}

export function scanClaudeSessions(limit = 120) {
  const root = path.join(os.homedir(), '.claude', 'projects');
  const files = walkJsonl(root, 2).sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, limit * 2);
  const results = [];

  for (const f of files) {
    const baseId = path.basename(f.full, '.jsonl');
    const chunk = readFirstChunk(f.full, 32_000);
    const lines = chunk.split('\n').filter(Boolean);
    let sessionId = baseId;
    let cwd = '';
    let title = '';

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

    results.push({
      tool: 'claude',
      sessionId,
      cwd: cwd || os.homedir(),
      title: title || `Claude 会话 ${sessionId.slice(0, 8)}`,
      updatedAt: Math.floor(f.mtimeMs),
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
