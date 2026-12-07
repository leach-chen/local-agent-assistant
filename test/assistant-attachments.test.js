'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  AssistantAttachmentStore,
  MAX_ATTACHMENT_BYTES,
} = require('../src/assistant-attachments');

test('assistant attachment store persists bounded files per chat and removes them with the chat', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-attachments-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const chatId = 'assistant-chat-12345678';
  const store = new AssistantAttachmentStore(directory);
  const image = store.save({
    chatId,
    filename: '截图.png',
    mimeType: 'image/png',
    bytes: Buffer.from('image-content'),
  });
  const document = store.save({
    chatId,
    filename: 'notes.md',
    mimeType: 'text/markdown',
    bytes: Buffer.from('# Notes'),
  });
  const json = store.save({
    chatId,
    filename: 'config.json',
    mimeType: 'application/json',
    bytes: Buffer.from('{"enabled":true}'),
  });
  assert.equal(image.previewable, true);
  assert.equal(document.previewable, false);
  assert.equal(fs.existsSync(store.read(json.id).path), true);
  assert.notEqual(store.read(json.id).path, path.join(store.directory, `${json.id}.json`));
  assert.deepEqual(store.resolveMany([image.id, document.id, json.id], chatId).map((item) => item.filename), ['截图.png', 'notes.md', 'config.json']);

  const reopened = new AssistantAttachmentStore(directory);
  assert.equal(reopened.read(image.id).filename, '截图.png');
  assert.equal(reopened.removeChat(chatId), 3);
  assert.equal(reopened.read(image.id), null);
});

test('assistant attachment store rejects unsafe, oversized, and cross-chat files', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-attachment-limits-'));
  try {
    const store = new AssistantAttachmentStore(directory);
    assert.throws(() => store.save({
      chatId: 'assistant-chat-12345678', filename: 'run.exe', mimeType: 'application/octet-stream', bytes: Buffer.from('x'),
    }), /不支持上传/);
    assert.throws(() => store.save({
      chatId: 'assistant-chat-12345678', filename: 'large.txt', mimeType: 'text/plain', bytes: Buffer.alloc(MAX_ATTACHMENT_BYTES + 1),
    }), /10 MB/);
    const item = store.save({
      chatId: 'assistant-chat-12345678', filename: 'safe.txt', mimeType: 'text/plain', bytes: Buffer.from('safe'),
    });
    assert.throws(() => store.resolveMany([item.id], 'assistant-chat-87654321'), /不属于当前对话/);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('assistant attachment store removes expired and orphaned data files during startup', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-attachment-cleanup-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const now = Date.now();
  const store = new AssistantAttachmentStore(directory, { now: () => now });
  const item = store.save({
    chatId: 'assistant-chat-12345678', filename: 'expired.txt', mimeType: 'text/plain', bytes: Buffer.from('old'),
  });
  const stored = store.read(item.id);
  const orphanName = '11111111-1111-4111-8111-111111111111.txt';
  fs.writeFileSync(path.join(store.directory, orphanName), 'orphan');

  const reopened = new AssistantAttachmentStore(directory, { now: () => now + (8 * 24 * 60 * 60 * 1000) });
  assert.equal(reopened.read(item.id), null);
  assert.equal(fs.existsSync(stored.path), false);
  assert.equal(fs.existsSync(path.join(store.directory, orphanName)), false);
});
