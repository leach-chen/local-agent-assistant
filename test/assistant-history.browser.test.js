'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright-core');
const { ConfigStore } = require('../src/config-store');
const { createApp } = require('./helpers/create-app');
const { AssistantHistory } = require('../src/assistant-history');
const executable = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/chromium'].find(fs.existsSync);
const KEY = 'local-agent-assistant-chats-v2';

test('history migrates over 200 browser messages, pages older records and survives clearing browser data', { skip: !executable, timeout: 90000 }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'history-browser-'));
  const app = createApp({ store: new ConfigStore(directory), listener: { client: null, async start() {}, async stop() {} },
    agentRunner: async () => ({ output: '数据库回复' }) });
  app.automation.saveSettings({ enabled: false, enabledMcps: [] });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  let browser;
  t.after(async () => {
    await browser?.close(); app.terminal.close(); await app.workerClient?.stop(); app.server.closeAllConnections();
    await new Promise(resolve => app.server.close(resolve)); app.automation.close(); fs.rmSync(directory, { recursive: true, force: true });
  });
  browser = await chromium.launch({ executablePath: executable, headless: true });
  const context = await browser.newContext(); const page = await context.newPage(); const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const chatId = 'migrated-history-12345678'; const date = '2026-01-01T00:00:00.000Z';
  await page.addInitScript(({ chatId, date, KEY }) => {
    if (localStorage.getItem('seeded-history')) return;
    localStorage.setItem('seeded-history', 'true');
    localStorage.setItem(KEY, JSON.stringify({ activeChatId: chatId, chats: [{ id: chatId, title: '历史迁移', draft: '', projectId: '', skillIds: [],
      createdAt: date, updatedAt: date, messages: Array.from({ length: 230 }, (_, index) => ({ role: index % 2 ? 'assistant' : 'user', text: `历史-${index}`, createdAt: date })) }] }));
  }, { chatId, date, KEY });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  await page.goto(base + '/#assistant');
  try { await page.waitForFunction(() => !document.querySelector('#assistant-input').disabled); }
  catch (error) { t.diagnostic(JSON.stringify({ errors, status: await page.locator('#assistant-status').textContent(), count: app.automation.db.prepare('SELECT COUNT(*) AS n FROM assistant_chat_messages').get().n })); throw error; }
  const history = new AssistantHistory(app.automation.db, 'client');
  assert.equal(history.page(chatId).messageCount, 230);
  assert.equal(await page.locator('.assistant-message').count(), 50);
  await page.getByRole('button', { name: '加载更早消息' }).click();
  await page.waitForFunction(() => document.querySelectorAll('.assistant-message').length === 100);
  assert.match(await page.locator('#assistant-messages').textContent(), /历史-130/);
  // A database failure leaves a retry action and an outbox, not an empty saved state.
  await page.route('**/api/assistant/history/*', route => route.request().method() === 'PATCH'
    ? route.fulfill({ status: 503, json: { error: 'temporary database failure' } }) : route.continue());
  await page.locator('#assistant-input').fill('保留草稿');
  await page.locator('#assistant-history-retry').waitFor();
  assert.equal(history.page(chatId).messageCount, 230);
  await page.unroute('**/api/assistant/history/*');
  await page.locator('#assistant-history-retry').click();
  await page.waitForFunction(() => document.querySelector('#assistant-history-retry').hidden);
  await page.locator('#assistant-input').fill('继续'); await page.locator('#assistant-send').click();
  await page.waitForFunction(() => document.querySelector('.assistant-message.assistant:last-child')?.textContent.includes('数据库回复') && document.querySelector('#assistant-stop').hidden);
  assert.equal(history.page(chatId).messageCount, 232);
  await page.evaluate(() => assistantHistory.flush());
  await page.evaluate(KEY => localStorage.removeItem(KEY), KEY);
  await page.reload(); await page.waitForFunction(() => !document.querySelector('#assistant-input').disabled);
  assert.match(await page.locator('#assistant-messages').textContent(), /数据库回复/);
  assert.equal(history.page(chatId).messageCount, 232);
  // A different browser profile has no localStorage but reads the same database.
  const other = await browser.newContext(); const otherPage = await other.newPage();
  await otherPage.goto(base + '/#assistant'); await otherPage.waitForFunction(() => !document.querySelector('#assistant-input').disabled);
  assert.match(await otherPage.locator('#assistant-messages').textContent(), /数据库回复/);
  assert.deepEqual(errors, []);
});
