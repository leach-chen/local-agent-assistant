'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { chromium } = require('playwright-core');
const { ConfigStore } = require('../src/config-store');
const { createApp } = require('./helpers/create-app');
const executablePath = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/chromium'].find(fs.existsSync);

async function fixture(t, steer = false) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-followup-browser-'));
  const jobs = [];
  const app = createApp({ store: new ConfigStore(directory), listener: { client: null, async start() {}, async stop() {} },
    agentRunner: options => new Promise((resolve, reject) => {
      const job = { options, supplements: [], finish: text => resolve({ output: text, sessionId: 'followup-session' }) };
      options.onOutput?.('正在执行原任务，已有文件更新。');
      options.signal.addEventListener('abort', () => reject(new Error('已取消')), { once: true });
      jobs.push(job);
      if (steer) options.onControl?.({ mode: 'steer', async steer(input) { job.supplements.push(input); return true; } });
    }) });
  app.automation.saveSettings({ enabled: false, enabledMcps: [] });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ headless: true, executablePath });
  const context = await browser.newContext(); const page = await context.newPage();
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  t.after(async () => {
    for (const task of app.assistantTasks.values()) task.controller.abort();
    await browser.close(); app.terminal.close(); await app.workerClient?.stop(); app.server.closeAllConnections();
    await new Promise(resolve => app.server.close(resolve)); app.automation.close(); fs.rmSync(directory, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${app.server.address().port}/#assistant`;
  await page.goto(url);
  const send = async text => {
    await page.locator('#assistant-input').fill(text); await page.locator('#assistant-send').click();
    await page.waitForFunction(() => !document.querySelector('#assistant-send').disabled);
  };
  await send('开发一个页面'); await page.locator('.assistant-message.pending').waitFor();
  return { app, page, context, url, jobs, send, errors };
}

test('queued supplements with attachments survive refresh, complete in order and never replay the original task', { skip: !executablePath, timeout: 60000 }, async t => {
  const { page, jobs, send, errors } = await fixture(t);
  assert.match(await page.locator('#assistant-send').textContent(), /补充/);
  await send('按钮改为蓝色');
  await page.locator('[data-followup-status="queued"]').waitFor();
  assert.equal(jobs.length, 1); assert.equal(jobs[0].options.signal.aborted, false);
  await page.locator('#assistant-file-input').setInputFiles({ name: 'requirements.md', mimeType: 'text/markdown', buffer: Buffer.from('# 附加要求') });
  await page.locator('.assistant-pending-attachment').waitFor();
  await send('按照附件补充测试');
  await page.waitForFunction(() => document.querySelectorAll('[data-followup-status="queued"]').length === 2);
  await page.reload();
  await page.waitForFunction(() => document.querySelectorAll('[data-followup-status="queued"]').length === 2);
  assert.equal(jobs.length, 1);
  jobs[0].finish('页面已完成');
  await page.waitForFunction(() => document.querySelector('[data-followup-status="running"]'));
  assert.equal(jobs.length, 2); assert.match(jobs[1].options.prompt, /按钮改为蓝色/);
  jobs[1].finish('按钮已改成蓝色');
  await page.waitForFunction(() => document.querySelectorAll('[data-followup-status="completed"]').length >= 1);
  for (let i = 0; jobs.length < 3 && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(jobs.length, 3); assert.equal(jobs[2].options.attachments[0].filename, 'requirements.md');
  jobs[2].finish('测试已补充');
  await page.locator('.assistant-message.pending').waitFor({ state: 'hidden' });
  assert.equal(await page.locator('.assistant-message.assistant').count(), 3);
  await page.reload();
  await page.waitForFunction(() => document.querySelectorAll('.assistant-message.assistant').length === 3);
  assert.deepEqual((await page.locator('.assistant-message .assistant-message-content').allTextContents()).map(text => text.trim()), [
    '开发一个页面', '页面已完成', '按钮改为蓝色', '按钮已改成蓝色', '按照附件补充测试', '测试已补充',
  ]);
  assert.equal(jobs.length, 3); assert.deepEqual(errors, []);
});

test('live supplements reach the same task and completion stays consistent after reload', { skip: !executablePath, timeout: 60000 }, async t => {
  const { page, jobs, send, errors } = await fixture(t, true);
  await page.waitForFunction(() => document.querySelector('#assistant-input').placeholder.includes('保留已有进度'));
  await send('按钮改为蓝色');
  await page.locator('[data-followup-status="steered"]').waitFor();
  assert.equal(jobs.length, 1); assert.equal(jobs[0].supplements[0].text, '按钮改为蓝色');
  assert.equal(jobs[0].options.signal.aborted, false);
  await page.reload();
  await page.locator('[data-followup-status="steered"]').waitFor();
  jobs[0].finish('页面已完成，按钮为蓝色');
  await page.locator('.assistant-message.pending').waitFor({ state: 'hidden' });
  await page.locator('[data-followup-status="completed"]').waitFor();
  assert.equal(await page.locator('.assistant-message.assistant').count(), 1);
  const texts = (await page.locator('.assistant-message-content').allTextContents()).map(text => text.trim());
  assert.deepEqual(texts, ['开发一个页面', '按钮改为蓝色', '页面已完成，按钮为蓝色']);
  await page.reload();
  await page.waitForFunction(() => document.querySelectorAll('.assistant-message.assistant').length === 1);
  assert.equal(jobs.length, 1); assert.deepEqual(errors, []);
});

test('manual stop cancels waiting input while failed supplemental submissions retain the draft', { skip: !executablePath, timeout: 60000 }, async t => {
  const { page, jobs, send, errors } = await fixture(t);
  await page.route('**/followups', route => route.fulfill({ status: 503, json: { error: '连接暂时不可用' } }));
  await send('保留此条补充');
  assert.equal(await page.locator('#assistant-input').inputValue(), '保留此条补充');
  await page.unroute('**/followups');
  await send('保留此条补充');
  await page.locator('[data-followup-status="queued"]').waitFor();
  await page.locator('#assistant-stop').click();
  await page.locator('.assistant-message.pending').waitFor({ state: 'hidden' });
  await page.locator('[data-followup-status="cancelled"]').waitFor();
  assert.equal(jobs.length, 1); assert.equal(jobs[0].options.signal.aborted, true);
  assert.deepEqual(errors, []);
});

test('a queued supplement can be cancelled without stopping the original task and stays cancelled after refresh', { skip: !executablePath, timeout: 60000 }, async t => {
  const { page, jobs, send } = await fixture(t);
  await send('这条补充不需要执行');
  await page.locator('[data-followup-status="queued"]').waitFor();
  await page.getByRole('button', { name: '取消补充', exact: true }).click();
  await page.locator('[data-followup-status="cancelled"]').waitFor();
  assert.equal(jobs[0].options.signal.aborted, false);
  await page.reload(); await page.locator('[data-followup-status="cancelled"]').waitFor();
  assert.equal(await page.getByRole('button', { name: '取消补充', exact: true }).count(), 0);
  jobs[0].finish('原任务继续完成');
  await page.locator('.assistant-message.pending').waitFor({ state: 'hidden' });
  assert.equal(jobs.length, 1);
  assert.match(await page.locator('.assistant-message.assistant').textContent(), /原任务继续完成/);
});

test('a lost supplemental acknowledgement can be retried without sending the same request twice', { skip: !executablePath, timeout: 60000 }, async t => {
  const { page, jobs, send, errors } = await fixture(t, true);
  await page.route('**/followups', async route => { await route.fetch(); await route.abort('failed'); });
  await send('保持单次执行');
  assert.equal(jobs[0].supplements.length, 1);
  assert.equal(await page.locator('#assistant-input').inputValue(), '保持单次执行');
  await page.unroute('**/followups');
  await send('保持单次执行');
  assert.equal(jobs[0].supplements.length, 1);
  assert.equal(await page.locator('.assistant-message.user').count(), 2);
  jobs[0].finish('已完成');
  await page.locator('.assistant-message.pending').waitFor({ state: 'hidden' });
  assert.equal(await page.locator('.assistant-message.assistant').count(), 1);
  assert.deepEqual(errors, []);
});

test('all queued replies completed while the page is closed are restored once on reopening', { skip: !executablePath, timeout: 60000 }, async t => {
  const { page, context, url, jobs, send, app } = await fixture(t);
  await send('继续补充测试');
  await page.locator('[data-followup-status="queued"]').waitFor();
  await page.close(); jobs[0].finish('原任务已完成');
  for (let i = 0; jobs.length < 2 && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 20));
  jobs[1].finish('补充测试已完成');
  for (let i = 0; app.assistantTasks.size && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 20));
  const reopened = await context.newPage(); await reopened.goto(url);
  await reopened.waitForFunction(() => document.querySelectorAll('.assistant-message.assistant').length === 2);
  assert.equal(jobs.length, 2);
  await reopened.reload();
  await reopened.waitForFunction(() => document.querySelectorAll('.assistant-message.assistant').length === 2);
  assert.equal(await reopened.locator('.assistant-message.user').count(), 2);
  assert.equal(jobs.length, 2);
});
