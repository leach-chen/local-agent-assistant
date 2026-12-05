'use strict';

const http = require('node:http');
const { randomBytes } = require('node:crypto');
const { appPaths } = require('./app-paths');
const { playwrightServerConfig } = require('./playwright-mcp');

// Keep one stdio MCP connection owned by the service, rather than by a short-lived
// agent. HTTP clients may disconnect without closing its browser or losing tabs.
class BrowserMcpService {
  constructor(context, { createClient } = {}) {
    this.context = context;
    this.createClient = createClient || ((config) => {
      const { StdioMcpClient } = require('./mcp-tool-runtime');
      return new StdioMcpClient('playwright', config, { requestTimeoutMs: 120000 });
    });
    this.token = randomBytes(32).toString('hex');
    this.queue = Promise.resolve();
    this.users = 0;
    this.closed = false;
    this.dailyPageKey = `__localAssistantTask_${randomBytes(16).toString('hex')}`;
  }

  async start() {
    this.http = http.createServer((req, res) => void this.handle(req, res));
    await new Promise((resolve, reject) => {
      this.http.once('error', reject);
      this.http.listen(0, '127.0.0.1', resolve);
    });
    this.server = { type: 'http', url: `http://127.0.0.1:${this.http.address().port}/mcp`,
      headers: { Authorization: `Bearer ${this.token}` } };
    return this;
  }

  async handle(req, res) {
    if (this.closed) { res.writeHead(503).end(); return; }
    if (req.url !== '/mcp') { res.writeHead(404).end(); return; }
    if (req.headers.authorization !== `Bearer ${this.token}` || req.headers.origin) {
      res.writeHead(403).end(); return;
    }
    // Stateless Streamable HTTP: terminating an agent's transport never closes
    // the service's upstream connection. No per-client sessions are retained.
    if (req.method === 'DELETE') { res.writeHead(200).end(); return; }
    if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST, DELETE' }).end(); return; }
    let message;
    try {
      const chunks = []; let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 1024 * 1024) { res.writeHead(413).end(); return; }
        chunks.push(chunk);
      }
      message = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (!message || message.jsonrpc !== '2.0' || typeof message.method !== 'string') throw new Error();
    } catch { if (!res.destroyed) res.writeHead(400).end(); return; }
    if (message.id === undefined) { res.writeHead(202).end(); return; }
    let reply;
    try {
      let result;
      if (message.method === 'initialize') {
        const supported = ['2024-11-05', '2025-03-26', '2025-06-18'];
        result = { protocolVersion: supported.includes(message.params?.protocolVersion) ? message.params.protocolVersion : '2025-06-18',
          capabilities: { tools: {} }, serverInfo: { name: 'local-assistant-playwright', version: require('../package.json').version } };
      } else if (message.method === 'ping') result = {};
      else if (['tools/list', 'tools/call'].includes(message.method)) {
        // The underlying MCP/browser has one mutable context. Serialize tool
        // requests even when a workflow and its parent connect simultaneously.
        const operation = this.queue.then(() => this.request(message.method, message.params));
        this.queue = operation.catch(() => {});
        result = await operation;
      } else {
        reply = { error: { code: -32601, message: 'Method not found' } };
      }
      reply ||= { result };
    } catch (error) { reply = { error: { code: -32603, message: error.message } }; }
    if (!res.destroyed) res.writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ jsonrpc: '2.0', id: message.id, ...reply }));
  }

  async request(method, params) {
    if (this.closed) throw new Error('浏览器服务已关闭');
    if (!this.client || this.client.closed) {
      this.client = this.createClient(playwrightServerConfig(this.context));
      try { this.tools = await this.client.start(); }
      catch (error) { this.client.close(); throw error; }
    }
    if (method === 'tools/list') return { tools: this.tools };
    if (this.context.playwrightBrowserSource === 'daily') {
      if (params?.name === 'browser_close') {
        await this.closeDailyTabs();
        return { content: [{ type: 'text', text: '已关闭本任务新建的工作标签页，保留日常浏览器原有页面。' }] };
      }
      if (!this.dailyReady) {
        const opened = await this.client.request('tools/call', { name: 'browser_tabs', arguments: { action: 'new' } });
        if (opened.isError) return this.dailyConnectionError(opened);
        const tracked = await this.trackDailyTab(true);
        if (tracked.isError) return tracked;
        this.dailyReady = true;
      }
    }
    const result = await this.client.request(method, params);
    if (this.context.playwrightBrowserSource === 'daily' && params?.name === 'browser_tabs' && params.arguments?.action === 'new' && !result.isError) {
      const tracked = await this.trackDailyTab();
      if (tracked.isError) return tracked;
    }
    return result;
  }

  dailyConnectionError(result) {
    return { ...result, content: [...(result.content || []), { type: 'text', text: '日常浏览器连接未成功。请在执行任务的电脑安装 Playwright MCP Bridge 扩展，并在浏览器连接页面允许连接；也可在智能体设置中改选“项目专用浏览器”。不会自动切换到空白浏览器。' }] };
  }

  trackDailyTab(reset = false) {
    return this.client.request('tools/call', { name: 'browser_run_code', arguments: {
      code: `async (page) => { const context = page.context(); const key = ${JSON.stringify(this.dailyPageKey)}; ${reset ? 'context[key] = new Set();' : 'context[key] ||= new Set();'} context[key].add(page); return '已记录本任务工作标签页'; }`,
    } });
  }

  async closeDailyTabs() {
    if (!this.dailyReady || !this.client || this.client.closed) return;
    const result = await this.client.request('tools/call', { name: 'browser_run_code', arguments: {
      code: `async (page) => { const context = page.context(); const key = ${JSON.stringify(this.dailyPageKey)}; const pages = [...(context[key] || [])]; delete context[key]; for (const owned of pages) if (!owned.isClosed()) await owned.close(); return '已清理本任务工作标签页'; }`,
    } });
    if (result.isError) throw new Error('本任务标签页清理失败，已保留日常浏览器，请手动关闭任务标签页。');
    this.dailyReady = false;
  }

  close() {
    return this.closing ||= this.closeNow();
  }

  async closeNow() {
    this.closed = true;
    this.http?.closeAllConnections();
    await new Promise(resolve => this.http?.listening ? this.http.close(resolve) : resolve());
    // Ending stdin invokes Playwright's own exit watchdog and closes only its
    // browser. Wait for graceful profile flush before allowing a replacement.
    const child = this.client?.child;
    if (child && child.exitCode === null) {
      await new Promise(resolve => {
        const timer = setTimeout(() => { try { child.kill(); } catch {} resolve(); }, 5000);
        child.once('exit', () => { clearTimeout(timer); resolve(); });
        child.stdin.end();
      });
    }
    this.client?.close();
  }
}

class BrowserMcpManager {
  constructor(options = {}) { this.options = options; this.entries = new Map(); this.queue = Promise.resolve(); }

  acquire(context) {
    const operation = this.queue.then(async () => {
      const daily = context.playwrightBrowserSource === 'daily';
      const key = JSON.stringify([appPaths(context.directory).root, context.profile || 'default',
        daily ? 'daily' : 'project', !daily && context.playwrightIsolated === true ? randomBytes(16).toString('hex') : 'shared']);
      let entry = this.entries.get(key);
      if (entry && !daily && entry.context.playwrightHeadless !== context.playwrightHeadless) {
        if (entry.users) throw new Error('浏览器仍有任务正在使用，请待任务结束后再切换无头模式。');
        await entry.close(); this.entries.delete(key); entry = null;
      }
      if (!entry || entry.closed) {
        entry = await new BrowserMcpService(context, this.options).start();
        this.entries.set(key, entry);
      }
      if (daily && !entry.users) entry.queue = entry.queue.then(() => { entry.dailyReady = false; });
      entry.users++;
      let released = false;
      return { server: entry.server, release: ({ closeBrowser = false } = {}) => {
        if (released) return Promise.resolve();
        released = true;
        const release = this.queue.then(async () => {
          entry.users--;
          entry.closeWhenIdle ||= closeBrowser;
          if (!entry.users && entry.closeWhenIdle) {
            if (daily) {
              await entry.queue;
              try { await entry.closeDailyTabs(); }
              finally { await entry.close(); this.entries.delete(key); }
              return;
            }
            await entry.close();
            if (this.entries.get(key) === entry) this.entries.delete(key);
          }
        });
        this.queue = release.catch(() => {});
        return release;
      } };
    });
    this.queue = operation.catch(() => {});
    return operation;
  }

  async close() {
    await this.queue;
    await Promise.all([...this.entries.values()].map(entry => entry.close()));
    this.entries.clear();
  }
}

const browserMcpManager = new BrowserMcpManager();
module.exports = { BrowserMcpService, BrowserMcpManager, browserMcpManager };
