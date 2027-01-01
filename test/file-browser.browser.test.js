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

test('paste files into the current directory or a folder menu without overwriting or intercepting editor paste', { skip: !executable, timeout: 40000 }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-directory-paste-'));
  const root = path.join(directory, 'files'), sub = path.join(root, '素材');
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(root, 'note.txt'), 'old');
  const app = createApp({ store: new ConfigStore(path.join(directory, 'state')), localDirectoryPicker: async () => root });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ headless: true, executablePath: executable });
  t.after(async () => {
    await browser.close(); app.terminal.close(); await app.workerClient?.stop();
    app.server.closeAllConnections(); await new Promise(resolve => app.server.close(resolve)); app.automation.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const page = await browser.newPage();
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${app.server.address().port}/#file-browser`);
  await page.click('#file-browser-open');
  const row = name => page.locator('#file-browser-list').getByText(name, { exact: true });
  const status = page.locator('#file-browser-status');
  const folder = page.getByText('素材', { exact: true });
  await folder.waitFor();
  const paste = () => page.evaluate(() => {
    const data = new DataTransfer();
    data.items.add(new File([new Uint8Array([0, 1, 255])], 'image.png', { type: 'image/png' }));
    data.items.add(new File(['new'], 'note.txt'));
    return document.activeElement.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  });
  assert.equal(await paste(), false);
  await page.getByText('note (1).txt', { exact: true }).waitFor();
  assert.deepEqual(fs.readFileSync(path.join(root, 'image.png')), Buffer.from([0, 1, 255]));
  assert.equal(fs.readFileSync(path.join(root, 'note.txt'), 'utf8'), 'old');
  assert.equal(fs.readFileSync(path.join(root, 'note (1).txt'), 'utf8'), 'new');
  await folder.click({ button: 'right' });
  await page.getByRole('menuitem', { name: /粘贴到此处/ }).waitFor();
  assert.equal(await paste(), false);
  await status.filter({ hasText: '粘贴到“素材”' }).waitFor();
  assert.deepEqual(fs.readFileSync(path.join(sub, 'image.png')), Buffer.from([0, 1, 255]));
  await row('note.txt').click();
  await page.locator('.file-browser-editor').focus();
  assert.equal(await paste(), true);
  await page.evaluate(() => {
    document.execCommand = command => {
      window.testTransfer = new DataTransfer();
      return !document.activeElement.dispatchEvent(new ClipboardEvent(command, { clipboardData: window.testTransfer, bubbles: true, cancelable: true }));
    };
  });
  await row('note.txt').click({ button: 'right' });
  await page.getByRole('menuitem', { name: '复制文件', exact: true }).click();
  await status.filter({ hasText: '已复制' }).waitFor();
  await folder.click();
  await row('note.txt').waitFor();
  await page.evaluate(() => document.body.dispatchEvent(new ClipboardEvent('paste', { clipboardData: window.testTransfer, bubbles: true, cancelable: true })));
  await page.getByText('note (1).txt', { exact: true }).waitFor();
  assert.equal(fs.readFileSync(path.join(sub, 'note (1).txt'), 'utf8'), 'old');
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', { value: { read: async () => [{
      types: ['image/png'], getType: async () => new Blob(['screenshot'], { type: 'image/png' })
    }] } });
  });
  await page.locator('#file-browser-list').click({ button: 'right', position: { x: 5, y: 280 } });
  await page.getByRole('menuitem', { name: /粘贴到此处/ }).click();
  await status.filter({ hasText: '已将“截图-' }).waitFor();
  const image = fs.readdirSync(sub).find(name => /^截图-\d+\.png$/.test(name));
  assert.equal(fs.readFileSync(path.join(sub, image), 'utf8'), 'screenshot');
  assert.deepEqual(errors, []);
});

test('local directory formats JSON content and saves through existing editor controls', { skip: !executable, timeout: 60000 }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-directory-json-'));
  const root = path.join(directory, 'files'); fs.mkdirSync(root);
  const jsonFile = path.join(root, 'config.json');
  const json = { enabled: true, items: [1, { name: '中文' }] };
  const original = `\ufeff${JSON.stringify(json)}\r\n`;
  fs.writeFileSync(jsonFile, original);
  const textFile = path.join(root, 'response.txt'); fs.writeFileSync(textFile, '[{"id":1},{"id":2}]');
  const invalidFile = path.join(root, 'invalid.json'); fs.writeFileSync(invalidFile, '{"broken":}');
  fs.writeFileSync(path.join(root, 'plain.txt'), 'ordinary text');
  const app = createApp({ store: new ConfigStore(path.join(directory, 'state')), localDirectoryPicker: async () => root,
    listener: { client: null, async start() {}, async stop() {} } });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  let browser;
  t.after(async () => {
    await browser?.close(); app.terminal.close(); await app.workerClient?.stop();
    app.server.closeAllConnections(); await new Promise(resolve => app.server.close(resolve)); app.automation.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  browser = await chromium.launch({ headless: true, executablePath: executable });
  const page = await browser.newPage(); const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${app.server.address().port}/#file-browser`);
  const button = page.locator('#file-browser-format-json');
  assert.equal(await button.isVisible(), false);
  await page.locator('#file-browser-open').click();
  const open = name => page.locator('.file-browser-entry').filter({ hasText: name }).click();
  const editor = page.locator('.file-browser-editor');
  await open('config.json'); await button.waitFor();
  await page.clock.install(); await page.clock.pauseAt(new Date());
  await button.click();
  assert.equal(await editor.inputValue(), JSON.stringify(json, null, 2));
  assert.equal(await editor.evaluate(element => element.selectionStart), 0);
  assert.equal(await page.locator('#file-browser-unsaved').isVisible(), true);
  assert.equal(await page.locator('.file-browser-entry.active .file-browser-unsaved-dot').isVisible(), true);
  await page.clock.runFor(9999);
  assert.equal(fs.readFileSync(jsonFile, 'utf8'), original);
  await page.clock.runFor(1);
  await page.waitForFunction(() => document.querySelector('#file-browser-unsaved').hidden);
  assert.equal(fs.readFileSync(jsonFile, 'utf8'), '\ufeff' + JSON.stringify(json, null, 2).replace(/\n/g, '\r\n'));
  await page.clock.resume();
  await open('response.txt'); await button.waitFor(); await button.click();
  assert.equal(await editor.inputValue(), JSON.stringify([{ id: 1 }, { id: 2 }], null, 2));
  await page.keyboard.press('Control+s');
  await page.waitForFunction(() => document.querySelector('#file-browser-unsaved').hidden);
  assert.equal(fs.readFileSync(textFile, 'utf8'), await editor.inputValue());
  await open('invalid.json'); await button.click();
  assert.match(await page.locator('#file-browser-status').textContent(), /JSON 格式无效/);
  assert.equal(await editor.inputValue(), '{"broken":}');
  assert.equal(fs.readFileSync(invalidFile, 'utf8'), '{"broken":}');
  assert.equal(await page.locator('#file-browser-unsaved').isVisible(), false);
  await open('plain.txt'); assert.equal(await button.isVisible(), false);
  await editor.fill('{"pasted":true}'); await button.waitFor(); await button.click();
  assert.equal(await editor.inputValue(), '{\n  "pasted": true\n}');
  await page.keyboard.press('Meta+s');
  await page.waitForFunction(() => document.querySelector('#file-browser-unsaved').hidden);
  assert.deepEqual(errors, []);
});

test('local directory save shortcuts cancel browser saving and flush text and Markdown edits', { skip: !executable, timeout: 60000 }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-directory-shortcuts-'));
  const root = path.join(directory, 'files'); fs.mkdirSync(root);
  const textFile = path.join(root, 'note.txt'); fs.writeFileSync(textFile, 'original');
  const markdownFile = path.join(root, '说明.md'); fs.writeFileSync(markdownFile, '\ufeff# Original\r\n');
  const app = createApp({ store: new ConfigStore(path.join(directory, 'state')),
    localDirectoryPicker: async () => root,
    listener: { client: null, async start() {}, async stop() {} } });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    app.terminal.close(); await app.workerClient?.stop();
    app.server.closeAllConnections();
    await new Promise(resolve => app.server.close(resolve)); app.automation.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const browser = await chromium.launch({ headless: true, executablePath: executable });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${app.server.address().port}/#file-browser`);
  await page.locator('.main-content.file-browser-mode').waitFor();
  await page.evaluate(() => {
    window.addEventListener('keydown', event => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') window.savePrevented = event.defaultPrevented;
    });
  });
  const pressSave = async shortcut => {
    await page.evaluate(() => { window.savePrevented = null; });
    await page.keyboard.press(shortcut);
    assert.equal(await page.evaluate(() => window.savePrevented), true);
  };
  const saved = async () => {
    await page.waitForFunction(() => document.querySelector('#file-browser-unsaved').hidden);
    assert.equal(await page.locator('.file-browser-entry.active .file-browser-unsaved-dot').isVisible(), false);
    assert.doesNotMatch(await page.locator('#file-browser-status').textContent(), /正在保存|已保存/);
  };
  // Even with no file selected, the shortcut must not open Save Page.
  await pressSave('Control+s');
  await page.locator('#file-browser-open').click();
  await page.locator('.file-browser-entry').filter({ hasText: 'note.txt' }).click();
  const editor = page.locator('.file-browser-editor'); await editor.waitFor();
  // Auto-save waits ten seconds after the last edit. Reverting clears the dot without a write.
  await page.clock.install();
  await page.clock.pauseAt(new Date());
  await editor.fill('pending auto-save');
  assert.equal(await page.locator('#file-browser-unsaved').isVisible(), true);
  assert.equal(await page.locator('.file-browser-entry.active .file-browser-unsaved-dot').isVisible(), true);
  await page.clock.runFor(9000);
  assert.equal(fs.readFileSync(textFile, 'utf8'), 'original');
  await editor.fill('original');
  assert.equal(await page.locator('#file-browser-unsaved').isVisible(), false);
  await editor.fill('auto-saved after ten seconds');
  await page.clock.runFor(9999);
  assert.equal(fs.readFileSync(textFile, 'utf8'), 'original');
  await page.clock.runFor(1); await saved();
  assert.equal(fs.readFileSync(textFile, 'utf8'), 'auto-saved after ten seconds');
  await page.clock.resume();
  for (const [shortcut, text] of [['Control+s', 'Windows / Linux 保存'], ['Meta+s', 'macOS 保存']]) {
    await editor.fill(text);
    assert.equal(await page.locator('#file-browser-unsaved').isVisible(), true);
    await pressSave(shortcut); await saved();
    assert.equal(fs.readFileSync(textFile, 'utf8'), text);
  }

  // A second shortcut during an outstanding save must also save the newer draft.
  let releaseWrite;
  const writeGate = new Promise(resolve => { releaseWrite = resolve; });
  let writeStarted;
  const writeReady = new Promise(resolve => { writeStarted = resolve; });
  let writes = 0;
  await page.route('**/api/local-directories/write', async route => {
    if (++writes === 1) { writeStarted(); await writeGate; }
    await route.continue();
  });
  await editor.fill('first draft'); await pressSave('Control+s'); await writeReady;
  await editor.fill('newer draft'); await pressSave('Meta+s');
  assert.equal(await page.locator('#file-browser-unsaved').isVisible(), true);
  releaseWrite(); await saved();
  assert.equal(fs.readFileSync(textFile, 'utf8'), 'newer draft');
  assert.equal(writes, 2);
  await page.unroute('**/api/local-directories/write');

  await page.locator('.file-browser-entry').filter({ hasText: '说明.md' }).click();
  await editor.fill('# Updated\n中文内容\n');
  // The page shortcut also works when focus is in the sidebar/preview controls.
  await page.locator('[data-file-view="preview"]').click();
  await pressSave('Meta+s'); await saved();
  assert.equal(fs.readFileSync(markdownFile, 'utf8'), '\ufeff# Updated\r\n中文内容\r\n');

  // Saving still refuses to overwrite an external modification and retains the draft.
  await page.locator('[data-file-view="both"]').click();
  fs.writeFileSync(markdownFile, 'external update');
  await editor.fill('# Keep this draft'); await pressSave('Control+s');
  await page.waitForFunction(() => document.querySelector('#file-browser-status').classList.contains('error'));
  assert.equal(fs.readFileSync(markdownFile, 'utf8'), 'external update');
  assert.equal(await editor.inputValue(), '# Keep this draft');
  assert.equal(await page.locator('#file-browser-unsaved').isVisible(), true);
  assert.equal(await page.locator('.file-browser-entry.active .file-browser-unsaved-dot').isVisible(), true);

  // Other pages retain their own keyboard behavior.
  assert.equal(await page.evaluate(() => {
    document.querySelector('.main-content').classList.remove('file-browser-mode');
    const event = new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true });
    document.dispatchEvent(event);
    return event.defaultPrevented;
  }), false);
  assert.deepEqual(errors, []);
});
