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
const editorShortcut = key => process.platform === 'darwin'
  ? (key === 'y' ? 'Meta+Shift+z' : `Meta+${key}`)
  : `Control+${key}`;

test('native text opening remembers paths for copy and reveal, including after reload', { skip: !executable, timeout: 60000 }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-native-text-ui-'));
  const file = path.join(directory, '中文 & log.txt'); fs.writeFileSync(file, 'original\n中文');
  const secondFile = path.join(directory, 'second.log'); fs.writeFileSync(secondFile, 'second log');
  let selections = 0;
  const app = createApp({ store: new ConfigStore(path.join(directory, 'state')),
    localTextFilePicker: async () => { selections++; return [file, secondFile]; },
    listener: { client: null, async start() {}, async stop() {} } });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ headless: true, executablePath: executable });
  t.after(async () => {
    await browser.close(); app.terminal.close(); await app.workerClient?.stop();
    await new Promise(resolve => app.server.close(resolve)); app.automation.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const context = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'] });
  const page = await context.newPage();
  const origin = `http://127.0.0.1:${app.server.address().port}`;
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  let associations = 0; let reveals = 0;
  page.on('request', request => { if (request.url().includes('/local-file-locations/select-file')) associations++; });
  await page.route('**/api/local-file-locations/reveal', async route => {
    reveals++; assert.deepEqual(route.request().postDataJSON().relativePath, [path.basename(file)]);
    await route.fulfill({ json: { path: file } });
  });
  await page.goto(origin + '/#logs');
  await page.locator('#log-file-menu > summary').click(); await page.locator('#log-open').click();
  await page.waitForFunction(() => document.querySelectorAll('#log-tabs [role="tab"]').length === 2);
  await page.locator('#log-tabs [role="tab"]').first().click();
  const editor = page.locator('.log-editor-document:not([hidden]) .cm-content'); await editor.waitFor();
  assert.equal(await editor.innerText(), 'original\n中文');
  const locationAction = async id => {
    await editor.click({ button: 'right' }); await page.locator(id).click();
  };
  await locationAction('#log-ai-copy-path');
  await page.waitForFunction(() => document.querySelector('#log-notice').textContent.includes('已复制文件绝对路径'));
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), fs.realpathSync(file));
  await locationAction('#log-ai-reveal-file');
  await page.waitForFunction(() => document.querySelector('#log-notice').textContent.includes('已在系统文件管理器中显示'));
  assert.equal(reveals, 1);
  await editor.click(); await page.keyboard.press('Control+End'); await page.keyboard.insertText('\nedit');
  await page.keyboard.press('Control+s');
  await page.waitForFunction(() => document.querySelector('#log-notice').textContent.includes('已保存到本地文件'));
  assert.equal(fs.readFileSync(file, 'utf8'), 'original\n中文\nedit');
  await page.reload(); await editor.waitFor();
  assert.equal(await editor.innerText(), 'original\n中文\nedit');
  await locationAction('#log-ai-copy-path');
  await page.waitForFunction(() => document.querySelector('#log-notice').textContent.includes('已复制文件绝对路径'));
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), fs.realpathSync(file));
  await locationAction('#log-ai-reveal-file');
  await page.waitForFunction(() => document.querySelector('#log-notice').textContent.includes('已在系统文件管理器中显示'));
  assert.equal(reveals, 2);
  await editor.click(); await page.keyboard.press('Control+End'); await page.keyboard.insertText('\nrestored edit');
  await page.keyboard.press('Control+s');
  await page.waitForFunction(() => document.querySelector('#log-notice').textContent.includes('已保存到本地文件'));
  assert.ok(fs.readFileSync(file, 'utf8').endsWith('restored edit'));
  fs.writeFileSync(file, 'changed externally');
  await editor.click(); await page.keyboard.insertText('\nkeep draft'); await page.keyboard.press('Control+s');
  await page.waitForFunction(() => document.querySelector('#log-notice').textContent.includes('原文件已被其他程序修改'));
  assert.equal(fs.readFileSync(file, 'utf8'), 'changed externally');
  assert.equal(selections, 1); assert.equal(associations, 0); assert.deepEqual(errors, []);
});

test('dropping a file associates its source without a file picker and remembers it after reload', { skip: !executable, timeout: 60000 }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-dropped-text-ui-'));
  const file = path.join(directory, '拖入 & notes.txt'); fs.writeFileSync(file, 'dragged original\n中文');
  const secondFile = path.join(directory, 'second.log'); fs.writeFileSync(secondFile, 'second log\n独立文件');
  const stat = fs.statSync(file);
  let discoveries = 0; let pickers = 0; let reveals = 0;
  const app = createApp({ store: new ConfigStore(path.join(directory, 'state')),
    localTextDropCandidates: async names => { discoveries++; return [file, secondFile].filter(candidate => names.includes(path.basename(candidate))); },
    localTextFilePicker: async () => { pickers++; return []; },
    listener: { client: null, async start() {}, async stop() {} } });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ headless: true, executablePath: executable });
  t.after(async () => {
    await browser.close(); app.terminal.close(); await app.workerClient?.stop();
    await new Promise(resolve => app.server.close(resolve)); app.automation.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const context = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'] });
  const page = await context.newPage();
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.route('**/api/local-file-locations/select-file', async route => { pickers++; await route.fulfill({ json: { location: null } }); });
  await page.route('**/api/local-file-locations/reveal', async route => {
    reveals++; assert.deepEqual(route.request().postDataJSON().relativePath, [path.basename(file)]);
    await route.fulfill({ json: { path: file } });
  });
  await page.goto(`http://127.0.0.1:${app.server.address().port}/#logs`);
  await page.evaluate(({ name, text, lastModified }) => {
    const transfer = new DataTransfer(); transfer.items.add(new File([text], name, { lastModified }));
    document.querySelector('#log-page').dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }));
  }, { name: path.basename(file), text: fs.readFileSync(file, 'utf8'), lastModified: Math.floor(stat.mtimeMs) });
  const editor = page.locator('.log-editor-document:not([hidden]) .cm-content'); await editor.waitFor();
  assert.equal(await editor.innerText(), 'dragged original\n中文');
  // A file dropped directly onto CodeMirror must open a tab without editing the previous file.
  await editor.evaluate((element, { name, text }) => {
    const transfer = new DataTransfer(); transfer.items.add(new File([text], name));
    element.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }));
  }, { name: path.basename(secondFile), text: fs.readFileSync(secondFile, 'utf8') });
  await page.waitForFunction(() => document.querySelectorAll('#log-tabs [role="tab"]').length === 2 && document.querySelector('.log-editor-document:not([hidden]) .cm-content')?.textContent.includes('second log'));
  assert.equal(await page.locator('#log-tabs .dirty').count(), 0);
  await page.locator('#log-tabs [role="tab"]').first().click();
  assert.equal(await editor.innerText(), 'dragged original\n中文');
  await page.waitForFunction(async () => {
    const { documents } = await window.TextWorkspace.load();
    return documents.length === 2 && documents.every(document => !document.dirty && document.revision === 0);
  });
  await editor.click({ button: 'right' }); await page.locator('#log-ai-copy-path').click();
  await page.waitForFunction(() => document.querySelector('#log-notice').textContent.includes('已复制文件绝对路径'));
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), fs.realpathSync(file));
  await page.waitForFunction(async () => (await window.TextWorkspace.load()).documents[0]?.location?.kind === 'file');
  await page.reload(); await editor.waitFor();
  await editor.click({ button: 'right' }); await page.locator('#log-ai-reveal-file').click();
  await page.waitForFunction(() => document.querySelector('#log-notice').textContent.includes('已在系统文件管理器中显示'));
  assert.equal(reveals, 1); assert.equal(pickers, 0); assert.equal(discoveries, 2); assert.deepEqual(errors, []);
});

test('text tool edits, replaces, restores drafts and saves through native file handles', { skip: !executable, timeout: 90000 }, async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-text-ui-'));
  const app = createApp({ store: new ConfigStore(directory), listener: { client: null, async start() {}, async stop() {} } });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ headless: true, executablePath: executable });
  t.after(async () => {
    await browser.close(); app.terminal.close(); await app.workerClient?.stop();
    await new Promise(resolve => app.server.close(resolve)); app.automation.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const page = await browser.newPage({ viewport: { width: 1500, height: 1000 } });
  const fileNameIsRed = () => page.locator('.log-file-tab.active [role="tab"]').evaluate(element => {
    const [red, green, blue] = getComputedStyle(element).color.match(/[\d.]+/g).map(Number);
    return red > green && red > blue;
  });
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  const settled = () => page.waitForFunction(() => {
    const state = document.querySelector('#log-save-state').textContent;
    return state.includes('已暂存') && !state.includes('正在');
  });
  await page.goto(`http://127.0.0.1:${app.server.address().port}/#logs`);
  await page.locator('#log-file-menu > summary').click();
  await page.locator('#log-new').click();
  const editor = page.locator('.log-editor-document:not([hidden]) .cm-content');
  await editor.click(); await page.keyboard.insertText('needle\nneedle needle\n中文文本');
  assert.equal(await page.locator('#log-summary').isVisible(), false);
  assert.equal(await page.locator('#log-level-summary').isVisible(), false);
  assert.equal(await page.locator('#log-save-state').isVisible(), false);
  assert.equal(await fileNameIsRed(), true);
  assert.equal(await page.locator('#log-edit').count(), 0);
  await editor.locator('.cm-line').first().dblclick({ position: { x: 25, y: 12 } });
  assert.equal(await page.evaluate(() => window.getSelection().toString()), 'needle');
  await page.locator('.cm-selectionBackground').first().waitFor();
  // Check the painted pixels: a selection element can exist yet be covered by
  // the active line's opaque background, which a visibility check won't detect.
  for (const theme of ['light', 'dark']) {
    await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
    const line = editor.locator('.cm-activeLine');
    const lineBounds = await line.boundingBox();
    const selectionBounds = await page.locator('.cm-selectionBackground').first().boundingBox();
    const png = (await line.screenshot()).toString('base64');
    const pixels = await page.evaluate(async ({ png, x, y }) => {
      const image = new Image(); image.src = `data:image/png;base64,${png}`; await image.decode();
      const canvas = document.createElement('canvas'); canvas.width = image.width; canvas.height = image.height;
      const context = canvas.getContext('2d'); context.drawImage(image, 0, 0);
      return { selected: [...context.getImageData(x, y, 1, 1).data], other: [...context.getImageData(canvas.width - 10, y, 1, 1).data] };
    }, { png, x: Math.round(selectionBounds.x - lineBounds.x + 2), y: Math.round(selectionBounds.y - lineBounds.y + 1) });
    assert.notDeepEqual(pixels.selected, pixels.other, `${theme}: selected text must visibly differ from the rest of the active line`);
  }
  // Typing searches automatically, without clicking Find All.
  await page.locator('#log-search').fill('needle');
  await page.waitForFunction(() => document.querySelector('#log-results-panel').hidden);
  await page.locator('#log-edit-menu > summary').click();
  await page.locator('#log-show-results').click();
  await page.locator('#log-results-rows [data-line="2"]').waitFor();
  await editor.locator('.cm-searchMatch').first().waitFor();
  assert.equal(await editor.locator('.cm-searchMatch').count(), 3);
  assert.deepEqual(await page.locator('#log-results-rows .log-line').evaluateAll(rows => rows.map(row => Number(row.dataset.line))), [1, 2]);
  const resultsPanel = page.locator('#log-results-panel');
  const resizer = page.locator('#log-results-resizer');
  const originalHeight = (await resultsPanel.boundingBox()).height;
  const grip = await resizer.boundingBox();
  await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2); await page.mouse.down();
  await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2 - 80, { steps: 6 }); await page.mouse.up();
  assert.ok(Math.abs((await resultsPanel.boundingBox()).height - originalHeight - 80) < 2);
  await resizer.focus(); await page.keyboard.press('ArrowDown');
  assert.ok(Math.abs((await resultsPanel.boundingBox()).height - originalHeight - 56) < 2);
  const resizedResultsHeight = await resultsPanel.evaluate(element => element.style.height);
  await page.locator('#log-results-rows [data-line="2"]').click();
  assert.equal(await page.locator('#log-selection').textContent(), '当前行 2');
  await page.locator('#log-results-rows [data-line="2"] .log-line-text').dblclick({ position: { x: 25, y: 12 } });
  assert.ok((await page.evaluate(() => window.getSelection().toString())).trim().includes('needle'));
  await page.keyboard.press('Control+f');
  assert.equal((await page.locator('#log-dialog-query').inputValue()).trim(), 'needle');
  await page.locator('#log-dialog-close').click();
  await page.locator('#log-hide-results').click(); await editor.click();
  await editor.locator('.cm-line').first().dblclick({ position: { x: 25, y: 12 } });
  assert.equal(await page.evaluate(() => window.getSelection().toString()), 'needle');
  await page.keyboard.press('Control+f');
  assert.equal(await page.locator('#log-dialog-query').inputValue(), 'needle');
  const dialog = page.locator('#log-search-dialog');
  const beforeDrag = await dialog.boundingBox();
  const heading = await page.locator('#log-dialog-drag').boundingBox();
  await page.mouse.move(heading.x + 70, heading.y + 15); await page.mouse.down();
  await page.mouse.move(heading.x - 130, heading.y + 115, { steps: 6 }); await page.mouse.up();
  const afterDrag = await dialog.boundingBox();
  assert.ok(Math.abs(afterDrag.x - (beforeDrag.x - 200)) < 2);
  assert.ok(Math.abs(afterDrag.y - (beforeDrag.y + 100)) < 2);
  assert.equal(await page.locator('#log-options').count(), 0);
  assert.equal(await page.locator('.log-document-toolbar #log-search').count(), 1);
  await page.locator('#log-dialog-count').click();
  await page.waitForFunction(() => document.querySelector('#log-dialog-message').textContent.includes('3 处'));
  await page.locator('#log-dialog-close').click(); await page.keyboard.press('Control+f');
  assert.equal(await page.locator('#log-search-history').isHidden(), true);
  await page.locator('#log-dialog-query').click();
  await page.locator('#log-search-history').waitFor();
  assert.equal(await page.locator('#log-search-history-list .log-search-history-item').first().textContent(), 'needle');
  await page.locator('#log-clear-search-history').click();
  assert.equal(await page.locator('#log-search-history').isHidden(), true);
  await page.locator('#log-dialog-replace-tab').click(); await page.locator('#log-dialog-replacement').fill('changed');
  await page.locator('#log-dialog-replace-all').click();
  assert.ok((await editor.innerText()).includes('changed changed'));
  await page.locator('#log-dialog-replacement').click();
  await page.locator('#log-replace-history').waitFor();
  assert.equal(await page.locator('#log-replace-history-list .log-search-history-item').first().textContent(), 'changed');
  await page.locator('#log-dialog-opacity').fill('0.8');
  assert.equal(await dialog.evaluate(element => element.style.opacity), '0.8');
  await page.locator('#log-clear-replace-history').click();
  await page.locator('#log-dialog-close').click(); await editor.click(); await page.keyboard.press(editorShortcut('z'));
  assert.ok((await editor.innerText()).includes('needle needle'));
  await page.locator('#log-view-menu > summary').click();
  await page.locator('#log-wrap').check();
  await page.locator('#log-view-menu > summary').click();
  await settled(); await page.waitForTimeout(250);
  // Older workspaces may have persisted the removed view-only mode.
  await page.evaluate(async () => {
    const { documents } = await window.TextWorkspace.load();
    await window.TextWorkspace.put({ ...documents[0], editing: false });
  });
  await page.reload(); await editor.waitFor();
  assert.equal(await editor.getAttribute('contenteditable'), 'true');
  assert.equal(await fileNameIsRed(), true);
  assert.ok((await editor.innerText()).includes('needle needle'));
  assert.equal(await page.locator('#log-wrap').isChecked(), true);
  assert.equal(await page.locator('#log-results-panel').isHidden(), true);
  assert.equal(await resultsPanel.evaluate(element => element.style.height), resizedResultsHeight);
  assert.equal(await page.locator('#log-search').inputValue(), 'needle');
  await editor.locator('.cm-searchMatch').first().waitFor();
  assert.equal(await page.locator('#log-page > header').count(), 0);
  assert.equal(await page.locator('a[href="#logs"]').textContent(), '≡文本工具');

  // OPFS provides real FileSystemFileHandle / createWritable behavior without opening OS dialogs.
  await page.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    window.textTestHandle = await root.getFileHandle('saved-text.txt', { create: true });
    window.textTestPicks = 0;
    window.showSaveFilePicker = async () => { window.textTestPicks += 1; return window.textTestHandle; };
  });
  await editor.click(); await page.keyboard.press('Control+s');
  await page.waitForFunction(() => document.querySelector('#log-notice').textContent.includes('已保存到本地文件'));
  assert.equal(await fileNameIsRed(), false);
  assert.equal(await page.evaluate(async () => (await window.textTestHandle.getFile()).text()), 'needle\nneedle needle\n中文文本');
  await editor.click(); await page.keyboard.press('Control+End'); await page.keyboard.insertText('\n再次保存');
  await settled();
  await page.waitForFunction(() => document.querySelector('#log-summary').textContent.includes('原文 4 行'));
  assert.equal(await fileNameIsRed(), true);
  assert.equal(await page.evaluate(async () => (await window.textTestHandle.getFile()).text()), 'needle\nneedle needle\n中文文本');
  await page.keyboard.press(editorShortcut('z'));
  assert.equal(await fileNameIsRed(), false);
  assert.equal(await editor.innerText(), 'needle\nneedle needle\n中文文本');
  await page.keyboard.press(editorShortcut('y'));
  assert.equal(await fileNameIsRed(), true);
  assert.ok((await editor.innerText()).endsWith('再次保存'));
  await page.keyboard.press('Control+s');
  await page.waitForFunction(() => !document.querySelector('.log-file-tab [role="tab"]').textContent.includes('●'));
  assert.equal(await page.evaluate(() => window.textTestPicks), 1);
  assert.equal(await fileNameIsRed(), false);
  assert.ok((await page.evaluate(async () => (await window.textTestHandle.getFile()).text())).endsWith('再次保存'));
  // The new save point must replace the previous one without resetting undo.
  await page.keyboard.press(editorShortcut('z'));
  assert.equal(await fileNameIsRed(), true);
  assert.equal(await editor.innerText(), 'needle\nneedle needle\n中文文本');
  await page.keyboard.press(editorShortcut('y'));
  assert.equal(await fileNameIsRed(), false);

  await editor.click(); await page.keyboard.press('Control+End'); await page.keyboard.insertText('\nneedle latest');
  await page.keyboard.press('Control+f'); await page.locator('#log-dialog-query').fill('latest');
  await page.locator('#log-dialog-all').click();
  await page.waitForFunction(() => !document.querySelector('#log-results-panel').hidden);
  await page.locator('#log-results-rows [data-line="5"]').waitFor();
  assert.equal(await page.locator('#log-results-rows .log-line').count(), 1);

  await editor.click(); await page.keyboard.press('Control+End'); await page.keyboard.insertText('\n保留未保存草稿');
  await page.evaluate(async () => { const writer = await window.textTestHandle.createWritable(); await writer.write('changed outside editor'); await writer.close(); });
  await page.keyboard.press('Control+s');
  await page.waitForFunction(() => document.querySelector('#log-notice').textContent.includes('原文件已被其他程序修改'));
  assert.equal(await fileNameIsRed(), true);
  assert.equal(await page.evaluate(async () => (await window.textTestHandle.getFile()).text()), 'changed outside editor');
  await settled(); await page.reload(); await editor.waitFor();
  assert.ok((await editor.innerText()).includes('保留未保存草稿'));
  // The saved baseline remains available even if the original file changed.
  await editor.click(); await page.keyboard.press(editorShortcut('a'));
  await page.keyboard.insertText('needle\nneedle needle\n中文文本\n再次保存');
  assert.equal(await fileNameIsRed(), false);
  assert.equal(await page.evaluate(async () => {
    const directory = await navigator.storage.getDirectory();
    return (await (await directory.getFileHandle('saved-text.txt')).getFile()).text();
  }), 'changed outside editor');
  await page.keyboard.press(editorShortcut('z'));
  assert.equal(await fileNameIsRed(), true);
  await page.keyboard.press('Control+n');
  await editor.click(); await page.keyboard.insertText('第二个文件的草稿');
  await settled();
  const tabButtons = page.locator('#log-tabs [role="tab"]');
  const namesBefore = await tabButtons.allTextContents();
  const targetBounds = await tabButtons.nth(1).boundingBox();
  await tabButtons.first().dragTo(tabButtons.nth(1), { targetPosition: { x: targetBounds.width - 5, y: 15 } });
  assert.deepEqual(await tabButtons.allTextContents(), [namesBefore[1], namesBefore[0]]);
  assert.equal(await tabButtons.first().getAttribute('aria-selected'), 'true');
  assert.ok((await editor.innerText()).includes('第二个文件的草稿'));
  const reorderedIds = await page.locator('#log-tabs .log-file-tab').evaluateAll(elements => elements.map(element => element.dataset.documentId));
  await page.waitForFunction(async (expected) => {
    const { session } = await window.TextWorkspace.load();
    return JSON.stringify(session.order) === JSON.stringify(expected);
  }, reorderedIds);
  await page.reload(); await editor.waitFor();
  assert.deepEqual(await tabButtons.allTextContents(), [namesBefore[1], namesBefore[0]]);
  assert.equal(await tabButtons.first().getAttribute('aria-selected'), 'true');
  assert.ok((await editor.innerText()).includes('第二个文件的草稿'));
  await tabButtons.last().click();
  assert.ok((await editor.innerText()).includes('保留未保存草稿'));
  await editor.click(); await page.keyboard.press('Control+n'); await editor.click(); await page.keyboard.insertText('123,233,12312,123');
  await page.keyboard.press('Control+h'); await page.locator('#log-dialog-query').fill(',');
  await page.locator('#log-dialog-replacement').fill('\\r\\n');
  await page.locator('#log-mode-normal').check(); await page.locator('#log-dialog-replace-all').click();
  assert.equal(await editor.innerText(), '123\\r\\n233\\r\\n12312\\r\\n123');
  await page.locator('#log-dialog-close').click(); await editor.click(); await page.keyboard.press(editorShortcut('z'));
  assert.equal(await editor.innerText(), '123,233,12312,123');
  await page.keyboard.press('Control+h'); await page.locator('#log-dialog-query').fill(',');
  await page.locator('#log-mode-extended').check(); await page.locator('#log-dialog-replacement').fill('\\r\\n');
  await page.locator('#log-dialog-replace-all').click();
  assert.equal(await editor.innerText(), '123\n233\n12312\n123');
  await page.locator('#log-dialog-query').fill('233\\r\\n12312'); await page.locator('#log-dialog-count').click();
  await page.waitForFunction(() => document.querySelector('#log-dialog-message').textContent.includes('1 处'));
  await page.locator('#log-dialog-all').click();
  await page.waitForFunction(() => !document.querySelector('#log-results-panel').hidden);
  await page.locator('#log-results-rows [data-line="3"]').waitFor();
  assert.deepEqual(await page.locator('#log-results-rows .log-line').evaluateAll(elements => elements.map(element => Number(element.dataset.line))), [2, 3]);
  await settled(); await page.waitForTimeout(250); await page.reload(); await editor.waitFor();
  assert.equal(await editor.innerText(), '123\n233\n12312\n123');
  assert.equal(await page.locator('#log-mode-extended').isChecked(), true);
  assert.deepEqual(errors, []);
});
