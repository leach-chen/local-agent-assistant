'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { runModelApi, decodeSession, validateModelApiConfig } = require('../src/model-api-runner');

async function startServer(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}/v1` };
}

test('OpenAI-compatible API runner streams output, sends attachments, and resumes local history', async (t) => {
  const requests = [];
  const { server, baseUrl } = await startServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    requests.push({ url: request.url, authorization: request.headers.authorization, body: JSON.parse(body) });
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write('data: {"choices":[{"delta":{"content":"你"}}]}\n\n');
    response.write('data: {"choices":[{"delta":{"content":"好"}}]}\n\n');
    response.end('data: [DONE]\n\n');
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-model-api-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const textPath = path.join(directory, 'notes.txt');
  const imagePath = path.join(directory, 'image.png');
  fs.writeFileSync(textPath, '附件正文');
  fs.writeFileSync(imagePath, Buffer.from('fake-png'));
  const deltas = [];
  const first = await runModelApi({
    protocol: 'openai', baseUrl, apiKey: 'secret-key', model: 'test-model',
    systemPrompt: 'system', prompt: '第一问', onOutput: (delta) => deltas.push(delta),
    attachments: [
      { path: textPath, filename: 'notes.txt', mimeType: 'text/plain' },
      { path: imagePath, filename: 'image.png', mimeType: 'image/png' },
      ...Array.from({ length: 18 }, (_, i) => ({ path: textPath, filename: `note-${i + 3}.txt`, mimeType: 'text/plain' })),
    ],
  });
  assert.equal(first.output, '你好');
  assert.deepEqual(deltas, ['你', '好']);
  assert.equal(requests[0].url, '/v1/chat/completions');
  assert.equal(requests[0].authorization, 'Bearer secret-key');
  assert.equal(requests[0].body.messages[0].role, 'system');
  assert.match(requests[0].body.messages.at(-1).content[0].text, /附件正文/);
  assert.match(requests[0].body.messages.at(-1).content[0].text, /note-20\.txt/);
  assert.match(requests[0].body.messages.at(-1).content[1].image_url.url, /^data:image\/png;base64,/);

  await runModelApi({
    protocol: 'openai', baseUrl, apiKey: 'secret-key', model: 'test-model',
    systemPrompt: 'system', prompt: '第二问', sessionId: first.sessionId,
  });
  assert.deepEqual(requests[1].body.messages.slice(1, 3).map((message) => message.role), ['user', 'assistant']);
  assert.equal(decodeSession(first.sessionId).at(-1).content, '你好');
});

test('Anthropic API runner parses message streaming events', async (t) => {
  let captured;
  const { server, baseUrl } = await startServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    captured = { headers: request.headers, body: JSON.parse(body), url: request.url };
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"完"}}\n\n');
    response.end('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"成"}}\n\n');
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const output = [];
  const result = await runModelApi({
    protocol: 'anthropic', baseUrl, apiKey: 'anthropic-key', model: 'claude-test',
    systemPrompt: 'system', prompt: '测试', onOutput: (delta) => output.push(delta),
  });
  assert.equal(result.output, '完成');
  assert.deepEqual(output, ['完', '成']);
  assert.equal(captured.url, '/v1/messages');
  assert.equal(captured.headers['x-api-key'], 'anthropic-key');
  assert.equal(captured.body.system, 'system');
});

test('OpenAI-compatible API executes an MCP tool call and continues the streamed answer', async (t) => {
  const requests = [];
  const progress = [];
  const { server, baseUrl } = await startServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    requests.push(JSON.parse(body));
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    if (requests.length === 1) {
      response.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call-1', function: { name: 'local_agent_get_capabilities', arguments: '{"include"' } }] } }] })}\n\n`);
      response.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: ':"rules"}' } }] } }] })}\n\n`);
    } else {
      response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '当前运行端可用。' } }] })}\n\n`);
    }
    response.end('data: [DONE]\n\n');
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const calls = [];
  const runtime = {
    tools: [{
      name: 'local_agent_get_capabilities', description: '读取能力',
      inputSchema: { type: 'object', properties: { include: { type: 'string' } } },
    }],
    async callTool(name, args) {
      calls.push({ name, args });
      return { content: JSON.stringify({ mode: 'worker', rules: 2 }), isError: false };
    },
  };

  const result = await runModelApi({
    protocol: 'openai', baseUrl, apiKey: 'secret-key', model: 'tool-model',
    prompt: '当前有什么能力？', mcpRuntime: runtime,
    onProgress: (text, detail) => progress.push(detail?.step),
  });

  assert.equal(result.output, '当前运行端可用。');
  assert.deepEqual(progress.filter(step => step.kind !== 'model').map(step => step.status), ['running', 'completed']);
  assert.deepEqual(progress.filter(step => step.kind === 'model').map(step => step.status), ['running', 'completed', 'running', 'completed']);
  assert.deepEqual(calls, [{ name: 'local_agent_get_capabilities', args: { include: 'rules' } }]);
  assert.equal(requests[0].tools[0].function.name, 'local_agent_get_capabilities');
  assert.equal(requests[1].messages.at(-2).role, 'assistant');
  assert.equal(requests[1].messages.at(-1).role, 'tool');
  assert.match(requests[1].messages.at(-1).content, /worker/);
});

test('Anthropic API executes an MCP tool_use block and returns tool_result for the final turn', async (t) => {
  const requests = [];
  const progress = [];
  const { server, baseUrl } = await startServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    requests.push(JSON.parse(body));
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    if (requests.length === 1) {
      response.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu-1', name: 'browser_navigate', input: {} } })}\n\n`);
      response.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"url":"https://example.com"}' } })}\n\n`);
    } else {
      response.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '页面已打开。' } })}\n\n`);
    }
    response.end();
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const calls = [];
  const runtime = {
    tools: [{
      name: 'browser_navigate', description: '打开网页',
      inputSchema: { type: 'object', required: ['url'], properties: { url: { type: 'string' } } },
    }],
    async callTool(name, args) {
      calls.push({ name, args });
      return { content: 'Page URL: https://example.com', isError: false };
    },
  };

  const result = await runModelApi({
    protocol: 'anthropic', baseUrl, apiKey: 'anthropic-key', model: 'tool-model',
    prompt: '打开网页', mcpRuntime: runtime,
    onProgress: (text, detail) => progress.push(detail?.step),
  });

  assert.equal(result.output, '页面已打开。');
  assert.deepEqual(progress.filter(step => step.kind !== 'model').map(step => step.status), ['running', 'completed']);
  assert.deepEqual(progress.filter(step => step.kind === 'model').map(step => step.status), ['running', 'completed', 'running', 'completed']);
  assert.deepEqual(calls, [{ name: 'browser_navigate', args: { url: 'https://example.com' } }]);
  assert.equal(requests[0].tools[0].name, 'browser_navigate');
  assert.equal(requests[1].messages.at(-2).content[0].type, 'tool_use');
  assert.equal(requests[1].messages.at(-1).content[0].type, 'tool_result');
  assert.match(requests[1].messages.at(-1).content[0].content, /example\.com/);
});

test('model API configuration validation rejects missing secrets and unsafe credential URLs', () => {
  assert.throws(() => validateModelApiConfig({ protocol: 'openai', baseUrl: 'https://api.example.com/v1', apiKey: '', model: 'm' }), /API Key/);
  assert.throws(() => validateModelApiConfig({ protocol: 'openai', baseUrl: 'https://user:pass@example.com/v1', apiKey: 'k', model: 'm' }), /账号密码/);
});

for (const protocol of ['openai', 'anthropic']) {
  test(`${protocol} streaming activity permits a response beyond the idle timeout window`, async (t) => {
    const { server, baseUrl } = await startServer(async (request, response) => {
      for await (const _ of request) { /* consume the request body */ }
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      let count = 0;
      const timer = setInterval(() => {
        const data = protocol === 'openai'
          ? { choices: [{ delta: { content: '好' } }] }
          : { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '好' } };
        response.write(`data: ${JSON.stringify(data)}\n\n`);
        if (++count === 12) { clearInterval(timer); response.end(); }
      }, 80);
      response.on('close', () => clearInterval(timer));
    });
    t.after(() => { server.closeAllConnections(); server.close(); });
    let activity = 0;
    const result = await runModelApi({
      protocol, baseUrl, apiKey: 'test', model: 'test', prompt: 'test', timeoutMs: 400,
      onActivity: () => activity++,
    });
    assert.equal(result.output, '好'.repeat(12));
    assert.ok(activity >= 12);
  });

  test(`${protocol} silent requests expire and manual cancellation still works`, async (t) => {
    const { server, baseUrl } = await startServer(async (request, response) => {
      for await (const _ of request) { /* consume the request body */ }
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.flushHeaders();
    });
    t.after(() => { server.closeAllConnections(); server.close(); });
    const options = { protocol, baseUrl, apiKey: 'test', model: 'test', prompt: 'test' };
    await assert.rejects(runModelApi({ ...options, timeoutMs: 150 }), error =>
      error.code === 'AGENT_TIMEOUT' && /没有活动/.test(error.message));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 80);
    try {
      await assert.rejects(runModelApi({ ...options, timeoutMs: 1000, signal: controller.signal }), /任务已取消/);
    } finally { clearTimeout(timer); }
  });
}
