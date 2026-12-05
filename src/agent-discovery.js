'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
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
    if (env.LOCALAPPDATA) directories.push(paths.join(env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links'));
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

function findAgentCommand(command, options = {}) {
  const { env = process.env, platform = process.platform, fsImpl = fs } = options;
  const paths = platform === 'win32' ? path.win32 : path.posix;
  const suffixes = platform === 'win32' ? [...new Set((env.PATHEXT || '.EXE;.CMD;.BAT').split(';').filter(Boolean))] : [''];
  for (const directory of agentSearchDirectories(options)) for (const suffix of suffixes) {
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

module.exports = { agentSearchDirectories, findAgentCommand };
