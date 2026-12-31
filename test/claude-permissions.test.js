'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createClaudePermissions, hasClaudePermissions, clearClaudePermissions } = require('../src/claude-permissions');
const { ExecutionStore } = require('../src/execution-store');
const { ExecutionEngine } = require('../src/execution-engine');
const { createMcpInvocation } = require('../src/builtin-mcp-registry');
const { buildArgs, readAgentEvents } = require('../src/agent-runner');
test('scheduled Claude keeps existing MCP approvals and only adds web tools outside read-only mode',()=>{
  const extra=['--allowedTools','mcp__test__read'];
  for(const readOnly of [false,true]){
    const args=buildArgs('claude','','test','',false,extra,{scheduled:true,readOnly,autoApprovePermissions:true});
    assert.equal(args.filter(a=>a==='--permission-mode').length,1);
    assert.equal(args[args.indexOf('--permission-mode')+1],'dontAsk');
    assert.equal(args.filter(a=>a==='--allowedTools').length,1);
    assert.equal(args[args.indexOf('--allowedTools')+1],extra[1]+(readOnly?'':',WebFetch,WebSearch'));
  }
});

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
  assert.ok(calls[0].permissionScope);
  assert.deepEqual(calls[0].permissionScope, calls[1].permissionScope);
  await engine.assistantChat('test', chatId, { robotRequest: true }, { taskId });
  assert.equal(calls[2].permissionScope, null);
  assert.ok(buildArgs('claude', '', 'test', '', false, [], { interactivePermissions: true }).includes('--permission-prompt-tool'));
  assert.ok(!buildArgs('claude', '', 'test', '', false, [], { interactivePermissions: true, readOnly: true }).includes('--permission-prompt-tool'));
});

test('Claude permission cards only approve the original input once and handle denial and cancellation', { timeout: 6000 }, async t => {
  const { store, dir } = fixture(t);
  const replies = [];
  const bridge = createClaudePermissions({ store, chatId, taskId, cwd: dir, scope: 'test',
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
  assert.equal(hasClaudePermissions(store, chatId), false);
  request('four');
  bridge.close();
  assert.equal(store.listAssistantInteractions({ taskId, status: 'pending' }).length, 0);
  const events = readAgentEvents(JSON.stringify({ type: 'result', result: 'done', permission_denials: [{ tool_name: 'Bash' }] }));
  assert.equal(events.permissionDenied, true);
  assert.deepEqual(events.deniedTools, ['Bash']);
});

function sessionFixture(t) {
  const { store, dir } = fixture(t);
  const cwd = path.join(dir, 'project');
  fs.mkdirSync(cwd);
  let sequence = 0;
  async function turn(tool, input, choice, overrides = {}) {
    const context = { store, chatId, taskId: taskId + ++sequence, cwd, projectDirectory: cwd, scope: 'profile', ...overrides };
    let resolveAnswer;
    const answer = new Promise(resolve => { resolveAnswer = resolve; });
    const bridge = createClaudePermissions({ ...context, send: message => resolveAnswer(message.response.response), onError: assert.fail });
    try {
      bridge.consume({ type: 'control_request', request_id: 'req', request: { subtype: 'can_use_tool', tool_name: tool, input } });
      const [card] = store.listAssistantInteractions({ taskId: context.taskId, status: 'pending' });
      if (choice === 'prompt') { assert.ok(card); return card; }
      if (choice) {
        assert.ok(card?.options.some(option => option.id === choice));
        store.respondAssistantInteraction(card.id, context.chatId, { choiceId: choice });
      } else assert.equal(card, undefined);
      assert.deepEqual(await answer, { behavior: 'allow', updatedInput: input });
      return card;
    } finally { bridge.close(); }
  }
  return { store, dir, cwd, turn };
}

test('Claude remembers exact Bash only for the same conversation, scope, cwd and parameters until revoked', { timeout: 6000 }, async t => {
  const { store, dir, turn } = sessionFixture(t);
  const input = { command: 'cp report.html report-copy.html && echo done', timeout: 5000 };
  await turn('Bash', input, 'allow-session');
  assert.ok(hasClaudePermissions(store, chatId));
  await turn('Bash', { timeout: 5000, command: input.command, description: 'another turn' });
  await turn('Bash', { ...input, command: input.command + ' && echo extra' }, 'prompt');
  await turn('Bash', { ...input, timeout: 10000 }, 'prompt');
  for (const overrides of [{ chatId: chatId + '2' }, { cwd: dir }, { scope: 'profile-2' }, { scope: null }]) {
    await turn('Bash', input, 'prompt', overrides);
  }
  for (const [tool, args] of [['Bash', { ...input, dangerouslyDisableSandbox: true }], ['mcp__other', input]]) {
    const card = await turn(tool, args, 'prompt');
    assert.deepEqual(card.options.map(item => item.id), ['allow', 'deny']);
  }
  clearClaudePermissions(store, chatId);
  await turn('Bash', input, 'prompt');
});

test('Claude file grants distinguish tool, immediate project directory, linked paths and external files', { timeout: 6000 }, async t => {
  const { store, dir, cwd, turn } = sessionFixture(t);
  fs.mkdirSync(path.join(cwd, 'sub'));
  const outside = path.join(dir, 'external.txt');
  fs.writeFileSync(outside, 'external');
  fs.linkSync(outside, path.join(cwd, 'linked.txt'));
  const file = name => ({ file_path: path.join(cwd, name) });
  await turn('Read', file('a.md'), 'allow-session');
  await turn('Read', file('b.md'));
  await turn('Edit', file('a.md'), 'prompt');
  for (const name of ['sub/a.md', '.env', 'linked.txt', 'secret.key']) await turn('Read', file(name), 'prompt');
  await turn('Read', file('a.md'), 'prompt', { projectDirectory: '' });
  const external = { file_path: path.join(dir, 'other.txt') };
  await turn('Read', external, 'allow-session');
  await turn('Read', external);
  await turn('Read', { file_path: outside }, 'prompt');
  new ExecutionEngine({ store }).resetAssistantChat(chatId);
  assert.equal(hasClaudePermissions(store, chatId), false);
  await turn('Read', file('a.md'), 'prompt');
});
