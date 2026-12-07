'use strict';

const { spawn } = require('node:child_process');
const { listActiveMcpEntries } = require('./builtin-mcp-registry');
const { temporaryEnvironment } = require('./app-paths');

const MCP_PROTOCOL_VERSION = '2024-11-05';
const DEFAULT_REQUEST_TIMEOUT_MS = 30000;
const MAX_TOOL_RESULT_BYTES = 128 * 1024;
const MAX_REMOTE_RESPONSE_BYTES = 1024 * 1024;

function safeToolName(value, fallback) {
  const normalized = String(value || '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
  return normalized || fallback;
}

function resultText(result) {
  const parts = [];
  for (const item of Array.isArray(result?.content) ? result.content : []) {
    if (item?.type === 'text' && typeof item.text === 'string') parts.push(item.text);
    else if (item?.type === 'resource' && typeof item.resource?.text === 'string') parts.push(item.resource.text);
    else if (item?.type === 'image') parts.push(`[MCP 返回了 ${item.mimeType || '图片'}；当前工具结果通道不直接内嵌图片数据]`);
  }
  if (result?.structuredContent !== undefined) parts.push(JSON.stringify(result.structuredContent, null, 2));
  let text = parts.join('\n\n') || (result?.isError ? 'MCP 工具执行失败' : 'MCP 工具执行完成，没有返回文本内容。');
  if (Buffer.byteLength(text) > MAX_TOOL_RESULT_BYTES) {
    text = `${Buffer.from(text).subarray(0, MAX_TOOL_RESULT_BYTES).toString('utf8')}\n\n[工具结果超过 128 KB，已截断]`;
  }
  return { content: text, isError: Boolean(result?.isError) };
}

class StdioMcpClient {
  constructor(id, server, { signal, requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS } = {}) {
    this.id = id;
    this.server = server;
    this.signal = signal;
    this.requestTimeoutMs = requestTimeoutMs;
    this.child = null;
    this.pending = new Map();
    this.nextId = 1;
    this.buffer = '';
    this.stderr = '';
    this.closed = false;
    this.onAbort = () => this.close(new Error('任务已取消'));
  }

  async start() {
    if (this.signal?.aborted) throw new Error('任务已取消');
    this.child = spawn(this.server.command, this.server.args || [], {
      env: { ...temporaryEnvironment(this.directory), ...(this.server.env || {}) },
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.signal?.addEventListener('abort', this.onAbort, { once: true });
    this.child.stdout.setEncoding('utf8');
    this.child.stderr.setEncoding('utf8');
    this.child.stdout.on('data', (chunk) => this.consume(chunk));
    this.child.stderr.on('data', (chunk) => {
      this.stderr = `${this.stderr}${chunk}`.slice(-8192);
    });
    this.child.once('error', (error) => this.close(error));
    this.child.once('exit', (code, exitSignal) => {
      if (!this.closed) this.close(new Error(`MCP ${this.id} 已退出${exitSignal ? `（${exitSignal}）` : `（退出码 ${code}）`}`));
    });
    await this.request('initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'local-agent-model-api', version: require('../package.json').version },
    });
    this.notify('notifications/initialized', {});
    const listed = await this.request('tools/list', {});
    return Array.isArray(listed?.tools) ? listed.tools : [];
  }

  consume(chunk) {
    this.buffer += chunk;
    let newline = this.buffer.indexOf('\n');
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      newline = this.buffer.indexOf('\n');
      if (!line) continue;
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      if (message.id === undefined || message.id === null) continue;
      const pending = this.pending.get(String(message.id));
      if (!pending) continue;
      this.pending.delete(String(message.id));
      clearTimeout(pending.timer);
      if (message.error) pending.reject(new Error(message.error.message || `MCP ${this.id} 请求失败`));
      else pending.resolve(message.result);
    }
  }

  send(message) {
    if (!this.child?.stdin?.writable || this.closed) throw new Error(`MCP ${this.id} 未连接`);
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  notify(method, params) {
    this.send({ jsonrpc: '2.0', method, params });
  }

  request(method, params) {
    if (this.signal?.aborted) return Promise.reject(new Error('任务已取消'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(String(id));
        reject(new Error(`MCP ${this.id} 请求超时：${method}${this.stderr.trim() ? `；${this.stderr.trim()}` : ''}`));
      }, this.requestTimeoutMs);
      timer.unref?.();
      this.pending.set(String(id), { resolve, reject, timer });
      try { this.send({ jsonrpc: '2.0', id, method, params }); } catch (error) {
        clearTimeout(timer);
        this.pending.delete(String(id));
        reject(error);
      }
    });
  }

  async callTool(name, args) {
    return resultText(await this.request('tools/call', { name, arguments: args || {} }));
  }

  close(error = null) {
    if (this.closed) return;
    this.closed = true;
    this.signal?.removeEventListener('abort', this.onAbort);
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error || new Error(`MCP ${this.id} 已关闭`));
    }
    this.pending.clear();
    try { this.child?.stdin?.end(); } catch {}
    const child = this.child;
    const timer = setTimeout(() => {
      try { if (child && child.exitCode === null) child.kill('SIGTERM'); } catch {}
    }, 500);
    timer.unref?.();
  }
}

function parseSseBlock(block) {
  let event = 'message';
  const data = [];
  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
  }
  return { event, data: data.join('\n') };
}

function messageResult(clientId, message) {
  if (message?.error) throw new Error(message.error.message || `MCP ${clientId} 请求失败`);
  return message?.result;
}

class StreamableHttpMcpClient {
  constructor(id, server, {
    signal, requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS, fetchImpl = fetch,
  } = {}) {
    this.id = id;
    this.server = server;
    this.signal = signal;
    this.requestTimeoutMs = requestTimeoutMs;
    this.fetchImpl = fetchImpl;
    this.nextId = 1;
    this.sessionId = '';
    this.closed = false;
    this.controllers = new Set();
  }

  async start() {
    const initialized = await this.request('initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'local-agent-model-api', version: require('../package.json').version },
    });
    if (!initialized) throw new Error(`MCP ${this.id} 初始化失败`);
    await this.notify('notifications/initialized', {});
    const listed = await this.request('tools/list', {});
    return Array.isArray(listed?.tools) ? listed.tools : [];
  }

  async send(message, expectResponse) {
    if (this.closed || this.signal?.aborted) throw new Error('任务已取消');
    const controller = new AbortController();
    this.controllers.add(controller);
    const onAbort = () => controller.abort();
    this.signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);
    timer.unref?.();
    try {
      const headers = new Headers(this.server.headers || {});
      headers.set('content-type', 'application/json');
      headers.set('accept', 'application/json, text/event-stream');
      if (this.sessionId) headers.set('mcp-session-id', this.sessionId);
      const response = await this.fetchImpl(this.server.url, {
        method: 'POST', headers, body: JSON.stringify(message), redirect: 'manual', signal: controller.signal,
      });
      const sessionId = response.headers.get('mcp-session-id');
      if (sessionId) this.sessionId = sessionId;
      if (!response.ok) {
        const detail = (await response.text()).slice(0, 1000);
        throw new Error(`MCP ${this.id} HTTP ${response.status}${detail ? `：${detail}` : ''}`);
      }
      if (!expectResponse || response.status === 202 || response.status === 204) return null;
      const contentType = response.headers.get('content-type') || '';
      let responseMessage;
      if (contentType.includes('text/event-stream')) {
        responseMessage = await this.readSseMessage(response, message.id);
      } else {
        responseMessage = await response.json();
      }
      return messageResult(this.id, responseMessage);
    } catch (error) {
      if (error.name === 'AbortError') throw new Error(`MCP ${this.id} 请求超时或已取消`);
      throw error;
    } finally {
      clearTimeout(timer);
      this.signal?.removeEventListener('abort', onAbort);
      this.controllers.delete(controller);
    }
  }

  async readSseMessage(response, expectedId) {
    const reader = response.body?.getReader();
    if (!reader) throw new Error(`MCP ${this.id} 没有返回事件流`);
    const decoder = new TextDecoder();
    let buffer = '';
    let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_REMOTE_RESPONSE_BYTES) throw new Error(`MCP ${this.id} 响应超过 1 MB`);
      buffer += decoder.decode(value, { stream: true });
      let separator = buffer.search(/\r?\n\r?\n/);
      while (separator >= 0) {
        const match = buffer.match(/\r?\n\r?\n/);
        const block = buffer.slice(0, separator);
        buffer = buffer.slice(separator + match[0].length);
        const event = parseSseBlock(block);
        if (event.data) {
          let message;
          try { message = JSON.parse(event.data); } catch { message = null; }
          if (message && String(message.id) === String(expectedId)) {
            await reader.cancel();
            return message;
          }
        }
        separator = buffer.search(/\r?\n\r?\n/);
      }
    }
    throw new Error(`MCP ${this.id} 事件流没有返回请求结果`);
  }

  request(method, params) {
    return this.send({ jsonrpc: '2.0', id: this.nextId++, method, params }, true);
  }

  notify(method, params) {
    return this.send({ jsonrpc: '2.0', method, params }, false);
  }

  async callTool(name, args) {
    return resultText(await this.request('tools/call', { name, arguments: args || {} }));
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    for (const controller of this.controllers) controller.abort();
    this.controllers.clear();
  }
}

class SseMcpClient {
  constructor(id, server, {
    signal, requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS, fetchImpl = fetch,
  } = {}) {
    this.id = id;
    this.server = server;
    this.signal = signal;
    this.requestTimeoutMs = requestTimeoutMs;
    this.fetchImpl = fetchImpl;
    this.nextId = 1;
    this.pending = new Map();
    this.endpoint = '';
    this.buffer = '';
    this.closed = false;
    this.controller = new AbortController();
    this.onAbort = () => this.close(new Error('任务已取消'));
  }

  async start() {
    if (this.signal?.aborted) throw new Error('任务已取消');
    this.signal?.addEventListener('abort', this.onAbort, { once: true });
    const headers = new Headers(this.server.headers || {});
    headers.set('accept', 'text/event-stream');
    const response = await this.fetchImpl(this.server.url, {
      headers, redirect: 'manual', signal: this.controller.signal,
    });
    if (!response.ok || !response.body) throw new Error(`MCP ${this.id} SSE 连接失败：HTTP ${response.status}`);
    const endpointReady = new Promise((resolve, reject) => {
      this.resolveEndpoint = resolve;
      this.rejectEndpoint = reject;
    });
    void this.consume(response.body).catch((error) => this.close(error));
    const endpointTimer = setTimeout(() => this.rejectEndpoint?.(new Error(`MCP ${this.id} 未返回消息端点`)), this.requestTimeoutMs);
    endpointTimer.unref?.();
    try { await endpointReady; } finally { clearTimeout(endpointTimer); }
    await this.request('initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'local-agent-model-api', version: require('../package.json').version },
    });
    await this.notify('notifications/initialized', {});
    const listed = await this.request('tools/list', {});
    return Array.isArray(listed?.tools) ? listed.tools : [];
  }

  async consume(body) {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    while (!this.closed) {
      const { done, value } = await reader.read();
      if (done) break;
      this.buffer += decoder.decode(value, { stream: true });
      let separator = this.buffer.search(/\r?\n\r?\n/);
      while (separator >= 0) {
        const match = this.buffer.match(/\r?\n\r?\n/);
        const event = parseSseBlock(this.buffer.slice(0, separator));
        this.buffer = this.buffer.slice(separator + match[0].length);
        this.handleEvent(event);
        separator = this.buffer.search(/\r?\n\r?\n/);
      }
    }
    if (!this.closed) this.close(new Error(`MCP ${this.id} SSE 连接已关闭`));
  }

  handleEvent(event) {
    if (event.event === 'endpoint') {
      let endpoint;
      try { endpoint = new URL(event.data, this.server.url); } catch { this.rejectEndpoint?.(new Error(`MCP ${this.id} 返回了无效端点`)); return; }
      if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.origin !== new URL(this.server.url).origin) {
        this.rejectEndpoint?.(new Error(`MCP ${this.id} 返回了不安全的跨站端点`));
        return;
      }
      this.endpoint = endpoint.toString();
      this.resolveEndpoint?.();
      return;
    }
    if (!event.data) return;
    let message;
    try { message = JSON.parse(event.data); } catch { return; }
    if (message.id === undefined || message.id === null) return;
    const pending = this.pending.get(String(message.id));
    if (!pending) return;
    this.pending.delete(String(message.id));
    clearTimeout(pending.timer);
    try { pending.resolve(messageResult(this.id, message)); } catch (error) { pending.reject(error); }
  }

  async post(message) {
    if (!this.endpoint || this.closed) throw new Error(`MCP ${this.id} 未连接`);
    const headers = new Headers(this.server.headers || {});
    headers.set('content-type', 'application/json');
    const response = await this.fetchImpl(this.endpoint, {
      method: 'POST', headers, body: JSON.stringify(message), redirect: 'manual', signal: this.controller.signal,
    });
    if (!response.ok) throw new Error(`MCP ${this.id} SSE 请求失败：HTTP ${response.status}`);
  }

  request(method, params) {
    if (this.signal?.aborted) return Promise.reject(new Error('任务已取消'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(String(id));
        reject(new Error(`MCP ${this.id} 请求超时：${method}`));
      }, this.requestTimeoutMs);
      timer.unref?.();
      this.pending.set(String(id), { resolve, reject, timer });
      this.post({ jsonrpc: '2.0', id, method, params }).catch((error) => {
        clearTimeout(timer);
        this.pending.delete(String(id));
        reject(error);
      });
    });
  }

  notify(method, params) {
    return this.post({ jsonrpc: '2.0', method, params });
  }

  async callTool(name, args) {
    return resultText(await this.request('tools/call', { name, arguments: args || {} }));
  }

  close(error = null) {
    if (this.closed) return;
    this.closed = true;
    this.signal?.removeEventListener('abort', this.onAbort);
    this.controller.abort();
    this.rejectEndpoint?.(error || new Error(`MCP ${this.id} 已关闭`));
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error || new Error(`MCP ${this.id} 已关闭`));
    }
    this.pending.clear();
  }
}

async function createMcpToolRuntime(enabledIds = [], context = {}, options = {}) {
  const clients = [];
  const collected = [];
  const startupErrors = [];
  for (const entry of listActiveMcpEntries(enabledIds, context)) {
    const status = entry.getStatus ? entry.getStatus(context) : { ready: true };
    if (status.ready === false) {
      startupErrors.push(`${entry.name}：${status.setupMessage || '尚未就绪'}`);
      continue;
    }
    const client = entry.server.type === 'http'
      ? new StreamableHttpMcpClient(entry.id, entry.server, options)
      : entry.server.type === 'sse'
        ? new SseMcpClient(entry.id, entry.server, options)
        : new StdioMcpClient(entry.id, entry.server, options);
    client.directory = context.directory;
    try {
      const tools = await client.start();
      clients.push(client);
      for (const tool of tools) collected.push({ entry, client, tool });
    } catch (error) {
      client.close();
      startupErrors.push(`${entry.name}：${error.message}`);
    }
  }

  const usedNames = new Set();
  const routes = new Map();
  const tools = collected.map(({ entry, client, tool }, index) => {
    let name = safeToolName(tool.name, `tool_${index + 1}`);
    if (usedNames.has(name)) name = safeToolName(`${entry.id}__${name}`, `tool_${index + 1}`);
    let suffix = 2;
    const baseName = name;
    while (usedNames.has(name)) name = safeToolName(`${baseName}_${suffix++}`, `tool_${index + 1}`);
    usedNames.add(name);
    routes.set(name, { client, nativeName: tool.name, displayName: tool.annotations?.title || tool.name });
    return {
      name,
      description: `[${entry.name}] ${String(tool.description || tool.name).slice(0, 4000)}`,
      inputSchema: tool.inputSchema && typeof tool.inputSchema === 'object'
        ? tool.inputSchema
        : { type: 'object', properties: {}, additionalProperties: true },
    };
  });

  return {
    tools,
    startupErrors,
    async callTool(name, args) {
      const route = routes.get(name);
      if (!route) return { content: `未知或未启用的 MCP 工具：${name}`, isError: true };
      if (options.traceTools !== false) options.onProgress?.(`正在调用 ${route.displayName}…`);
      try { return await route.client.callTool(route.nativeName, args); }
      catch (error) { return { content: `MCP 工具执行失败：${error.message}`, isError: true }; }
    },
    close() { for (const client of clients) client.close(); },
  };
}

module.exports = {
  StdioMcpClient,
  StreamableHttpMcpClient,
  SseMcpClient,
  createMcpToolRuntime,
  resultText,
  safeToolName,
};
