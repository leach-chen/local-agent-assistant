'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const { once } = require('node:events');
const { createProxyCapture } = require('../src/proxy-capture');

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}
async function freePort() {
  const server = net.createServer();
  const port = await listen(server);
  await new Promise(resolve => server.close(resolve));
  return port;
}
function send(port, path, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, agent: false, method: body ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json', authorization: 'private-value', 'proxy-authorization': 'private-proxy' } },
    res => {
      let text = '';
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('HTTP forwarding leaves original bytes intact, redacts previews and clears history', async t => {
  const capture = createProxyCapture();
  const target = http.createServer((req, res) => {
    assert.equal(req.headers.authorization, 'private-value');
    assert.equal(req.headers['proxy-authorization'], undefined);
    assert.equal(req.url, '/example?token=private-query&x=2');
    res.writeHead(201, { 'Content-Type': 'application/json', 'Set-Cookie': 'private-cookie' });
    req.pipe(res);
  });
  t.after(() => { capture.stop(); target.close(); });
  const address = 'http://127.0.0.1:' + await listen(target) + '/example?token=private-query&x=2';
  const port = await freePort();
  await capture.start({ port, bodies: true }, 3210);
  const body = JSON.stringify({ action: 'create', nested: { password: 'private-body' } });
  assert.deepEqual(await send(port, address, body), { status: 201, text: body });
  const result = capture.snapshot(1);
  assert.doesNotMatch(JSON.stringify(result), /private-/);
  assert.match(result.selected.responseBody, /create/);
  assert.equal(result.selected.requestBody, result.selected.responseBody);
  assert.equal(result.selected.received, Buffer.byteLength(body));
  assert.equal(result.rows[0].responseBody, undefined);
  assert.equal((await send(port, 'http://127.0.0.1:3210/api/')).status, 403);
  assert.equal((await send(port, 'http://proxy.test/')).status, 200);
  capture.clear();
  assert.equal(capture.snapshot(1).rows.length, 0);
  capture.stop();
  assert.equal(capture.snapshot().config, null);
  await assert.rejects(send(port, address));
  await capture.start({ port }, 3210);
  await send(port, address, body);
  assert.doesNotMatch(JSON.stringify(capture.snapshot(4)), /create|private-/);
});

test('proxy and standalone mocks coexist with isolated routes, priorities, delays and persistent scenarios', async t => {
  const { MockRules } = require('../src/mock-rules');
  const db = new (require('better-sqlite3'))(':memory:');
  const rules = new MockRules(db, 'client');
  const capture = createProxyCapture(rules);
  let count = 0;
  const target = http.createServer((_req, res) => { count++; res.end('original'); });
  t.after(() => { capture.stop(true); capture.stop(); target.close(); db.close(); });
  const endpoint = 'http://127.0.0.1:' + await listen(target) + '/users';
  const port = await freePort();
  await capture.start({ port }, 3210);
  const direct = await freePort();
  await capture.start({ port: direct }, 3210, true);
  const input = { method: 'GET', enabled: true, url: endpoint, scenarios: [
    { name: '成功', body: { ok: true } }, { name: '失败', status: 403, delay: 50, body: { ok: false } },
  ] };
  const saved = rules.save(input);
  assert.throws(() => rules.save(input), /相同规则/);
  assert.throws(() => rules.save({ ...input, url: 'https://example.test' }), /HTTP/);
  assert.throws(() => rules.save({ ...input, scenarios: [{ name: '超时', delay: 90000, body: {} }] }), /延迟/);
  assert.equal((await send(port, endpoint + '?q=x')).text, '{"ok":true}');
  assert.equal(count, 0);
  const exact = rules.save({ ...input, match: 'exact', url: endpoint + '?q=x', active: 1 });
  const before = Date.now();
  assert.equal((await send(port, endpoint + '?q=x')).status, 403);
  assert.ok(Date.now() - before >= 40);
  assert.equal(capture.snapshot().rows[0].mock, '失败');
  assert.equal((await send(port, endpoint + '?q=y')).status, 200);
  rules.remove(exact.id);
  rules.save({ ...saved, enabled: false });
  assert.equal((await send(port, endpoint)).text, 'original');
  assert.equal(count, 1);
  assert.equal((await send(direct, '/users')).status, 404);
  const local = rules.save({ ...input, url: '/users' });
  assert.equal((await send(direct, '/users')).status, 200);
  rules.save({ ...local, active: 1 });
  assert.equal((await send(direct, '/users')).status, 403);
  assert.equal((await send(direct, '/users', '{}')).status, 404);
  assert.equal((await send(direct, endpoint)).status, 400);
  assert.equal(count, 1);
  assert.equal(new MockRules(db, 'client').get(local.id).active, 1);
  assert.equal(new MockRules(db, 'central').list().length, 0);
  capture.stop(true);
  assert.equal(capture.active, true);
});

test('CONNECT forwards an opaque stream and records only counters', { timeout: 8000 }, async t => {
  const echo = net.createServer(socket => socket.pipe(socket));
  const target = await listen(echo);
  const capture = createProxyCapture();
  const port = await freePort();
  await capture.start({ port, bodies: true }, 3210);
  const client = net.createConnection(port, '127.0.0.1');
  t.after(() => { client.destroy(); capture.stop(); echo.close(); });
  const connect = net.connect;
  t.mock.method(net, 'connect', (p, address, cb) => connect(p === 8443 ? target : p, address, cb));
  await once(client, 'connect');
  client.write('CONNECT 127.0.0.1:8443 HTTP/1.1\r\nHost: 127.0.0.1:8443\r\n\r\n');
  assert.match(String((await once(client, 'data'))[0]), /200 Connection Established/);
  client.write('opaque-test');
  assert.equal(String((await once(client, 'data'))[0]), 'opaque-test');
  const result = capture.snapshot(1);
  assert.equal(result.selected.sent, 11);
  assert.equal(result.selected.received, 11);
  assert.doesNotMatch(JSON.stringify(result), /opaque-test/);
  capture.stop();
  await once(client, 'close');
});

test('mobile Wi-Fi mode accepts only the selected phone and excludes private destinations', async t => {
  const db = new (require('better-sqlite3'))(':memory:');
  const rules = new (require('../src/mock-rules').MockRules)(db, 'client');
  const capture = createProxyCapture(rules);
  const port = await freePort(), host = '192.168.1.5', client = '192.168.1.6';
  t.after(() => { capture.stop(); capture.stop(true); db.close(); });
  t.mock.method(os, 'networkInterfaces', () => ({ WLAN: [{ address: host }] }));
  await assert.rejects(capture.start({ port, host }, 3210), /手机/);
  await assert.rejects(capture.start({ port, host: '0.0.0.0', client }, 3210), /局域网/);
  // Simulate the two Wi-Fi endpoints without opening a port on the real LAN.
  const listen = http.Server.prototype.listen;
  let remote = '192.168.1.7';
  t.mock.method(http.Server.prototype, 'listen', function (options, cb) {
    assert.equal(options.host, host);
    this.prependListener('connection', socket => Object.defineProperty(socket, 'remoteAddress', { value: remote }));
    return listen.call(this, { ...options, host: '127.0.0.1' }, cb);
  });
  await capture.start({ port, host, client }, 3210);
  await assert.rejects(send(port, 'http://proxy.test/'));
  remote = client;
  assert.equal((await send(port, 'http://proxy.test/')).status, 200);
  assert.equal(capture.snapshot(1).selected.client, client);
  assert.equal((await send(port, 'http://127.0.0.1/')).status, 403);
  assert.equal((await send(port, 'http://192.168.1.1/')).status, 403);
  rules.save({ url: '/mobile', method: 'GET', enabled: true, scenarios: [{ name:'手机', body:{ mobile:true } }] });
  const direct = await freePort();
  await capture.start({ port:direct, host, client }, 3210, true);
  assert.equal((await send(direct, '/mobile')).text, '{"mobile":true}');
  remote = '192.168.1.7';
  await assert.rejects(send(direct, '/mobile'));
});
