'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { ConfigStore } = require('../src/config-store');
const { createApp } = require('./helpers/create-app');
const { UpdateChecker, compareVersions, readLatestVersion } = require('../src/update-checker');

test('npm versions are compared using semantic version precedence', () => {
  assert.equal(compareVersions('1.2.4', '1.2.3'), 1);
  assert.equal(compareVersions('1.2.3', '1.2.3'), 0);
  assert.equal(compareVersions('1.2.3-beta.2', '1.2.3-beta.10'), -1);
  assert.equal(compareVersions('1.2.3', '1.2.3-rc.1'), 1);
  assert.equal(compareVersions('latest', '1.2.3'), null);
});

test('update checker reports newer, current, and unpublished package states', async () => {
  const newer = new UpdateChecker({
    name: 'sample-agent',
    version: '1.0.0',
    readVersion: async (name) => {
      assert.equal(name, 'sample-agent');
      return '1.1.0';
    },
  });
  assert.equal((await newer.check()).updateAvailable, true);

  const unpublished = new UpdateChecker({
    name: 'not-published-yet',
    version: '0.1.0',
    readVersion: async () => { throw Object.assign(new Error('npm error code E404'), { stderr: 'E404' }); },
  });
  assert.equal((await unpublished.check()).state, 'unpublished');
});

test('latest version lookup queries the official registry directly, including scoped packages', async () => {
  let calls = 0;
  const fetchImpl = async (url, options) => {
    calls++;
    assert.equal(url, 'https://registry.npmjs.org/%40company%2Fsample-agent/latest');
    assert.equal(options.headers.accept, 'application/json');
    assert.ok(options.signal instanceof AbortSignal);
    return Response.json({ version: '1.2.3' });
  };
  assert.equal(await readLatestVersion('@company/sample-agent', { fetchImpl }), '1.2.3');
  await assert.rejects(readLatestVersion('sample;whoami', { fetchImpl }), /包名称无效/);
  assert.equal(calls, 1);
});

test('registry connection and temporary server failures retry once, without retrying missing packages', async () => {
  for (const first of [() => { throw new TypeError('fetch failed'); }, () => new Response('', { status: 503 })]) {
    let calls = 0;
    const version = await readLatestVersion('sample-agent', { fetchImpl: async () => ++calls === 1 ? first() : Response.json({ version: '1.2.3' }) });
    assert.equal(version, '1.2.3');
    assert.equal(calls, 2);
  }
  let calls = 0;
  await assert.rejects(readLatestVersion('sample-agent', { fetchImpl: async () => {
    calls++;
    return new Response('', { status: 404 });
  } }), error => error.status === 404);
  assert.equal(calls, 1);
});

test('a registry response that stalls while reading its body times out and retries', async t => {
  const server = http.createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.write('{"version":');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  let calls = 0;
  await assert.rejects(readLatestVersion('sample-agent', {
    timeoutMs: 80,
    fetchImpl: (_url, options) => { calls++; return fetch(`http://127.0.0.1:${server.address().port}`, options); },
  }), error => error.code === 'UPDATE_TIMEOUT');
  assert.equal(calls, 2);
});

test('invalid or oversized registry metadata is rejected', async () => {
  for (const data of ['not-json', '{"version":"latest"}', ' '.repeat(17 * 1024)]) {
    let calls = 0;
    await assert.rejects(readLatestVersion('sample-agent', { fetchImpl: async () => { calls++; return new Response(data); } }), /无效|过大/);
    assert.equal(calls, 1);
  }
});

test('manual checks retry cached errors immediately and automatic failures expire after thirty seconds', async () => {
  let now = 1000;
  let calls = 0;
  const checker = new UpdateChecker({ name: 'sample-agent', version: '1.0.0', now: () => now, readVersion: async () => {
    if (++calls === 1) throw new Error('connection failed');
    return '1.1.0';
  } });
  assert.equal((await checker.check()).state, 'error');
  assert.equal((await checker.check()).state, 'error');
  assert.equal(calls, 1);
  assert.equal((await checker.check({ force: true })).state, 'ready');
  assert.equal(calls, 2);
  now += 31_000;
  await checker.check();
  assert.equal(calls, 2, 'successful checks retain the six-hour cache');

  const failures = new UpdateChecker({ name: 'sample-agent', version: '1.0.0', now: () => now, readVersion: async () => { throw new Error(`failure-${++calls}`); } });
  await failures.check();
  now += 31_000;
  await failures.check();
  assert.equal(calls, 4, 'failed checks do not remain cached for six hours');
});

test('concurrent automatic and manual checks share one registry request', async () => {
  let resolve;
  let calls = 0;
  const checker = new UpdateChecker({ name: 'sample-agent', version: '1.0.0', readVersion: () => {
    calls++;
    return new Promise(done => { resolve = done; });
  } });
  const automatic = checker.check();
  const manual = checker.check({ force: true });
  resolve('1.0.1');
  assert.deepEqual(await automatic, await manual);
  assert.equal(calls, 1);
});

test('update status endpoint returns cached version state and package name', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-update-'));
  const store = new ConfigStore(directory);
  let forceCheck = false;
  const app = createApp({
    store,
    listener: { client: null, async start() {}, async stop() {} },
    updateChecker: {
      async check({ force }) {
        forceCheck = force;
        return { state: 'ready', currentVersion: '0.1.0', latestVersion: '0.2.0', updateAvailable: true };
      },
    },
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve) => app.server.close(resolve));
    app.terminal.close();
    app.automation.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const response = await fetch(`http://127.0.0.1:${app.server.address().port}/api/update-status?refresh=1`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    state: 'ready', currentVersion: '0.1.0', latestVersion: '0.2.0', updateAvailable: true,
    packageName: 'local-agent-assistant',
  });
  assert.equal(forceCheck, true);
});
