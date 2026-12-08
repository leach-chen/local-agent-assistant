'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { WorkerConfigStore } = require('../src/worker-config-store');

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-connection-default-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return new WorkerConfigStore(directory);
}

test('new and empty worker configurations default to direct and persist that choice', (t) => {
  const store = fixture(t);
  assert.equal(store.read().connectionMode, 'direct');
  fs.writeFileSync(store.file, '{}');
  assert.equal(store.read().connectionMode, 'direct');
  assert.equal(store.write(store.read()).connectionMode, 'direct');
  assert.equal(store.read().connectionMode, 'direct');
});

test('saved choices survive restarts even if connection settings are incomplete', (t) => {
  const store = fixture(t);
  for (const connectionMode of ['central', 'direct']) {
    store.write({ connectionMode });
    assert.equal(new WorkerConfigStore(store.directory).read().connectionMode, connectionMode);
  }
  store.write({ connectionMode: 'direct', centralUrl: 'http://127.0.0.1:3218', staffId: 'staff-001' });
  assert.equal(store.read().connectionMode, 'direct');
});

test('connection mode is explicit and central staff IDs do not configure direct access', (t) => {
  const store = fixture(t);
  for (const saved of [
    { centralUrl: 'http://127.0.0.1:3218', staffId: 'staff-001' },
    { centralUrl: 'http://127.0.0.1:3218' },
    { staffId: 'staff-001' },
  ]) {
    fs.writeFileSync(store.file, JSON.stringify(saved));
    assert.equal(store.read().connectionMode, 'direct');
    assert.equal(store.write(saved).connectionMode, 'direct');
    assert.equal(store.read().directStaffId, '');
  }
});
