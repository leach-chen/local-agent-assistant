'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ExecutionStore } = require('../src/execution-store');
const { ConfigStore } = require('../src/config-store');
const { createApp } = require('./helpers/create-app');
const { prepareDevelopmentContext, prepareStandingKnowledge, selectDevelopmentKnowledge, saveDevelopmentMemoryCandidate } = require('../src/development-knowledge');
const { createDataBackup, parseDataBackup, restoreDataBackup } = require('../src/data-backup');

function note(id, overrides = {}) {
  return { id, title: id, content: `必须遵循规范 ${id}`, scope: 'global', projectId: '', repositoryPath: '',
    kind: 'convention', usageMode: 'always', status: 'active', ...overrides };
}
function directory() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-standing-'));
  return root;
}

test('standing rules use a separate budget and do not compete for six query matches', () => {
  const standing = Array.from({ length: 15 }, (_, index) => note(`rule-${index}`));
  const experiences = Array.from({ length: 8 }, (_, index) => note(`experience-${index}`, {
    usageMode: 'retrieval', content: `登录失败时检查令牌，诊断方法 ${index}`, title: `登录经验 ${index}`,
  }));
  const scan = { project: { id: 'code', memoryProjectId: 'memory' }, repositories: [] };
  const result = prepareDevelopmentContext(scan, [...standing, ...experiences], { query: '登录失败' });
  assert.equal(result.standing.includedCount, 15);
  assert.equal(result.standing.omittedCount, 0);
  for (const item of standing) assert.ok(result.text.includes(item.content));
  const retrieved = selectDevelopmentKnowledge([...standing, ...experiences], { query: '登录失败' });
  assert.equal(retrieved.relevant.length, 6);
  assert.ok(retrieved.relevant.every((item) => item.usageMode === 'retrieval'));
  assert.equal(prepareDevelopmentContext(scan, standing, { query: '继续' }).standing.includedCount, 15);
  assert.equal(prepareDevelopmentContext(null, standing, { query: '帮我实现登录接口' }).standing.includedCount, 15);
  assert.equal(prepareDevelopmentContext(null, standing, { query: '今天中午吃什么' }).standing.includedCount, 0);
  const communication = note('communication', { kind: 'preference', content: '所有项目默认用中文回复' });
  assert.match(prepareDevelopmentContext(null, [communication], { query: '今天中午吃什么' }).text, /默认用中文回复/);
});

test('development context reports retrieval and standing memory counts for execution progress', () => {
  const scan = { project: { id: 'code', memoryProjectId: 'memory' }, repositories: [] };
  const result = prepareDevelopmentContext(scan, [
    note('standing-rule'),
    note('retrieved-experience', { usageMode: 'retrieval', title: '登录经验', content: '登录失败时检查令牌和返回码' }),
  ], { query: '登录失败' });
  assert.deepEqual(result.memory, { relevantCount: 1, fixedCount: 0, standingCount: 1 });
});

test('standing rules isolate scope and preserve operators when deduplicating and grouping', () => {
  const items = [note('global'), note('repeat', { content: '  必须遵循规范 global  ' }),
    note('plus', { content: '公式为 a+b' }), note('minus', { content: '公式为 a-b' }),
    note('upper', { content: '使用 Foo' }), note('lower', { content: '使用 foo' }),
    note('project', { scope: 'project', projectId: 'one' }),
    note('repository', { scope: 'repository', projectId: 'one', repositoryPath: '/sample/client' }),
    note('outside', { scope: 'repository', projectId: 'one', repositoryPath: '/sample/other' }),
    note('other', { scope: 'project', projectId: 'two' }),
    note('unassigned', { scope: 'project', projectId: '' }),
    note('pending', { status: 'pending' }), note('deleted', { status: 'deleted' })];
  const result = prepareStandingKnowledge(items, { projectId: 'one', repositoryPaths: ['/sample/client'] });
  assert.equal(result.totalCount, 7);
  assert.match(result.text, /a\+b/);
  assert.match(result.text, /a-b/);
  assert.equal((result.text.match(/必须遵循规范 global/g) || []).length, 1);
  for (const id of ['outside', 'other', 'unassigned', 'pending', 'deleted']) assert.ok(!result.text.includes(`规范 ${id}`));
  assert.match(result.text, /\[global\/convention\]/);
  assert.match(result.text, /\[repository\/convention · \/sample\/client\]/);
});

test('overflow retains whole rules, reports every omission and reserves rules ahead of documentation', () => {
  const items = [note('large', { content: '长规范'.repeat(4500) }), note('short', { content: '完整规范内容。'.repeat(120) })];
  const scan = { project: { id: 'code' }, repositories: [{ path: '/sample', name: 'sample', technology: [], scripts: {},
    sources: ['AGENTS.md', 'README.md', 'README.MD'].map((file) => ({ file, content: '仓库文档'.repeat(3000) })) }] };
  const result = prepareDevelopmentContext(scan, items);
  assert.equal(result.standing.includedCount, 1);
  assert.deepEqual(result.standing.omitted, [{ id: 'large', title: 'large' }]);
  assert.match(result.standing.warning, /12000.*1\/2.*large/);
  assert.ok(!result.text.includes(items[0].content.slice(0, 100)), 'oversized rules must not be silently excerpted');
  assert.ok(result.text.includes(items[1].content));
  assert.ok(result.text.length <= 24000);
  assert.match(result.text, /不得声称已应用未携带的规范/);
  const standingOnly = prepareStandingKnowledge(items, { developmentTask: true });
  assert.equal(standingOnly.chars, standingOnly.text.length);
  assert.ok(standingOnly.chars <= standingOnly.budget);
});

test('usage preferences survive reopening, atomic batch updates and backup restore', (t) => {
  const root = directory();
  let store = new ExecutionStore(root);
  const first = store.saveAssistantDevelopmentKnowledge(note('first-note-123', { usageMode: 'retrieval' }));
  const pending = store.saveAssistantDevelopmentKnowledge(note('pending-note-123', { status: 'pending' }));
  store.close();
  store = new ExecutionStore(root);
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  assert.equal(store.getAssistantDevelopmentKnowledge(first.id).usageMode, 'retrieval');
  assert.throws(() => store.setAssistantKnowledgeUsage([first.id, pending.id], 'always'), /尚未确认/);
  assert.equal(store.getAssistantDevelopmentKnowledge(first.id).usageMode, 'retrieval', 'batch rolls back on stale/pending ids');
  store.setAssistantKnowledgeUsage([first.id, first.id], 'always');
  assert.equal(store.getAssistantDevelopmentKnowledge(first.id).usageMode, 'always');
  const edited = store.saveAssistantDevelopmentKnowledge({ ...store.getAssistantDevelopmentKnowledge(first.id), usageMode: undefined, title: '新标题' });
  assert.equal(edited.usageMode, 'always');
  const candidate = saveDevelopmentMemoryCandidate(store, { kind: 'convention', scope: 'global', title: '使用组件', content: '列表使用专有组件' }, null);
  assert.equal(candidate.usageMode, 'always');
  assert.equal(candidate.status, 'pending');
  const repeated = saveDevelopmentMemoryCandidate(store, { kind: 'convention', scope: 'global', title: '重复', content: first.content }, null);
  assert.equal(repeated.id, first.id);
  const backup = parseDataBackup(createDataBackup({ store, directory: root }), store);
  store.setAssistantKnowledgeUsage([first.id], 'retrieval');
  restoreDataBackup({ store, directory: root, backup });
  assert.equal(store.getAssistantDevelopmentKnowledge(first.id).usageMode, 'always');
});

test('API validates batch changes and sends overflow diagnostics through JSON and SSE with one agent call', async (t) => {
  const root = directory();
  let calls = 0;
  let prompt = '';
  const app = createApp({ store: new ConfigStore(root), listener: { client: null, async start() {}, async stop() {} },
    agentRunner: async (options) => { calls += 1; prompt = options.prompt; return { output: '处理完成', sessionId: `standing-test-${calls}` }; } });
  t.after(async () => {
    app.terminal.close(); await app.workerClient?.stop(); app.server.closeAllConnections();
    await new Promise((resolve) => app.server.close(resolve)); app.automation.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const post = (route, body, accept = 'application/json') => fetch(base + route, { method: 'POST', headers: { 'content-type': 'application/json', accept }, body: JSON.stringify(body) });
  const accepted = app.automation.saveAssistantDevelopmentKnowledge(note('accepted-api-12345', { content: '有效规范'.repeat(1800) }));
  const long = app.automation.saveAssistantDevelopmentKnowledge(note('large-api-12345', { content: '超长规则'.repeat(1800) }));
  const response = await post('/api/assistant/development-knowledge', { scope: 'global', kind: 'convention', title: '完整规范', content: '所有异步操作均需处理错误。' });
  const short = (await response.json()).knowledge;
  assert.equal(short.usageMode, 'always');
  const pending = app.automation.saveAssistantDevelopmentKnowledge(note('pending-api-12345', { status: 'pending' }));
  assert.equal((await post('/api/assistant/development-knowledge/usage', { ids: [short.id, pending.id], usageMode: 'retrieval' })).status, 400);
  assert.equal(app.automation.getAssistantDevelopmentKnowledge(short.id).usageMode, 'always');
  assert.equal((await post('/api/assistant/development-knowledge/usage', { ids: [short.id], usageMode: 'invalid' })).status, 400);
  assert.equal((await post('/api/assistant/development-knowledge/usage', { ids: Array(501).fill(short.id), usageMode: 'always' })).status, 400);
  const listing = await (await fetch(base + '/api/assistant/development-knowledge?q=完整&scan=0')).json();
  assert.equal(listing.standing.budget, 12000);
  assert.equal(listing.knowledge.length, 1);
  assert.equal(listing.standing.omitted[0].id, long.id, 'search does not mask scope overflow');
  const chat = { chatId: 'standing-memory-chat-123456', text: '帮我实现接口' };
  const json = await (await post('/api/assistant/chat', chat)).json();
  assert.equal(calls, 1);
  assert.equal(json.standingMemory.budget, 12000);
  assert.equal(json.standingMemory.includedCount, 2);
  assert.equal(json.standingMemory.omittedCount, 1);
  assert.ok(prompt.includes(accepted.content), 'rules beyond the previous 6000-character limit reach the agent in full');
  assert.match(prompt, /所有异步操作均需处理错误/);
  assert.match(prompt, /未携带 1 条/);
  const stream = await (await post('/api/assistant/chat', chat, 'text/event-stream')).text();
  const events = stream.split('\n\n').filter((block) => /event: (start|done)/.test(block)).map((block) => JSON.parse(block.split('\ndata: ')[1]));
  assert.equal(events.length, 2);
  assert.ok(events.every((event) => event.standingMemory.omittedCount === 1));
  assert.ok(prompt.includes(accepted.content));
  assert.equal(calls, 2, 'composition never calls an extra model');
  await post('/api/assistant/development-knowledge/usage', { ids: [short.id], usageMode: 'retrieval' });
  assert.equal(app.automation.getAssistantDevelopmentKnowledge(short.id).usageMode, 'retrieval');
});
