'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ConfigStore } = require('../src/config-store');
const { createApp } = require('./helpers/create-app');
const { UpdateChecker, compareVersions } = require('../src/update-checker');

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

test('latest version lookup uses the official npm registry', async () => {
  const { readLatestVersion } = require('../src/update-checker');
  const execFileImpl = (command, args, options, callback) => {
    assert.equal(command, process.platform === 'win32' ? 'npm.cmd' : 'npm');
    assert.deepEqual(args, ['view', '@company/sample-agent@latest', 'version', '--json', '--registry=https://registry.npmjs.org/']);
    assert.equal(options.timeout, 10000);
    callback(null, { stdout: '"1.2.3"', stderr: '' });
    return {};
  };
  assert.equal(await readLatestVersion('@company/sample-agent', execFileImpl), '1.2.3');
  await assert.rejects(readLatestVersion('sample;whoami', execFileImpl), /包名称无效/);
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
