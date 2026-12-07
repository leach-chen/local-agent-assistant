'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// One user-owned root on every OS. Explicit roots keep tests and portable installs isolated.
function appPaths(directory, { env = process.env, home = os.homedir(), platform = process.platform } = {}) {
  const paths = platform === 'win32' ? path.win32 : path.posix;
  let selected = directory || env.LOCAL_AGENT_ASSISTANT_HOME || paths.join(home, '.local-agent-assistant');
  if (selected === '~') selected = home;
  else if (selected.startsWith('~/') || selected.startsWith('~\\')) selected = paths.join(home, selected.slice(2));
  const root = paths.resolve(selected);
  return Object.freeze({ root, config: paths.join(root, 'config'), data: paths.join(root, 'data'),
    runtime: paths.join(root, 'runtime'), cache: paths.join(root, 'cache'), tmp: paths.join(root, 'tmp'),
    logs: paths.join(root, 'logs'), backups: paths.join(root, 'backups') });
}

function ensureAppDirectories(directory) {
  const paths = appPaths(directory);
  for (const location of Object.values(paths)) fs.mkdirSync(location, { recursive: true, mode: 0o700 });
  return paths;
}

function temporaryEnvironment(directory, sourceEnv = process.env) {
  const paths = ensureAppDirectories(directory);
  // Restrict overrides to child processes; never change the host's HOME or global CLI config.
  return { ...sourceEnv, LOCAL_AGENT_ASSISTANT_HOME: paths.root, TMPDIR: paths.tmp, TMP: paths.tmp, TEMP: paths.tmp, npm_config_cache: path.join(paths.cache, 'npm') };
}

module.exports = { appPaths, ensureAppDirectories, temporaryEnvironment };
