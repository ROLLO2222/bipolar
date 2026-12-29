/**
 * 凭据安全存储、原子落盘与敏感日志脱敏模块（P0-2 / P1-4 / P2-3）。
 * - Electron 环境下通过注入的 safeStorage 适配器调用系统钥匙串（macOS Keychain / Windows DPAPI）加密保存 oaToken；
 * - 纯 Node Headless 环境下以 0o600 文件权限原子落盘，绝不破坏由 Electron 加密的既有密文；
 * - 日志文件按单文件 2MB 自动轮转保留最近 3 份，写入与推送前统一剥离 Bearer / tok_ / lk_ / X-Connector-Secret。
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** 统一剥离一切敏感凭据，避免出现在界面日志或磁盘日志文件中 */
export function redactSecrets(input) {
  let text = String(input ?? '');
  text = text.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, 'Bearer [已脱敏]');
  text = text.replace(/\btok_[A-Za-z0-9_-]{6,}/g, 'tok_[已脱敏]');
  text = text.replace(/\boa_[A-Za-z0-9_-]{6,}/g, 'oa_[已脱敏]');
  text = text.replace(/(\/listen\/)lk_[A-Za-z0-9_-]{6,}/g, '$1lk_[已脱敏]');
  text = text.replace(/(\/listen-agent\/)alk_[A-Za-z0-9_-]{6,}/g, '$1alk_[已脱敏]');
  text = text.replace(/\b(?:a?lk)_[A-Za-z0-9_-]{12,}/g, 'lk_[已脱敏]');
  text = text.replace(/(X-Connector-Secret\s*[:=]\s*)[A-Za-z0-9._~+/=-]{6,}/gi, '$1[已脱敏]');
  text = text.replace(/(\b(?:set-cookie|cookie|x-desktop-internal-secret)\s*[:=])[^\r\n]*/gi, '$1 [已脱敏]');
  text = text.replace(/(bipolar_oa_session=)[^;\s,]+/gi, '$1[已脱敏]');
  text = text.replace(/(\/media\/)[a-f0-9]{16,}/gi, '$1[已脱敏]');
  return text;
}

/** 原子写入文件（同目录临时文件 + 0o600 权限 + rename 替换，防半写损坏） */
export function writeFileAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.tmp.${randomUUID()}`;
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, content);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, filePath);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

/**
 * 绑定配置与凭据安全存储。
 * cryptoAdapter（可选）：{ isAvailable(): boolean, encrypt(plain: string): string, decrypt(b64: string): string }
 */
export class SecretStore {
  constructor(filePath, cryptoAdapter = null) {
    this.filePath = filePath;
    this.cryptoAdapter = cryptoAdapter;
  }

  hasSecureEncryption() {
    try {
      return Boolean(this.cryptoAdapter && this.cryptoAdapter.isAvailable());
    } catch {
      return false;
    }
  }

  /** 读取并自动迁移旧明文格式，同时保护纯 Node 模式下无法解密的 safeStorage 密文 */
  loadBindings() {
    if (!fs.existsSync(this.filePath)) return [];
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
    } catch {
      return [];
    }
    if (!Array.isArray(raw)) return [];

    const canEncrypt = this.hasSecureEncryption();
    let needsMigration = false;
    const loaded = [];

    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const b = { ...item };
      delete b.tokenEnc;
      delete b.tokenScheme;
      delete b._rawTokenEnc;
      delete b._rawTokenScheme;
      b.tokenLocked = false;

      if (typeof item.oaToken === 'string' && item.oaToken.trim()) {
        // 存量旧版明文 oaToken，加载后立即迁移抹除明文字段
        b.oaToken = item.oaToken.trim();
        needsMigration = true;
      } else if (item.tokenScheme === 'safeStorage' && typeof item.tokenEnc === 'string' && item.tokenEnc) {
        if (canEncrypt) {
          try {
            b.oaToken = this.cryptoAdapter.decrypt(item.tokenEnc);
          } catch {
            b.oaToken = '';
            b.tokenLocked = true;
            b._rawTokenEnc = item.tokenEnc;
            b._rawTokenScheme = 'safeStorage';
          }
        } else {
          // Headless Node 遇到 Electron 加密条目：只读锁态，绝不覆盖原密文
          b.oaToken = '';
          b.tokenLocked = true;
          b._rawTokenEnc = item.tokenEnc;
          b._rawTokenScheme = 'safeStorage';
        }
      } else if (item.tokenScheme === 'plain' && typeof item.tokenEnc === 'string' && item.tokenEnc) {
        try {
          b.oaToken = Buffer.from(item.tokenEnc, 'base64').toString('utf8');
        } catch {
          b.oaToken = '';
        }
        if (canEncrypt && b.oaToken) {
          // 从 Headless 升入 Electron 桌面端时自动升级为钥匙串加密
          needsMigration = true;
        }
      } else {
        b.oaToken = '';
      }

      loaded.push(b);
    }

    if (needsMigration) {
      try {
        this.saveBindings(loaded);
      } catch {
        /* 迁移落盘失败不影响读取，下次保存再重试 */
      }
    }
    return loaded;
  }

  /** 将绑定数组安全序列化并原子落盘（磁盘绝不保留明文 oaToken 字段） */
  saveBindings(bindings) {
    const canEncrypt = this.hasSecureEncryption();
    const serialized = bindings.map((item) => {
      const out = { ...item };
      const plainToken = typeof item.oaToken === 'string' ? item.oaToken.trim() : '';
      const rawEnc = item._rawTokenEnc;
      const rawScheme = item._rawTokenScheme;
      delete out.oaToken;
      delete out.tokenLocked;
      delete out._rawTokenEnc;
      delete out._rawTokenScheme;

      if (item.tokenLocked && rawEnc && rawScheme) {
        out.tokenEnc = rawEnc;
        out.tokenScheme = rawScheme;
      } else if (plainToken) {
        if (canEncrypt) {
          out.tokenEnc = this.cryptoAdapter.encrypt(plainToken);
          out.tokenScheme = 'safeStorage';
        } else {
          out.tokenEnc = Buffer.from(plainToken, 'utf8').toString('base64');
          out.tokenScheme = 'plain';
        }
      }
      return out;
    });

    writeFileAtomic(this.filePath, JSON.stringify(serialized, null, 2));
  }
}

/** 通用配置存取（如自定义 CLI 路径、开机自启偏好、主题偏好） */
export class SettingsStore {
  constructor(filePath) {
    this.filePath = filePath;
  }

  load() {
    try {
      if (fs.existsSync(this.filePath)) {
        const obj = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
        if (obj && typeof obj === 'object') return obj;
      }
    } catch {
      /* ignore */
    }
    return { customBins: {}, notifyOnWake: true, notifyOnReview: true, theme: 'light' };
  }

  save(settings) {
    writeFileAtomic(this.filePath, JSON.stringify(settings, null, 2));
  }
}

/** 2MB 轮转文件日志（保留最近 3 份，强制脱敏） */
export class RotatingLogger {
  constructor(dataDir, { maxBytes = 2 * 1024 * 1024, maxFiles = 3 } = {}) {
    this.logPath = path.join(dataDir, 'connector.log');
    this.maxBytes = maxBytes;
    this.maxFiles = maxFiles;
    fs.mkdirSync(dataDir, { recursive: true });
  }

  rotateIfNeeded() {
    try {
      if (!fs.existsSync(this.logPath)) return;
      const st = fs.statSync(this.logPath);
      if (st.size < this.maxBytes) return;
      for (let i = this.maxFiles; i >= 1; i -= 1) {
        const src = i === 1 ? this.logPath : `${this.logPath}.${i - 1}`;
        const dst = `${this.logPath}.${i}`;
        if (fs.existsSync(src)) {
          if (i === this.maxFiles && fs.existsSync(dst)) fs.unlinkSync(dst);
          fs.renameSync(src, dst);
        }
      }
    } catch {
      /* ignore */
    }
  }

  append(bindingId, kind, message) {
    try {
      this.rotateIfNeeded();
      const entry = {
        ts: new Date().toISOString(),
        bindingId,
        kind,
        message: redactSecrets(message),
      };
      fs.appendFileSync(this.logPath, `${JSON.stringify(entry)}\n`, { encoding: 'utf8', mode: 0o600 });
    } catch {
      /* ignore */
    }
  }
}
