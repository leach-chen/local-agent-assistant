'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ConfigStore } = require('../src/config-store');
const { ExecutionStore } = require('../src/execution-store');
const { ExecutionEngine } = require('../src/execution-engine');
const { createApp } = require('./helpers/create-app');
const { playwrightServerConfig } = require('../src/playwright-mcp');
const { createMcpInvocation, listActiveMcpEntries } = require('../src/builtin-mcp-registry');

async function fixture(t, mode = 'worker', agentRunner = async () => ({ output: 'ok' })) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-mcp-setting-'));
  const app = createApp({ mode, store: new ConfigStore(directory), listener: { client: null, async start() {}, async stop() {} }, agentRunner });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { app.terminal.close(); app.workerBroker?.close(); await app.workerClient?.stop(); app.server.closeAllConnections(); await new Promise(resolve => app.server.close(resolve)); app.automation.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const post = async body => fetch(base + '/api/automation/settings', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { directory, app, base, post };
}

test('all CLI adapters and model API MCP use headed browsers by default and honor explicit headless mode', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-mode-adapters-')); t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  assert.equal(playwrightServerConfig({ playwrightBrowserSource: 'project', directory }).args.includes('--headless'), false);
  const persistent = playwrightServerConfig({ playwrightBrowserSource: 'project', directory, profile: 'client' });
  assert.equal(persistent.args.includes('--isolated'), false); assert.ok(persistent.args.includes('--user-data-dir'));
  assert.deepEqual(persistent.args, playwrightServerConfig({ playwrightBrowserSource: 'project', directory, profile: 'client' }).args);
  assert.notEqual(persistent.args[persistent.args.indexOf('--user-data-dir') + 1], playwrightServerConfig({ playwrightBrowserSource: 'project', directory, profile: 'central' }).args[persistent.args.indexOf('--user-data-dir') + 1]);
  for (const headless of [false, true]) for (const isolated of [false, true]) {
    const context = { directory, playwrightBrowserSource: 'project', playwrightHeadless: headless, playwrightIsolated: isolated };
    const server = listActiveMcpEntries(['playwright'], context)[0].server;
    assert.equal(server.args.includes('--headless'), headless); assert.equal(server.args.includes('--isolated'), isolated); assert.equal(server.args.includes('--user-data-dir'), !isolated);
    const claude = createMcpInvocation('claude', ['playwright'], context);
    assert.equal(JSON.parse(claude.args[2]).mcpServers.playwright.args.includes('--headless'), headless);
    assert.equal(JSON.parse(claude.args[2]).mcpServers.playwright.args.includes('--isolated'), isolated);
    const codex = createMcpInvocation('codex', ['playwright'], context);
    assert.equal(codex.args.find(value => value.startsWith('mcp_servers.playwright.args=')).includes('--headless'), headless);
    assert.equal(codex.args.find(value => value.startsWith('mcp_servers.playwright.args=')).includes('--isolated'), isolated);
    for (const agent of ['opencode', 'tddc']) {
      const invocation = createMcpInvocation(agent, ['playwright'], context);
      assert.equal(JSON.parse(invocation.env.OPENCODE_CONFIG_CONTENT).mcp.playwright.command.includes('--headless'), headless);
      assert.equal(JSON.parse(invocation.env.OPENCODE_CONFIG_CONTENT).mcp.playwright.command.includes('--isolated'), isolated);
    }
  }
});

test('central and worker persist boolean browser mode and preserve it during unrelated settings updates', async t => {
  for (const mode of ['central', 'worker']) {
    const { directory, base, post } = await fixture(t, mode);
    const initial = await (await fetch(base + '/api/automation')).json(); assert.equal(initial.settings.playwrightHeadless, false);
    assert.equal(initial.settings.playwrightIsolated, false);
    assert.equal(initial.settings.playwrightCloseOnFinish, false); assert.equal(initial.settings.playwrightBrowserSource, 'project');
    const lifecycle = await (await post({ playwrightCloseOnFinish: true, playwrightBrowserSource: 'project' })).json();
    assert.equal(lifecycle.settings.playwrightCloseOnFinish, true); assert.equal(lifecycle.settings.playwrightBrowserSource, 'project');
    const saved = await (await post({ playwrightHeadless: true, playwrightIsolated: true })).json(); assert.equal(saved.settings.playwrightHeadless, true); assert.equal(saved.settings.playwrightIsolated, true);
    const reopened = new ExecutionStore(directory); assert.equal(reopened.getSettings().playwrightHeadless, true); reopened.close();
    const unrelated = await (await post({ model: 'test-model' })).json(); assert.equal(unrelated.settings.playwrightHeadless, true); assert.equal(unrelated.settings.playwrightIsolated, true);
    assert.equal((await post({ playwrightHeadless: 'false' })).status, 400);
    assert.equal((await post({ playwrightIsolated: 'false' })).status, 400);
    assert.equal((await post({ playwrightCloseOnFinish: 'false' })).status, 400);
    assert.equal((await post({ playwrightBrowserSource: 'other' })).status, 400);
    assert.equal(unrelated.settings.playwrightCloseOnFinish, true); assert.equal(unrelated.settings.playwrightBrowserSource, 'project');
    const disabled = await (await post({ playwrightHeadless: false, playwrightIsolated: false })).json(); assert.equal(disabled.settings.playwrightHeadless, false); assert.equal(disabled.settings.playwrightIsolated, false);
  }
});

test('daily browser uses the extension without changing the personal profile or launching an isolated/headless browser', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'daily-browser-config-')); t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const server = playwrightServerConfig({ directory, playwrightBrowserSource: 'daily', playwrightHeadless: true, playwrightIsolated: true });
  assert.ok(server.args.includes('--extension'));
  for (const flag of ['--headless', '--isolated', '--user-data-dir', '--executable-path']) assert.equal(server.args.includes(flag), false);
});

test('assistant, robot and workflow agent steps forward the saved browser setting in local and API modes', async t => {
  const calls = [];
  const { app } = await fixture(t, 'worker', async options => { calls.push(options); return { output: 'ok', sessionId: '' }; });
  const engine = new ExecutionEngine({ store: app.automation, agentRunner: async options => { calls.push(options); return { output: 'ok', sessionId: '' }; } });
  for (const agentMode of ['local', 'api']) for (const headless of [false, true]) for (const isolated of [false, true]) {
    const settings = app.automation.saveSettings({ playwrightBrowserSource: 'project', enabled: true, agentMode, enabledMcps: ['playwright'], playwrightHeadless: headless, playwrightIsolated: isolated });
    await engine.assistantChat('测试浏览器配置', 'assistant-browser-mode-123456');
    await engine.runWorkflow({ id: 'workflow-test', name: '浏览器工作流', steps: [{ type: 'agent', prompt: '打开网页' }] }, { text: '运行' }, settings);
    await engine.runAgent(settings, '机器人浏览器任务', {}, { channel: 'bot' });
    for (const call of calls.splice(0)) {
      assert.equal(call.mcpContext.playwrightHeadless, headless);
      assert.equal(call.mcpContext.playwrightIsolated, isolated);
      const prompt = agentMode === 'api' ? call.systemPrompt : call.prompt;
      assert.ok(prompt.includes(headless ? '无头模式，不显示浏览器窗口' : '显示浏览器窗口，未启用无头模式'));
      assert.ok(prompt.includes(isolated ? '每次使用全新会话' : '复用本项目的浏览器资料'));
    }
  }
});

const browserExecutable = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/chromium'].find(file => fs.existsSync(file));
test('browser MCP checkbox defaults off, saves both modes and retains its choice while MCP is disabled', { skip: !browserExecutable, timeout: 60000 }, async t => {
  const { base } = await fixture(t); const { chromium } = require('playwright-core');
  const browser = await chromium.launch({ headless: true, executablePath: browserExecutable }); t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } }); const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.goto(base + '/#agent-settings'); await page.locator('#playwright-headless').waitFor({ state: 'attached' });
  await page.locator('#agent-settings-tab-tools').click();
  await page.locator('#playwright-headless').evaluate(element => { for (let parent = element.parentElement; parent; parent = parent.parentElement) if (parent.tagName === 'DETAILS') parent.open = true; });
  const source = page.locator('#playwright-browser-source'); assert.equal(await source.inputValue(), 'project'); await source.selectOption('project');
  const closeOnFinish = page.locator('#playwright-close-on-finish'); assert.equal(await closeOnFinish.isChecked(), false); await closeOnFinish.check();
  const checkbox = page.locator('#playwright-headless'); assert.equal(await checkbox.isChecked(), false);
  const isolated = page.locator('#playwright-isolated'); assert.equal(await isolated.isChecked(), false); await isolated.check();
  await checkbox.check(); assert.equal(await page.locator('#save-agent-config').isEnabled(), true);
  await page.locator('#save-agent-config').click(); await page.waitForFunction(() => document.querySelector('#agent-save-title').textContent === '配置已保存');
  await page.reload(); await checkbox.waitFor({ state: 'attached' }); assert.equal(await checkbox.isChecked(), true);
  assert.equal(await isolated.isChecked(), true); assert.equal(await closeOnFinish.isChecked(), true); assert.equal(await source.inputValue(), 'project');
  await page.locator('#agent-settings-tab-tools').click();
  await checkbox.evaluate(element => { for (let parent = element.parentElement; parent; parent = parent.parentElement) if (parent.tagName === 'DETAILS') parent.open = true; });
  const enabled = page.locator('[data-builtin-mcp][value="playwright"]'); await enabled.uncheck(); assert.equal(await checkbox.isDisabled(), true); assert.equal(await checkbox.isChecked(), true); assert.equal(await isolated.isDisabled(), true);
  await enabled.check(); await closeOnFinish.uncheck(); await checkbox.uncheck(); await isolated.uncheck(); await page.locator('#save-agent-config').click();
  await page.waitForFunction(() => document.querySelector('#agent-save-title').textContent === '配置已保存');
  await page.reload(); await checkbox.waitFor({ state: 'attached' }); assert.equal(await checkbox.isChecked(), false); assert.equal(await isolated.isChecked(), false); assert.deepEqual(errors, []);
});
