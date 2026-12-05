'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { BrowserMcpManager } = require('../src/browser-mcp-service');
const { StreamableHttpMcpClient, StdioMcpClient } = require('../src/mcp-tool-runtime');
const { createMcpInvocation, listActiveMcpEntries } = require('../src/builtin-mcp-registry');
const { browserStatus, playwrightServerConfig } = require('../src/playwright-mcp');
const { ExecutionStore } = require('../src/execution-store');
const { ExecutionEngine } = require('../src/execution-engine');

function fixture(t, options) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-service-'));
  const manager = new BrowserMcpManager(options);
  t.after(async () => { await manager.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  return { manager, directory, profile: 'client', playwrightHeadless: true, playwrightBrowserSource: 'project' };
}

test('service reuses upstream, authenticates clients and protects an active browser from mode changes', async t => {
  let clients = 0, closed = 0;
  const context = fixture(t, { createClient: () => {
    clients++;
    return { async start() { return [{ name: 'test' }]; }, async request(method, params) { return { content: [{ type: 'text', text: params.name }] }; }, close() { closed++; } };
  } });
  const a = await context.manager.acquire(context), b = await context.manager.acquire(context);
  assert.deepEqual(a.server, b.server); assert.equal(clients, 0, 'browser process starts only when needed');
  assert.equal((await fetch(a.server.url)).status, 403);
  assert.equal((await fetch(a.server.url, { headers: { ...a.server.headers, Origin: 'https://example.com' } })).status, 403);
  for (let n = 0; n < 2; n++) {
    const client = new StreamableHttpMcpClient('playwright', a.server);
    assert.equal((await client.start())[0].name, 'test');
    assert.equal((await client.callTool('test', {})).content, 'test'); client.close();
    await fetch(a.server.url, { method: 'DELETE', headers: a.server.headers });
  }
  assert.equal(clients, 1); assert.equal(closed, 0);
  await assert.rejects(context.manager.acquire({ ...context, playwrightHeadless: false }), /任务正在使用/);
  a.release(); a.release(); b.release();
  const c = await context.manager.acquire({ ...context, playwrightHeadless: false });
  assert.notEqual(c.server.url, a.server.url); assert.equal(closed, 1); c.release();
  await context.manager.close();
  await assert.rejects(fetch(c.server.url));
});

test('all adapters use the same service HTTP endpoint with authentication', () => {
  const server = { type: 'http', url: 'http://127.0.0.1:1234/mcp', headers: { Authorization: 'Bearer test' } };
  const context = { playwrightServer: server };
  assert.deepEqual(listActiveMcpEntries(['playwright'], context)[0].server, server);
  const codex = createMcpInvocation('codex', ['playwright'], context);
  assert.ok(codex.args.some(value => value.includes('mcp_servers.playwright.url=')));
  assert.ok(codex.args.some(value => value.includes('Bearer test')));
  const codexConfig = require('@iarna/toml').parse(codex.args.filter((value, index) => codex.args[index - 1] === '-c').join('\n'));
  assert.equal(codexConfig.mcp_servers.playwright.http_headers.Authorization, 'Bearer test');
  const claude = JSON.parse(createMcpInvocation('claude', ['playwright'], context).args[2]);
  assert.deepEqual(claude.mcpServers.playwright, server);
  for (const agent of ['tddc', 'opencode']) {
    const config = JSON.parse(createMcpInvocation(agent, ['playwright'], context).env.OPENCODE_CONFIG_CONTENT);
    assert.equal(config.mcp.playwright.url, server.url);
    assert.deepEqual(config.mcp.playwright.headers, server.headers);
  }
});

test('close-on-finish waits for other tasks; isolated tasks have independent lifetimes', async t => {
  let closed = 0;
  const context = fixture(t, { createClient: () => ({ async start() { return []; }, close() { closed++; } }) });
  const first = await context.manager.acquire(context), concurrent = await context.manager.acquire(context);
  const client = new StreamableHttpMcpClient('playwright', first.server); await client.start(); client.close();
  await first.release({ closeBrowser: true }); assert.equal(closed, 0);
  await concurrent.release(); assert.equal(closed, 1); await assert.rejects(fetch(first.server.url));
  const a = await context.manager.acquire({ ...context, playwrightIsolated: true });
  const b = await context.manager.acquire({ ...context, playwrightIsolated: true });
  assert.notEqual(a.server.url, b.server.url);
  await a.release(); assert.equal((await fetch(a.server.url, { method: 'DELETE', headers: a.server.headers })).status, 200);
  await b.release({ closeBrowser: true }); await assert.rejects(fetch(b.server.url));
});

test('whole workflows share one browser lease and release it once, including failed tasks', async t => {
  let store; t.after(() => store?.close()); const context = fixture(t); store = new ExecutionStore(context.directory);
  const releases = [], calls = [];
  const server = { type: 'http', url: 'http://127.0.0.1:1234/mcp' };
  const engine = new ExecutionEngine({ store, browserManager: { async acquire() { return { server, release(options) { releases.push(options); } }; } },
    agentRunner: async options => { calls.push(options); return { output: 'ok' }; } });
  for (const isolated of [true, false]) for (const closeOnFinish of [true, false]) {
    const settings = store.saveSettings({ playwrightBrowserSource: 'project', enabledMcps: ['playwright'], playwrightIsolated: isolated, playwrightCloseOnFinish: closeOnFinish });
    const before = releases.length;
    await engine.runWorkflow({ id: 'test', name: 'test', steps: [{ type: 'agent', prompt: 'a' }, { type: 'agent', prompt: 'b' }] }, {}, settings);
    assert.equal(releases.length, before + 1); assert.equal(releases.at(-1).closeBrowser, closeOnFinish);
    assert.equal(calls.at(-2).mcpContext.playwrightServer, server); assert.equal(calls.at(-1).mcpContext.playwrightServer, server);
  }
  engine.agentRunner = async () => { throw new Error('task failed'); };
  await assert.rejects(engine.runAgent(store.getSettings(), 'test', {}), /task failed/);
  assert.equal(releases.at(-1).closeBrowser, false);
});

test('workflow steps use fresh sessions and share the parent browser without overwriting its conversation', async t => {
  let store; t.after(() => store?.close());
  const context = fixture(t); store = new ExecutionStore(context.directory);
  const calls = []; let releases = 0;
  const server = { type: 'http', url: 'http://127.0.0.1:1234/mcp', headers: { Authorization: 'Bearer test' } };
  const engine = new ExecutionEngine({ store, browserManager: { async acquire() { return { server, release() { releases++; } }; } },
    agentRunner: async options => { calls.push(options); return { output: 'ok', sessionId: options.mcpContext.workflowDispatch ? 'parent-session' : 'step-session' }; } });
  const workflow = store.save('workflows', { name: '浏览测试', enabled: true, steps: [{ type: 'agent', prompt: '步骤一' }, { type: 'agent', prompt: '步骤二' }] });
  for (const agentMode of ['local', 'api']) {
    const settings = store.saveSettings({ playwrightBrowserSource: 'project', enabled: true, agentMode, agent: 'codex', enabledMcps: ['playwright'] });
    const input = engine.assistantInput(`workflow-${agentMode}`, '测试');
    await engine.runAgent(settings, '外层', input, { channel: 'assistant' });
    const parent = calls.at(-1);
    assert.deepEqual(parent.mcpContext.workflowDispatch.runtimeContext.playwrightServer, server);
    // This represents the independently constructed engine inside the workflow MCP.
    const childEngine = new ExecutionEngine({ store, agentRunner: engine.agentRunner });
    await childEngine.runWorkflow(workflow, input, settings, parent.mcpContext.workflowDispatch.runtimeContext);
    assert.equal(calls.at(-2).sessionId, ''); assert.equal(calls.at(-1).sessionId, '');
    assert.deepEqual(calls.at(-1).mcpContext.playwrightServer, server);
    await engine.runAgent(settings, '后续', input, { channel: 'assistant' });
    assert.equal(calls.at(-1).sessionId, 'parent-session');
  }
  assert.equal(releases, 4);
  engine.agentRunner = async () => { throw new Error('测试失败'); };
  await assert.rejects(engine.runAgent(store.getSettings(), '异常', {}, null), /测试失败/);
  assert.equal(releases, 5, 'errors release browser leases');
});

test('real headed browser retains the same live tab after HTTP clients disconnect and closes on service shutdown',
  { skip: !browserStatus().ready, timeout: 60000 }, async t => {
    const context = fixture(t); context.playwrightHeadless = false;
    const web = http.createServer((req, res) => res.end('<title>Browser lifecycle test</title><p>Local browser lifecycle verification</p>'));
    await new Promise(resolve => web.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => { web.closeAllConnections(); web.close(resolve); }));
    const lease = await context.manager.acquire(context);
    const first = new StreamableHttpMcpClient('playwright', lease.server, { requestTimeoutMs: 30000 });
    await first.start();
    const target = `http://127.0.0.1:${web.address().port}/`;
    const navigation = await first.callTool('browser_navigate', { url: target });
    assert.equal(navigation.isError, false, navigation.content);
    const write = await first.callTool('browser_evaluate', { function: '() => { window.lifecycleMarker = "live-tab"; localStorage.setItem("retained", "yes"); return navigator.userAgent; }' });
    assert.equal(write.isError, false, write.content); assert.doesNotMatch(write.content, /HeadlessChrome/);
    const service = [...context.manager.entries.values()][0], child = service.client.child;
    first.close(); lease.release();
    await fetch(lease.server.url, { method: 'DELETE', headers: lease.server.headers });
    const nextLease = await context.manager.acquire(context);
    const second = new StreamableHttpMcpClient('playwright', nextLease.server);
    await second.start();
    const retained = await second.callTool('browser_evaluate', { function: '() => ({ marker: window.lifecycleMarker, saved: localStorage.getItem("retained"), url: location.href })' });
    assert.equal(retained.isError, false, retained.content);
    assert.match(retained.content, /live-tab/); assert.match(retained.content, /yes/); assert.ok(retained.content.includes(target));
    second.close(); await nextLease.release({ closeBrowser: true });
    assert.notEqual(child.exitCode, null, 'close-on-finish exited the owned MCP cleanly');
    const reopenedLease = await context.manager.acquire(context);
    const reopened = new StreamableHttpMcpClient('playwright', reopenedLease.server);
    await reopened.start();
    const revisit = await reopened.callTool('browser_navigate', { url: target }); assert.equal(revisit.isError, false, revisit.content);
    const saved = await reopened.callTool('browser_evaluate', { function: '() => localStorage.getItem("retained")' });
    assert.equal(saved.isError, false, saved.content); assert.match(saved.content, /yes/, 'closing the browser preserves its profile');
    reopened.close(); await reopenedLease.release({ closeBrowser: true });
  });

test('daily browser cleanup closes owned tabs and leaves the existing browser and original page alive',
  { skip: !browserStatus().ready, timeout: 60000 }, async t => {
    let browser; t.after(async () => { await browser?.close(); });
    const context = fixture(t); const profile = path.join(context.directory, 'daily-test-profile');
    const status = browserStatus(); const { chromium } = require('playwright-core');
    browser = await chromium.launchPersistentContext(profile, { headless: true,
      ...(status.executablePath ? { executablePath: status.executablePath } : { channel: status.browser }),
      args: ['--remote-debugging-port=0'] });
    const original = browser.pages()[0]; await original.setContent('<title>Original personal tab</title>');
    const port = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0];
    // Emulate the extension's CDP connection to an existing browser without
    // installing an extension or accessing the developer's personal profile.
    context.manager.options.createClient = () => {
      const config = playwrightServerConfig({ ...context, playwrightBrowserSource: 'project' });
      const index = config.args.indexOf('--user-data-dir'); config.args.splice(index, 2, '--cdp-endpoint', `http://127.0.0.1:${port}`);
      return new StdioMcpClient('playwright', config);
    };
    const lease = await context.manager.acquire({ ...context, playwrightBrowserSource: 'daily' });
    const client = new StreamableHttpMcpClient('playwright', lease.server); await client.start();
    const result = await client.callTool('browser_evaluate', { function: '() => { window.taskMarker="task-page"; return location.href; }' });
    assert.equal(result.isError, false, result.content);
    assert.equal(await original.title(), 'Original personal tab'); assert.equal(browser.pages().length, 2);
    const priorTaskPage = browser.pages().find(page => page !== original);
    client.close(); await lease.release();
    const nextLease = await context.manager.acquire({ ...context, playwrightBrowserSource: 'daily' });
    assert.equal(nextLease.server.url, lease.server.url, 'keep the extension connection between tasks');
    const next = new StreamableHttpMcpClient('playwright', nextLease.server); await next.start();
    const current = await next.callTool('browser_evaluate', { function: '() => location.href' });
    assert.equal(current.isError, false, current.content); assert.equal(browser.pages().length, 3);
    next.close(); await nextLease.release({ closeBrowser: true });
    assert.equal(original.isClosed(), false); assert.equal(await original.title(), 'Original personal tab');
    assert.equal(priorTaskPage.isClosed(), false, 'a prior task retained by the user is not closed');
    assert.equal(browser.pages().length, 2);
  });

test('missing daily browser extension returns setup guidance without falling back to a project browser', async t => {
  const requests = [];
  const context = fixture(t, { createClient: config => {
    assert.ok(config.args.includes('--extension'));
    return { async start() { return []; }, async request(method, params) {
      requests.push(params.name); return { isError: true, content: [{ type: 'text', text: 'Extension connection timeout' }] };
    }, close() {} };
  } });
  const lease = await context.manager.acquire({ ...context, playwrightBrowserSource: 'daily' });
  const client = new StreamableHttpMcpClient('playwright', lease.server); await client.start();
  const result = await client.callTool('browser_navigate', { url: 'https://example.com' });
  assert.equal(result.isError, true); assert.match(result.content, /安装 Playwright MCP Bridge/);
  assert.deepEqual(requests, ['browser_tabs']); client.close(); await lease.release({ closeBrowser: true });
});
