'use strict';

// Opt-in: uses the installed CLI and its configured model account.
// LOCAL_AGENT_TEST_CLAUDE=1 node --test test/claude-panels.integration.test.js
// LOCAL_AGENT_TEST_CODEX=1 node --test test/claude-panels.integration.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('./helpers/create-app');
const { ConfigStore } = require('../src/config-store');
const { findAgentCommand } = require('../src/agent-discovery');
const executablePath = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/chromium'].find(file => fs.existsSync(file));

for (const agent of ['claude', 'codex']) test(`real ${agent} reads browser log content and writes the selected Markdown document through scoped MCP tools`, {
  skip: process.env[`LOCAL_AGENT_TEST_${agent.toUpperCase()}`] !== '1' || !executablePath || !findAgentCommand(agent), timeout: 180000,
}, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-panels-integration-'));
  const app = createApp({ store: new ConfigStore(directory), listener: { client: null, async start() {}, async stop() {} } });
  app.automation.saveSettings({ agent, model: '', enabledMcps: [] });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  let browser;
  t.after(async () => {
    for (const task of app.assistantTasks.values()) task.controller.abort();
    await browser?.close(); app.terminal.close(); await app.workerClient?.stop(); app.workerBroker?.close();
    app.server.closeAllConnections(); await new Promise(resolve => app.server.close(resolve)); app.automation.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  browser = await require('playwright-core').chromium.launch({ executablePath, headless: true });
  const page = await browser.newPage({ viewport: { width: 1500, height: 1000 } });
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  const document = app.automation.saveMarkdownDocument({ title: '真实 Claude 创作测试', content: '初始正文', categoryId: '' });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  await page.goto(base + '/#logs');
  await page.locator('#log-file-menu > summary').click(); await page.locator('#log-new').click();
  await page.locator('.log-editor-document:not([hidden]) .cm-content').click();
  await page.keyboard.insertText('INFO application started\nERROR PRIVATE_LOG_731954 connection timed out');
  await page.locator('#log-ai-toggle').click();
  await page.locator('#log-ai-question').fill('分析当前日志，用一句话说明错误码和异常原因。');
  const analysisDone = page.waitForResponse(response => response.url().endsWith('/api/text-analysis/chat') && response.request().method() === 'POST');
  await page.locator('#log-ai-question').press('Enter');
  const analysis = await analysisDone; await analysis.finished();
  await page.waitForFunction(() => document.querySelector('#log-ai-stop').hidden);
  assert.match(await page.locator('#log-ai-messages .assistant').last().textContent(), /PRIVATE_LOG_731954/);
  assert.match(await analysis.text(), /正在读取日志|正在检索日志/);
  t.diagnostic(`Real ${agent} retrieved the private marker from the browser log through MCP.`);

  await page.goto(base + '/#markdown'); await page.getByTitle('打开 真实 Claude 创作测试', { exact: true }).click();
  await page.locator('#markdown-ai-toggle').click();
  await page.locator('#markdown-ai-question').fill('将当前文档重写为三行 Markdown，内容包含 CLAUDE_WRITE_491736 和一个 graph TD 的 Mermaid 图。不更改标题，直接写入，无需确认。');
  const writingDone = page.waitForResponse(response => response.url().endsWith('/api/markdown-ai/chat') && response.request().method() === 'POST');
  await page.locator('#markdown-ai-question').press('Enter');
  const writing = await writingDone; await writing.finished();
  await page.waitForFunction(() => document.querySelector('#markdown-ai-stop').hidden);
  const saved = app.automation.getMarkdownDocument(document.id);
  assert.match(saved.content, /CLAUDE_WRITE_491736/); assert.match(saved.content, /```mermaid/);
  assert.equal(await page.locator('#markdown-input').inputValue(), saved.content);
  assert.match(await writing.text(), /event: write-request/);
  assert.deepEqual(errors, []);
  t.diagnostic(`Real ${agent} wrote the selected document; persisted content matches the editor.`);
});
