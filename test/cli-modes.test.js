'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { ConfigStore } = require('../src/config-store');
const { WorkerConfigStore } = require('../src/worker-config-store');
const { createApp } = require('../src/server');
const packageInfo = require('../package.json');

const cli = path.join(__dirname, '..', 'bin', 'cli.js');

test('CLI exposes only central and worker startup modes and defaults to worker', () => {
  assert.equal(packageInfo.name, 'local-agent-assistant');
  assert.equal(packageInfo.bin['local-agent'], './bin/cli.js');
  const help = execFileSync(process.execPath, [cli, '--help'], { encoding: 'utf8' });
  assert.match(help, /local-agent central/);
  assert.match(help, /local-agent worker/);
  assert.doesNotMatch(help, /local-agent \[local\]/);

  const removedMode = spawnSync(process.execPath, [cli, 'local'], { encoding: 'utf8' });
  assert.equal(removedMode.status, 1);
  assert.match(removedMode.stderr, /local 模式已移除/);
});

test('server runtime accepts only central and worker modes', () => {
  assert.throws(() => createApp({ mode: 'local' }), /运行模式无效/);
});

test('CLI central connection flags select central while an ordinary restart keeps the saved choice', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-cli-connection-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const workerStore = new WorkerConfigStore(directory);
  const source = fs.readFileSync(cli, 'utf8').replace(/^#![^\n]*\n/, '');
  function run(args) {
    vm.runInNewContext(`(function () {\n${source}\n})();`, {
      require(id) {
        if (id === '../src') return { start: async () => {} };
        if (id === '../src/config-store') return { ConfigStore: class { constructor() { this.directory = directory; } } };
        return require(id);
      },
      process: { argv: [process.execPath, cli, 'worker', ...args], env: {}, exit(code) { throw new Error(`Unexpected CLI exit: ${code}`); } },
      console,
    });
    return workerStore.read();
  }
  assert.equal(run([]).connectionMode, 'direct');
  const central = run(['--central-url', 'http://127.0.0.1:3218', '--staff-id', 'staff-001']);
  assert.equal(central.connectionMode, 'central');
  assert.equal(central.centralUrl, 'http://127.0.0.1:3218');
  workerStore.write({ ...central, connectionMode: 'direct' });
  assert.equal(run([]).connectionMode, 'direct');
});

test('server runtime defaults to worker mode', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-default-worker-'));
  const app = createApp({ store: new ConfigStore(directory), listener: { client: null } });
  t.after(() => {
    app.terminal.close();
    app.automation.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  assert.equal(app.mode, 'worker');
  assert.equal(app.connectionMode, 'direct');
});
