/**
 * 跨平台四客户端（Codex / Claude Code / Antigravity / Pi Agent）精准 Session ID 唤醒执行器（P0-1 / P1-3）。
 * 安全与跨平台不变量：
 * 1. 所有 Prompt 一律经 stdin 管道传入（零命令行拼接、彻底杜绝 Windows CVE-2024-27980 注入与 8191 字符截断）；
 * 2. sessionId 强制匹配 /^[A-Za-z0-9._-]{1,128}$/ 且禁止以 '-' 开头，严防参数注入；
 * 3. Windows 下对 .cmd 包装器解析底层 .js 入口并以 ELECTRON_RUN_AS_NODE=1 + node 直接无 shell 启动，严禁对动态输入启用 shell: true；
 * 4. 启动时自动补全 macOS/Windows GUI 缺失的常见 PATH，并提供 4 客户端环境自检；
 * 5. 子进程环境变量严格剥离 CONNECTOR_SECRET 与 ELECTRON_* 内部变量；
 * 6. 进程树强杀：POSIX 使用 detached 进程组 -pid (SIGTERM + 4s SIGKILL 兜底)，Windows 使用 taskkill /T /F。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';

const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const SUPPORTED_TOOLS = ['codex', 'claude', 'agy', 'pi'];

/** 校验 sessionId 合法性，防止参数注入 */
export function validateSessionId(sessionId) {
  if (!sessionId) return '';
  const clean = String(sessionId).trim();
  if (!SESSION_ID_RE.test(clean)) {
    throw new Error('Session ID 格式不合法（仅允许字母、数字、点、下划线、短横线，且不能以短横线开头）');
  }
  return clean;
}

/** 构造安全的子进程环境变量：补全 GUI 缺失的常用 PATH，同时剥离连接器密钥与 Electron 内部变量 */
export function buildSafeChildEnv(baseEnv = process.env) {
  const env = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined) continue;
    if (k === 'CONNECTOR_SECRET') continue;
    if (k.startsWith('ELECTRON_')) continue;
    if (k.startsWith('CHROME_CRASHPAD')) continue;
    env[k] = v;
  }

  const home = os.homedir();
  const sep = process.platform === 'win32' ? ';' : ':';
  const currentPath = env.PATH || env.Path || '';
  const extraDirs =
    process.platform === 'win32'
      ? [
          path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'npm'),
          path.join(home, '.local', 'bin'),
          path.join(home, '.bun', 'bin'),
          path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'Programs', 'Antigravity', 'resources', 'app', 'bin'),
        ]
      : [
          '/opt/homebrew/bin',
          '/opt/homebrew/sbin',
          '/usr/local/bin',
          path.join(home, '.local', 'bin'),
          path.join(home, '.npm-global', 'bin'),
          path.join(home, '.bun', 'bin'),
          path.join(home, '.volta', 'bin'),
          '/usr/bin',
          '/bin',
        ];

  // macOS 上额外探测常见 nvm 当前 Node bin 目录
  if (process.platform !== 'win32') {
    const nvmDir = path.join(home, '.nvm', 'versions', 'node');
    try {
      if (fs.existsSync(nvmDir)) {
        const versions = fs.readdirSync(nvmDir).sort().reverse();
        if (versions[0]) extraDirs.unshift(path.join(nvmDir, versions[0], 'bin'));
      }
    } catch {
      /* ignore */
    }
  }

  const existing = currentPath.split(sep).filter(Boolean);
  const merged = [];
  for (const dir of [...extraDirs, ...existing]) {
    if (dir && !merged.includes(dir)) merged.push(dir);
  }
  env.PATH = merged.join(sep);
  if (process.platform === 'win32') env.Path = env.PATH;
  return env;
}

/** 在指定 PATH 与候选路径中解析 CLI 可执行文件 */
export function resolveToolBinary(tool, customBins = {}, env = buildSafeChildEnv()) {
  const custom = customBins?.[tool] ? String(customBins[tool]).trim() : '';
  if (custom && fs.existsSync(custom)) {
    return custom;
  }

  const isWin = process.platform === 'win32';
  const home = os.homedir();
  const names = isWin ? [`${tool}.exe`, `${tool}.cmd`, tool] : [tool];

  const pathDirs = String(env.PATH || env.Path || '')
    .split(isWin ? ';' : ':')
    .filter(Boolean);

  // 显式优先目录
  const priorityDirs = isWin
    ? [
        path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'npm'),
        path.join(home, '.local', 'bin'),
        path.join(home, '.bun', 'bin'),
      ]
    : ['/opt/homebrew/bin', path.join(home, '.local', 'bin'), '/usr/local/bin', path.join(home, '.bun', 'bin')];

  const allDirs = [...new Set([...priorityDirs, ...pathDirs])];
  for (const dir of allDirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return candidate;
        }
      } catch {
        /* ignore */
      }
    }
  }
  return null;
}

/**
 * Windows .cmd npm/pnpm/Electron shim 无 shell 解析器（P0-1 / P1-2）：
 * - 同时兼容 "%dp0%\..."（npm）与 "%~dp0..."（pnpm / Antigravity / 原生批处理，无尾部 %）；
 * - 解析 .exe 时严格排除 node.exe，防止误将 node.exe 当作业务 CLI 执行；
 * - 若指向 .js/.mjs/.cjs 入口则以独立 Node（Electron 下设 ELECTRON_RUN_AS_NODE=1）无 shell 启动，绝不回退 shell: true。
 */
export function prepareSpawnTarget(binPath, args, childEnv, platform = process.platform) {
  if (platform === 'win32' && /\.(cmd|bat)$/i.test(binPath)) {
    try {
      const content = fs.readFileSync(binPath, 'utf8');
      const dir = path.dirname(binPath);
      const resolveRel = (rawRel) => path.resolve(dir, rawRel.replace(/^[\\/]+/, '').replace(/\\/g, path.sep));

      const jsMatch = /"%(?:~dp0\\?|dp0%\\)([^"\r\n]+\.(?:m?js|cjs))"/i.exec(content);
      const scriptPath = jsMatch ? resolveRel(jsMatch[1]) : null;
      const hasScript = Boolean(scriptPath && fs.existsSync(scriptPath));

      let nonNodeExe = null;
      const exeRe = /"%(?:~dp0\\?|dp0%\\)([^"\r\n]+\.exe)"/gi;
      let em;
      while ((em = exeRe.exec(content)) !== null) {
        const candidate = resolveRel(em[1]);
        if (/^node\.exe$/i.test(path.basename(candidate))) continue;
        if (fs.existsSync(candidate)) {
          nonNodeExe = candidate;
          break;
        }
      }

      if (nonNodeExe && hasScript) {
        // Electron CLI wrapper（如 agy.cmd -> Antigravity.exe + cli.js）
        return {
          command: nonNodeExe,
          args: [scriptPath, ...args],
          env: { ...childEnv, ELECTRON_RUN_AS_NODE: '1' },
        };
      }
      if (hasScript) {
        const isElectron = Boolean(process.versions && process.versions.electron);
        const env = { ...childEnv };
        if (isElectron) env.ELECTRON_RUN_AS_NODE = '1';
        return {
          command: process.execPath,
          args: [scriptPath, ...args],
          env,
        };
      }
      if (nonNodeExe) {
        return { command: nonNodeExe, args, env: childEnv };
      }
    } catch {
      /* 解析失败则明确提示用户配置真实 .exe / .js 路径，绝不降级到 shell: true */
    }
    throw new Error(`Windows 检测到批处理包装脚本 ${binPath} 但无法安全解析其入口脚本，请在环境设置中指定对应的 .exe 或 .js 路径。`);
  }
  return { command: binPath, args, env: childEnv };
}

/** 跨平台进程树强杀（POSIX -pid 进程组 + 4s SIGKILL 兜底；Windows taskkill /T /F） */
export function terminateProcessTree(child) {
  if (!child || !child.pid || child.killed) return;
  const pid = child.pid;
  if (process.platform === 'win32') {
    execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {});
    return;
  }
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try {
      child.kill('SIGTERM');
    } catch {
      /* ignore */
    }
  }
  const forceTimer = setTimeout(() => {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
    }
  }, 4000);
  forceTimer.unref?.();
  child.once('close', () => clearTimeout(forceTimer));
}

/** 一键环境自检：探测本机 4 款客户端的安装状态、路径与版本号 */
export async function checkLocalCliEnvironment(customBins = {}) {
  const env = buildSafeChildEnv();
  const labels = {
    codex: 'Codex CLI',
    claude: 'Claude Code CLI',
    agy: 'Antigravity CLI (agy)',
    pi: 'Pi Agent CLI',
  };

  const results = await Promise.all(
    SUPPORTED_TOOLS.map(async (tool) => {
      const binPath = resolveToolBinary(tool, customBins, env);
      if (!binPath) {
        return { tool, label: labels[tool], installed: false, path: null, version: null, customPath: customBins?.[tool] || '' };
      }
      const version = await new Promise((resolve) => {
        try {
          const target = prepareSpawnTarget(binPath, ['--version'], env);
          execFile(target.command, target.args, { env: target.env, timeout: 4000, windowsHide: true }, (err, stdout, stderr) => {
            if (err && !stdout && !stderr) return resolve('已安装（版本未知）');
            const first = String(stdout || stderr || '').trim().split('\n')[0] || '已安装';
            resolve(first.slice(0, 80));
          });
        } catch (e) {
          resolve(`路径异常: ${e.message}`);
        }
      });
      return {
        tool,
        label: labels[tool],
        installed: true,
        path: binPath,
        version,
        customPath: customBins?.[tool] || '',
      };
    }),
  );

  return {
    platform: process.platform,
    arch: process.arch,
    homeDir: os.homedir(),
    tools: results,
  };
}

/**
 * 精准执行/唤醒指定 Session（Prompt 经 stdin 传入，零 shell 注入）。
 * @returns {Promise<{ sessionId: string, replyText: string, exitCode: number }>}
 */
export function runAgentSession({
  tool,
  sessionId,
  sessionInitialized = false,
  cwd,
  prompt,
  customBins = {},
  onEvent,
  onChild,
  timeoutMs = 180_000,
}) {
  return new Promise((resolve, reject) => {
    if (!SUPPORTED_TOOLS.includes(tool)) {
      reject(new Error(`不支持的客户端类型: ${tool}`));
      return;
    }

    let resolvedSessionId;
    try {
      resolvedSessionId = validateSessionId(sessionId);
    } catch (e) {
      reject(e);
      return;
    }

    const safeEnv = buildSafeChildEnv();
    const binPath = resolveToolBinary(tool, customBins, safeEnv);
    if (!binPath) {
      reject(new Error(`未在本机找到 ${tool} 可执行文件，请先安装或在「环境自检」中指定路径`));
      return;
    }

    const workDir = cwd && fs.existsSync(cwd) ? cwd : os.homedir();
    let args = [];

    if (tool === 'codex') {
      if (resolvedSessionId) {
        // 使用 '-' 显式从 stdin 读取 prompt
        args = ['exec', 'resume', '--json', '--skip-git-repo-check', resolvedSessionId, '-'];
      } else {
        args = ['exec', '--json', '--skip-git-repo-check', '-s', 'read-only', '-'];
      }
    } else if (tool === 'claude') {
      if (resolvedSessionId && sessionInitialized) {
        args = ['-p', '--resume', resolvedSessionId, '--output-format', 'stream-json', '--verbose'];
      } else {
        if (!resolvedSessionId) resolvedSessionId = crypto.randomUUID();
        args = ['-p', '--session-id', resolvedSessionId, '--output-format', 'stream-json', '--verbose'];
      }
    } else if (tool === 'agy') {
      // 增加 --disable-slash-commands 防止群聊消息首字符 '/' 触发本地斜杠命令
      if (resolvedSessionId && sessionInitialized) {
        args = ['-p', '--disable-slash-commands', '--resume', resolvedSessionId, '--output-format', 'json', '--print-timeout', '120s'];
      } else {
        args = ['-p', '--disable-slash-commands', '--output-format', 'json', '--print-timeout', '120s'];
      }
    } else if (tool === 'pi') {
      if (!resolvedSessionId) resolvedSessionId = `pi-${crypto.randomBytes(4).toString('hex')}`;
      args = ['-p', '--session-id', resolvedSessionId, '--mode', 'json', '--no-tools'];
    }

    let target;
    try {
      target = prepareSpawnTarget(binPath, args, safeEnv);
    } catch (e) {
      reject(e);
      return;
    }

    const toolLabel =
      tool === 'agy' ? 'ANTIGRAVITY' : tool === 'pi' ? 'PI AGENT' : tool === 'claude' ? 'CLAUDE CODE' : 'CODEX';

    onEvent?.({
      type: 'spawn',
      message: resolvedSessionId
        ? `精准唤醒 ${toolLabel} 会话 ${resolvedSessionId.slice(0, 14)}…`
        : `正在为该岗位初始化专属 ${toolLabel} 工作会话…`,
    });

    const isWin = process.platform === 'win32';
    const child = spawn(target.command, target.args, {
      cwd: workDir,
      env: target.env,
      shell: false,
      detached: !isWin,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    onChild?.(child);

    // 通过 stdin 安全写入完整 Prompt 并关闭 EOF
    child.stdin.on('error', () => {
      /* 进程提前退出导致 EPIPE 时忽略，由 close 统一报错 */
    });
    child.stdin.end(String(prompt ?? ''), 'utf8');

    let lineBuf = '';
    let fullStdout = '';
    let stderrBuf = '';
    let lastReply = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        terminateProcessTree(child);
        onEvent?.({ type: 'error', message: `执行超时（>${Math.round(timeoutMs / 1000)}s），已强杀进程树` });
      }
    }, timeoutMs);

    const handleJsonLine = (rawLine) => {
      const line = rawLine.trim();
      if (!line) return;
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        if (!line.startsWith('WARNING')) {
          onEvent?.({ type: 'log', message: line.slice(0, 180) });
        }
        return;
      }

      if (tool === 'codex') {
        if (ev.type === 'thread.started' && ev.thread_id) {
          resolvedSessionId = ev.thread_id;
          onEvent?.({ type: 'session', sessionId: resolvedSessionId, message: `已锁定 Codex Session: ${resolvedSessionId}` });
        } else if (ev.type === 'item.completed' && ev.item) {
          if (ev.item.type === 'agent_message' && typeof ev.item.text === 'string') {
            lastReply = ev.item.text.trim();
            onEvent?.({ type: 'assistant', message: lastReply.slice(0, 200) });
          } else if (ev.item.type === 'reasoning' && ev.item.text) {
            onEvent?.({ type: 'thinking', message: String(ev.item.text).slice(0, 140) });
          } else if (ev.item.type === 'command_execution') {
            onEvent?.({ type: 'tool', message: `执行命令: ${String(ev.item.command || '').slice(0, 120)}` });
          }
        } else if (ev.type === 'error' && ev.message) {
          onEvent?.({ type: 'error', message: String(ev.message) });
        }
        return;
      }

      if (tool === 'claude') {
        if (ev.session_id) resolvedSessionId = ev.session_id;
        if (ev.type === 'system' && ev.subtype === 'init') {
          onEvent?.({ type: 'session', sessionId: resolvedSessionId, message: `已锁定 Claude Session: ${resolvedSessionId}` });
        } else if (ev.type === 'assistant' && ev.message?.content) {
          const texts = ev.message.content
            .filter((b) => b.type === 'text' && b.text)
            .map((b) => b.text)
            .join('\n')
            .trim();
          if (texts) {
            lastReply = texts;
            onEvent?.({ type: 'assistant', message: texts.slice(0, 200) });
          }
        } else if (ev.type === 'result' && typeof ev.result === 'string' && ev.result.trim()) {
          lastReply = ev.result.trim();
        }
        return;
      }

      if (tool === 'agy') {
        if (ev.conversation_id) {
          resolvedSessionId = ev.conversation_id;
          onEvent?.({
            type: 'session',
            sessionId: resolvedSessionId,
            message: `已锁定 Antigravity 对话: ${resolvedSessionId}`,
          });
        }
        if (typeof ev.response === 'string' && ev.response.trim()) {
          lastReply = ev.response.trim();
          onEvent?.({ type: 'assistant', message: lastReply.slice(0, 200) });
        } else if (typeof ev.result === 'string' && ev.result.trim()) {
          lastReply = ev.result.trim();
          onEvent?.({ type: 'assistant', message: lastReply.slice(0, 200) });
        }
        return;
      }

      if (tool === 'pi') {
        if (ev.type === 'message_update' && ev.assistantMessageEvent?.type === 'text_end') {
          const content = String(ev.assistantMessageEvent.content || '').trim();
          if (content) {
            lastReply = content;
            onEvent?.({ type: 'assistant', message: content.slice(0, 200) });
          }
        } else if (ev.type === 'message_end' && ev.message?.role === 'assistant' && Array.isArray(ev.message.content)) {
          const texts = ev.message.content
            .filter((b) => b.type === 'text' && b.text)
            .map((b) => b.text)
            .join('\n')
            .trim();
          if (texts) lastReply = texts;
        }
      }
    };

    child.stdout.on('data', (chunk) => {
      const str = chunk.toString('utf8');
      fullStdout += str;
      lineBuf += str;
      const parts = lineBuf.split('\n');
      lineBuf = parts.pop() || '';
      for (const p of parts) handleJsonLine(p);
    });

    child.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      reject(err);
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (lineBuf.trim()) handleJsonLine(lineBuf);
      if (!lastReply && fullStdout.trim().startsWith('{')) {
        try {
          handleJsonLine(fullStdout.trim());
        } catch {
          /* ignore */
        }
      }
      if (settled) return;
      settled = true;
      if (code !== 0 && !lastReply) {
        reject(new Error(`${tool} 退出码 ${code}: ${(stderrBuf || fullStdout).trim().slice(0, 300)}`));
        return;
      }
      resolve({
        sessionId: resolvedSessionId,
        replyText: lastReply || '(该会话执行完成，未返回文本内容)',
        exitCode: code ?? 0,
      });
    });
  });
}
