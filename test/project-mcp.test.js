'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawnSync } = require('node:child_process');
const { ExecutionStore } = require('../src/execution-store');
const { createProjectMcpRuntime, projectMcpServerConfig } = require('../src/project-mcp');
const { createMcpInvocation } = require('../src/builtin-mcp-registry');
const { createMcpToolRuntime } = require('../src/mcp-tool-runtime');
const temporaryDirectories = new Set();
test.after(async () => {
  for (const directory of temporaryDirectories) await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function temporaryDirectory(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-mcp-'));
  temporaryDirectories.add(directory);
  return directory;
}

test('project MCP reads current config and creates disabled validated rules and workflows', (t) => {
  const directory = temporaryDirectory(t);
  const runtime = createProjectMcpRuntime({ directory, profile: 'client', mode: 'worker' });
  t.after(() => runtime.store.close());

  assert.deepEqual(runtime.callTool('local_agent_get_capabilities').mode, 'worker');
  const workflowResult = runtime.callTool('local_agent_create_workflow', {
    name: '查询并总结',
    steps: [
      { type: 'local', capability: 'system.info' },
      { type: 'http', method: 'GET', url: 'https://api.example.test/orders', query: { id: '{{message}}' }, headers: {}, body: null },
      { type: 'agent', prompt: '总结上一步结果' },
    ],
  });
  assert.equal(workflowResult.workflow.enabled, false);
  assert.equal(runtime.store.get('workflows', workflowResult.workflow.id).steps.length, 3);
  const role = runtime.store.saveAssistantAgent({ name: '审查', instructions: '内部行为要求' });
  const roleStep = { type: 'agent', prompt: '复核上一步', assistantTarget: role.id };
  const review = runtime.callTool('local_agent_create_workflow', { name: '复核', steps: [roleStep] });
  assert.equal(review.workflow.steps[0].assistantTarget, role.id);
  const overview = runtime.callTool('local_agent_list_automations');
  assert.equal(overview.workflows.find(row => row.id === review.workflow.id).steps[0].assistantTarget, role.id);
  assert.doesNotMatch(JSON.stringify(overview), /内部行为要求/);
  runtime.store.saveAssistantAgent({ ...role, enabled: false });
  assert.throws(() => runtime.callTool('local_agent_create_workflow', { name: '停用', steps: [roleStep] }), /已启用的智能体/);

  const apiRule = runtime.callTool('local_agent_create_rule', {
    name: '查询接口', triggers: ['查接口'],
    action: { type: 'http', method: 'GET', url: 'https://api.example.test/orders', headers: { 'x-api-key': 'model-hidden' } },
  });
  assert.equal(apiRule.rule.enabled, false);
  assert.equal(apiRule.rule.action.headers['x-api-key'], '••••••••');
  assert.equal(runtime.store.get('rules', apiRule.rule.id).action.headers['x-api-key'], 'model-hidden');

  const ruleResult = runtime.callTool('local_agent_create_rule', {
    name: '查看环境',
    triggers: ['查看环境'],
    matchMode: 'contains',
    action: { type: 'local', capability: 'system.info' },
  });
  assert.equal(ruleResult.rule.enabled, false);
  assert.equal(runtime.callTool('local_agent_preview_message', { text: '查看本机环境了' }).route, 'agent');
  runtime.store.save('rules', {
    name: '本地命令', enabled: true, matchMode: 'exact', triggers: ['检查'],
    action: { type: 'command', commandLine: 'echo secret-token' },
  });
  const summary = JSON.stringify(runtime.callTool('local_agent_list_automations'));
  assert.doesNotMatch(summary, /secret-token|commandLine/);
  assert.throws(() => runtime.callTool('local_agent_create_rule', {
    name: 'shell', triggers: ['run'], action: { type: 'command', commandLine: 'touch unsafe' },
  }), /自定义命令请在网页配置/);
});

test('workflow dispatch MCP can run only an enabled workflow and exposes no config tools', async (t) => {
  const directory = temporaryDirectory(t);
  const setup = new ExecutionStore(directory);
  setup.saveSettings({ enabled: true });
  const enabled = setup.save('workflows', {
    name: '查询本机环境信息', enabled: true,
    steps: [{ type: 'local', capability: 'system.info' }],
  });
  const disabled = setup.save('workflows', {
    name: '停用流程', enabled: false,
    steps: [{ type: 'local', capability: 'system.info' }],
  });
  setup.close();

  const runtime = createProjectMcpRuntime({
    directory,
    profile: 'client',
    mode: 'direct',
    workflowDispatch: {
      input: { text: '查看本机环境', senderStaffId: 'staff-1' },
      runtimeContext: { mode: 'direct' },
    },
  });
  t.after(() => runtime.store.close());

  assert.deepEqual(runtime.tools.map((tool) => tool.name), ['local_agent_run_enabled_workflow']);
  assert.match(await runtime.callTool('local_agent_run_enabled_workflow', { workflowId: enabled.id }), /操作系统/);
  assert.throws(() => runtime.callTool('local_agent_run_enabled_workflow', { workflowId: disabled.id }), /不存在或尚未启用/);

  const client = await createMcpToolRuntime(['__workflow_dispatch'], {
    directory,
    profile: 'client',
    mode: 'direct',
    workflowDispatch: {
      input: { text: '查看本机环境', senderStaffId: 'staff-1' },
      runtimeContext: { mode: 'direct' },
    },
  });
  t.after(() => client.close());
  assert.equal(client.startupErrors.length, 0);
  assert.ok(client.tools.some((tool) => tool.name === 'local_agent_run_enabled_workflow'));
});

test('assistant interaction MCP waits for and returns the choice from its own chat', async (t) => {
  const directory = temporaryDirectory(t);
  const runtime = createProjectMcpRuntime({
    directory,
    profile: 'client',
    mode: 'direct',
    interactionOnly: true,
    taskId: 'assistant-task-confirm-01',
    chatId: 'assistant-chat-12345678',
    interactionTimeoutMs: 2000,
  });
  const responder = new ExecutionStore(directory);
  t.after(() => {
    responder.close();
    runtime.store.close();
  });

  assert.deepEqual(runtime.tools.map((tool) => tool.name), ['local_agent_request_user_confirmation']);
  const waiting = runtime.callTool('local_agent_request_user_confirmation', {
    title: '删除文件',
    message: '该操作会删除一个文件，是否继续？',
    choices: [
      { id: 'cancel', label: '取消', tone: 'danger' },
      { id: 'continue', label: '继续', tone: 'primary' },
    ],
  });
  const [interaction] = responder.listAssistantInteractions({ taskId: 'assistant-task-confirm-01', status: 'pending' });
  assert.equal(interaction.chatId, 'assistant-chat-12345678');
  responder.respondAssistantInteraction(interaction.id, interaction.chatId, {
    choiceId: 'continue', choiceLabel: '继续',
  });
  assert.deepEqual(await waiting, {
    status: 'answered', choiceId: 'continue', choiceLabel: '继续',
  });
});

test('assistant interaction MCP returns a custom choice and reserves its internal choice ID', async (t) => {
  const directory = temporaryDirectory(t);
  const runtime = createProjectMcpRuntime({
    directory,
    profile: 'client',
    mode: 'direct',
    interactionOnly: true,
    taskId: 'assistant-task-custom-01',
    chatId: 'assistant-chat-12345678',
    interactionTimeoutMs: 2000,
  });
  const responder = new ExecutionStore(directory);
  t.after(() => {
    responder.close();
    runtime.store.close();
  });

  assert.throws(() => runtime.callTool('local_agent_request_user_confirmation', {
    title: '选择方案',
    message: '请选择处理方式',
    choices: [
      { id: '__custom__', label: '冲突选项' },
      { id: 'continue', label: '继续' },
    ],
  }), /确认选项无效/);

  const waiting = runtime.callTool('local_agent_request_user_confirmation', {
    title: '选择方案',
    message: '请选择处理方式',
    choices: [
      { id: 'cancel', label: '取消' },
      { id: 'continue', label: '继续' },
    ],
  });
  const [interaction] = responder.listAssistantInteractions({ taskId: 'assistant-task-custom-01', status: 'pending' });
  responder.respondAssistantInteraction(interaction.id, interaction.chatId, {
    choiceId: '__custom__', choiceLabel: '自定义方案', customText: '先生成预览，再等待确认',
  });
  assert.deepEqual(await waiting, {
    status: 'answered',
    choiceId: '__custom__',
    choiceLabel: '自定义方案',
    customText: '先生成预览，再等待确认',
  });
});

test('project MCP stdio implements initialize, tool listing, and tool calls', (t) => {
  const directory = temporaryDirectory(t);
  const cliPath = path.resolve(__dirname, '../bin/cli.js');
  const requests = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } },
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'local_agent_get_capabilities', arguments: {} } },
  ].map((request) => JSON.stringify(request)).join('\n');
  const result = spawnSync(process.execPath, [cliPath, 'mcp', '--data-dir', directory, '--profile', 'central', '--mode', 'central'], {
    input: `${requests}\n`, encoding: 'utf8', timeout: 5000,
  });
  assert.equal(result.status, 0, result.stderr);
  const responses = result.stdout.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(responses[0].result.serverInfo.name, 'local-agent');
  const tools = responses[1].result.tools;
  assert.deepEqual(tools.map((tool) => tool.name), [
    'local_agent_get_product_guide',
    'local_agent_get_capabilities', 'local_agent_list_automations', 'local_agent_preview_message',
    'local_agent_create_rule', 'local_agent_create_workflow',
    'local_agent_list_network_request_categories', 'local_agent_create_network_request_category',
    'local_agent_update_network_request_category', 'local_agent_delete_network_request_category',
    'local_agent_list_network_requests', 'local_agent_get_network_request', 'local_agent_save_network_request',
    'local_agent_delete_network_request', 'local_agent_execute_network_request',
    'local_agent_list_navigation_categories', 'local_agent_create_navigation_category',
    'local_agent_update_navigation_category', 'local_agent_delete_navigation_category',
    'local_agent_list_navigation_links', 'local_agent_create_navigation_link',
    'local_agent_update_navigation_link', 'local_agent_delete_navigation_link', 'local_agent_open_navigation_link',
    'local_agent_search_favorites', 'local_agent_get_favorite', 'local_agent_save_favorite', 'local_agent_delete_favorite',
    'local_agent_search_experiences', 'local_agent_get_experience', 'local_agent_save_experience', 'local_agent_delete_experience',
    'local_agent_list_markdown_categories', 'local_agent_save_markdown_category', 'local_agent_delete_markdown_category',
    'local_agent_list_markdown_documents', 'local_agent_get_markdown_document',
    'local_agent_save_markdown_document', 'local_agent_delete_markdown_document',
  ]);
  assert.deepEqual(tools.find((tool) => tool.name === 'local_agent_save_favorite').inputSchema.required, ['content']);
  assert.equal(JSON.parse(responses[2].result.content[0].text).mode, 'central');
  const store = new ExecutionStore(directory);
  assert.equal(store.getSettings().enabled, true);
  store.close();
});

test('project MCP manages categorized network requests, preserves secrets, and executes a saved request', async (t) => {
  const directory = temporaryDirectory(t);
  const runtime = createProjectMcpRuntime({ directory, profile: 'client', mode: 'worker' });
  t.after(() => runtime.store.close());

  const upstream = http.createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'application/json', 'x-upstream': 'test' });
    response.end(JSON.stringify({ path: request.url, authorization: request.headers.authorization }));
  });
  const base = await new Promise((resolve) => upstream.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${upstream.address().port}`)));
  t.after(() => { upstream.closeAllConnections(); return new Promise((resolve) => upstream.close(resolve)); });

  const category = runtime.callTool('local_agent_create_network_request_category', { name: '订单服务' });
  const saved = runtime.callTool('local_agent_save_network_request', {
    name: '按编号查询订单', categoryId: category.id, method: 'GET', url: `${base}/orders`,
    description: '查询订单详情；orderNo 是业务订单号。', params: { orderNo: 'A-123' },
    headers: { Authorization: 'Bearer hidden-token' }, body: '',
  });
  assert.match(saved.id, /^[\da-f-]{36}$/);
  assert.equal(saved.description, '查询订单详情；orderNo 是业务订单号。');
  assert.equal(saved.headers.Authorization, '••••••••');
  assert.equal(runtime.store.getSavedRequest(saved.id).headers.Authorization, 'Bearer hidden-token');

  const listed = runtime.callTool('local_agent_list_network_requests', { categoryId: category.id });
  assert.equal(listed[0].description, saved.description);
  assert.equal(listed[0].headers.Authorization, '••••••••');
  assert.doesNotMatch(JSON.stringify(listed), /hidden-token/);
  const updated = runtime.callTool('local_agent_save_network_request', {
    id: saved.id, name: saved.name, categoryId: category.id, method: 'GET', url: `${base}/orders`,
    description: '查询订单详情（更新）。', params: { orderNo: 'A-456' },
    headers: { Authorization: '••••••••' }, body: '',
  });
  assert.equal(updated.description, '查询订单详情（更新）。');
  assert.equal(runtime.store.getSavedRequest(saved.id).headers.Authorization, 'Bearer hidden-token');

  const execution = await runtime.callTool('local_agent_execute_network_request', { id: saved.id });
  assert.equal(execution.result.status, 200);
  assert.equal(JSON.parse(execution.result.body).path, '/orders?orderNo=A-456');
  assert.equal(JSON.parse(execution.result.body).authorization, '••••••••');
  assert.doesNotMatch(JSON.stringify(execution), /hidden-token/);

  const renamed = runtime.callTool('local_agent_update_network_request_category', { id: category.id, name: '订单查询' });
  assert.equal(renamed.name, '订单查询');
  assert.equal(runtime.callTool('local_agent_get_network_request', { id: saved.id }).description, '查询订单详情（更新）。');
  assert.deepEqual(runtime.callTool('local_agent_delete_network_request', { id: saved.id }), { deleted: true });
  assert.deepEqual(runtime.callTool('local_agent_delete_network_request_category', { id: category.id }), { deleted: true });
  assert.deepEqual(runtime.callTool('local_agent_list_network_request_categories'), []);
});

test('project MCP manages navigation links and opens the URL on the agent host', async (t) => {
  const directory = temporaryDirectory(t);
  const openedUrls = [];
  const runtime = createProjectMcpRuntime({
    directory, profile: 'client', mode: 'worker',
    openUrl: async (url) => { openedUrls.push(url); },
  });
  t.after(() => runtime.store.close());

  const created = runtime.callTool('local_agent_create_navigation_link', {
    name: '公司 OA', url: 'https://oa.example.test/home', description: '公司办公门户。',
  });
  assert.equal(created.name, '公司 OA');
  assert.equal(created.url, 'https://oa.example.test/home');
  assert.equal(created.category, '');
  assert.match(created.id, /^[\da-f-]{36}$/);
  assert.deepEqual(runtime.callTool('local_agent_list_navigation_links', { query: '办公' }).map((item) => item.id), [created.id]);

  const opened = await runtime.callTool('local_agent_open_navigation_link', { id: created.id });
  assert.equal(opened.opened, true);
  assert.equal(opened.url, 'https://oa.example.test/home');
  assert.deepEqual(openedUrls, ['https://oa.example.test/home']);
  assert.equal(opened.description, '公司办公门户。');
  const updated = runtime.callTool('local_agent_update_navigation_link', {
    id: created.id, name: 'OA 工作台', url: 'https://oa.example.test/workbench', description: '统一办公入口。',
  });
  assert.equal(updated.name, 'OA 工作台');
  assert.equal(updated.category, '');
  assert.equal((await runtime.callTool('local_agent_open_navigation_link', { id: created.id })).url, updated.url);
  assert.deepEqual(openedUrls, ['https://oa.example.test/home', updated.url]);
  const projectCategory = runtime.callTool('local_agent_create_navigation_category', { name: '项目系统' });
  assert.equal(projectCategory.linkCount, 0);
  const childCategory = runtime.callTool('local_agent_create_navigation_category', { name: '研发工具', parentId: projectCategory.id });
  assert.equal(childCategory.path, '项目系统 / 研发工具');
  const categorized = runtime.callTool('local_agent_create_navigation_link', {
    name: '项目管理', url: 'https://oa.example.test/projects', category: '项目系统',
  });
  const childLink = runtime.callTool('local_agent_create_navigation_link', {
    name: '代码平台', url: 'https://oa.example.test/code', category: '项目系统 / 研发工具',
  });
  assert.equal(categorized.category, '项目系统');
  assert.equal(childLink.categoryPath, '项目系统 / 研发工具');
  assert.deepEqual(new Set(runtime.callTool('local_agent_list_navigation_links', { query: '项目系统' }).map((item) => item.id)), new Set([categorized.id, childLink.id]));
  assert.throws(() => runtime.callTool('local_agent_delete_navigation_category', { id: projectCategory.id }), /先将该分类下的导航移到其他分类/);
  const renamedProjectCategory = runtime.callTool('local_agent_update_navigation_category', { id: projectCategory.id, name: '项目平台' });
  assert.equal(renamedProjectCategory.name, '项目平台');
  assert.equal(runtime.callTool('local_agent_list_navigation_links', { query: '研发工具' })[0].categoryPath, '项目平台 / 研发工具');
  assert.deepEqual(runtime.callTool('local_agent_delete_navigation_link', { id: created.id }), { deleted: true });
  assert.deepEqual(runtime.callTool('local_agent_delete_navigation_link', { id: categorized.id }), { deleted: true });
  assert.deepEqual(runtime.callTool('local_agent_delete_navigation_link', { id: childLink.id }), { deleted: true });
  assert.deepEqual(runtime.callTool('local_agent_delete_navigation_category', { id: childCategory.id }), { deleted: true });
  assert.deepEqual(runtime.callTool('local_agent_delete_navigation_category', { id: projectCategory.id }), { deleted: true });
  assert.deepEqual(runtime.callTool('local_agent_list_navigation_links'), []);
  assert.throws(() => runtime.callTool('local_agent_create_navigation_link', {
    name: '不安全', url: 'javascript:alert(1)',
  }), /HTTP\/HTTPS/);
});

test('project MCP manages smart favorites and experiences for agent retrieval', (t) => {
  const directory = temporaryDirectory(t);
  const runtime = createProjectMcpRuntime({ directory, profile: 'client', mode: 'worker' });
  t.after(() => runtime.store.close());

  const favorite = runtime.callTool('local_agent_save_favorite', {
    content: '检查构建结果和版本号。', tags: ['发布', '检查'],
  });
  assert.match(favorite.id, /^[\da-f-]{36}$/);
  assert.equal(favorite.title, '');
  assert.ok(favorite.createdAt);
  assert.deepEqual(runtime.callTool('local_agent_search_favorites', { query: '构建 检查' }).map((item) => item.id), [favorite.id]);
  assert.equal(runtime.callTool('local_agent_get_favorite', { id: favorite.id }).content, favorite.content);
  const updatedFavorite = runtime.callTool('local_agent_save_favorite', {
    id: favorite.id, title: '发布检查清单', content: '检查测试、构建结果和版本号。', tags: ['发布'],
  });
  assert.match(updatedFavorite.content, /测试/);

  const experience = runtime.callTool('local_agent_save_experience', {
    title: '机器人回调未收到消息',
    problem: '服务运行时网页没有新消息。',
    cause: '监听长连接掉线。',
    solution: '重新连接机器人 Stream 并确认连接状态恢复。',
    tags: ['钉钉', '回调'],
  });
  assert.ok(experience.createdAt);
  assert.deepEqual(runtime.callTool('local_agent_search_experiences', { query: 'Stream 回调' }).map((item) => item.id), [experience.id]);
  assert.equal(runtime.callTool('local_agent_get_experience', { id: experience.id }).cause, '监听长连接掉线。');
  assert.deepEqual(runtime.callTool('local_agent_delete_favorite', { id: favorite.id }), { deleted: true });
  assert.deepEqual(runtime.callTool('local_agent_delete_experience', { id: experience.id }), { deleted: true });
  assert.throws(() => runtime.callTool('local_agent_save_experience', { title: '', problem: 'p', solution: 's' }), /经验标题/);
});

test('project MCP manages Markdown documents', (t) => {
  const directory = temporaryDirectory(t);
  const runtime = createProjectMcpRuntime({ directory, profile: 'client', mode: 'worker' });
  t.after(() => runtime.store.close());

  const category = runtime.callTool('local_agent_save_markdown_category', { name: '发布资料' });
  assert.equal(category.documentCount, 0);
  const created = runtime.callTool('local_agent_save_markdown_document', {
    title: '发布说明', content: '# v1\n\n初始内容', categoryId: category.id,
  });
  assert.match(created.id, /^[\da-f-]{36}$/);
  assert.deepEqual(runtime.callTool('local_agent_list_markdown_documents').map(({ id, title }) => ({ id, title })), [
    { id: created.id, title: '发布说明' },
  ]);
  assert.equal(runtime.callTool('local_agent_get_markdown_document', { id: created.id }).content, '# v1\n\n初始内容');
  assert.equal(runtime.callTool('local_agent_list_markdown_categories')[0].documentCount, 1);
  assert.throws(() => runtime.callTool('local_agent_delete_markdown_category', { id: category.id }), /先将该分类下的文档移到/);

  const updated = runtime.callTool('local_agent_save_markdown_document', {
    id: created.id, title: '发布说明', content: '# v2', categoryId: '',
  });
  assert.equal(updated.content, '# v2');
  assert.equal(updated.categoryId, '');
  assert.deepEqual(runtime.callTool('local_agent_delete_markdown_category', { id: category.id }), { deleted: true });
  assert.throws(() => runtime.callTool('local_agent_save_markdown_document', {
    id: 'missing', title: '不存在', content: '',
  }), /不存在/);
  assert.deepEqual(runtime.callTool('local_agent_delete_markdown_document', { id: created.id }), { deleted: true });
  assert.deepEqual(runtime.callTool('local_agent_list_markdown_documents'), []);
});

test('agent MCP injection targets the current profile and isolated data directory', () => {
  const directory = path.join(os.tmpdir(), 'local-agent-assistant-data');
  const server = projectMcpServerConfig({ directory, profile: 'central', mode: 'central' });
  assert.equal(server.command, process.execPath);
  assert.deepEqual(server.args.slice(-6), [
    '--profile', 'central', '--mode', 'central', '--data-dir', directory,
  ]);
  const invocation = createMcpInvocation('claude', ['local-agent'], { directory, profile: 'central', mode: 'central' });
  assert.equal(invocation.args[0], '--strict-mcp-config');
  const config = JSON.parse(invocation.args[2]);
  assert.deepEqual(config.mcpServers['local-agent'].args.slice(-6), server.args.slice(-6));
});

test('model API MCP runtime discovers and calls enabled built-in MCP tools over stdio', async (t) => {
  const directory = temporaryDirectory(t);
  const progress = [];
  const runtime = await createMcpToolRuntime(['local-agent'], {
    directory, profile: 'client', mode: 'worker',
  }, { onProgress: (message) => progress.push(message) });
  t.after(() => runtime.close());

  assert.equal(runtime.startupErrors.length, 0);
  assert.ok(runtime.tools.some((tool) => tool.name === 'local_agent_get_capabilities'));
  const result = await runtime.callTool('local_agent_get_capabilities', {});
  assert.equal(result.isError, false);
  assert.equal(JSON.parse(result.content).mode, 'worker');
  assert.match(progress[0], /local_agent_get_capabilities|读取当前沉浸式AI工作台/i);
});

test('model API MCP runtime discovers enabled custom stdio MCP tools', async (t) => {
  const directory = temporaryDirectory(t);
  const server = projectMcpServerConfig({ directory, profile: 'client', mode: 'worker' });
  const runtime = await createMcpToolRuntime([], {
    directory,
    profile: 'client',
    mode: 'worker',
    customMcps: [{
      id: 'custom_project', name: '自定义项目工具', command: server.command, args: server.args, env: {}, enabled: true,
    }],
  });
  t.after(() => runtime.close());
  assert.equal(runtime.startupErrors.length, 0);
  assert.ok(runtime.tools.some((tool) => tool.name === 'local_agent_get_capabilities'));
  const result = await runtime.callTool('local_agent_get_capabilities', {});
  assert.equal(result.isError, false);
  assert.equal(JSON.parse(result.content).mode, 'worker');
});

test('model API MCP runtime discovers and calls a remote Streamable HTTP MCP', async (t) => {
  const seenSessionHeaders = [];
  const upstream = http.createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const message = JSON.parse(body);
    assert.equal(request.headers.authorization, 'Bearer remote-token');
    seenSessionHeaders.push(request.headers['mcp-session-id'] || '');
    if (!message.id) {
      response.writeHead(202).end();
      return;
    }
    let result;
    if (message.method === 'initialize') result = { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'remote-test', version: '1' } };
    if (message.method === 'tools/list') result = { tools: [{ name: 'remote_echo', description: 'Echo', inputSchema: { type: 'object' } }] };
    if (message.method === 'tools/call') result = { content: [{ type: 'text', text: `remote:${message.params.arguments.value}` }] };
    response.writeHead(200, {
      'content-type': 'application/json',
      ...(message.method === 'initialize' ? { 'mcp-session-id': 'session-http-1' } : {}),
    }).end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
  });
  const base = await new Promise((resolve) => upstream.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${upstream.address().port}`)));
  let runtime;
  t.after(async () => {
    runtime?.close();
    upstream.closeAllConnections?.();
    await new Promise((resolve) => upstream.close(resolve));
  });

  runtime = await createMcpToolRuntime([], {
    customMcps: [{
      id: 'remote_http', name: '远程 HTTP', type: 'http', url: `${base}/mcp`,
      headers: { Authorization: 'Bearer remote-token' }, enabled: true,
    }],
  });
  assert.deepEqual(runtime.startupErrors, []);
  assert.deepEqual(runtime.tools.map((tool) => tool.name), ['remote_echo']);
  const result = await runtime.callTool('remote_echo', { value: 'ok' });
  assert.deepEqual(result, { content: 'remote:ok', isError: false });
  assert.equal(seenSessionHeaders[0], '');
  assert.ok(seenSessionHeaders.slice(1).every((value) => value === 'session-http-1'));
});

test('model API MCP runtime discovers and calls a legacy remote SSE MCP', async (t) => {
  let eventResponse;
  const upstream = http.createServer(async (request, response) => {
    if (request.method === 'GET' && request.url === '/sse') {
      eventResponse = response;
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      response.write('event: endpoint\ndata: /messages\n\n');
      return;
    }
    if (request.method === 'POST' && request.url === '/messages') {
      let body = '';
      for await (const chunk of request) body += chunk;
      const message = JSON.parse(body);
      assert.equal(request.headers.authorization, 'Bearer sse-token');
      response.writeHead(202).end();
      if (!message.id) return;
      let result;
      if (message.method === 'initialize') result = { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'sse-test', version: '1' } };
      if (message.method === 'tools/list') result = { tools: [{ name: 'sse_echo', description: 'Echo', inputSchema: { type: 'object' } }] };
      if (message.method === 'tools/call') result = { content: [{ type: 'text', text: `sse:${message.params.arguments.value}` }] };
      eventResponse.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: message.id, result })}\n\n`);
      return;
    }
    response.writeHead(404).end();
  });
  const base = await new Promise((resolve) => upstream.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${upstream.address().port}`)));
  let runtime;
  t.after(async () => {
    runtime?.close();
    eventResponse?.end();
    upstream.closeAllConnections?.();
    await new Promise((resolve) => upstream.close(resolve));
  });

  runtime = await createMcpToolRuntime([], {
    customMcps: [{
      id: 'remote_sse', name: '远程 SSE', type: 'sse', url: `${base}/sse`,
      headers: { Authorization: 'Bearer sse-token' }, enabled: true,
    }],
  }, { requestTimeoutMs: 5000 });
  assert.deepEqual(runtime.startupErrors, []);
  assert.deepEqual(runtime.tools.map((tool) => tool.name), ['sse_echo']);
  const result = await runtime.callTool('sse_echo', { value: 'ok' });
  assert.deepEqual(result, { content: 'sse:ok', isError: false });
});
