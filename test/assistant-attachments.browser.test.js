'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright-core');
const { ConfigStore } = require('../src/config-store');
const { createApp } = require('./helpers/create-app');

const executable = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/chromium',
].find(fs.existsSync);

test('assistant uploads picker, dropped and pasted files, enforces limits and keeps Markdown previews narrower', { skip: !executable, timeout: 120000 }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-attachment-ui-'));
  const contents = new Map([
    ['按钮文件.txt', Buffer.from('通过附件按钮添加\n中文')],
    ['拖拽文档.md', Buffer.from('# 拖拽文档\n\n原始内容')],
    ['dropped.json', Buffer.from('{"original":true}')],
    ['粘贴文档.txt', Buffer.from('复制的文件\r\n内容')],
    ['clipboard.png', Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aotkAAAAASUVORK5CYII=', 'base64')],
  ]);
  for (const [name, bytes] of contents) fs.writeFileSync(path.join(directory, name), bytes);
  const app = createApp({ store: new ConfigStore(path.join(directory, 'state')),
    listener: { client: null, async start() {}, async stop() {} }, agentRunner: async () => ({ output: '已收到附件' }) });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ headless: true, executablePath: executable });
  t.after(async () => {
    await browser.close(); app.terminal.close(); await app.workerClient?.stop(); app.server.closeAllConnections();
    await new Promise(resolve => app.server.close(resolve)); app.automation.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${app.server.address().port}/#assistant`);
  const count = value => page.waitForFunction(expected => document.querySelectorAll('.assistant-pending-attachment').length === expected, value);
  await page.locator('#assistant-file-input').setInputFiles(path.join(directory, '按钮文件.txt'));
  await count(1);
  await page.locator('#assistant-input').fill('保留当前草稿');
  for (const [eventType, names] of [['drop', ['拖拽文档.md', 'dropped.json']], ['paste', ['粘贴文档.txt', 'clipboard.png']]]) {
    await page.evaluate(() => {
      const source = document.createElement('input'); source.type = 'file'; source.multiple = true;
      source.id = 'transfer-source'; source.hidden = true; document.body.append(source);
    });
    await page.locator('#transfer-source').setInputFiles(names.map(name => path.join(directory, name)));
    const prevented = await page.evaluate(type => {
      const source = document.getElementById('transfer-source');
      const transfer = new DataTransfer(); for (const file of source.files) transfer.items.add(file);
      const event = type === 'drop' ? new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer })
        : new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: transfer });
      document.getElementById(type === 'drop' ? 'assistant-form' : 'assistant-input').dispatchEvent(event);
      transfer.items.clear(); source.remove();
      return event.defaultPrevented;
    }, eventType);
    assert.equal(prevented, true);
    await count(eventType === 'drop' ? 3 : 5);
  }
  assert.equal(await page.locator('#assistant-input').inputValue(), '保留当前草稿');
  assert.doesNotMatch(await page.locator('#assistant-status').textContent(), /Failed to fetch|失败/);
  const attachments = [...app.assistantAttachments.items.values()];
  assert.equal(attachments.length, 5);
  for (const attachment of attachments) assert.deepEqual(fs.readFileSync(attachment.path), contents.get(attachment.filename));

  const previewDialog = page.locator('#assistant-file-preview-dialog');
  await page.locator('.assistant-pending-attachment').filter({ hasText: '拖拽文档.md' }).locator('a').click();
  await page.locator('.assistant-markdown-preview h1').waitFor();
  assert.equal(await page.locator('.assistant-markdown-preview h1').textContent(), '拖拽文档');
  await page.locator('#assistant-file-preview-close').click();
  await page.locator('.assistant-pending-attachment').filter({ hasText: '按钮文件.txt' }).locator('a').click();
  await page.locator('.assistant-attachment-text').waitFor();
  assert.equal(await page.locator('.assistant-attachment-text').textContent(), contents.get('按钮文件.txt').toString());
  await page.locator('#assistant-file-preview-close').click();
  await page.locator('.assistant-pending-attachment').filter({ hasText: 'clipboard.png' }).locator('a').click();
  await page.waitForFunction(() => document.querySelector('#assistant-file-preview-body img')?.naturalWidth === 1);
  await page.locator('#assistant-file-preview-close').click();

  // File-only clipboard data is supported even when items is missing.
  await page.locator('.assistant-pending-attachment button').last().click(); await count(4);
  await page.evaluate(() => {
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', { value: { files: [new File(['文件列表内容'], 'files-only.txt')], items: [] } });
    document.getElementById('assistant-input').dispatchEvent(event);
  });
  await count(5);
  assert.ok([...app.assistantAttachments.items.values()].some(item => item.filename === 'files-only.txt'));

  await page.locator('.assistant-pending-attachment').filter({ hasText: 'files-only.txt' }).locator('button').click(); await count(4);
  const videoBytes = Buffer.from('0000ftypmp420000video-data');
  const videoPath = path.join(directory, 'clip.mp4'); fs.writeFileSync(videoPath, videoBytes);
  await page.locator('#assistant-file-input').setInputFiles(videoPath); await count(5);
  const popupPromise = page.waitForEvent('popup');
  await page.locator('.assistant-pending-attachment').filter({ hasText: 'clip.mp4' }).locator('a').click();
  const popup = await popupPromise; await popup.waitForURL(/\/api\/assistant\/attachments\/.*preview=1/);
  assert.equal(await previewDialog.evaluate(dialog => dialog.open), false); await popup.close();
  const video = [...app.assistantAttachments.items.values()].find(item => item.filename === 'clip.mp4');
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const videoUrl = `${base}/api/assistant/attachments/${video.id}?preview=1&chatId=${video.chatId}`;
  const range = await fetch(videoUrl, { headers: { Range: 'bytes=0-3' } });
  assert.equal(range.status, 206); assert.match(range.headers.get('content-type'), /video\/mp4/);
  assert.deepEqual(Buffer.from(await range.arrayBuffer()), videoBytes.subarray(0, 4));
  assert.equal((await fetch(videoUrl.replace(video.chatId, 'another-chat-123456'))).status, 404);
  const more = Array.from({ length: 16 }, (_, index) => ({
    name: `extra-${index}.txt`, mimeType: 'text/plain', buffer: Buffer.from('extra'),
  }));
  await page.locator('#assistant-file-input').setInputFiles(more);
  await count(20);
  assert.equal(await page.locator('#assistant-attach').isDisabled(), true);
  assert.match(await page.locator('#assistant-status').textContent(), /最多添加 20 个附件/);
  const ids = [...app.assistantAttachments.items.keys()];
  assert.equal(app.assistantAttachments.resolveMany(ids, video.chatId).length, 20);
  assert.throws(() => app.assistantAttachments.resolveMany([...ids, 'extra'], video.chatId), /最多添加 20 个附件/);
  await page.locator('#assistant-send').click();
  await page.locator('.assistant-message.pending').waitFor({ state: 'hidden' });
  assert.equal(await page.locator('.assistant-message-attachment').count(), 20);
  await page.locator('.assistant-message-attachment').filter({ hasText: '拖拽文档.md' }).click();
  await page.locator('.assistant-markdown-preview h1').waitFor();
  await page.locator('#assistant-file-preview-close').click();

  const chatId = attachments[0].chatId;
  const zipPath = path.join(directory, 'archive.zip'); fs.writeFileSync(zipPath, Buffer.alloc(1024 * 1024, 0x80));
  await page.locator('#assistant-file-input').setInputFiles(zipPath); await count(1);
  const archive = [...app.assistantAttachments.items.values()].find(item => item.filename === 'archive.zip');
  const archiveResponse = await fetch(`${base}/api/assistant/attachments/${archive.id}?preview=1&chatId=${chatId}`);
  assert.equal(archiveResponse.status, 415);
  assert.match((await archiveResponse.json()).error, /不支持预览/);
  const downloadPromise = page.waitForEvent('download');
  await page.locator('.assistant-pending-attachment').filter({ hasText: 'archive.zip' }).locator('a').click();
  const download = await downloadPromise; assert.equal(download.suggestedFilename(), 'archive.zip'); await download.cancel();
  assert.equal(await previewDialog.evaluate(dialog => dialog.open), false);
  const file = app.assistantGeneratedFiles.register(chatId, { path: path.join(directory, '拖拽文档.md'), mimeType: 'text/markdown' });
  await page.evaluate(({ file, chatId }) => openAssistantGeneratedPreview(file, chatId), { file, chatId });
  await page.locator('.assistant-markdown-preview h1').waitFor();
  const dialog = page.locator('#assistant-file-preview-dialog');
  const bounds = await dialog.boundingBox();
  assert.ok(Math.abs(bounds.width - 1200) < 1);
  assert.ok(Math.abs(bounds.height - (1080 - 48)) < 1);
  await page.setViewportSize({ width: 390, height: 844 });
  const small = await dialog.boundingBox();
  assert.ok(small.x >= 0 && small.x + small.width <= 390);
  assert.ok(small.y >= 0 && small.y + small.height <= 844);
  await page.locator('#assistant-file-preview-close').click();
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.locator('.assistant-pending-attachment button').click();
  await count(0);

  const limit = 50 * 1024 * 1024;
  const largeFile = path.join(directory, 'large.log');
  fs.writeFileSync(largeFile, '');
  fs.truncateSync(largeFile, limit + 1);
  await page.locator('#assistant-file-input').setInputFiles(largeFile);
  await page.waitForFunction(() => document.querySelector('#assistant-status').textContent.includes('large.log 超过 50 MB'));
  await count(0);
  fs.truncateSync(largeFile, limit);
  await page.locator('#assistant-file-input').setInputFiles([largeFile, zipPath]);
  await count(1);
  assert.match(await page.locator('#assistant-status').textContent(), /附件合计不能超过 50 MB/);
  const large = [...app.assistantAttachments.items.values()].find(item => item.filename === 'large.log');
  assert.equal(app.assistantAttachments.resolveMany([large.id], chatId)[0].size, limit);
  assert.throws(() => app.assistantAttachments.resolveMany([large.id, attachments[0].id], chatId), /总大小不能超过 50 MB/);
  assert.deepEqual(errors, []);
});
