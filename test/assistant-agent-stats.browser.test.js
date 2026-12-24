'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright-core');
const { ConfigStore } = require('../src/config-store');
const { AssistantHistory } = require('../src/assistant-history');
const { createApp } = require('./helpers/create-app');
const executablePath = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/chromium'].find(fs.existsSync);

test('late stats responses never duplicate role details and stats have a compact responsive layout with retry on failure', { skip: !executablePath, timeout: 60000 }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-stats-browser-'));
  const app = createApp({ store: new ConfigStore(directory), listener: { client: null, async start() {}, async stop() {} } });
  app.automation.saveSettings({ enabled: false, enabledMcps: [] });
  const first = app.automation.saveAssistantAgent({ name: '开发助手', instructions: '开发职责内容' });
  const second = app.automation.saveAssistantAgent({ name: '测试助手', instructions: '测试职责内容' });
  const history = new AssistantHistory(app.automation.db, 'client');
  const chatId = 'agent-stats-browser-chat';
  history.saveChat(chatId, {});
  for (let i = 0; i < 2; i++) history.saveMessage(chatId, { id: `reply-${i}`, taskId: `task-${i}`, turnId: `turn-${i}`, role: 'assistant',
    text: '测试完成', assistantTarget: { id: second.id }, createdAt: new Date().toISOString() }, { server: true });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ executablePath, headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  t.after(async () => {
    await browser.close(); app.terminal.close(); await app.workerClient?.stop(); app.server.closeAllConnections();
    await new Promise(resolve => app.server.close(resolve)); app.automation.close(); fs.rmSync(directory, { recursive: true, force: true });
  });
  const waiting = [];
  await page.route('**/api/assistant/agent-stats?*', route => { waiting.push(route); });
  await page.goto(`http://127.0.0.1:${app.server.address().port}/#assistant-agents`);
  await page.waitForFunction(() => document.querySelectorAll('.assistant-agent-card').length === 2);
  await page.evaluate(() => window.loadAssistantAgents());
  await page.locator('.assistant-agent-card').filter({ hasText: '开发助手' }).click();
  await page.locator('.assistant-agent-card').filter({ hasText: '测试助手' }).click();
  assert.equal(await page.locator('.profile-instructions-section').count(), 1);
  assert.equal(await page.locator('.assistant-agent-stats-layout').count(), 1);
  await page.waitForFunction(() => document.querySelector('.assistant-agent-detail-title h2')?.textContent === '测试助手');
  // All requests were deliberately held while renders and selections changed.
  // Resolve them newest first so old responses arrive after the selected role.
  while (waiting.length) {
    const route = waiting.pop(); const response = await route.fetch(); const data = await response.json();
    if (new URL(route.request().url()).searchParams.get('agentId') === first.id) data.stats.totalExecutions = 99;
    await route.fulfill({ response, json: data });
  }
  await page.locator('.assistant-agent-stat-card').last().waitFor();
  const total = page.locator('[data-stat-type="totalExecutions"] .assistant-agent-stat-value');
  assert.equal(await total.textContent(), '2');
  assert.equal(await page.locator('.profile-instructions-section').count(), 1);
  assert.equal(await page.locator('.assistant-agent-stats-layout').count(), 1);
  assert.equal((await page.locator('.assistant-agent-instructions-preview').textContent()).trim(), '测试职责内容');
  const cards = await page.locator('.assistant-agent-stat-card').evaluateAll(items => items.map(item => ({ top: item.offsetTop, left: item.offsetLeft, width: item.offsetWidth })));
  assert.equal(new Set(cards.map(card => card.top)).size, 1);
  assert.ok(cards[1].left > cards[0].left);
  assert.ok((await page.locator('.assistant-agent-stats-layout').boundingBox()).height < 200);
  await page.setViewportSize({ width: 720, height: 900 });
  const columns = await page.locator('.assistant-agent-stats-grid').evaluate(grid => getComputedStyle(grid).gridTemplateColumns.split(' ').length);
  assert.equal(columns, 2);
  await page.unroute('**/api/assistant/agent-stats?*');
  await page.route('**/api/assistant/agent-stats?*', route => route.fulfill({ status: 503, json: { error: '连接暂时不可用' } }));
  await page.evaluate(() => window.loadAssistantAgents());
  await page.locator('.assistant-agent-stats-status.error').waitFor();
  assert.equal(await page.locator('.assistant-agent-stat-card').count(), 0);
  assert.equal(await page.locator('.profile-instructions-section').count(), 1);
  await page.unroute('**/api/assistant/agent-stats?*');
  await page.locator('.assistant-agent-stats-status').getByRole('button', { name: '重试' }).click();
  await page.waitForFunction(() => document.querySelector('[data-stat-type="totalExecutions"] .assistant-agent-stat-value')?.textContent === '2');
  assert.deepEqual(errors, []);
});
