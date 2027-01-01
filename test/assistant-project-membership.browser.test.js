'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright-core');
const { ConfigStore } = require('../src/config-store');
const { ExecutionStore } = require('../src/execution-store');
const { ExecutionEngine } = require('../src/execution-engine');
const { createApp } = require('./helpers/create-app');
const executable = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/chromium'].find(fs.existsSync);

test('unassigned is always available, chats move between groups and new chats inherit the active membership', { skip: !executable, timeout: 60000 }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-chat-membership-'));
  const firstRoot = path.join(directory, 'first'); const secondRoot = path.join(directory, 'second');
  fs.mkdirSync(firstRoot); fs.mkdirSync(secondRoot);
  let finish;
  let markStarted; const started = new Promise(resolve => { markStarted = resolve; });
  const app = createApp({ store: new ConfigStore(path.join(directory, 'state')), listener: { client: null, async start() {}, async stop() {} },
    agentRunner: () => new Promise(resolve => { finish = () => resolve({ output: '完成' }); markStarted(); }) });
  app.automation.saveSettings({ enabled: false, enabledMcps: [] });
  const first = app.automation.saveAssistantProject({ name: '项目一', directory: firstRoot });
  const second = app.automation.saveAssistantProject({ name: '项目二', directory: secondRoot });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ headless: true, executablePath: executable });
  t.after(async () => {
    finish?.(); await browser.close(); app.terminal.close(); await app.workerClient?.stop(); app.server.closeAllConnections();
    await new Promise(resolve => app.server.close(resolve)); app.automation.close(); fs.rmSync(directory, { recursive: true, force: true });
  });
  const page = await browser.newPage(); const errors = []; page.on('pageerror', error => errors.push(error.message));
  const chatA = 'project-chat-a-123456'; const chatB = 'project-chat-b-123456';
  await page.addInitScript(({ first, second, chatA, chatB }) => {
    if (localStorage.getItem('local-agent-assistant-chats-v2')) return;
    const now = new Date().toISOString();
    localStorage.setItem('local-agent-assistant-chats-v2', JSON.stringify({ activeChatId: chatA, chats: [
      { id: chatA, projectId: first.id, title: '会话甲', draft: '保留草稿', messages: [{ role: 'user', text: '项目一的历史消息' }], createdAt: now, updatedAt: now },
      { id: chatB, projectId: second.id, title: '会话乙', draft: '', messages: [{ role: 'user', text: '项目二的历史消息' }], createdAt: now, updatedAt: now },
    ] }));
    localStorage.setItem('local-agent-assistant-projects-collapsed-v1', JSON.stringify([second.id]));
  }, { first, second, chatA, chatB });
  await page.goto(`http://127.0.0.1:${app.server.address().port}/#assistant`);
  const group = id => page.locator(`.assistant-project-group[data-project-id="${id}"]`);
  const row = id => page.locator(`.assistant-conversation-row[data-chat-id="${id}"]`);
  const select = page.locator('#assistant-project-select');
  await group(second.id).waitFor();
  assert.equal(await group('').count(), 1);
  assert.equal(await page.locator('.assistant-project-group').last().getAttribute('data-project-id'), '');
  assert.equal(await select.locator('option[value=""]').textContent(), '未归属');
  assert.equal(await select.isEnabled(), true);
  await select.selectOption('');
  assert.equal(await group('').locator(`[data-chat-id="${chatA}"]`).count(), 1);
  assert.equal(await page.locator('#assistant-input').inputValue(), '保留草稿');
  await page.reload(); await group(second.id).waitFor();
  assert.equal(await select.inputValue(), '');
  await group(first.id).locator('.assistant-project-empty').click();
  assert.equal(await select.inputValue(), first.id);
  assert.equal(await group(first.id).locator('.assistant-project-empty').count(), 0);
  const firstEmpty = await page.evaluate(() => assistantState.activeChatId);
  await group(second.id).locator('.assistant-project-more').click();
  await group(second.id).getByRole('button', { name: '新建会话' }).click();
  assert.equal(await select.inputValue(), second.id);
  assert.ok(await group(second.id).locator('.assistant-conversation-row.active').isVisible());
  assert.ok(await row(firstEmpty).isVisible());
  const picker = page.locator('#assistant-new-chat-projects');
  await page.click('#assistant-new-chat-toggle');
  assert.equal(await picker.locator('[aria-current=true]').textContent(), '项目二');
  await picker.getByText('项目一', { exact: true }).click();
  assert.equal(await select.inputValue(), first.id);
  assert.ok(await picker.isHidden());
  await page.click('#assistant-new-chat-toggle');
  await picker.getByText('未归属', { exact: true }).click();
  assert.equal(await select.inputValue(), '');
  await row(chatA).locator('.assistant-conversation-open').click();
  assert.equal(await page.locator('#assistant-input').inputValue(), '保留草稿');
  await page.locator('#assistant-new-chat').click();
  assert.equal(await select.inputValue(), '');
  assert.equal(await group('').locator('.assistant-conversation-row').count(), 3);
  await select.selectOption(first.id);
  await page.locator('#assistant-input').fill('项目内草稿');
  await page.locator('#assistant-new-chat').click();
  assert.equal(await select.inputValue(), first.id);
  const activeId = await page.evaluate(() => assistantState.activeChatId);

  for (const target of [first.id, second.id, '']) {
    await row(chatA).dragTo(group(target).locator('.assistant-project-group-header'));
    await page.waitForFunction(({ chatA, target }) => assistantState.chats.find(chat => chat.id === chatA).projectId === target, { chatA, target });
    assert.equal(await group(target).locator(`[data-chat-id="${chatA}"]`).count(), 1);
    assert.equal(await group(target).locator('.assistant-project-chats').isVisible(), true);
    assert.equal(await page.evaluate(() => assistantState.activeChatId), activeId);
  }
  await row(chatA).locator('.assistant-conversation-open').click();
  assert.match(await page.locator('#assistant-messages').innerText(), /项目一的历史消息/);
  assert.equal(await page.locator('#assistant-input').inputValue(), '保留草稿');
  await page.reload(); await group(second.id).waitFor();
  assert.equal(await select.inputValue(), '');
  await select.selectOption(first.id);
  await page.locator('#assistant-input').fill('执行任务'); await page.locator('#assistant-send').click();
  await page.waitForFunction(() => document.querySelector('#assistant-project-select').disabled);
  assert.equal(await row(chatA).evaluate(element => element.draggable), false);
  await started; finish(); await page.locator('.assistant-message.pending').waitFor({ state: 'hidden' });
  assert.equal(await select.isEnabled(), true);
  assert.deepEqual(errors, []);
});

test('changing the general assistant project isolates engine sessions and restores the original session when returning', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-membership-session-'));
  const store = new ExecutionStore(directory); store.saveSettings({ enabled: false, agent: 'codex', enabledMcps: [] });
  t.after(() => { store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const runs = [];
  const engine = new ExecutionEngine({ store, agentRunner: async options => { runs.push(options); return { output: 'done', sessionId: `session-${runs.length}` }; } });
  const first = { id: 'first-project-123', name: '一', directory };
  const second = { id: 'second-project-123', name: '二', directory };
  const ask = project => engine.assistantChat('继续工作', 'membership-session-chat-1234', { project });
  await ask(first); await ask(first); await ask(second); await ask(null); await ask(first);
  assert.deepEqual(runs.map(run => run.sessionId), ['', 'session-1', '', '', 'session-2']);
  engine.resetAssistantChat('membership-session-chat-1234'); await ask(first);
  assert.equal(runs.at(-1).sessionId, '');
});
