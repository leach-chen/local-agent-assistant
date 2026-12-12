'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { createMcpInvocation, listActiveMcpEntries } = require('../src/builtin-mcp-registry');
const { StdioMcpClient } = require('../src/mcp-tool-runtime');

const workflowDispatch = { input: { text: '测试任务', senderStaffId: 'web-assistant' }, runtimeContext: { channel: 'assistant' } };
const managementTools = [
  'local_agent_get_capabilities', 'local_agent_list_automations',
  'local_agent_list_markdown_documents', 'local_agent_list_network_requests',
  'local_agent_list_navigation_categories', 'local_agent_search_favorites',
  'local_agent_search_experiences',
];

test('all CLI adapters keep project management separate from the restricted workflow server', () => {
  for (const agent of ['claude', 'codex', 'opencode', 'tddc']) {
    const invocation = createMcpInvocation(agent, ['local-agent'], { workflowDispatch });
    let servers;
    if (agent === 'claude') servers = JSON.parse(invocation.args[2]).mcpServers;
    else if (agent === 'codex') {
      const args = id => JSON.parse(invocation.args.find(value => value.startsWith(`mcp_servers.${id}.args=`)).split('.args=')[1]);
      servers = { 'local-agent': { args: args('local-agent') }, __workflow_dispatch: { args: args('__workflow_dispatch') } };
    } else {
      const config = JSON.parse(invocation.env.OPENCODE_CONFIG_CONTENT);
      servers = Object.fromEntries(Object.entries(config.mcp).map(([id, server]) => [id, { args: server.command.slice(1) }]));
    }
    assert.equal(servers['local-agent'].args.includes('--workflow-dispatch'), false, agent);
    assert.equal(servers.__workflow_dispatch.args.includes('--workflow-dispatch'), true, agent);
  }
  assert.deepEqual(listActiveMcpEntries([], { workflowDispatch }).map(entry => entry.id), ['__workflow_dispatch']);
});

test('actual MCP discovery exposes management and workflow tools together, without adding management to dispatch', { timeout: 20000 }, async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-dispatch-isolation-'));
  const clients = [];
  try {
    const entries = listActiveMcpEntries(['local-agent', '__assistant_interaction'], {
      directory, profile: 'client', mode: 'direct', workflowDispatch,
      assistantInteraction: { taskId: 'task-test-12345678', chatId: 'assistant-chat-12345678' },
      developmentMemory: { projectId: '' },
    });
    const discovered = {};
    for (const entry of entries) {
      const client = new StdioMcpClient(entry.id, entry.server); clients.push(client);
      discovered[entry.id] = (await client.start()).map(tool => tool.name);
    }
    for (const name of managementTools) assert.ok(discovered['local-agent'].includes(name), `missing ${name}`);
    assert.deepEqual(discovered.__workflow_dispatch, ['local_agent_run_enabled_workflow']);
    assert.deepEqual(discovered.__assistant_interaction, ['local_agent_request_user_confirmation', 'local_agent_save_development_memory']);
    const manager = clients.find(client => client.id === 'local-agent');
    const docs = await manager.callTool('local_agent_list_markdown_documents', {});
    assert.equal(docs.isError, false); assert.deepEqual(JSON.parse(docs.content), []);
    const capabilities = await manager.callTool('local_agent_get_capabilities', {});
    assert.equal(capabilities.isError, false); assert.equal(JSON.parse(capabilities.content).mode, 'direct');
  } finally {
    // Wait for SQLite owners to exit before removing their files on Windows.
    const exits = clients.filter(client => client.child && client.child.exitCode === null).map(client => once(client.child, 'exit'));
    for (const client of clients) client.close();
    await Promise.all(exits);
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
