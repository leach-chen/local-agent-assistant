'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const mcpPackageRoot = path.dirname(require.resolve('@playwright/mcp/package.json'));
const playwrightPackageJson = require.resolve('playwright/package.json', { paths: [mcpPackageRoot] });
const playwrightPackageRoot = path.dirname(playwrightPackageJson);
const mcpCli = path.join(mcpPackageRoot, 'cli.js');
const playwrightCli = path.join(playwrightPackageRoot, 'cli.js');

function findSystemBrowser() {
  const candidates = process.platform === 'darwin'
    ? [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      path.join(os.homedir(), 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      path.join(os.homedir(), 'Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'),
    ]
    : process.platform === 'win32'
      ? [
        path.join(process.env.PROGRAMFILES || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
        path.join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
        path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
        path.join(process.env.PROGRAMFILES || 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      ]
      : [];
  for (const candidate of candidates) {
    if (!candidate || !fs.existsSync(candidate)) continue;
    return { browser: candidate.includes('Edge') || candidate.includes('Microsoft') ? 'msedge' : 'chrome' };
  }
  const names = process.platform === 'win32'
    ? ['chrome.exe', 'msedge.exe']
    : process.platform === 'darwin'
      ? []
      : ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge', 'msedge'];
  const suffixes = process.platform === 'win32' ? [''] : [''];
  for (const directory of String(process.env.PATH || '').split(path.delimiter)) {
    for (const name of names) {
      for (const suffix of suffixes) {
        const candidate = path.join(directory, `${name}${suffix}`);
        try {
          fs.accessSync(candidate, fs.constants.X_OK);
          if (/edge/i.test(name)) return { browser: 'msedge' };
          if (/chromium/i.test(name)) return { browser: 'chromium', executablePath: candidate };
          return { browser: 'chrome' };
        } catch {}
      }
    }
  }
  return null;
}

function browserStatus() {
  let executablePath = '';
  try {
    executablePath = require(playwrightPackageJson).chromium.executablePath();
  } catch {}
  if (executablePath && fs.existsSync(executablePath)) {
    return { ready: true, browser: 'chromium', setupMessage: 'Playwright Chromium 已安装' };
  }
  const systemBrowser = findSystemBrowser();
  if (systemBrowser) {
    return { ready: true, ...systemBrowser, setupMessage: `复用系统 ${systemBrowser.browser === 'msedge' ? 'Microsoft Edge' : 'Google Chrome'}，使用隔离浏览器上下文` };
  }
  return { ready: false, browser: 'chromium', setupMessage: '尚未安装 Chromium' };
}

function installBrowser({ stdio = 'inherit' } = {}) {
  const result = spawnSync(process.execPath, [playwrightCli, 'install', 'chromium'], {
    stdio,
    windowsHide: true,
  });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

function playwrightServerConfig() {
  const status = browserStatus();
  const browserArgs = status.executablePath
    ? ['--executable-path', status.executablePath]
    : status.browser && status.browser !== 'chromium'
      ? ['--browser', status.browser]
      : [];
  return {
    command: process.execPath,
    args: [mcpCli, ...browserArgs, '--headless', '--isolated'],
  };
}

module.exports = { browserStatus, installBrowser, playwrightServerConfig };
