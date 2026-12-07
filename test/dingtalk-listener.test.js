'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { DingTalkListener } = require('../src/dingtalk-listener');
const { DingTalkMediaStore } = require('../src/dingtalk-media');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

class FakeClient extends EventEmitter {
  constructor(options) {
    super();
    this.options = options;
    this.callbacks = new Map();
    this.connected = false;
    this.connectCalls = 0;
    this.disconnectCalls = 0;
  }

  registerCallbackListener(topic, callback) { this.callbacks.set(topic, callback); return this; }
  callbackFor(topic) { return this.callbacks.get(topic); }
  socketCallBackResponse() {}

  async connect() {
    this.connectCalls += 1;
    this.connected = true;
  }

  disconnect() {
    this.disconnectCalls += 1;
    this.connected = false;
  }
}

test('DingTalk listener enables heartbeat and does not reconnect during normal watchdog checks', async (t) => {
  let now = 1_000;
  let client;
  const listener = new DingTalkListener({
    onMessage() {},
    clientFactory: (options) => { client = new FakeClient(options); return client; },
    now: () => now,
  });
  t.after(() => listener.stop());

  await listener.start({ clientId: 'app-key', clientSecret: 'app-secret' });
  assert.equal(client.options.keepAlive, true);
  assert.equal(client.connectCalls, 1);

  now += 10_000;
  await listener.checkConnectionHealth();
  now += 10_000;
  await listener.checkConnectionHealth();

  assert.equal(client.connectCalls, 1);
  assert.equal(client.disconnectCalls, 0);
});

test('DingTalk listener rebuilds the Stream connection after a system-sleep timer gap', async (t) => {
  let now = 1_000;
  let client;
  const statuses = [];
  const listener = new DingTalkListener({
    onMessage() {},
    onStatus: (status) => statuses.push(status),
    clientFactory: (options) => { client = new FakeClient(options); return client; },
    now: () => now,
  });
  t.after(() => listener.stop());

  await listener.start({ clientId: 'app-key', clientSecret: 'app-secret' });
  now += 60_000;
  await listener.checkConnectionHealth();

  assert.equal(client.disconnectCalls, 1);
  assert.equal(client.connectCalls, 2);
  assert.equal(listener.connected, true);
  assert.deepEqual(statuses.at(-1), { connected: true, error: '' });
});

test('DingTalk listener retries wake recovery after an in-flight connection settles', async (t) => {
  let now = 1_000;
  let client;
  const listener = new DingTalkListener({
    onMessage() {},
    clientFactory: (options) => { client = new FakeClient(options); return client; },
    now: () => now,
  });
  t.after(() => listener.stop());

  await listener.start({ clientId: 'app-key', clientSecret: 'app-secret' });
  client.isConnecting = true;
  now += 60_000;
  await listener.checkConnectionHealth();
  assert.equal(client.disconnectCalls, 0);

  client.isConnecting = false;
  now += 10_000;
  await listener.checkConnectionHealth();
  assert.equal(client.disconnectCalls, 1);
  assert.equal(client.connectCalls, 2);
});

test('DingTalk listener extracts picture content and falls back to the configured app key as robot code', async (t) => {
  let client;
  let downloaded;
  let received;
  const listener = new DingTalkListener({
    onMessage: (message) => { received = message; },
    clientFactory: (options) => { client = new FakeClient(options); return client; },
    mediaStore: {
      async downloadImages(images, credentials) {
        downloaded = { images, credentials };
        return [{ error: 'test download failure' }];
      },
    },
  });
  t.after(() => listener.stop());

  await listener.start({ clientId: 'app-key', clientSecret: 'app-secret' });
  await client.callbackFor('/v1.0/im/bot/messages/get')({
    data: JSON.stringify({
      msgtype: 'picture',
      content: { downloadCode: 'picture-code' },
      senderNick: '测试用户',
      conversationId: 'cid-test-group',
      conversationType: '2',
      conversationTitle: '研发协作群',
    }),
    headers: {},
  });

  assert.equal(downloaded.images[0].robotCode, 'app-key');
  assert.equal(downloaded.images[0].fallbackRobotCode, '');
  assert.deepEqual(downloaded.credentials, { clientId: 'app-key', clientSecret: 'app-secret' });
  assert.equal(received.imageAttachments[0].error, 'test download failure');
  assert.equal(received.conversationTitle, '研发协作群');
});

test('DingTalk listener accepts compatible group-name callback fields', async (t) => {
  let client;
  const received = [];
  const listener = new DingTalkListener({
    onMessage: (message) => { received.push(message); },
    clientFactory: (options) => { client = new FakeClient(options); return client; },
  });
  t.after(() => listener.stop());

  await listener.start({ clientId: 'app-key', clientSecret: 'app-secret' });
  await client.callbackFor('/v1.0/im/bot/messages/get')({
    data: JSON.stringify({ text: { content: '第一条' }, conversationName: '兼容群名称' }),
    headers: {},
  });
  await client.callbackFor('/v1.0/im/bot/messages/get')({
    data: JSON.stringify({ text: { content: '第二条' }, groupName: '旧版群名称' }),
    headers: {},
  });

  assert.equal(received[0].conversationTitle, '兼容群名称');
  assert.equal(received[1].conversationTitle, '旧版群名称');
});

test('DingTalk listener blocks non-image attachments before downloading or invoking an agent', async (t) => {
  let client;
  let acks = 0;
  const rejected = [];
  const messages = [];
  const listener = new DingTalkListener({
    onMessage: message => messages.push(message),
    onAttachmentRejected: input => { assert.ok(acks > 0); rejected.push(input); },
    mediaStore: {
      async downloadAttachments() { assert.fail('blocked attachments must not be downloaded'); },
      async downloadImages() { return [{ path: '/test/image.png', size: 1 }]; },
    },
    clientFactory: options => {
      client = new FakeClient(options);
      client.socketCallBackResponse = () => { acks += 1; };
      return client;
    },
  });
  t.after(() => listener.stop());
  assert.equal(listener.allowAttachments, false);
  await listener.start({ clientId: 'app-key', clientSecret: 'app-secret' });
  const callback = client.callbackFor('/v1.0/im/bot/messages/get');
  for (const [index, kind] of ['file', 'audio', 'voice', 'video'].entries()) {
    const event = { headers: { messageId: `blocked-${kind}` }, data: JSON.stringify({
      msgtype: kind, conversationType: index % 2 ? '2' : '1', sessionWebhook: 'https://oapi.dingtalk.com/test',
      content: { downloadCode: 'blocked-code', recognition: 'private-transcription', fileName: 'private-file' },
    }) };
    await callback(event);
    assert.equal(listener.getRecentReceipts()[0].stage, 'blocked');
    await callback(event);
  }
  assert.equal(rejected.length, 4, 'redelivery must not repeat the rejection reply');
  assert.equal(messages.length, 0);
  assert.equal(acks, 8);
  assert.deepEqual(rejected[0], { sessionWebhook: 'https://oapi.dingtalk.com/test' });
  await callback({ headers: {}, data: JSON.stringify({ msgtype: 'picture', content: { downloadCode: 'image-code' } }) });
  await callback({ headers: {}, data: JSON.stringify({ msgtype: 'text', text: { content: '普通文字' } }) });
  assert.equal(messages.length, 2);
  assert.equal(messages[0].imageAttachments[0].path, '/test/image.png');
  assert.equal(messages[1].text, '普通文字');
});

test('DingTalk listener acknowledges before downloading direct media and forwards recognition and errors', async (t) => {
  let client;
  const received = [];
  const downloads = [];
  let acks = 0;
  const listener = new DingTalkListener({
    onMessage: (message) => { received.push(message); },
    clientFactory: (options) => { client = new FakeClient(options); client.socketCallBackResponse = () => { acks += 1; }; return client; },
    mediaStore: {
      async downloadAttachments(items, credentials) {
        assert.ok(acks > 0);
        assert.equal(credentials.clientId, 'app-key');
        downloads.push(items);
        return items.map((item) => ({ kind: item.kind, filename: item.filename, transcription: item.transcription, error: '下载失败' }));
      },
    },
  });
  listener.allowAttachments = true; // Exercise reception for a future release with the switch enabled.
  t.after(() => listener.stop());
  await listener.start({ clientId: 'app-key', clientSecret: 'app-secret' });
  const callback = client.callbackFor('/v1.0/im/bot/messages/get');
  for (const kind of ['audio', 'file', 'video']) {
    const event = {
      data: JSON.stringify({ msgId: `msg-${kind}`, msgtype: kind, conversationType: '1', content: { downloadCode: 'code', fileName: '测试', recognition: kind === 'audio' ? '查询时间' : '' } }),
      headers: { messageId: `header-${kind}` },
    };
    await callback(event);
    await callback(event); // Stream redelivery is acknowledged without running the task twice.
  }
  assert.equal(received.length, 3);
  assert.equal(downloads.length, 3);
  assert.equal(acks, 6);
  assert.equal(received[0].text, '查询时间');
  assert.equal(received[1].text, '请处理我发送的文件');
  assert.equal(received[2].text, '请处理我发送的视频');
  assert.equal(received[0].mediaAttachments[0].error, '下载失败');
  assert.equal(downloads[0][0].robotCode, 'app-key');
  await callback({ data: JSON.stringify({ msgtype: 'file', conversationType: '2', content: { downloadCode: 'unsupported' } }), headers: {} });
  assert.equal(received.length, 3);
});

test('receives and persists a streamed 16 MiB log file and reports its reception stage without credentials', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-large-log-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  let client;
  let received;
  let finishDownload;
  const downloadStarted = new Promise((resolve) => { finishDownload = resolve; });
  let resumeDownload;
  const downloadAllowed = new Promise((resolve) => { resumeDownload = resolve; });
  const chunk = Buffer.alloc(1024 * 1024, 'L');
  const mediaStore = new DingTalkMediaStore(directory, { fetchImpl: async (url) => {
    if (String(url).endsWith('/v1.0/oauth2/accessToken')) return new Response(JSON.stringify({ accessToken: 'private-token' }));
    if (String(url).endsWith('/v1.0/robot/messageFiles/download')) return new Response(JSON.stringify({ downloadUrl: 'https://media.example.test/private-download' }));
    finishDownload();
    await downloadAllowed;
    let count = 0;
    return new Response(new ReadableStream({ pull(controller) {
      if (count++ < 16) controller.enqueue(chunk); else controller.close();
    } }), { headers: { 'content-type': 'application/octet-stream', 'content-length': 16 * chunk.length } });
  } });
  const listener = new DingTalkListener({
    onMessage: (message) => { received = message; }, mediaStore,
    clientFactory: (options) => { client = new FakeClient(options); return client; },
  });
  listener.allowAttachments = true; // Keep coverage for the disabled download implementation.
  t.after(() => listener.stop());
  await listener.start({ clientId: 'app-key', clientSecret: 'private-secret' });
  const processing = client.callbackFor('/v1.0/im/bot/messages/get')({
    data: JSON.stringify({ msgtype: 'file', conversationType: '1', content: {
      fileName: 'bulktransit_20261126.xlog.log', fileSize: 16 * chunk.length, downloadCode: 'private-download-code',
    } }), headers: { messageId: 'large-log' },
  });
  await downloadStarted;
  assert.equal(listener.getRecentReceipts()[0].stage, 'downloading');
  resumeDownload();
  await processing;
  const item = received.mediaAttachments[0];
  assert.equal(item.filename, 'bulktransit_20261126.xlog.log');
  assert.equal(item.size, 16 * chunk.length);
  assert.equal(fs.statSync(item.path).size, 16 * chunk.length);
  assert.equal(fs.readFileSync(item.path).equals(Buffer.alloc(16 * chunk.length, 'L')), true);
  assert.equal(mediaStore.read(item.id).filename, item.filename);
  const receipts = listener.getRecentReceipts();
  assert.equal(receipts[0].stage, 'forwarded');
  assert.doesNotMatch(JSON.stringify(receipts), /private-download-code|private-token|private-secret|private-download/);
});

test('reception diagnostics retain ignored callback shapes and bound their history', async (t) => {
  let client;
  const listener = new DingTalkListener({ onMessage() {}, clientFactory: (options) => { client = new FakeClient(options); return client; } });
  t.after(() => listener.stop());
  await listener.start({ clientId: 'app-key', clientSecret: 'secret' });
  const callback = client.callbackFor('/v1.0/im/bot/messages/get');
  for (let i = 0; i < 35; i++) await callback({ data: JSON.stringify({ msgtype: 'unsupported', content: { fileName: 'log.log', customField: 'private-content' } }), headers: {} });
  const receipts = listener.getRecentReceipts();
  assert.equal(receipts.length, 30);
  assert.equal(receipts[0].stage, 'ignored');
  assert.deepEqual(receipts[0].contentKeys, ['fileName', 'customField']);
  assert.doesNotMatch(JSON.stringify(receipts), /private-content/);
});

test('DingTalk listener forwards AI card cancel callbacks', async (t) => {
  let client;
  const actions = [];
  const listener = new DingTalkListener({
    onMessage() {},
    onCardAction: (action) => { actions.push(action); },
    clientFactory: (options) => { client = new FakeClient(options); return client; },
  });
  t.after(() => listener.stop());

  await listener.start({ clientId: 'app-key', clientSecret: 'app-secret' });
  await client.callbackFor('/v1.0/card/instances/callback')({
    data: JSON.stringify({
      outTrackId: 'card-task-1',
      userId: 'user-1',
      content: JSON.stringify({
        cardPrivateData: { params: { action: 'cancel' } },
      }),
    }),
    headers: {},
  });

  assert.deepEqual(actions, [{
    action: 'cancel', actionCandidates: ['cancel'], outTrackId: 'card-task-1', userId: 'user-1',
  }]);
});

test('DingTalk listener accepts card cancel fields returned in alternate callback shapes', async (t) => {
  let client;
  const actions = [];
  const listener = new DingTalkListener({
    onMessage() {},
    onCardAction: (action) => { actions.push(action); },
    clientFactory: (options) => { client = new FakeClient(options); return client; },
  });
  t.after(() => listener.stop());

  await listener.start({ clientId: 'app-key', clientSecret: 'app-secret' });
  await client.callbackFor('/v1.0/card/instances/callback')({
    data: JSON.stringify({
      content: {
        outTrackId: 'card-task-2',
        cardPrivateData: { actionIds: ['cancel'], params: JSON.stringify({ reason: 'user-request' }) },
      },
    }),
    headers: {},
  });
  await client.callbackFor('/v1.0/card/instances/callback')({
    data: JSON.stringify({ outTrackId: 'card-task-3', actionId: 'stop' }),
    headers: {},
  });
  await client.callbackFor('/v1.0/card/instances/callback')({
    data: JSON.stringify({ outTrackId: 'card-task-4', actionId: 'confirm' }),
    headers: {},
  });

  assert.deepEqual(actions, [
    { action: 'cancel', actionCandidates: ['cancel'], outTrackId: 'card-task-2', userId: '' },
    { action: 'stop', actionCandidates: ['stop'], outTrackId: 'card-task-3', userId: '' },
    { action: '', actionCandidates: ['confirm'], outTrackId: 'card-task-4', userId: '' },
  ]);
});
