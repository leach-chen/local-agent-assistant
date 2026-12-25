'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ExecutionStore } = require('../src/execution-store');
const { ExecutionEngine } = require('../src/execution-engine');

test('AI log analysis inherits enabled Smart Toolbox MCPs and keeps analysis MCPs scoped', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'text-analysis-mcp-settings-'));
  const store = new ExecutionStore(directory);
  t.after(() => { store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  store.saveSettings({ agent: 'claude', enabledMcps: ['local-agent'], customMcps: [
    { id: 'docs-mcp', name: '团队文档', type: 'http', url: 'https://mcp.example.test/docs', headers: {}, enabled: true },
    { id: 'disabled-mcp', name: '停用工具', type: 'http', url: 'https://mcp.example.test/disabled', headers: {}, enabled: false },
  ] });
  const calls = [];
  const engine = new ExecutionEngine({ store, agentRunner: async options => { calls.push(options); return { output: '完成', sessionId: '' }; } });
  await engine.textAnalysis('分析日志', { textAnalysis: { type: 'stdio', command: process.execPath, args: [] }, assistantInteraction: { taskId: 'analysis-task-123', chatId: 'analysis-chat-12345678' } });
  assert.deepEqual(calls[0].enabledMcps, ['local-agent', '__text_analysis', '__assistant_interaction']);
  assert.deepEqual(calls[0].mcpContext.customMcps, store.getSettings().customMcps);
  assert.equal(calls[0].mcpContext.toolScope, 'analysis');
  assert.equal(calls[0].mcpContext.textAnalysis.type, 'stdio');
});
