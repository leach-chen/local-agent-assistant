'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { resolveCliInvocation } = require('./cli-invocation');

function agentSearchDirectories({ env = process.env, platform = process.platform, home = os.homedir(), executable = process.execPath } = {}) {
  const paths = platform === 'win32' ? path.win32 : path.posix;
  const directories = String(env.PATH || env.Path || '').split(paths.delimiter);
  if (executable) directories.push(paths.dirname(executable));
  directories.push(...[env.PNPM_HOME, env.NVM_SYMLINK, env.npm_config_prefix].filter(Boolean));
  if (env.BUN_INSTALL) directories.push(paths.join(env.BUN_INSTALL, 'bin'));
  if (env.VOLTA_HOME) directories.push(paths.join(env.VOLTA_HOME, 'bin'));
  if (platform === 'win32') {
    if (env.APPDATA) directories.push(paths.join(env.APPDATA, 'npm'));
    if (env.LOCALAPPDATA) directories.push(paths.join(env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links'), paths.join(env.LOCALAPPDATA, 'Microsoft', 'WindowsApps'));
  } else {
    directories.push('/opt/homebrew/bin', '/usr/local/bin', '/usr/bin');
    if (env.npm_config_prefix) directories.push(paths.join(env.npm_config_prefix, 'bin'));
  }
  if (home) for (const relative of ['.local/bin', '.bun/bin', '.volta/bin', '.npm-global/bin', '.opencode/bin', '.tddc/bin', '.codex/bin', '.claude/local']) {
    directories.push(paths.join(home, ...relative.split('/')));
  }
  const seen = new Set();
  return directories.map(value => String(value || '').trim().replace(/^"(.*)"$/, '$1')).filter(directory => {
    if (!directory) return false;
    const key = platform === 'win32' ? directory.toLowerCase() : directory;
    if (seen.has(key)) return false; seen.add(key); return true;
  });
}

function desktopCodexDirectories({ env = process.env, platform = process.platform, home = os.homedir(), execFileSyncImpl = execFileSync } = {}) {
  if (platform === 'darwin') return ['/Applications/Codex.app/Contents/Resources', ...(home ? [path.posix.join(home, 'Applications/Codex.app/Contents/Resources')] : [])];
  if (platform !== 'win32') return [];
  // Store app directories cannot normally be enumerated. Query the current
  // user's registered installation rather than relying on a terminal's PATH.
  const key = 'HKCU\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages';
  const registry = path.win32.join(env.SystemRoot || env.SYSTEMROOT || 'C:\\Windows', 'System32', 'reg.exe');
  const query = args => execFileSyncImpl(registry, ['query', ...args], { encoding: 'utf8', windowsHide: true, timeout: 1500, maxBuffer: 512 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    const matches = query([key, '/f', 'OpenAI.Codex_', '/k']).split(/\r?\n/)
      .map(line => line.trim()).filter(line => /^HKEY_CURRENT_USER\\.*\\OpenAI\.Codex_\d+(?:\.\d+){3}_[^\\]+$/i.test(line))
      .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
    const directories = [];
    for (const match of matches) {
      try {
        const root = query([match, '/v', 'PackageRootFolder']).match(/PackageRootFolder\s+REG_SZ\s+(.+?)\s*$/im)?.[1];
        if (root && path.win32.isAbsolute(root)) directories.push(path.win32.join(root, 'app', 'resources'));
      } catch {}
    }
    return directories;
  } catch { return []; }
}

function findAgentCommand(command, options = {}) {
  const { env = process.env, platform = process.platform, fsImpl = fs } = options;
  const paths = platform === 'win32' ? path.win32 : path.posix;
  const suffixes = platform === 'win32' ? [...new Set((env.PATHEXT || '.EXE;.CMD;.BAT').split(';').filter(Boolean))] : [''];
  function search(directories) {
    for (const directory of directories) for (const suffix of suffixes) {
      const candidate = paths.join(directory, `${command}${suffix}`);
      try {
        if (!fsImpl.statSync(candidate).isFile()) continue;
        fsImpl.accessSync(candidate, fs.constants.X_OK);
        if (platform === 'win32' && /\.(?:cmd|bat)$/i.test(candidate)) resolveCliInvocation(candidate, [], { platform, fsImpl });
        return candidate;
      } catch {}
    }
    return '';
  }
  return search(agentSearchDirectories(options)) || (command === 'codex' ? search(desktopCodexDirectories(options)) : '');
}

const DEFAULT_AGENT_PRIORITY = Object.freeze([
  ['codex', 'codex'],
  ['claude', 'claude'],
  ['opencode', 'opencode'],
  ['tddc', 'tddc'],
]);

function defaultAvailableAgent(options = {}) {
  return DEFAULT_AGENT_PRIORITY.find(([, command]) => findAgentCommand(command, options))?.[0] || '';
}

module.exports = { agentSearchDirectories, findAgentCommand, defaultAvailableAgent };
