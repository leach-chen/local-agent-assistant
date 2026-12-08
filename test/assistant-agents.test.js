'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ConfigStore } = require('../src/config-store');
const { createApp } = require('./helpers/create-app');
const { resolveAssistantTarget } = require('../src/assistant-agents');
const { ExecutionEngine } = require('../src/execution-engine');

async function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-agents-'));
  const projectPath = path.join(directory, 'project'); fs.mkdirSync(projectPath);
  const firstKnowledge = path.join(directory, 'specifications'); const secondKnowledge = path.join(directory, 'other');
  fs.mkdirSync(firstKnowledge); fs.mkdirSync(secondKnowledge);
  fs.writeFileSync(path.join(firstKnowledge, 'spec.txt'), 'configured project rules');
  const runs = [];
  const runAgent = async options => {
    runs.push(options);
    const draftOutput = options.systemPrompt?.includes('只输出一个 JSON 对象')
      ? options.systemPrompt.includes('可直接用于智能体的行为要求')
        ? JSON.stringify({ instructions: '先确认目标，再按约束完成并验证。' })
        : options.systemPrompt.includes('可直接用于协作编排的协作目标与要求')
          ? JSON.stringify({ instructions: '明确交付目标，开发后交给测试，发现问题交回开发修复并复验。' })
        : options.systemPrompt.includes('现有智能体 ID')
          ? JSON.stringify({ name: '交付协作', description: '开发后复核', mode: 'sequential', steps: [{ agentId: 'invented-agent-id', prompt: '实现并提交改动' }] })
          : JSON.stringify({ name: '需求分析助手', description: '梳理需求并给出实施方案', instructions: '先澄清目标，再拆解任务并说明验证方式。' })
      : null;
    const output = draftOutput ? `起草结果如下：\n\`\`\`json\n${draftOutput}\n\`\`\`` : `result-${runs.length}`;
    options.onOutput?.(output);
    return { output, sessionId: `agent-session-${runs.length}` };
  };
  const app = createApp({ store: new ConfigStore(directory), listener: { client: null, async start() {}, async stop() {} },
    agentRunner: runAgent });
  app.automation.saveSettings({ ...app.automation.getSettings(), enabled: false, agent: 'codex', enabledMcps: ['local-agent'],
    knowledgeBases: [{ path: firstKnowledge, description: '项目开发规范' }, { path: secondKnowledge, description: '无关资料' }] });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    app.terminal.close(); await app.workerClient?.stop(); app.server.closeAllConnections();
    await new Promise(resolve => app.server.close(resolve)); app.automation.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return { app, directory, projectPath, firstKnowledge, secondKnowledge, runs, runAgent,
    base: `http://127.0.0.1:${app.server.address().port}` };
}

test('assistant AI drafts are validated and returned without saving or enabling tools', async t => {
  const { app, base, runs } = await fixture(t);
  app.automation.saveSettings({ ...app.automation.getSettings(), agentMode: 'api', apiKey: 'test-key', apiBaseUrl: 'https://example.invalid/v1', apiModel: 'test-model' });
  const runtime = await (await fetch(`${base}/api/assistant/runtime`)).json();
  assert.equal(runtime.agentConfigured, true);
  const createRole = async name => {
    const response = await fetch(`${base}/api/assistant/agents`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, description: name, kind: 'agent', engine: 'inherit', instructions: '完成分配任务。', toolIds: [], skillIds: [] }) });
    return (await response.json()).agent;
  };
  const first = await createRole('开发角色');
  await createRole('测试角色');
  const role = await fetch(`${base}/api/assistant/agents/draft`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'agent', prompt: '创建需求分析助手', engine: 'codex', model: 'ignore-this-model' }) });
  assert.equal(role.status, 200);
  assert.equal((await role.json()).draft.name, '需求分析助手');
  const invocation = runs.at(-1);
  assert.equal(invocation.providerMode, 'api');
  assert.equal(invocation.model, 'test-model', 'draft generation always follows global model settings');
  assert.match(invocation.prompt, /只输出符合指定格式的 JSON 对象/);
  assert.deepEqual(invocation.enabledMcps, []);
  assert.deepEqual(invocation.mcpContext, {});
  assert.equal(invocation.readOnly, true);
  assert.equal(app.automation.listAssistantAgents().length, 2, 'draft generation does not persist a role');

  const instructions = await fetch(`${base}/api/assistant/agents/draft`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'instructions', prompt: '面向需求分析' }) });
  assert.equal((await instructions.json()).draft.instructions, '先确认目标，再按约束完成并验证。');

  const collaboration = await fetch(`${base}/api/assistant/agents/draft`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'orchestration-instructions', prompt: '开发后测试，有问题返工', engine: 'codex', model: 'ignored-model' }) });
  assert.equal(collaboration.status, 200);
  assert.deepEqual((await collaboration.json()).draft, { instructions: '明确交付目标，开发后交给测试，发现问题交回开发修复并复验。' });
  assert.equal(runs.at(-1).model, 'test-model');
  assert.match(runs.at(-1).systemPrompt, /不修改名称、角色选择或其他配置/);
  assert.match(runs.at(-1).systemPrompt, /协作要求不超过 4000 字/);
  assert.equal(app.automation.listAssistantAgents().length, 2);

  const orchestration = await fetch(`${base}/api/assistant/agents/draft`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'orchestration', prompt: '开发完成后进行测试' }) });
  assert.equal(orchestration.status, 400, 'fabricated agent ids are rejected');
  assert.match((await orchestration.json()).error, /现有已启用智能体/);
  const empty = await fetch(`${base}/api/assistant/agents/draft`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'agent', prompt: ' ' }) });
  assert.equal(empty.status, 400);
  assert.ok(first.id);
  assert.equal(runs.length, 4);
  assert.equal(app.automation.listAssistantAgents().length, 2);
});

test('assistant roles use selected engines, project resources and enforced read-only permissions', async t => {
  const { app, base, projectPath, firstKnowledge, secondKnowledge, runs, runAgent } = await fixture(t);
  const knowledgeBases = (await (await fetch(`${base}/api/assistant/knowledge-bases`)).json()).knowledgeBases;
  const byName = Object.fromEntries(knowledgeBases.map(item => [item.name, item.id]));
  const created = await fetch(`${base}/api/assistant/agents`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: '项目审查', description: '只读复核代码和测试', kind: 'agent', engine: 'codex', accessMode: 'read-only', instructions: '检查实现、边界条件与验证结果。', toolIds: [], skillIds: [] }) });
  assert.equal(created.status, 200);
  const reviewer = (await created.json()).agent;
  assert.equal(Object.hasOwn(reviewer, 'knowledgeBaseIds'), false);
  const defaultProject = app.automation.saveAssistantProject({ name: '示例项目', directory: projectPath, knowledgeBaseIds: [byName.specifications] });
  assert.equal(Object.hasOwn(defaultProject, 'assistantTarget'), false);
  const target = resolveAssistantTarget(app.automation, reviewer.id, app.automation.getSettings(), { ...defaultProject, knowledgeBaseIds: [byName.specifications] });
  assert.equal(target.steps[0].settings.assistantReadOnly, true);
  assert.ok(!target.steps[0].settings.assistantAgentInstructions.includes('只读复核代码和测试'));
  assert.ok(target.steps[0].settings.assistantAgentInstructions.includes('检查实现、边界条件与验证结果。'));
  assert.deepEqual(target.steps[0].settings.enabledMcps, []);
  assert.deepEqual(target.steps[0].settings.knowledgeBases.map(item => item.path), [firstKnowledge, secondKnowledge]);
  const engine = new ExecutionEngine({ store: app.automation, agentRunner: runAgent });
  const readOnly = await engine.assistantChat('检查当前项目代码', 'assistant-agent-readonly-123456', {
    channel: 'assistant', project: { ...defaultProject, developmentContext: 'project context' }, executionTarget: target,
  });
  assert.equal(readOnly, 'result-1');
  assert.equal(runs[0].readOnly, true); assert.equal(runs[0].autoApprovePermissions, false); assert.deepEqual(runs[0].enabledMcps, []);
  assert.deepEqual(runs[0].progressContext.knowledgeBases.map(item => item.path), [firstKnowledge]);
  assert.ok(!runs[0].prompt.includes(secondKnowledge));
  const standaloneProject = app.automation.saveAssistantProject({ name: '独立资料项目', directory: path.join(projectPath, 'nested') });
  assert.equal(Object.hasOwn(standaloneProject, 'assistantTarget'), false);
});

test('assistant orchestrations run selected roles in order and pass completed results forward', async t => {
  const { app, base, projectPath, firstKnowledge, secondKnowledge, runs, runAgent } = await fixture(t);
  const makeAgent = async (name, accessMode = 'standard') => {
    const response = await fetch(`${base}/api/assistant/agents`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, description: `${name} responsibility`, kind: 'agent', engine: 'inherit', instructions: `${name} do your assigned task`, accessMode, toolIds: null, skillIds: [] }) });
    const body = await response.json(); assert.equal(response.status, 200, body.error); return body.agent;
  };
  const developer = await makeAgent('需求开发');
  const reviewer = await makeAgent('代码审查', 'read-only');
  const orchestratorResponse = await fetch(`${base}/api/assistant/agents`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'orchestration', name: '开发并审查', description: '实现需求后再检查代码', steps: [
      { agentId: developer.id, prompt: '实现用户要求的功能' }, { agentId: reviewer.id, prompt: '审查上一角色的实现并报告问题' },
    ] }) });
  assert.equal(orchestratorResponse.status, 200); const orchestration = (await orchestratorResponse.json()).agent;
  const project = app.automation.saveAssistantProject({ name: '协作项目', directory: projectPath });
  const engine = new ExecutionEngine({ store: app.automation, agentRunner: runAgent });
  const output = await engine.assistantChat('增加状态筛选', 'assistant-agent-orchestration-12345', {
    channel: 'assistant', project, executionTarget: resolveAssistantTarget(app.automation, orchestration.id, app.automation.getSettings(), project),
  });
  assert.match(output, /需求开发/); assert.match(output, /代码审查/);
  assert.equal(runs.length, 2); assert.equal(runs[0].readOnly, false); assert.equal(runs[1].readOnly, true);
  assert.match(runs[1].prompt, /result-1/); assert.ok(runs[0].prompt.indexOf('增加状态筛选') >= 0);
  assert.deepEqual(runs[0].progressContext.knowledgeBases.map(item => item.path), [firstKnowledge, secondKnowledge]);
  const workflowResponse = await fetch(`${base}/api/automation/workflows`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: '调用开发审查', enabled: true, steps: [{ type: 'assistant', assistantTarget: orchestration.id, prompt: '完成后给出审查意见' }] }) });
  assert.equal(workflowResponse.status, 200); assert.equal((await workflowResponse.json()).workflow.steps[0].assistantTarget, orchestration.id);
  const blockedDelete = await fetch(`${base}/api/assistant/agents/${reviewer.id}`, { method: 'DELETE' });
  assert.equal(blockedDelete.status, 409);
  const disabled = await fetch(`${base}/api/assistant/agents/${reviewer.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: false }) });
  assert.equal(disabled.status, 200);
  await assert.rejects(Promise.resolve().then(() => resolveAssistantTarget(app.automation, orchestration.id)), /停用/);
});

test('autonomous assistant teams route test failures back to an earlier member and enforce bounded team membership', async t => {
  const { app, base, projectPath } = await fixture(t);
  const makeAgent = async name => {
    const response = await fetch(`${base}/api/assistant/agents`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, description: `${name} responsibility`, kind: 'agent', engine: 'inherit', instructions: `${name} complete assigned work`, toolIds: null, skillIds: [] }) });
    const body = await response.json(); assert.equal(response.status, 200, body.error); return body.agent;
  };
  const developer = await makeAgent('协作开发角色');
  const tester = await makeAgent('协作测试角色');
  const schedule = [
    { action: 'delegate', agentId: developer.id, task: '开发实现', reason: '先完成代码' },
    { action: 'delegate', agentId: tester.id, task: '运行验证', reason: '检查实现' },
    { action: 'delegate', agentId: developer.id, task: '根据测试失败修复', reason: '测试发现问题' },
    { action: 'delegate', agentId: tester.id, task: '复验修复结果', reason: '确认问题解决' },
    { action: 'complete', summary: '开发已完成，测试复验通过。' },
  ];
  const runs = [];
  const runner = async options => {
    runs.push(options);
    if (options.prompt.includes('协作调度协议')) {
      const call = Number(options.prompt.match(/成员调用次数：(\d+)/)?.[1] || 0);
      return { output: JSON.stringify(schedule[call]), sessionId: '' };
    }
    const task = options.prompt.match(/协调者交办给你的本轮任务：\n([^\n]+)/)?.[1];
    const output = task === '开发实现' ? '初版已实现'
      : task === '运行验证' ? '测试失败：状态筛选有空值问题'
        : task === '根据测试失败修复' ? '已修复空值处理'
          : '复验通过';
    options.onOutput?.(output);
    return { output, sessionId: '' };
  };
  const createTeam = await fetch(`${base}/api/assistant/agents`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'orchestration', mode: 'autonomous', name: '开发测试协作流程', description: '按结果动态协作', members: [developer.id, tester.id], instructions: '完成需求并通过验证', maxTurns: 6 }) });
  assert.equal(createTeam.status, 200);
  const team = (await createTeam.json()).agent;
  const target = resolveAssistantTarget(app.automation, team.id, app.automation.getSettings());
  assert.equal(target.mode, 'autonomous'); assert.deepEqual(target.steps.map(item => item.profile.id), [developer.id, tester.id]);
  const project = app.automation.saveAssistantProject({ name: '协作流程项目', directory: projectPath });
  const engine = new ExecutionEngine({ store: app.automation, agentRunner: runner });
  const output = await engine.assistantChat('实现状态筛选', 'assistant-agent-autonomous-12345', {
    channel: 'assistant', project, executionTarget: resolveAssistantTarget(app.automation, team.id, app.automation.getSettings(), project),
  });
  assert.equal(output, '开发已完成，测试复验通过。');
  assert.equal(runs.length, 9);
  const workerPrompts = runs.filter(run => !run.prompt.includes('协作调度协议')).map(run => run.prompt);
  assert.deepEqual(workerPrompts.map(prompt => prompt.match(/协调者交办给你的本轮任务：\n([^\n]+)/)?.[1]), ['开发实现', '运行验证', '根据测试失败修复', '复验修复结果']);
  assert.match(workerPrompts[2], /测试失败：状态筛选有空值问题/);
  const coordinatorRuns = runs.filter(run => run.prompt.includes('协作调度协议'));
  assert.ok(coordinatorRuns.every(run => run.enabledMcps.length === 0 && run.readOnly));
  assert.ok(coordinatorRuns.every(run => !run.prompt.includes('协作开发角色 responsibility') && !run.prompt.includes('协作测试角色 responsibility')));
  assert.equal((await fetch(`${base}/api/assistant/agents/${developer.id}`, { method: 'DELETE' })).status, 409);
  app.automation.saveSettings({ ...app.automation.getSettings(), agent: 'opencode' });
  await assert.rejects(engine.assistantChat('再次测试', 'assistant-agent-autonomous-unsupported', {
    channel: 'assistant', project, executionTarget: resolveAssistantTarget(app.automation, team.id, app.automation.getSettings(), project),
  }), /支持只读调度/);
  const invalidTurns = await fetch(`${base}/api/assistant/agents`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'orchestration', mode: 'autonomous', name: '轮数无效流程', description: '无效轮数', members: [developer.id, tester.id], maxTurns: 21 }) });
  assert.equal(invalidTurns.status, 400);
});

test('assistant agent groups can be renamed, assigned, and only deleted when empty', async t => {
  const { app, base } = await fixture(t);
  const createGroup = await fetch(`${base}/api/assistant-agent-groups`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: '研发' }) });
  assert.equal(createGroup.status, 200);
  const group = (await createGroup.json()).group;
  const createAgent = await fetch(`${base}/api/assistant/agents`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: '分组智能体', description: '用于验证分组', groupId: group.id, kind: 'agent', engine: 'inherit', instructions: '完成测试。', toolIds: null, skillIds: [] }) });
  assert.equal(createAgent.status, 200);
  const agent = (await createAgent.json()).agent;
  assert.equal(agent.groupId, group.id);
  assert.equal(app.automation.listAssistantAgentGroups().find(item => item.id === group.id).itemCount, 1);
  const blockedDelete = await fetch(`${base}/api/assistant-agent-groups/${group.id}`, { method: 'DELETE' });
  assert.equal(blockedDelete.status, 409);
  const movedAgent = await fetch(`${base}/api/assistant/agents/${agent.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ groupId: '' }) });
  assert.equal(movedAgent.status, 200);
  assert.equal((await movedAgent.json()).agent.groupId, '');
  const deleted = await fetch(`${base}/api/assistant-agent-groups/${group.id}`, { method: 'DELETE' });
  assert.equal(deleted.status, 200);
  assert.deepEqual(app.automation.listAssistantAgentGroups(), []);
});
