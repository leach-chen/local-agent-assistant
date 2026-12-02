'use strict';

const { spawn } = require('node:child_process');
const { normalizeNavigationLink } = require('./navigation-links');

function getBrowserLauncher(url, platform = process.platform) {
  const safeUrl = normalizeNavigationLink({ name: '浏览器导航', url }).url;
  if (platform === 'darwin') return { command: 'open', args: [safeUrl] };
  if (platform === 'win32') return { command: 'explorer.exe', args: [safeUrl] };
  if (platform === 'linux') return { command: 'xdg-open', args: [safeUrl] };
  throw new Error(`当前操作系统暂不支持自动打开浏览器：${platform}`);
}

function openUrlInBrowser(url, { platform = process.platform, spawnImpl = spawn } = {}) {
  const { command, args } = getBrowserLauncher(url, platform);
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnImpl(command, args, {
        detached: platform !== 'win32',
        stdio: 'ignore',
        windowsHide: true,
      });
    } catch (error) {
      reject(new Error(`启动系统浏览器失败：${error.message}`));
      return;
    }
    child.once('error', (error) => reject(new Error(`启动系统浏览器失败：${error.message}`)));
    child.once('spawn', () => {
      child.unref?.();
      resolve();
    });
  });
}

module.exports = { getBrowserLauncher, openUrlInBrowser };
