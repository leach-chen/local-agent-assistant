'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { ExecutionStore } = require('../src/execution-store');
const { ConfigStore } = require('../src/config-store');
const { AssistantHistory } = require('../src/assistant-history');
const { getAgentUsageStats } = require('../src/assistant-agent-stats');
const { createApp } = require('./helpers/create-app');

test('usage counts retained direct calls without a message cap and uses the role saved with each turn', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-stats-'));
  const store = new ExecutionStore(directory);
  t.after(() => { store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const history = new AssistantHistory(store.db, 'client');
  const central = new AssistantHistory(store.db, 'central');
  const chatA = 'usage-history-chat-a'; const chatB = 'usage-history-chat-b';
  const target = { id: 'agent-a', kind: 'agent' };
  const now = Date.parse('2026-12-16T12:00:00Z');
  const yesterday = new Date(now - 86400000).toISOString();
  const old = new Date(now - 8 * 86400000).toISOString();
  history.saveChat(chatA, { assistantTarget: 'agent-b' }); history.saveChat(chatB, {});
  store.db.transaction(() => {
    for (let i = 0; i < 1200; i++) history.saveMessage(chatA, { id: `reply-${i}`, taskId: `task-${i}`, turnId: `turn-${i}`,
      role: 'assistant', text: '排查失败原因，错误已修复。', assistantTarget: target, createdAt: i ? old : yesterday }, { server: true });
  })();
  for (const [id, stopped] of [['failed', false], ['stopped', true]]) history.saveMessage(chatB, {
    id, taskId: id, turnId: id, role: 'error', text: '结束', assistantTarget: target, createdAt: yesterday, stopped,
  }, { server: true });
  history.saveMessage(chatA, { id: 'another-role', taskId: 'other', role: 'assistant', text: '其他角色', assistantTarget: { id: 'agent-b' }, createdAt: yesterday });
  history.saveMessage(chatA, { id: 'memory-shortcut', role: 'assistant', text: '已记住', assistantTarget: target, createdAt: yesterday });
  central.saveChat(chatA, {}); central.saveMessage(chatA, { id: 'central', taskId: 'central', role: 'assistant', text: '中央端', assistantTarget: target, createdAt: yesterday });
  const tasks = { items: new Map([
    [chatA, { id: 'task-0', chatId: chatA, currentTurnId: 'turn-0', status: 'running', startedAt: now - 1000, metadata: { assistantTarget: target } }],
    [chatB, { id: 'current-task', chatId: chatB, currentTurnId: 'current-turn', status: 'running', startedAt: now - 1000, metadata: { assistantTarget: target } }],
  ]) };
  const stats = getAgentUsageStats({ db: store.db, profile: 'client', agentId: target.id, tasks, now });
  assert.deepEqual(stats, { agentId: target.id, totalExecutions: 1203, activeConversations: 2, recentActivityCount: 4,
    lastActiveDate: new Date(now - 1000).toISOString(), successfulExecutions: 1200, failedExecutions: 1,
    runningExecutions: 1, stoppedExecutions: 1, successRate: 100 });
  history.remove(chatA); tasks.items.delete(chatA);
  assert.equal(getAgentUsageStats({ db: store.db, profile: 'client', agentId: target.id, tasks, now }).totalExecutions, 3);
  const onlyStopped = getAgentUsageStats({ db: store.db, profile: 'client', agentId: 'agent-b', now });
  assert.equal(onlyStopped.totalExecutions, 0); assert.equal(onlyStopped.successRate, null);
});

test('the stats endpoint records real successful, failed, running and stopped calls and survives reopening the database', { timeout: 30000 }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-stats-api-'));
  let started; let job;
  const app = createApp({ store: new ConfigStore(directory), listener: { client: null, async start() {}, async stop() {} },
    agentRunner: async options => {
      if (options.prompt.includes('触发失败')) throw new Error('模拟执行失败');
      if (options.prompt.includes('等待停止')) return new Promise((resolve, reject) => {
        job = options; started?.(); options.signal.addEventListener('abort', () => reject(new Error('任务已取消')), { once: true });
      });
      return { output: '已修复之前的失败问题。' };
    } });
  app.automation.saveSettings({ enabled: false, enabledMcps: [] });
  const agent = app.automation.saveAssistantAgent({ name: '开发助手' });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  t.after(async () => {
    for (const task of app.assistantTasks.values()) task.controller.abort();
    app.terminal.close(); await app.workerClient?.stop(); app.server.closeAllConnections();
    await new Promise(resolve => app.server.close(resolve)); app.automation.close(); fs.rmSync(directory, { recursive: true, force: true });
  });
  const chatId = 'real-agent-usage-chat';
  const ask = text => fetch(base + '/api/assistant/chat', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chatId, text, assistantTarget: agent.id, requestId: randomUUID() }) });
  const stats = async () => {
    const response = await fetch(`${base}/api/assistant/agent-stats?agentId=${agent.id}`);
    assert.equal(response.status, 200); return (await response.json()).stats;
  };
  assert.equal((await ask('完成开发')).status, 200);
  assert.equal((await ask('触发失败')).status, 502);
  let current = await stats();
  assert.equal(current.totalExecutions, 2); assert.equal(current.successfulExecutions, 1);
  assert.equal(current.failedExecutions, 1); assert.equal(current.successRate, 50);
  const ready = new Promise(resolve => { started = resolve; });
  const pending = ask('等待停止'); await ready;
  current = await stats(); assert.equal(current.totalExecutions, 3); assert.equal(current.runningExecutions, 1);
  const running = [...app.assistantTasks.entries()][0];
  await fetch(`${base}/api/assistant/tasks/${running[0]}/stop`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chatId }) });
  assert.equal((await pending).status, 409); assert.equal(job.signal.aborted, true);
  current = await stats(); assert.equal(current.totalExecutions, 3); assert.equal(current.stoppedExecutions, 1);
  assert.equal(current.runningExecutions, 0); assert.equal(current.successRate, 50);
  const reopened = new ExecutionStore(directory);
  try { assert.deepEqual(getAgentUsageStats({ db: reopened.db, profile: 'client', agentId: agent.id }), current); }
  finally { reopened.close(); }
  assert.equal((await fetch(base + '/api/assistant/agent-stats')).status, 400);
  assert.equal((await fetch(base + '/api/assistant/agent-stats?agentId=missing')).status, 404);
});
