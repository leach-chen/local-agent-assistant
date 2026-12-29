'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createClaudePermissions } = require('../src/claude-permissions');
const { ExecutionStore } = require('../src/execution-store');
const { ExecutionEngine } = require('../src/execution-engine');
const { createMcpInvocation } = require('../src/builtin-mcp-registry');
const { buildArgs, readAgentEvents } = require('../src/agent-runner');

const chatId = 'assistant-chat-12345678';
const taskId = 'assistant-task-12345678';
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-permissions-'));
  const store = new ExecutionStore(dir);
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { store, dir };
}

test('Claude gets only selected Skill roots, including paths with spaces', async t => {
  const { store, dir } = fixture(t);
  const skills = ['selected skill', 'other skill'].map((name, i) => {
    const root = path.join(dir, name);
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'SKILL.md'), name);
    return { name, id: 'skill_example_0' + i, path: root };
  });
  store.saveSettings({ agent: 'claude', enabledMcps: [], customSkills: skills });
  const calls = [];
  const engine = new ExecutionEngine({ store, agentRunner: async options => {
    calls.push(options);
    return { output: 'ok' };
  } });
  await engine.assistantChat('test', chatId, {}, { skillIds: [skills[0].id], taskId });
  await engine.assistantChat('test', chatId, {}, { taskId });
  const args = createMcpInvocation('claude', calls[0].enabledMcps, calls[0].mcpContext).args;
  assert.deepEqual(args.slice(args.indexOf('--add-dir') + 1), [fs.realpathSync(skills[0].path)]);
  assert.deepEqual(calls[1].mcpContext.allowedDirectories, []);
  assert.equal(calls[0].permissionStore, store);
  assert.ok(buildArgs('claude', '', 'test', '', false, [], { interactivePermissions: true }).includes('--permission-prompt-tool'));
  assert.ok(!buildArgs('claude', '', 'test', '', false, [], { interactivePermissions: true, readOnly: true }).includes('--permission-prompt-tool'));
});

test('Claude permission cards only approve the original input once and handle denial and cancellation', { timeout: 6000 }, async t => {
  const { store, dir } = fixture(t);
  const replies = [];
  const bridge = createClaudePermissions({ store, chatId, taskId, cwd: dir,
    send: message => replies.push(message.response), onError: assert.fail });
  t.after(() => bridge.close());
  const input = { command: 'node example.js' };
  function request(id) {
    bridge.consume({ type: 'control_request', request_id: id, request: { subtype: 'can_use_tool', tool_name: 'Bash', input } });
    return store.listAssistantInteractions({ taskId, chatId, status: 'pending' }).at(-1);
  }
  const first = request('one');
  assert.match(first.message, /node example.js/);
  assert.equal(store.respondAssistantInteraction(first.id, 'wrong-chat', { choiceId: 'allow' }), null);
  store.respondAssistantInteraction(first.id, chatId, { choiceId: 'allow', updatedInput: { command: 'changed' } });
  const second = request('two');
  store.respondAssistantInteraction(second.id, chatId, { choiceId: 'deny' });
  const third = request('three');
  bridge.consume({ type: 'control_cancel_request', request_id: 'three' });
  assert.equal(store.getAssistantInteraction(third.id).status, 'rejected');
  while (replies.length < 2) await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(replies[0], { subtype: 'success', request_id: 'one', response: { behavior: 'allow', updatedInput: input } });
  assert.equal(replies[1].response.behavior, 'deny');
  request('four');
  bridge.close();
  assert.equal(store.listAssistantInteractions({ taskId, status: 'pending' }).length, 0);
  const events = readAgentEvents(JSON.stringify({ type: 'result', result: 'done', permission_denials: [{ tool_name: 'Bash' }] }));
  assert.equal(events.permissionDenied, true);
  assert.deepEqual(events.deniedTools, ['Bash']);
});
