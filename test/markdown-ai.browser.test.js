'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('./helpers/create-app');
const { ConfigStore } = require('../src/config-store');
const { StreamableHttpMcpClient } = require('../src/mcp-tool-runtime');
const executable = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/chromium'].find(file => fs.existsSync(file));

for (const mode of ['central', 'worker']) test(`${mode}: interactive Markdown creation writes, continues, undoes and protects manual changes and document switches`, { skip: !executable, timeout: 90000 }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'markdown-ai-ui-')); let waiting = null; let release;
  const waitForRelease = () => new Promise(resolve => { release = resolve; });
  const calls = [];
  const app = createApp({ mode, store: new ConfigStore(directory), listener: { client: null, async start() {}, async stop() {} }, agentRunner: async options => {
    calls.push(options);
    const question = JSON.parse(options.prompt.slice(options.prompt.lastIndexOf('\n{"document"') + 1)).question;
    options.onProgress?.('正在整理创作思路…');
    if (question === '你好') { options.onOutput?.('你好，可以一起讨论写作思路。'); return { output: '你好，可以一起讨论写作思路。' }; }
    const client = new StreamableHttpMcpClient('writing', options.mcpContext.markdownWriting, { signal: options.signal }); await client.start();
    const call = async (name, args) => { const result = await client.callTool(name, args); if (result.isError) throw new Error(result.content); return JSON.parse(result.content); };
    try {
      const doc = await call('read_document', {});
      if (question.includes('等待')) { waiting = 'ready'; await Promise.race([waitForRelease(), new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true }))]); }
      if (question.includes('继续')) await call('append_document', { version: doc.version, content: '## 下一步\n继续交流创作。' });
      else {
        const updated = await call('update_document', { version: doc.version, content: '# AI 方案\n\n第一版内容。' });
        await call('append_document', { version: updated.version, content: '## 总结\n第二次修改。' });
      }
      options.onOutput?.('已写入'); return { output: '已写入当前文档，可以继续交流。' };
    } finally { client.close(); }
  } });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const { chromium } = require('playwright-core'); const browser = await chromium.launch({ headless: true, executablePath: executable });
  t.after(async () => { release?.(); for (const task of app.assistantTasks.values()) task.controller.abort(); await browser.close(); app.terminal.close(); await app.workerClient?.stop(); app.workerBroker?.close(); app.server.closeAllConnections(); await new Promise(resolve => app.server.close(resolve)); app.automation.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const first = app.automation.saveMarkdownDocument({ title: '创作一', content: '原始正文', categoryId: '' });
  const second = app.automation.saveMarkdownDocument({ title: '创作二', content: '另一篇原文', categoryId: '' });
  const page = await browser.newPage({ viewport: { width: 1500, height: 1000 } }); const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${app.server.address().port}/#markdown`);
  await page.getByTitle('打开 创作一', { exact: true }).click(); await page.locator('#markdown-ai-toggle').click();
  await page.locator('#markdown-ai-panel').waitFor({ state: 'visible' });
  const question = page.locator('#markdown-ai-question'); const input = page.locator('#markdown-input');
  const send = async text => { await question.fill(text); await question.press('Enter'); await page.waitForFunction(value => document.querySelector('#markdown-ai-question').value === '' && [...document.querySelectorAll('#markdown-ai-messages .user')].at(-1)?.textContent === value && !document.querySelector('#markdown-ai-send').disabled, text); };
  await send('你好'); assert.equal(await input.inputValue(), '原始正文');
  await send('生成并写入方案'); assert.match(await input.inputValue(), /第一版内容[\s\S]*第二次修改/);
  assert.match(app.automation.getMarkdownDocument(first.id).content, /第二次修改/);
  assert.equal(app.automation.getMarkdownDocument(second.id).content, '另一篇原文');
  await send('继续写作'); assert.match(await input.inputValue(), /下一步/);
  await page.locator('#markdown-ai-undo').click(); await page.waitForFunction(() => !document.querySelector('#markdown-input').value.includes('下一步'));
  assert.match(await input.inputValue(), /第二次修改/);
  await question.fill('等待后生成'); await question.press('Enter');
  await new Promise(resolve => { const timer = setInterval(() => { if (waiting) { clearInterval(timer); resolve(); } }, 20); });
  await input.fill('用户正在手动编辑的最新内容'); release();
  await page.locator('#markdown-ai-stop').waitFor({ state: 'hidden' });
  assert.equal(await input.inputValue(), '用户正在手动编辑的最新内容');
  assert.match(await page.locator('#markdown-ai-messages').textContent(), /未覆盖|文档已修改/);
  waiting = null; await question.fill('等待后生成'); await question.press('Enter');
  await new Promise(resolve => { const timer = setInterval(() => { if (waiting) { clearInterval(timer); resolve(); } }, 20); });
  await page.getByTitle('打开 创作二', { exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#markdown-title').value === '创作二');
  assert.equal(await input.inputValue(), '另一篇原文');
  assert.equal(await page.locator('#markdown-ai-messages .markdown-ai-message').count(), 0);
  await page.getByTitle('打开 创作一', { exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#markdown-title').value === '创作一');
  assert.ok(await page.locator('#markdown-ai-messages .markdown-ai-message').count() > 0);
  await page.reload(); await page.getByTitle('打开 创作一', { exact: true }).click(); await page.locator('#markdown-ai-toggle').click();
  assert.match(await page.locator('#markdown-ai-messages').textContent(), /你好/);
  await page.locator('#markdown-ai-clear').click(); assert.equal(await page.locator('#markdown-ai-messages .markdown-ai-message').count(), 0);
  assert.equal(await input.inputValue(), '用户正在手动编辑的最新内容'); assert.deepEqual(errors, []);
});
