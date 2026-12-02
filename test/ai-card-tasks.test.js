'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { AiCardTaskRegistry } = require('../src/ai-card-tasks');

test('AI card cancellation received before central task binding is applied after binding', () => {
  const registry = new AiCardTaskRegistry();
  let cancelled = 0;
  registry.register({ outTrackId: 'card-task' });

  assert.ok(registry.cancel('card-task'));
  assert.equal(registry.bind('card-task', () => { cancelled += 1; }), true);
  assert.equal(cancelled, 1);
});

test('AI card task cancellation is idempotent and rejects unknown tasks', () => {
  const registry = new AiCardTaskRegistry();
  let cancelled = 0;
  registry.register({ outTrackId: 'card-task' }, () => { cancelled += 1; });

  assert.equal(registry.cancel('missing'), null);
  assert.ok(registry.cancel('card-task'));
  assert.equal(registry.cancel('card-task'), null);
  assert.equal(cancelled, 1);
});
