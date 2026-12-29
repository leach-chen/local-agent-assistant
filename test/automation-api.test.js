'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ConfigStore } = require('../src/config-store');
const { SCHEMA_VERSION } = require('../src/database-schema');
const { createApp } = require('./helpers/create-app');

test('automation HTTP API stores settings, rules, workflows, and previews routing without executing', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-automation-api-'));
  const app = createApp({
    store: new ConfigStore(directory),
    listener: { client: null, async start() {}, async stop() {} },
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    app.terminal.close(); await app.workerClient?.stop(); app.server.closeAllConnections();
    await new Promise((resolve) => app.server.close(resolve));
    app.automation.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const post = (route, body) => fetch(`${base}${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

  const initial = await (await fetch(`${base}/api/automation`)).json();
  assert.equal(initial.schemaVersion, SCHEMA_VERSION);
  assert.equal(initial.settings.enabled, true);
  assert.equal(Object.hasOwn(initial.settings, 'fallbackEnabled'), false);
  assert.equal(initial.settings.replyEnabled, true);
  assert.equal(initial.settings.aiCardEnabled, false);
  assert.equal(initial.settings.aiCardContentKey, 'content');
  assert.equal(initial.settings.centralRobotName, '超级中转助手');
  assert.deepEqual(initial.builtinMcps.map(({ id, enabled }) => ({ id, enabled })), [
    { id: 'local-agent', enabled: true },
    { id: 'playwright', enabled: true },
  ]);
  assert.deepEqual(initial.settings.enabledMcps, ['playwright', 'local-agent']);
  assert.deepEqual(initial.sessionSettings, {
    expirationMode: 'never',
    customExpirationDays: 30,
    groupSessionMode: 'shared',
  });
  const skillDirectory = path.join(directory, 'configured-skill');
  fs.mkdirSync(skillDirectory);
  fs.writeFileSync(path.join(skillDirectory, 'SKILL.md'), '# Configured Skill\n\nFollow the configured workflow.\n');
  const secondaryKnowledgeDirectory = path.join(directory, 'api-docs');
  fs.mkdirSync(secondaryKnowledgeDirectory);

  const settings = await post('/api/automation/settings', {
    enabled: true,
    allowedStaffIds: 'staff-1\nstaff-2',
    workingDirectory: directory,
    knowledgeBases: [
      { path: directory, description: '项目源代码及项目说明' },
      { path: secondaryKnowledgeDirectory, description: '服务接口定义及调用示例' },
    ],
    agent: 'claude',
    model: 'sonnet',
    botAgentInstructions: '仅用于机器人',
    assistantAgentInstructions: '仅用于网页助手',
    customSkills: [{ id: 'skill_configured_01', name: '配置工作流', path: skillDirectory, description: '测试 Skill' }],
    customMcps: [{
      id: 'custom_echo', name: '回显 MCP', command: 'node', args: ['echo-server.js'],
      env: { API_TOKEN: 'secret-token' }, enabled: true,
    }, {
      id: 'remote_docs', name: '远程文档 MCP', type: 'http', url: 'https://mcp.example.test/mcp',
      headers: { Authorization: 'Bearer remote-secret' }, enabled: true,
    }],
    replyEnabled: false,
  });
  assert.equal(settings.status, 200);
  const savedSettings = (await settings.json()).settings;
  assert.deepEqual(savedSettings.allowedStaffIds, ['staff-1', 'staff-2']);
  assert.equal(savedSettings.botAgentInstructions, '仅用于机器人');
  assert.equal(savedSettings.assistantAgentInstructions, '仅用于网页助手');
  assert.equal(savedSettings.centralRobotName, '超级中转助手');
  assert.equal(savedSettings.customSkills[0].name, '配置工作流');
  assert.deepEqual(savedSettings.customMcps[0].env, { API_TOKEN: '' });
  assert.deepEqual(savedSettings.customMcps[0].envConfiguredKeys, ['API_TOKEN']);
  assert.equal(app.automation.getSettings().customMcps[0].env.API_TOKEN, 'secret-token');
  assert.equal(savedSettings.customMcps[1].type, 'http');
  assert.deepEqual(savedSettings.customMcps[1].headers, { Authorization: '' });
  assert.deepEqual(savedSettings.customMcps[1].headerConfiguredKeys, ['Authorization']);
  assert.equal(app.automation.getSettings().customMcps[1].headers.Authorization, 'Bearer remote-secret');
  const assistantExtensions = await (await fetch(`${base}/api/assistant/extensions`)).json();
  assert.equal(assistantExtensions.skills[0].id, 'skill_configured_01');
  const preserveMcpSecret = await post('/api/automation/settings', {
    customMcps: [{
      id: 'custom_echo', name: '回显 MCP', command: 'node', args: ['echo-server.js'],
      env: { API_TOKEN: '' }, enabled: true,
    }],
  });
  assert.equal(preserveMcpSecret.status, 200);
  assert.equal(app.automation.getSettings().customMcps[0].env.API_TOKEN, 'secret-token');
  const allowAll = await post('/api/automation/settings', { centralAllowAllStaff: true });
  assert.equal((await allowAll.json()).settings.centralAllowAllStaff, true);
  assert.deepEqual(savedSettings.knowledgeBases, [
    { path: fs.realpathSync(directory), description: '项目源代码及项目说明' },
    { path: fs.realpathSync(secondaryKnowledgeDirectory), description: '服务接口定义及调用示例' },
  ]);
  const invalidKnowledgePath = await post('/api/automation/settings', {
    knowledgeBases: [{ path: path.join(directory, 'missing'), description: '不存在的资料' }],
  });
  assert.equal(invalidKnowledgePath.status, 400);
  assert.equal((await post('/api/automation/settings', { knowledgeBases: [{ path: directory, description: '' }] })).status, 400);
  assert.equal((await post('/api/automation/settings', { knowledgeBases: Array(21).fill({ path: directory, description: '资料' }) })).status, 400);
  assert.equal((await post('/api/automation/settings', { knowledgeBases: [{ path: directory, description: '一个目录' }, { path: directory, description: '重复目录' }] })).status, 400);
  const robotName = await post('/api/automation/settings', { centralRobotName: '测试中央机器人' });
  assert.equal((await robotName.json()).settings.centralRobotName, '测试中央机器人');
  const invalidRobotName = await post('/api/automation/settings', { centralRobotName: 'x'.repeat(121) });
  assert.equal(invalidRobotName.status, 400);

  const sessionSettings = await post('/api/automation/settings', {
    expirationMode: 'custom', customExpirationDays: 14, groupSessionMode: 'per-user',
    enabledMcps: ['playwright'],
  });
  const savedSessionAndMcpSettings = await sessionSettings.json();
  assert.deepEqual(savedSessionAndMcpSettings.sessionSettings, {
    expirationMode: 'custom', customExpirationDays: 14, groupSessionMode: 'per-user',
  });
  assert.deepEqual(savedSessionAndMcpSettings.settings.enabledMcps, ['playwright']);
  assert.equal(savedSessionAndMcpSettings.builtinMcps.find(({ id }) => id === 'playwright').enabled, true);
  assert.equal((await post('/api/automation/settings', { enabledMcps: ['arbitrary-command'] })).status, 400);
  assert.equal((await post('/api/automation/settings', { expirationMode: 'custom', customExpirationDays: 0 })).status, 400);
  assert.equal((await post('/api/automation/settings', { aiCardEnabled: true, aiCardTemplateId: '' })).status, 400);
  const aiCardSettings = await post('/api/automation/settings', {
    aiCardEnabled: true, aiCardTemplateId: 'template-ai-1', aiCardContentKey: 'content',
  });
  assert.equal((await aiCardSettings.json()).settings.aiCardTemplateId, 'template-ai-1');
  assert.equal((await post('/api/automation/settings', { aiCardContentKey: 'bad key' })).status, 400);

  app.automation.saveScopedAgentSession('client', 'group-key', 'claude', '', 'group-session', {
    conversationType: '2', conversation: 'group-id', conversationTitle: '项目协作群',
  });
  app.automation.saveScopedAgentSession('client', 'user-key', 'claude', '', 'user-session', {
    conversationType: '1', conversation: 'direct-id', senderStaffId: 'staff-1', sender: '甲',
  });
  const sessionsBeforeReset = await (await fetch(`${base}/api/automation/sessions`)).json();
  assert.equal(sessionsBeforeReset.groups.length, 1);
  assert.equal(sessionsBeforeReset.groups[0].conversationTitle, '项目协作群');
  assert.equal(sessionsBeforeReset.users[0].staffId, 'staff-1');
  const resetGroup = await post('/api/automation/sessions/reset', { targetType: 'group', conversation: 'group-id' });
  assert.equal((await resetGroup.json()).deleted, 1);
  const resetUser = await post('/api/automation/sessions/reset', { targetType: 'user', staffId: 'staff-1' });
  assert.equal((await resetUser.json()).deleted, 1);
  assert.deepEqual(await (await fetch(`${base}/api/automation/sessions`)).json(), { groups: [], users: [] });

  const workflowResponse = await post('/api/automation/workflows', {
    name: '项目诊断',
    steps: [{ type: 'local', capability: 'system.info' }, { type: 'agent', prompt: '分析上一条结果' }],
  });
  assert.equal(workflowResponse.status, 200);
  const { workflow } = await workflowResponse.json();

  const ruleResponse = await post('/api/automation/rules', {
    name: '分析项目',
    triggers: ['检查项目'],
    matchMode: 'contains',
    action: { type: 'workflow', workflowId: workflow.id },
  });
  assert.equal(ruleResponse.status, 200);

  const commandRuleResponse = await post('/api/automation/rules', {
    name: '本地命令行',
    triggers: ['运行状态命令'],
    matchMode: 'exact',
    action: { type: 'command', commandLine: "git status --short | head -n 5" },
  });
  assert.equal(commandRuleResponse.status, 200);
  const savedCommandRule = (await commandRuleResponse.json()).rule;
  assert.equal(savedCommandRule.action.commandLine, 'git status --short | head -n 5');
  assert.equal(savedCommandRule.action.runMode, 'wait');

  const backgroundCommandRuleResponse = await post('/api/automation/rules', {
    name: '后台程序', triggers: ['启动后台程序'], matchMode: 'exact',
    action: { type: 'command', commandLine: 'scrcpy', runMode: 'background' },
  });
  assert.equal(backgroundCommandRuleResponse.status, 200);
  assert.equal((await backgroundCommandRuleResponse.json()).rule.action.runMode, 'background');

  const replyRuleResponse = await post('/api/automation/rules', {
    name: '欢迎语', triggers: ['你好'], action: { type: 'reply', text: '您好，请描述需要办理的事项。' },
  });
  assert.equal(replyRuleResponse.status, 200);
  assert.deepEqual((await replyRuleResponse.json()).rule.action, { type: 'reply', text: '您好，请描述需要办理的事项。' });

  const httpRuleResponse = await post('/api/automation/rules', {
    name: '查询订单接口', triggers: ['查订单'], action: {
      type: 'http', method: 'GET', url: 'https://api.example.test/orders',
      query: { orderNo: '{{message}}', apiKey: 'query-secret' }, headers: { Authorization: 'Bearer local-secret' },
      body: null, responsePath: '$.data.orderNo',
    },
  });
  assert.equal(httpRuleResponse.status, 200);
  const { rule: httpRule } = await httpRuleResponse.json();
  assert.equal(httpRule.action.headers.Authorization, '••••••••');
  assert.equal(httpRule.action.query.apiKey, '••••••••');
  assert.equal(app.automation.get('rules', httpRule.id).action.headers.Authorization, 'Bearer local-secret');
  assert.equal(app.automation.get('rules', httpRule.id).action.query.apiKey, 'query-secret');
  const listedHttpRule = (await (await fetch(`${base}/api/automation`)).json()).rules.find((item) => item.id === httpRule.id);
  assert.equal(listedHttpRule.action.headers.Authorization, '••••••••');
  const httpRuleEdit = await post('/api/automation/rules', { ...httpRule, name: '查询订单接口（更新）' });
  assert.equal(httpRuleEdit.status, 200);
  assert.equal(app.automation.get('rules', httpRule.id).action.headers.Authorization, 'Bearer local-secret');
  assert.equal(app.automation.get('rules', httpRule.id).action.query.apiKey, 'query-secret');

  const httpWorkflowResponse = await post('/api/automation/workflows', {
    name: '接口工作流', steps: [{
      type: 'http', method: 'POST', url: 'https://api.example.test/search', query: {},
      headers: {}, body: { query: '{{message}}' }, responsePath: '$.data.result',
    }],
  });
  assert.equal(httpWorkflowResponse.status, 200);
  assert.equal((await httpWorkflowResponse.json()).workflow.steps[0].body.query, '{{message}}');
  const invalidHttpUrl = await post('/api/automation/rules', {
    name: '动态目标', triggers: ['查'], action: { type: 'http', method: 'GET', url: 'https://{{message}}/api' },
  });
  assert.equal(invalidHttpUrl.status, 400);

  const invalidReply = await post('/api/automation/rules', {
    name: '空回复', triggers: ['空'], action: { type: 'reply', text: '  ' },
  });
  assert.equal(invalidReply.status, 400);

  const previewResponse = await post('/api/automation/preview', { text: '请检查项目' });
  assert.equal((await previewResponse.json()).preview.route, 'rule');
  const previewScript = await fetch(`${base}/automation.js`);
  assert.equal(previewScript.status, 200);

  const invalid = await post('/api/automation/rules', {
    name: '任意命令', triggers: ['执行'], action: { type: 'local', capability: 'shell.exec' },
  });
  assert.equal(invalid.status, 400);

  const multilineCommand = await post('/api/automation/rules', {
    name: '不允许多行命令', triggers: ['执行'], matchMode: 'exact',
    action: { type: 'command', command: 'git\nrm', args: [] },
  });
  assert.equal(multilineCommand.status, 400);
});

test('manual execution runs only saved enabled entries, streams steps and cancels on disconnect', { timeout: 15000 }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-manual-'));
  const started = Promise.withResolvers();
  const cancelled = Promise.withResolvers();
  const calls = [];
  const app = createApp({
    store: new ConfigStore(directory),
    listener: { client: null, async start() {}, async stop() {} },
    agentRunner: async ({ prompt, signal }) => {
      calls.push(prompt);
      if (prompt.includes('模拟失败')) throw new Error('步骤失败');
      if (prompt.includes('等待取消')) {
        started.resolve();
        await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
        cancelled.resolve();
      }
      return { output: '模拟结果' };
    },
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    app.terminal.close();
    await app.workerClient?.stop();
    app.server.closeAllConnections();
    await new Promise(resolve => app.server.close(resolve));
    app.automation.close();
    await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 5 });
  });
  app.automation.saveSettings({ enabled: true, enabledMcps: ['local-agent'] });
  const run = (kind, id, text, signal) => fetch(`http://127.0.0.1:${app.server.address().port}/api/automation/run`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, signal,
    body: JSON.stringify({ kind, id, text, action: { type: 'reply', text: '忽略外部配置' } }),
  });
  const events = async response => (await response.text()).trim().split('\n').map(line => JSON.parse(line));
  const rule = app.automation.save('rules', {
    name: '本地回复', triggers: ['测试'], enabled: true, action: { type: 'reply', text: '已保存内容' },
  });
  assert.deepEqual(await events(await run('rules', rule.id)), [{ type: 'result', text: '已保存内容' }]);
  assert.equal((await run('other', rule.id)).status, 400);
  assert.equal((await run('rules', 'missing')).status, 404);
  app.automation.save('rules', { ...rule, enabled: false });
  assert.equal((await run('rules', rule.id)).status, 403);

  const workflow = app.automation.save('workflows', {
    name: '测试流程', enabled: true, steps: [{ type: 'local', capability: 'system.info' }, { type: 'agent', prompt: '汇总' }],
  });
  const trace = await events(await run('workflows', workflow.id, '本次输入'));
  assert.deepEqual(trace.map(event => event.status || event.type), ['running', 'completed', 'running', 'completed', 'result']);
  assert.match(calls[0], /本次输入/);
  assert.match(calls[0], /前序步骤结果：操作系统/);
  assert.match(trace.at(-1).text, /步骤 2：模拟结果/);
  const failed = await events(await run('workflows', workflow.id, '模拟失败'));
  assert.equal(failed.at(-2).status, 'failed');
  assert.deepEqual(failed.at(-1), { type: 'error', text: '步骤失败' });

  const steps = [{ type: 'agent', prompt: '等待取消' }, { type: 'agent', prompt: '不应执行' }];
  app.automation.save('workflows', { ...workflow, steps });
  const controller = new AbortController();
  const response = await run('workflows', workflow.id, '', controller.signal);
  await started.promise;
  controller.abort();
  await cancelled.promise;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(response.status, 200);
  assert.equal(calls.length, 3);
});

test('central and client session policies stay separate in the same SQLite database', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-session-profiles-'));
  const app = createApp({
    mode: 'central',
    store: new ConfigStore(directory),
    listener: { client: null, async start() {}, async stop() {} },
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    app.terminal.close(); await app.workerClient?.stop(); app.server.closeAllConnections();
    await new Promise((resolve) => app.server.close(resolve));
    app.automation.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const response = await fetch(`http://127.0.0.1:${app.server.address().port}/api/automation/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ expirationMode: '7d', groupSessionMode: 'per-user' }),
  });
  assert.equal(response.status, 200);
  assert.deepEqual(app.automation.getSessionSettings('central'), {
    expirationMode: '7d', customExpirationDays: 30, groupSessionMode: 'per-user',
  });
  assert.deepEqual(app.automation.getSessionSettings('client'), {
    expirationMode: 'never', customExpirationDays: 30, groupSessionMode: 'shared',
  });
});
