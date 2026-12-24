'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runAgent, createStreamingOutputParser } = require('../src/agent-runner');

function fakeAgent(t, agent, source) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-output-'));
  const script = path.join(directory, 'fake-agent.js');
  fs.writeFileSync(script, `#!/usr/bin/env node\n${source}`);
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(directory, `${agent}.cmd`), 'SET "_prog=node"\r\n"%_prog%" "%dp0%\\fake-agent.js" %*\r\n');
  } else {
    fs.copyFileSync(script, path.join(directory, agent));
    fs.chmodSync(path.join(directory, agent), 0o755);
  }
  const originalPath = process.env.PATH;
  process.env.PATH = `${directory}${path.delimiter}${originalPath || ''}`;
  t.after(() => {
    process.env.PATH = originalPath;
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return { agent, prompt: 'test', cwd: directory, mcpContext: { directory }, timeoutMs: 15000, progressIntervalMs: 0 };
}

for (const agent of ['tddc', 'opencode', 'claude']) {
  test(`${agent}: image tool events exceeding 2 MB preserve the answer, session and progress`, async t => {
    const options = fakeAgent(t, agent, `
      const event = { type: 'tool_use', sessionID: 'image-session', part: { type: 'tool', callID: 'read-image', tool: 'read', state: {
        status: 'completed', input: { filePath: '/uploads/screenshot.png' },
        output: 'image result', attachments: [{ mime: 'image/png', url: 'data:image/png;base64,' + 'A'.repeat(3 * 1024 * 1024) }]
      } } };
      process.stdout.write(JSON.stringify(event) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'text', part: { type: 'text', text: '已读取图片，问题是按钮布局。' } }) + '\\n');
    `);
    const output = []; const progress = [];
    const result = await runAgent({ ...options, sessionId: 'image-session', onOutput: text => output.push(text), onProgress: (text, detail) => progress.push({ text, detail }) });
    assert.equal(result.output, '已读取图片，问题是按钮布局。');
    assert.equal(result.sessionId, 'image-session');
    assert.equal(output.join(''), result.output);
    assert.ok(progress.some(item => item.detail?.step?.tool === 'read' && item.detail.step.status === 'completed'));
    assert.doesNotMatch(JSON.stringify(progress), /data:image\/png|AAAA/);
  });
}

for (const [kind, source] of [
  ['plain text', "process.stdout.write('x'.repeat(4097));"],
  ['final answer', "process.stdout.write(JSON.stringify({type:'result',result:'x'.repeat(4097)}));"],
  ['streamed deltas', "for(let i=0;i<5;i++) process.stdout.write(JSON.stringify({type:'text-delta',delta:'x'.repeat(1024)})+'\\n');"],
]) {
  test(`${kind} still obeys the reply limit`, async t => {
    const options = fakeAgent(t, 'tddc', source);
    await assert.rejects(runAgent({ ...options, maxOutputBytes: 4096 }), error => error.code === 'AGENT_OUTPUT_LIMIT');
  });
}

test('stream and final result copies do not consume the reply budget twice', async t => {
  const options = fakeAgent(t, 'claude', `
    const text = 'x'.repeat(4096);
    process.stdout.write(JSON.stringify({type:'content_block_delta',delta:{type:'text_delta',text}})+'\\n');
    process.stdout.write(JSON.stringify({type:'result',result:text}));
  `);
  assert.equal((await runAgent({ ...options, maxOutputBytes: 4096 })).output.length, 4096);
});

test('unstructured replies preserve blank lines and split UTF-8 bytes', async t => {
  const text = '第一段\n\n第二段';
  const options = fakeAgent(t, 'tddc', `
    const bytes = Buffer.from(${JSON.stringify(text)});
    for (const byte of bytes) process.stdout.write(Buffer.from([byte]));
  `);
  assert.equal((await runAgent(options)).output, text);
});

test('tool events still obey an independent total transport limit', async t => {
  const options = fakeAgent(t, 'tddc', `
    for (let i=0;i<4;i++) process.stdout.write(JSON.stringify({type:'tool_use',part:{type:'tool',state:{output:'x'.repeat(4096)}}})+'\\n');
  `);
  await assert.rejects(runAgent({ ...options, maxTransportBytes: 8192 }), error => error.code === 'AGENT_TRANSPORT_LIMIT');
});

test('an oversized unfinished event is bounded before a newline arrives', async t => {
  const options = fakeAgent(t, 'tddc', "process.stdout.write('{'+ 'x'.repeat(8192));");
  await assert.rejects(runAgent({ ...options, maxEventBytes: 4096 }), error => error.code === 'AGENT_EVENT_LIMIT');
});

test('UTF-8 text and events survive byte boundaries and missing final newlines', () => {
  const output = [];
  const parser = createStreamingOutputParser(text => output.push(text));
  const bytes = Buffer.from(JSON.stringify({ type: 'text', text: '图片内容：正常。' }));
  for (const byte of bytes) parser.write(Buffer.from([byte]));
  parser.end();
  assert.equal(output.join(''), '图片内容：正常。');
});
