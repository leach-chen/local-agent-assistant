'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { runCodexAppServer } = require('../src/codex-app-server');
const { createStreamingOutputParser, runAgent } = require('../src/agent-runner');

const fakeServer = `
if(process.argv.includes('exec')){process.stdout.write(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'旧版已完成'}})+'\\n');process.exit(0);}
const readline = require('node:readline');
const send = value => process.stdout.write(JSON.stringify(value)+'\\n');
const notify = (method, params) => send({method, params:{threadId:'thread-1',...params}});
let turnStarted = false;
readline.createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line); if(!m.method)return;
 if(m.method==='initialize')return send(process.env.TEST_SCENARIO==='old-server'?{id:m.id,error:{code:-32601,message:'Method not found'}}:{id:m.id,result:{}});
 if(m.method==='thread/start'||m.method==='thread/resume'){
  require('node:fs').writeFileSync('thread-options.json',JSON.stringify(m.params));
  return send({id:m.id,result:{thread:{id:'thread-1'}}});
 }
 if(m.method==='turn/start'){
  turnStarted=true;
  send({id:m.id,result:{turn:{id:'turn-1'}}});
  notify('turn/started',{turn:{id:'turn-1',status:'inProgress'}});
  notify('item/started',{turnId:'turn-1',item:{id:'file-1',type:'fileChange',status:'inProgress',changes:[{path:'app.js',kind:{type:'update'},diff:'PRIVATE_PATCH'}]}});
  notify('item/agentMessage/delta',{itemId:'answer',delta:'已有进度。'});
  if(process.env.TEST_SCENARIO==='finish')return notify('turn/completed',{turn:{id:'turn-1',status:'completed',items:[{id:'answer',type:'agentMessage',text:'已完成。'}]}});
  if(process.env.TEST_SCENARIO==='approval')send({id:'approval-1',method:'item/commandExecution/requestApproval',params:{threadId:'thread-1'}});
 }
 if(m.method==='turn/steer'){
  if(process.env.TEST_SCENARIO==='unsupported')return send({id:m.id,error:{code:-32601,message:'Method not found'}});
  if(process.env.TEST_SCENARIO==='completed-race'){
   notify('turn/completed',{turn:{id:'turn-1',status:'completed',items:[]}});
   return setTimeout(()=>send({id:m.id,error:{code:-32600,message:'No active turn'}}),20);
  }
  if(m.params.expectedTurnId!=='turn-1')throw new Error('wrong turn');
  send({id:m.id,result:{turnId:'turn-1'}});
  notify('item/completed',{turnId:'turn-1',item:{id:'file-1',type:'fileChange',status:'completed',changes:[{path:'app.js',kind:{type:'update'},diff:'PRIVATE_PATCH'}]}});
  notify('item/agentMessage/delta',{itemId:'answer',delta:m.params.input[0].text});
  setTimeout(()=>notify('turn/completed',{turn:{id:'turn-1',status:'completed',items:[]}}),20);
 }
});
`;

function fixture(t, scenario = '') {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-steer-'));
  const script = path.join(directory, 'app-server.cjs');
  fs.writeFileSync(script, '#!/usr/bin/env node\n' + fakeServer);
  const children = new Set();
  t.after(async () => {
    for (const child of children) {
      if (child.exitCode !== null || child.signalCode) continue;
      await new Promise(resolve => { child.once('close', resolve); child.kill(); });
    }
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return { command: process.execPath, args: [script], cwd: directory, prompt: '初始任务',
    env: { ...process.env, TEST_SCENARIO: scenario }, timeoutMs: 2000, maxOutputBytes: 1024 * 1024,
    registerChild: child => children.add(child), unregisterChild: child => children.delete(child),
    terminateChild: child => { child.kill(); return () => {}; },
  };
}

test('Codex steers the same process and active turn while preserving output and file progress', async t => {
  const options = fixture(t);
  const deltas = [], steps = [];
  let steered;
  const result = await runCodexAppServer({ ...options, autoApprovePermissions: true,
    traceParser: createStreamingOutputParser(null, (_text, detail) => { if (detail?.step) steps.push(detail.step); }),
    onOutput: delta => deltas.push(delta),
    onControl: control => { if (control) steered = control.steer({ text: '按钮改为蓝色', id: 'followup-1' }); },
  });
  assert.equal(await steered, true);
  assert.equal(result.sessionId, 'thread-1');
  assert.equal(result.output, '已有进度。按钮改为蓝色');
  assert.deepEqual(deltas, ['已有进度。', '按钮改为蓝色']);
  assert.deepEqual(steps.map(step => step.status), ['running', 'completed']);
  assert.equal(steps[1].files[0].path, 'app.js');
  assert.ok(!JSON.stringify(steps).includes('PRIVATE_PATCH'));
});

test('a completion racing steer returns false so unaccepted input can be queued once', async t => {
  const options = fixture(t, 'completed-race');
  let accepted;
  const result = await runCodexAppServer({ ...options, onControl: control => {
    if (control) accepted = control.steer({ text: '补充', id: 'followup-2' });
  } });
  assert.equal(await accepted, false);
  assert.equal(result.output, '已有进度。');
});

test('ordinary turns finish without waiting for a supplemental message and resume the given thread', async t => {
  const options = fixture(t, 'finish');
  const result = await runCodexAppServer({ ...options, sessionId: 'thread-1', readOnly: true });
  assert.equal(result.output, '已完成。');
  assert.equal(result.sessionId, 'thread-1');
  const config = JSON.parse(fs.readFileSync(path.join(options.cwd, 'thread-options.json')));
  assert.equal(config.threadId, 'thread-1');
  assert.equal(config.approvalPolicy, 'never');
  assert.equal(config.sandbox, 'read-only');
});

test('a silent app-server expires and manual cancellation still terminates its process', async t => {
  const controller = new AbortController();
  await assert.rejects(runCodexAppServer({ ...fixture(t), signal: controller.signal,
    onControl: control => { if (control) controller.abort(); },
  }), /任务已取消/);
  await assert.rejects(runCodexAppServer({ ...fixture(t), timeoutMs: 250 }), error => error.code === 'AGENT_TIMEOUT');
});

test('the runner selects app-server for online Codex and safely falls back for an unsupported server', async t => {
  const options = fixture(t);
  const script = options.args[0];
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(options.cwd, 'codex.cmd'), 'SET "_prog=node"\r\n"%_prog%" "%dp0%\\app-server.cjs" %*\r\n');
  } else {
    fs.copyFileSync(script, path.join(options.cwd, 'codex')); fs.chmodSync(path.join(options.cwd, 'codex'), 0o755);
  }
  const originalPath = process.env.PATH, originalScenario = process.env.TEST_SCENARIO;
  process.env.PATH = `${options.cwd}${path.delimiter}${originalPath || ''}`;
  t.after(() => { process.env.PATH = originalPath; if (originalScenario === undefined) delete process.env.TEST_SCENARIO; else process.env.TEST_SCENARIO = originalScenario; });
  process.env.TEST_SCENARIO = 'finish';
  const runnerOptions = { agent: 'codex', prompt: '初始任务', cwd: options.cwd, mcpContext: { directory: options.cwd }, timeoutMs: 3000, onControl() {} };
  assert.equal((await runAgent(runnerOptions)).output, '已完成。');
  process.env.TEST_SCENARIO = 'old-server';
  assert.equal((await runAgent(runnerOptions)).output, '旧版已完成');
});
