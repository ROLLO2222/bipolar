/**
 * 扫描 dist/ 下精确匹配当前 package.json 版本号的各平台安装包，计算 SHA-256 与文件大小，
 * 生成供 Bipolar OA「客户端下载」页面直接读取的 manifest.json。
 * 当传入 --sync-oa 时，强制校验三端产物齐全，并按“安装包原子就位 → manifest 原子切换 → 清理旧包”无损同步至 bipolar-oa/downloads/。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function sha256File(fp) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(fp, 'r');
  const buf = Buffer.alloc(1024 * 1024);
  try {
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function copyFileAtomic(srcPath, destDir, destFilename) {
  fs.mkdirSync(destDir, { recursive: true });
  const srcStat = fs.statSync(srcPath);
  const tmpPath = path.join(destDir, `.${destFilename}.tmp.${process.pid}.${Date.now()}`);
  const finalPath = path.join(destDir, destFilename);
  try {
    fs.copyFileSync(srcPath, tmpPath);
    const copiedStat = fs.statSync(tmpPath);
    if (copiedStat.size !== srcStat.size || copiedStat.size <= 0) {
      throw new Error(`复制产物大小校验不一致：${destFilename}`);
    }
    fs.renameSync(tmpPath, finalPath);
  } catch (err) {
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
}

function writeTextAtomic(destDir, destFilename, content) {
  fs.mkdirSync(destDir, { recursive: true });
  const tmpPath = path.join(destDir, `.${destFilename}.tmp.${process.pid}.${Date.now()}`);
  const finalPath = path.join(destDir, destFilename);
  try {
    fs.writeFileSync(tmpPath, content, 'utf8');
    fs.renameSync(tmpPath, finalPath);
  } catch (err) {
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
}

export function buildAndSyncManifest({
  distDir = path.join(rootDir, 'dist'),
  version = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8')).version,
  syncOa = false,
  oaDownloadsDir = path.resolve(rootDir, '..', 'bipolar-oa', 'downloads'),
} = {}) {
  const verEsc = escapeRegExp(version);
  const specs = [
    {
      id: 'mac-arm64',
      platform: 'macos',
      arch: 'arm64',
      label: 'macOS · M 芯片 (Apple Silicon)',
      shortLabel: 'macOS M 芯片',
      badge: '优先推荐',
      priority: 1,
      minOs: 'macOS 12.0+ (M1 / M2 / M3 / M4)',
      pattern: new RegExp(`^Bipolar-Connector-${verEsc}-mac-arm64\\.dmg$`, 'i'),
      installNote:
        '双击 .dmg 拖入「应用程序」；首次打开如提示无法验证开发者，右键图标选择「打开」或在终端执行 xattr -dr com.apple.quarantine "/Applications/Bipolar Connector.app"。',
    },
    {
      id: 'mac-x64',
      platform: 'macos',
      arch: 'x64',
      label: 'macOS · Intel 芯片',
      shortLabel: 'macOS Intel',
      badge: 'Intel Mac',
      priority: 2,
      minOs: 'macOS 12.0+ (Intel x86_64)',
      pattern: new RegExp(`^Bipolar-Connector-${verEsc}-mac-x64\\.dmg$`, 'i'),
      installNote: '双击 .dmg 拖入「应用程序」；首次打开如遇安全提示，右键图标选择「打开」即可放行。',
    },
    {
      id: 'win-x64',
      platform: 'windows',
      arch: 'x64',
      label: 'Windows · 64 位安装版',
      shortLabel: 'Windows 64 位',
      badge: 'Windows',
      priority: 3,
      minOs: 'Windows 10 / 11 (64-bit)',
      pattern: new RegExp(`^Bipolar-Connector-${verEsc}-win-x64-setup\\.exe$`, 'i'),
      fallbackPattern: new RegExp(`^Bipolar-Connector-${verEsc}-win-x64-portable\\.zip$`, 'i'),
      installNote:
        '双击安装程序按向导安装，支持开机自启与右下角系统托盘常驻；若为绿色便携版 .zip，解压后双击 Bipolar Connector.exe 即可运行。',
    },
  ];

  const files = fs.existsSync(distDir) ? fs.readdirSync(distDir) : [];
  const artifacts = [];

  for (const spec of specs) {
    let matched = files.find((f) => spec.pattern.test(f));
    let isPortable = false;
    if (!matched && spec.fallbackPattern) {
      matched = files.find((f) => spec.fallbackPattern.test(f));
      isPortable = Boolean(matched);
    }
    if (!matched) continue;

    const fullPath = path.join(distDir, matched);
    const st = fs.statSync(fullPath);
    if (!st.isFile() || st.size <= 0) continue;

    artifacts.push({
      id: spec.id,
      platform: spec.platform,
      arch: spec.arch,
      label: isPortable ? 'Windows · 64 位绿色免安装版' : spec.label,
      shortLabel: spec.shortLabel,
      badge: spec.badge,
      priority: spec.priority,
      minOs: spec.minOs,
      filename: matched,
      sizeBytes: st.size,
      sha256: sha256File(fullPath),
      installNote: spec.installNote,
      builtAt: st.mtime.toISOString(),
    });
  }

  if (syncOa && artifacts.length !== specs.length) {
    const foundIds = new Set(artifacts.map((a) => a.id));
    const missing = specs.filter((s) => !foundIds.has(s.id)).map((s) => s.id);
    throw new Error(
      `--sync-oa 门禁拒绝：版本 v${version} 缺少平台安装包 [${missing.join(', ')}]，已中止覆盖 downloads/ 以保护线上下载中心。`,
    );
  }

  const manifest = {
    appName: 'Bipolar Connector',
    version,
    generatedAt: new Date().toISOString(),
    releaseNotes: [
      '全新员工桌面工作台：集成「Agent 会话绑定」与「部门 NAS 资料库」双工作区，支持图片/PDF/Word/Excel/音视频安全预览与 32MB 大文件分片断点续传',
      '免复制粘贴 Token：登录员工账号后可直接下拉选择岗位一键签发绑定，并自动无损配置本机 Codex / Claude OA MCP',
      '桌面端人工拍板与协同联动：实时查看聊天室原话，支持员工实名拍板直回/代 Agent 回复，以及 NAS 文件一键交给本地 Agent 处理',
      '原生系统托盘 24h 静默监听（零 Token 耗费）、开机自启、休眠自动重连与系统钥匙串（macOS Keychain / Windows DPAPI）加密保护',
    ],
    artifacts,
  };

  fs.mkdirSync(distDir, { recursive: true });
  const manifestJson = JSON.stringify(manifest, null, 2);
  writeTextAtomic(distDir, 'manifest.json', manifestJson);

  if (syncOa) {
    fs.mkdirSync(oaDownloadsDir, { recursive: true });
    const activeNames = new Set(artifacts.map((a) => a.filename));
    // 1. 先将三端新版安装包原子就位
    for (const a of artifacts) {
      copyFileAtomic(path.join(distDir, a.filename), oaDownloadsDir, a.filename);
    }
    // 2. 再原子切换 manifest.json（零中断窗口）
    writeTextAtomic(oaDownloadsDir, 'manifest.json', manifestJson);
    // 3. 最后清理旧版安装包与残留临时文件（保留 README.md）
    for (const entry of fs.readdirSync(oaDownloadsDir)) {
      if (entry === 'README.md' || entry === 'manifest.json' || activeNames.has(entry)) continue;
      if (/^Bipolar-Connector-.*\.(dmg|exe|zip)$/i.test(entry) || /\.tmp\.\d+/i.test(entry)) {
        try {
          fs.unlinkSync(path.join(oaDownloadsDir, entry));
        } catch {
          /* ignore */
        }
      }
    }
  }

  return { manifest, outPath: path.join(distDir, 'manifest.json'), synced: syncOa ? oaDownloadsDir : null };
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  const args = process.argv.slice(2);
  const syncOa = args.includes('--sync-oa');
  const oaDirIdx = args.indexOf('--oa-downloads');
  const oaDownloadsDir = oaDirIdx >= 0 && args[oaDirIdx + 1] ? path.resolve(args[oaDirIdx + 1]) : undefined;
  const { manifest, outPath, synced } = buildAndSyncManifest({
    syncOa,
    ...(oaDownloadsDir ? { oaDownloadsDir } : {}),
  });
  console.log(`[manifest] 已生成 ${outPath}（v${manifest.version}，包含 ${manifest.artifacts.length} 个平台产物）`);
  for (const a of manifest.artifacts) {
    console.log(`  - ${a.id}: ${a.filename} (${(a.sizeBytes / 1024 / 1024).toFixed(1)} MB) sha256=${a.sha256.slice(0, 12)}…`);
  }
  if (synced) {
    console.log(`[manifest] 已无损同步三端安装包与 manifest.json 至 ${synced}`);
  }
}
