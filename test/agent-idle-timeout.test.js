'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { runAgent } = require('../src/agent-runner');
const { WorkerBroker } = require('../src/worker-broker');

function fakeAgent(t, source) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-idle-'));
  const script = path.join(directory, 'fake-agent.js');
  fs.writeFileSync(script, `#!/usr/bin/env node\n${source}`);
  fs.chmodSync(script, 0o755);
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(directory, 'claude.cmd'), 'SET "_prog=node"\r\n"%_prog%" "%dp0%\\fake-agent.js" %*\r\n');
  } else {
    fs.copyFileSync(script, path.join(directory, 'claude'));
    fs.chmodSync(path.join(directory, 'claude'), 0o755);
  }
  const originalPath = process.env.PATH;
  process.env.PATH = `${directory}${path.delimiter}${originalPath || ''}`;
  t.after(() => {
    process.env.PATH = originalPath;
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return { agent: 'claude', prompt: 'test', cwd: directory, mcpContext: { directory }, timeoutMs: 500, progressIntervalMs: 50 };
}

test('scheduled Claude permission denial with a text result fails the task',async t=>{
  const options=fakeAgent(t, `console.log(JSON.stringify({type:'result',result:'请批准',permission_denials:[{tool_name:'Bash'}]}))`);
  await assert.rejects(runAgent({...options,timeoutMs:6000,scheduled:true}),/定时任务工具授权失败.*Bash/);
});

for (const stream of ['stdout', 'stderr']) {
  test(`CLI ${stream} activity extends execution beyond the initial timeout`, async (t) => {
    const options = fakeAgent(t, `
      const timer = setInterval(() => process.${stream}.write('working\\n'), 80);
      setTimeout(() => { clearInterval(timer); process.stdout.write('done\\n'); }, 1200);
    `);
    let activity = 0;
    const result = await runAgent({ ...options, onActivity: () => activity++ });
    assert.match(result.output, /done/);
    assert.ok(activity > 5);
  });
}

test('CLI periodic running reminders do not prevent an idle timeout', async (t) => {
  const options = fakeAgent(t, 'setInterval(() => {}, 1000);');
  let reminders = 0;
  await assert.rejects(runAgent({ ...options, onProgress: () => reminders++ }), error =>
    error.code === 'AGENT_TIMEOUT' && /没有活动/.test(error.message));
  assert.ok(reminders > 1);
});

test('manual cancellation still stops a CLI that keeps producing output', async (t) => {
  const options = fakeAgent(t, "setInterval(() => process.stdout.write('working\\n'), 80);");
  const controller = new AbortController();
  await assert.rejects(runAgent({ ...options, signal: controller.signal, onActivity: () => controller.abort() }), /任务已取消/);
});

function brokerFixture(t) {
  const server = new EventEmitter();
  const socket = new EventEmitter();
  socket.readyState = 1;
  socket.send = () => {};
  socket.close = () => {};
  const hub = {
    cancellableTasks: new Map(), registerTask() {}, updateTaskProgress() {},
    updateReply() {}, setExecutionStatus() {}, cancelTask() {},
  };
  const broker = new WorkerBroker({ server, hub, timeoutMs: 300, responder: {}, store: {
    listDevices: () => [{ id: 'device-123', enabled: true, staffId: 'staff' }],
    touchDevice() {},
  } });
  broker.handleConnection(socket);
  socket.deviceId = 'device-123';
  broker.connections.set(socket.deviceId, { socket });
  const message = { id: 'message-1' };
  const { taskId } = broker.dispatch({ senderStaffId: 'staff' }, message);
  t.after(() => broker.close());
  return { broker, socket, taskId, message };
}

test('central waiting time follows real worker output and tool activity', async (t) => {
  const { broker, socket, taskId, message } = brokerFixture(t);
  for (let i = 0; i < 6; i++) {
    await delay(80);
    if (i % 2) broker.receiveStream(socket, { taskId, delta: 'working' });
    else socket.emit('message', Buffer.from(JSON.stringify({ type: 'progress', taskId, activity: true })));
    assert.ok(broker.pending.has(taskId));
  }
  await delay(380);
  assert.equal(broker.pending.has(taskId), false);
  assert.match(message.result, /没有活动/);
});

test('connection heartbeats and synthetic progress do not keep central tasks alive', async (t) => {
  const { broker, socket, taskId } = brokerFixture(t);
  for (let i = 0; i < 5; i++) {
    await delay(80);
    socket.emit('message', Buffer.from(JSON.stringify({ type: 'heartbeat' })));
    socket.emit('message', Buffer.from(JSON.stringify({ type: 'progress', taskId, text: '仍在运行' })));
    broker.receiveStream({ deviceId: 'another-device' }, { taskId, delta: 'unrelated' });
  }
  assert.equal(broker.pending.has(taskId), false);
});

test('late worker output does not extend manual cancellation confirmation', (t) => {
  const { broker, socket, taskId } = brokerFixture(t);
  broker.cancelTask(taskId);
  let refreshed = false;
  broker.pending.get(taskId).timer.refresh = () => { refreshed = true; };
  broker.receiveStream(socket, { taskId, delta: 'late output' });
  socket.emit('message', Buffer.from(JSON.stringify({ type: 'progress', taskId, activity: true })));
  assert.equal(refreshed, false);
});
