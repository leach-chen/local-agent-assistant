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

test('CLI advertises start and server, and rejects unknown startup commands', () => {
  assert.equal(packageInfo.name, 'local-agent-assistant');
  assert.equal(packageInfo.bin['local-agent'], './bin/cli.js');
  const help = execFileSync(process.execPath, [cli, '--help'], { encoding: 'utf8' });
  assert.match(help, /local-agent server/);
  assert.match(help, /local-agent start/);
  assert.match(help, /127\.0\.0\.1:3210/);
  assert.match(help, /0\.0\.0\.0:3218/);
  assert.doesNotMatch(help, /local-agent (central|worker)/);

  for (const command of ['local', 'worker', 'central', 'unknown-command']) {
    const invalid = spawnSync(process.execPath, [cli, command], { encoding: 'utf8' });
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /local-agent start.*local-agent server/);
  }
});

test('version queries print the installed version without starting a service or creating state', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-version-'));
  try {
    for (const flag of ['--version', '-v']) {
      const result = execFileSync(process.execPath, [cli, flag], { encoding: 'utf8', timeout: 5000, env: { ...process.env, LOCAL_AGENT_ASSISTANT_HOME: directory } });
      assert.equal(result.trim(), packageInfo.version);
      assert.deepEqual(fs.readdirSync(directory), []);
    }
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('startup commands choose matching runtime modes, ports, hosts and credential profiles', () => {
  const source = fs.readFileSync(cli, 'utf8').replace(/^#![^\n]*\n/, '');
  function optionsFor(args, env = {}) {
    let options;
    vm.runInNewContext(`(function () {\n${source}\n})();`, {
      require(id) {
        if (id === '../src') return { start: async value => { options = value; } };
        if (id === '../src/config-store') return { ConfigStore: class {
          constructor(directory, { profile }) { this.directory = directory || '/isolated-test'; this.profile = profile; }
        } };
        if (id === '../src/worker-config-store') return { WorkerConfigStore: class {
          read() { return { connectionMode: 'direct' }; }
          write(value) { return value; }
        } };
        return require(id);
      },
      process: { argv: [process.execPath, cli, ...args], env, exit(code) { throw new Error(`Unexpected exit: ${code}`); } },
      console,
    });
    return options;
  }
  for (const args of [[], ['start']]) {
    const options = optionsFor(args);
    assert.equal(options.mode, 'worker');
    assert.equal(options.port, 3210);
    assert.equal(options.host, '127.0.0.1');
    assert.equal(options.store.profile, 'client');
  }
  const server = optionsFor(['server']);
  assert.equal(server.mode, 'central');
  assert.equal(server.port, 3218);
  assert.equal(server.host, '0.0.0.0');
  assert.equal(server.store.profile, 'central');
  const environment = optionsFor(['server'], { PORT: '4500', HOST: '127.0.0.1' });
  assert.equal(environment.port, 4500);
  const custom = optionsFor(['server', '--port', '4567', '--host', '127.0.0.1', '--data-dir', '/chosen-data'], { PORT: '4500' });
  assert.equal(custom.port, 4567);
  assert.equal(custom.host, '127.0.0.1');
  assert.equal(custom.store.directory, '/chosen-data');
  assert.equal(optionsFor(['--port', '4568']).port, 4568);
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
      process: { argv: [process.execPath, cli, 'start', ...args], env: {}, exit(code) { throw new Error(`Unexpected CLI exit: ${code}`); } },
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
