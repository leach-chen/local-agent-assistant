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
