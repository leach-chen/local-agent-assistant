#!/usr/bin/env node
'use strict';

const args = process.argv.slice(2);
if (args.includes('--version') || args.includes('-v')) {
  console.info(require('../package.json').version);
  return;
}

const { start } = require('../src');
const { ConfigStore } = require('../src/config-store');
const { WorkerConfigStore } = require('../src/worker-config-store');
const { installBrowser } = require('../src/playwright-mcp');
const { runProjectMcpServer } = require('../src/project-mcp');

const commands = new Map([['start', 'worker'], ['server', 'central']]);
if (args[0] === 'mcp') {
  const option = (name, fallback = '') => {
    const index = args.indexOf(name);
    return index >= 0 ? args[index + 1] : fallback;
  };
  let workflowDispatch = null;
  const encodedWorkflowDispatch = option('--workflow-dispatch');
  if (encodedWorkflowDispatch) {
    try {
      workflowDispatch = JSON.parse(Buffer.from(encodedWorkflowDispatch, 'base64url').toString('utf8'));
    } catch {
      console.error('工作流执行上下文无效');
      process.exit(1);
    }
  }
  runProjectMcpServer({
    directory: option('--data-dir', process.env.LOCAL_AGENT_ASSISTANT_HOME || ''),
    profile: option('--profile', 'client'),
    mode: option('--mode', 'direct'),
    boardProjectId: option('--board-project-id'),
    interactionOnly: args.includes('--interaction-only'),
    taskId: option('--task-id'),
    chatId: option('--chat-id'),
    developmentMemory: args.includes('--development-memory') ? { projectId: option('--memory-project-id') } : null,
    workflowDispatch,
  });
  return;
}
if (args[0] === 'install-browser') {
  const index = args.indexOf('--data-dir');
  const code = installBrowser({ directory: index >= 0 ? args[index + 1] : undefined });
  if (code !== 0) process.exitCode = code;
  else console.info('Playwright Chromium 已安装。');
  return;
}
if (args.includes('--help') || args.includes('-h')) {
  console.info(`Usage:
  local-agent [start] [--host HOST] [--port PORT] [--data-dir ROOT]
  local-agent server [--host HOST] [--port PORT] [--data-dir ROOT]
  local-agent start --central-url URL --staff-id ID [--name NAME] [--host HOST] [--port PORT]
  local-agent install-browser [--data-dir ROOT]

Defaults: start = 127.0.0.1:3210; server = 0.0.0.0:3218
Default storage: ~/.local-agent-assistant
Subdirectories: config, data, runtime, cache, tmp, logs, backups
LOCAL_AGENT_ASSISTANT_HOME overrides the root; --data-dir takes precedence.`);
  process.exit(0);
}
if (args[0] && !args[0].startsWith('-') && !commands.has(args[0])) {
  console.error('启动命令无效，请使用 local-agent start（本机助手）或 local-agent server（中央服务器）。');
  process.exit(1);
}
const mode = commands.has(args[0]) ? commands.get(args.shift()) : 'worker';

function option(name, fallback) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : fallback;
}

const port = Number(option('--port', process.env.PORT || (mode === 'central' ? 3218 : 3210)));
const defaultHost = mode === 'central' ? '0.0.0.0' : '127.0.0.1';
const host = option('--host', process.env.HOST || defaultHost);

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error('Invalid port. Use a number between 1 and 65535.');
  process.exit(1);
}

let workerConfig;
const configStore = new ConfigStore(option('--data-dir', undefined), { profile: mode === 'central' ? 'central' : 'client' });
process.env.LOCAL_AGENT_ASSISTANT_HOME = configStore.directory;
if (mode === 'worker') {
  try {
    const workerStore = new WorkerConfigStore(configStore.directory);
    const saved = workerStore.read();
    const configured = workerStore.write({
      ...saved,
      centralUrl: option('--central-url', saved.centralUrl),
      staffId: option('--staff-id', saved.staffId),
      name: option('--name', saved.name),
      connectionMode: args.includes('--central-url') || args.includes('--staff-id') ? 'central' : saved.connectionMode,
    });
    if (configured.centralUrl && configured.staffId) workerConfig = configured;
  } catch (error) {
    console.error(error.message);
    console.error('用法：local-agent start --central-url http://服务器地址:3218 --staff-id 工号 [--name 设备名]');
    process.exit(1);
  }
}

start({ mode, port, host, workerConfig, store: configStore }).catch((error) => {
  console.error(`无法启动沉浸式AI工作台：${error.message}`);
  process.exit(1);
});
