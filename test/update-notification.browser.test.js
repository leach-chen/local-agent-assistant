'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('./helpers/create-app');
const { ConfigStore } = require('../src/config-store');
const executablePath = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/chromium'].find(file => fs.existsSync(file));

async function fixture(t, check) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'update-notification-ui-'));
  const app = createApp({ store: new ConfigStore(directory), updateChecker: { check }, listener: { client: null, async start() {}, async stop() {} } });
  const project = app.automation.saveAssistantProject({ name: '正常加载的项目', directory });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const browser = await require('playwright-core').chromium.launch({ executablePath, headless: true });
  t.after(async () => { await browser.close(); app.terminal.close(); await app.workerClient?.stop(); app.workerBroker?.close(); app.server.closeAllConnections(); await new Promise(resolve => app.server.close(resolve)); app.automation.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  return { app, page, project, url: `http://127.0.0.1:${app.server.address().port}/#assistant` };
}
const newer = { state: 'ready', currentVersion: '0.1.2', latestVersion: '0.1.3', updateAvailable: true };

test('refresh checks once after load without blocking projects or typing, and announces newer versions', { skip: !executablePath, timeout: 60000 }, async t => {
  let release; let started;
  const checking = new Promise(resolve => { started = resolve; }); let calls = 0;
  const { page, project, url } = await fixture(t, ({ force }) => {
    assert.equal(force, true); calls++;
    if (calls > 1) return Promise.resolve(newer);
    started(); return new Promise(resolve => { release = resolve; });
  });
  t.after(() => release?.({ state: 'error', error: 'test finished', updateAvailable: false }));
  await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async value => { window.copiedUpdateCommand = value; } } }));
  await page.goto(url); await checking;
  await page.waitForFunction(id => [...document.querySelector('#assistant-project-select').options].some(option => option.value === id), project.id);
  await page.locator('#assistant-input').fill('检测升级时仍可输入');
  assert.equal(await page.locator('#site-dialog').isVisible(), false); assert.equal(calls, 1);
  release(newer);
  const dialog = page.locator('#site-dialog'); await dialog.waitFor({ state: 'visible' });
  assert.match(await dialog.locator('#site-dialog-title').textContent(), /发现新版本 v0.1.3/);
  const command = 'npm install -g local-agent-assistant@latest --registry=https://registry.npmjs.org/';
  assert.equal(await dialog.locator('#site-dialog-input').inputValue(), command);
  await dialog.getByRole('button', { name: '复制升级命令', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await page.evaluate(() => window.copiedUpdateCommand), command);
  assert.equal(await page.locator('#assistant-input').inputValue(), '检测升级时仍可输入');
  await page.evaluate(() => refreshUpdateStatus(true, { background: true, notify: true }));
  assert.equal(await dialog.isVisible(), false, 'the same version is announced once per page');
  assert.equal(calls, 2);
  await page.reload(); await dialog.waitFor({ state: 'visible' }); assert.equal(calls, 3);
  await dialog.getByRole('button', { name: '稍后再说', exact: true }).click();
  await page.locator('#check-update-button').click(); await dialog.waitFor({ state: 'visible' }); assert.equal(calls, 4);
  await dialog.locator('#site-dialog-close').click(); await dialog.waitFor({ state: 'hidden' });
  await page.locator('#check-update-button').click(); await dialog.waitFor({ state: 'visible' });
  await page.keyboard.press('Escape'); await dialog.waitFor({ state: 'hidden' });
  await page.locator('#assistant-input').fill('关闭弹窗后正常使用');
  assert.equal(await page.locator('#assistant-input').inputValue(), '关闭弹窗后正常使用');
});

test('current versions and failed background checks never show an update modal', { skip: !executablePath, timeout: 60000 }, async t => {
  let calls = 0;
  const { page, url } = await fixture(t, async () => ++calls === 1
    ? { state: 'ready', currentVersion: '0.1.2', latestVersion: '0.1.2', updateAvailable: false }
    : { state: 'error', currentVersion: '0.1.2', updateAvailable: false, error: '连接超时' });
  await page.goto(url);
  await page.waitForFunction(() => document.querySelector('#update-check-status').textContent.includes('已是最新版本'));
  assert.equal(await page.locator('#site-dialog').isVisible(), false); assert.equal(calls, 1);
  await page.reload(); await page.waitForFunction(() => document.querySelector('#update-check-status').textContent.includes('连接超时'));
  assert.equal(await page.locator('#site-dialog').isVisible(), false); assert.equal(calls, 2);
  await page.locator('#assistant-input').fill('检测失败也不影响使用');
  assert.equal(await page.locator('#assistant-input').isEnabled(), true);
});

test('macOS upgrade commands include sudo in both copy entry points while Windows commands do not', { skip: !executablePath, timeout: 60000 }, async t => {
  const { page, url } = await fixture(t, async () => newer);
  for (const platform of ['macOS', 'Windows']) {
    await page.addInitScript(platform => {
      Object.defineProperty(navigator, 'userAgentData', { configurable: true, value: { platform } });
      Object.defineProperty(navigator, 'maxTouchPoints', { configurable: true, value: 0 });
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async value => { window.copiedUpdateCommand = value; } } });
    }, platform);
    if (page.url() === url) await page.reload();
    else await page.goto(url);
    const dialog = page.locator('#site-dialog'); await dialog.waitFor({ state: 'visible' });
    const expected = `${platform === 'macOS' ? 'sudo ' : ''}npm install -g local-agent-assistant@latest --registry=https://registry.npmjs.org/`;
    assert.equal(await dialog.locator('#site-dialog-input').inputValue(), expected);
    await dialog.getByRole('button', { name: '复制升级命令', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => window.copiedUpdateCommand), expected);
    await page.evaluate(() => { window.copiedUpdateCommand = ''; });
    await page.locator('#copy-update-command').click();
    assert.equal(await page.evaluate(() => window.copiedUpdateCommand), expected);
  }
});
