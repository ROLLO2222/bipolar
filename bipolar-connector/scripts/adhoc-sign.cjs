/**
 * electron-builder afterSign 钩子：在 macOS 上对打包后的 .app 执行标准 ad-hoc 深度签名
 * （codesign --force --deep --sign -），避免 Apple Silicon 下因 Electron 原生未重签导致的
 * “code has no resources / 已损坏” 校验失败。
 */
const { execFileSync } = require('node:child_process');
const path = require('node:path');

exports.default = async function afterSign(context) {
  if (context.electronPlatformName !== 'darwin') return;
  const appName = context.packager.appInfo.productFilename;
  const appPath = path.join(context.appOutDir, `${appName}.app`);
  console.log(`[adhoc-sign] 正在执行 ad-hoc 深度签名: ${appPath}`);
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', appPath], { stdio: 'inherit' });
  execFileSync('codesign', ['--verify', '--deep', '--strict', appPath], { stdio: 'inherit' });
  console.log(`[adhoc-sign] ✓ codesign --verify --deep --strict 通过: ${appPath}`);
};
