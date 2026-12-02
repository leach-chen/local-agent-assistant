'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { createApp } = require('../src/server');
const { ConfigStore } = require('../src/config-store');

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dingrobot-ui-'));
  const app = createApp({ store: new ConfigStore(root), listener: { client: null },
    updateChecker: { async check() { return { status: 'current' }; } } });
  let browser;
  try {
    const message = app.hub.receive({ source: 'dingtalk', text: '请运行完整测试并修复编译问题', sender: '测试用户' });
    app.hub.registerTask(message.id, () => {
      message.result = '任务已取消。';
      app.hub.setExecutionStatus(message.id, 'cancelled');
    });
    message.taskStartedAt = new Date(Date.now() - 21 * 60000).toISOString();
    message.taskPhaseStartedAt = message.taskStartedAt;
    message.lastActivityAt = new Date(Date.now() - 3 * 60000).toISOString();
    app.hub.updateTaskProgress(message.id, '正在执行编译和测试…');
    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
    browser = await chromium.launch({ channel: 'msedge', headless: true });
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${app.server.address().port}/#connection`);
    const stop = page.getByRole('button', { name: '取消任务', exact: true });
    await stop.waitFor();
    await stop.scrollIntoViewIfNeeded();
    const times = await page.locator('.message-task-time').innerText();
    assert.match(times, /21 分/);
    assert.match(times, /没有新输出/);
    await page.screenshot({ path: path.join(__dirname, 'task-running.png'), fullPage: true });
    await stop.click();
    await page.locator('.message-task-status').filter({ hasText: '已取消' }).waitFor();
    assert.equal(app.hub.getActiveTaskCount(), 0);
    assert.equal(await page.locator('.message-task-stop').count(), 0);
    assert.deepEqual(errors, []);
    await page.screenshot({ path: path.join(__dirname, 'task-cancelled.png'), fullPage: true });
    console.log('UI verified: elapsed time, quiet warning, cancel button, final state; no browser errors.');
  } finally {
    await browser?.close();
    app.terminal.close();
    await new Promise((resolve) => app.server.close(resolve));
    app.automation.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
