'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { ConfigStore } = require('../src/config-store');
const { createApp } = require('./helpers/create-app');
const { MessageHub } = require('../src/message-hub');
const { createMessageProcessor } = require('../src/message-processor');
const { ExecutionEngine } = require('../src/execution-engine');
const { ExecutionStore } = require('../src/execution-store');
const { WorkerClient } = require('../src/worker-client');
const { WorkerBroker } = require('../src/worker-broker');
const { EventEmitter } = require('node:events');
const { spawn } = require('node:child_process');
const { terminateAgentProcessTree } = require('../src/agent-runner');

const tick = () => new Promise((resolve) => setImmediate(resolve));
async function until(predicate) {
  for (let i = 0; i < 200; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Expected task state was not reached');
}
const input = (overrides = {}) => ({
  text: '执行长任务', source: 'dingtalk', senderStaffId: 'staff-1',
  conversation: 'chat-1', conversationType: '1', ...overrides,
});

test('ordinary DingTalk tasks expose progress and can be stopped through HTTP without an AI card', { timeout: 10000 }, async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-task-api-'));
  const replies = [];
  let started = false;
  const app = createApp({
    store: new ConfigStore(directory), listener: { client: null },
    responder: { async replyMarkdown(_url, text) { replies.push(text); } },
    agentRunner: ({ signal, onProgress, onActivity }) => new Promise((resolve, reject) => {
      started = true;
      onProgress('正在执行命令…', { activity: true, phase: 'running' });
      onActivity();
      signal.addEventListener('abort', () => reject(new Error('任务已取消')), { once: true });
    }),
  });
  app.automation.saveSettings({ enabled: true, allowedStaffIds: ['staff-1'], replyEnabled: true });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    for (const id of app.hub.cancellableTasks.keys()) app.hub.cancelTask(id);
    app.terminal.close();
    await new Promise((resolve) => app.server.close(resolve));
    app.automation.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const processing = app.handleMessage(input({ sessionWebhook: 'https://oapi.dingtalk.com/robot/send?access_token=test' }));
  await until(() => started);
  const message = app.hub.list()[0];
  assert.equal(message.canCancel, true);
  assert.equal(message.taskProgress, '正在执行命令…');
  assert.ok(message.lastActivityAt);
  const base = `http://127.0.0.1:${app.server.address().port}`;
  await fetch(`${base}/api/messages`, { method: 'DELETE' });
  const snapshot = await (await fetch(`${base}/api/messages`)).json();
  assert.equal(snapshot.messages.length, 1, 'clearing history keeps running tasks visible');
  assert.doesNotMatch(JSON.stringify(snapshot), /access_token/);
  assert.equal((await fetch(`${base}/api/messages/${message.id}/stop`, { method: 'POST' })).status, 200);
  await processing;
  assert.equal(message.executionStatus, 'cancelled');
  assert.equal(message.canCancel, false);
  assert.equal(app.hub.getActiveTaskCount(), 0);
  assert.equal(message.replyStatus, 'sent');
  assert.match(replies[0], /任务已取消/);
  assert.equal((await fetch(`${base}/api/messages/${message.id}/stop`, { method: 'POST' })).status, 404);
});

test('DingTalk stop bypasses execution and cancels only the sender tasks in the same conversation', async () => {
  const hub = new MessageHub();
  const signals = [];
  const processor = createMessageProcessor({
    hub,
    executionEngine: { process(_input, { signal }) {
      signals.push(signal);
      return new Promise((resolve) => signal.addEventListener('abort', () => resolve('任务已取消。'), { once: true }));
    } },
  });
  const requests = [processor(input()), processor(input({ text: '第二个任务' })),
    processor(input({ senderStaffId: 'staff-2' })), processor(input({ conversation: 'chat-2' }))];
  const command = await processor(input({ text: '停止' }));
  assert.match(command.result, /2 项任务/);
  assert.equal(signals.length, 4);
  assert.deepEqual(signals.map((signal) => signal.aborted), [true, true, false, false]);
  await Promise.all(requests.slice(0, 2));
  const noTasks = await processor(input({ text: '/stop' }));
  assert.match(noTasks.result, /没有/);
  await processor(input({ text: '取消任务', senderStaffId: 'staff-2' }));
  await processor(input({ text: '取消任务', conversation: 'chat-2' }));
  await Promise.all(requests);
  assert.equal(hub.getActiveTaskCount(), 0);
});

test('cancelling a conversation waiter settles immediately while later work still waits for the active task', { timeout: 5000 }, async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-queue-cancel-'));
  const store = new ExecutionStore(directory);
  store.saveSettings({ enabled: true, allowedStaffIds: ['staff-1'] });
  t.after(() => { store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  for (const channel of ['dingtalk', 'assistant']) {
    const calls = [];
    const engine = new ExecutionEngine({ store, agentRunner: () => new Promise((resolve) => calls.push(resolve)) });
    const run = (text, signal) => channel === 'dingtalk'
      ? engine.process(input({ text }), { signal })
      : engine.assistantChat(text, 'assistant-queue-chat-1234', null, { signal });
    const first = run('first');
    await until(() => calls.length === 1);
    const controller = new AbortController();
    const second = run('second', controller.signal);
    const secondHandled = channel === 'assistant' ? assert.rejects(second, /任务已取消/) : second;
    const third = run('third');
    controller.abort();
    await secondHandled;
    await tick();
    assert.equal(calls.length, 1, 'later work must not overtake the active task');
    calls[0]({ output: 'first done' });
    await first;
    await until(() => calls.length === 2);
    calls[1]({ output: 'third done' });
    assert.equal(await third, 'third done');
  }
});

test('central stop reaches the worker and frees both task registries without an AI card', { timeout: 10000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-central-cancel-'));
  const workerStore = new ExecutionStore(path.join(root, 'worker'));
  workerStore.saveSettings({ enabled: true, replyEnabled: true });
  let running = false;
  const engine = new ExecutionEngine({ store: workerStore, agentRunner: ({ signal }) => new Promise((resolve, reject) => {
    running = true;
    signal.addEventListener('abort', () => reject(new Error('任务已取消')), { once: true });
  }) });
  const replies = [];
  const central = createApp({ mode: 'central', store: new ConfigStore(path.join(root, 'central')),
    listener: { client: null }, responder: { async replyMarkdown(_url, text) { replies.push(text); } } });
  await new Promise((resolve) => central.server.listen(0, '127.0.0.1', resolve));
  const workerHub = new MessageHub();
  const client = new WorkerClient({ config: { deviceId: randomUUID(), staffId: 'staff-1', name: 'test',
    centralUrl: `http://127.0.0.1:${central.server.address().port}` }, executionEngine: engine, hub: workerHub });
  t.after(async () => {
    await client.stop();
    central.workerBroker.close();
    central.terminal.close();
    await new Promise((resolve) => central.server.close(resolve));
    workerStore.close(); central.automation.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  await client.start();
  await until(() => client.state.connected);
  assert.equal(central.workerBroker.timeoutMs, 2 * 60 * 60 * 1000);
  const message = await central.handleMessage(input({ sessionWebhook: 'https://oapi.dingtalk.com/robot/send?access_token=test',
    sessionWebhookExpiredTime: Date.now() + 60000 }));
  await until(() => running);
  assert.equal(central.hub.cancelTask(message.id), true);
  await until(() => message.replyStatus === 'sent');
  assert.equal(message.executionStatus, 'cancelled');
  assert.match(replies[0], /任务已取消/);
  assert.equal(client.runningTasks.size, 0);
  assert.equal(central.workerBroker.pending.size, 0);
  assert.equal(central.hub.cancellableTasks.size, 0);
  assert.equal(workerHub.cancellableTasks.size, 0);
});

test('central timeouts cancel remote execution and late results cannot overwrite the final status', async (t) => {
  const hub = new MessageHub();
  const frames = [];
  const socket = { deviceId: 'device-1', readyState: 1, send: (data) => frames.push(JSON.parse(data)), close() {} };
  const broker = new WorkerBroker({ server: new EventEmitter(), hub,
    store: { listDevices: () => [{ id: 'device-1', staffId: 'staff-1', enabled: true, name: 'test' }] },
    responder: { async replyMarkdown() {} }, timeoutMs: 120000,
  });
  t.after(() => broker.close());
  broker.connections.set('device-1', { socket, staffId: 'staff-1' });
  const message = hub.receive(input());
  const task = broker.dispatch(input(), message);
  await broker.expireTask(task.taskId);
  assert.equal(frames.at(-1).type, 'cancel');
  assert.equal(message.executionStatus, 'timed-out');
  await broker.receiveResult(socket, { taskId: task.taskId, result: 'late success', replyEnabled: false });
  assert.equal(message.executionStatus, 'timed-out');
  assert.equal(hub.cancellableTasks.size, 0);
  assert.equal(broker.pending.size, 0);
});

test('a cancellation requested while preparing the AI card prevents remote work from starting', async (t) => {
  const hub = new MessageHub();
  const frames = [];
  const socket = { deviceId: 'device-1', readyState: 1, send: (data) => frames.push(JSON.parse(data)), close() {} };
  const broker = new WorkerBroker({ server: new EventEmitter(), hub,
    store: { listDevices: () => [{ id: 'device-1', staffId: 'staff-1', enabled: true, name: 'test' }] }, responder: {},
  });
  t.after(() => broker.close());
  broker.connections.set('device-1', { socket, staffId: 'staff-1' });
  const controller = new AbortController();
  const message = hub.receive(input());
  hub.registerTask(message.id, () => controller.abort());
  hub.cancelTask(message.id);
  const task = broker.dispatch(input({ abortSignal: controller.signal }), message);
  assert.equal(task.dispatched, false);
  assert.equal(task.reason, 'cancelled');
  assert.deepEqual(frames, []);
  assert.equal(broker.pending.size, 0);
  assert.equal(message.result, '任务已取消。');
});

test('execution timeout and restart are recorded distinctly from successful completion', { timeout: 5000 }, async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-task-status-'));
  const store = new ExecutionStore(directory);
  store.saveSettings({ enabled: true, allowedStaffIds: ['staff-1'], replyEnabled: false });
  t.after(() => { store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const hub = new MessageHub({ store });
  const engine = new ExecutionEngine({ store, agentRunner: async () => {
    throw Object.assign(new Error('Codex执行超时'), { code: 'AGENT_TIMEOUT' });
  } });
  const processor = createMessageProcessor({ hub, executionEngine: engine });
  const timedOut = await processor(input());
  assert.equal(timedOut.executionStatus, 'timed-out');
  assert.equal(hub.getActiveTaskCount(), 0);
  const interrupted = hub.receive(input());
  hub.registerTask(interrupted.id, () => {});
  const restarted = new MessageHub({ store });
  const recovered = restarted.list().find((message) => message.id === interrupted.id);
  assert.equal(recovered.executionStatus, 'interrupted');
  assert.equal(recovered.canCancel, false);
  assert.equal(restarted.cancellableTasks.size, 0);
});

test('Windows cancellation terminates the agent and its descendant process', { timeout: 10000, skip: process.platform !== 'win32' }, async (t) => {
  const child = spawn(process.execPath, ['-e', `
    const { spawn } = require('node:child_process');
    const descendant = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
    process.stdout.write(String(descendant.pid));
    setInterval(() => {}, 1000);
  `], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  t.after(() => { if (child.exitCode === null && !child.signalCode) terminateAgentProcessTree(child); });
  const descendantId = await new Promise((resolve, reject) => {
    child.stdout.once('data', (data) => resolve(Number(data.toString())));
    child.once('error', reject);
  });
  assert.ok(descendantId > 0);
  const closed = new Promise((resolve) => child.once('close', resolve));
  const clearForceTimer = terminateAgentProcessTree(child);
  await closed;
  clearForceTimer();
  await until(() => {
    try { process.kill(descendantId, 0); return false; } catch (error) { return error.code === 'ESRCH'; }
  });
  assert.throws(() => process.kill(child.pid, 0), { code: 'ESRCH' });
});
