'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { extractImageDownloadCodes, extractMediaDownloadCodes, extractQuotedText, extractText, MessageHub } = require('../src/message-hub');
const { ExecutionStore } = require('../src/execution-store');

test('extractText reads plain text and rich text messages', () => {
  assert.equal(extractText({ text: { content: ' hello ' } }), 'hello');
  assert.equal(extractText({ content: [{ text: 'first' }, { text: 'second' }] }), 'first second');
  assert.equal(extractText({ content: { richText: [{ text: 'quoted text' }, { text: 'current request' }] } }), 'quoted text current request');
  assert.deepEqual(extractImageDownloadCodes({ content: { richText: [
    { type: 'picture', pictureDownloadCode: 'pic-code' }, { type: 'text', text: 'caption' },
  ] } }), [{ downloadCode: 'pic-code' }]);
  assert.deepEqual(extractImageDownloadCodes({
    msgtype: 'picture', content: { downloadCode: 'root-content-code' },
  }), [{ downloadCode: 'root-content-code' }]);
  assert.deepEqual(extractImageDownloadCodes({
    msgtype: 'picture', content: { downloadCode: 'current-code', pictureDownloadCode: 'legacy-code' },
  }), [{ downloadCode: 'current-code', fallbackDownloadCode: 'legacy-code' }]);
  assert.deepEqual(extractImageDownloadCodes({ content: { richText: [
    { type: 'picture', pictureDownloadCode: 'preferred-code', downloadCode: 'alternate-code' },
  ] } }), [{ downloadCode: 'alternate-code', fallbackDownloadCode: 'preferred-code' }]);
  assert.deepEqual(extractImageDownloadCodes({ content: [
    { type: 'image', downloadCode: 'first-code' },
    { type: 'picture', pictureDownloadCode: 'second-code' },
  ] }), [{ downloadCode: 'first-code' }, { downloadCode: 'second-code' }]);
  assert.equal(extractText({ text: { content: '' } }), '');
  assert.equal(extractText(null), '');
  assert.equal(extractQuotedText({ quote: { text: { content: ' quoted text ' } } }), 'quoted text');
  assert.equal(extractQuotedText({ content: [{ type: 'quote', quote: { content: 'quoted block' } }] }), 'quoted block');
  assert.equal(extractQuotedText({ content: [{ type: 'quote', text: 'quote block text' }] }), 'quote block text');
  assert.equal(extractQuotedText({ data: { reply: { msgContent: 'nested quote' } } }), 'nested quote');
  assert.equal(extractQuotedText({ text: { isReplyMsg: true, repliedMsg: { content: { text: 'actual DingTalk quote' } } } }), 'actual DingTalk quote');
});

test('message hub records a message and notifies subscribers', () => {
  const hub = new MessageHub();
  const received = [];
  hub.subscribe((message) => received.push(message));
  const message = hub.receive({ text: 'ping', quotedText: 'earlier message', source: 'web-test', senderStaffId: 'staff-123' });

  assert.equal(hub.list()[0], message);
  assert.equal(received[0], message);
  assert.equal(message.text, 'ping');
  assert.equal(message.senderStaffId, 'staff-123');
  assert.equal(message.quotedText, 'earlier message');
  const withImage = hub.receive({
    text: '请查看图片', source: 'dingtalk',
    imageAttachments: [{ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', filename: 'image.png', mimeType: 'image/png', size: 20, path: '/private/image.png' }],
  });
  assert.equal(withImage.imageAttachments[0].mimeType, 'image/png');
  assert.match(message.result, /尚未配置可执行能力/);
});

test('extracts direct-message files, audio recognition and video without treating quoted media as input', () => {
  for (const kind of ['file', 'audio', 'video']) {
    const payload = {
      msgtype: kind, conversationType: '1',
      content: JSON.stringify({ downloadCode: 'media-code', fileName: '材料.pdf', duration: 1200, recognition: '请检查材料' }),
    };
    const [media] = extractMediaDownloadCodes(payload);
    assert.equal(media.kind, kind);
    assert.equal(media.downloadCode, 'media-code');
    assert.equal(media.filename, '材料.pdf');
    assert.equal(media.duration, 1200);
    assert.equal(media.transcription, kind === 'audio' ? '请检查材料' : undefined);
    assert.deepEqual(extractMediaDownloadCodes({ ...payload, conversationType: '2' }), []);
  }
  assert.deepEqual(extractMediaDownloadCodes({
    conversationType: '1', msgtype: 'text', text: { content: '引用', repliedMsg: { type: 'file', downloadCode: 'quoted-code' } },
  }), []);
  assert.equal(extractMediaDownloadCodes({ conversationType: '1', msgtype: 'file', content: {} })[0].downloadCode, '');
});

test('persists received media metadata and error records without storing download credentials', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-media-message-'));
  const store = new ExecutionStore(directory);
  t.after(() => { store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const hub = new MessageHub({ store });
  hub.receive({
    text: '材料', source: 'dingtalk', mediaAttachments: [
      { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', kind: 'file', filename: '材料.pdf', mimeType: 'application/pdf', size: 20, path: '/local/test.pdf', downloadCode: 'secret-code' },
      { kind: 'audio', transcription: '你好', error: '下载失败', downloadCode: 'secret-code' },
    ],
  });
  const messages = new MessageHub({ store }).list();
  assert.equal(messages[0].mediaAttachments[0].filename, '材料.pdf');
  assert.equal(messages[0].mediaAttachments[1].transcription, '你好');
  assert.equal(messages[0].mediaAttachments[1].error, '下载失败');
  assert.doesNotMatch(JSON.stringify(messages), /secret-code/);
  const central = new MessageHub({ store, scope: 'central' });
  central.receive({ text: '中央语音', source: 'dingtalk', mediaAttachments: [{ id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', kind: 'audio' }] });
  assert.equal(hub.mediaIds().length, 2);
  hub.clear();
  assert.deepEqual(hub.mediaIds(), ['bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb']);
});

test('message hub expands a robot reply title using the matching local result', () => {
  const hub = new MessageHub();
  const prior = hub.receive({ text: '上一条请求', source: 'dingtalk', conversation: 'conversation-1' });
  prior.result = '此前机器人完整回复正文。\n\n已回复钉钉会话。';
  hub.setExecutionStatus(prior.id, 'completed');
  const quotedAt = Date.now() + 1000;
  const followUp = hub.receive({
    text: '收藏这条内容', quotedText: '机器人执行结果', source: 'dingtalk',
    conversation: 'conversation-1', isReplyMsg: true, quotedSenderId: 'bot-1',
    chatbotUserId: 'bot-1', quotedAt,
  });

  assert.equal(followUp.quotedText, '此前机器人完整回复正文。');
});

test('message hub persists the latest 1000 messages per service scope and supports clearing', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-message-store-'));
  let store = new ExecutionStore(directory);
  t.after(() => {
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const clientHub = new MessageHub({ store, scope: 'client' });
  const centralHub = new MessageHub({ store, scope: 'central' });
  centralHub.receive({ text: 'central-only', source: 'dingtalk' });
  for (let index = 0; index < 1001; index += 1) {
    clientHub.receive({ text: `client-${index}`, source: 'dingtalk' });
  }
  const running = clientHub.receive({ text: 'running', source: 'dingtalk' });
  clientHub.setExecutionStatus(running.id, 'running');

  store.close();
  store = new ExecutionStore(directory);
  const restoredClient = new MessageHub({ store, scope: 'client' });
  const restoredCentral = new MessageHub({ store, scope: 'central' });
  assert.equal(restoredClient.list().length, 1000);
  assert.equal(restoredClient.list()[0].text, 'running');
  assert.equal(restoredClient.list().some((message) => message.text === 'client-0'), false);
  assert.equal(restoredClient.list().some((message) => message.text === 'client-2'), true);
  assert.equal(restoredClient.list().find((message) => message.text === 'running').executionStatus, 'interrupted');
  assert.deepEqual(restoredCentral.list().map((message) => message.text), ['central-only']);

  restoredClient.clear();
  assert.deepEqual(restoredClient.list(), []);
  assert.deepEqual(store.listMessages('client'), []);
  assert.deepEqual(restoredCentral.list().map((message) => message.text), ['central-only']);
});

test('startup fixes stale reply indicators from persisted successful results and preserves unknown delivery failures', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-reply-recovery-'));
  const store = new ExecutionStore(directory);
  t.after(() => { store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const hub = new MessageHub({ store });
  for (const result of [
    '你好。\n\n已更新钉钉 AI 卡片。',
    '任务已取消。\n\n已更新钉钉 AI 卡片。',
    '截图\n\n已更新钉钉 AI 卡片，并发送 1 张图片。',
    '你好\n\n已回复钉钉会话。',
    '回答\n\nAI 卡片更新失败，已改用普通回复：card failed',
  ]) {
    const message = hub.receive({ source: 'dingtalk', text: '你好' });
    message.result = result;
    hub.updateReply(message.id, 'sending', '旧错误');
    hub.setExecutionStatus(message.id, 'completed');
  }
  const unknown = hub.receive({ source: 'dingtalk', text: '没有发送凭据' });
  unknown.result = '执行完成';
  hub.updateReply(unknown.id, 'pending');
  hub.setExecutionStatus(unknown.id, 'completed');
  const restored = new MessageHub({ store });
  assert.equal(restored.list().filter((message) => message.replyStatus === 'sent').length, 5);
  assert.equal(restored.list().find((message) => message.id === unknown.id).replyStatus, 'failed');
  for (const message of restored.list()) {
    assert.equal(message.executionStatus, 'completed');
    assert.ok(!['pending', 'sending'].includes(message.replyStatus));
    if (message.replyStatus === 'sent') assert.equal(message.replyError, '');
  }
  assert.deepEqual(new MessageHub({ store }).list(), restored.list());
});
