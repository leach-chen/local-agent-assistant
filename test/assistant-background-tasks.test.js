'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ConfigStore } = require('../src/config-store');
const { createApp } = require('./helpers/create-app');
const { AssistantBackgroundTasks } = require('../src/assistant-background-tasks');

test('background snapshots persist final results and mark unfinished tasks interrupted after a service restart', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-background-store-'));
  const store = new AssistantBackgroundTasks(directory);
  t.after(() => { store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const chatId = 'background-store-chat-1234'; const requestId = 'background-request-123456';
  store.create({ id: 'task-store-12345678', chatId, requestId });
  store.event(chatId, 'delta', { text: '尚未完成的回复' });
  store.event(chatId, 'progress', { step: { id: 'write', kind: 'file', title: '更新文件', status: 'completed', files: [{ path: '/sample/app.js' }], arguments: 'PRIVATE' } });
  store.close();
  const restarted = new AssistantBackgroundTasks(directory);
  const pending = restarted.snapshot(restarted.get(chatId, { requestId }));
  assert.equal(pending.status, 'interrupted');
  assert.equal(pending.text, '尚未完成的回复');
  assert.equal(pending.steps[0].files[0].path, '/sample/app.js');
  assert.ok(!JSON.stringify(pending).includes('PRIVATE'));
  assert.match(pending.error, /服务已重启/);
  restarted.create({ id: 'task-complete-12345678', chatId, requestId: 'another-request-1234' });
  restarted.event(chatId, 'done', { text: '完整结果', generatedFiles: [{ id: 'file', filename: 'result.md' }] });
  restarted.close();
  const complete = new AssistantBackgroundTasks(directory);
  assert.equal(complete.get(chatId).status, 'completed');
  assert.equal(complete.get(chatId).result.generatedFiles[0].filename, 'result.md');
  assert.equal(complete.get(chatId, { requestId }), null);
  complete.remove(chatId); complete.close();
  assert.equal(new AssistantBackgroundTasks(directory).get(chatId), null);
});

async function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-background-api-'));
  const jobs = [];
  const app = createApp({ store: new ConfigStore(directory), listener: { client: null, async start() {}, async stop() {} },
    agentRunner: options => new Promise((resolve, reject) => {
      const job = { signal: options.signal, finish: () => resolve({ output: '后台执行完成' }), progress: () => options.onProgress?.('修改文件', { step: { id: 'background-edit', kind: 'file', status: 'completed', title: '更新文件：app.js', files: [{ path: path.join(directory, 'app.js') }] } }) };
      options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
      options.onOutput?.('后台执行中'.repeat(20)); jobs.push(job);
    }) });
  app.automation.saveSettings({ enabled: false, enabledMcps: [] });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    for (const task of app.assistantTasks.values()) task.controller.abort(new Error('测试结束'));
    app.terminal.close(); await app.workerClient?.stop(); app.server.closeAllConnections();
    await new Promise(resolve => app.server.close(resolve)); app.automation.close(); fs.rmSync(directory, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const post = (route, body, options = {}) => fetch(base + route, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'text/event-stream' }, body: JSON.stringify(body), ...options });
  const snapshot = async (chatId, requestId) => (await (await fetch(base + `/api/assistant/tasks?chatId=${chatId}&requestId=${requestId}`)).json()).task;
  const ready = async () => { for (let attempt = 0; !jobs.length && attempt < 100; attempt++) await new Promise(resolve => setTimeout(resolve, 10)); assert.ok(jobs.length); };
  return { directory, app, jobs, post, snapshot, ready };
}

test('disconnecting an SSE request leaves the task running, prevents duplicate submissions and stores its final result', async t => {
  const { app, jobs, post, snapshot, ready, directory } = await fixture(t);
  const chatId = 'background-api-chat-12345'; const requestId = 'background-api-request-123';
  const controller = new AbortController();
  const response = await post('/api/assistant/chat', { chatId, requestId, text: '后台执行' }, { signal: controller.signal });
  assert.equal(response.headers.get('x-assistant-background-task'), 'true');
  await ready(); controller.abort();
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(jobs[0].signal.aborted, false); assert.equal(app.assistantTasks.size, 1);
  jobs[0].progress();
  const task = await snapshot(chatId, requestId);
  assert.equal(task.status, 'running'); assert.match(task.text, /后台执行中/);
  assert.equal(task.steps.at(-1).files[0].path, path.join(directory, 'app.js'));
  assert.equal(await snapshot('different-chat-12345678', requestId), null);
  const duplicate = await post('/api/assistant/chat', { chatId, requestId, text: '后台执行' }); assert.equal(duplicate.status, 409);
  const parallel = await post('/api/assistant/chat', { chatId, requestId: 'another-request-12345', text: '另一个任务' }); assert.equal(parallel.status, 409);
  const reset = await post('/api/assistant/reset', { chatId }); assert.equal(reset.status, 409);
  jobs[0].finish();
  let result;
  for (let attempt = 0; attempt < 100; attempt++) { result = await snapshot(chatId, requestId); if (result.status !== 'running') break; await new Promise(resolve => setTimeout(resolve, 10)); }
  assert.equal(result.status, 'completed'); assert.equal(result.result.text, '后台执行完成'); assert.equal(jobs.length, 1);
  const reopened = new AssistantBackgroundTasks(directory); assert.equal(reopened.get(chatId).result.text, '后台执行完成'); reopened.close();
});

test('an explicitly stopped detached task aborts the runner and retains its progress', async t => {
  const { jobs, post, snapshot, ready } = await fixture(t);
  const chatId = 'background-stop-chat-12345'; const requestId = 'background-stop-request-123';
  const response = await post('/api/assistant/chat', { chatId, requestId, text: '后台执行' });
  const taskId = response.headers.get('x-assistant-task-id'); await ready(); await response.body.cancel();
  jobs[0].progress();
  assert.equal((await post(`/api/assistant/tasks/${taskId}/stop`, { chatId: 'wrong-chat-12345678' })).status, 404);
  assert.equal(jobs[0].signal.aborted, false);
  assert.equal((await post(`/api/assistant/tasks/${taskId}/stop`, { chatId })).status, 200);
  let task;
  for (let attempt = 0; attempt < 100; attempt++) { task = await snapshot(chatId, requestId); if (task.status !== 'running') break; await new Promise(resolve => setTimeout(resolve, 10)); }
  assert.equal(jobs[0].signal.aborted, true); assert.equal(task.status, 'stopped'); assert.match(task.error, /已终止/);
  assert.ok(task.steps.some(step => step.id === 'background-edit'));
});
