'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DingTalkMediaStore, MAX_MEDIA_BYTES } = require('../src/dingtalk-media');

test('DingTalk media store resolves and saves a bounded image using the robot API token', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-media-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const requests = [];
  const imageBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]);
  const media = new DingTalkMediaStore(directory, {
    fetchImpl: async (url, options) => {
      requests.push({ url: String(url), options });
      if (String(url).endsWith('/v1.0/oauth2/accessToken')) {
        return new Response(JSON.stringify({ accessToken: 'token-value', expireIn: 7200 }), { status: 200 });
      }
      if (String(url).endsWith('/v1.0/robot/messageFiles/download')) {
        return new Response(JSON.stringify({ downloadUrl: 'https://media.example.test/file' }), { status: 200 });
      }
      return new Response(imageBytes, { status: 200, headers: { 'content-type': 'image/png' } });
    },
  });

  const [image] = await media.downloadImages([{ downloadCode: 'download-code', robotCode: 'robot-code' }], {
    clientId: 'app-key', clientSecret: 'app-secret',
  });
  assert.equal(image.mimeType, 'image/png');
  assert.equal(image.size, imageBytes.length);
  assert.deepEqual(fs.readFileSync(image.path), imageBytes);
  assert.equal(media.read(image.id).mimeType, 'image/png');
  assert.deepEqual(JSON.parse(requests[0].options.body), { appKey: 'app-key', appSecret: 'app-secret' });
  assert.equal(requests[1].options.headers['x-acs-dingtalk-access-token'], 'token-value');
  assert.deepEqual(JSON.parse(requests[1].options.body), { downloadCode: 'download-code', robotCode: 'robot-code' });
  assert.equal(media.prune([]), 1);
  assert.equal(media.read(image.id), null);
});

test('DingTalk media store rejects non-image download responses and unsafe URLs', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-media-reject-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  let unsafeUrl = false;
  const media = new DingTalkMediaStore(directory, {
    fetchImpl: async (url) => {
      if (String(url).endsWith('/v1.0/oauth2/accessToken')) return new Response(JSON.stringify({ accessToken: 'token', expireIn: 7200 }));
      if (String(url).endsWith('/v1.0/robot/messageFiles/download')) {
        return new Response(JSON.stringify({ downloadUrl: unsafeUrl ? 'http://media.example.test/file' : 'https://media.example.test/file' }));
      }
      return new Response('not an image', { headers: { 'content-type': 'text/plain' } });
    },
  });
  const credentials = { clientId: 'key', clientSecret: 'secret' };
  assert.match((await media.downloadImages([{ downloadCode: 'code', robotCode: 'robot' }], credentials))[0].error, /不支持的图片类型/);
  unsafeUrl = true;
  media.accessTokenExpiresAt = 0;
  assert.match((await media.downloadImages([{ downloadCode: 'code', robotCode: 'robot' }], credentials))[0].error, /不安全/);
  assert.equal(fs.readdirSync(media.directory).length, 0);
});

test('DingTalk media store includes DingTalk error code and request ID in download failures', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-media-diagnostics-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const media = new DingTalkMediaStore(directory, {
    fetchImpl: async (url) => String(url).endsWith('/v1.0/oauth2/accessToken')
      ? new Response(JSON.stringify({ accessToken: 'token', expireIn: 7200 }))
      : new Response(JSON.stringify({ code: 'InvalidRobotCode', message: 'robotCode is invalid', requestId: 'request-123' }), { status: 500 }),
  });

  const [image] = await media.downloadImages([{ downloadCode: 'code', robotCode: 'robot' }], {
    clientId: 'key', clientSecret: 'secret',
  });
  assert.match(image.error, /InvalidRobotCode/);
  assert.match(image.error, /robotCode is invalid/);
  assert.match(image.error, /request-123/);
});

test('DingTalk media store retries the configured app key and accepts images larger than 4 MB', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-media-large-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const imageBytes = Buffer.alloc(5 * 1024 * 1024, 0x41);
  const downloadRequests = [];
  const media = new DingTalkMediaStore(directory, {
    fetchImpl: async (url, options) => {
      if (String(url).endsWith('/v1.0/oauth2/accessToken')) {
        return new Response(JSON.stringify({ accessToken: 'token', expireIn: 7200 }));
      }
      if (String(url).endsWith('/v1.0/robot/messageFiles/download')) {
        downloadRequests.push(JSON.parse(options.body));
        if (downloadRequests.length === 1) {
          return new Response(JSON.stringify({ code: 'unknownError' }), { status: 500 });
        }
        return new Response(JSON.stringify({ downloadUrl: 'https://media.example.test/large-file' }));
      }
      return new Response(imageBytes, { headers: { 'content-type': 'image/png' } });
    },
  });

  const [image] = await media.downloadImages([{
    downloadCode: 'download-code', robotCode: 'event-robot-code', fallbackRobotCode: 'app-key',
  }], { clientId: 'app-key', clientSecret: 'app-secret' });
  assert.equal(image.size, imageBytes.length);
  assert.deepEqual(downloadRequests, [
    { downloadCode: 'download-code', robotCode: 'event-robot-code' },
    { downloadCode: 'download-code', robotCode: 'app-key' },
  ]);

  const transferred = media.saveTransferredImage({
    filename: image.filename, mimeType: image.mimeType, dataBase64: imageBytes.toString('base64'),
  });
  assert.equal(transferred.size, imageBytes.length);
});

test('DingTalk media store tries alternate code for one image without recording a failed attachment', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-media-alternate-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const requestedCodes = [];
  const media = new DingTalkMediaStore(directory, {
    fetchImpl: async (url, options) => {
      if (String(url).endsWith('/v1.0/oauth2/accessToken')) {
        return new Response(JSON.stringify({ accessToken: 'token', expireIn: 7200 }));
      }
      if (String(url).endsWith('/v1.0/robot/messageFiles/download')) {
        const { downloadCode } = JSON.parse(options.body);
        requestedCodes.push(downloadCode);
        return downloadCode === 'invalid-code'
          ? new Response(JSON.stringify({ code: 'unknownError' }), { status: 500 })
          : new Response(JSON.stringify({ downloadUrl: 'https://media.example.test/image' }));
      }
      return new Response(Buffer.from([0x89, 0x50, 0x4e, 0x47]), {
        headers: { 'content-type': 'image/png' },
      });
    },
  });

  const images = await media.downloadImages([{
    downloadCode: 'invalid-code', fallbackDownloadCode: 'valid-code', robotCode: 'robot-code',
  }], { clientId: 'app-key', clientSecret: 'app-secret' });
  assert.deepEqual(requestedCodes, ['invalid-code', 'valid-code']);
  assert.equal(images.length, 1);
  assert.equal(images[0].mimeType, 'image/png');
  assert.equal(images[0].error, undefined);
});

test('downloads files, audio and video with bounded storage, original names and persistent metadata', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-media-attachments-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const kinds = [['file', 'application/pdf', '../../材料.pdf'], ['audio', 'audio/ogg', '语音.ogg'], ['video', 'video/mp4', '视频.mp4']];
  let mimeType;
  let declaredLength = 0;
  const data = Buffer.from('media-data');
  const media = new DingTalkMediaStore(directory, {
    fetchImpl: async (url) => {
      if (String(url).endsWith('/v1.0/oauth2/accessToken')) return new Response(JSON.stringify({ accessToken: 'token' }));
      if (String(url).endsWith('/v1.0/robot/messageFiles/download')) return new Response(JSON.stringify({ downloadUrl: 'https://media.example.test/file' }));
      return new Response(data, { headers: { 'content-type': mimeType, 'content-length': declaredLength || data.length } });
    },
  });
  const credentials = { clientId: 'app-key', clientSecret: 'app-secret' };
  const saved = [];
  for (const [kind, mime, filename] of kinds) {
    mimeType = mime;
    const [item] = await media.downloadAttachments([{ kind, filename, downloadCode: 'code', robotCode: 'robot', transcription: kind === 'audio' ? '识别文字' : '' }], credentials);
    assert.equal(item.error, undefined);
    assert.deepEqual(fs.readFileSync(item.path), data);
    assert.equal(item.filename, filename.split('/').pop());
    assert.equal(item.mimeType, mime);
    assert.ok(item.path.startsWith(media.directory + path.sep));
    assert.equal(new DingTalkMediaStore(directory).read(item.id).filename, item.filename);
    saved.push(item);
    const transferred = media.saveTransferredAttachment({ ...item, dataBase64: data.toString('base64') });
    assert.equal(transferred.kind, kind);
    assert.notEqual(transferred.path, item.path);
    assert.deepEqual(fs.readFileSync(transferred.path), data);
  }
  assert.equal(saved[1].transcription, '识别文字');
  declaredLength = MAX_MEDIA_BYTES + 1;
  const [oversized] = await media.downloadAttachments([{ kind: 'file', filename: 'large.pdf', downloadCode: 'code', robotCode: 'robot' }], credentials);
  assert.match(oversized.error, /20 MB/);
  const [missing] = await media.downloadAttachments([{ kind: 'file' }], credentials);
  assert.match(missing.error, /缺少下载凭证/);
  media.prune(saved.map((item) => item.id));
  assert.equal(fs.readdirSync(media.directory).length, 6);
  for (const item of saved) assert.ok(media.read(item.id));
  media.prune([]);
  assert.equal(fs.readdirSync(media.directory).length, 0);
});

test('rejects streamed attachments over the remaining message budget and caches tokens by client', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-media-limit-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const tokenClients = [];
  const media = new DingTalkMediaStore(directory, {
    fetchImpl: async (url, options) => {
      if (String(url).endsWith('/v1.0/oauth2/accessToken')) {
        tokenClients.push(JSON.parse(options.body).appKey);
        return new Response(JSON.stringify({ accessToken: 'token' }));
      }
      if (String(url).endsWith('/v1.0/robot/messageFiles/download')) return new Response(JSON.stringify({ downloadUrl: 'https://media.example.test/file' }));
      return new Response(Buffer.from('12345'), { headers: { 'content-type': 'application/octet-stream' } });
    },
  });
  for (const clientId of ['first', 'second']) {
    const [result] = await media.downloadAttachments([{ kind: 'file', downloadCode: 'code', robotCode: 'robot' }], { clientId, clientSecret: 'secret' }, { maxTotalBytes: 4 });
    assert.match(result.error, /20 MB/);
  }
  assert.deepEqual(tokenClients, ['first', 'second']);
  assert.equal(fs.readdirSync(media.directory).length, 0);
});
