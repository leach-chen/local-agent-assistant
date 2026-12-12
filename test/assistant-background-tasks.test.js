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

async function fixture(t, { steer = false } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-background-api-'));
  const jobs = [];
  const app = createApp({ store: new ConfigStore(directory), listener: { client: null, async start() {}, async stop() {} },
    agentRunner: options => new Promise((resolve, reject) => {
      const job = { signal: options.signal, prompt: options.prompt, sessionId: options.sessionId, control: options.onControl, supplements: [], finish: (output = '后台执行完成') => resolve({ output, sessionId: 'same-session' }), progress: () => options.onProgress?.('修改文件', { step: { id: 'background-edit', kind: 'file', status: 'completed', title: '更新文件：app.js', files: [{ path: path.join(directory, 'app.js') }] } }) };
      options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
      options.onOutput?.('后台执行中'.repeat(20)); jobs.push(job);
      if (steer) options.onControl?.({ mode: 'steer', async steer(input) { job.supplements.push(input); return true; } });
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

test('queued followups persist and run in order using the completed session even after SSE disconnects', async t => {
  const { jobs, post, snapshot, ready } = await fixture(t);
  const chatId = 'followup-background-chat-123'; const requestId = 'followup-initial-request-123';
  const response = await post('/api/assistant/chat', { chatId, requestId, text: '创建页面' });
  const taskId = response.headers.get('x-assistant-task-id'); await ready(); await response.body.cancel();
  const route = `/api/assistant/tasks/${taskId}/followups`;
  const first = { chatId, requestId: 'followup-message-12345', text: '按钮改为蓝色' };
  assert.equal((await post(route, { ...first, chatId: 'another-chat-12345678' })).status, 404);
  assert.equal((await post(route, first)).status, 202);
  assert.equal((await post(route, first)).status, 200, 'retry is idempotent');
  assert.equal((await post(route, { chatId, requestId: 'followup-message-67890', text: '补充测试' })).status, 202);
  assert.equal(jobs.length, 1); assert.equal(jobs[0].signal.aborted, false);
  assert.equal((await snapshot(chatId, requestId)).followups.length, 2);
  jobs[0].finish('页面已完成');
  for (let attempt = 0; jobs.length < 2 && attempt < 100; attempt++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(jobs.length, 2); assert.match(jobs[1].prompt, /按钮改为蓝色/);
  assert.equal(jobs[1].sessionId, 'same-session');
  jobs[1].finish('按钮颜色已调整');
  for (let attempt = 0; jobs.length < 3 && attempt < 100; attempt++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(jobs.length, 3); assert.match(jobs[2].prompt, /补充测试/);
  jobs[2].finish('测试通过');
  let task;
  for (let attempt = 0; attempt < 100; attempt++) { task = await snapshot(chatId, requestId); if (task.status !== 'running') break; await new Promise(resolve => setTimeout(resolve, 10)); }
  assert.equal(task.status, 'completed');
  assert.deepEqual(task.turns.map(turn => turn.result.text), ['页面已完成', '按钮颜色已调整', '测试通过']);
  assert.ok(task.followups.every(item => item.status === 'completed'));
});

test('live steering delivers supplemental input to the active run without cancelling or starting a second run', async t => {
  const { jobs, post, snapshot, ready } = await fixture(t, { steer: true });
  const chatId = 'steer-background-chat-12345'; const requestId = 'steer-initial-request-12345';
  const response = await post('/api/assistant/chat', { chatId, requestId, text: '创建页面' });
  const taskId = response.headers.get('x-assistant-task-id'); await ready(); await response.body.cancel();
  const body = { chatId, requestId: 'steer-message-12345678', text: '按钮改为蓝色' };
  const sent = await post(`/api/assistant/tasks/${taskId}/followups`, body);
  assert.equal(sent.status, 202);
  assert.equal((await sent.json()).followup.status, 'steered');
  assert.equal(jobs.length, 1); assert.equal(jobs[0].signal.aborted, false);
  assert.equal(jobs[0].supplements[0].text, body.text);
  jobs[0].finish('已按补充要求完成');
  let task;
  for (let attempt = 0; attempt < 100; attempt++) { task = await snapshot(chatId, requestId); if (task.status !== 'running') break; await new Promise(resolve => setTimeout(resolve, 10)); }
  assert.equal(jobs.length, 1); assert.equal(task.turns.length, 1);
  assert.equal(task.followups[0].status, 'completed');
});

test('stopping a task cancels waiting followups instead of automatically launching them', async t => {
  const { jobs, post, snapshot, ready } = await fixture(t);
  const chatId = 'stop-followup-chat-123456'; const requestId = 'stop-initial-request-12345';
  const response = await post('/api/assistant/chat', { chatId, requestId, text: '创建页面' });
  const taskId = response.headers.get('x-assistant-task-id'); await ready(); await response.body.cancel();
  await post(`/api/assistant/tasks/${taskId}/followups`, { chatId, requestId: 'stop-followup-msg-12345', text: '随后处理' });
  await post(`/api/assistant/tasks/${taskId}/stop`, { chatId });
  let task;
  for (let attempt = 0; attempt < 100; attempt++) { task = await snapshot(chatId, requestId); if (task.status !== 'running') break; await new Promise(resolve => setTimeout(resolve, 10)); }
  assert.equal(task.status, 'stopped'); assert.equal(task.followups[0].status, 'cancelled'); assert.equal(jobs.length, 1);
});

test('cancelling queued input checks chat ownership, is idempotent and does not launch the cancelled turn', async t => {
  const { jobs, post, snapshot, ready } = await fixture(t);
  const chatId = 'cancel-queue-chat-123456'; const requestId = 'cancel-original-123456';
  const response = await post('/api/assistant/chat', { chatId, requestId, text: '原任务' });
  const taskId = response.headers.get('x-assistant-task-id'); await ready(); await response.body.cancel();
  const id = 'cancel-supplement-123456';
  await post(`/api/assistant/tasks/${taskId}/followups`, { chatId, requestId: id, text: '不再执行' });
  const route = `/api/assistant/tasks/${taskId}/followups/${id}/cancel`;
  assert.equal((await post(route, { chatId: 'different-chat-123456' })).status, 404);
  assert.equal((await post(route, { chatId })).status, 200);
  assert.equal((await post(route, { chatId })).status, 200);
  assert.equal((await snapshot(chatId, requestId)).followups[0].status, 'cancelled');
  assert.equal(jobs[0].signal.aborted, false); jobs[0].finish();
  for (let i = 0; i < 100 && (await snapshot(chatId, requestId)).status === 'running'; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(jobs.length, 1); assert.equal((await snapshot(chatId, requestId)).status, 'completed');
});

test('a supplement already delivered to the active agent cannot be cancelled', async t => {
  const { jobs, post, ready } = await fixture(t, { steer: true });
  const chatId = 'cancel-steered-chat-123456'; const requestId = 'cancel-steered-original-123';
  const response = await post('/api/assistant/chat', { chatId, requestId, text: '原任务' });
  const taskId = response.headers.get('x-assistant-task-id'); await ready(); await response.body.cancel();
  const id = 'cancel-steered-input-123456';
  await post(`/api/assistant/tasks/${taskId}/followups`, { chatId, requestId: id, text: '已交付' });
  assert.equal((await post(`/api/assistant/tasks/${taskId}/followups/${id}/cancel`, { chatId })).status, 409);
  assert.equal(jobs[0].supplements.length, 1); jobs[0].finish();
});

test('input sent during Codex initialization is steered when its active-turn interface becomes ready', async t => {
  const { jobs, post, snapshot, ready } = await fixture(t);
  const chatId = 'initializing-steer-chat-123'; const requestId = 'initializing-steer-request-123';
  const response = await post('/api/assistant/chat', { chatId, requestId, text: '创建页面' });
  const taskId = response.headers.get('x-assistant-task-id'); await ready(); await response.body.cancel();
  const result = await post(`/api/assistant/tasks/${taskId}/followups`, { chatId, requestId: 'initializing-followup-123', text: '补充颜色' });
  assert.equal((await result.json()).followup.status, 'queued');
  const received = [];
  jobs[0].control({ mode: 'steer', async steer(input) { received.push(input); return true; } });
  let task;
  for (let i = 0; i < 100; i++) { task = await snapshot(chatId, requestId); if (task.followups[0].status === 'steered') break; await new Promise(resolve => setTimeout(resolve, 10)); }
  assert.equal(task.followups[0].status, 'steered'); assert.equal(received.length, 1);
  jobs[0].finish();
  for (let i = 0; i < 100; i++) { task = await snapshot(chatId, requestId); if (task.status !== 'running') break; await new Promise(resolve => setTimeout(resolve, 10)); }
  assert.equal(jobs.length, 1); assert.equal(task.followups[0].status, 'completed');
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
