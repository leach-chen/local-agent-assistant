'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright-core');
const { ConfigStore } = require('../src/config-store');
const { createApp } = require('./helpers/create-app');

const executablePath = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/chromium'].find(fs.existsSync);

const browserOptions = { skip: !executablePath, timeout: 60000 };

async function openWorkbench(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-tools-'));
  const app = createApp({ store: new ConfigStore(directory) });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  let browser;
  t.after(async () => {
    await browser?.close();
    app.terminal.close();
    app.server.closeAllConnections();
    await new Promise(resolve => app.server.close(resolve));
    app.automation.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  browser = await chromium.launch({ executablePath, headless: true });
  const page = await browser.newPage({ viewport: { width: 1366, height: 768 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('http://127.0.0.1:' + app.server.address().port + '/#assistant');
  return { page, errors, directory };
}

test('proxy capture drawer receives requests, filters, stays active when hidden and stops', browserOptions, async t => {
  const { page, errors } = await openWorkbench(t);
  const entry = page.locator('#assistant-capture-entry');
  await entry.click();
  const frame = page.frameLocator('iframe[data-tool="proxy-capture"]');
  const toggle = frame.locator('#pc-toggle');
  await frame.locator('#pc-mode').selectOption('mobile');
  assert.ok(await frame.locator('#pc-client').isVisible());
  await frame.locator('#pc-mode').selectOption('local');
  const server = require('node:net').createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  await frame.locator('#pc-port').fill(String(port));
  await toggle.click();
  await frame.locator('#pc-status.live').waitFor();
  await page.locator('#assistant-tool-close').click();
  assert.match(await entry.locator('strong').evaluate(el => getComputedStyle(el, '::after').content), /抓包中/);
  await new Promise((resolve, reject) => {
    require('node:http').get({ host:'127.0.0.1', port, path:'http://proxy.test/' }, res => {
      res.resume();
      res.on('end', resolve);
    }).on('error', reject);
  });
  await entry.click();
  await frame.locator('.pc-row').click();
  await frame.locator('#pc-content').filter({ hasText: 'proxy.test' }).waitFor();
  await frame.locator('#pc-query').fill('nonexistent');
  assert.equal(await frame.locator('.pc-row').count(), 0);
  await frame.locator('#pc-query').fill('');
  await toggle.click();
  await frame.locator('#pc-status.live').waitFor({ state: 'hidden' });
  await frame.locator('#pc-clear').click();
  await frame.locator('.pc-row').waitFor({ state: 'hidden' });
  assert.deepEqual(errors, []);
});

test('workbench keeps tool drafts and network pane sizing across drawer closes and tool switches', browserOptions, async t => {
  const { page, errors } = await openWorkbench(t);
  const collapse = page.locator('#assistant-task-panel-collapse');
  await collapse.click();
  assert.equal(await collapse.textContent(), '‹');
  assert.equal(await collapse.evaluate(el => getComputedStyle(el).transform), 'none');
  await collapse.click();
  assert.equal(await collapse.textContent(), '›');
  const open = title => page.locator('#assistant-all-tools button').filter({ hasText: title }).click();
  const close = () => page.click('#assistant-tool-close');
  await open('网络请求');
  const network = page.frameLocator('iframe[data-tool="network"]');
  const url = network.locator('#network-url');
  await url.fill('https://example.org/draft');
  await page.locator('#assistant-tool-expand').click();
  assert.ok(await network.locator('.network-page-header').isHidden());
  await network.locator('[data-network-tab="headers"]').click();
  await network.locator('#network-headers').fill('{"test":"draft"}');
  const separator = network.locator('#network-pane-resizer');
  const panes = network.locator('#network-request-panes');
  const height = async () => (await panes.boundingBox()).height;
  const initial = await height();
  const box = await separator.boundingBox();
  const x = box.x + box.width / 2, y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y + 80, { steps: 8 });
  await page.mouse.up();
  assert.equal(await height(), initial + 80);
  await separator.press('ArrowUp');
  assert.equal(await height(), initial + 64);
  await network.locator('#network-response-expand').click();
  assert.ok(await panes.isHidden());
  await network.locator('#network-response-expand').click();
  await close();
  await open('JSON格式化');
  const json = page.frameLocator('iframe[data-tool="json"]').locator('#json-input');
  await json.fill('{"value":11}');
  await close();
  await open('网络请求');
  assert.equal(await url.inputValue(), 'https://example.org/draft');
  assert.ok(await network.locator('#network-headers').isVisible());
  assert.equal(await network.locator('#network-headers').inputValue(), '{"test":"draft"}');
  assert.equal(await height(), initial + 64);
  await page.evaluate(() => openAssistantToolDrawer('json'));
  assert.equal(await json.inputValue(), '{"value":11}');
  assert.equal(await page.locator('#assistant-tool-drawer iframe').count(), 2);
  assert.equal(await page.locator('#assistant-tool-drawer iframe:visible').count(), 1);
  await page.reload();
  assert.equal(await page.locator('#assistant-tool-drawer iframe').count(), 0);
  await open('网络请求');
  assert.equal(await url.inputValue(), '');
  assert.deepEqual(errors, []);
});

test('full-screen toolbar starts visible and stays in the state chosen by the user', browserOptions, async t => {
  const { page, errors } = await openWorkbench(t);
  page.setDefaultTimeout(6000);
  const reveal = page.locator('#assistant-toolbar-reveal');
  const hide = page.locator('#assistant-toolbar-hide');
  const tabs = page.locator('#assistant-tool-tabs');
  const stage = page.locator('#assistant-tool-stage');
  const expand = page.locator('#assistant-tool-expand');
  await page.locator('#assistant-all-tools button').filter({ hasText: 'JSON格式化' }).click();
  assert.ok(await reveal.isHidden());
  await tabs.getByRole('tab', { name: '时间戳转换' }).click();
  await expand.click();
  const full = { x: 0, y: 0, ...page.viewportSize() };
  const withToolbar = await stage.boundingBox();
  assert.ok(withToolbar.y > 0);
  assert.ok(await tabs.isVisible());
  assert.ok(await reveal.isHidden());
  await hide.click();
  assert.deepEqual(await stage.boundingBox(), full);
  const button = await reveal.boundingBox();
  assert.equal(button.y + button.height / 2, full.height / 2);
  await page.mouse.move(full.width / 2, 0);
  assert.ok(await tabs.isHidden());
  await page.evaluate(() => openAssistantToolDrawer('json'));
  assert.ok(await tabs.isHidden());
  await reveal.click();
  assert.deepEqual(await stage.boundingBox(), withToolbar);
  for (const name of ['时间戳转换', 'JSON格式化']) {
    const tab = tabs.getByRole('tab', { name });
    await tab.click();
    assert.equal(await tab.getAttribute('aria-selected'), 'true');
    assert.ok(await tabs.isVisible());
    assert.deepEqual(await stage.boundingBox(), withToolbar);
  }
  await hide.press('Enter');
  assert.ok(await tabs.isHidden());
  await reveal.press('Enter');
  await page.keyboard.press('Escape');
  assert.ok(await tabs.isVisible());
  await page.frameLocator('iframe[data-tool="json"]').locator('#json-input').click();
  assert.ok(await tabs.isVisible());
  await expand.click();
  assert.ok(await hide.isHidden());
  await expand.click();
  await hide.click();
  await page.keyboard.press('Control+j');
  await page.keyboard.press('Control+j');
  assert.ok(await tabs.isVisible());
  assert.deepEqual(errors, []);
});

test('full-screen tools share a compact tab bar and logcat reports background collection', browserOptions, async t => {
  const { page, errors } = await openWorkbench(t);
  await page.route('**/api/android-logcat/devices', route => route.fulfill({ json: { devices: [{ label: 'Test', serial: 'test' }] } }));
  await page.route('**/api/android-logcat/packages?*', route => route.fulfill({ json: { packages: [] } }));
  let connection;
  await page.routeWebSocket('**/android-logcat', ws => {
    connection = ws;
    ws.onMessage(data => {
      if (JSON.parse(data).type === 'start') ws.send(JSON.stringify({ type: 'started' }));
    });
  });
  const expand = page.locator('#assistant-tool-expand');
  await page.locator('#assistant-all-tools button').filter({ hasText: '本机目录' }).click();
  const files = page.frameLocator('iframe[data-tool="file-browser"]');
  const title = files.locator('.file-browser-header h1');
  await files.locator('#file-browser-open').waitFor();
  await expand.click();
  assert.ok(await title.isHidden());
  assert.ok(await page.locator('#assistant-tool-title').isHidden());
  const tabs = await page.locator('#assistant-tool-tabs').boundingBox();
  assert.ok((await expand.boundingBox()).y < tabs.y + tabs.height);
  assert.ok(await files.locator('#file-browser-directory-tabs').isHidden());
  const choose = await files.locator('#file-browser-open').boundingBox();
  const listToggle = await files.locator('.file-browser-viewer .library-toggle').boundingBox();
  assert.equal(choose.y, listToggle.y);
  assert.ok(listToggle.x + listToggle.width <= choose.x);
  await expand.click();
  assert.ok(await title.isHidden());
  await expand.click();
  await page.getByRole('tab', { name: 'Android日志' }).click();
  const log = page.frameLocator('iframe[data-tool="android-logcat"]');
  const entry = page.locator('#assistant-logcat-entry');
  const badge = () => entry.locator('strong').evaluate(el => getComputedStyle(el, '::after').content);
  const start = log.locator('#android-logcat-start');
  await log.locator('#android-logcat-device option[value="test"]').waitFor({ state: 'attached' });
  assert.ok(await log.locator('.android-logcat-header h1').isHidden());
  assert.equal(await badge(), 'none');
  for (const action of ['disconnect', 'stop']) {
    await start.click();
    await log.locator('#android-logcat-status.running').waitFor();
    if (action === 'stop') {
      const output = log.locator('#android-logcat-output');
      const lines = output.locator('.android-logcat-line');
      const query = log.locator('#android-logcat-query');
      const pause = log.locator('#android-logcat-pause');
      connection.send(JSON.stringify({ type: 'lines', lines: Array.from({length: 11000}, (_, i) => '01-01 12:00:00.000 123 456 I App: 日志-' + i) }));
      await lines.filter({ hasText: '日志-10999' }).waitFor();
      assert.equal(await lines.count(), 200);
      await output.evaluate(el => { el.scrollTop = 0; });
      await lines.filter({ hasText: '日志-10600' }).waitFor({ state: 'attached' });
      await query.fill('日志-1000');
      assert.match(await lines.first().textContent(), /日志-1000$/);
      await query.fill('日志-999');
      assert.doesNotMatch(await lines.first().textContent(), /日志-999$/);
      await query.fill('');
      await pause.click();
      connection.send(JSON.stringify({ type: 'line', line: 'paused entry' }));
      await page.waitForTimeout(200);
      assert.equal(await lines.filter({ hasText: 'paused entry' }).count(), 0);
      await pause.click();
      await lines.filter({ hasText: 'paused entry' }).waitFor();
    }
    await page.locator('#assistant-tool-close').click();
    assert.match(await badge(), /采集中/);
    if (action === 'disconnect') {
      await connection.close();
      await page.locator('iframe[data-collecting]').waitFor({ state: 'detached' });
      assert.equal(await badge(), 'none');
    }
    if (action === 'stop') {
      connection.send(JSON.stringify({ type: 'lines', lines: ['background entry'] }));
      await page.waitForTimeout(200);
    }
    await entry.click();
    if (action === 'stop') await log.getByText('background entry').waitFor();
    if (action === 'stop') await start.click();
    assert.match(await start.textContent(), /开始/);
    assert.equal(await badge(), 'none');
  }
  assert.deepEqual(errors, []);
});


test('workbench runs selected saved commands with a non-modal log panel and stops the process', browserOptions, async t => {
  const { page, errors, directory } = await openWorkbench(t);
  page.setDefaultTimeout(10000);
  const response = await page.request.post(new URL('/api/assistant/projects', page.url()).href, {
    data: { name: '演示项目', directory, runCommand: 'node -e "console.log(123)"' },
  });
  const { project } = await response.json();
  await page.reload();
  await page.evaluate(() => initialProjectContext);
  await page.locator('#assistant-project-select').selectOption(project.id);
  await page.locator('#assistant-workbench-project').click();
  assert.equal(await page.getByLabel('运行命令',{exact:true}).last().inputValue(), project.runCommand);
  await page.locator('#project-run-add').click();
  await page.getByLabel('配置名称', { exact: true }).last().fill('本地服务');
  await page.getByLabel('运行命令', { exact: true }).last().fill('node -e "console.log(456);setTimeout(()=>{},30000)"');
  await page.locator('#assistant-project-form [type=submit]').click();
  await page.locator('#assistant-project-dialog').waitFor({ state: 'hidden' });
  await page.waitForFunction(() => assistantProjects[0]?.runConfigs?.length === 2);
  await page.locator('#project-run-toggle').click();
  await page.evaluate(() => refreshAssistantProjects());
  assert.ok(await page.locator('#project-run-menu').isVisible());
  await page.locator('#project-run-options button').filter({ hasText: '本地服务' }).click();
  const start = page.locator('#assistant-project-run-button');
  await start.click();
  await page.locator('#assistant-project-run-output').filter({ hasText: '456' }).waitFor();
  assert.ok(await page.locator('#assistant-project-preview.running').isVisible());
  const panel = page.locator('#assistant-project-run-panel');
  const initial = await panel.boundingBox();
  await page.locator('#project-run-resizer').press('ArrowUp');
  assert.equal((await panel.boundingBox()).height, initial.height + 24);
  await page.locator('#assistant-input').fill('聊天草稿');
  await page.locator('#assistant-project-run-close').click();
  assert.ok(await panel.isHidden());
  await start.click();
  assert.ok(await panel.isVisible());
  await page.locator('#assistant-project-run-stop').click();
  await page.locator('#assistant-project-run-status').filter({ hasText: '已停止' }).waitFor();
  assert.equal(await page.locator('#assistant-project-preview.running').count(), 0);
  await page.locator('#project-run-toggle').click();
  await page.locator('#project-run-options button').first().click();
  await start.click();
  await page.locator('#assistant-project-run-status').filter({ hasText: '已完成' }).waitFor();
  assert.equal(await page.locator('#assistant-project-run-output').textContent(), '123');
  await page.evaluate(() => activeAssistantChat().messages.push(
    { role: 'user', text: '添加文件' },
    { role: 'assistant', text: '第一轮已完成', executionTrace: { steps: [{ title: '新增文件', files: [{ path: 'sample.js', action: 'add' }] }] } },
    { role: 'user', text: '验证' },
    { role: 'assistant', text: '第二轮验证通过' },
  ));
  await page.locator('#assistant-task-summary-button').click();
  const details = page.locator('#assistant-task-details-body');
  assert.match(await details.textContent(), /第二轮验证通过/);
  await page.locator('#assistant-task-turn').selectOption('0');
  assert.match(await details.textContent(), /第一轮已完成/);
  assert.equal(await details.locator('.assistant-task-details-file button').count(), 1);
  await page.locator('#assistant-task-details-close').click();
  await page.locator('#assistant-project-select').selectOption('');
  assert.ok(await panel.isHidden());
  assert.ok(await start.isHidden());
  assert.equal(await page.locator('#assistant-input').inputValue(), '聊天草稿');
  assert.deepEqual(errors, []);
});

test('floating tools keep the toolbar usable and leave chat and log widths unchanged', browserOptions, async t => {
  const { page, directory, errors } = await openWorkbench(t);
  page.setDefaultTimeout(9000);
  const response = await page.request.post(new URL('/api/assistant/projects', page.url()).href, {
    data: { name: '测试工作台项目名称比较长的情况', directory, runCommand: 'node -e "console.log(123)"' },
  });
  const { project } = await response.json();
  await page.reload();
  await page.locator('#assistant-project-select').selectOption(project.id);
  await page.locator('#assistant-project-run-button').click();
  await page.locator('#assistant-project-run-status').filter({ hasText: '已完成' }).waitFor();
  await page.locator('#assistant-input').fill('聊天草稿');
  const drawer = page.locator('#assistant-tool-drawer');
  const sidebar = page.locator('#assistant-conversation-collapse');
  const header = page.locator('.assistant-page-header');
  const model = header.locator('#assistant-agent-label');
  await page.waitForFunction(() => document.querySelector('#assistant-agent-label')?.title);
  assert.equal(await model.getAttribute('title'), await model.textContent());
  const checkHeading = async () => {
    const project = await header.locator('#assistant-workbench-project').boundingBox();
    const label = await model.boundingBox();
    assert.equal(project.x, label.x);
    assert.ok(label.y >= project.y + project.height);
    assert.ok(label.y + label.height <= 44);
    assert.equal((await header.boundingBox()).height, 44);
  };
  await checkHeading();
  assert.equal(await page.locator('.assistant-project-context :is(.workbench-actions, #assistant-agent-label)').count(), 0);
  assert.ok(await header.locator('#assistant-project-run-button').isVisible());
  const widths = () => page.locator('.assistant-conversation-panel, #assistant-messages, #assistant-input, #assistant-project-run-panel')
    .evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().width));
  const original = await widths();
  const checkLayout = async () => {
    const edge = await drawer.boundingBox();
    const bar = await header.boundingBox();
    assert.equal(edge.y, 0);
    assert.equal(edge.y + edge.height, page.viewportSize().height);
    assert.equal(bar.width, edge.x);
    await checkHeading();
    assert.ok(await header.evaluate(el => el.scrollWidth <= el.clientWidth));
    assert.deepEqual(await widths(), original);
    assert.equal(await sidebar.getAttribute('aria-expanded'), 'true');
  };
  await page.locator('#assistant-all-tools button').filter({ hasText: 'JSON格式化' }).click();
  await checkLayout();
  const json = page.frameLocator('iframe[data-tool="json"]').locator('#json-input');
  await json.fill('{"draft":true}');
  for (const tool of ['timestamp', 'network', 'qrcode']) {
    await page.locator('#assistant-tool-add').click();
    await page.locator('#assistant-tool-menu button[data-tool="' + tool + '"]').click();
    await checkLayout();
  }
  const grip = await page.locator('#assistant-tool-resizer').boundingBox();
  await page.mouse.move(grip.x + grip.width / 2, 300);
  await page.mouse.down();
  await page.mouse.move(355, 300, { steps: 6 });
  await page.mouse.up();
  await checkLayout();
  const split = await drawer.boundingBox();
  assert.ok(Math.abs(split.x - 355) < 2);
  await page.locator('#project-run-toggle').click();
  await page.locator('#project-run-options button').first().click();
  await page.locator('#assistant-tool-close').click();
  await page.locator('.assistant-project-context #assistant-task-summary-button').click();
  await page.locator('#assistant-task-details-close').click();
  await page.keyboard.press('Control+j');
  await drawer.waitFor({ state: 'visible' });
  await page.locator('#workbench-more').click();
  await page.locator('#assistant-exit-workbench').click();
  await page.locator('#assistant-system-close').click();
  await page.locator('#assistant-tool-expand').click();
  assert.deepEqual(await drawer.boundingBox(), { x: 0, y: 0, ...page.viewportSize() });
  await page.locator('#assistant-tool-expand').click();
  await checkLayout();
  await json.press('Control+j');
  await drawer.waitFor({ state: 'hidden' });
  assert.equal((await header.boundingBox()).width, page.viewportSize().width);
  await page.keyboard.press('Control+j');
  assert.deepEqual(await drawer.boundingBox(), split);
  assert.equal(await page.locator('.tool-pane:visible').count(), 4);
  assert.equal(await json.inputValue(), '{"draft":true}');
  await page.locator('#assistant-tool-close').click();
  await sidebar.click();
  await page.locator('#assistant-tool-restore').click();
  assert.equal(await sidebar.getAttribute('aria-expanded'), 'false');
  await page.locator('#assistant-tool-close').click();
  assert.equal(await page.locator('#assistant-input').inputValue(), '聊天草稿');
  assert.deepEqual(errors, []);
});

test('tool add buttons stay compact in a narrow drawer', browserOptions, async t => {
  const { page, errors } = await openWorkbench(t);
  await page.locator('#assistant-tool-drawer').evaluate(el => el.style.setProperty('--assistant-tool-drawer-width', '360px'));
  for (const [title, tool, buttonId] of [['用户收藏', 'favorites', 'favorite-add'], ['网址导航', 'navigation', 'navigation-add'], ['问题沉淀', 'experiences', 'experience-add'], ['本机目录', 'file-browser', 'file-browser-open']]) {
    await page.locator('#assistant-all-tools button').filter({hasText: title}).click();
    const button = page.frameLocator('iframe[data-tool="' + tool + '"]').locator('#' + buttonId);
    await button.waitFor();
    assert.ok(await button.evaluate(el => el.offsetHeight <= 30 && el.scrollWidth <= el.clientWidth && getComputedStyle(el).whiteSpace === 'nowrap'));
    if (tool === 'file-browser') {
      assert.ok(await button.evaluate(el => {
        const list = el.closest('header').querySelector('.library-toggle');
        return list.getBoundingClientRect().top === el.getBoundingClientRect().top;
      }));
    }
    await page.locator('#assistant-tool-close').click();
  }
  assert.deepEqual(errors, []);
});

test('split drawer keeps frames, pins, proportions and drafts while switching and zooming', browserOptions, async t => {
  const { page, errors } = await openWorkbench(t);
  page.setDefaultTimeout(8000);
  const pane = tool => page.locator('.tool-pane[data-tool="' + tool + '"]');
  const action = (tool, name) => pane(tool).locator('[data-action="' + name + '"]').click();
  const pick = tool => page.locator('#assistant-tool-menu button[data-tool="' + tool + '"]').click();
  const add = async tool => { await page.locator('#assistant-tool-add').click(); await pick(tool); };
  const layout = async name => {
    await page.locator('#assistant-tool-layout').click();
    await page.getByRole('button', { name, exact: true }).click();
  };
  const visible = page.locator('.tool-pane:visible');
  const size = tool => pane(tool).boundingBox();
  const drag = async (selector, dx, dy) => {
    const box = await page.locator(selector).boundingBox();
    const x = box.x + box.width / 2, y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + dx, y + dy, { steps: 8 });
    await page.mouse.up();
  };
  await page.locator('#assistant-all-tools button').filter({hasText:'JSON格式化'}).click();
  const draft = page.frameLocator('iframe[data-tool="json"]').locator('#json-input');
  await draft.fill('{"draft":1}');
  await draft.evaluate(el => { el.dataset.identity = 'same-document'; });
  await page.locator('#assistant-tool-pin').click();
  await page.getByRole('tab', {name: '时间戳转换'}).click();
  assert.equal(await visible.count(), 2);
  const initial = await size('json');
  assert.ok((await size('timestamp')).x > initial.x);
  await drag('.tool-divider[aria-orientation=vertical]', 66, 0);
  assert.ok(Math.abs((await size('json')).width - initial.width - 66) < 2);
  await layout('上下分屏');
  assert.ok((await size('timestamp')).y > (await size('json')).y);
  const before = await size('json');
  await drag('.tool-divider[aria-orientation=horizontal]', 0, -45);
  assert.ok(Math.abs((await size('json')).height - before.height + 45) < 2);
  await layout('左右分屏');
  await add('network');
  assert.ok((await size('json')).height > (await size('network')).height);
  await page.locator('#assistant-tool-expand').click();
  const three = await size('json');
  await action('network', 'zoom');
  assert.equal(await visible.count(), 1);
  await action('network', 'zoom');
  assert.deepEqual(await size('json'), three);
  await add('qrcode');
  assert.equal(await visible.count(), 4);
  assert.ok(await page.locator('#assistant-tool-add').isDisabled());
  const four = await size('json');
  const target = await size('qrcode');
  const grip = await pane('json').locator('[data-action=move]').boundingBox();
  await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
  await page.mouse.down();
  await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 10 });
  assert.ok(await pane('qrcode').evaluate(el => el.classList.contains('swap-target')));
  await page.mouse.up();
  assert.deepEqual(await size('json'), target);
  assert.deepEqual(await size('qrcode'), four);
  assert.equal(await pane('json').locator('[data-action=pin]').getAttribute('aria-pressed'), 'true');
  await page.locator('#assistant-tool-close').click();
  await page.getByRole('button', { name: '展开分屏', exact: true }).click();
  assert.deepEqual(await size('json'), target);
  await page.locator('#assistant-tool-close').click();
  await page.locator('#assistant-all-tools button').filter({ hasText: '用户收藏' }).click();
  assert.equal(await visible.count(), 1);
  await page.locator('#assistant-tool-return').click();
  assert.equal(await visible.count(), 4);
  assert.deepEqual(await size('json'), target);
  assert.equal(await draft.getAttribute('data-identity'), 'same-document');
  await page.locator('#assistant-tool-close').click();
  await page.locator('#assistant-all-tools button').filter({hasText:'JSON格式化'}).click();
  assert.deepEqual(await size('json'), target);
  assert.equal(await visible.count(), 4);
  await action('network', 'switch');
  await pick('favorites');
  assert.ok(await pane('network').isHidden());
  assert.ok(await pane('favorites').isVisible());
  for (const tool of ['favorites','timestamp','qrcode']) await action(tool, 'close');
  assert.equal(await visible.count(), 1);
  assert.equal(await draft.getAttribute('data-identity'), 'same-document');
  assert.equal(await draft.inputValue(), '{"draft":1}');
  assert.equal(await page.locator('#assistant-tool-pin').getAttribute('aria-pressed'), 'true');
  await page.locator('#assistant-tool-pin').click();
  await layout('上下分屏');
  await pick('network');
  assert.equal(await visible.count(), 2);
  await page.locator('#assistant-tool-expand').click();
  const side = await size('json');
  await page.locator('#assistant-tool-close').click();
  await page.locator('#assistant-all-tools button').filter({ hasText: '二维码生成' }).click();
  await page.locator('#assistant-tool-close').click();
  await page.locator('#assistant-tool-restore').click();
  assert.deepEqual(await size('json'), side);
  assert.equal(await visible.count(), 2);
  assert.deepEqual(errors, []);
});

test('tool groups remember collapse independently and remain available in the narrow split picker', browserOptions, async t => {
  const { page, errors } = await openWorkbench(t);
  const groups = page.locator('#assistant-all-tools details');
  const names = ['助手管理', '任务与自动化', '文档与知识', '项目与文件', '网络与设备', '实用工具'];
  const states = () => groups.evaluateAll(items => items.map(item => item.open));
  assert.deepEqual(await groups.locator('summary').allTextContents(), names);
  assert.deepEqual(await states(), names.map(() => true));
  assert.deepEqual(await groups.first().locator('strong').allTextContents(), ['智能配置', '智能体配置']);
  assert.ok(await page.locator('#assistant-project-issues').isHidden());
  assert.deepEqual(await groups.nth(1).locator('strong').allTextContents(), ['本地控制', '定时任务']);
  assert.deepEqual(await groups.nth(3).locator('strong').allTextContents(), ['需求看板', '本机终端', '本机目录']);
  assert.deepEqual(await groups.locator('button:has(.assistant-tool-badge) strong').allTextContents(),
    ['本地控制','MD文档','文本工具','知识记忆','网址导航','用户收藏','问题沉淀','需求看板','网络请求']);
  await groups.first().locator('summary').click();
  await groups.last().locator('summary').press('Enter');
  await page.waitForFunction(() => ['助手管理','实用工具'].every(group =>
    localStorage.getItem('assistant-tool-group-collapsed:' + group) === '1'));
  await page.reload();
  assert.deepEqual(await states(), [false, true, true, true, true, false]);
  await groups.last().locator('summary').click();
  await page.locator('#assistant-tool-drawer').evaluate(el => el.style.setProperty('--assistant-tool-drawer-width', '360px'));
  await groups.last().locator('button').filter({hasText:'JSON格式化'}).click();
  await page.locator('#assistant-tool-add').click();
  const menu = page.locator('#assistant-tool-menu');
  assert.deepEqual(await menu.locator('strong').allTextContents(), names);
  assert.equal(await menu.locator('button').count(), 20);
  assert.equal(await menu.locator('[data-tool="proxy-capture"]').count(), 1);
  assert.ok(await menu.evaluate(el => el.scrollWidth <= el.clientWidth));
  await menu.locator('[data-tool="console"]').click();
  await page.locator('iframe[data-tool="console"]').waitFor();
  await page.locator('#assistant-tool-close').click();
  assert.deepEqual(await states(), [false, true, true, true, true, true]);
  assert.deepEqual(errors, []);
});

test('recent tools persist and appear once in the palette, including from a focused drawer', browserOptions, async t => {
  const { page, errors } = await openWorkbench(t);
  page.setDefaultTimeout(6500);
  for (const tool of ['json','network','markdown','network']) await page.evaluate(tool => openAssistantToolDrawer(tool), tool);
  const recent = page.locator('#assistant-recent-tools > div button');
  const expected = ['网络请求','MD文档','JSON格式化'];
  assert.deepEqual(await recent.allTextContents(), expected);
  assert.equal(await recent.locator('.assistant-tool-badge').count(),0);
  await page.frameLocator('iframe[data-tool="network"]').locator('#network-url').press('Meta+k');
  const labels = page.locator('#assistant-command-list strong');
  await labels.first().waitFor();
  assert.deepEqual((await labels.allTextContents()).slice(0,3), expected);
  assert.equal(await page.locator('.assistant-command-option').first().locator('.assistant-tool-badge').count(),0);
  assert.equal((await labels.allTextContents()).filter(name=>name==='网络请求').length,1);
  await page.fill('#assistant-command-search','MCP');
  assert.ok((await labels.allTextContents()).includes('网络请求'));
  assert.ok(!(await labels.allTextContents()).includes('定时任务'));
  await page.reload();
  assert.deepEqual(await recent.allTextContents(), expected);
  await page.keyboard.press('Control+k');
  await page.locator('#assistant-command-list .recent-tools-clear').click();
  assert.ok(await page.locator('#assistant-recent-tools').isHidden());
  assert.equal(await page.locator('.assistant-command-group-heading').count(),0);
  await page.keyboard.press('Escape');
  await page.evaluate(() => openAssistantToolDrawer('markdown'));
  await page.click('#assistant-tool-close');
  await page.locator('#assistant-recent-tools .recent-tools-clear').click();
  await page.reload();
  assert.equal(await recent.count(),0);
  assert.deepEqual(errors, []);
});

test('narrow tool libraries overlay the editor and save remains clickable', browserOptions, async t => {
  const { page, errors } = await openWorkbench(t);
  page.setDefaultTimeout(6500);
  const drawer = page.locator('#assistant-tool-drawer');
  for (const tool of ['network','markdown','file-browser']) {
    await page.locator('#assistant-all-tools button').filter({hasText: {network:'网络请求', markdown:'MD文档', 'file-browser':'本机目录'}[tool]}).click();
    const frame = page.frameLocator('iframe[data-tool="'+tool+'"]');
    const toggle = frame.locator('.library-toggle:visible');
    await toggle.waitFor();
    for (const width of [530,360]) {
      await drawer.evaluate((el,w)=>el.style.setProperty('--assistant-tool-drawer-width', w+'px'),width);
      const main = frame.locator('.network-editor:visible,.markdown-editor-workspace:visible,.file-browser-viewer:visible');
      const full = await main.boundingBox();
      assert.ok(full.width >= width-28, tool);
      assert.equal(await toggle.getAttribute('aria-expanded'),'false');
      await toggle.click();
      assert.equal(await toggle.getAttribute('aria-expanded'),'true');
      assert.equal((await main.boundingBox()).width, full.width);
      const side = frame.locator('.markdown-library:visible,.network-library:visible,.file-browser-sidebar:visible');
      assert.ok((await side.boundingBox()).height > 300);
      await page.keyboard.press('Escape');
      assert.equal(await toggle.getAttribute('aria-expanded'),'false');
      if (tool==='network') {
        const save=frame.locator('#network-save-request');
        await save.click({trial:true});
        assert.ok((await save.boundingBox()).y+30 <= (await frame.locator('#network-url').boundingBox()).y);
      }
      if (tool==='markdown') {
        await frame.locator('#markdown-title').click({trial:true});
        assert.ok((await frame.locator('#markdown-input').boundingBox()).height>150);
      }
    }
    await page.click('#assistant-tool-close');
  }
  assert.deepEqual(errors, []);
});

test('narrow drawer lists all tool groups and scrolls to the active tab', browserOptions, async t => {
  const { page, errors } = await openWorkbench(t);
  page.setDefaultTimeout(8000);
  const drawer = page.locator('#assistant-tool-drawer');
  await drawer.evaluate(el => el.style.setProperty('--assistant-tool-drawer-width', '360px'));
  await page.locator('#assistant-all-tools button').filter({ hasText: '知识记忆' }).click();
  const tabs = drawer.locator('#assistant-tool-tabs');
  const all = await page.locator('#assistant-all-tools button strong').allTextContents();
  assert.equal(all.length, 20);
  assert.ok(all.includes('代理抓包'));
  assert.deepEqual(await tabs.getByRole('tab').allTextContents(), all);
  await tabs.hover();
  await page.mouse.wheel(0, 220);
  await page.waitForFunction(() => document.getElementById('assistant-tool-tabs').scrollLeft > 0);
  await tabs.getByRole('tab', { name: 'JSON格式化' }).click();
  await drawer.locator('iframe[data-tool="json"]').waitFor();
  assert.deepEqual(await tabs.getByRole('tab').allTextContents(), all);
  await page.evaluate(() => openAssistantToolDrawer('console'));
  assert.ok(await tabs.evaluate(el => el.scrollLeft < 15));
  assert.deepEqual(errors, []);
});
