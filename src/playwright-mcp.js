'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { appPaths, ensureAppDirectories, temporaryEnvironment } = require('./app-paths');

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
        path.join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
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

function browserCache(directory) { return path.join(appPaths(directory).cache, 'playwright'); }

function browserStatus({ directory } = {}) {
  let executablePath = '';
  try {
    const registered = require(playwrightPackageRoot).chromium.executablePath();
    const coreRoot = path.dirname(require.resolve('playwright-core/package.json', { paths: [playwrightPackageRoot] }));
    const { registryDirectory } = require(path.join(coreRoot, 'lib', 'server', 'registry', 'index.js'));
    executablePath = path.join(browserCache(directory), path.relative(registryDirectory, registered));
  } catch {}
  if (executablePath && fs.existsSync(executablePath)) {
    return { ready: true, browser: 'chromium', executablePath, setupMessage: 'Playwright Chromium 已安装' };
  }
  const systemBrowser = findSystemBrowser();
  if (systemBrowser) {
    return { ready: true, ...systemBrowser, setupMessage: `复用系统 ${systemBrowser.browser === 'msedge' ? 'Microsoft Edge' : 'Google Chrome'}，使用隔离浏览器上下文` };
  }
  return { ready: false, browser: 'chromium', setupMessage: '尚未安装 Chromium' };
}

function installBrowser({ stdio = 'inherit', directory } = {}) {
  const result = spawnSync(process.execPath, [playwrightCli, 'install', 'chromium'], {
    stdio,
    windowsHide: true,
    env: { ...temporaryEnvironment(directory), PLAYWRIGHT_BROWSERS_PATH: browserCache(directory) },
  });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

function playwrightServerConfig({ directory, profile = 'default', playwrightHeadless = false, playwrightIsolated = false, playwrightBrowserSource = 'project' } = {}) {
  const paths = ensureAppDirectories(directory);
  const env = temporaryEnvironment(directory);
  const status = browserStatus({ directory });
  if (playwrightBrowserSource === 'daily') {
    const system = findSystemBrowser();
    return { command: process.execPath,
      args: [mcpCli, '--extension', '--browser', system?.browser === 'msedge' ? 'msedge' : 'chrome', '--output-dir', path.join(paths.data, 'browser-output')],
      env: { ...Object.fromEntries(['LOCAL_AGENT_ASSISTANT_HOME', 'TMPDIR', 'TMP', 'TEMP', 'npm_config_cache'].map(key => [key, env[key]])),
        PLAYWRIGHT_BROWSERS_PATH: browserCache(directory) } };
  }
  const browserArgs = status.executablePath
    ? ['--executable-path', status.executablePath]
    : status.browser && status.browser !== 'chromium'
      ? ['--browser', status.browser]
      : [];
  const scope = ['client', 'central', 'default'].includes(profile) ? profile : 'default';
  const sessionArgs = playwrightIsolated === true ? ['--isolated']
    : ['--user-data-dir', path.join(paths.data, 'browser-profiles', scope, status.browser || 'chromium')];
  return {
    command: process.execPath,
    args: [mcpCli, ...browserArgs, ...(playwrightHeadless === true ? ['--headless'] : []), ...sessionArgs, '--output-dir', path.join(paths.data, 'browser-output')],
    env: { ...Object.fromEntries(['LOCAL_AGENT_ASSISTANT_HOME', 'TMPDIR', 'TMP', 'TEMP', 'npm_config_cache'].map(key => [key, env[key]])), PLAYWRIGHT_BROWSERS_PATH: browserCache(directory) },
  };
}

module.exports = { browserStatus, installBrowser, playwrightServerConfig, browserCache };
