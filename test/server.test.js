'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { ConfigStore } = require('../src/config-store');
const { validLocalRequest } = require('../src/server');
const { createApp } = require('./helpers/create-app');
const { DingTalkSessions } = require('../src/dingtalk-sessions');
const temporaryDirectories = new Set();
const applications = new Set();
async function closeTestServer(app) {
  applications.add(app);
  for (const task of app.assistantTasks.values()) task.controller.abort();
  app.terminal.close(); app.workerBroker?.close(); await app.workerClient?.stop();
  app.server.closeAllConnections();
  await new Promise(resolve => app.server.close(resolve));
}
test.after(async () => {
  for (const app of applications) if (app.automation.db.open) app.automation.close();
  for (const directory of temporaryDirectories) await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test('local request validation rejects foreign hosts and origins', () => {
  assert.equal(validLocalRequest({ headers: { host: '127.0.0.1:3210' } }), true);
  assert.equal(validLocalRequest({ headers: { host: 'attacker.example' } }), false);
  assert.equal(validLocalRequest({ headers: { host: '127.0.0.1:3210', origin: 'http://attacker.example' } }), false);
});

test('message images are served only through a validated local media id', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-message-image-'));
  temporaryDirectories.add(directory);
  const app = createApp({
    store: new ConfigStore(directory),
    listener: { client: null, async start() {}, async stop() {} },
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await closeTestServer(app);
    app.terminal.close();
    app.automation.close();
  });
  const imageBytes = Buffer.from('small-test-png');
  const image = app.mediaStore.saveTransferredImage({
    filename: 'image.png', mimeType: 'image/png', dataBase64: imageBytes.toString('base64'),
  });
  app.hub.receive({ text: '看图', source: 'dingtalk', imageAttachments: [image] });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const response = await fetch(`${base}/api/message-media/${image.id}`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), imageBytes);
  assert.equal((await fetch(`${base}/api/message-media/../../package.json`)).status, 404);
  await fetch(`${base}/api/messages`, { method: 'DELETE' });
  assert.equal(fs.existsSync(image.path), false);
});

test('received files download safely while audio and video support playback byte ranges', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-media-server-'));
  const app = createApp({ store: new ConfigStore(directory), listener: { client: null, async start() {}, async stop() {} } });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await closeTestServer(app);
    app.terminal.close();
    app.automation.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const bytes = Buffer.from('0123456789');
  const file = app.mediaStore.saveMedia({ kind: 'file', filename: '测试.html', mimeType: 'text/html', bytes });
  const fileResponse = await fetch(`${base}/api/message-media/${file.id}`);
  assert.match(fileResponse.headers.get('content-disposition'), /^attachment;/);
  assert.match(fileResponse.headers.get('content-disposition'), /%E6%B5%8B%E8%AF%95/);
  assert.deepEqual(Buffer.from(await fileResponse.arrayBuffer()), bytes);
  for (const [kind, mimeType] of [['audio', 'audio/ogg'], ['video', 'video/mp4']]) {
    const media = app.mediaStore.saveMedia({ kind, filename: 'media.bin', mimeType, bytes });
    const response = await fetch(`${base}/api/message-media/${media.id}`, { headers: { range: 'bytes=2-5' } });
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('content-range'), 'bytes 2-5/10');
    assert.match(response.headers.get('content-disposition'), /^inline;/);
    assert.equal(await response.text(), '2345');
    const download = await fetch(`${base}/api/message-media/${media.id}?download=1`);
    assert.match(download.headers.get('content-disposition'), /^attachment;/);
    await download.arrayBuffer();
    const invalid = await fetch(`${base}/api/message-media/${media.id}`, { headers: { range: 'bytes=99-' } });
    assert.equal(invalid.status, 416);
  }
  await fetch(`${base}/api/messages`, { method: 'DELETE' });
  assert.equal((await fetch(`${base}/api/message-media/${file.id}`)).status, 404);
});

test('central and client credential profiles stay independent of the default profile', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-credential-profiles-'));
  temporaryDirectories.add(directory);
  const legacy = new ConfigStore(directory);
  legacy.write({ clientId: 'legacy-id', clientSecret: 'legacy-secret' });
  const central = new ConfigStore(directory, { profile: 'central' });
  const client = new ConfigStore(directory, { profile: 'client' });

  assert.deepEqual(central.read(), { clientId: '', clientSecret: '' });
  assert.deepEqual(client.read(), { clientId: '', clientSecret: '' });
  central.write({ clientId: 'central-id', clientSecret: 'central-secret' });
  assert.deepEqual(central.read(), { clientId: 'central-id', clientSecret: 'central-secret' });
  assert.deepEqual(client.read(), { clientId: '', clientSecret: '' });
  client.write({ clientId: 'client-id', clientSecret: 'client-secret' });
  assert.deepEqual(central.read(), { clientId: 'central-id', clientSecret: 'central-secret' });
  assert.deepEqual(client.read(), { clientId: 'client-id', clientSecret: 'client-secret' });
  assert.equal(fs.existsSync(path.join(directory, 'config', 'config.central.json')), true);
  assert.equal(fs.existsSync(path.join(directory, 'config', 'config.client.json')), true);
});

test('HTTP app saves credentials without returning the secret and handles simulated messages', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-agent-'));
  temporaryDirectories.add(directory);
  const store = new ConfigStore(directory);
  const fakeListener = {
    client: null,
    async start(credentials) {
      this.savedCredentials = credentials;
      this.client = { connected: true };
    },
    async stop() { this.client = null; },
  };
  const app = createApp({ store, listener: fakeListener });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => closeTestServer(app));
  const address = app.server.address();
  const base = `http://127.0.0.1:${address.port}`;

  const page = await fetch(base);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /style-src 'self' 'unsafe-inline'/);
  const pageHtml = await page.text();
  assert.match(pageHtml, /brand-connection-dot/);
  assert.match(pageHtml, /brand-connection-label/);
  assert.match(pageHtml, /在线助手/);
  assert.match(pageHtml, /sidebar-particles/);
  assert.doesNotMatch(pageHtml, /仅本机访问/);
  assert.match(pageHtml, /json-tabs/);
  assert.match(pageHtml, /json-new/);
  assert.match(pageHtml, /href="#qrcode"/);
  assert.match(pageHtml, /href="#timestamp"/);
  assert.match(pageHtml, /title="智能配置"/);
  assert.match(pageHtml, /title="MD文档"/);
  assert.match(pageHtml, /title="JSON格式化"/);
  assert.match(pageHtml, /title="网络请求"/);
  assert.match(pageHtml, /id="data-management"/);
  assert.match(pageHtml, /id="site-dialog"/);
  assert.match(pageHtml, /id="disconnect-credentials"[^>]*>断开连接/);
  assert.match(pageHtml, /所有相关数据和备份均保存在本地，不会上传到云端/);
  assert.match(pageHtml, /可先自行导出备份/);
  const ruleActionSelect = pageHtml.match(/<select id="rule-action-type">([\s\S]*?)<\/select>/)?.[1] || '';
  const ruleActionLabels = [...ruleActionSelect.matchAll(/<option value="[^"]+">([^<]+)<\/option>/g)].map((match) => match[1]);
  assert.deepEqual(ruleActionLabels, ['自定义命令行', '回复固定文本', '工作流', '调用HTTP接口', '内置本地能力']);
  const assistantMenuOrder = [
    'title="智能配置"', 'title="在线助手"',
  ].map((label) => pageHtml.indexOf(label));
  assert.ok(assistantMenuOrder.every((position, index) => position >= 0 && (!index || position > assistantMenuOrder[index - 1])));
  assert.match(pageHtml, /id="smart-toolbox-nav-group"[\s\S]*?title="本地控制"[\s\S]*?title="MD文档"[\s\S]*?title="网址导航"[\s\S]*?title="用户收藏"[\s\S]*?title="问题沉淀"[\s\S]*?title="网络请求"[\s\S]*?id="toolbox-nav-group"/);
  assert.doesNotMatch(pageHtml, /title="智能在线"/);
  assert.doesNotMatch(pageHtml, /智能在线/);
  assert.match(pageHtml, /id="assistant-conversation-collapse"/);
  assert.match(pageHtml, /id="assistant-project-select"/);
  assert.match(pageHtml, /id="assistant-project-branch"/);
  assert.match(pageHtml, /id="assistant-project-dialog"/);
  assert.match(pageHtml, /id="assistant-stop"/);
  assert.match(pageHtml, /\/vendor\/mermaid\.js/);
  assert.match(pageHtml, /文档会自动保存/);
  assert.doesNotMatch(pageHtml, /id="json-copy"/);
  assert.doesNotMatch(pageHtml, /id="json-clear"/);
  assert.ok(pageHtml.indexOf('id="json-format"') < pageHtml.indexOf('id="json-status"'));
  assert.ok(pageHtml.indexOf('id="json-compact"') < pageHtml.indexOf('id="json-status"'));
  const jsonScript = await fetch(`${base}/json.js`);
  assert.equal(jsonScript.status, 200);
  const jsonScriptText = await jsonScript.text();
  assert.match(jsonScriptText, /JSON\.parse/);
  assert.match(jsonScriptText, /window\.siteDialog\.confirm/);
  assert.doesNotMatch(jsonScriptText, /window\.confirm/);
  const terminalScript = await fetch(`${base}/terminal.js`);
  assert.equal(terminalScript.status, 200);
  const terminalScriptText = await terminalScript.text();
  assert.match(terminalScriptText, /window\.siteDialog\.confirm/);
  assert.doesNotMatch(terminalScriptText, /window\.confirm/);
  assert.match(terminalScriptText, /frameRect\.width < 40/);
  assert.match(terminalScriptText, /window\.location\.hash !== '#terminal'/);
  const toolboxScripts = await Promise.all([
    fetch(`${base}/qr-code.js`),
    fetch(`${base}/timestamp.js`),
  ]);
  assert.deepEqual(toolboxScripts.map((response) => response.status), [200, 200]);
  assert.match(await toolboxScripts[0].text(), /api\/qrcode-items/);
  const markdownScript = await fetch(`${base}/markdown.js`);
  assert.equal(markdownScript.status, 200);
  assert.match(await markdownScript.text(), /DOMPurify\.sanitize/);
  const assistantScript = await fetch(`${base}/app.js`);
  assert.equal(assistantScript.status, 200);
  const assistantScriptText = await assistantScript.text();
  assert.match(assistantScriptText, /api\/assistant\/chat/);
  assert.match(assistantScriptText, /支持关联本地知识库，读取智能工具箱中的内容，能够立即成为懂你的私人助手/);
  assert.match(assistantScriptText, /assistant-conversation-more/);
  assert.match(assistantScriptText, /重命名/);
  assert.match(assistantScriptText, /ASSISTANT_PANEL_COLLAPSED_KEY/);
  assert.match(assistantScriptText, /api\/assistant\/projects/);
  assert.match(assistantScriptText, /header\.addEventListener\('click'/);
  assert.match(assistantScriptText, /assistant-project-more, \.assistant-conversation-menu/);
  assert.match(assistantScriptText, /UNASSIGNED_ASSISTANT_PROJECT_ID/);
  assert.match(assistantScriptText, /api\/assistant\/interactions/);
  assert.match(assistantScriptText, /api\/assistant\/tasks/);
  assert.match(assistantScriptText, /window\.mermaid\.render/);
  assert.match(assistantScriptText, /createAssistantMermaidCopyButton/);
  assert.match(assistantScriptText, /createAssistantMermaidViewer/);
  assert.match(assistantScriptText, /openAssistantMermaidLightbox/);
  assert.match(assistantScriptText, /setZoom\(zoom > 1 \? 1 : 4\)/);
  assert.match(assistantScriptText, /bindAssistantMermaidViewportGestures/);
  assert.match(assistantScriptText, /const currentZoom = Number\(figure\.dataset\.zoom\) \|\| 1/);
  assert.match(assistantScriptText, /pointerdown/);
  assert.match(assistantScriptText, /pointermove/);
  assert.match(assistantScriptText, /!event\.ctrlKey && !event\.metaKey/);
  assert.match(assistantScriptText, /downloadAssistantMermaid/);
  assert.match(assistantScriptText, /'mermaid'\);/);
  assert.match(assistantScriptText, /figure\.classList\.add\('code-mode'\)/);
  assert.match(assistantScriptText, /\['svg', '下载 SVG'\].*\['png', '下载 PNG'\].*\['code', '下载代码'\]/s);
  assert.match(assistantScriptText, /image\/svg\+xml;charset=utf-8/);
  assert.match(assistantScriptText, /下载 SVG/);
  assert.match(assistantScriptText, /复制 Mermaid 代码/);
  assert.match(assistantScriptText, /extractAssistantMermaidBlocks\(content, \{ copySource: true \}\)/);
  assert.match(assistantScriptText, /formatAssistantMessageTime/);
  assert.match(assistantScriptText, /createdAt: new Date\(\)\.toISOString\(\)/);
  assert.match(assistantScriptText, /assistant-message-time/);
  assert.match(assistantScriptText, /复制 Markdown/);
  assert.match(assistantScriptText, /复制消息/);
  assert.match(assistantScriptText, /assistant-file-preview-download/);
  assert.match(assistantScriptText, /projectId/);
  assert.match(assistantScriptText, /credentialsDirty/);
  assert.match(assistantScriptText, /!credentialsDirty && !byId\('client-id'\)\.matches\(':focus'\)/);
  assert.match(assistantScriptText, /api\/data-backup\/export/);
  assert.match(assistantScriptText, /备份时间：/);
  assert.doesNotMatch(assistantScriptText, /window\.(confirm|alert|prompt)/);
  const dialogScript = await fetch(`${base}/dialog.js`);
  assert.equal(dialogScript.status, 200);
  assert.match(await dialogScript.text(), /window\.siteDialog/);
  const automationScript = await fetch(`${base}/automation.js`);
  assert.equal(automationScript.status, 200);
  const automationScriptText = await automationScript.text();
  assert.match(automationScriptText, /workflow-http-fields/);
  assert.match(automationScriptText, /\['agent', '单步智能体'\]/);
  assert.match(automationScriptText, /\['http', '调用HTTP接口'\]/);
  assert.match(automationScriptText, /\['local', '内置本地能力'\]/);
  const networkScript = await fetch(`${base}/network.js`);
  assert.equal(networkScript.status, 200);
  const networkScriptText = await networkScript.text();
  assert.match(networkScriptText, /network-request-list/);
  assert.match(networkScriptText, /network-saved-more/);
  assert.match(networkScriptText, /renameSavedNetworkRequest/);
  const stylesheet = await fetch(`${base}/style.css`);
  assert.equal(stylesheet.status, 200);
  const stylesheetText = await stylesheet.text();
  assert.match(stylesheetText, /\.workflow-step textarea\.workflow-step-prompt \{ min-height: 190px;/);
  assert.match(stylesheetText, /assistant-page/);
  assert.match(stylesheetText, /sidebar-particle-rise/);
  assert.match(stylesheetText, /\.assistant-message-actions[^}]*opacity:\s*0/);
  assert.match(stylesheetText, /\.assistant-message:hover \.assistant-message-actions/);
  assert.match(stylesheetText, /@media \(hover:\s*none\)[^{]*\{\s*\.assistant-message-actions/);
  const markdownLibraries = await Promise.all([
    fetch(`${base}/vendor/marked.js`),
    fetch(`${base}/vendor/purify.js`),
    fetch(`${base}/vendor/mermaid.js`),
  ]);
  assert.deepEqual(markdownLibraries.map((response) => response.status), [200, 200, 200]);

  const qrCodeResponse = await fetch(`${base}/api/qrcode`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: 'https://example.com/local-agent-assistant' }),
  });
  assert.equal(qrCodeResponse.status, 200);
  assert.match((await qrCodeResponse.json()).imageDataUrl, /^data:image\/png;base64,/);

  const saved = await fetch(`${base}/api/credentials`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ clientId: 'test-id', clientSecret: 'secret-value', directAccessMode: 'all' }),
  });
  assert.equal(saved.status, 200);
  assert.equal((await saved.json()).connecting, true);
  assert.equal(fakeListener.savedCredentials.clientSecret, 'secret-value');
  if (process.platform !== 'win32') assert.equal(fs.statSync(store.file).mode & 0o777, 0o600);

  const testMessage = await fetch(`${base}/api/test-message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: '流程检查' }),
  });
  assert.equal(testMessage.status, 200);
  assert.equal((await testMessage.json()).message.text, '流程检查');

  const status = await (await fetch(`${base}/api/status`)).json();
  assert.equal(status.configured, true);
  assert.equal(status.connected, true);
  assert.equal(status.messageCount, 1);
  assert.equal(JSON.stringify(status).includes('secret-value'), false);
  const messages = await (await fetch(`${base}/api/messages`)).json();
  assert.equal(messages.messages.length, 1);
  const cleared = await fetch(`${base}/api/messages`, { method: 'DELETE' });
  assert.equal(cleared.status, 200);
  assert.deepEqual((await (await fetch(`${base}/api/messages`)).json()).messages, []);

  const disconnected = await fetch(`${base}/api/credentials/disconnect`, { method: 'POST' });
  assert.equal(disconnected.status, 200);
  assert.deepEqual(await disconnected.json(), { ok: true, configured: true, connected: false });
  assert.deepEqual(store.read(), { clientId: 'test-id', clientSecret: 'secret-value' });
  const disconnectedStatus = await (await fetch(`${base}/api/status`)).json();
  assert.equal(disconnectedStatus.connected, false);
  assert.equal(disconnectedStatus.manuallyDisconnected, true);
});

test('disconnecting the robot Stream keeps saved credentials and reports the disconnected state', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-disconnect-'));
  const store = new ConfigStore(directory);
  const fakeListener = {
    client: null,
    async start() { this.client = { connected: true }; },
    async stop() { this.client = null; },
  };
  const app = createApp({ store, listener: fakeListener });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await fakeListener.stop();
    app.automation.close();
    app.server.closeAllConnections();
    await new Promise(resolve => app.server.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const saved = await fetch(`${base}/api/credentials`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ clientId: 'disconnect-id', clientSecret: 'disconnect-secret', directAccessMode: 'all' }),
  });
  assert.equal(saved.status, 200);

  const disconnected = await fetch(`${base}/api/credentials/disconnect`, { method: 'POST' });
  assert.equal(disconnected.status, 200);
  assert.equal((await disconnected.json()).connected, false);
  assert.deepEqual(store.read(), { clientId: 'disconnect-id', clientSecret: 'disconnect-secret' });
  const status = await (await fetch(`${base}/api/status`)).json();
  assert.equal(status.connected, false);
  assert.equal(status.manuallyDisconnected, true);
});

test('clearing robot credentials disconnects the Stream and removes only credential values', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-clear-credentials-'));
  const store = new ConfigStore(directory);
  let stopCalls = 0;
  const fakeListener = {
    client: null,
    async start() { this.client = { connected: true }; },
    async stop() { stopCalls += 1; this.client = null; },
  };
  const app = createApp({ store, listener: fakeListener });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    app.automation.close();
    app.server.closeAllConnections();
    await new Promise(resolve => app.server.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const save = await fetch(`${base}/api/credentials`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ clientId: 'clear-id', clientSecret: 'clear-secret', directAccessMode: 'all' }),
  });
  assert.equal(save.status, 200);
  app.automation.saveSettings({ model: 'keep-model-setting' });
  const cleared = await fetch(`${base}/api/credentials/clear`, { method: 'POST' });
  assert.equal(cleared.status, 200);
  assert.deepEqual(store.read(), { clientId: '', clientSecret: '' });
  assert.equal(app.automation.getSettings().model, 'keep-model-setting');
  assert.ok(stopCalls >= 1);
  const status = await (await fetch(`${base}/api/status`)).json();
  assert.equal(status.configured, false);
  assert.equal(status.connected, false);
});

test('opening the storage location delegates to the current operating system file browser', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-open-storage-'));
  const opened = [];
  const app = createApp({ store: new ConfigStore(directory), listener: { client: null, async start() {}, async stop() {} },
    localPathOpener: async target => opened.push(target) });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    app.automation.close();
    app.server.closeAllConnections();
    await new Promise(resolve => app.server.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const response = await fetch(`http://127.0.0.1:${app.server.address().port}/api/storage-paths/open`, { method: 'POST' });
  assert.equal(response.status, 200);
  assert.deepEqual(opened, [directory]);
});

test('web assistant streaming tasks can be stopped only by their owning chat', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-stop-'));
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  const app = createApp({
    store: new ConfigStore(directory),
    listener: { client: null, async start() {}, async stop() {} },
    agentRunner: (options) => new Promise((resolve, reject) => {
      markStarted();
      options.signal.addEventListener('abort', () => reject(options.signal.reason || new Error('aborted')), { once: true });
    }),
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await closeTestServer(app);
    app.terminal.close();
    app.automation.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const chatId = 'assistant-chat-stop-1234';
  const stream = await fetch(`${base}/api/assistant/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
    body: JSON.stringify({ chatId, text: '执行长任务' }),
  });
  await started;
  const [taskId] = app.assistantTasks.keys();
  assert.ok(taskId);
  const stop = (ownerChatId) => fetch(`${base}/api/assistant/tasks/${taskId}/stop`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chatId: ownerChatId }),
  });
  assert.equal((await stop('assistant-chat-other-123')).status, 404);
  assert.equal((await stop(chatId)).status, 200);
  const stoppedEvent = (await stream.text()).split('\n\n').find(block => block.startsWith('event: error\n'));
  assert.equal(JSON.parse(stoppedEvent.split('\ndata: ')[1]).error, '任务已终止');
  assert.equal(app.assistantTasks.size, 0);
});

test('web assistant API reuses configured agent sessions and resets the current chat', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-chat-'));
  const generatedPath = path.join(directory, 'generated-preview.md');
  const markdownDocumentId = '96012155-cf8f-41a4-9a9e-09c2d2afda91';
  const agentPrompts = [];
  const agentCalls = [];
  const app = createApp({
    store: new ConfigStore(directory),
    listener: { client: null, async start() {}, async stop() {} },
    agentRunner: async (options) => {
      agentCalls.push(options);
      agentPrompts.push(options.prompt);
      options.onOutput?.('逐段');
      options.onProgress?.('正在调用工具…');
      if (options.prompt.includes('生成文件测试')) {
        fs.writeFileSync(generatedPath, '# Generated\n');
        return { output: `文件已生成：\`${generatedPath}\``, sessionId: options.sessionId || 'web-chat-session' };
      }
      if (options.prompt.includes('生成文档卡测试')) {
        return { output: `MD文档已创建：${markdownDocumentId}`, sessionId: options.sessionId || 'web-chat-session' };
      }
      return { output: `答复：${options.prompt.includes('新话题') ? '新话题' : '收到'}`, sessionId: options.sessionId || 'web-chat-session' };
    },
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await closeTestServer(app);
    app.terminal.close();
    app.automation.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const post = (route, body) => fetch(`${base}${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const chatId = 'assistant-chat-12345678';
  const otherChatId = 'assistant-chat-87654321';
  const pendingInteraction = app.automation.createAssistantInteraction({
    taskId: 'assistant-task-server-test',
    chatId,
    title: '确认操作',
    message: '是否继续执行？',
    options: [
      { id: 'cancel', label: '取消', tone: 'danger' },
      { id: 'continue', label: '继续', tone: 'primary' },
    ],
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
  const pendingInteractions = await (await fetch(`${base}/api/assistant/interactions?chatId=${encodeURIComponent(chatId)}`)).json();
  assert.equal(pendingInteractions.interactions[0].id, pendingInteraction.id);
  assert.deepEqual((await (await fetch(`${base}/api/assistant/interactions?chatId=${encodeURIComponent(otherChatId)}`)).json()).interactions, []);
  const interactionResponse = await post(`/api/assistant/interactions/${pendingInteraction.id}/respond`, {
    chatId, choiceId: 'continue',
  });
  assert.equal(interactionResponse.status, 200);
  assert.equal(app.automation.getAssistantInteraction(pendingInteraction.id).response.choiceId, 'continue');
  assert.equal((await post(`/api/assistant/interactions/${pendingInteraction.id}/respond`, {
    chatId: otherChatId, choiceId: 'continue',
  })).status, 404);
  const customInteraction = app.automation.createAssistantInteraction({
    taskId: 'assistant-task-server-custom',
    chatId,
    title: '补充方案',
    message: '也可以输入其他处理方式',
    options: [
      { id: 'cancel', label: '取消', tone: 'danger' },
      { id: 'continue', label: '继续', tone: 'primary' },
    ],
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
  assert.equal((await post(`/api/assistant/interactions/${customInteraction.id}/respond`, {
    chatId, choiceId: '__custom__', customText: '   ',
  })).status, 400);
  assert.equal((await post(`/api/assistant/interactions/${customInteraction.id}/respond`, {
    chatId, choiceId: '__custom__', customText: 'a'.repeat(2001),
  })).status, 400);
  assert.equal((await post(`/api/assistant/interactions/${customInteraction.id}/respond`, {
    chatId: otherChatId, choiceId: '__custom__', customText: '越权输入',
  })).status, 404);
  const customResponse = await post(`/api/assistant/interactions/${customInteraction.id}/respond`, {
    chatId, choiceId: '__custom__', customText: '  先生成预览，再等待确认  ',
  });
  assert.equal(customResponse.status, 200);
  assert.deepEqual(app.automation.getAssistantInteraction(customInteraction.id).response, {
    choiceId: '__custom__',
    choiceLabel: '自定义方案',
    customText: '先生成预览，再等待确认',
  });
  const skillDirectory = path.join(directory, 'assistant-skill');
  fs.mkdirSync(skillDirectory);
  const skillPath = path.join(skillDirectory, 'SKILL.md');
  fs.writeFileSync(skillPath, '# Assistant Skill\n\n使用已验证的数据回答。\n');
  const projectDirectory = path.join(directory, 'code-project');
  fs.mkdirSync(projectDirectory);
  const projectRealDirectory = fs.realpathSync(projectDirectory);
  execFileSync('git', ['init', '-q', projectDirectory]);
  execFileSync('git', ['-C', projectDirectory, 'symbolic-ref', 'HEAD', 'refs/heads/feature/assistant-project']);
  const invalidProject = await post('/api/assistant/projects', { name: '无效目录', directory: path.join(directory, 'missing') });
  assert.equal(invalidProject.status, 400);
  const createdProjectResponse = await post('/api/assistant/projects', { name: '本地助手', directory: projectDirectory });
  assert.equal(createdProjectResponse.status, 200);
  const createdProject = (await createdProjectResponse.json()).project;
  assert.equal(createdProject.directory, projectRealDirectory);
  assert.equal(createdProject.branch, 'feature/assistant-project');
  assert.equal(createdProject.isGitRepository, true);
  const projects = await (await fetch(`${base}/api/assistant/projects`)).json();
  assert.equal(projects.projects[0].id, createdProject.id);
  assert.equal(Object.hasOwn(projects.projects[0], 'branch'), false, 'project lists do not wait for Git branch discovery');
  const projectStatus = await (await fetch(`${base}/api/assistant/projects/${createdProject.id}/status`)).json();
  assert.equal(projectStatus.project.branch, 'feature/assistant-project');
  const duplicateProject = await post('/api/assistant/projects', { name: '重复项目', directory: projectDirectory });
  assert.equal(duplicateProject.status, 200);
  await fetch(`${base}/api/assistant/projects/${(await duplicateProject.json()).project.id}`, { method: 'DELETE' });
  app.automation.saveSettings({
    ...app.automation.getSettings(),
    customSkills: [{ id: 'skill_assistant_01', name: '验证回答', description: '', path: skillPath }],
  });
  const assistantExtensions = await (await fetch(`${base}/api/assistant/extensions`)).json();
  assert.deepEqual(assistantExtensions.skills, [{ id: 'skill_assistant_01', name: '验证回答', description: '' }]);
  assert.equal((await post('/api/assistant/chat', { chatId, text: '' })).status, 400);
  assert.equal((await post('/api/assistant/chat', { chatId, text: '无效 Skill', skillIds: ['skill_missing_01'] })).status, 400);

  const upload = await fetch(`${base}/api/assistant/attachments?chatId=${encodeURIComponent(chatId)}`, {
    method: 'POST',
    headers: { 'content-type': 'text/plain', 'x-file-name': encodeURIComponent('需求说明.txt') },
    body: Buffer.from('attachment body'),
  });
  assert.equal(upload.status, 200);
  const attachment = (await upload.json()).attachment;
  assert.equal(attachment.filename, '需求说明.txt');
  assert.equal((await fetch(`${base}/api/assistant/attachments/${attachment.id}`)).status, 200);
  assert.equal((await post('/api/assistant/chat', {
    chatId: otherChatId, text: '读取附件', attachmentIds: [attachment.id],
  })).status, 400);

  const attachmentOnly = await post('/api/assistant/chat', { chatId, text: '', attachmentIds: [attachment.id] });
  assert.equal(attachmentOnly.status, 200);
  assert.match(agentPrompts.at(-1), /需求说明\.txt/);
  assert.match(agentPrompts.at(-1), /assistant-attachments/);
  assert.match(agentPrompts.at(-1), /只能读取明确列出的文件/);

  const first = await post('/api/assistant/chat', {
    chatId, text: '你好', skillIds: ['skill_assistant_01'], projectId: createdProject.id,
  });
  assert.equal(first.status, 200);
  assert.match((await first.json()).text, /收到/);
  assert.match(agentPrompts.at(-1), /Skill：验证回答/);
  assert.match(agentPrompts.at(-1), /使用已验证的数据回答/);
  assert.equal(agentCalls.at(-1).cwd, projectRealDirectory);
  assert.match(agentPrompts.at(-1), /feature\/assistant-project/);
  assert.equal((await post('/api/assistant/chat', { chatId, text: '无效项目', projectId: 'missing-project' })).status, 400);
  const second = await post('/api/assistant/chat', { chatId, text: '继续', projectId: createdProject.id });
  assert.equal(second.status, 200);
  const generatedResponse = await post('/api/assistant/chat', { chatId, text: '生成文件测试', projectId: createdProject.id });
  assert.equal(generatedResponse.status, 200);
  const [generatedFile] = (await generatedResponse.json()).generatedFiles;
  assert.equal(generatedFile.filename, 'generated-preview.md');
  assert.equal(generatedFile.path, fs.realpathSync(generatedPath));
  const generatedPreview = await fetch(`${base}/api/assistant/generated-files/${generatedFile.id}?chatId=${encodeURIComponent(chatId)}`);
  assert.equal(generatedPreview.status, 200);
  assert.equal(generatedPreview.headers.get('content-disposition').startsWith('inline;'), true);
  assert.match(await generatedPreview.text(), /Generated/);
  const generatedDownload = await fetch(`${base}/api/assistant/generated-files/${generatedFile.id}?chatId=${encodeURIComponent(chatId)}&download=1`);
  assert.equal(generatedDownload.status, 200);
  assert.equal(generatedDownload.headers.get('content-type'), 'application/octet-stream');
  assert.equal(generatedDownload.headers.get('content-disposition').startsWith('attachment;'), true);
  assert.match(await generatedDownload.text(), /Generated/);
  const attachGenerated = await fetch(`${base}/api/assistant/generated-files/${generatedFile.id}/attach?chatId=${encodeURIComponent(chatId)}`, { method: 'POST' });
  assert.equal(attachGenerated.status, 200);
  const generatedAttachment = (await attachGenerated.json()).attachment;
  assert.equal(generatedAttachment.filename, 'generated-preview.md');
  assert.equal((await fetch(`${base}/api/assistant/attachments/${generatedAttachment.id}`)).status, 200);
  assert.equal((await fetch(`${base}/api/assistant/generated-files/${generatedFile.id}/attach?chatId=${encodeURIComponent(otherChatId)}`, { method: 'POST' })).status, 404);
  app.automation.saveMarkdownDocument({
    id: markdownDocumentId,
    title: 'Mermaid 流程',
    content: '# 流程\n\n```mermaid\ngraph TD\nA-->B\n```',
  });
  const virtualResponse = await post('/api/assistant/chat', { chatId, text: '生成文档卡测试' });
  const [virtualFile] = (await virtualResponse.json()).generatedFiles;
  assert.equal(virtualFile.sourceType, 'markdown-document');
  assert.equal(virtualFile.path, '本地文档库 / Mermaid 流程.md');
  const virtualPreview = await fetch(`${base}/api/assistant/generated-files/${virtualFile.id}?chatId=${encodeURIComponent(chatId)}`);
  assert.equal(virtualPreview.headers.get('content-type'), 'text/markdown; charset=utf-8');
  assert.match(await virtualPreview.text(), /```mermaid/);
  const attachVirtual = await fetch(`${base}/api/assistant/generated-files/${virtualFile.id}/attach?chatId=${encodeURIComponent(chatId)}`, { method: 'POST' });
  assert.equal(attachVirtual.status, 200);
  assert.equal((await attachVirtual.json()).attachment.filename, 'Mermaid 流程.md');
  assert.equal((await fetch(`${base}/api/assistant/generated-files/${generatedFile.id}?chatId=${encodeURIComponent(otherChatId)}`)).status, 404);
  const streamed = await fetch(`${base}/api/assistant/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
    body: JSON.stringify({ chatId, text: '流式输出', projectId: createdProject.id }),
  });
  const eventStream = await streamed.text();
  assert.equal(streamed.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  assert.match(streamed.headers.get('x-assistant-task-id'), /^assistant-/);
  assert.match(eventStream, /event: delta\ndata: \{"text":"逐段"\}/);
  const progressEvents = eventStream.split('\n\n').filter(block => block.startsWith('event: progress\n'))
    .map(block => JSON.parse(block.split('\ndata: ')[1]));
  assert.ok(progressEvents.some(event => event.text === '正在调用工具…' && event.step));
  assert.match(eventStream, /event: done\n/);
  const renamedProject = await fetch(`${base}/api/assistant/projects/${createdProject.id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: '本地助手二期' }),
  });
  assert.equal(renamedProject.status, 200);
  assert.equal((await renamedProject.json()).project.name, '本地助手二期');
  assert.equal((await post(`/api/assistant/projects/${createdProject.id}/use`, {})).status, 200);
  const otherChat = await post('/api/assistant/chat', { chatId: otherChatId, text: '独立会话' });
  assert.equal(otherChat.status, 200);
  assert.equal(app.automation.listScopedAgentSessions('client').length, 3, 'project and unassigned engine sessions remain isolated');
  const configurableSessions = await (await fetch(`${base}/api/automation/sessions`)).json();
  assert.deepEqual(configurableSessions, { groups: [], users: [] });
  const reset = await post('/api/assistant/reset', { chatId });
  assert.equal(reset.status, 200);
  assert.equal(app.automation.listScopedAgentSessions('client').length, 1);
  assert.equal((await fetch(`${base}/api/assistant/attachments/${attachment.id}`)).status, 404);
  assert.equal((await fetch(`${base}/api/assistant/generated-files/${generatedFile.id}?chatId=${encodeURIComponent(chatId)}`)).status, 404);
  const resetOther = await post('/api/assistant/reset', { chatId: otherChatId });
  assert.equal(resetOther.status, 200);
  assert.equal(app.automation.listScopedAgentSessions('client').length, 0);
  assert.equal((await fetch(`${base}/api/assistant/projects/${createdProject.id}`, { method: 'DELETE' })).status, 200);
  assert.deepEqual((await (await fetch(`${base}/api/assistant/projects`)).json()).projects, []);
});

test('model API settings preserve secrets without returning them and expose a connection test', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-model-api-settings-'));
  const tested = [];
  const app = createApp({
    store: new ConfigStore(directory),
    listener: { client: null, async start() {}, async stop() {} },
    modelApiTester: async (config) => { tested.push(config); return 'OK'; },
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await closeTestServer(app);
    app.terminal.close();
    app.automation.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const save = await fetch(`${base}/api/automation/settings`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      agentMode: 'api', apiProtocol: 'openai', apiBaseUrl: 'https://gateway.example.com/v1',
      apiKey: 'model-secret', apiModel: 'company-model',
    }),
  });
  assert.equal(save.status, 200);
  const saved = (await save.json()).settings;
  assert.equal(Object.hasOwn(saved, 'apiKey'), false);
  assert.equal(saved.apiKeyConfigured, true);
  assert.equal(JSON.stringify(saved).includes('model-secret'), false);
  assert.equal(app.automation.getSettings().apiKey, 'model-secret');

  const publicSettings = (await (await fetch(`${base}/api/automation`)).json()).settings;
  assert.equal(Object.hasOwn(publicSettings, 'apiKey'), false);
  assert.equal(publicSettings.apiKeyConfigured, true);
  const connection = await fetch(`${base}/api/automation/api-model/test`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      apiProtocol: 'openai', apiBaseUrl: 'https://gateway.example.com/v1', apiModel: 'company-model', apiKey: '',
    }),
  });
  assert.equal(connection.status, 200);
  assert.equal((await connection.json()).output, 'OK');
  assert.equal(tested[0].apiKey, 'model-secret');
});

test('central server status exposes its Client ID for the UI without returning the Client Secret', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-central-status-'));
  temporaryDirectories.add(directory);
  const app = createApp({
    mode: 'central',
    store: new ConfigStore(directory),
    listener: { client: null, async start() {}, async stop() {} },
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    app.workerBroker.close();
    app.automation.close();
    await closeTestServer(app);
  });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const saved = await fetch(`${base}/api/credentials`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ clientId: 'central-app-id', clientSecret: 'central-secret-value' }),
  });
  assert.equal(saved.status, 200);

  const status = await (await fetch(`${base}/api/status`)).json();
  assert.equal(status.mode, 'central');
  assert.equal(status.clientId, 'central-app-id');
  assert.equal(JSON.stringify(status).includes('central-secret-value'), false);
});

test('HTTP app sends a message to an active DingTalk conversation without exposing its webhook', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-agent-'));
  temporaryDirectories.add(directory);
  const sessions = new DingTalkSessions();
  const webhook = 'https://oapi.dingtalk.com/robot/send?access_token=never-return-this';
  sessions.remember({
    conversation: 'direct-conversation',
    conversationType: '1',
    sessionWebhook: webhook,
    sessionWebhookExpiredTime: Date.now() + 60_000,
    sender: '测试用户',
    senderStaffId: 'staff-001',
  });
  const sent = [];
  const app = createApp({
    store: new ConfigStore(directory),
    sessions,
    responder: {
      async reply(url, text) { sent.push({ url, type: 'text', text }); },
      async replyMarkdown(url, text, title) { sent.push({ url, type: 'markdown', text, title }); },
    },
    listener: { client: null, async start() {}, async stop() {} },
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => closeTestServer(app));
  const base = `http://127.0.0.1:${app.server.address().port}`;

  const conversations = await (await fetch(`${base}/api/conversations`)).json();
  assert.equal(conversations.conversations[0].conversationType, '1');
  assert.equal(conversations.conversations[0].senderStaffId, 'staff-001');
  assert.equal(JSON.stringify(conversations).includes('never-return-this'), false);

  const result = await fetch(`${base}/api/send-message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ conversation: 'direct-conversation', text: '网页测试内容' }),
  });
  assert.equal(result.status, 200);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, webhook);
  assert.equal(sent[0].type, 'text');
  assert.equal(sent[0].text, '网页测试内容');
  assert.equal(JSON.stringify(await result.json()).includes('never-return-this'), false);
  assert.equal(app.hub.list()[0].source, 'web-outbound');
  assert.match(app.hub.list()[0].result, /已发送到钉钉单聊/);

  const markdownResult = await fetch(`${base}/api/send-message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ conversation: 'direct-conversation', text: '**Markdown**', markdown: true }),
  });
  assert.equal(markdownResult.status, 200);
  assert.equal(sent[1].type, 'markdown');
  assert.equal(sent[1].text, '**Markdown**');
  assert.equal(sent[1].title, '网页发送');

  const missing = await fetch(`${base}/api/send-message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ conversation: 'expired', text: '不能发' }),
  });
  assert.equal(missing.status, 410);
});
