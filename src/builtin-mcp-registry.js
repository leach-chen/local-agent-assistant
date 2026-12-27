'use strict';

const { browserStatus, playwrightServerConfig } = require('./playwright-mcp');
const path = require('node:path');
const {
  assistantInteractionMcpServerConfig,
  projectMcpStatus,
  projectMcpServerConfig,
  ASSISTANT_INTERACTION_TOOL,
  DEVELOPMENT_MEMORY_TOOL,
  WORKFLOW_DISPATCH_TOOL,
} = require('./project-mcp');
const { TOOLS: TEXT_ANALYSIS_TOOLS } = require('./text-analysis-tools');
const { MARKDOWN_WRITING_TOOLS } = require('./markdown-ai');
const { READ_ATTACHMENT_TOOL } = require('./attachment-reader');

const ASSISTANT_INTERACTION_MCP_ID = '__assistant_interaction';
const ASSISTANT_INTERACTION_TOOL_TIMEOUT_SECONDS = 2 * 60 * 60 + 60;
const ASSISTANT_INTERACTION_TOOL_TIMEOUT_MS = ASSISTANT_INTERACTION_TOOL_TIMEOUT_SECONDS * 1000;

function installBrowserCommand() {
  const entry = process.argv[1] || '';
  if (path.basename(entry) === 'cli.js') return `node "${path.resolve(entry)}" install-browser`;
  return 'local-agent install-browser';
}

const BUILTIN_MCP_REGISTRY = Object.freeze([
  Object.freeze({
    id: 'local-agent',
    name: '沉浸式AI工作台项目能力',
    description: '让智能体查询本运行端能力，管理本地控制规则、网络请求和 Markdown文档，并维护网址导航、用户收藏与问题沉淀。新建自动化配置仍需在网页检查后手动启用。',
    getStatus: projectMcpStatus,
    getServer: projectMcpServerConfig,
  }),
  Object.freeze({
    id: 'playwright',
    name: 'Playwright 浏览器',
    description: '让智能体访问网页、读取页面并交互，支持显示窗口或无头运行，可复用本项目浏览器资料或每次开启全新会话。',
    getSetupCommand: installBrowserCommand,
    getStatus: browserStatus,
    getServer: playwrightServerConfig,
  }),
]);

const BUILTIN_MCP_IDS = new Set(BUILTIN_MCP_REGISTRY.map((item) => item.id));

function listBuiltinMcps(enabledIds = [], context = {}) {
  const enabled = new Set(enabledIds);
  return BUILTIN_MCP_REGISTRY.map((item) => {
    const status = item.getStatus ? item.getStatus(context) : { ready: true, setupMessage: '' };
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
    .map((item) => ({ ...item, server: item.id === 'playwright' && context.playwrightServer
      ? context.playwrightServer
      // Workflow dispatch has its own restricted server. Never narrow the
      // enabled project-management server to the dispatch-only tool list.
      : item.getServer(item.id === 'local-agent' ? { ...context, workflowDispatch: null } : context) }));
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
  const analysis = enabled.has('__text_analysis') && context.textAnalysis
    ? [{ id: '__text_analysis', name: '日志与代码只读检索', server: context.textAnalysis }]
    : [];
  const writing = enabled.has('__markdown_writing') && context.markdownWriting
    ? [{ id: '__markdown_writing', name: '当前 Markdown 文档创作', server: context.markdownWriting }] : [];
  return [...builtin, ...custom, ...assistantInteraction, ...workflowDispatch, ...analysis, ...writing];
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
    // Claude's server wildcard matcher does not handle our internal names
    // containing "__" correctly. Exact tool names work in noninteractive mode.
    const internalTools = {
      __text_analysis: [...TEXT_ANALYSIS_TOOLS, READ_ATTACHMENT_TOOL],
      __markdown_writing: [...MARKDOWN_WRITING_TOOLS, READ_ATTACHMENT_TOOL],
      __assistant_interaction: [ASSISTANT_INTERACTION_TOOL, ...(context.developmentMemory ? [DEVELOPMENT_MEMORY_TOOL] : [])],
      __workflow_dispatch: [WORKFLOW_DISPATCH_TOOL],
    };
    const allowedTools = Object.keys(servers).flatMap(id => Object.hasOwn(internalTools, id)
      ? internalTools[id].map(tool => `mcp__${id}__${tool.name}`)
      : [`mcp__${id}__*`]);
    return {
      args: ['--strict-mcp-config', '--mcp-config', JSON.stringify({ mcpServers }),
        ...(allowedTools.length ? ['--allowedTools', allowedTools.join(',')] : []),
        ...(context.toolScope ? ['--tools', ''] : []),
        ...(context.allowedDirectories?.length ? ['--add-dir', ...context.allowedDirectories] : [])],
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
          const headers = Object.entries(server.headers).map(([key, value]) => `${JSON.stringify(key)} = ${JSON.stringify(String(value))}`).join(', ');
          args.push('-c', `mcp_servers.${id}.http_headers={${headers}}`);
        }
      } else {
        args.push('-c', `mcp_servers.${id}.command=${JSON.stringify(server.command)}`);
        args.push('-c', `mcp_servers.${id}.args=${JSON.stringify(server.args || [])}`);
        if (Object.keys(server.env || {}).length) {
          const env = Object.entries(server.env).map(([key, value]) => `${JSON.stringify(key)} = ${JSON.stringify(String(value))}`).join(', ');
          args.push('-c', `mcp_servers.${id}.env={${env}}`);
        }
      }
      args.push('-c', `mcp_servers.${id}.enabled=true`);
      if (id === '__text_analysis') args.push('-c', `mcp_servers.${id}.default_tools_approval_mode="auto"`, '-c', `mcp_servers.${id}.tools.save_experience.approval_mode="approve"`);
      if (id === ASSISTANT_INTERACTION_MCP_ID) args.push('-c', `mcp_servers.${id}.tool_timeout_sec=${ASSISTANT_INTERACTION_TOOL_TIMEOUT_SECONDS}`);
    }
    return { args, env: {} };
  }
  if (agent === 'opencode' || agent === 'tddc') {
    return {
      args: [],
      env: {
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
          permission: Object.fromEntries(Object.keys(servers).map(id => [`${id}_*`, 'allow'])),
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
