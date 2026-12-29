import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { httpError } from './oa-account.mjs';
import { redactSecrets } from './secret-store.mjs';

const MB = 1024 ** 2;
const PREVIEW_TYPES = new Set([
  'image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/bmp', 'image/avif', 'image/x-icon',
  'application/pdf', 'video/mp4', 'video/webm', 'video/quicktime', 'video/ogg',
  'audio/mpeg', 'audio/wav', 'audio/mp4', 'audio/ogg', 'audio/aac', 'audio/flac',
]);

function space(id) {
  if (!/^[1-9]\d*$/.test(id)) throw httpError(400, '空间 ID 无效');
  return `/api/nas/spaces/${id}`;
}

function uploadPath(id, uploadId) {
  if (typeof uploadId !== 'string' || !/^[\w-]+$/.test(uploadId)) throw httpError(400, '分片任务 ID 无效');
  return `${space(id)}/uploads/${uploadId}`;
}

function filenameHeader(name) {
  const encoded = encodeURIComponent(name.toWellFormed()).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  return `attachment; filename*=UTF-8''${encoded}`;
}

export class MediaTicketStore {
  constructor(now = Date.now) {
    this.now = now;
    this.tickets = new Map();
  }

  issue({ spaceId, relPath, filename, mode = 'preview', oaUrl, accountEpoch }) {
    space(spaceId);
    if (!['preview', 'download'].includes(mode) || typeof relPath !== 'string' || !relPath) throw httpError(400, '媒体请求无效');
    const key = crypto.randomBytes(32).toString('hex');
    const createdAt = this.now();
    if (this.tickets.size >= 256) this.tickets.delete(this.tickets.keys().next().value);
    this.tickets.set(key, {
      spaceId, relPath, filename: String(filename || path.posix.basename(relPath)), mode, oaUrl, accountEpoch,
      createdAt, expiresAt: createdAt + (mode === 'preview' ? 300_000 : 120_000),
    });
    return key;
  }

  resolve(ticket, currentEpoch) {
    const item = this.tickets.get(ticket);
    const now = this.now();
    if (!item || item.accountEpoch !== currentEpoch || now >= item.expiresAt) {
      this.revoke(ticket);
      return null;
    }
    if (item.mode === 'preview') item.expiresAt = Math.min(now + 300_000, item.createdAt + 3_600_000);
    return item;
  }

  clear() { this.tickets.clear(); }
  revoke(ticket) { this.tickets.delete(ticket); }
  scheduleRevoke(ticket, delayMs = 15_000) {
    setTimeout(() => this.revoke(ticket), delayMs).unref();
  }
}

// 按数据活动续期，避免传大文件时被固定总时长中断。
function idleController() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(httpError(504, '传输空闲超过 120 秒')), 120_000);
  timer.unref();
  return {
    signal: controller.signal, abort: reason => controller.abort(reason),
    touch: () => timer.refresh(), stop: () => clearTimeout(timer),
  };
}

async function checkDestination(destPath) {
  if (!path.isAbsolute(destPath)) throw httpError(400, '保存位置无效');
  const st = await fsp.lstat(destPath).catch(err => {
    if (err.code !== 'ENOENT') throw err;
  });
  if (st && (!st.isFile() || st.isSymbolicLink())) throw httpError(400, '不能覆盖符号链接、目录或特殊文件');
}

export class OaNasProxy {
  constructor(oaClient, accountStore, { fetchImpl = oaClient.fetchImpl, onDownloaded } = {}) {
    this.client = oaClient;
    this.store = accountStore;
    this.fetchImpl = fetchImpl;
    this.onDownloaded = onDownloaded;
    this.tickets = new MediaTicketStore();
    this.tasks = new Map();
    this.listeners = new Set();
    this.streams = new Set();
    this.active = new Set();
    this.epoch = accountStore.getEpoch();
    accountStore.subscribe(state => {
      if (this.epoch === accountStore.getEpoch() && !state.mustChangePassword) return;
      this.epoch = accountStore.getEpoch();
      this.tickets.clear();
      void this.abortAllTransfers();
      this.tasks.clear();
      this.broadcast();
    });
  }

  json(endpoint, method = 'GET', body, signal) {
    return this.client.requestJson(endpoint, { method, body, signal, fetchImpl: this.fetchImpl });
  }

  getStatus() { return this.json('/api/nas/status'); }
  listSpaces() { return this.json('/api/nas/spaces'); }
  listFiles(id, relPath = '') { return this.json(space(id) + '/files?path=' + encodeURIComponent(relPath)); }
  async getPreviewJson(id, relPath) {
    const epoch = this.store.getEpoch();
    const res = await this.client.request(space(id) + '/preview?path=' + encodeURIComponent(relPath), { fetchImpl: this.fetchImpl });
    if (res.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      await res.body?.cancel();
      throw httpError(415, '二进制预览须使用媒体票据');
    }
    const data = await res.json();
    if (this.store.getEpoch() !== epoch) throw httpError(409, '账号已变更');
    return data;
  }
  mkdir(id, dir, name) { return this.json(space(id) + '/mkdir', 'POST', { dir, name }); }
  rename(id, relPath, newName) { return this.json(space(id) + '/rename', 'POST', { path: relPath, newName }); }
  deleteEntry(id, relPath) { return this.json(space(id) + '/entry?path=' + encodeURIComponent(relPath), 'DELETE'); }
  initChunkUpload(id, { dir, name, totalSize, lastModified }, signal) {
    return this.json(space(id) + '/uploads/init', 'POST', { dir, name, totalSize, lastModified }, signal);
  }
  completeChunkUpload(id, uploadId, signal) {
    return this.json(uploadPath(id, uploadId) + '/complete', 'POST', {}, signal);
  }
  abortChunkUpload(id, uploadId) {
    return this.json(uploadPath(id, uploadId), 'DELETE', undefined, AbortSignal.timeout(5000));
  }

  issueMediaTicket(spaceId, { path: relPath, filename, mode }) {
    const { oaUrl } = this.store.getCredentials();
    const ticket = this.tickets.issue({ spaceId, relPath, filename, mode, oaUrl, accountEpoch: this.store.getEpoch() });
    return { ticket, url: '/media/' + ticket };
  }

  async streamMediaTicket(ticket, req, res) {
    const item = this.tickets.resolve(ticket, this.store.getEpoch());
    if (!item || item.oaUrl !== this.store.getPublicState().oaUrl) throw httpError(404, '预览授权已失效');
    const io = idleController();
    this.streams.add(io);
    // Node 的请求 close 也可能只是请求体读完，响应 close 才能覆盖播放中断和拖动进度条。
    req.once('close', () => { if (!req.complete) io.abort(); });
    res.once('close', () => { if (!res.writableFinished) io.abort(); });
    try {
      const endpoint = `${space(item.spaceId)}/${item.mode}?path=${encodeURIComponent(item.relPath)}`;
      const headers = { 'Accept-Encoding': 'identity' };
      if (req.headers.range) headers.Range = req.headers.range;
      const upstream = await this.client.request(endpoint, { headers, signal: io.signal, fetchImpl: this.fetchImpl })
        .catch(err => {
          if (item.mode === 'preview' && err.oaStatus) throw httpError(415, '不支持的媒体响应');
          throw err;
        });
      const type = (upstream.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      const download = item.mode === 'download';
      if (![200, 206].includes(upstream.status) || (!download && !PREVIEW_TYPES.has(type))) {
        io.abort();
        await upstream.body?.cancel().catch(() => {});
        throw httpError(download ? 502 : 415, '不支持的媒体响应');
      }
      const pdf = !download && type === 'application/pdf';
      res.setHeader('X-Frame-Options', pdf ? 'SAMEORIGIN' : 'DENY');
      res.setHeader('Content-Security-Policy', download ? "default-src 'none'; sandbox" : pdf
        ? "default-src 'none'; object-src 'self'; frame-ancestors 'self'"
        : "default-src 'none'; img-src 'self'; media-src 'self'");
      res.setHeader('Content-Disposition', download ? filenameHeader(item.filename) : 'inline');
      res.setHeader('Content-Type', type || 'application/octet-stream');
      for (const key of ['Content-Length', 'Content-Range', 'Accept-Ranges']) {
        const value = upstream.headers.get(key);
        if (value !== null) res.setHeader(key, value);
      }
      res.statusCode = upstream.status;
      if (download) res.once('finish', () => this.tickets.scheduleRevoke(ticket));
      if (req.method === 'HEAD' || !upstream.body) {
        await upstream.body?.cancel();
        res.end();
        return;
      }
      const source = Readable.fromWeb(upstream.body);
      source.on('data', io.touch);
      await pipeline(source, res, { signal: io.signal });
    } finally {
      io.stop();
      this.streams.delete(io);
    }
  }

  async sendBinary(endpoint, method, body, size, signal) {
    const headers = { 'Content-Type': 'application/octet-stream' };
    if (size !== undefined) headers['Content-Length'] = String(size);
    const res = await this.client.request(endpoint, {
      method, body, headers, duplex: 'half', signal, fetchImpl: this.fetchImpl,
    });
    return res.json();
  }

  async forwardStream(endpoint, method, req, limit) {
    if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/octet-stream') {
      throw httpError(415, '上传须使用 application/octet-stream');
    }
    const length = req.headers['content-length'];
    const tooLarge = httpError(413, `单次上传超过 ${limit / MB} MB`);
    if (length !== undefined && (!/^\d+$/.test(length) || Number(length) > limit)) throw tooLarge;
    const io = idleController();
    this.streams.add(io);
    let received = 0;
    // 不直接 destroy 请求 socket，先销毁限流流和上游，保留回写 413 的机会。
    const meter = new Transform({
      transform(chunk, _, done) {
        io.touch();
        received += chunk.length;
        if (received > limit) {
          io.abort(tooLarge);
          return done(tooLarge);
        }
        done(null, chunk);
      },
    });
    meter.on('error', err => io.abort(err));
    req.once('error', err => io.abort(err));
    req.once('close', () => { if (!req.complete) io.abort(); });
    req.pipe(meter);
    try {
      return await this.sendBinary(endpoint, method, meter, length, io.signal);
    } catch (err) {
      throw io.signal.reason || err;
    } finally {
      req.unpipe(meter);
      meter.destroy();
      io.stop();
      this.streams.delete(io);
    }
  }

  proxyDirectUploadStream(id, dir, name, req) {
    return this.forwardStream(space(id) + '/upload?' + new URLSearchParams({ dir, name }), 'POST', req, 16 * MB);
  }

  proxyUploadChunkStream(id, uploadId, offset, req) {
    if (!/^\d+$/.test(offset)) throw httpError(400, '分片偏移量无效');
    return this.forwardStream(uploadPath(id, uploadId) + '/chunk?offset=' + offset, 'PUT', req, 64 * MB);
  }

  getTransfers() {
    return Array.from(this.tasks.values(), t => ({ ...t.view }));
  }

  subscribeTransfers(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  broadcast(progress = false) {
    if (progress) {
      if (!this.pending) this.pending = setTimeout(() => this.broadcast(), 200);
      return;
    }
    clearTimeout(this.pending);
    this.pending = null;
    const views = this.getTransfers();
    for (const listener of this.listeners) {
      try { listener(views); } catch { /* 单个订阅者异常不影响其他监听 */ }
    }
  }

  clearFinished() {
    for (const [key, task] of this.tasks) if (task.done) this.tasks.delete(key);
    this.broadcast();
  }

  progress(task, count) {
    task.io.touch();
    const v = task.view;
    v.transferredBytes += count;
    v.bytesPerSecond = Math.round((v.transferredBytes - task.startOffset) * 1000 / Math.max(1, Date.now() - v.startedAt));
    this.broadcast(true);
  }

  start(direction, spaceId, fileName, work) {
    space(spaceId);
    this.store.getCredentials();
    const taskId = crypto.randomUUID();
    const view = {
      taskId, direction, fileName, spaceId, status: 'created', startedAt: Date.now(),
      totalBytes: 0, transferredBytes: 0, bytesPerSecond: 0, chunked: false, resumed: false,
    };
    const task = { view, io: idleController(), epoch: this.epoch, startOffset: 0 };
    this.tasks.set(taskId, task);
    this.active.add(task);
    this.broadcast();
    task.promise = (async () => {
      try {
        await work(task);
        view.status = 'completed';
      } catch (err) {
        view.status = task.canceled ? 'canceled' : 'failed';
        // Node 文件错误自带本机绝对路径，不进入 IPC 或 SSE。
        if (!task.canceled) view.error = err.path ? `本地文件操作失败（${err.code}）` :
          redactSecrets(task.io.signal.reason?.message || err.message || '传输失败');
      } finally {
        task.io.stop();
        task.done = true;
        this.active.delete(task);
        this.broadcast();
      }
    })();
    return { ...view };
  }

  async cancelTransfer(taskId) {
    const task = this.tasks.get(taskId);
    if (!task || task.done || task.committing) return false;
    if (!task.canceled) {
      task.canceled = true;
      task.io.abort();
      if (task.uploadId && task.epoch === this.store.getEpoch()) {
        task.removal = this.abortChunkUpload(task.view.spaceId, task.uploadId).catch(() => {
          task.view.error = '远端分片未能清理，请稍后重试';
          this.broadcast();
        });
      }
    }
    await Promise.all([task.promise, task.removal]);
    return true;
  }

  async abortAllTransfers() {
    for (const io of this.streams) io.abort();
    await Promise.all([...this.active].map(async task => {
      await this.cancelTransfer(task.view.taskId);
      await task.promise;
    }));
  }

  startDiskUpload({ spaceId, dir = '', filePath, fileName = path.basename(filePath), identity }) {
    return this.start('upload', spaceId, fileName, async task => {
      const { view, io } = task;
      const { signal } = io;
      const st = await fsp.lstat(filePath);
      if (!st.isFile() || st.isSymbolicLink()) throw httpError(400, '仅支持上传普通文件');
      // 打开后核对登记时的文件身份，所有分片复用同一描述符，避免路径被替换。
      const handle = await fsp.open(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      try {
        const current = await handle.stat();
        const expected = identity || st;
        if (!current.isFile() || ['dev', 'ino', 'size', 'mtimeMs'].some(k => current[k] !== expected[k])) {
          throw httpError(409, '文件已变更，请重新选择');
        }
        signal.throwIfAborted();
        view.totalBytes = st.size;
        view.chunked = st.size > 16 * MB;
        view.status = 'running';
        this.broadcast();
        const send = async (endpoint, method, start, end) => {
          signal.throwIfAborted();
          const stream = handle.createReadStream({ autoClose: false, start, ...(end ? { end: end - 1 } : {}), signal });
          // 用 Transform 计量，避免 fetch 开始消费之前 data 监听器让流提前进入 flowing。
          const meter = new Transform({
            transform: (chunk, _, done) => {
              this.progress(task, chunk.length);
              done(null, chunk);
            },
          });
          meter.on('error', err => io.abort(err));
          stream.on('error', err => meter.destroy(err));
          stream.pipe(meter);
          try {
            return await this.sendBinary(endpoint, method, meter, end - start, signal);
          } finally {
            stream.unpipe(meter);
            meter.destroy();
          }
        };
        if (!view.chunked) {
          const uploaded = await send(space(spaceId) + '/upload?' + new URLSearchParams({ dir, name: fileName }), 'POST', 0, st.size);
          if (uploaded.sizeBytes != null && uploaded.sizeBytes !== st.size) throw httpError(502, '上传长度不匹配');
          return;
        }
        const init = await this.initChunkUpload(spaceId, {
          dir, name: fileName, totalSize: st.size, lastModified: Math.floor(st.mtimeMs),
        }, signal);
        const base = uploadPath(spaceId, init.uploadId);
        task.uploadId = init.uploadId;
        let offset = init.uploadedBytes;
        if (!Number.isSafeInteger(offset) || offset < 0 || offset > st.size) throw httpError(502, 'OA 返回的续传偏移量无效');
        view.resumed = !!init.resumed || offset > 0;
        task.startOffset = view.transferredBytes = offset;
        const chunkSize = init.chunkSize ?? 32 * MB;
        if (!Number.isSafeInteger(chunkSize) || chunkSize < 1 || chunkSize > 64 * MB) throw httpError(502, '分片大小无效');
        while (offset < st.size) {
          const end = Math.min(st.size, offset + chunkSize);
          const result = await send(base + '/chunk?offset=' + offset, 'PUT', offset, end);
          if (result.uploadedBytes !== end) throw httpError(502, 'OA 确认的分片长度不匹配');
          offset = end;
        }
        signal.throwIfAborted();
        const completed = await this.completeChunkUpload(spaceId, init.uploadId, signal);
        if (completed.sizeBytes != null && completed.sizeBytes !== st.size) throw httpError(502, '分片合并长度不匹配');
      } finally {
        await handle.close();
      }
    });
  }

  startDiskDownload({ spaceId, relPath, destPath, fileName = path.basename(destPath) }) {
    return this.start('download', spaceId, fileName, async task => {
      const { view, io } = task;
      const { signal } = io;
      await checkDestination(destPath);
      signal.throwIfAborted();
      const source = await this.client.request(space(spaceId) + '/download?path=' + encodeURIComponent(relPath), {
        signal, headers: { 'Accept-Encoding': 'identity' }, fetchImpl: this.fetchImpl,
      });
      if (source.status !== 200 || !source.body) {
        io.abort();
        throw httpError(502, '下载响应不完整');
      }
      const length = source.headers.get('content-length');
      view.totalBytes = Number(length);
      view.status = 'running';
      this.broadcast();
      const tmpPath = `${destPath}.bipolar-dl-${crypto.randomBytes(12).toString('hex')}.part`;
      let owned = false;
      try {
        const writer = fs.createWriteStream(tmpPath, { flags: 'wx', mode: 0o644 });
        writer.once('open', () => { owned = true; });
        const reader = Readable.fromWeb(source.body);
        reader.on('data', chunk => this.progress(task, chunk.length));
        await pipeline(reader, writer, { signal });
        if (length !== null && view.transferredBytes !== view.totalBytes) throw httpError(502, '下载长度不匹配');
        view.totalBytes = view.transferredBytes;
        await checkDestination(destPath);
        signal.throwIfAborted();
        task.committing = true;
        await fsp.rename(tmpPath, destPath);
        owned = false;
        if (task.epoch === this.epoch) this.onDownloaded?.(view.taskId, destPath);
      } finally {
        if (owned) await fsp.rm(tmpPath, { force: true });
      }
    });
  }
}
