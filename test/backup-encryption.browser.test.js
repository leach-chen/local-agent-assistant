'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright-core');
const { ConfigStore } = require('../src/config-store');
const { createApp } = require('./helpers/create-app');

const executable = [process.env.TEXT_TOOL_BROWSER,
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
].find(file => file && fs.existsSync(file));

test('exported backups encrypt and decrypt in the browser and the default theme is light', { skip: !executable, timeout: 60000 }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-backup-crypto-'));
  const app = createApp({ store: new ConfigStore(directory), listener: { client: null, async start() {}, async stop() {} } });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ headless: true, executablePath: executable });
  t.after(async () => {
    await browser.close();
    app.terminal.close();
    await app.workerClient?.stop();
    app.server.closeAllConnections();
    await new Promise(resolve => app.server.close(resolve));
    app.automation.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const page = await browser.newPage();
  await page.addInitScript(() => localStorage.removeItem('local-agent-assistant-theme-v1'));
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${app.server.address().port}/#data-management`);
  await page.waitForTimeout(100);

  assert.equal(await page.locator('#theme-select').inputValue(), 'light');
  assert.equal(await page.locator('#clear-credentials').count(), 1);
  assert.equal(await page.locator('#open-data-directory').count(), 1);
  const passwordPrompt = page.evaluate(() => window.siteDialog.prompt('设置备份密码。', '', {
    title: '设置备份密码', inputLabel: '备份密码', inputType: 'password', confirmLabel: '确认',
  }));
  await page.locator('#site-dialog-input').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#site-dialog-input').getAttribute('type'), 'password');
  await page.locator('#site-dialog-input').fill('correct horse battery');
  await page.locator('#site-dialog-actions .primary').click();
  assert.equal(await passwordPrompt, 'correct horse battery');
  const encrypted = await page.evaluate(async () => {
    const source = { format: 'private-test', content: 'sensitive-config-value', createdAt: '2026-12-07T06:07:08.000Z' };
    const result = await encryptBackup(source, 'correct horse battery');
    const restored = await decryptBackup(result, 'correct horse battery');
    let rejected = false;
    try { await decryptBackup(result, 'wrong password'); } catch { rejected = true; }
    let modifiedTimeRejected = false;
    try { await decryptBackup({ ...result, createdAt: '2026-12-08T06:07:08.000Z' }, 'correct horse battery'); }
    catch { modifiedTimeRejected = true; }
    return { result, restored, rejected, modifiedTimeRejected };
  });
  assert.equal(encrypted.result.cipher, 'AES-256-GCM');
  assert.doesNotMatch(JSON.stringify(encrypted.result), /sensitive-config-value/);
  assert.deepEqual(encrypted.restored, { format: 'private-test', content: 'sensitive-config-value', createdAt: '2026-12-07T06:07:08.000Z' });
  assert.equal(encrypted.rejected, true);
  assert.equal(encrypted.result.createdAt, encrypted.restored.createdAt);
  assert.equal(encrypted.modifiedTimeRejected, true);

  let importCalls = 0;
  await page.route('**/api/data-backup/import', async route => {
    importCalls += 1;
    assert.deepEqual(route.request().postDataJSON().backup, encrypted.restored);
    await route.fulfill(importCalls === 1
      ? { status: 400, json: { error: '备份数据库版本不兼容' } }
      : { json: { ok: true, browserStorage: null } });
  });
  let fileChooserCount = 0;
  page.on('filechooser', () => { fileChooserCount += 1; });
  await page.locator('#import-data-backup').click();
  await page.locator('#site-dialog').waitFor({ state: 'visible' });
  assert.match(await page.locator('#site-dialog-message').textContent(), /接下来请选择需要还原的备份文件/);
  assert.equal(fileChooserCount, 0);
  await page.locator('#site-dialog-actions .secondary').click();
  assert.equal(fileChooserCount, 0, 'cancelling the hint must not open the system file chooser');
  await page.locator('#import-data-backup').click();
  const chooserPromise = page.waitForEvent('filechooser');
  await page.locator('#site-dialog-actions .primary').click();
  const chooser = await chooserPromise;
  assert.equal(fileChooserCount, 1);
  assert.equal(await page.locator('#site-dialog').evaluate(element => element.open), false);
  await chooser.setFiles({ name: 'test.encrypted.localagentbackup.json',
    mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(encrypted.result)) });
  await page.locator('#site-dialog-input').waitFor({ state: 'visible' });
  const expectedTime = await page.evaluate(timestamp => new Date(timestamp).toLocaleString('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }), encrypted.result.createdAt);
  assert.ok((await page.locator('#site-dialog-message').textContent()).includes(`备份时间：${expectedTime}`));
  const missingTime = await page.evaluate(() => formatBackupCreatedAt({}, 'custom-name.json'));
  assert.equal(missingTime, '未记录');
  const filenameTime = await page.evaluate(() => formatBackupCreatedAt({}, 'local-agent-assistant-backup-2026-12-07T06-07-08-000Z.encrypted.localagentbackup.json'));
  assert.equal(filenameTime, expectedTime);
  await page.evaluate(() => {
    window.importDialogCloseCount = 0;
    document.querySelector('#site-dialog').addEventListener('close', () => { window.importDialogCloseCount += 1; });
  });
  await page.locator('#site-dialog-input').fill('wrong password');
  await page.locator('#site-dialog-actions .primary').click();
  await page.waitForFunction(() => document.querySelector('#site-dialog-error').textContent.includes('密码错误'));
  assert.equal(await page.locator('#site-dialog').evaluate(element => element.open), true);
  assert.equal(importCalls, 0, 'a wrong password must not send an import request');
  assert.equal(await page.locator('#site-dialog-input').isEnabled(), true);

  await page.locator('#site-dialog-input').fill('correct horse battery');
  await page.locator('#site-dialog-input').press('Enter');
  await page.waitForFunction(() => document.querySelector('#site-dialog-error').textContent.includes('备份数据库版本不兼容'));
  assert.equal(await page.locator('#site-dialog').evaluate(element => element.open), true);
  assert.equal(await page.evaluate(() => window.importDialogCloseCount), 0, 'failed import attempts keep the same dialog open');

  await page.locator('#site-dialog-actions .primary').click();
  await page.waitForFunction(() => document.querySelector('#data-backup-message').textContent.includes('还原成功'));
  assert.equal(await page.locator('#site-dialog').evaluate(element => element.open), false);
  assert.equal(importCalls, 2);
  assert.deepEqual(errors, []);
});
