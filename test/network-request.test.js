'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { normalizeNetworkRequest, sendNetworkRequest } = require('../src/network-request');
const { ConfigStore } = require('../src/config-store');
const { createApp } = require('./helpers/create-app');

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

test('network request client sends query, headers, and raw body and returns response metadata', async (t) => {
  let seen;
  const upstream = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    seen = {
      url: request.url,
      header: request.headers['x-client'],
      body: Buffer.concat(chunks).toString('utf8'),
    };
    response.writeHead(201, { 'content-type': 'application/json', 'x-result': 'created', 'set-cookie': 'hidden=1' });
    response.end(JSON.stringify({ result: 'ok' }));
  });
  const base = await listen(upstream);
  t.after(() => new Promise((resolve) => upstream.close(resolve)));

  const result = await sendNetworkRequest({
    method: 'POST', url: `${base}/orders`, params: { q: 'a b' },
    headers: { 'x-client': 'test' }, body: '{"orderNo":"123"}',
  });
  assert.equal(result.status, 201);
  assert.equal(result.ok, true);
  assert.equal(result.headers['x-result'], 'created');
  assert.equal(result.headers['set-cookie'], undefined);
  assert.deepEqual(JSON.parse(result.body), { result: 'ok' });
  assert.equal(new URL(seen.url, base).searchParams.get('q'), 'a b');
  assert.equal(seen.header, 'test');
  assert.equal(seen.body, '{"orderNo":"123"}');
});

test('network request validation allows only safe HTTP URLs and valid request data', () => {
  assert.throws(() => normalizeNetworkRequest({ method: 'GET', url: 'file:///etc/passwd' }), /HTTP\/HTTPS/);
  assert.throws(() => normalizeNetworkRequest({ method: 'GET', url: 'http://user:pass@example.test' }), /账号、密码/);
  assert.throws(() => normalizeNetworkRequest({ method: 'GET', url: 'http://example.test', body: 'not allowed' }), /不能包含正文/);
  assert.throws(() => normalizeNetworkRequest({ method: 'GET', url: 'http://example.test', headers: { Host: 'attacker.test' } }), /不允许/);
});

test('network request API works in worker and central modes', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-network-tool-'));
  const upstream = http.createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ path: request.url }));
  });
  const upstreamUrl = await listen(upstream);
  t.after(() => new Promise((resolve) => upstream.close(resolve)));
  const app = createApp({
    store: new ConfigStore(directory),
    listener: { client: null, async start() {}, async stop() {} },
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve) => app.server.close(resolve));
    app.terminal.close();
    app.automation.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const post = (url, body) => fetch(`${base}${url}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const created = await post('/api/network-requests/categories', { name: '订单服务' });
  assert.equal(created.status, 200);
  const { category } = await created.json();
  const savedResponse = await post('/api/network-requests/save', {
    name: '查询订单', categoryId: category.id, method: 'GET', url: `${upstreamUrl}/orders`,
    description: '按订单编号查询订单详情。', params: { id: '123' }, headers: {}, body: '',
  });
  assert.equal(savedResponse.status, 200);
  const { request: saved } = await savedResponse.json();
  assert.equal(saved.name, '查询订单');
  assert.equal(saved.description, '按订单编号查询订单详情。');
  const listedRequests = (await (await fetch(`${base}/api/network-requests`)).json()).requests;
  assert.equal(listedRequests.length, 1);
  assert.equal(listedRequests[0].description, '按订单编号查询订单详情。');

  const sent = await post('/api/network-requests/send', {
    method: 'GET', url: `${upstreamUrl}/orders`, params: { id: '123' }, headers: {}, body: '',
  });
  assert.equal(sent.status, 200);
  assert.equal((await sent.json()).result.status, 200);
  const renamedCategoryResponse = await post('/api/network-requests/categories', { id: category.id, name: '订单查询接口' });
  assert.equal((await renamedCategoryResponse.json()).category.name, '订单查询接口');
  const blockedCategoryDelete = await fetch(`${base}/api/network-requests/categories/${category.id}`, { method: 'DELETE' });
  assert.equal(blockedCategoryDelete.status, 409);
  assert.match((await blockedCategoryDelete.json()).error, /先删除该分类下的全部接口/);
  assert.equal((await (await fetch(`${base}/api/network-requests`)).json()).requests.length, 1);
  const deletedRequest = await fetch(`${base}/api/network-requests/${saved.id}`, { method: 'DELETE' });
  assert.equal((await deletedRequest.json()).ok, true);
  const deleted = await fetch(`${base}/api/network-requests/categories/${category.id}`, { method: 'DELETE' });
  assert.equal((await deleted.json()).ok, true);
  assert.equal((await (await fetch(`${base}/api/network-requests`)).json()).requests.length, 0);

  const centralDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-central-network-tool-'));
  const central = createApp({
    mode: 'central', store: new ConfigStore(centralDirectory),
    listener: { client: null, async start() {}, async stop() {} },
  });
  await new Promise((resolve) => central.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve) => central.server.close(resolve));
    central.terminal.close();
    central.automation.close();
    fs.rmSync(centralDirectory, { recursive: true, force: true });
  });
  const centralPage = await (await fetch(`http://127.0.0.1:${central.server.address().port}/`)).text();
  assert.match(centralPage, /id="network-request-nav-item"/);
  const centralRequest = await fetch(`http://127.0.0.1:${central.server.address().port}/api/network-requests/send`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ method: 'GET', url: `${upstreamUrl}/`, params: {}, headers: {}, body: '' }),
  });
  assert.equal(centralRequest.status, 200);
  assert.equal((await centralRequest.json()).result.status, 200);
});

