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

async function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-composer-'));
  const jobs = [];
  const app = createApp({ store: new ConfigStore(directory), listener: { client: null, async start() {}, async stop() {} },
    agentRunner: options => new Promise((resolve, reject) => {
      jobs.push({ options, finish: text => resolve({ output: text }) });
      options.signal.addEventListener('abort', () => reject(new Error('已取消')), { once: true });
    }) });
  app.automation.saveSettings({ enabled: false, enabledMcps: [] });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ executablePath, headless: true });
  const page = await browser.newPage({ viewport: { width: 1366, height: 768 } });
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  const requests = []; page.on('request', request => { if (request.url().includes('/history')) requests.push(request.url()); });
  page.on('response', response => { if (response.url().includes('/history')) requests.push(response.status()); });
  t.after(async () => {
    if (!t.passed) t.diagnostic(JSON.stringify({ requests, errors, state: await page.evaluate(() => ({ status: document.querySelector('#assistant-status')?.textContent, ready: assistantHistory?.ready, initializing: !!assistantHistory.initializing, chats: assistantState.chats.map(chat => ({ id: chat.id, loaded: chat._historyLoaded })) })) }));
    for (const task of app.assistantTasks.values()) task.controller.abort();
    await browser.close(); app.terminal.close(); await app.workerClient?.stop(); app.server.closeAllConnections();
    await new Promise(resolve => app.server.close(resolve)); app.automation.close(); fs.rmSync(directory, { recursive: true, force: true });
    assert.deepEqual(errors, []);
  });
  return { app, page, jobs, history: new AssistantHistory(app.automation.db, 'client'), url: `http://127.0.0.1:${app.server.address().port}/#assistant` };
}

test('project branch stays hidden for plain folders and survives a project list refresh during Git lookup', { skip: !executablePath, timeout: 60000 }, async t => {
  const { app, page, url } = await fixture(t);
  const root = app.automation.directory;
  const gitDir = fs.mkdtempSync(path.join(root, 'repo-'));
  const { execFileSync } = require('node:child_process');
  execFileSync('git', ['init', '-q', gitDir]);
  execFileSync('git', ['-C', gitDir, 'symbolic-ref', 'HEAD', 'refs/heads/test-branch']);
  const plain = app.automation.saveAssistantProject({ name: '普通目录', directory: root });
  const git = app.automation.saveAssistantProject({ name: 'Git 项目', directory: gitDir });
  await page.goto(url);
  await page.waitForFunction(() => assistantHistory.ready && assistantProjectsLoaded);
  const select = page.locator('#assistant-project-select');
  const branch = page.locator('#assistant-project-branch');
  const gitButton = page.locator('#assistant-project-git');
  const preview = page.locator('#assistant-project-preview');
  assert.ok(await preview.isHidden());
  assert.ok(await gitButton.isHidden());
  fs.writeFileSync(path.join(gitDir, 'test.txt'), 'test');
  fs.writeFileSync(path.join(gitDir, '.env'), 'ignored');
  await select.selectOption(plain.id);
  await page.waitForFunction(id => assistantProjectById(id)?.branch === '', plain.id);
  assert.ok(await branch.isHidden());
  assert.ok(await gitButton.isHidden());
  assert.ok(await preview.isVisible());
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  await page.route(`**/api/assistant/projects/${git.id}/status`, async route => {
    await gate;
    await route.continue();
  });
  await select.selectOption(git.id);
  await page.evaluate(() => refreshAssistantProjects());
  assert.ok(await branch.isHidden());
  release();
  await branch.filter({ hasText: 'test-branch' }).waitFor();
  assert.equal(await page.locator('#assistant-git-count').textContent(), '1');
  assert.ok(await gitButton.isVisible());
  const row = page.locator('.assistant-project-context');
  assert.ok(await row.evaluate(el => el.scrollWidth <= el.clientWidth));
  if (process.env.WB_SCREENSHOT) await row.screenshot({path:path.join(os.tmpdir(),'wb-entries.png')});
  await page.locator('.assistant-chat-pane').evaluate(el => el.style.maxWidth='460px');
  assert.ok(await preview.locator('span').isHidden());
  assert.ok(await row.evaluate(el => el.scrollWidth <= el.clientWidth));
  if (process.env.WB_SCREENSHOT) await row.screenshot({path:path.join(os.tmpdir(),'wb-entries-small.png')});
  await page.locator('.assistant-chat-pane').evaluate(el=>el.style.maxWidth='');
  await gitButton.click();
  await page.frameLocator('iframe[data-tool="git"]').getByText(/test.txt/).waitFor();
  await page.locator('#assistant-tool-close').click();
  await preview.click();
  await page.frameLocator('iframe[data-tool="preview"]').getByText('选择 HTML').waitFor();
  await page.locator('#assistant-tool-close').click();
  await select.selectOption(plain.id);
  assert.ok(await branch.isHidden());
  await page.reload();
  await page.waitForFunction(id => assistantProjectById(id)?.branch === '', plain.id);
  assert.ok(await branch.isHidden());
});

test('saved agents and orchestrations survive delayed options, reloads and failed target refreshes', { skip: !executablePath, timeout: 60000 }, async t => {
  const { app, page, history, url } = await fixture(t);
  const agent = app.automation.saveAssistantAgent({ name: '研发助手', instructions: '开发功能' });
  const flow = app.automation.saveAssistantAgent({ name: '交付流程', kind: 'orchestration', steps: [{ agentId: agent.id, prompt: '完成需求' }] });
  const chatId = 'saved-agent-composer-1234';
  history.saveChat(chatId, { assistantTarget: agent.id });
  let release; let gate = new Promise(resolve => { release = resolve; });
  for (const endpoint of ['agents', 'targets']) await page.route(`**/api/assistant/${endpoint}`, async route => { await gate; await route.continue(); });
  await page.goto(url);
  await page.waitForFunction(() => assistantHistory.ready);
  assert.equal(await page.locator('#assistant-target-select').inputValue(), agent.id);
  assert.match(await page.locator('#assistant-target-select option:checked').textContent(), /加载/);
  await page.locator('#assistant-input').fill('加载期间保留选择');
  await page.evaluate(() => assistantHistory.flush());
  assert.equal(history.page(chatId).chat.assistantTarget, agent.id);
  release();
  await page.waitForFunction(id => document.querySelector('#assistant-target-select option:checked')?.textContent === '研发助手' && document.querySelector('#assistant-target-select').value === id, agent.id);
  await page.locator('#assistant-target-select').selectOption(flow.id);
  await page.evaluate(() => assistantHistory.flush());
  gate = new Promise(resolve => { release = resolve; });
  await page.reload(); await page.waitForFunction(() => assistantHistory.ready);
  assert.equal(await page.locator('#assistant-target-select').inputValue(), flow.id);
  release();
  await page.waitForFunction(() => document.querySelector('#assistant-target-select option:checked')?.textContent === '交付流程');
  for (const endpoint of ['agents', 'targets']) {
    await page.unroute(`**/api/assistant/${endpoint}`);
    await page.route(`**/api/assistant/${endpoint}`, route => route.fulfill({ status: 503, json: { error: '暂时不可用' } }));
  }
  await page.reload(); await page.waitForFunction(() => assistantHistory.ready && document.querySelector('#assistant-target-select').dataset.targetsError);
  assert.equal(await page.locator('#assistant-target-select').inputValue(), flow.id);
  await page.evaluate(() => assistantHistory.flush());
  assert.equal(history.page(chatId).chat.assistantTarget, flow.id);
  for (const endpoint of ['agents', 'targets']) await page.unroute(`**/api/assistant/${endpoint}`);
  app.automation.saveAssistantAgent({ ...flow, enabled: false });
  await page.evaluate(() => window.loadAssistantTargets());
  assert.equal(await page.locator('#assistant-target-select').inputValue(), flow.id);
  assert.match(await page.locator('#assistant-target-select option:checked').textContent(), /停用或删除/);
  await page.locator('#assistant-send').click();
  assert.equal(await page.locator('.assistant-message.pending').count(), 0);
  assert.match(await page.locator('#assistant-status').textContent(), /重新选择/);
});

test('streamed output preserves the history viewport and resumes following when the user returns to the bottom', { skip: !executablePath, timeout: 60000 }, async t => {
  const { page, history, jobs, url } = await fixture(t);
  const chatId = 'scrolling-composer-1234';
  history.sync(chatId, { messages: Array.from({ length: 40 }, (_, i) => ({ id: `old-${i}`, role: i % 2 ? 'assistant' : 'user', text: `历史消息 ${i}\n第二行内容\n第三行内容` })) });
  await page.goto(url); await page.waitForFunction(() => assistantHistory.ready);
  await page.locator('#assistant-input').fill('继续开发'); await page.locator('#assistant-send').click();
  await page.locator('.assistant-message.pending').waitFor();
  const metrics = () => page.locator('#assistant-messages').evaluate(list => ({ top: list.scrollTop, gap: list.scrollHeight - list.clientHeight - list.scrollTop }));
  await page.waitForFunction(() => document.querySelector('#assistant-messages').scrollHeight > 1000);
  jobs[0].options.onOutput?.('开始执行\n'.repeat(30));
  await page.waitForFunction(() => document.querySelector('.assistant-streamed-reply')?.textContent.includes('开始执行'));
  assert.ok((await metrics()).gap < 3);
  await page.locator('#assistant-messages').evaluate(list => { list.scrollTop = 450; });
  await page.waitForFunction(() => !assistantMessageViewport.followLatest);
  const before = await metrics();
  for (let i = 0; i < 3; i++) {
    jobs[0].options.onOutput?.(`继续执行-${i}\n`.repeat(10));
    await page.waitForFunction(i => document.querySelector('.assistant-streamed-reply')?.textContent.includes(`继续执行-${i}`), i);
    assert.ok(Math.abs((await metrics()).top - before.top) < 3);
  }
  // An asynchronous Markdown/layout change must also respect the reader's position.
  await page.locator('.assistant-message.pending').evaluate(item => { item.style.paddingBottom = '120px'; });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.ok(Math.abs((await metrics()).top - before.top) < 3);
  await page.locator('#assistant-messages').evaluate(list => { list.scrollTop = list.scrollHeight; });
  await page.waitForFunction(() => assistantMessageViewport.followLatest);
  jobs[0].options.onOutput?.('末尾新内容\n'.repeat(30));
  await page.waitForFunction(() => document.querySelector('.assistant-streamed-reply')?.textContent.includes('末尾新内容'));
  assert.ok((await metrics()).gap < 3);
  await page.locator('#assistant-messages').evaluate(list => { list.scrollTop = 600; });
  await page.waitForFunction(() => !assistantMessageViewport.followLatest);
  jobs[0].finish('开发完成\n'.repeat(40));
  await page.locator('.assistant-message.pending').waitFor({ state: 'hidden' });
  assert.ok(Math.abs((await metrics()).top - 600) < 3);
  await page.locator('#assistant-new-chat').click();
  assert.equal(await page.locator('.assistant-empty').count(), 1);
  await page.locator(`[data-chat-id="${chatId}"] .assistant-conversation-open`).click();
  await page.waitForFunction(() => document.querySelector('#assistant-messages').scrollHeight - document.querySelector('#assistant-messages').clientHeight - document.querySelector('#assistant-messages').scrollTop < 3);
});

test('refresh opens cached and asynchronously loaded history at the latest message', { skip: !executablePath, timeout: 60000 }, async t => {
  const { page, history, url } = await fixture(t);
  const chatId = 'refresh-scroll-history-1234';
  history.sync(chatId, { messages: Array.from({ length: 100 }, (_, i) => ({ id: `history-${i}`, role: i % 2 ? 'assistant' : 'user', text: `历史消息 ${i}\n第二行\n第三行` })) });
  const saved = history.page(chatId);
  await page.addInitScript(({ chat, messages }) => {
    if (localStorage.getItem('seeded-scroll-history')) return;
    localStorage.setItem('seeded-scroll-history', 'true');
    localStorage.setItem('local-agent-assistant-chats-v2', JSON.stringify({ activeChatId: chat.id, sqliteCache: true, chats: [{ ...chat, messages }] }));
  }, { chat: saved.chat, messages: saved.messages.slice(-20) });
  let release; const gate = new Promise(resolve => { release = resolve; });
  await page.route('**/api/assistant/history', async route => { await gate; await route.continue(); });
  const gap = () => page.locator('#assistant-messages').evaluate(list => list.scrollHeight - list.clientHeight - list.scrollTop);
  let cachedGap;
  try {
    await page.goto(url);
    assert.equal(await page.locator('.assistant-message').count(), 20);
    cachedGap = await gap();
  } finally { release(); }
  await page.waitForFunction(() => assistantHistory.ready);
  assert.equal(await page.locator('.assistant-message').count(), 50);
  assert.ok((await gap()) < 3, 'loaded history opens at the latest message');
  assert.ok(cachedGap < 3, 'the browser cache also opens at the latest message');
  await page.locator('#assistant-messages').evaluate(list => { list.scrollTop = 0; });
  await page.waitForFunction(() => !assistantMessageViewport.followLatest);
  await page.reload(); await page.waitForFunction(() => assistantHistory.ready);
  assert.ok((await gap()) < 3, 'refresh resets the old reading position to the latest message');
  await page.goto(url.replace('#assistant', '#json'));
  await page.reload();
  await page.waitForFunction(() => assistantHistory.ready);
  await page.evaluate(() => { location.hash = '#assistant'; });
  await page.locator('#assistant-messages').waitFor({ state: 'visible' });
  assert.ok((await gap()) < 3, 'history loaded in a hidden page follows the latest message on opening');
});

test('the composer resizes upward with viewport limits and attachments appear above the text', { skip: !executablePath, timeout: 60000 }, async t => {
  const { page, url } = await fixture(t);
  await page.goto(url); await page.waitForFunction(() => assistantHistory.ready);
  await page.locator('#assistant-input').fill('保留输入内容');
  await page.locator('#assistant-file-input').setInputFiles({ name: 'requirements.md', mimeType: 'text/markdown', buffer: Buffer.from('# 附件要求') });
  await page.locator('.assistant-pending-attachment').waitFor();
  const input = page.locator('#assistant-input');
  assert.ok((await page.locator('#assistant-pending-attachments').boundingBox()).y < (await input.boundingBox()).y);
  const before = await input.boundingBox();
  const handle = page.locator('#assistant-input-resizer'); const rect = await handle.boundingBox();
  await page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2);
  await page.mouse.down(); await page.mouse.move(rect.x + rect.width / 2, rect.y - 130, { steps: 8 }); await page.mouse.up();
  const after = await input.boundingBox();
  assert.ok(after.height > before.height + 100);
  assert.ok(after.y < before.y);
  assert.equal(await input.inputValue(), '保留输入内容');
  await page.reload(); await page.waitForFunction(() => assistantHistory.ready);
  assert.ok(Math.abs((await input.boundingBox()).height - after.height) < 3);
  await handle.focus(); await page.keyboard.press('End');
  assert.ok((await input.boundingBox()).height <= 384);
  assert.ok((await page.locator('#assistant-messages').boundingBox()).height >= 139);
  await page.setViewportSize({ width: 1024, height: 600 });
  await page.waitForFunction(() => document.querySelector('#assistant-input').getBoundingClientRect().height <= 300);
  await handle.focus(); await page.keyboard.press('Home');
  assert.equal((await input.boundingBox()).height, 60);
});
