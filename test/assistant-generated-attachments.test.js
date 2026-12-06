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
    app.terminal.close(); app.server.closeAllConnections(); await new Promise(resolve => app.server.close(resolve));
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
