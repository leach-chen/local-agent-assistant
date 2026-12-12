'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright-core');
const { ConfigStore } = require('../src/config-store');
const { createApp } = require('./helpers/create-app');
const { createStreamingOutputParser } = require('../src/agent-runner');

const executable = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/chromium',
].find(fs.existsSync);

test('changed files can be opened during coding and reply references keep their line targets after reload', { skip: !executable, timeout: 60000 }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-source-ui-'));
  const root = path.join(directory, 'project'); fs.mkdirSync(path.join(root, 'web'), { recursive: true });
  fs.mkdirSync(path.join(root, 'src'));
  const firstFile = path.join(root, 'web', 'app.js'); const secondFile = path.join(root, 'src', 'helper.ts');
  fs.writeFileSync(firstFile, 'first\nsecond\nconst changed = true;\n// <img src=x onerror=alert(1)>\n');
  fs.writeFileSync(secondFile, 'export {};\n// helper changed\n');
  let finish;
  const app = createApp({ store: new ConfigStore(path.join(directory, 'state')),
    listener: { client: null, async start() {}, async stop() {} },
    agentRunner: options => new Promise(resolve => {
      const parser = createStreamingOutputParser(() => {}, options.onProgress, options.progressContext);
      const item = { id: 'code-change', type: 'file_change', changes: [{ path: 'web/app.js', kind: 'update' }, { path: 'src/helper.ts', kind: 'add' }] };
      parser.write(JSON.stringify({ type: 'item.started', item }) + '\n');
      finish = () => {
        parser.write(JSON.stringify({ type: 'item.completed', item: { id: item.id, type: item.type, status: 'completed' } }) + '\n'); parser.end();
        resolve({ output: `已修改 [app.js (line 3)](${firstFile.replace(/\\/g, '/')}#L3)，以及 \`src/helper.ts:2\`。同时更新了 web/app.js:4。另见 [外部文档](https://example.com/app.js)。` });
      };
    }) });
  const project = app.automation.saveAssistantProject({ name: '代码项目', directory: root });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const browser = await chromium.launch({ headless: true, executablePath: executable });
  t.after(async () => {
    finish?.(); await browser.close(); app.terminal.close(); await app.workerClient?.stop(); app.server.closeAllConnections();
    await new Promise(resolve => app.server.close(resolve)); app.automation.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.goto(base + '/#assistant');
  await page.waitForFunction(id => [...document.querySelector('#assistant-project-select').options].some(option => option.value === id), project.id);
  await page.locator('#assistant-project-select').selectOption(project.id);
  await page.locator('#assistant-input').fill('修改项目代码'); await page.locator('#assistant-send').click();
  const changes = page.locator('.assistant-message.pending .assistant-changed-files');
  await changes.locator('.assistant-file-reference').first().waitFor();
  assert.equal(await changes.locator('.assistant-file-reference').count(), 2);
  await changes.locator('.assistant-file-reference').first().click();
  const preview = page.locator('#assistant-file-preview-dialog');
  await page.locator('.assistant-source-preview').waitFor();
  assert.match(await preview.innerText(), /const changed = true/);
  assert.equal(await preview.locator('img').count(), 0);
  assert.match(await page.locator('#assistant-file-preview-path').textContent(), /web[/\\]app.js/);
  await page.locator('#assistant-file-preview-close').click();
  finish();
  await page.locator('.assistant-message.pending').waitFor({ state: 'hidden' });
  assert.equal(await page.locator('.assistant-changed-files .assistant-file-reference').count(), 2, JSON.stringify({ errors, text: await page.locator('#assistant-messages').innerText() }));
  const links = page.locator('.assistant-message.assistant .assistant-message-content .assistant-file-reference');
  await links.filter({ hasText: 'app.js (line 3)' }).click();
  await page.waitForFunction(() => document.querySelector('.assistant-source-line.target .assistant-source-number')?.textContent === '3');
  assert.match(await preview.locator('.assistant-source-line.target').textContent(), /const changed/);
  await page.locator('#assistant-file-preview-close').click();
  await links.filter({ hasText: 'src/helper.ts:2' }).click();
  await page.waitForFunction(() => document.querySelector('.assistant-source-line.target .assistant-source-number')?.textContent === '2');
  await page.locator('#assistant-file-preview-close').click();
  assert.equal(await page.locator('.assistant-message-content a[href="https://example.com/app.js"]').count(), 1);
  await page.locator('#assistant-project-select').selectOption('');
  await links.filter({ hasText: 'web/app.js:4' }).click();
  await page.waitForFunction(() => document.querySelector('.assistant-source-line.target .assistant-source-number')?.textContent === '4');
  await page.locator('#assistant-file-preview-close').click();
  await page.reload();
  await page.locator('.assistant-changed-files .assistant-file-reference').first().waitFor();
  await page.locator('.assistant-message-content .assistant-file-reference').filter({ hasText: 'app.js (line 3)' }).click();
  await page.waitForFunction(() => document.querySelector('.assistant-source-line.target .assistant-source-number')?.textContent === '3');

  const outside = path.join(directory, 'private.txt'); fs.writeFileSync(outside, 'outside project');
  const forbidden = await fetch(base + '/api/assistant/file-preview', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ projectId: project.id, path: outside }) });
  assert.equal(forbidden.status, 403);
  assert.deepEqual(errors, []);
});

test('file-change buttons open registered generated files when the new preview interface and helper are unavailable', { skip: !executable, timeout: 60000 }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-source-compatible-'));
  const filePath = path.join(directory, 'login.html'); fs.writeFileSync(filePath, '<!doctype html>\n<style>body { background: rgb(80, 100, 200); } h1 { color: rgb(150, 30, 50); }</style>\n<h1>登录页面</h1>\n<script>parent.document.body.dataset.previewExecuted = "yes"</script>');
  const app = createApp({ store: new ConfigStore(path.join(directory, 'state')), listener: { client: null, async start() {}, async stop() {} } });
  const chatId = 'assistant-compatible-preview-1234';
  const file = app.assistantGeneratedFiles.register(chatId, { path: filePath, mimeType: 'text/html' });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ headless: true, executablePath: executable });
  t.after(async () => {
    await browser.close(); app.terminal.close(); await app.workerClient?.stop(); app.server.closeAllConnections();
    await new Promise(resolve => app.server.close(resolve)); app.automation.close(); fs.rmSync(directory, { recursive: true, force: true });
  });
  const page = await browser.newPage(); const errors = []; page.on('pageerror', error => errors.push(error.message));
  let missingInterfaceCalls = 0;
  await page.route('**/assistant-file-references.js', route => route.fulfill({ status: 404, json: { error: '未找到页面' } }));
  await page.route('**/api/assistant/file-preview', route => {
    missingInterfaceCalls++; return route.fulfill({ status: 404, json: { error: '未找到接口' } });
  });
  await page.addInitScript(({ chatId, file }) => {
    if (window !== window.top) return;
    const now = new Date().toISOString();
    localStorage.setItem('local-agent-assistant-chats-v2', JSON.stringify({ activeChatId: chatId, chats: [{ id: chatId, title: '登录页开发', projectId: '', messages: [{
      role: 'assistant', text: '已生成登录页', generatedFiles: [file], createdAt: now,
      executionTrace: { elapsedMs: 100, outcome: 'completed', steps: [{ id: 'compat-file', kind: 'file', status: 'completed', title: '更新文件：login.html' }] },
    }], createdAt: now, updatedAt: now }] }));
  }, { chatId, file });
  await page.goto(`http://127.0.0.1:${app.server.address().port}/#assistant`);
  await page.locator('.assistant-changed-files .assistant-file-reference').click();
  await page.locator('.assistant-source-preview').waitFor();
  assert.match(await page.locator('.assistant-source-lines').textContent(), /登录页面/);
  assert.equal(await page.locator('.assistant-source-preview script').count(), 0);
  assert.equal(missingInterfaceCalls, 0);
  await page.locator('#assistant-file-preview-close').click();
  // An old running server blocks inline styles in its response. srcdoc must retain them.
  await page.route('**/api/assistant/generated-files/**', async route => {
    const response = await route.fetch();
    await route.fulfill({ response, headers: { ...response.headers(), 'content-security-policy': "default-src 'none'; sandbox" } });
  });
  const relatedFiles = page.locator('.assistant-generated-files');
  assert.equal(await relatedFiles.evaluate(node => node.open), false);
  assert.match(await relatedFiles.locator('summary').textContent(), /相关文件.*1 个/);
  await relatedFiles.locator('summary').click();
  await page.locator('.assistant-generated-file-open').click();
  const frame = page.frameLocator('#assistant-file-preview-body iframe');
  await frame.locator('h1').waitFor();
  assert.equal(await frame.locator('body').evaluate(element => getComputedStyle(element).backgroundColor), 'rgb(80, 100, 200)');
  assert.equal(await frame.locator('h1').evaluate(element => getComputedStyle(element).color), 'rgb(150, 30, 50)');
  assert.equal(await page.locator('#assistant-file-preview-body iframe').getAttribute('sandbox'), '');
  assert.equal(await page.locator('body').getAttribute('data-preview-executed'), null);
  const raw = await fetch(`http://127.0.0.1:${app.server.address().port}/api/assistant/generated-files/${file.id}?chatId=${chatId}`);
  assert.match(raw.headers.get('content-security-policy'), /style-src 'unsafe-inline'/);
  assert.deepEqual(errors, []);
});
