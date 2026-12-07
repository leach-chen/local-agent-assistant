'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ExecutionStore } = require('../src/execution-store');
const { ExecutionEngine } = require('../src/execution-engine');
const { createProjectMcpRuntime } = require('../src/project-mcp');

test('all agents preserve conversation sessions and prioritize follow-ups while allowing explicit workflow reruns', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-followup-'));
  const store = new ExecutionStore(directory); t.after(() => { store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const workflow = store.save('workflows', { name: '搜索天气', enabled: true, steps: [{ type: 'agent', prompt: '打开浏览器并搜索今日天气' }] });
  const calls = [];
  const engine = new ExecutionEngine({ store, agentRunner: async options => { calls.push(options); return { sessionId: 'parent-session', output: '已搜索今日天气' }; } });
  for (const agent of ['codex', 'claude', 'opencode', 'tddc']) for (const agentMode of ['local', 'api']) {
    store.saveSettings({ enabled: true, agent, agentMode, enabledMcps: ['playwright'], playwrightBrowserSource: 'project' });
    const chat = `${agent}-${agentMode}`;
    await engine.assistantChat('搜索天气', chat);
    const initial = calls.at(-1); assert.equal(initial.sessionId, '');
    await engine.assistantChat('搜索深圳天气', chat);
    const followup = calls.at(-1); assert.equal(followup.sessionId, 'parent-session');
    const instructions = agentMode === 'api' ? followup.systemPrompt : followup.prompt;
    assert.match(instructions, /先结合本会话历史/);
    assert.match(instructions, /更换城市\/关键词\/筛选条件/);
    assert.match(instructions, /先通过实际工具核对页面/);
    assert.match(instructions, /不要重复已完成的写入/);
    assert.match(instructions, /重新运行\/从头开始/);
    assert.match(instructions, /先用 browser_tabs 或 browser_snapshot/);
    assert.equal(followup.mcpContext.workflowDispatch.input.text, '搜索深圳天气');
    assert.ok(followup.enabledMcps.includes('__workflow_dispatch'), 'the agent can still choose a workflow for an independent task');
    await engine.assistantChat('从头重新执行搜索天气工作流', chat);
    assert.equal(calls.at(-1).sessionId, 'parent-session');
    await engine.assistantChat('搜索深圳天气', `${chat}-new`);
    assert.equal(calls.at(-1).sessionId, '', 'new conversations do not inherit previous workflow state');
  }
  const runtime = createProjectMcpRuntime({ directory, profile: 'client', workflowDispatch: { input: { text: '搜索深圳天气' } } });
  try {
    const tool = runtime.tools.find(tool => tool.name === 'local_agent_run_enabled_workflow');
    assert.match(tool.description, /上一轮工作流已完成/);
    assert.match(tool.description, /不再调用 local_agent_run_enabled_workflow 重放完整工作流/);
    assert.match(tool.description, /首次请求没有可延续的任务/);
    assert.equal(store.get('workflows', workflow.id).enabled, true);
  } finally { runtime.store.close(); }
});
