'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ExecutionStore } = require('../src/execution-store');
const { ExecutionEngine } = require('../src/execution-engine');
const { createProjectMcpRuntime } = require('../src/project-mcp');
const { createMcpInvocation } = require('../src/builtin-mcp-registry');
const { readAgentEvents, buildArgs } = require('../src/agent-runner');
const { readProductGuide, PRODUCT_SUMMARY, isProductQuestion } = require('../src/product-guide');
const { WORKBENCH_TOOL_CATALOG, formatWorkbenchToolExamples } = require('../src/product-capabilities');

test('product guide is bounded and accepts no file paths', () => {
  const guide = readProductGuide({ count: 10 });
  assert.match(guide.lines.map(row => row.text).join('\n'), /沉浸式AI工作台/);
  assert.ok(guide.totalLines >= 10); assert.equal(guide.lines.length, 10);
  for (const input of [{ startLine: 0 }, { count: 121 }, { startLine: 1.5 }]) assert.throws(() => readProductGuide(input), /读取范围无效/);
  assert.ok(JSON.stringify(readProductGuide({ count: 120 })).length < 20000);
  assert.ok(PRODUCT_SUMMARY.length <= 6000);
  assert.match(PRODUCT_SUMMARY, /## 安装方式/);
  assert.match(PRODUCT_SUMMARY, /npm install -g local-agent-assistant/);
  assert.ok(WORKBENCH_TOOL_CATALOG.length >= 10);
  assert.match(formatWorkbenchToolExamples(), /本机终端/);
  assert.match(formatWorkbenchToolExamples(), /等工具$/);
  assert.equal(isProductQuestion('沉浸式AI工作台有哪些功能'), true);
  assert.equal(isProductQuestion('如何启动沉浸式AI工作台'), true);
  assert.equal(isProductQuestion('你具备什么能力'), true); assert.equal(isProductQuestion('你好'), false);
});

for (const agent of ['opencode', 'tddc', 'claude', 'codex']) test(`${agent}: robot and assistant capability questions use product knowledge with or without MCP`, async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'robot-product-guide-'));
  const store = new ExecutionStore(directory);
  try {
    for (const enabledMcps of [[], ['local-agent']]) {
      store.saveSettings({ agent, enabled: true, allowedStaffIds: ['robot-staff-test'], enabledMcps });
      const calls = [];
      const engine = new ExecutionEngine({ store, agentRunner: async options => { calls.push(options); return { output: '沉浸式AI工作台支持 MD 文档和工作流。' }; } });
      const result = await engine.process({ text: '你具备什么能力', senderStaffId: 'robot-staff-test' }, { runtimeContext: { mode: 'direct' } });
      assert.match(result, /MD 文档/);
      assert.equal(calls.length, 1); const options = calls[0];
      assert.match(options.prompt, /<project_knowledge>[\s\S]*沉浸式AI工作台/);
      assert.match(options.prompt, /至少覆盖在线助手\/智能体、项目开发与本地工具、知识库与知识记忆、工作流自动化/);
      assert.match(options.prompt, /回答末尾必须单独使用“安装使用方式”小节/);
      assert.match(options.prompt, /多工具同屏/);
      assert.match(options.prompt, /工具与助手可以双向联动/);
      assert.doesNotMatch(options.prompt, /必须在内部使用文件工具阅读 README/);
      assert.match(options.prompt, /不要为了介绍能力而调用原生/);
      assert.match(options.prompt, /local_agent_get_product_guide/);
      assert.equal(options.autoApprovePermissions, agent === 'tddc', 'TDDC robot uses the same permission mode as the online assistant');
      await engine.assistantChat('你具备什么能力', `product-guide-${agent}`);
      assert.match(calls[1].prompt, /<project_knowledge>[\s\S]*沉浸式AI工作台/);
      assert.match(calls[1].prompt, /local_agent_get_product_guide/);
      assert.doesNotMatch(calls[1].prompt, /必须在内部使用文件工具阅读 README|README 是唯一的知识库目录访问例外/);
      const invocation = createMcpInvocation(agent, options.enabledMcps, options.mcpContext);
      const permissions = invocation.env.OPENCODE_CONFIG_CONTENT ? JSON.parse(invocation.env.OPENCODE_CONFIG_CONTENT).permission : {};
      assert.equal(permissions.read, undefined); assert.equal(permissions.bash, undefined);
      if (enabledMcps.length && ['opencode', 'tddc'].includes(agent)) assert.equal(permissions['local-agent_*'], 'allow');
    }
  } finally { store.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test('model API uses the same bounded summary on product questions and omits it on ordinary requests', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'api-product-guide-'));
  const store = new ExecutionStore(directory);
  try {
    store.saveSettings({ agentMode: 'api', enabled: true, allowedStaffIds: ['robot-staff-test'], enabledMcps: ['local-agent'] });
    const calls = [];
    const engine = new ExecutionEngine({ store, agentRunner: async options => { calls.push(options); return { output: '沉浸式AI工作台' }; } });
    await engine.process({ text: '你具备什么能力', senderStaffId: 'robot-staff-test' });
    await engine.assistantChat('你具备什么能力', 'api-product-guide-test');
    await engine.assistantChat('你好', 'api-ordinary-question-test');
    for (const call of calls.slice(0, 2)) {
      const summary = /<project_knowledge>\n([\s\S]*?)\n<\/project_knowledge>/.exec(call.systemPrompt)?.[1];
      assert.ok(summary?.startsWith('# 沉浸式AI工作台'));
      assert.ok(summary.length <= 6000);
      assert.match(call.systemPrompt, /local_agent_get_product_guide/);
      assert.match(call.systemPrompt, /不能直接使用本机终端或浏览任意本地目录/);
      assert.doesNotMatch(call.systemPrompt, /必须在内部使用文件工具阅读 README/);
    }
    assert.doesNotMatch(calls[2].systemPrompt, /<project_knowledge>/);
  } finally { store.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test('product guide MCP serves bundled documentation and never exposes arbitrary local files', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'guide-mcp-test-'));
  const runtime = createProjectMcpRuntime({ directory, profile: 'client', mode: 'direct' });
  try {
    const tool = runtime.tools.find(item => item.name === 'local_agent_get_product_guide');
    assert.equal(tool.annotations.readOnlyHint, true); assert.equal(tool.inputSchema.additionalProperties, false);
    assert.deepEqual(Object.keys(tool.inputSchema.properties), ['startLine', 'count']);
    const guide = runtime.callTool(tool.name, { count: 12 });
    assert.match(guide.lines.map(row => row.text).join('\n'), /沉浸式AI工作台/);
    assert.equal(guide.lines.length, 12);
  } finally { runtime.store.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test('permission errors identify the refused tool without exposing its arguments or credentials', () => {
  const events = readAgentEvents(JSON.stringify({ type: 'tool_use', part: { type: 'tool', tool: 'read', state: { status: 'error', input: { filePath: 'PRIVATE_PATH' }, error: 'Error: user rejected permission to use this specific tool call' } } }));
  assert.equal(events.permissionDenied, true); assert.deepEqual(events.deniedTools, ['read']);
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE_PATH/);
});

test('TDDC web and robot use the same permission mode across deployment modes and resumed sessions', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tddc-entry-permissions-'));
  const store = new ExecutionStore(directory);
  try {
    store.saveSettings({ agent: 'tddc', enabled: true, allowedStaffIds: ['robot-staff-test'], enabledMcps: ['local-agent'] });
    const calls = [];
    const engine = new ExecutionEngine({ store, agentRunner: async options => { calls.push(options); return { output: '沉浸式AI工作台支持文档管理' }; } });
    await engine.assistantChat('你具备什么能力', 'assistant-permissions-test-1234');
    for (const mode of ['direct', 'worker', 'central']) {
      await engine.process({ text: '你具备什么能力', senderStaffId: 'robot-staff-test' }, { runtimeContext: { mode } });
    }
    assert.equal(calls.length, 4);
    for (const call of calls) {
      assert.equal(call.autoApprovePermissions, true);
      for (const sessionId of ['', 'existing-session']) {
        const args = buildArgs('tddc', '', call.prompt, sessionId, false, [], call);
        assert.equal(args.includes('--dangerously-skip-permissions'), true);
        assert.equal(args.includes('--session'), Boolean(sessionId));
      }
      assert.match(call.prompt, /<project_knowledge>/);
      assert.doesNotMatch(call.prompt, /必须在内部使用文件工具阅读 README/);
    }
  } finally { store.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test('unifying TDDC robot permissions preserves analysis, read-only, API and other robot engine policies', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tddc-permission-boundaries-'));
  const store = new ExecutionStore(directory);
  try {
    const calls = [];
    const engine = new ExecutionEngine({ store, agentRunner: async options => { calls.push(options); return { output: '完成' }; } });
    const settings = { ...store.getSettings(), agent: 'tddc', enabledMcps: [] };
    const cases = [
      { context: { analysisOnly: true } },
      { context: { channel: 'assistant', analysisOnly: true } },
      { settings: { assistantReadOnly: true } },
      { settings: { assistantReadOnly: true }, context: { channel: 'assistant' } },
      { settings: { agentMode: 'api' } },
      ...['opencode', 'claude', 'codex'].map(agent => ({ settings: { agent } })),
    ];
    for (const item of cases) {
      await engine.runAgent({ ...settings, ...item.settings }, '测试权限边界', {}, item.context || { mode: 'direct' });
      const call = calls.at(-1);
      assert.equal(call.autoApprovePermissions, false, JSON.stringify(item));
      assert.equal(call.readOnly, item.settings?.assistantReadOnly === true);
      if (call.agent === 'tddc') {
        assert.equal(buildArgs('tddc', '', call.prompt, '', false, [], call).includes('--dangerously-skip-permissions'), false);
      }
    }
  } finally { store.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});
