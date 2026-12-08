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
const executable = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/chromium'].find(fs.existsSync);

async function fixture(t, missingHelper = false) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-reply-recovery-'));
  const store = new ConfigStore(directory); const jobs = [];
  const file = path.join(store.paths.tmp, 'changed.js');
  const app = createApp({ store, listener: { client: null, async start() {}, async stop() {} },
    agentRunner: options => new Promise((resolve, reject) => {
      const parser = createStreamingOutputParser(() => {}, options.onProgress, options.progressContext);
      const item = { id: `change-${jobs.length}`, type: 'file_change', changes: [{ path: file, kind: 'update' }] };
      parser.write(JSON.stringify({ type: 'item.started', item }) + '\n');
      options.onOutput?.('已经更新文件，正在检查结果。'.repeat(4));
      options.signal.addEventListener('abort', () => reject(new Error('执行连接中断')), { once: true });
      jobs.push(() => {
        parser.write(JSON.stringify({ type: 'item.completed', item: { ...item, status: 'completed' } }) + '\n'); parser.end();
        resolve({ output: `开发已完成。文件：\`${file}:2\`。` });
      });
    }) });
  fs.mkdirSync(store.paths.tmp, { recursive: true }); fs.writeFileSync(file, '// file\nconst changed = true;\n');
  app.automation.saveSettings({ enabled: false, enabledMcps: [] });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ headless: true, executablePath: executable });
  t.after(async () => {
    for (const task of app.assistantTasks.values()) task.controller.abort();
    await browser.close(); app.terminal.close(); await app.workerClient?.stop(); app.server.closeAllConnections();
    await new Promise(resolve => app.server.close(resolve)); app.automation.close(); fs.rmSync(directory, { recursive: true, force: true });
  });
  const context = await browser.newContext();
  const page = await context.newPage(); const errors = []; page.on('pageerror', error => errors.push(error.message));
  if (missingHelper) await page.route('**/assistant-file-references.js', route => route.fulfill({ status: 404, json: { error: '未找到页面' } }));
  await page.goto(`http://127.0.0.1:${app.server.address().port}/#assistant`);
  const send = async () => {
    await page.locator('#assistant-input').fill('开发一个页面'); await page.locator('#assistant-send').click();
    await page.locator('.assistant-message.pending .assistant-changed-files .assistant-file-reference').waitFor();
  };
  return { app, page, browser, errors, jobs, send };
}

test('missing helper assets and Markdown rendering errors never discard a completed reply or file links', { skip: !executable, timeout: 60000 }, async t => {
  const { page, errors, jobs, send } = await fixture(t, true);
  await send();
  await page.locator('.assistant-message.pending .assistant-changed-files .assistant-file-reference').click();
  await page.locator('.assistant-source-preview').waitFor();
  assert.match(await page.locator('.assistant-source-preview').textContent(), /const changed = true/);
  await page.locator('#assistant-file-preview-close').click();
  jobs[0](); await page.locator('.assistant-message.pending').waitFor({ state: 'hidden' });
  assert.match(await page.locator('.assistant-message.assistant').textContent(), /开发已完成/);
  await send();
  await page.evaluate(() => { window.marked.parse = () => { throw new Error('模拟格式渲染异常'); }; });
  jobs[1](); await page.locator('.assistant-message.pending').waitFor({ state: 'hidden' });
  assert.equal(await page.locator('.assistant-message.assistant').count(), 2);
  await page.reload();
  await page.locator('.assistant-message.assistant').last().waitFor();
  assert.equal(await page.locator('.assistant-message.assistant').count(), 2);
  assert.equal(await page.locator('.assistant-execution-recovery-note').count(), 0);
  assert.match(await page.locator('.assistant-message.assistant').last().textContent(), /开发已完成/);
  assert.deepEqual(errors, []);
});

test('a task completed while its page is closed is recovered on reopening without a second submission', { skip: !executable, timeout: 60000 }, async t => {
  const { app, page, errors, jobs, send } = await fixture(t);
  await send();
  await page.waitForFunction(() => JSON.parse(localStorage.getItem('local-agent-assistant-chats-v2')).chats.some(chat => chat.pendingResponse?.taskId));
  const url = page.url(); const context = page.context();
  await page.close();
  assert.equal(app.assistantTasks.size, 1);
  jobs[0]();
  for (let attempt = 0; app.assistantTasks.size && attempt < 100; attempt++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(app.assistantTasks.size, 0);
  const restored = await context.newPage();
  await restored.goto(url);
  await restored.waitForFunction(() => document.querySelector('.assistant-message.assistant')?.textContent.includes('开发已完成'));
  assert.equal(await restored.locator('.assistant-message.assistant').count(), 1);
  assert.equal(jobs.length, 1);
  await restored.reload();
  await restored.waitForFunction(() => document.querySelector('.assistant-message.assistant')?.textContent.includes('开发已完成'));
  assert.equal(await restored.locator('.assistant-message.assistant').count(), 1);
  assert.equal(jobs.length, 1);
  assert.deepEqual(errors, []);
});

test('after refresh an active background task can still be stopped from the restored chat', { skip: !executable, timeout: 60000 }, async t => {
  const { app, page, errors, jobs, send } = await fixture(t);
  await send(); await page.reload();
  await page.waitForFunction(() => !document.querySelector('#assistant-stop').disabled);
  await page.locator('#assistant-stop').click();
  await page.locator('.assistant-message.pending').waitFor({ state: 'hidden' });
  assert.equal(app.assistantTasks.size, 0); assert.equal(jobs.length, 1);
  assert.match(await page.locator('.assistant-message.error').textContent(), /任务已终止/);
  assert.equal(await page.locator('.assistant-changed-files .assistant-file-reference').count(), 1);
  assert.deepEqual(errors, []);
});

test('refresh restores a running task without aborting or duplicating it, then receives the final reply', { skip: !executable, timeout: 60000 }, async t => {
  const { app, page, errors, jobs, send } = await fixture(t);
  await send();
  await page.waitForFunction(() => JSON.parse(localStorage.getItem('local-agent-assistant-chats-v2')).chats.some(chat => chat.pendingResponse?.text.includes('已经更新文件')));
  await page.reload();
  await page.locator('.assistant-message.pending .assistant-changed-files').waitFor();
  assert.equal(app.assistantTasks.size, 1);
  assert.equal(jobs.length, 1);
  assert.equal(await page.locator('.assistant-execution-recovery-note').count(), 0);
  assert.match(await page.locator('.assistant-message.pending').textContent(), /已经更新文件/);
  await page.locator('.assistant-changed-files .assistant-file-reference').click();
  await page.locator('.assistant-source-preview').waitFor();
  await page.locator('#assistant-file-preview-close').click();
  await page.reload(); await page.locator('.assistant-message.pending .assistant-changed-files').waitFor();
  assert.equal(app.assistantTasks.size, 1);
  jobs[0](); await page.locator('.assistant-message.pending').waitFor({ state: 'hidden' });
  assert.equal(await page.locator('.assistant-message.assistant').count(), 1);
  assert.match(await page.locator('.assistant-message.assistant').textContent(), /开发已完成/);
  await page.reload(); await page.locator('.assistant-message.assistant').waitFor();
  assert.equal(await page.locator('.assistant-message.assistant').count(), 1);
  assert.equal(app.assistantTasks.size, 0);
  assert.deepEqual(errors, []);
});

test('recovery retries broken JSON responses and transient server failures while the task keeps running', { skip: !executable, timeout: 60000 }, async t => {
  const { app, page, errors, jobs, send } = await fixture(t);
  await send();
  let polls = 0;
  let healthyRequest;
  const healthyRequestSeen = new Promise(resolve => { healthyRequest = resolve; });
  await page.route('**/api/assistant/tasks?*', async route => {
    polls++;
    if (polls === 1) return route.fulfill({ status: 200, contentType: 'application/json', body: '{"task":' });
    if (polls === 2) return route.fulfill({ status: 503, json: { error: '服务暂时不可用' } });
    await route.continue(); healthyRequest();
  });
  await page.reload();
  await page.waitForFunction(() => document.querySelector('.assistant-execution-current')?.textContent.includes('重新连接'));
  assert.equal(await page.locator('.assistant-message.error').count(), 0);
  assert.equal(await page.locator('.assistant-execution-recovery-note').count(), 0);
  await healthyRequestSeen;
  await page.waitForFunction(() => document.querySelector('.assistant-execution-current')?.textContent.includes('更新文件'));
  assert.ok(polls >= 3); assert.equal(app.assistantTasks.size, 1);
  jobs[0](); await page.locator('.assistant-message.pending').waitFor({ state: 'hidden' });
  assert.match(await page.locator('.assistant-message.assistant').textContent(), /开发已完成/);
  assert.equal(jobs.length, 1); assert.deepEqual(errors, []);
});

test('a previously disconnected message is reconciled with its completed backend task without resubmitting work', { skip: !executable, timeout: 60000 }, async t => {
  const { app, page, errors, jobs, send } = await fixture(t);
  await send(); jobs[0](); await page.locator('.assistant-message.pending').waitFor({ state: 'hidden' });
  await page.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem('local-agent-assistant-chats-v2'));
    const chat = saved.chats.find(chat => chat.id === saved.activeChatId);
    const reply = chat.messages.at(-1);
    chat.messages[chat.messages.length - 1] = { role: 'assistant', text: 'Failed to fetch', interrupted: true,
      createdAt: reply.createdAt, executionTrace: { ...reply.executionTrace, outcome: 'stopped' } };
    localStorage.setItem('local-agent-assistant-chats-v2', JSON.stringify(saved));
  });
  await page.reload();
  await page.waitForFunction(() => document.querySelector('.assistant-message.assistant')?.textContent.includes('开发已完成'));
  assert.equal(await page.locator('.assistant-message.assistant').count(), 1);
  assert.equal(await page.locator('.assistant-execution-recovery-note').count(), 0);
  assert.equal(jobs.length, 1); assert.equal(app.assistantTasks.size, 0);
  await page.reload(); await page.locator('.assistant-message.assistant').waitFor();
  assert.equal(await page.locator('.assistant-message.assistant').count(), 1);
  assert.deepEqual(errors, []);
});
