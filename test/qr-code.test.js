'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ConfigStore } = require('../src/config-store');
const { ExecutionStore } = require('../src/execution-store');
const { createApp } = require('./helpers/create-app');
const { normalizeQrCodeContent, normalizeQrCodeItem, generateQrCodeDataUrl } = require('../src/qr-code');

test('QR code content validation preserves input and applies a byte limit', () => {
  assert.equal(normalizeQrCodeContent('https://example.com/a?b=1'), 'https://example.com/a?b=1');
  assert.throws(() => normalizeQrCodeContent('   '), /请输入/);
  assert.throws(() => normalizeQrCodeContent('你'.repeat(700)), /2,000 字节/);
});

test('QR code generator returns a PNG data URL', async () => {
  const imageDataUrl = await generateQrCodeDataUrl('本地智能助手二维码验证');
  assert.match(imageDataUrl, /^data:image\/png;base64,/);
  assert.ok(imageDataUrl.length > 500);
});

test('QR code item validation supports editable titles and empty saved content', () => {
  assert.deepEqual(normalizeQrCodeItem({ title: '  访客网络 ', content: '' }), {
    title: '访客网络', content: '',
  });
  assert.throws(() => normalizeQrCodeItem({ title: '', content: 'data' }), /二维码标题/);
  assert.throws(() => normalizeQrCodeItem({ title: '测试', content: '你'.repeat(700) }), /2,000 字节/);
});

test('QR code item API creates, updates, lists, deletes, and persists local data', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-qr-codes-'));
  let appClosed = false;
  let reopened;
  const app = createApp({
    store: new ConfigStore(directory),
    listener: { client: null, async start() {}, async stop() {} },
  });
  t.after(async () => {
    if (!appClosed) {
      if (app.server.listening) await new Promise((resolve) => app.server.close(resolve));
      app.terminal.close();
      app.automation.close();
    }
    reopened?.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const post = (body) => fetch(`${base}/api/qrcode-items`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });

  assert.equal((await post({ title: '', content: '' })).status, 400);
  const createdResponse = await post({ title: '二维码 1', content: 'https://example.com/first' });
  assert.equal(createdResponse.status, 200);
  const created = (await createdResponse.json()).item;
  assert.ok(created.id);
  assert.equal(created.title, '二维码 1');

  const updatedResponse = await post({ id: created.id, title: '访客网络', content: 'wifi-password' });
  assert.equal(updatedResponse.status, 200);
  assert.equal((await updatedResponse.json()).item.title, '访客网络');
  const listed = await (await fetch(`${base}/api/qrcode-items`)).json();
  assert.deepEqual(listed.items.map(({ title, content }) => ({ title, content })), [
    { title: '访客网络', content: 'wifi-password' },
  ]);

  await new Promise((resolve) => app.server.close(resolve));
  app.terminal.close();
  app.automation.close();
  appClosed = true;
  reopened = new ExecutionStore(directory);
  assert.equal(reopened.db.pragma('user_version', { simple: true }), require('../src/database-schema').SCHEMA_VERSION);
  assert.equal(reopened.listQrCodes()[0].title, '访客网络');
  assert.equal(reopened.deleteQrCode(created.id), true);
  assert.deepEqual(reopened.listQrCodes(), []);
  reopened.close();
  reopened = null;
});
