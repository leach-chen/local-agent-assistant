'use strict';

const { browserStatus, playwrightServerConfig } = require('./playwright-mcp');
const path = require('node:path');
const {
  assistantInteractionMcpServerConfig,
  projectMcpStatus,
  projectMcpServerConfig,
} = require('./project-mcp');

const ASSISTANT_INTERACTION_MCP_ID = '__assistant_interaction';
const ASSISTANT_INTERACTION_TOOL_TIMEOUT_SECONDS = 2 * 60 * 60 + 60;
const ASSISTANT_INTERACTION_TOOL_TIMEOUT_MS = ASSISTANT_INTERACTION_TOOL_TIMEOUT_SECONDS * 1000;

function installBrowserCommand() {
  const entry = process.argv[1] || '';
  if (path.basename(entry) === 'cli.js') return `node "${path.resolve(entry)}" install-browser`;
  return 'dingrobot install-browser';
}

const BUILTIN_MCP_REGISTRY = Object.freeze([
  Object.freeze({
    id: 'dingrobot',
    name: 'DingRobot 项目能力',
    description: '让智能体查询本运行端能力，管理本地控制规则、网络请求和 Markdown文档，并维护网址导航、用户收藏与问题沉淀。新建自动化配置仍需在网页检查后手动启用。',
    getStatus: projectMcpStatus,
    getServer: projectMcpServerConfig,
  }),
  Object.freeze({
    id: 'playwright',
    name: 'Playwright 浏览器',
    description: '让智能体通过隔离的无头浏览器访问网页、读取页面并执行浏览器交互。',
    getSetupCommand: installBrowserCommand,
    getStatus: browserStatus,
    getServer: playwrightServerConfig,
  }),
]);

const BUILTIN_MCP_IDS = new Set(BUILTIN_MCP_REGISTRY.map((item) => item.id));

function listBuiltinMcps(enabledIds = []) {
  const enabled = new Set(enabledIds);
  return BUILTIN_MCP_REGISTRY.map((item) => {
    const status = item.getStatus ? item.getStatus() : { ready: true, setupMessage: '' };
    return {
      id: item.id,
      name: item.name,
      description: item.description,
      setupCommand: item.getSetupCommand ? item.getSetupCommand() : '',
      enabled: enabled.has(item.id),
      ready: status.ready !== false,
      setupMessage: status.setupMessage || '',
    };
  });
}

function listActiveMcpEntries(enabledIds = [], context = {}) {
  const enabled = new Set(enabledIds);
  const builtin = BUILTIN_MCP_REGISTRY
    .filter((item) => enabled.has(item.id))
    .map((item) => ({ ...item, server: item.getServer(context) }));
  const custom = (Array.isArray(context.customMcps) ? context.customMcps : [])
    .filter((item) => item?.enabled === true)
    .map((item) => {
      const type = item.type || 'stdio';
      return {
        id: item.id,
        name: item.name,
        description: `自定义 MCP：${item.name}`,
        server: type === 'stdio'
          ? { type, command: item.command, args: item.args || [], env: item.env || {} }
          : { type, url: item.url, headers: item.headers || {} },
      };
    });
  const assistantInteraction = enabled.has(ASSISTANT_INTERACTION_MCP_ID)
    && context.assistantInteraction?.taskId && context.assistantInteraction?.chatId
    ? [{
      id: ASSISTANT_INTERACTION_MCP_ID,
      name: '在线助手会话确认',
      description: '向当前在线助手会话请求确认或选择。',
      server: assistantInteractionMcpServerConfig(context),
    }]
    : [];
  const workflowDispatch = context.workflowDispatch
    ? [{
      id: '__workflow_dispatch',
      name: '本地工作流执行',
      description: '仅用于执行当前运行端已启用的本地工作流。',
      server: projectMcpServerConfig({ ...context, workflowDispatch: context.workflowDispatch }),
    }]
    : [];
  return [...builtin, ...custom, ...assistantInteraction, ...workflowDispatch];
}

function createMcpInvocation(agent, enabledIds = [], context = {}) {
  const servers = Object.fromEntries(listActiveMcpEntries(enabledIds, context)
    .map((item) => [item.id, item.server]));
  const hasAssistantInteraction = Object.hasOwn(servers, ASSISTANT_INTERACTION_MCP_ID);
  if (agent === 'claude') {
    const mcpServers = Object.fromEntries(Object.entries(servers).map(([id, server]) => [id,
      server.type === 'http' || server.type === 'sse'
        ? { type: server.type, url: server.url, headers: server.headers || {} }
        : { command: server.command, args: server.args || [], env: server.env || {} },
    ]));
    return {
      args: ['--strict-mcp-config', '--mcp-config', JSON.stringify({ mcpServers })],
      env: hasAssistantInteraction ? { MCP_TOOL_TIMEOUT: String(ASSISTANT_INTERACTION_TOOL_TIMEOUT_MS) } : {},
    };
  }
  if (!Object.keys(servers).length) return { args: [], env: {} };
  if (agent === 'codex') {
    const args = [];
    for (const [id, server] of Object.entries(servers)) {
      if (server.type === 'http' || server.type === 'sse') {
        args.push('-c', `mcp_servers.${id}.url=${JSON.stringify(server.url)}`);
        if (Object.keys(server.headers || {}).length) {
          args.push('-c', `mcp_servers.${id}.http_headers=${JSON.stringify(server.headers)}`);
        }
      } else {
        args.push('-c', `mcp_servers.${id}.command=${JSON.stringify(server.command)}`);
        args.push('-c', `mcp_servers.${id}.args=${JSON.stringify(server.args || [])}`);
        if (Object.keys(server.env || {}).length) args.push('-c', `mcp_servers.${id}.env=${JSON.stringify(server.env)}`);
      }
      args.push('-c', `mcp_servers.${id}.enabled=true`);
      if (id === ASSISTANT_INTERACTION_MCP_ID) args.push('-c', `mcp_servers.${id}.tool_timeout_sec=${ASSISTANT_INTERACTION_TOOL_TIMEOUT_SECONDS}`);
    }
    return { args, env: {} };
  }
  if (agent === 'opencode' || agent === 'tddc') {
    return {
      args: [],
      env: {
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
          mcp: Object.fromEntries(Object.entries(servers).map(([id, server]) => [id,
            server.type === 'http' || server.type === 'sse'
              ? { type: 'remote', url: server.url, headers: server.headers || {}, enabled: true }
              : {
                type: 'local',
                command: [server.command, ...(server.args || [])],
                environment: server.env || {},
                enabled: true,
                ...(id === ASSISTANT_INTERACTION_MCP_ID ? { timeout: ASSISTANT_INTERACTION_TOOL_TIMEOUT_MS } : {}),
              },
          ])),
        }),
      },
    };
  }
  throw new Error('当前智能体暂不支持内置 MCP 接入');
}

module.exports = {
  ASSISTANT_INTERACTION_MCP_ID,
  ASSISTANT_INTERACTION_TOOL_TIMEOUT_MS,
  ASSISTANT_INTERACTION_TOOL_TIMEOUT_SECONDS,
  BUILTIN_MCP_IDS,
  BUILTIN_MCP_REGISTRY,
  listBuiltinMcps,
  listActiveMcpEntries,
  createMcpInvocation,
};
