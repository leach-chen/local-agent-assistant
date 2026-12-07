'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { normalizeHttpAction, executeHttpAction } = require('../src/http-action');
const { ExecutionStore } = require('../src/execution-store');
const { ExecutionEngine } = require('../src/execution-engine');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

test('HTTP action interpolates message values, extracts JSON paths, and rejects dynamic URLs', async (t) => {
  let observedRequest;
  const server = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    observedRequest = { url: request.url, headers: request.headers, body };
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ data: {
      orderNo: request.url.includes('orderNo=') ? new URL(request.url, 'http://localhost').searchParams.get('orderNo') : body.query,
      staffId: request.headers['x-staff-id'],
    } }));
  });
  const base = await listen(server);
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const output = await executeHttpAction({
    method: 'POST', url: `${base}/orders`, query: { orderNo: '{{message}}' },
    headers: { 'x-staff-id': '{{staffId}}' }, body: { query: '{{message}}' }, responsePath: '$.data.orderNo',
  }, { text: 'ORD-42 & special', senderStaffId: 'staff-7', sender: '用户甲' });
  assert.equal(output, 'ORD-42 & special');
  assert.equal(new URL(observedRequest.url, base).searchParams.get('orderNo'), 'ORD-42 & special');
  assert.equal(observedRequest.headers['x-staff-id'], 'staff-7');
  assert.equal(observedRequest.body.query, 'ORD-42 & special');
  assert.throws(() => normalizeHttpAction({ method: 'GET', url: 'https://{{message}}/api' }), /固定的接口 URL/);
  assert.throws(() => normalizeHttpAction({ method: 'GET', url: 'file:///etc/passwd' }), /HTTP\/HTTPS/);
});

test('workflow HTTP steps can pass extracted results to later requests', async (t) => {
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost');
    const payload = url.pathname === '/lookup'
      ? { data: { orderNo: url.searchParams.get('orderNo') } }
      : { data: { result: `订单 ${url.searchParams.get('orderNo')}` } };
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(payload));
  });
  const base = await listen(server);
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-http-workflow-'));
  const store = new ExecutionStore(directory);
  t.after(() => {
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  store.saveSettings({ enabled: true, allowedStaffIds: ['staff-1'], fallbackEnabled: false });
  const workflow = store.save('workflows', {
    name: '查询订单', enabled: true,
    steps: [
      { type: 'http', method: 'GET', url: `${base}/lookup`, query: { orderNo: '{{messageArgs}}' }, headers: {}, body: null, responsePath: '$.data.orderNo' },
      { type: 'http', method: 'GET', url: `${base}/details`, query: { orderNo: '{{step1}}' }, headers: {}, body: null, responsePath: '$.data.result' },
    ],
  });
  store.save('rules', {
    name: '触发订单查询', enabled: true, matchMode: 'contains', triggers: ['查询订单'],
    action: { type: 'workflow', workflowId: workflow.id },
  });
  const engine = new ExecutionEngine({ store });
  const result = await engine.process({ text: '查询订单 ORD-42', senderStaffId: 'staff-1' });
  assert.match(result, /步骤 2：订单 ORD-42/);
});

