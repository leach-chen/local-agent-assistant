'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('./helpers/create-app');
const { ConfigStore } = require('../src/config-store');
const { createStreamingOutputParser } = require('../src/agent-runner');

async function fixture(t, runner, mode = 'worker') {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-progress-'));
  const app = createApp({ mode, store: new ConfigStore(directory), listener: { client: null, async start() {}, async stop() {} }, agentRunner: runner });
  const knowledge = path.join(directory, '订单服务'); fs.mkdirSync(knowledge); fs.writeFileSync(path.join(knowledge, 'OrderService.java'), 'class OrderService {}');
  const skill = path.join(directory, 'SKILL.md'); fs.writeFileSync(skill, '# Review\nRead related code.');
  app.automation.saveSettings({ enabled: false, knowledgeBases: [{ path: knowledge, description: '订单服务实现' }], customSkills: [{ id: 'skill-review-1234', name: '代码审查', path: skill, description: '检查代码' }] });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    for (const task of app.assistantTasks.values()) task.controller.abort();
    app.terminal.close(); app.workerBroker?.close(); await app.workerClient?.stop(); app.server.closeAllConnections();
    await new Promise(resolve => app.server.close(resolve)); app.automation.close(); fs.rmSync(directory, { recursive: true, force: true });
  });
  return { app, directory, knowledge, base: `http://127.0.0.1:${app.server.address().port}` };
}

test('central and worker stream loaded Skills and actual tool metadata and retain a bounded final trace', async t => {
  for (const mode of ['central', 'worker']) {
    const { app, base, knowledge } = await fixture(t, async options => {
      assert.ok(options.progressContext.knowledgeBases.length);
      assert.ok(options.progressContext.skills.some(skill => skill.name === '代码审查'));
      const parser = createStreamingOutputParser(() => {}, options.onProgress, options.progressContext);
      const event = { type: 'tool_use', part: { type: 'tool', callID: 'read-1', tool: 'read', state: { status: 'running', input: { filePath: path.join(knowledge, 'OrderService.java'), password: 'SECRET' } } } };
      parser.write(Buffer.from(JSON.stringify(event) + '\n')); event.part.state = { status: 'completed' }; parser.write(Buffer.from(JSON.stringify(event) + '\n')); parser.end();
      options.onOutput?.('读取完成。'); return { output: '读取完成。' };
    }, mode);
    const response = await fetch(base + '/api/assistant/chat', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'text/event-stream' }, body: JSON.stringify({ chatId: `assistant-${mode}-12345678`, text: '检查订单服务', skillIds: ['skill-review-1234'] }) });
    const stream = await response.text();
    assert.match(stream, /已加载所选 Skill：代码审查/); assert.match(stream, /读取知识库：订单服务/); assert.match(stream, /OrderService.java/);
    assert.ok(!stream.includes('SECRET'));
    const done = stream.split('\n\n').find(block => block.startsWith('event: done'));
    const result = JSON.parse(done.split('\ndata: ')[1]);
    assert.equal(result.executionTrace.steps.find(step => step.id === 'read-1').status, 'completed');
    assert.ok(result.executionTrace.elapsedMs >= 0); assert.equal(app.assistantTasks.size, 0);
  }
});

const browserExecutable = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/chromium'].find(file => fs.existsSync(file));

test('online assistant reports actual local rule and workflow step completion', async t => {
  const { app, base } = await fixture(t, async () => { throw new Error('a matched local workflow must not invoke an agent'); });
  const workflow = app.automation.save('workflows', { name: '环境检查', enabled: true, steps: [{ type: 'local', capability: 'system.info' }, { type: 'local', capability: 'system.info' }] });
  app.automation.save('rules', { name: '环境检查规则', enabled: true, matchMode: 'exact', triggers: ['运行环境检查'], action: { type: 'workflow', workflowId: workflow.id } });
  app.automation.saveSettings({ enabled: true });
  const response = await fetch(base + '/api/assistant/chat', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'text/event-stream' }, body: JSON.stringify({ chatId: 'assistant-workflow-123456', text: '运行环境检查' }) });
  const stream = await response.text(); assert.match(stream, /执行本地规则：环境检查规则/); assert.match(stream, /工作流 环境检查 · 步骤 1/); assert.match(stream, /工作流 环境检查 · 步骤 2/);
  const result = JSON.parse(stream.split('\n\n').find(block => block.startsWith('event: done')).split('\ndata: ')[1]);
  assert.equal(result.executionTrace.steps.filter(step => step.kind === 'workflow' && step.status === 'completed').length, 2);
});

test('online assistant keeps execution details during replies, displays waiting time and restores history after reload', { skip: !browserExecutable, timeout: 60000 }, async t => {
  const jobs = [];
  const { base, knowledge } = await fixture(t, options => new Promise((resolve, reject) => {
    const parser = createStreamingOutputParser(() => {}, options.onProgress, options.progressContext);
    const event = { type: 'tool_use', part: { type: 'tool', callID: `read-${jobs.length}`, tool: 'read', state: { status: 'running', input: { filePath: path.join(knowledge, 'OrderService.java') } } } };
    parser.write(Buffer.from(JSON.stringify(event) + '\n'));
    options.signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true });
    jobs.push({ reply: () => options.onOutput?.('初步检查完成，继续核对订单调用链和关联代码中的超时设置；目前正在读取具体配置，稍后补充最终结论。\n'), finish() { event.part.state = { status: 'completed' }; parser.write(Buffer.from(JSON.stringify(event) + '\n')); parser.end(); resolve({ output: '最终检查完成。' }); } });
  }));
  const { chromium } = require('playwright-core');
  const browser = await chromium.launch({ headless: true, executablePath: browserExecutable }); t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } }); const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    const key = 'local-agent-assistant-chats-v2'; if (localStorage.getItem(key)) return;
    localStorage.setItem(key, JSON.stringify({ activeChatId: 'assistant-browser-12345678', chats: [{ id: 'assistant-browser-12345678', title: '新对话', messages: [], skillIds: ['skill-review-1234'], draft: '' }] }));
  });
  await page.goto(base + '/#assistant');
  await page.locator('#assistant-skill-toggle').click(); await page.locator('#assistant-skill-options input[value="skill-review-1234"]').check();
  await page.locator('#assistant-skill-close').click();
  await page.locator('#assistant-input').fill('检查订单服务'); await page.locator('#assistant-send').click();
  const pending = page.locator('.assistant-message.pending');
  await page.waitForFunction(() => document.querySelector('.assistant-execution-current')?.textContent.includes('OrderService.java'));
  await pending.locator('.assistant-execution-trace > summary').click();
  assert.match(await pending.textContent(), /已加载所选 Skill：代码审查/); assert.match(await pending.textContent(), /读取知识库：订单服务/);
  const userY = (await page.locator('.assistant-message.user').last().boundingBox()).y;
  assert.ok((await pending.boundingBox()).y > userY);
  await page.evaluate(() => { const state = assistantRequestStates.get(assistantState.activeChatId); state.startedAt = Date.now() - 65000; state.lastEventAt = Date.now() - 20000; });
  await page.waitForFunction(() => document.querySelector('.assistant-execution-elapsed')?.textContent.includes('1 分'));
  assert.equal(await page.locator('.assistant-execution-quiet').isHidden(), true);
  await page.evaluate(() => { assistantRequestStates.get(assistantState.activeChatId).lastEventAt = Date.now() - 65000; });
  await page.waitForFunction(() => !document.querySelector('.assistant-execution-quiet').hidden);
  assert.equal(await page.locator('.assistant-execution-quiet').isVisible(), true);
  assert.match(await page.locator('.assistant-execution-quiet').textContent(), /距上次可见进展/);
  jobs[0].reply(); await page.waitForFunction(() => document.querySelector('.assistant-streamed-reply')?.textContent.includes('初步检查'));
  assert.equal(await pending.locator('.assistant-execution-trace').count(), 1);
  assert.equal(await pending.locator('.assistant-execution-trace').evaluate(element => element.open), true);
  if (process.env.ASSISTANT_TRACE_SCREENSHOTS) await page.screenshot({ path: path.join(os.tmpdir(), 'assistant-execution-light.png') });
  await page.setViewportSize({ width: 390, height: 844 });
  if (process.env.ASSISTANT_TRACE_SCREENSHOTS) {
    await page.screenshot({ path: path.join(os.tmpdir(), 'assistant-execution-mobile.png') });
    await page.locator('#theme-select').selectOption('dark');
    await page.screenshot({ path: path.join(os.tmpdir(), 'assistant-execution-dark.png') });
  }
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  jobs[0].finish(); await page.waitForFunction(() => !document.querySelector('.assistant-message.pending'));
  const saved = page.locator('.assistant-message.assistant .assistant-execution-trace'); assert.equal(await saved.count(), 1);
  await saved.locator('summary').click(); assert.match(await saved.textContent(), /代码审查/); assert.equal(await saved.locator('.assistant-execution-step.completed').count(), 2);
  await page.reload(); await saved.waitFor(); await saved.locator('summary').click(); assert.match(await saved.textContent(), /OrderService.java/);
  await page.waitForFunction(() => document.querySelector('#assistant-skill-label').textContent === 'Skill 1');
  await page.locator('#assistant-input').fill('继续执行长任务'); await page.locator('#assistant-send').click();
  await page.waitForFunction(() => !document.querySelector('#assistant-stop').disabled);
  await page.locator('#assistant-stop').click();
  await page.waitForFunction(() => !document.querySelector('.assistant-message.pending'));
  const stopped = page.locator('.assistant-message.error .assistant-execution-trace'); assert.equal(await stopped.count(), 1);
  assert.match(await stopped.textContent(), /任务已终止/); assert.deepEqual(errors, []);
});
