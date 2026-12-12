'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require('playwright-core');

const executable = [process.env.TEXT_TOOL_BROWSER,
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
].find(file => file && fs.existsSync(file));

test('AI panel resizers drag left to grow, support keyboard sizing, and remember each width', { skip: !executable }, async t => {
  const server = http.createServer((request, response) => { response.writeHead(200, { 'content-type': 'text/html' }); response.end('<!doctype html>'); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ headless: true, executablePath: executable });
  t.after(async () => { await browser.close(); await new Promise(resolve => server.close(resolve)); });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await page.setContent(`<!doctype html><style>
    body { margin: 0; display: flex; height: 100vh; }
    .workspace { flex: 1 1 auto; min-width: 0; }
    aside { position: relative; flex: 0 0 var(--ai-panel-width); width: var(--ai-panel-width); }
    .handle { position: absolute; left: -5px; top: 0; bottom: 0; width: 10px; cursor: ew-resize; }
  </style><main class="workspace"></main>
  <aside id="logs"><div id="logs-handle" class="handle" role="separator" tabindex="0"></div></aside>
  <aside id="writing"><div id="writing-handle" class="handle" role="separator" tabindex="0"></div></aside>`);
  await page.addScriptTag({ path: path.join(__dirname, '..', 'web', 'ai-panel-resizer.js') });
  await page.evaluate(() => {
    AiPanelResizer.attach({ panel: document.querySelector('#logs'), handle: document.querySelector('#logs-handle'), storageKey: 'test:logs', minWidth: 340, maxWidth: 800, defaultWidth: 420 });
    AiPanelResizer.attach({ panel: document.querySelector('#writing'), handle: document.querySelector('#writing-handle'), storageKey: 'test:writing', minWidth: 310, maxWidth: 800, defaultWidth: 380 });
  });

  const logs = page.locator('#logs');
  const handle = page.locator('#logs-handle');
  assert.equal(await logs.evaluate(element => element.getBoundingClientRect().width), 420);
  const box = await handle.boundingBox();
  await page.mouse.move(box.x + box.width / 2, 200);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 - 80, 200);
  await page.mouse.up();
  assert.equal(await logs.evaluate(element => element.getBoundingClientRect().width), 500);
  assert.equal(await page.evaluate(() => localStorage.getItem('test:logs')), '500');

  await handle.focus();
  await page.keyboard.press('ArrowRight');
  assert.equal(await logs.evaluate(element => element.getBoundingClientRect().width), 476);
  assert.equal(await page.evaluate(() => localStorage.getItem('test:logs')), '476');
  const writing = page.locator('#writing');
  const writingHandle = page.locator('#writing-handle');
  assert.equal(await writing.evaluate(element => element.getBoundingClientRect().width), 380);
  const writingBox = await writingHandle.boundingBox();
  await page.mouse.move(writingBox.x + writingBox.width / 2, 300);
  await page.mouse.down();
  await page.mouse.move(writingBox.x + writingBox.width / 2 - 45, 300);
  await page.mouse.up();
  assert.equal(await writing.evaluate(element => element.getBoundingClientRect().width), 425);
  assert.equal(await page.evaluate(() => localStorage.getItem('test:writing')), '425');
});
