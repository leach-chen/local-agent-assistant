'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ExecutionStore } = require('../src/execution-store');
const { ExecutionEngine } = require('../src/execution-engine');
const { createProjectMcpRuntime } = require('../src/project-mcp');

test('CLI and API assistants receive current local knowledge configuration, including explicit empty state', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-knowledge-'));
  const store = new ExecutionStore(directory); t.after(() => { store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const root = path.join(directory, '知识库'); fs.mkdirSync(root); fs.writeFileSync(path.join(root, 'private.txt'), 'DOCUMENT_CONTENT_NOT_UPLOADED');
  const calls = [];
  const engine = new ExecutionEngine({ store, agentRunner: async options => { calls.push(options); return { output: 'ok', sessionId: '' }; } });
  for (const agentMode of ['local', 'api']) {
    store.saveSettings({ enabled: false, agentMode, knowledgeBases: [{ path: root, description: '订单业务规则' }] });
    const chatId = `assistant-knowledge-${agentMode}-123456`;
    await engine.assistantChat('你关联了知识库吗', chatId, { mode: 'central', assistantInteraction: { taskId: 'test', chatId } });
    const prompt = agentMode === 'api' ? calls.at(-1).systemPrompt : calls.at(-1).prompt;
    assert.match(prompt, /已自动关联智能体配置中的 1 个本地知识库/);
    assert.ok(prompt.includes(JSON.stringify(root))); assert.match(prompt, /订单业务规则/);
    assert.match(prompt, /不要把用户收藏、问题沉淀、知识记忆或当前代码项目当成本地知识库/);
    assert.ok(!prompt.includes('DOCUMENT_CONTENT_NOT_UPLOADED'));
    if (agentMode === 'local') assert.ok(prompt.includes('不因位于当前项目之外而重复确认'));
    else assert.ok(prompt.includes('当前 API 模型无法直接浏览本地知识库目录'));
    store.saveSettings({ enabled: false, agentMode, knowledgeBases: [] });
    await engine.assistantChat('现在关联了几个知识库', chatId);
    const emptyPrompt = agentMode === 'api' ? calls.at(-1).systemPrompt : calls.at(-1).prompt;
    assert.match(emptyPrompt, /关联数量为 0/); assert.ok(!emptyPrompt.includes(JSON.stringify(root)));
  }
});

test('capabilities expose local knowledge status independently of favorites and experiences', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'knowledge-capabilities-'));
  const runtime = createProjectMcpRuntime({ directory, profile: 'client', mode: 'worker' });
  t.after(() => { runtime.store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  runtime.store.saveSmartFavorite({ title: '已有收藏', content: '普通收藏内容', tags: [] });
  let status = runtime.callTool('local_agent_get_capabilities').knowledge;
  assert.equal(status.favorites, 1); assert.equal(status.localKnowledgeBases.count, 0); assert.equal(status.localKnowledgeBases.configured, false);
  runtime.store.saveSettings({ knowledgeBases: [{ path: directory, description: '本机代码' }] });
  status = runtime.callTool('local_agent_get_capabilities').knowledge;
  assert.equal(status.favorites, 1); assert.equal(status.localKnowledgeBases.count, 1);
  assert.deepEqual(status.localKnowledgeBases.items, [{ path: directory, description: '本机代码' }]);
});
