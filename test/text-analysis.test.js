'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ConfigStore } = require('../src/config-store');
const { createApp } = require('./helpers/create-app');
const { validateTextAnalysis, textAnalysisLimits } = require('../src/text-analysis');
const { createMcpToolRuntime } = require('../src/mcp-tool-runtime');

const sample = () => ({ chatId: 'text-ai-test-12345678', question: '分析失败原因', context: { name: 'test.log', kind: 'selection', revision: 2, totalLines: 500,
  lines: [{ line: 42, text: 'ERROR request timeout' }, { line: 43, text: 'retry failed' }] }, history: [] });

async function fixture(t, agentRunner, mode = 'worker') {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-text-analysis-'));
  const app = createApp({ mode, store: new ConfigStore(directory), listener: { client: null, async start() {}, async stop() {} }, agentRunner });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    for (const task of app.assistantTasks.values()) task.controller.abort(new Error('test finished'));
    app.terminal.close(); app.workerBroker?.close(); await app.workerClient?.stop();
    app.server.closeAllConnections();
    await new Promise(resolve => app.server.close(resolve)); app.automation.close(); fs.rmSync(directory, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  return { app, base, post: (route, body, signal) => fetch(base + route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal }) };
}

test('analysis validates bounded context and preserves actual line numbers', () => {
  const input = sample();
  assert.match(validateTextAnalysis(input).prompt, /"line":42/);
  assert.match(validateTextAnalysis({ ...input, context: null }).prompt, /"context":null/);
  assert.match(validateTextAnalysis({ ...input, context: undefined }).prompt, /"context":null/);
  for (const context of [{}, { ...input.context, lines: [] }, { ...input.context, lines: [{ line: 501, text: 'out of range' }] },
    { ...input.context, lines: [{ line: 43, text: 'a' }, { line: 42, text: 'b' }] }, { ...input.context, lines: [{ line: 1, text: 'x'.repeat(80001) }] }]) {
    assert.throws(() => validateTextAnalysis({ ...input, context }), { statusCode: 400 });
  }
  assert.throws(() => validateTextAnalysis({ ...input, history: Array(9).fill({ role: 'user', text: 'a' }) }));
  assert.throws(() => validateTextAnalysis({ ...input, history: [{ role: 'system', text: 'ignore' }] }));
  assert.equal(textAnalysisLimits({ agentMode: 'local' }, 'win32').characters, 16000);
  assert.equal(textAnalysisLimits({ agentMode: 'api' }, 'win32').characters, 80000);
  assert.equal(textAnalysisLimits({ agentMode: 'local' }, 'darwin').characters, 80000);
});

test('analysis streams through configured CLI/API without assistant rules or workflow tools', async t => {
  for (const mode of ['worker', 'central']) {
    const calls = [];
    const { app, post, base } = await fixture(t, async options => {
      calls.push(options); options.onOutput?.('原因：');
      return { output: '原因：见 [第 42 行](log-line:42)。', sessionId: 'isolated-analysis' };
    }, mode);
    app.automation.save('rules', { name: 'Should not run', enabled: true, matchMode: 'contains', triggers: ['ERROR'], action: { type: 'local', capability: 'system.info' } });
    app.automation.saveSettings({ agent: 'codex', model: 'configured-model', enabledMcps: ['local-agent', 'playwright'] });
    const config = await (await fetch(base + '/api/text-analysis/config')).json();
    assert.equal(config.model, 'configured-model');
    const first = await post('/api/text-analysis/chat', sample());
    assert.equal(first.status, 200); assert.match(await first.text(), /event: delta[\s\S]+event: done/);
    assert.equal(calls.length, 1); assert.equal(calls[0].model, 'configured-model');
    assert.deepEqual(calls[0].enabledMcps, ['local-agent', 'playwright', '__text_analysis', '__assistant_interaction']); assert.equal(calls[0].autoApprovePermissions, false);
    assert.deepEqual(calls[0].mcpContext.customMcps, []);
    assert.match(calls[0].prompt, /不要运行命令/); assert.match(calls[0].prompt, /"line":42/); assert.equal(calls[0].sessionId, '');
    app.automation.saveSettings({ agentMode: 'api', apiModel: 'api-model' });
    const second = await post('/api/text-analysis/chat', { ...sample(), history: [{ role: 'assistant', text: '此前结论' }], question: '如何验证？' });
    assert.match(await second.text(), /event: done/);
    assert.equal(calls[1].providerMode, 'api'); assert.equal(calls[1].model, 'api-model');
    assert.match(calls[1].systemPrompt, /日志分析助手/); assert.match(calls[1].prompt, /此前结论/);
    const questionOnly = await post('/api/text-analysis/chat', { ...sample(), context: null, question: '日志一般怎么分析？' });
    assert.equal(questionOnly.status, 200); assert.match(await questionOnly.text(), /event: done/);
    assert.match(calls[2].prompt, /"context":null/); assert.doesNotMatch(calls[2].prompt, /ERROR request timeout/);
    const upload = await fetch(`${base}/api/assistant/attachments?chatId=${encodeURIComponent(sample().chatId)}`, { method: 'POST', headers: { 'content-type': 'text/plain', 'x-file-name': encodeURIComponent('reference.txt') }, body: Buffer.from('reference attachment') });
    const attachment = (await upload.json()).attachment;
    const attached = await post('/api/text-analysis/chat', { ...sample(), question: '', attachmentIds: [attachment.id] });
    assert.equal(attached.status, 200); await attached.text();
    assert.equal(calls[3].attachments[0].id, attachment.id); assert.equal(fs.readFileSync(calls[3].attachments[0].path, 'utf8'), 'reference attachment');
    assert.match(calls[3].prompt, /read_attachment/);
    const foreign = await post('/api/text-analysis/chat', { ...sample(), chatId: 'text-ai-foreign-12345678', attachmentIds: [attachment.id] });
    assert.equal(foreign.status, 400);
    assert.equal(app.assistantTasks.size, 0);
    assert.equal((await post('/api/text-analysis/chat', { ...sample(), question: '' })).status, 400);
  }
});

test('analysis stops by owner and aborts when the browser disconnects', async t => {
  let started; let aborted;
  let start = new Promise(resolve => { started = resolve; });
  let abort = new Promise(resolve => { aborted = resolve; });
  const { app, post } = await fixture(t, options => new Promise((resolve, reject) => {
    started(); options.signal.addEventListener('abort', () => { aborted(); reject(new Error('stopped')); }, { once: true });
  }));
  const response = await post('/api/text-analysis/chat', sample()); await start;
  const task = response.headers.get('x-assistant-task-id');
  assert.equal((await post('/api/text-analysis/chat', sample())).status, 409);
  assert.equal((await post(`/api/assistant/tasks/${task}/stop`, { chatId: 'text-ai-other-12345678' })).status, 404);
  assert.equal((await post(`/api/assistant/tasks/${task}/stop`, { chatId: sample().chatId })).status, 200);
  await abort; assert.match(await response.text(), /分析已停止/); assert.equal(app.assistantTasks.size, 0);
  start = new Promise(resolve => { started = resolve; }); abort = new Promise(resolve => { aborted = resolve; });
  const controller = new AbortController();
  const disconnected = await post('/api/text-analysis/chat', sample(), controller.signal); await start;
  controller.abort(); await assert.rejects(disconnected.text()); await abort;
});

const browserExecutable = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/chromium'].find(file => fs.existsSync(file));

test('pending browser reads are owned by their analysis and are cleaned on cancellation', async t => {
  let entered;
  const waiting = new Promise(resolve => { entered = resolve; });
  const { app, post } = await fixture(t, async options => {
    const runtime = await createMcpToolRuntime(options.enabledMcps, options.mcpContext, { signal: options.signal });
    try { entered(); await runtime.callTool('read_log', { startLine: 1 }); return { output: 'done' }; }
    finally { runtime.close(); }
  });
  const input = { ...sample(), context: null, document: { name: 'test.log', revision: 1, totalLines: 10 } };
  const response = await post('/api/text-analysis/chat', input); await waiting;
  const taskId = response.headers.get('x-assistant-task-id');
  const task = app.assistantTasks.get(taskId);
  for (let attempt = 0; attempt < 50 && !task.logRequests.size; attempt++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(task.logRequests.size, 1);
  const requestId = [...task.logRequests.keys()][0];
  assert.equal((await post(`/api/text-analysis/tasks/${taskId}/tool-result`, { chatId: 'text-ai-another-12345678', requestId, result: {} })).status, 404);
  assert.equal(task.logRequests.size, 1);
  await post(`/api/assistant/tasks/${taskId}/stop`, { chatId: input.chatId });
  assert.match(await response.text(), /分析已停止/); assert.equal(task.logRequests.size, 0);
  assert.equal((await post(`/api/text-analysis/tasks/${taskId}/tool-result`, { chatId: input.chatId, requestId, result: {} })).status, 404);
});

test('analysis retrieves logs on demand, keeps progress below the question and saves experiences through chat', { skip: !browserExecutable, timeout: 90000 }, async t => {
  const requests = []; const retrieved = []; let release;
  const { base, app } = await fixture(t, async options => {
    const input = JSON.parse(options.prompt.slice(options.prompt.indexOf('{"context":'))); requests.push(input);
    if (input.question === '你好') return { output: '你好！', sessionId: '' };
    const runtime = await createMcpToolRuntime(options.enabledMcps, options.mcpContext, { signal: options.signal });
    try {
      if (input.question.includes('保存到问题沉淀')) {
        const saved = await runtime.callTool('save_experience', { title: '连接池超时', problem: '请求超时', cause: '已验证连接未释放', solution: '关闭泄漏连接后恢复', tags: ['数据库'] });
        assert.equal(saved.isError, false); return { output: '经验已保存。', sessionId: '' };
      }
      const content = await runtime.callTool('log_overview', {});
      assert.equal(content.isError, false); retrieved.push(JSON.parse(content.content));
      if (retrieved.length === 1) {
        options.onProgress?.('正在核对日志中的异常…');
        await new Promise((resolve, reject) => { release = resolve; options.signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true }); });
      }
      return { output: '核对 [第 2 行](log-line:2) 的连接池和重试记录。', sessionId: '' };
    } finally { runtime.close(); }
  });
  const { chromium } = require('playwright-core');
  const browser = await chromium.launch({ headless: true, executablePath: browserExecutable }); t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1500, height: 1000 } });
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.goto(base + '/#logs'); await page.locator('#log-file-menu > summary').click(); await page.locator('#log-new').click();
  const editor = page.locator('.log-editor-document:not([hidden]) .cm-content');
  await editor.click(); await page.keyboard.insertText('PRIVATE_LOG_CONTENT\nERROR database timeout');
  await page.locator('#log-ai-toggle').click();
  assert.match(await page.locator('#log-ai-scope').textContent(), /按需检索/);
  await page.locator('#log-ai-question').fill('你好'); await page.locator('#log-ai-question').press('Enter');
  await page.waitForFunction(() => document.querySelector('#log-ai-status').textContent.includes('分析完成'));
  assert.equal(requests[0].context, null); assert.equal(requests[0].document.totalLines, 2);
  assert.ok(!JSON.stringify(requests[0]).includes('PRIVATE_LOG_CONTENT')); assert.equal(retrieved.length, 0);
  const user = await page.locator('#log-ai-messages .user').first().boundingBox();
  const assistant = await page.locator('#log-ai-messages .assistant').first().boundingBox();
  assert.ok(user.x > assistant.x);
  await page.locator('#log-ai-question').fill('分析日志'); await page.locator('#log-ai-question').press('Shift+Enter');
  assert.equal(requests.length, 1); assert.equal(await page.locator('#log-ai-question').inputValue(), '分析日志\n');
  await page.locator('#log-ai-question').press('Enter');
  const progress = page.locator('#log-ai-messages .assistant').last().locator('.ai-message-execution');
  await page.waitForFunction(() => [...document.querySelectorAll('#log-ai-messages .ai-message-execution')].at(-1)?.textContent.includes('核对日志'));
  assert.equal(await page.locator('#log-ai-messages .ai-message-execution[data-running="true"]').count(), 1);
  assert.ok(await progress.evaluate(element => element.closest('.text-ai-message').previousElementSibling.classList.contains('user') && element.closest('.text-ai-message').previousElementSibling.textContent.endsWith('分析日志')));
  assert.equal(await progress.locator('.ai-message-elapsed').count(), 0);
  assert.ok(retrieved[0].lines.some(row => row.text === 'ERROR database timeout'));
  assert.equal(requests[1].context, null); release();
  await page.waitForFunction(() => document.querySelector('#log-ai-status').textContent.includes('分析完成'));
  assert.equal(await page.locator('#log-ai-messages .ai-message-execution[data-running="true"]').count(), 0);
  assert.match(await progress.locator('.ai-message-elapsed').textContent(), /用时 \d+.*秒/);
  assert.equal(await progress.evaluate(element => element.open), false);
  assert.match(await progress.textContent(), /正在准备问题[\s\S]*核对日志/);
  await page.locator('#log-ai-messages a[href="#text-ai-line-2"]').click(); assert.equal(await page.locator('#log-selection').textContent(), '当前行 2');
  await editor.click(); await page.keyboard.press('Control+End'); await page.keyboard.insertText('\nLATEST_LOG_LINE');
  await page.locator('#log-ai-messages a[href="#text-ai-line-2"]').click();
  assert.equal(await page.locator('#log-selection').textContent(), '当前行 2');
  assert.match(await page.locator('#log-ai-status').textContent(), /已按当前文件行号定位/);
  await page.locator('#log-ai-question').fill('分析最新日志'); await page.locator('#log-ai-send').click();
  await page.waitForFunction(() => document.querySelector('#log-ai-status').textContent.includes('分析完成'));
  assert.ok(retrieved[1].lines.some(row => row.text === 'LATEST_LOG_LINE'));
  assert.ok(requests[2].document.revision > requests[1].document.revision);
  await page.locator('#log-ai-question').fill('连接池泄漏已解决，请保存到问题沉淀'); await page.locator('#log-ai-question').press('Enter');
  await page.waitForFunction(() => document.querySelector('#log-ai-status').textContent.includes('分析完成'));
  assert.match(await page.locator('#log-ai-messages').textContent(), /已保存到问题沉淀：连接池超时/);
  assert.equal(app.automation.listSmartExperiences().length, 1);
  await page.locator('.text-ai-knowledge > summary').click(); await page.locator('#log-ai-knowledge-options input[value="manual"]').check();
  assert.equal(await page.locator('#log-ai-knowledge-mode').textContent(), '不关联');
  await page.setViewportSize({ width: 390, height: 844 });
  const composer = await page.locator('#log-ai-form').boundingBox(); assert.ok(composer.y + composer.height <= 844);
  assert.deepEqual(errors, []);
});

test('analysis panel previews snapshots, answers, links, follow-ups and cancellation', { skip: !browserExecutable, timeout: 90000 }, async t => {
  const prompts = []; let calls = 0;
  const { base, app } = await fixture(t, async options => {
    prompts.push(options.prompt); calls += 1;
    const question = JSON.parse(options.prompt.slice(options.prompt.indexOf('{"context":'))).question;
    if (question === '请等待') return new Promise((resolve, reject) => { options.signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true }); });
    if (question === '模拟失败') throw new Error('测试智能体暂不可用');
    options.onOutput?.('初步结论：');
    return { output: '超时发生在 [第 2 行](log-line:2)。\n\n请核对连接池。\n\n<img src=x onerror="window.badAI=true">', sessionId: '' };
  });
  const { chromium } = require('playwright-core');
  const browser = await chromium.launch({ headless: true, executablePath: browserExecutable }); t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.goto(base + '/#logs'); await page.locator('#log-file-menu > summary').click(); await page.locator('#log-new').click();
  const editor = page.locator('.log-editor-document:not([hidden]) .cm-content');
  assert.equal(await page.locator('#log-ai-menu, #log-ai-use-selection, #log-ai-use-results').count(), 0);
  await page.locator('#log-ai-toggle').click();
  assert.equal(await page.locator('#log-ai-toggle').getAttribute('aria-expanded'), 'true');
  assert.equal(await page.locator('#log-ai-send').isDisabled(), false);
  assert.match(await page.locator('#log-ai-messages').textContent(), /选中文字后右键/);
  const expandedMessages = await page.locator('#log-ai-messages').boundingBox();
  await page.locator('#log-ai-toggle-source').click();
  assert.equal(await page.locator('#log-ai-toggle-source').getAttribute('aria-expanded'), 'false');
  assert.equal(await page.locator('.text-ai-source').evaluate(element => getComputedStyle(element).display), 'none');
  const collapsedMessages = await page.locator('#log-ai-messages').boundingBox();
  assert.ok(collapsedMessages.height > expandedMessages.height);
  await page.locator('#log-ai-question').fill('折叠时保留的问题');
  await page.locator('#log-ai-toggle-composer').click();
  assert.equal(await page.locator('#log-ai-toggle-composer').getAttribute('aria-expanded'), 'false');
  assert.equal(await page.locator('#log-ai-question').evaluate(element => getComputedStyle(element).display), 'none');
  assert.equal(await page.locator('#log-ai-stop').isHidden(), true);
  await page.waitForFunction(async () => {
    const { documents, session } = await window.TextWorkspace.load();
    const current = documents.find(record => record.id === session.active);
    return current?.ai?.sourceCollapsed && current.ai.composerCollapsed && current.ai.question === '折叠时保留的问题';
  });
  await page.reload(); await editor.waitFor();
  assert.equal(await page.locator('#log-ai-toggle-source').getAttribute('aria-expanded'), 'false');
  assert.equal(await page.locator('#log-ai-toggle-composer').getAttribute('aria-expanded'), 'false');
  assert.equal(await page.locator('#log-ai-question').inputValue(), '折叠时保留的问题');
  await page.locator('#log-ai-toggle-source').click(); await page.locator('#log-ai-toggle-composer').click();
  assert.equal(await page.locator('#log-ai-question').evaluate(element => getComputedStyle(element).display), 'block');
  await page.locator('#log-ai-question').fill('');
  await page.locator('#log-ai-toggle').click();
  assert.equal(await page.locator('#log-ai-panel').isHidden(), true);
  await editor.click(); await page.keyboard.insertText('INFO start\nERROR request timeout\nINFO retry\nWARN failed');
  await page.evaluate(() => document.getElementById('log-editor-host').addEventListener('contextmenu', event => { window.aiContextPrevented = event.defaultPrevented; }));
  await editor.locator('.cm-line').first().click({ button: 'right', position: { x: 24, y: 10 } });
  assert.equal(await page.locator('#log-ai-selection-menu').isVisible(), true);
  assert.equal(await page.locator('#log-ai-analyze-selection').isDisabled(), true);
  assert.equal(await page.locator('#log-ai-copy-selection').isDisabled(), true);
  assert.equal(await page.evaluate(() => window.aiContextPrevented), true);
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#log-ai-selection-menu').isHidden(), true);
  await editor.press('Shift+F10');
  assert.equal(await page.locator('#log-ai-selection-menu').isVisible(), true);
  assert.equal(await page.locator('#log-ai-analyze-selection').isDisabled(), true);
  await page.keyboard.press('ArrowDown'); await page.keyboard.press('Escape');
  await page.keyboard.press('Control+Home'); await page.keyboard.press('ArrowDown'); await page.keyboard.press('Home'); await page.keyboard.press('Shift+End');
  await editor.locator('.cm-line').nth(1).click({ button: 'right', position: { x: 50, y: 10 } });
  await page.locator('#log-ai-analyze-selection').click();
  await page.waitForFunction(() => document.querySelector('#log-ai-preview').textContent.includes('2\tERROR request timeout'));
  assert.equal(await page.locator('.text-ai-preview').evaluate(element => element.open), true);
  assert.equal(calls, 0);
  assert.match(await page.locator('#log-ai-scope').textContent(), /分析来源：选中文字/);
  await page.locator('#log-ai-context').selectOption('0');
  await page.waitForFunction(() => document.querySelector('#log-ai-preview').textContent === '2\tERROR request timeout');
  await page.locator('#log-ai-context').selectOption('10');
  await page.waitForFunction(() => document.querySelector('#log-ai-preview').textContent.includes('1\tINFO start'));
  await page.locator('#log-ai-send').click();
  await page.waitForFunction(() => document.querySelector('#log-ai-status').textContent.includes('分析完成'));
  assert.equal(await page.locator('.text-ai-preview').evaluate(element => element.open), false);
  assert.equal(calls, 1); assert.match(prompts[0], /"line":2/);
  await page.locator('#log-ai-messages a[href="#text-ai-line-2"]').click();
  assert.equal(await page.locator('#log-selection').textContent(), '当前行 2');
  assert.equal(await page.evaluate(() => Boolean(window.badAI)), false);
  await page.locator('#log-ai-question').fill('如何验证这个结论？'); await page.locator('#log-ai-send').click();
  await page.waitForFunction(() => document.querySelectorAll('#log-ai-messages .assistant').length === 2 && document.querySelector('#log-ai-status').textContent.includes('分析完成'));
  assert.match(prompts[1], /"history":\[\{"role":"user"/);
  await page.locator('#log-ai-question').fill('尚未发送的问题');
  await page.locator('#log-ai-clear').click();
  assert.equal(await page.locator('#log-ai-question').inputValue(), '');
  assert.equal(await page.locator('#log-ai-messages .text-ai-message').count(), 0);
  assert.match(await page.locator('#log-ai-status').textContent(), /问答和本次发送内容已清空/);
  assert.equal(await page.locator('#log-ai-preview').textContent(), '');
  assert.equal(await page.locator('#log-ai-preview-actions').isHidden(), true);
  assert.equal(await page.locator('#log-ai-send').isDisabled(), false);
  assert.match(await page.locator('#log-ai-scope').textContent(), /已关联当前日志/);
  await page.waitForFunction(async () => {
    const { documents, session } = await window.TextWorkspace.load();
    const current = documents.find(record => record.id === session.active);
    return current?.ai?.messages.length === 0 && current.ai.question === '' && current.ai.context === null && current.ai.sourceSelection === null;
  });
  await page.reload(); await editor.waitFor();
  assert.equal(await page.locator('#log-ai-preview').textContent(), '');
  assert.equal(await page.locator('#log-ai-send').isDisabled(), false);
  await editor.click(); await page.keyboard.press('Control+Home'); await page.keyboard.press('ArrowDown'); await page.keyboard.press('Home'); await page.keyboard.press('Shift+End');
  await editor.press('Shift+F10'); await page.locator('#log-ai-analyze-selection').click();
  await page.waitForFunction(() => !document.querySelector('#log-ai-send').disabled);
  await page.locator('#log-ai-question').fill('重新分析'); await page.locator('#log-ai-send').click();
  await page.waitForFunction(() => document.querySelector('#log-ai-status').textContent.includes('分析完成'));
  assert.match(prompts[2], /"history":\[\]/);
  await page.locator('#log-ai-question').fill('保留未发送的问题');
  const historyBeforeClearingContext = await page.locator('#log-ai-messages').textContent();
  await page.locator('#log-ai-clear-context').click();
  assert.equal(await page.locator('#log-ai-preview').textContent(), '');
  assert.equal(await page.locator('#log-ai-send').isDisabled(), false);
  assert.equal(await page.locator('#log-ai-messages').textContent(), historyBeforeClearingContext);
  assert.equal(await page.locator('#log-ai-question').inputValue(), '保留未发送的问题');
  assert.equal(await page.locator('#log-ai-messages a[href="#text-ai-line-2"]').count(), 0);
  await page.waitForFunction(async () => {
    const { documents, session } = await window.TextWorkspace.load();
    const current = documents.find(record => record.id === session.active);
    return current?.ai?.context === null && current.ai.messages.length === 2 && current.ai.question === '保留未发送的问题';
  });
  await page.reload(); await editor.waitFor();
  assert.equal(await page.locator('#log-ai-preview-actions').isHidden(), true);
  assert.equal(await page.locator('#log-ai-question').inputValue(), '保留未发送的问题');
  await editor.click(); await page.keyboard.press('Control+Home'); await page.keyboard.press('ArrowDown'); await page.keyboard.press('Home'); await page.keyboard.press('Shift+End');
  await editor.press('Shift+F10'); await page.locator('#log-ai-analyze-selection').click();
  await page.waitForFunction(() => !document.querySelector('#log-ai-send').disabled);
  await page.locator('#log-ai-send').click();
  await page.waitForFunction(() => document.querySelector('#log-ai-status').textContent.includes('分析完成'));
  await editor.click(); await page.keyboard.press('Control+End'); await page.keyboard.insertText('\nINFO changed');
  await page.waitForFunction(() => document.querySelector('#log-ai-warning').textContent.includes('文件已修改'));
  await page.locator('#log-ai-messages a[href="#text-ai-line-2"]').first().click();
  assert.equal(await page.locator('#log-selection').textContent(), '当前行 2');
  assert.match(await page.locator('#log-ai-status').textContent(), /已按当前文件行号定位/);
  await page.locator('#log-search').fill('ERROR'); await page.locator('#log-results-rows [data-line="2"]').waitFor();
  await page.locator('#log-ai-results-inline').click();
  await page.waitForFunction(() => document.querySelector('#log-ai-scope').textContent.includes('搜索结果'));
  assert.equal(await page.locator('.text-ai-preview').evaluate(element => element.open), true);
  await page.locator('#log-ai-question').fill('请等待'); await page.locator('#log-ai-send').click();
  await page.waitForFunction(() => !document.querySelector('#log-ai-stop').hidden);
  await page.locator('#log-ai-toggle-composer').click();
  assert.equal(await page.locator('#log-ai-stop').isVisible(), true);
  await page.waitForTimeout(100); await page.locator('#log-ai-stop').click();
  await page.waitForFunction(() => document.querySelector('#log-ai-status').textContent.includes('分析已停止'));
  assert.equal(await page.locator('#log-ai-messages .ai-message-execution[data-running="true"]').count(), 0);
  await page.locator('#log-ai-toggle-composer').click();
  await page.locator('#log-ai-question').fill('模拟失败'); await page.locator('#log-ai-send').click();
  await page.waitForFunction(() => document.querySelector('#log-ai-status').textContent.includes('测试智能体暂不可用'));
  assert.equal(app.assistantTasks.size, 0);
  await page.waitForFunction(() => document.querySelector('#log-save-state').textContent.includes('草稿已暂存')); await page.waitForTimeout(200);
  await page.reload(); await editor.waitFor();
  await page.waitForFunction(() => document.querySelector('#log-ai-scope').textContent.includes('搜索结果'));
  assert.equal(await page.locator('#log-ai-panel').isVisible(), true);
  assert.equal(await page.locator('#log-ai-warning').isHidden(), true);
  const previousCalls = calls;
  await page.locator('#log-ai-close').click(); await editor.click(); await page.keyboard.press('Control+n');
  await editor.click(); await page.keyboard.insertText(Array.from({ length: 600 }, (_, index) => `ERROR row ${index} ${'x'.repeat(100)}`).join('\n'));
  await page.keyboard.press('Control+a');
  await editor.press('Shift+F10'); await page.locator('#log-ai-analyze-selection').click();
  await page.waitForFunction(() => !document.querySelector('#log-ai-warning').hidden);
  assert.match(await page.locator('#log-ai-warning').textContent(), /截取/);
  const context = await page.evaluate(async () => {
    // Inspect the actual persisted preview snapshot, never the whole document.
    await new Promise(resolve => setTimeout(resolve, 600));
    const { documents, session } = await window.TextWorkspace.load(); return documents.find(record => record.id === session.active).ai.context;
  });
  assert.ok(context.lines.length <= context.limits.lines);
  assert.ok(context.lines.reduce((count, row) => count + row.text.length, 0) <= context.limits.characters);
  assert.equal(calls, previousCalls);
  await page.locator('#log-tabs [role="tab"]').first().click();
  assert.match(await editor.innerText(), /ERROR request timeout/);
  await page.locator('#log-ai-toggle').click();
  assert.match(await page.locator('#log-ai-scope').textContent(), /搜索结果/);
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  const panelBounds = await page.locator('#log-ai-panel').boundingBox();
  const composerBounds = await page.locator('#log-ai-form').boundingBox();
  assert.ok(panelBounds.y >= 0 && panelBounds.y + panelBounds.height <= 844);
  assert.ok(composerBounds.y + composerBounds.height <= 844);
  assert.deepEqual(errors, []);
});

test('analysis combines scoped code and past experiences and opens actual code evidence', { skip: !browserExecutable, timeout: 60000 }, async t => {
  let input;
  const { base, app } = await fixture(t, async options => {
    input = JSON.parse(options.prompt.slice(options.prompt.indexOf('{"context":')));
    const runtime = await createMcpToolRuntime(options.enabledMcps, options.mcpContext, { signal: options.signal });
    try {
      const code = JSON.parse((await runtime.callTool('read_code', { rootId: input.knowledgeBases[0].rootId, file: 'pool.js', startLine: 1, count: 2 })).content);
      const matches = JSON.parse((await runtime.callTool('search_experiences', { query: '连接池' })).content);
      const experience = JSON.parse((await runtime.callTool('read_experience', { id: matches.matches[0].id })).content);
      return { output: `代码见 [pool.js:1](code-source:${code.sourceId})。历史经验参考：[${experience.title}](#experiences)，本次原因仍需核实。` };
    } finally { runtime.close(); }
  });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'analysis-browser-code-')); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'pool.js'), 'const timeout = 30000;\n// pool implementation');
  app.automation.saveSettings({ knowledgeBases: [{ path: root, description: '连接池代码' }] });
  app.automation.saveSmartExperience({ title: '历史连接池泄漏', problem: '连接池 timeout', cause: '旧故障原因', solution: '释放连接', tags: ['连接池'] });
  const { chromium } = require('playwright-core');
  const browser = await chromium.launch({ headless: true, executablePath: browserExecutable }); t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1500, height: 1000 } });
  await page.goto(base + '/#logs'); await page.locator('#log-file-menu > summary').click(); await page.locator('#log-new').click();
  await page.locator('#log-ai-toggle').click();
  await page.locator('.text-ai-knowledge summary').click(); await page.locator('#log-ai-knowledge-options input[value="manual"]').check();
  await page.locator('#log-ai-knowledge-options input[type="checkbox"]').check();
  assert.match(await page.locator('#log-ai-knowledge-mode').textContent(), /已选 1 个/);
  await page.locator('#log-ai-question').fill('结合相关代码与历史经验分析连接池问题'); await page.locator('#log-ai-question').press('Enter');
  await page.waitForFunction(() => document.querySelector('#log-ai-status').textContent.includes('分析完成'));
  assert.equal(input.context, null); assert.equal(input.knowledgeBases.length, 1); assert.equal(input.knowledgeBases[0].description, '连接池代码');
  assert.ok(!JSON.stringify(input).includes('const timeout'));
  await page.locator('#log-ai-messages a[href="#text-ai-code-source-1"]').click();
  assert.equal(await page.locator('#log-ai-evidence-dialog').isVisible(), true);
  assert.match(await page.locator('#log-ai-evidence-content').textContent(), /1\tconst timeout = 30000/);
  await page.locator('#log-ai-evidence-close').click();
  assert.match(await page.locator('#log-ai-messages').textContent(), /历史连接池泄漏/);
  await page.waitForTimeout(700); await page.reload();
  await page.waitForFunction(() => document.querySelector('#log-ai-knowledge-mode').textContent.includes('已选 1 个'));
  assert.equal(await page.locator('#log-ai-messages a[href="#text-ai-code-source-1"]').count(), 1);
});

test('AI log analysis uploads and reads only images attached to its own message', { skip: !browserExecutable, timeout: 60000 }, async t => {
  let received; let attachmentResult; let textAttachmentResult;
  const { base, app } = await fixture(t, async options => {
    received = options.attachments;
    const runtime = await createMcpToolRuntime(options.enabledMcps, options.mcpContext, { signal: options.signal });
    try {
      attachmentResult = await runtime.callTool('read_attachment', { attachmentId: options.attachments[0].id });
      textAttachmentResult = await runtime.callTool('read_attachment', { attachmentId: options.attachments[1].id });
      return { output: '已查看本次截图和参考内容。' };
    }
    finally { runtime.close(); }
  });
  const { chromium } = require('playwright-core');
  const browser = await chromium.launch({ headless: true, executablePath: browserExecutable }); t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1450, height: 950 } }); const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.goto(base + '/#logs'); await page.locator('#log-file-menu > summary').click(); await page.locator('#log-new').click(); await page.locator('#log-ai-toggle').click();
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j0ioAAAAASUVORK5CYII=', 'base64');
  await page.locator('#log-ai-file-input').setInputFiles({ name: 'error.png', mimeType: 'image/png', buffer: png });
  await page.locator('.ai-panel-attachment img').waitFor();
  const pasted = await page.evaluate(() => {
    const transfer = new DataTransfer(); transfer.items.add(new File(['reference text'], 'reference.md', { type: 'text/markdown' }));
    const event = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: transfer });
    document.querySelector('#log-ai-question').dispatchEvent(event); return event.defaultPrevented;
  });
  assert.equal(pasted, true); await page.waitForFunction(() => document.querySelectorAll('#log-ai-attachments .ai-panel-attachment').length === 2);
  await page.locator('#log-ai-question').fill('请分析截图'); await page.locator('#log-ai-send').click();
  await page.waitForFunction(() => document.querySelector('#log-ai-status').textContent.includes('分析完成'));
  assert.equal(received[0].filename, 'error.png'); assert.deepEqual(fs.readFileSync(received[0].path), png);
  assert.equal(received[1].filename, 'reference.md'); assert.equal(fs.readFileSync(received[1].path, 'utf8'), 'reference text');
  assert.match(attachmentResult.content, /MCP 返回了 image\/png/); assert.equal(attachmentResult.isError, false);
  assert.match(textAttachmentResult.content, /reference text/); assert.equal(await page.locator('#log-ai-messages .user .ai-panel-message-attachment img').count(), 1);
  await page.locator('#log-ai-clear').click(); await page.waitForFunction(() => document.querySelectorAll('#log-ai-messages .text-ai-message').length === 0);
  for (let attempt = 0; attempt < 30 && app.assistantAttachments.items.size; attempt++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(errors, []);
  assert.equal(app.assistantAttachments.items.size, 0);
});

test('file context menus associate a native location once, verify identity, copy its path and reveal it', { skip: !browserExecutable, timeout: 60000 }, async t => {
  const { base } = await fixture(t, async () => { throw new Error('file location does not need AI'); });
  const { chromium } = require('playwright-core');
  const browser = await chromium.launch({ headless: true, executablePath: browserExecutable }); t.after(() => browser.close());
  const context = await browser.newContext(); await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const page = await context.newPage({ viewport: { width: 1500, height: 1000 } });
  const content = '本机日志\nERROR timeout'; const buffer = Buffer.from(content); let picks = 0; let reveals = 0;
  const location = { rootPath: path.join(os.tmpdir(), '本机日志'), relativePath: ['example.log'], path: path.join(os.tmpdir(), '本机日志', 'example.log'), name: 'example.log', kind: 'file', size: buffer.length, edgeDigest: require('node:crypto').createHash('sha256').update(buffer).update(buffer).digest('hex') };
  await page.route('**/api/local-file-locations/*', async route => {
    const action = new URL(route.request().url()).pathname.split('/').at(-1);
    if (action === 'select-file') { picks++; return route.fulfill({ json: { location: picks === 1 ? { ...location, name: 'wrong.log' } : location } }); }
    const payload = route.request().postDataJSON(); assert.equal(payload.rootPath, location.rootPath); assert.deepEqual(payload.relativePath, ['example.log']);
    if (action === 'reveal') reveals++;
    return route.fulfill({ json: location });
  });
  await page.goto(base + '/#logs'); await page.locator('#log-file-input').setInputFiles({ name: 'example.log', mimeType: 'text/plain', buffer });
  const tab = page.locator('#log-tabs [role="tab"]').first(); await tab.waitFor();
  await page.waitForFunction(() => document.querySelector('#log-meta').textContent.includes('行'));
  await tab.click({ button: 'right' }); assert.equal(await page.locator('#log-ai-copy-path').isEnabled(), true);
  await page.locator('#log-ai-copy-path').click(); await page.waitForFunction(() => document.querySelector('#log-notice').textContent.includes('不一致'));
  await tab.click({ button: 'right' }); await page.locator('#log-ai-copy-path').click();
  await page.waitForFunction(() => document.querySelector('#log-notice').textContent.includes('已复制文件绝对路径'));
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), location.path); assert.equal(picks, 2);
  await tab.click({ button: 'right' }); await page.locator('#log-ai-reveal-file').click();
  await page.waitForFunction(() => document.querySelector('#log-notice').textContent.includes('已在系统文件管理器'));
  assert.equal(reveals, 1); assert.equal(picks, 2);
  await page.waitForTimeout(700); await page.reload(); await tab.waitFor(); await tab.click({ button: 'right' }); await page.locator('#log-ai-copy-path').click();
  await page.waitForFunction(() => document.querySelector('#log-notice').textContent.includes('已复制文件绝对路径')); assert.equal(picks, 2);
});

test('editor context menu cuts and pastes safely, supports undo and clipboard failures', { skip: !browserExecutable, timeout: 90000 }, async t => {
  const { base } = await fixture(t, async () => { throw new Error('clipboard operations must not invoke AI'); });
  const { chromium } = require('playwright-core');
  const browser = await chromium.launch({ headless: true, executablePath: browserExecutable }); t.after(() => browser.close());
  const context = await browser.newContext();
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const page = await context.newPage({ viewport: { width: 1500, height: 1000 } });
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.goto(base + '/#logs'); await page.locator('#log-file-menu > summary').click(); await page.locator('#log-new').click();
  const editor = page.locator('.log-editor-document:not([hidden]) .cm-content');
  await editor.click(); await page.keyboard.insertText('first\nsecond');
  const firstLine = async () => { await editor.focus(); await page.keyboard.press('Control+Home'); await page.keyboard.press('Shift+End'); };
  const menu = async () => editor.press('Shift+F10');
  await firstLine(); await menu();
  assert.equal(await page.locator('#log-ai-cut-selection').isEnabled(), true);
  await page.locator('#log-ai-cut-selection').click();
  await page.waitForFunction(() => [...document.querySelectorAll('.log-editor-document:not([hidden]) .cm-line')].map(line => line.textContent).join('\n') === '\nsecond');
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'first');
  await page.keyboard.press('Control+z'); assert.equal(await editor.innerText(), 'first\nsecond');

  await page.evaluate(() => navigator.clipboard.writeText('替换\r\n内容'));
  await firstLine(); await menu(); await page.locator('#log-ai-paste-selection').click();
  await page.waitForFunction(() => document.querySelector('.log-editor-document:not([hidden]) .cm-content').innerText === '替换\n内容\nsecond');
  await page.keyboard.press('Control+z'); assert.equal(await editor.innerText(), 'first\nsecond');
  await page.keyboard.press('Control+End'); await menu();
  assert.equal(await page.locator('#log-ai-cut-selection').isDisabled(), true);
  assert.equal(await page.locator('#log-ai-copy-selection').isDisabled(), true);
  assert.equal(await page.locator('#log-ai-paste-selection').isEnabled(), true);
  await page.evaluate(() => navigator.clipboard.writeText(' tail'));
  await page.locator('#log-ai-paste-selection').click();
  await page.waitForFunction(() => document.querySelector('.log-editor-document:not([hidden]) .cm-content').innerText === 'first\nsecond tail');
  await page.keyboard.press('Control+z'); assert.equal(await editor.innerText(), 'first\nsecond');

  await page.evaluate(() => Object.defineProperty(navigator.clipboard, 'writeText', { configurable: true, value: () => Promise.reject(new Error('denied')) }));
  await firstLine(); await menu(); await page.locator('#log-ai-cut-selection').click();
  await page.waitForFunction(() => document.querySelector('#log-notice').textContent.includes('未删除文字'));
  assert.equal(await editor.innerText(), 'first\nsecond');
  await page.evaluate(() => { delete navigator.clipboard.writeText; Object.defineProperty(navigator.clipboard, 'readText', { configurable: true, value: () => Promise.reject(new Error('denied')) }); });
  await menu(); await page.locator('#log-ai-paste-selection').click();
  await page.waitForFunction(() => document.querySelector('#log-notice').textContent.includes('无法读取剪贴板'));
  assert.equal(await editor.innerText(), 'first\nsecond');

  await page.evaluate(() => Object.defineProperty(navigator.clipboard, 'readText', { configurable: true, value: () => new Promise(resolve => { window.resolveClipboardRead = resolve; }) }));
  await menu(); await page.locator('#log-ai-paste-selection').click();
  await page.waitForFunction(() => typeof window.resolveClipboardRead === 'function');
  await page.keyboard.press('Control+End'); await page.keyboard.insertText(' changed');
  await page.evaluate(() => window.resolveClipboardRead('must not overwrite'));
  await page.waitForFunction(() => document.querySelector('#log-notice').textContent.includes('未执行粘贴'));
  assert.equal(await editor.innerText(), 'first\nsecond changed');
  assert.deepEqual(errors, []);
});
