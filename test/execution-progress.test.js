'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createStreamingOutputParser } = require('../src/agent-runner');
const { describeToolCall, publicStep } = require('../src/execution-progress');

const context = { knowledgeBases: [{ path: 'D:\\Projects\\订单服务', name: '订单服务' }, { path: '/Users/test/docs', name: '业务文档' }], skills: [{ path: 'D:\\skills\\review\\SKILL.md', name: '代码审查' }] };

test('knowledge attribution matches actual tool paths on Windows and macOS, avoiding sibling directory false positives', () => {
  assert.match(describeToolCall('read', { filePath: 'D:\\Projects\\订单服务\\OrderService.java', offset: 120 }, context).title, /读取知识库：订单服务.*OrderService.java.*120/);
  assert.match(describeToolCall('grep', { path: '/Users/test/docs' }, context).title, /检索知识库：业务文档/);
  assert.equal(describeToolCall('read', { path: '/Users/test/docs-other/private.md' }, context).source, undefined);
  assert.equal(describeToolCall('read', { path: 'D:\\Projects\\订单服务-other\\a.js' }, context).source, undefined);
  assert.equal(describeToolCall('read', { filePath: 'OrderService.java', cwd: 'D:\\Projects\\订单服务' }, context).source, '订单服务');
  const command = describeToolCall('shell_command', { command: "Get-Content 'D:\\Projects\\订单服务\\OrderService.java'", token: 'SECRET_TOKEN' }, context);
  assert.match(command.title, /订单服务.*OrderService.java/); assert.ok(!JSON.stringify(command).includes('SECRET_TOKEN'));
  assert.match(describeToolCall('read', { filePath: 'D:\\skills\\review\\SKILL.md' }, context).title, /读取 Skill 说明：代码审查/);
  assert.match(describeToolCall('Skill', { skill: 'log-analysis', args: 'SECRET' }, context).title, /使用 Skill：log-analysis/);
});

test('Codex preserves the lifecycle of actual command and MCP calls without emitting command arguments or reasoning', () => {
  const events = []; const parser = createStreamingOutputParser(() => {}, (text, detail) => events.push(detail.step), context);
  const send = event => parser.write(Buffer.from(JSON.stringify(event) + '\n'));
  send({ type: 'item.started', item: { type: 'command_execution', id: 'c1', command: "rg 'password=SECRET' 'D:\\Projects\\订单服务'", status: 'in_progress' } });
  send({ type: 'item.completed', item: { type: 'command_execution', id: 'c1', exit_code: 1, status: 'completed' } });
  send({ type: 'item.started', item: { type: 'mcp_tool_call', id: 'm1', tool: 'read_file', arguments: { path: '/Users/test/docs/design.md', authorization: 'SECRET' } } });
  send({ type: 'item.completed', item: { type: 'mcp_tool_call', id: 'm1', tool: 'read_file', status: 'completed' } });
  parser.end();
  assert.deepEqual(events.map(step => [step.id, step.status]), [['c1', 'running'], ['c1', 'failed'], ['m1', 'running'], ['m1', 'completed']]);
  assert.match(events[0].title, /检索知识库：订单服务/); assert.match(events[2].title, /业务文档.*design.md/);
  assert.equal(events[0].startedAt, events[1].startedAt); assert.ok(events[1].finishedAt);
  assert.ok(!JSON.stringify(events).includes('SECRET'));
});

test('Claude waits for tool results rather than marking an argument stream as completed', () => {
  const steps = []; const parser = createStreamingOutputParser(() => {}, (text, detail) => { if (detail?.step) steps.push(detail.step); }, context);
  const send = event => parser.write(Buffer.from(JSON.stringify({ type: 'stream_event', event }) + '\n'));
  send({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'claude-read', name: 'Read', input: {} } });
  send({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"file_path":"/Users/test/docs/design.md"}' } });
  send({ type: 'content_block_stop', index: 0 });
  assert.ok(steps.every(step => step.status === 'running'));
  parser.write(Buffer.from(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'claude-read', content: 'SECRET BODY' }] } }) + '\n'));
  assert.equal(steps.at(-1).status, 'completed'); assert.match(steps.at(-1).title, /业务文档/);
  assert.ok(!JSON.stringify(steps).includes('SECRET BODY'));
});

test('OpenCode and TDDC tool parts retain IDs and failure status, including multibyte stream boundaries', () => {
  for (const agent of ['opencode', 'tddc']) {
    const steps = []; const parser = createStreamingOutputParser(() => {}, (text, detail) => steps.push(detail.step), context);
    const start = Buffer.from(JSON.stringify({ type: 'tool_use', part: { type: 'tool', callID: `${agent}-1`, tool: 'read', state: { status: 'running', input: { filePath: 'D:\\Projects\\订单服务\\OrderService.java' } } } }) + '\n');
    for (const byte of start) parser.write(Buffer.from([byte]));
    parser.write(Buffer.from(JSON.stringify({ type: 'tool_use', part: { type: 'tool', callID: `${agent}-1`, tool: 'read', state: { status: 'error', error: 'password=SECRET' } } }) + '\n')); parser.end();
    assert.deepEqual(steps.map(step => step.status), ['running', 'failed']); assert.match(steps[0].title, /订单服务/);
    assert.equal(steps[0].id, steps[1].id); assert.ok(!JSON.stringify(steps).includes('SECRET'));
  }
});

test('public execution steps only contain bounded display metadata', () => {
  const step = publicStep({ id: 'tool', kind: 'read', title: '读取文档', status: 'completed', arguments: { secret: 'SECRET' }, result: 'PRIVATE', startedAt: 1, finishedAt: 2 });
  assert.ok(!JSON.stringify(step).includes('SECRET')); assert.ok(!JSON.stringify(step).includes('PRIVATE'));
  assert.equal(publicStep({ arguments: 'not an event' }), null);
});

test('Codex exposes every changed file and retains paths when a completion event omits the changes', () => {
  const steps = []; const parser = createStreamingOutputParser(() => {}, (_text, detail) => steps.push(detail.step), { cwd: '/sample/project' });
  parser.write(JSON.stringify({ type: 'item.started', item: { type: 'file_change', id: 'patch-1', changes: [
    { path: 'src/new.ts', kind: 'add', diff: 'PRIVATE DIFF' }, { path: 'web/app.js', kind: 'update' }, { path: 'old.txt', kind: 'delete' },
  ] } }) + '\n');
  parser.write(JSON.stringify({ type: 'item.completed', item: { type: 'file_change', id: 'patch-1', status: 'completed' } }) + '\n'); parser.end();
  assert.equal(steps[0].kind, 'file');
  assert.deepEqual(steps[1].files.map(file => [file.path, file.action]), [
    ['/sample/project/src/new.ts', 'add'], ['/sample/project/web/app.js', 'update'], ['/sample/project/old.txt', 'delete'],
  ]);
  assert.equal(steps[1].status, 'completed');
  assert.deepEqual(publicStep(steps[1]).files, steps[1].files);
  assert.ok(!JSON.stringify(steps).includes('PRIVATE DIFF'));
});

test('Claude edits and patch calls expose paths without exposing file contents or patch bodies', () => {
  const edit = describeToolCall('Edit', { file_path: 'src/app.ts', old_string: 'PRIVATE OLD', new_string: 'PRIVATE NEW' }, { cwd: 'D:\\project' });
  assert.deepEqual(edit.files, [{ path: 'D:\\project\\src\\app.ts', line: 1, action: 'update' }]);
  const patch = describeToolCall('apply_patch', '*** Begin Patch\n*** Update File: web/app.js\n@@\n-PRIVATE\n+OTHER\n*** Add File: src/new.ts\n+PRIVATE\n*** End Patch', { cwd: '/sample' });
  assert.deepEqual(patch.files.map(file => file.path), ['/sample/web/app.js', '/sample/src/new.ts']);
  assert.ok(!JSON.stringify([edit, patch]).includes('PRIVATE'));
});
