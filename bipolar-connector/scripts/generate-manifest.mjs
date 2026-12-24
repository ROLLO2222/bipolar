/**
 * 扫描 dist/ 下打包产出的各平台安装包，计算 SHA-256 与文件大小，
 * 生成供 Bipolar OA「客户端下载」页面直接读取的 manifest.json（以及可选复制到 ../bipolar-oa/downloads/）。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');
const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));

function sha256File(fp) {
  const hash = crypto.createHash('sha256');
  const buf = fs.readFileSync(fp);
  hash.update(buf);
  return hash.digest('hex');
}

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
    pattern: /^Bipolar-Connector-.*-mac-arm64\.dmg$/i,
    installNote: '双击 .dmg 拖入「应用程序」；首次打开如提示无法验证开发者，右键图标选择「打开」或在终端执行 xattr -dr com.apple.quarantine "/Applications/Bipolar Connector.app"。',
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
    pattern: /^Bipolar-Connector-.*-mac-x64\.dmg$/i,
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
    pattern: /^Bipolar-Connector-.*-win-x64-setup\.exe$/i,
    fallbackPattern: /^Bipolar-Connector-.*-win-x64-portable\.zip$/i,
    installNote: '双击安装程序按向导安装，支持开机自启与右下角系统托盘常驻；若为绿色便携版 .zip，解压后双击 Bipolar Connector.exe 即可运行。',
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

const manifest = {
  appName: 'Bipolar Connector',
  version: pkg.version,
  generatedAt: new Date().toISOString(),
  releaseNotes: [
    '支持 Codex / Claude Code / Antigravity / Pi Agent 四大客户端指定 Session ID 精准唤醒',
    '原生系统托盘 24h 静默监听（零 Token 耗费）、开机自启、合盖休眠自动重连补拉',
    '支持自动回群与员工审核草稿双模式、一键强停进程树、人工补充指导意见重跑',
    '系统钥匙串加密保存 OA 令牌（macOS Keychain / Windows DPAPI）与本地防跨站隔离',
  ],
  artifacts,
};

fs.mkdirSync(distDir, { recursive: true });
const outPath = path.join(distDir, 'manifest.json');
fs.writeFileSync(outPath, JSON.stringify(manifest, null, 2), 'utf8');
console.log(`[manifest] 已生成 ${outPath}（包含 ${artifacts.length} 个平台产物）`);
for (const a of artifacts) {
  console.log(`  - ${a.id}: ${a.filename} (${(a.sizeBytes / 1024 / 1024).toFixed(1)} MB) sha256=${a.sha256.slice(0, 12)}…`);
}
