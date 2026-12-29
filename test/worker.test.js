'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { ConfigStore } = require('../src/config-store');
const { ExecutionStore } = require('../src/execution-store');
const { ExecutionEngine } = require('../src/execution-engine');
const { WorkerClient, workerEndpoint } = require('../src/worker-client');
const { createApp, validLocalRequest } = require('../src/server');
const { MessageHub } = require('../src/message-hub');
const { DingTalkMediaStore } = require('../src/dingtalk-media');

async function waitFor(predicate, timeoutMs = 2000) {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error('condition was not reached');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test('worker URL accepts HTTP service addresses and targets the worker websocket path', () => {
  assert.equal(workerEndpoint('http://192.168.1.5:3210'), 'ws://192.168.1.5:3210/worker');
  assert.equal(workerEndpoint('https://agent.example/worker'), 'wss://agent.example/worker');
  assert.throws(() => workerEndpoint('file:///tmp/worker'), /HTTP\(S\) 或 WS\(S\)/);
});

test('central dispatches by staff ID and replies to DingTalk through the original session', async (t) => {
  const centralDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-central-'));
  const workerDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-worker-'));
  const workerStore = new ExecutionStore(workerDirectory);
  workerStore.saveSettings({ enabled: true, replyEnabled: true });
  workerStore.save('rules', {
    name: '环境信息', enabled: true, matchMode: 'exact', triggers: ['查看本机环境'],
    action: { type: 'local', capability: 'system.info' },
  });
  let workerPrompt = '';
  const workerEngine = new ExecutionEngine({
    store: workerStore,
    now: () => new Date('2026-01-02T03:04:05Z'),
    agentRunner: async ({ prompt, onOutput }) => {
      workerPrompt = prompt;
      onOutput?.('正在整理');
      return { output: '我是超级中转助手。', sessionId: 'central-identity-session' };
    },
  });
  const workerHub = new MessageHub();
  let resolveReply;
  const replyPromise = new Promise((resolve) => { resolveReply = resolve; });
  const sent = [];
  const cardUpdates = [];
  let secondWorker;
  const app = createApp({
    mode: 'central',
    store: new ConfigStore(centralDirectory),
    responder: {
      async replyMarkdown(...args) { sent.push(args); resolveReply(); },
      async createAiCard() { return { outTrackId: 'central-card', contentKey: 'content' }; },
      async updateAiCard(...args) { cardUpdates.push(args); },
    },
    listener: { client: null, async start() {}, async stop() {} },
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    workerClient.stop();
    secondWorker?.stop();
    app.workerBroker.close();
    await new Promise((resolve) => app.server.close(resolve));
    workerStore.close();
    app.automation.close();
    fs.rmSync(centralDirectory, { recursive: true, force: true });
    fs.rmSync(workerDirectory, { recursive: true, force: true });
  });
  const port = app.server.address().port;
  const workerClient = new WorkerClient({
    config: {
      deviceId: randomUUID(),
      centralUrl: `ws://127.0.0.1:${port}`,
      staffId: 'staff-001',
      name: '测试工作电脑',
    },
    executionEngine: workerEngine,
    hub: workerHub,
    reconnectMs: 100,
  });
  const connected = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('worker did not connect')), 2000);
    workerClient.onStatus = (state) => {
      if (!state.connected) return;
      clearTimeout(timeout);
      resolve();
    };
  });
  await workerClient.start();
  await connected;

  const devices = await (await fetch(`http://127.0.0.1:${port}/api/devices`)).json();
  assert.equal(devices.devices.length, 1);
  assert.equal(devices.devices[0].staffId, 'staff-001');
  assert.equal(devices.devices[0].enabled, true);
  assert.equal(devices.devices[0].online, true);
  assert.equal(validLocalRequest({ headers: { host: `192.168.1.5:${port}`, origin: `http://192.168.1.5:${port}` } }, true), true);

  await app.handleMessage({
    text: '查看本机环境',
    source: 'dingtalk',
    sender: '测试用户',
    senderStaffId: 'staff-001',
    conversation: 'conversation-1',
    conversationType: '1',
    sessionWebhook: 'https://oapi.dingtalk.com/robot/send?access_token=private',
    sessionWebhookExpiredTime: Date.now() + 60000,
  });
  await replyPromise;
  await waitFor(() => app.hub.list()[0]?.replyStatus === 'sent');
  assert.equal(sent.length, 1);
  assert.equal(sent[0][0], 'https://oapi.dingtalk.com/robot/send?access_token=private');
  assert.match(sent[0][1], /Node.js/);
  assert.equal(sent[0][2], '本机执行结果');
  const message = app.hub.list()[0];
  assert.equal(message.replyStatus, 'sent');
  assert.match(message.result, /操作系统/);
  assert.equal(workerHub.list().length, 1);
  assert.equal(workerHub.list()[0].source, 'dingtalk');
  assert.equal(workerHub.list()[0].senderStaffId, 'staff-001');
  assert.match(workerHub.list()[0].result, /操作系统/);

  app.automation.saveSettings({ aiCardEnabled: true, aiCardTemplateId: 'template-central', aiCardContentKey: 'content' });
  await app.handleMessage({
    text: '介绍下你自己和具备什么能力', source: 'dingtalk', sender: '测试用户', senderStaffId: 'staff-001',
    conversation: 'conversation-intro', conversationType: '2', conversationTitle: '中央服务测试群',
    sessionWebhook: 'https://oapi.dingtalk.com/robot/send?access_token=private',
    sessionWebhookExpiredTime: Date.now() + 60000,
  });
  await waitFor(() => cardUpdates.some(([, , options]) => options.isFinalize));
  assert.ok(cardUpdates.some(([, content, options]) => content === '正在整理' && !options.isFinalize));
  assert.equal(cardUpdates.at(-1)[2].isFinalize, true);
  assert.match(workerPrompt, /运行端：中央服务器/);
  assert.match(workerPrompt, /机器人名称：超级中转助手/);
  assert.match(workerPrompt, /不得用 Claude、Codex 等底层工具能力代替项目能力/);
  assert.equal(
    workerStore.listScopedAgentSessions('client').find((item) => item.conversation === 'conversation-intro').conversationTitle,
    '中央服务测试群',
  );

  workerStore.save('rules', {
    name: '测试失效工作流', enabled: true, matchMode: 'exact', triggers: ['测试规则失败'],
    action: { type: 'workflow', workflowId: randomUUID() },
  });
  await app.handleMessage({
    text: '测试规则失败', source: 'dingtalk', senderStaffId: 'staff-001',
    conversation: 'failed-rule', conversationType: '1',
    sessionWebhook: 'https://oapi.dingtalk.com/robot/send?access_token=expired',
    sessionWebhookExpiredTime: Date.now() - 1000,
  });
  await waitFor(() => cardUpdates.some(([, text, frame]) => frame.isFinalize && text.includes('测试失效工作流')));
  assert.match(cardUpdates.at(-1)[1], /规则引用的工作流不存在或未启用/);
  assert.equal(app.hub.list()[0].executionStatus, 'failed');
  assert.equal(sent.length, 1);

  app.automation.saveSettings({ aiCardEnabled: false });
  workerStore.saveSettings({ replyEnabled: false });
  workerStore.save('rules', {
    name: '固定欢迎', enabled: true, matchMode: 'exact', triggers: ['固定欢迎'],
    action: { type: 'reply', text: '欢迎使用中央机器人服务。' },
  });
  await app.handleMessage({
    text: '固定欢迎', source: 'dingtalk', sender: '测试用户', senderStaffId: 'staff-001',
    conversation: 'conversation-reply', conversationType: '1',
    sessionWebhook: 'https://oapi.dingtalk.com/robot/send?access_token=private',
    sessionWebhookExpiredTime: Date.now() + 60000,
  });
  await waitFor(() => sent.length === 2);
  assert.equal(sent[1][1], '欢迎使用中央机器人服务。');
  assert.match(app.hub.list()[0].result, /欢迎使用中央机器人服务/);

  secondWorker = new WorkerClient({
    config: { deviceId: randomUUID(), centralUrl: `ws://127.0.0.1:${port}`, staffId: 'staff-001', name: '另一台电脑' },
    executionEngine: workerEngine,
    reconnectMs: 100,
  });
  const secondConnected = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('second worker did not connect')), 2000);
    secondWorker.onStatus = (state) => {
      if (!state.connected) return;
      clearTimeout(timeout);
      resolve();
    };
  });
  await secondWorker.start();
  await secondConnected;
  app.automation.saveSettings({ aiCardEnabled: true, aiCardTemplateId: 'template-central', aiCardContentKey: 'content' });
  await app.handleMessage({
    text: '查看本机环境', source: 'dingtalk', sender: '测试用户', senderStaffId: 'staff-001',
    conversation: 'conversation-2', conversationType: '1',
    sessionWebhook: 'https://oapi.dingtalk.com/robot/send?access_token=private',
    sessionWebhookExpiredTime: Date.now() + 60000,
  });
  assert.match(app.hub.list()[0].result, /匹配到多台在线设备/);
  assert.equal(sent.length, 2);
  assert.equal(cardUpdates.at(-1)[2].isFinalize, true);
  assert.equal(cardUpdates.at(-1)[2].isError, true);

  const disabled = await fetch(`http://127.0.0.1:${port}/api/devices/${devices.devices[0].id}/enabled`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: false }),
  });
  assert.equal(disabled.status, 200);
  assert.equal(app.automation.getDevice(devices.devices[0].id).enabled, false);
});

test('central executes its own rule and replies when the matching worker is offline', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-central-fallback-'));
  const sent = [];
  const app = createApp({
    mode: 'central',
    store: new ConfigStore(directory),
    responder: {
      async replyMarkdown(...args) { sent.push(args); },
    },
    listener: { client: null, async start() {}, async stop() {} },
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    app.workerBroker.close();
    await new Promise((resolve) => app.server.close(resolve));
    app.automation.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  app.automation.saveSettings({
    enabled: true,
    allowedStaffIds: ['staff-002'],
    fallbackEnabled: false,
    replyEnabled: true,
  });
  app.automation.save('rules', {
    name: '中央时间', enabled: true, matchMode: 'exact', triggers: ['查中央时间'],
    action: { type: 'local', capability: 'system.info' },
  });
  const response = await app.handleMessage({
    text: '查中央时间',
    source: 'dingtalk',
    sender: '离线执行器用户',
    senderStaffId: 'staff-002',
    conversation: 'central-chat',
    conversationType: '1',
    sessionWebhook: 'https://oapi.dingtalk.com/robot/send?access_token=private',
    sessionWebhookExpiredTime: Date.now() + 60000,
  });

  assert.match(response.result, /操作系统/);
  assert.match(response.result, /已回复钉钉会话/);
  assert.equal(response.executionStatus, 'completed');
  assert.equal(sent.length, 1);
  assert.match(sent[0][1], /操作系统/);
  assert.equal(sent[0][0], 'https://oapi.dingtalk.com/robot/send?access_token=private');
});

test('central mode transfers worker-created images and sends them through the central robot', async (t) => {
  const centralDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-central-image-'));
  const workerDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-worker-image-'));
  const imagePath = path.join(workerDirectory, 'worker-screen.png');
  fs.writeFileSync(imagePath, Buffer.from('worker-image'));
  const workerStore = new ExecutionStore(workerDirectory);
  workerStore.saveSettings({ enabled: true, replyEnabled: true });
  const workerEngine = new ExecutionEngine({
    store: workerStore,
    agentRunner: async () => ({ output: `执行截图：${imagePath}`, sessionId: '' }),
  });
  const imageReplies = [];
  const app = createApp({
    mode: 'central',
    store: new ConfigStore(centralDirectory),
    responder: {
      async replyMarkdown() {},
      async replyImages(...args) { imageReplies.push(args); },
    },
    listener: { client: null, async start() {}, async stop() {} },
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const workerClient = new WorkerClient({
    config: {
      deviceId: randomUUID(), centralUrl: `ws://127.0.0.1:${app.server.address().port}`,
      staffId: 'staff-image', name: '图片执行器',
    },
    executionEngine: workerEngine,
    reconnectMs: 100,
  });
  t.after(async () => {
    await workerClient.stop();
    app.workerBroker.close();
    await new Promise((resolve) => app.server.close(resolve));
    workerStore.close();
    app.automation.close();
    fs.rmSync(centralDirectory, { recursive: true, force: true });
    fs.rmSync(workerDirectory, { recursive: true, force: true });
  });
  const connected = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('worker did not connect')), 2000);
    workerClient.onStatus = (state) => {
      if (!state.connected) return;
      clearTimeout(timeout);
      resolve();
    };
  });
  await workerClient.start();
  await connected;

  await app.handleMessage({
    text: '生成截图', source: 'dingtalk', sender: '测试用户', senderStaffId: 'staff-image',
    conversation: 'cid-image-group', conversationType: '2', robotCode: 'ding-central-robot',
    sessionWebhook: 'https://oapi.dingtalk.com/robot/send?access_token=private',
    sessionWebhookExpiredTime: Date.now() + 60_000,
  });
  await waitFor(() => imageReplies.length === 1);

  assert.equal(imageReplies[0][0].conversation, 'cid-image-group');
  assert.equal(imageReplies[0][0].robotCode, 'ding-central-robot');
  assert.equal(imageReplies[0][1][0].filename, 'worker-screen.png');
  assert.deepEqual(imageReplies[0][1][0].bytes, fs.readFileSync(imagePath));
  assert.doesNotMatch(app.hub.list()[0].result, /worker-screen\.png/);
  assert.match(app.hub.list()[0].result, /已发送 1 张图片/);
});

test('central mode transfers received files, audio and video to worker-local paths and retains them across messages', async (t) => {
  const centralDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-central-media-'));
  const workerDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-worker-media-'));
  const store = new ExecutionStore(workerDirectory);
  store.saveSettings({ enabled: true, allowedStaffIds: ['staff-media'], replyEnabled: true });
  const received = [];
  const engine = new ExecutionEngine({ store, agentRunner: async (options) => {
    received.push(options);
    return { output: '附件已处理', sessionId: '' };
  } });
  const replies = [];
  const app = createApp({ mode: 'central', store: new ConfigStore(centralDirectory), responder: { async replyMarkdown(...args) { replies.push(args); } }, listener: { client: null, async start() {}, async stop() {} } });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const hub = new MessageHub({ store });
  const client = new WorkerClient({
    config: { deviceId: randomUUID(), centralUrl: `http://127.0.0.1:${app.server.address().port}`, staffId: 'staff-media', name: '附件执行器' },
    executionEngine: engine, hub, mediaStore: new DingTalkMediaStore(workerDirectory),
  });
  t.after(async () => {
    await client.stop();
    app.workerBroker.close();
    await new Promise((resolve) => app.server.close(resolve));
    app.terminal.close();
    app.automation.close();
    store.close();
    fs.rmSync(centralDirectory, { recursive: true, force: true });
    fs.rmSync(workerDirectory, { recursive: true, force: true });
  });
  await client.start();
  await waitFor(() => client.state.connected);
  const workerPaths = [];
  for (const [index, kind] of ['file', 'audio', 'video'].entries()) {
    const bytes = Buffer.from(`test-${kind}`);
    const media = app.mediaStore.saveMedia({ kind, filename: `${kind}.bin`, mimeType: 'application/octet-stream', transcription: kind === 'audio' ? '语音文字' : '', bytes });
    await app.handleMessage({
      text: '处理附件', source: 'dingtalk', senderStaffId: 'staff-media', conversation: `media-${kind}`, conversationType: '1',
      mediaAttachments: [media], sessionWebhook: 'https://oapi.dingtalk.com/robot/send?access_token=private', sessionWebhookExpiredTime: Date.now() + 60_000,
    });
    await waitFor(() => replies.length === index + 1);
    const transferred = received[index].attachments[0];
    assert.equal(transferred.kind, kind);
    assert.equal(transferred.filename, media.filename);
    assert.notEqual(transferred.path, media.path);
    assert.ok(transferred.path.startsWith(workerDirectory + path.sep));
    assert.deepEqual(fs.readFileSync(transferred.path), bytes);
    assert.ok(received[index].prompt.includes(transferred.path));
    assert.equal(hub.list()[0].mediaAttachments[0].path, transferred.path);
    assert.equal(transferred.transcription, kind === 'audio' ? '语音文字' : undefined);
    workerPaths.push(transferred.path);
  }
  for (const filePath of workerPaths) assert.ok(fs.existsSync(filePath));
  assert.equal(new MessageHub({ store }).list()[0].mediaAttachments[0].kind, 'video');
});

test('worker web configuration validates profile and persists it without requiring CLI flags', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-worker-config-'));
  const app = createApp({ mode: 'worker', store: new ConfigStore(directory) });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await app.workerClient?.stop();
    await new Promise((resolve) => app.server.close(resolve));
    app.automation.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const invalid = await fetch(`${base}/api/worker/config`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ centralUrl: 'file:///tmp/no', staffId: 'staff-1', name: '工作电脑' }),
  });
  assert.equal(invalid.status, 400);

  const saved = await fetch(`${base}/api/worker/config`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ centralUrl: 'http://127.0.0.1:1', staffId: 'staff-1', name: '工作电脑' }),
  });
  assert.equal(saved.status, 200);
  const status = await (await fetch(`${base}/api/status`)).json();
  assert.equal(status.mode, 'worker');
  assert.equal(status.configured, true);
  assert.equal(status.worker.staffId, 'staff-1');
  assert.equal(status.worker.centralUrl, 'http://127.0.0.1:1');
  assert.ok(fs.existsSync(path.join(directory, 'config', 'worker.json')));
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(directory, 'config', 'worker.json')).mode & 0o777, 0o600);
});

test('worker client can switch to direct DingTalk credentials and send to a recent conversation', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-worker-direct-'));
  const { DingTalkSessions } = require('../src/dingtalk-sessions');
  const sessions = new DingTalkSessions();
  const webhook = 'https://oapi.dingtalk.com/robot/send?access_token=direct-worker-test';
  sessions.remember({
    conversation: 'direct-conversation',
    conversationType: '1',
    sessionWebhook: webhook,
    sessionWebhookExpiredTime: Date.now() + 60000,
    sender: '测试用户',
    senderStaffId: 'staff-001',
  });
  const listener = {
    client: null,
    async start() { this.client = { connected: true }; },
    async stop() { this.client = null; },
  };
  const sent = [];
  const app = createApp({
    mode: 'worker',
    store: new ConfigStore(directory),
    sessions,
    listener,
    responder: {
      async reply(url, text) { sent.push({ url, type: 'text', text }); },
      async replyMarkdown(url, text, title) { sent.push({ url, type: 'markdown', text, title }); },
    },
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await app.workerClient?.stop();
    await new Promise((resolve) => app.server.close(resolve));
    app.automation.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const missingStaffId = await fetch(`${base}/api/credentials`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ clientId: 'direct-app', clientSecret: 'secret-value' }),
  });
  assert.equal(missingStaffId.status, 400);

  const switchMode = await fetch(`${base}/api/worker/mode`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ connectionMode: 'direct' }),
  });
  assert.equal(switchMode.status, 200);

  const credentials = await fetch(`${base}/api/credentials`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ clientId: 'direct-app', clientSecret: 'secret-value', staffId: 'staff-001' }),
  });
  assert.equal(credentials.status, 200);
  const status = await (await fetch(`${base}/api/status`)).json();
  assert.equal(status.mode, 'worker');
  assert.equal(status.connectionMode, 'direct');
  assert.equal(status.connected, true);
  assert.equal(status.clientId, 'direct-app');
  assert.equal(app.store.read().clientSecret, 'secret-value');
  assert.equal(app.workerConfig.directStaffId, 'staff-001');

  app.automation.saveSettings({ enabled: true });
  app.automation.save('rules', {
    name: '环境信息', enabled: true, matchMode: 'exact', triggers: ['查看本机环境'],
    action: { type: 'local', capability: 'system.info' },
  });
  const unauthorized = await app.handleMessage({
    text: '查看本机环境', source: 'dingtalk', sender: '其他用户', senderStaffId: 'staff-002',
  });
  assert.match(unauthorized.result, /不在允许名单/);
  const authorized = await app.handleMessage({
    text: '查看本机环境', source: 'dingtalk', sender: '授权用户', senderStaffId: 'staff-001',
  });
  assert.match(authorized.result, /操作系统/);

  const allowAll = await fetch(`${base}/api/credentials`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ clientId: 'direct-app', clientSecret: '', directAccessMode: 'all' }),
  });
  assert.equal(allowAll.status, 200);
  const allStatus = await (await fetch(`${base}/api/status`)).json();
  assert.equal(allStatus.worker.directAccessMode, 'all');
  assert.equal(allStatus.worker.directStaffId, '');
  assert.equal(JSON.parse(fs.readFileSync(path.join(directory, 'config', 'worker.json'), 'utf8')).directAccessMode, 'all');

  const workflow = app.automation.save('workflows', {
    name: '所有人工作流', enabled: true, steps: [{ type: 'local', capability: 'system.info' }],
  });
  app.automation.save('rules', {
    name: '工作流入口', enabled: true, matchMode: 'exact', triggers: ['执行工作流'],
    action: { type: 'workflow', workflowId: workflow.id },
  });
  const anySender = await app.handleMessage({
    text: '查看本机环境', source: 'dingtalk', sender: '其他用户', senderStaffId: 'staff-002',
  });
  assert.match(anySender.result, /操作系统/);
  const senderWithoutStaffId = await app.handleMessage({
    text: '执行工作流', source: 'dingtalk', sender: '无工号用户',
  });
  assert.match(senderWithoutStaffId.result, /步骤 1：操作系统/);

  const conversations = await (await fetch(`${base}/api/conversations`)).json();
  assert.equal(conversations.conversations[0].conversation, 'direct-conversation');
  const send = await fetch(`${base}/api/send-message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ conversation: 'direct-conversation', text: '**直连发送**', markdown: true }),
  });
  assert.equal(send.status, 200);
  assert.deepEqual(sent[0], { url: webhook, type: 'markdown', text: '**直连发送**', title: '网页发送' });
  assert.equal(JSON.parse(fs.readFileSync(path.join(directory, 'config', 'worker.json'), 'utf8')).connectionMode, 'direct');
});
