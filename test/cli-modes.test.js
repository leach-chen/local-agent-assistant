'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ConfigStore } = require('../src/config-store');
const { createApp } = require('../src/server');

const cli = path.join(__dirname, '..', 'bin', 'cli.js');

test('CLI exposes only central and worker startup modes and defaults to worker', () => {
  const help = execFileSync(process.execPath, [cli, '--help'], { encoding: 'utf8' });
  assert.match(help, /dingrobot central/);
  assert.match(help, /dingrobot worker/);
  assert.doesNotMatch(help, /dingrobot \[local\]/);

  const removedMode = spawnSync(process.execPath, [cli, 'local'], { encoding: 'utf8' });
  assert.equal(removedMode.status, 1);
  assert.match(removedMode.stderr, /local 模式已移除/);
});

test('server runtime accepts only central and worker modes', () => {
  assert.throws(() => createApp({ mode: 'local' }), /运行模式无效/);
});

test('server runtime defaults to worker mode', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dingrobot-default-worker-'));
  const app = createApp({ store: new ConfigStore(directory), listener: { client: null } });
  t.after(() => {
    app.terminal.close();
    app.automation.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  assert.equal(app.mode, 'worker');
  assert.equal(app.connectionMode, 'central');
});
