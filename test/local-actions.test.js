'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { ExecutionEngine } = require('../src/execution-engine');
const { normalizeLocalAction } = require('../src/local-actions');
const { normalizeRule, normalizeWorkflow } = require('../src/project-mcp');

test('system information is available and the removed time capability is rejected', async () => {
  const engine = new ExecutionEngine({ store: {} });
  const result = await engine.runLocalAction({ capability: 'system.info' });
  assert.match(result, /操作系统：/);
  assert.match(result, new RegExp(process.version.replaceAll('.', '\\.')));
  assert.throws(() => normalizeLocalAction({ capability: 'system.time' }), /有效的内置本地能力/);
});

test('Git status reads a configured repository without modifying it', async (t) => {
  try { execFileSync('git', ['--version'], { stdio: 'ignore' }); }
  catch { t.skip('Git is not installed'); return; }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-git-status-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  execFileSync('git', ['init', directory], { stdio: 'ignore' });
  fs.writeFileSync(path.join(directory, 'pending.txt'), 'pending');

  const engine = new ExecutionEngine({ store: {} });
  const result = await engine.runLocalAction({ capability: 'git.status', directory });
  assert.match(result, /^## /m);
  assert.match(result, /\?\? pending\.txt/);
  assert.equal(fs.readFileSync(path.join(directory, 'pending.txt'), 'utf8'), 'pending');
  assert.throws(() => normalizeLocalAction({ capability: 'git.status', directory: 'relative-path' }), /绝对仓库目录/);
});

test('project MCP can create default-disabled rules and workflows with built-in local actions', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-local-action-config-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const rule = normalizeRule({ name: 'Git 概况', triggers: ['查看仓库'], action: { type: 'local', capability: 'git.status', directory } }, {});
  const workflow = normalizeWorkflow({ name: '环境信息', steps: [{ type: 'local', capability: 'system.info' }] });
  assert.equal(rule.enabled, false);
  assert.deepEqual(rule.action, { type: 'local', capability: 'git.status', directory: fs.realpathSync(directory) });
  assert.deepEqual(workflow.steps, [{ type: 'local', capability: 'system.info' }]);
  assert.throws(() => normalizeWorkflow({ name: '旧时间动作', steps: [{ type: 'local', capability: 'system.time' }] }), /有效的内置本地能力/);
});
