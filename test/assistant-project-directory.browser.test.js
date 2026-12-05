'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright-core');
const { ConfigStore } = require('../src/config-store');
const { createApp } = require('./helpers/create-app');
const { knowledgeChoices } = require('../src/text-analysis-tools');
const executable = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/chromium'].find(fs.existsSync);

test('created assistant projects open their directories from the current project and project menu', { skip: !executable, timeout: 60000 }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dingrobot-project-directory-ui-'));
  const primary = path.join(directory, '项目 & primary'); const secondary = path.join(directory, 'second repository');
  fs.mkdirSync(primary); fs.mkdirSync(secondary);
  const selections = [primary, primary, null, secondary];
  let picks = 0;
  const app = createApp({ store: new ConfigStore(path.join(directory, 'state')),
    localDirectoryPicker: async () => selections[picks++],
    listener: { client: null, async start() {}, async stop() {} } });
  app.automation.saveSettings({ knowledgeBases: [{ path: primary, description: '研发规范' }, { path: secondary, description: '其他项目资料' }] });
  const knowledge = knowledgeChoices(app.automation.getSettings());
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ headless: true, executablePath: executable });
  t.after(async () => {
    await browser.close(); app.terminal.close(); await app.workerClient?.stop();
    await new Promise(resolve => app.server.close(resolve)); app.automation.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const page = await browser.newPage({ viewport: { width: 1500, height: 1000 } });
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  const opened = []; let failOpen = false;
  await page.route('**/api/local-file-locations/open-directory', async route => {
    opened.push(route.request().postDataJSON());
    await route.fulfill(failOpen ? { status: 400, json: { error: '本机找不到该文件或目录' } } : { json: { kind: 'directory' } });
  });
  await page.goto(`http://127.0.0.1:${app.server.address().port}/#assistant`);
  assert.equal(await page.locator('#assistant-project-open').isHidden(), true);
  await page.locator('#assistant-project-add').click();
  await page.locator('#assistant-project-name').fill('目录跳转测试');
  assert.equal(await page.locator('#assistant-project-dialog textarea').count(), 0);
  await page.locator('#assistant-project-form button[type="submit"]').click();
  await page.waitForFunction(() => document.querySelector('#assistant-project-message').textContent.includes('请至少添加'));
  const folderRows = page.locator('#assistant-project-folder-list > li');
  for (const expected of [[primary], [primary], [primary], [primary, secondary]]) {
    await page.locator('#assistant-project-pick-directory').click();
    await page.waitForFunction(() => !document.querySelector('#assistant-project-pick-directory').disabled);
    assert.deepEqual(await folderRows.evaluateAll(rows => rows.map(row => row.title)), expected);
  }
  assert.equal(picks, 4);
  await page.locator('#assistant-project-knowledge-mode').selectOption('selected');
  assert.equal(await page.locator('#assistant-project-knowledge-options input').count(), 2);
  await page.locator(`#assistant-project-knowledge-options input[value="${knowledge[1].id}"]`).uncheck();
  await page.locator('#assistant-project-form button[type="submit"]').click();
  await page.locator('#assistant-project-dialog').waitFor({ state: 'hidden' });
  const open = page.locator('#assistant-project-open'); await open.waitFor();
  assert.ok((await open.getAttribute('title')).includes(primary));
  await open.click();
  await page.waitForFunction(() => document.querySelector('#assistant-status').textContent.includes('已在文件管理器中打开'));
  assert.deepEqual(opened[0], { rootPath: primary, kind: 'directory' });
  const header = page.locator('.assistant-project-group-header').filter({ hasText: '目录跳转测试' });
  const expanded = await header.getAttribute('aria-expanded');
  await header.locator('.assistant-project-more').click();
  const secondaryAction = header.locator('.assistant-conversation-menu button').filter({ hasText: '打开目录：second repository' });
  assert.equal(await secondaryAction.getAttribute('title'), secondary);
  await secondaryAction.click();
  await page.waitForFunction(() => document.querySelector('#assistant-status').textContent.includes('已在文件管理器中打开'));
  assert.deepEqual(opened[1], { rootPath: secondary, kind: 'directory' });
  assert.equal(await header.getAttribute('aria-expanded'), expanded);
  failOpen = true; await open.click();
  await page.waitForFunction(() => document.querySelector('#assistant-status').textContent.includes('打开项目目录失败'));
  await page.locator('#assistant-project-select').selectOption('');
  assert.equal(await open.isHidden(), true);
  const editProject = async () => {
    await header.locator('.assistant-project-more').click();
    await header.locator('.assistant-conversation-menu button').filter({ hasText: '编辑项目' }).click();
    await page.locator('#assistant-project-dialog').waitFor();
  };
  await editProject();
  assert.equal(await page.locator('#assistant-project-knowledge-mode').inputValue(), 'selected');
  assert.equal(await page.locator(`#assistant-project-knowledge-options input[value="${knowledge[0].id}"]`).isChecked(), true);
  assert.equal(await page.locator(`#assistant-project-knowledge-options input[value="${knowledge[1].id}"]`).isChecked(), false);
  assert.deepEqual(await folderRows.evaluateAll(rows => rows.map(row => row.title)), [primary, secondary]);
  await folderRows.first().locator('button').click();
  assert.deepEqual(await folderRows.evaluateAll(rows => rows.map(row => row.title)), [secondary]);
  assert.equal(await folderRows.first().locator('.assistant-project-folder-default').textContent(), '默认');
  await page.locator('#assistant-project-cancel').click();
  await editProject();
  assert.deepEqual(await folderRows.evaluateAll(rows => rows.map(row => row.title)), [primary, secondary], 'cancelled removals must not change the saved project');
  await folderRows.first().locator('button').click();
  await page.locator('#assistant-project-form button[type="submit"]').click();
  await page.locator('#assistant-project-dialog').waitFor({ state: 'hidden' });
  const project = app.automation.listAssistantProjects()[0];
  assert.deepEqual(project.knowledgeBaseIds, [knowledge[0].id]);
  assert.equal(project.directory, secondary);
  assert.deepEqual(project.repositories.map(repository => repository.path), [secondary]);
  assert.equal(fs.existsSync(primary), true, 'removing a source folder must retain its files');
  assert.deepEqual(errors, []);
});
