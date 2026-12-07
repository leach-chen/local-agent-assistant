'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ConfigStore } = require('../src/config-store');
const { createApp } = require('./helpers/create-app');

test('generated assistant files can be added to their chat as pending attachments', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-generated-attachment-'));
  const filePath = path.join(directory, 'result.md');
  fs.writeFileSync(filePath, '# Generated document\n');
  const app = createApp({ store: new ConfigStore(directory), listener: { client: null, async start() {}, async stop() {} },
    agentRunner: async () => ({ output: 'ok', sessionId: '' }) });
  const chatId = 'assistant-generated-chat-123456';
  const file = app.assistantGeneratedFiles.register(chatId, { path: filePath, mimeType: 'text/markdown' });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    app.terminal.close(); await app.workerClient?.stop(); app.server.closeAllConnections(); await new Promise(resolve => app.server.close(resolve));
    app.automation.close(); fs.rmSync(directory, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const attached = await fetch(`${base}/api/assistant/generated-files/${file.id}/attach?chatId=${chatId}`, { method: 'POST' });
  assert.equal(attached.status, 200);
  const { attachment } = await attached.json();
  assert.equal(attachment.filename, 'result.md');
  assert.equal(fs.readFileSync(app.assistantAttachments.read(attachment.id).path, 'utf8'), '# Generated document\n');
  const wrongChat = await fetch(`${base}/api/assistant/generated-files/${file.id}/attach?chatId=assistant-other-chat-123456`, { method: 'POST' });
  assert.equal(wrongChat.status, 404);
});

test('requests to send content as an attachment receive file delivery guidance and downloadable files in JSON and streaming replies', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-generated-reply-'));
  const filePath = path.join(directory, '内容.md');
  const content = '# 本地智能助手\n\n这是用户要求交付的内容。\n';
  const app = createApp({ store: new ConfigStore(directory), listener: { client: null, async start() {}, async stop() {} },
    agentRunner: async options => {
      for (const prompt of [options.providerMode === 'api' ? options.systemPrompt : options.prompt]) {
        assert.match(prompt, /不需要调用外部聊天平台的上传或发送接口/);
        assert.match(prompt, /默认生成 Markdown/);
        assert.match(prompt, /生成文档、附件、文件、报告等交付物/);
        assert.match(prompt, /无需再询问格式/);
        assert.match(prompt, /按用户指定的格式处理/);
        assert.match(prompt, /完整绝对路径/);
      }
      fs.writeFileSync(filePath, content);
      return { output: `已生成：[内容.md](${filePath})`, sessionId: '' };
    } });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    app.terminal.close(); await app.workerClient?.stop(); app.server.closeAllConnections();
    await new Promise(resolve => app.server.close(resolve));
    app.automation.close(); fs.rmSync(directory, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const chatId = 'assistant-file-delivery-123456';
  const requests = [
    ['local', 'application/json', '把这些内容生成附件发我'],
    ['local', 'text/event-stream', '生成一个文档发我'],
    ['api', 'application/json', '把上面的内容生成文件'],
    ['api', 'text/event-stream', '生成一份报告发给我'],
  ];
  for (const [agentMode, accept, text] of requests) {
    app.automation.saveSettings({ agentMode, apiProtocol: 'openai', apiModel: 'test-model', apiKey: 'test-key' });
    const response = await fetch(`${base}/api/assistant/chat`, { method: 'POST',
      headers: { 'content-type': 'application/json', accept },
      body: JSON.stringify({ chatId, text }) });
    assert.equal(response.status, 200);
    const reply = accept === 'application/json' ? await response.json()
      : JSON.parse((await response.text()).split('\n\n').find(block => block.startsWith('event: done')).split('\ndata: ')[1]);
    assert.equal(reply.generatedFiles.length, 1);
    const file = reply.generatedFiles[0];
    assert.equal(file.filename, '内容.md');
    const download = await fetch(`${base}/api/assistant/generated-files/${file.id}?chatId=${chatId}&download=1`);
    assert.equal(download.status, 200);
    assert.match(download.headers.get('content-disposition'), /attachment/);
    assert.equal(await download.text(), content);
  }
});
