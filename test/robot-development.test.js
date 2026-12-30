'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { createApp } = require('./helpers/create-app');
const { ConfigStore } = require('../src/config-store');
const { AssistantHistory } = require('../src/assistant-history');

const edge = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
test('incoming robot plan appears in the open workspace without switching chats or losing the draft', {skip:!fs.existsSync(edge)}, async t=>{
  const f = await fixture(t);
  const browser = await require('playwright-core').chromium.launch({executablePath:edge,headless:true});
  try {
    const page = await browser.newPage();
    await page.goto('http://127.0.0.1:' + f.app.server.address().port);
    await page.waitForFunction(()=>assistantHistory.ready && assistantProjectsLoaded);
    const old = await page.evaluate(()=>activeAssistantChat().id);
    await page.locator('#assistant-input').fill('保留草稿');
    await f.send('在商城项目中新增登录验证');
    await page.locator('.assistant-conversation-row').filter({hasText:'新增登录验证'}).waitFor({timeout:10000});
    assert.equal(await page.evaluate(()=>activeAssistantChat().id),old);
    assert.equal(await page.locator('#assistant-input').inputValue(),'保留草稿');
    await f.idle();
  } finally {await browser.close();}
});

async function fixture(t, runner, steps = [{ title: '实现登录' }, { title: '验证登录' }]) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'robot-development-'));
  const outputs = [],
    notices = [],
    calls = [];
  const app = createApp({
    store: new ConfigStore(directory),
    responder: {
      replyMarkdown: async (_url, text) => outputs.push(text),
      notifyDevelopment: async (context, text) => notices.push({ context, text }),
    },
    agentRunner: async (opts) => {
      calls.push(opts);
      if (opts.systemPrompt?.includes('只读开发计划助手'))
        return {
          output: JSON.stringify({ title: '登录开发', steps: typeof steps === 'function' ? steps() : steps }),
        };
      if (runner) return runner(opts);
      opts.onProgress?.('更新文件：src/login.js', {
        step: {
          id: 'file',
          kind: 'file',
          title: '更新文件：src/login.js',
          status: 'completed',
          files: [{ path: 'src/login.js', action: 'update' }],
        },
      });
      return { output: '登录功能已实现并验证。\nPLAN_RESULT: passed' };
    },
  });
  app.automation.saveSettings({ enabled: true, agent: 'codex', enabledMcps: [], replyEnabled: true });
  let now = Date.now();
  app.robotDevelopment.now = () => now;
  clearInterval(app.robotDevelopment.timer);
  const history = new AssistantHistory(app.automation.db, 'client');
  const project = app.automation.saveAssistantProject({ name: '商城', directory });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const input = {
    source: 'dingtalk',
    robotCode: 'robot-one',
    senderStaffId: 'staff-one',
    sender: '用户',
    conversation: 'chat-one',
    conversationType: '1',
    sessionWebhook: 'https://oapi.dingtalk.com/robot/send?access_token=sample',
  };
  const send = async (text, extra = {}) =>
    (await app.handleMessage({ ...input, text, messageId: randomUUID(), ...extra })).result;
  const tick = async () => {
    now += 31000;
    await app.robotDevelopment.tick();
  };
  t.after(async () => {
    for (const task of app.assistantTasks.values()) task.controller.abort();
    app.robotDevelopment.close();
    app.terminal.close();
    app.server.closeAllConnections();
    await new Promise((resolve) => app.server.close(resolve));
    app.automation.close();
    await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });
  const idle = async () => {
    for (let n = 0; n < 100; n++) {
      if (
        !app.plans.live.size &&
        ![...app.assistantBackgroundTasks.items.values()].some((j) => j.status === 'running')
      )
        return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.fail('task did not finish');
  };
  return { app, directory, history, project, input, send, tick, idle, outputs, notices, calls };
}

test('robot retries a missing plan once before creating a single development conversation', async t => {
  let count = 0;
  const f = await fixture(t, null, () => ++count === 1 ? undefined : [{ title: '开发并验证登录页面' }]);
  await f.send('选择项目 商城');
  assert.match(await f.send('开发：开发一个登录页面'), /已创建需求卡片和开发会话/);
  await f.idle();
  assert.equal(count, 2);
  assert.equal(f.history.list().length, 1);
  assert.equal(f.calls.filter(o => !o.readOnly).length, 1);
});

test('robot reports an empty plan separately from the step limit without running code', async t => {
  const f = await fixture(t, null, []);
  await f.send('选择项目 商城');
  const reply = await f.send('开发：开发一个登录页面');
  assert.match(reply, /未返回可执行步骤/);
  assert.doesNotMatch(reply, /30 步/);
  assert.equal(f.calls.length, 2);
  assert.ok(f.calls.every(o => o.readOnly));
  assert.equal(f.history.list().length, 0);
});

test('robot only mentions the step limit for oversized plans', async t => {
  const f = await fixture(t, null, Array.from({ length: 31 }, (_, i) => ({ title: '步骤' + i })));
  await f.send('选择项目 商城');
  assert.match(await f.send('开发：开发一个登录页面'), /最多 30 步/);
  assert.equal(f.calls.length, 1);
  assert.equal(f.history.list().length, 0);
});

test('TDDC robot drafts a tool-free plan then starts normal project execution', async t => {
  const f = await fixture(t);
  f.app.automation.saveSettings({ agent: 'tddc', model: 'example/model', enabledMcps: [] });
  await f.send('选择项目 商城');
  assert.match(await f.send('开发：开发一个 HTML 登录页面，命名 test.html'), /已创建需求卡片和开发会话/);
  await f.idle();
  const [plan, ...steps] = f.calls;
  assert.equal(plan.agent, 'tddc');
  assert.equal(plan.model, 'example/model');
  assert.equal(plan.readOnly, true);
  assert.equal(plan.autoApprovePermissions, false);
  assert.deepEqual(plan.enabledMcps, []);
  assert.match(plan.prompt, /test\.html/);
  assert.equal(steps.length, 2);
  assert.ok(steps.every(step => step.agent === 'tddc' && !step.readOnly && step.cwd === f.directory));
  assert.equal(f.app.plans.get(f.history.list()[0].id).status, 'completed');
});

test('robot creates project task, reports final evidence once and leaves web tasks silent', async (t) => {
  const f = await fixture(t);
  const { app, send, tick, idle, history, project, notices, calls } = f;
  assert.match(await send('项目列表'), /1\. 商城/);
  assert.match(await send('选择项目 1'), /已选择 商城/);
  assert.match(await send('开发：新增登录功能'), /已创建需求卡片和开发会话/);
  await idle();
  const chat = history.list()[0];
  assert.equal(chat.projectId, project.id);
  assert.equal(calls.filter((c) => !c.systemPrompt?.includes('只读开发计划助手')).length, 2);
  assert.ok(calls.some((c) => c.cwd === f.directory && c.prompt.includes('新增登录功能')));
  await tick();
  assert.equal(notices.length, 1);
  assert.equal(notices[0].context.conversation, 'chat-one');
  assert.match(notices[0].text, /开发完成，等待验收/);
  assert.match(notices[0].text, /src\/login.js/);
  await tick();
  assert.equal(notices.length, 1);
  const webId = randomUUID();
  history.saveChat(webId, { title: '网页任务', projectId: project.id });
  const plan = app.plans.change(webId, {
    action: 'save',
    title: '网页',
    goal: '仅网页',
    steps: [{ title: '开发' }],
  });
  app.plans.change(webId, { action: 'run', revision: plan.revision });
  await idle();
  await tick();
  assert.equal(notices.length, 1);
  assert.match(await send('关闭任务通知'), /已关闭/);
  assert.match(await send('继续开发：增加重试按钮'), /已接续开发/);
  await idle();
  await tick();
  assert.equal(history.list().length, 2);
  assert.match(await send('查看详情'), /重试|登录/);
  await send('验收通过');
  assert.match(await send('查看进度'), /开发完成/);
  assert.match(await send('继续开发：加上加载状态'), /已接续开发/);
  await idle();
  const latest=app.plans.get(chat.id);
  const issue=require('../src/workbench-issues').readIssue(app.automation.db,'client',project.id,latest.issueId);
  assert.equal(issue.state,'待验收');
  assert.equal(issue.acceptedAt,undefined);
  assert.equal(issue.run.planId,latest.id);
});

test('robot takeover needs confirmation, is isolated per sender and cancels routes for deleted or moved chats', async (t) => {
  const { app, send, tick, idle, history, project, input, notices } = await fixture(t);
  const chatId = randomUUID();
  history.saveChat(chatId, { title: '网页开发', projectId: project.id });
  const p = app.plans.change(chatId, {
    action: 'save',
    title: '开发',
    goal: '继续网页需求',
    steps: [{ title: '修改' }],
  });
  app.plans.change(chatId, { action: 'run', revision: p.revision });
  await idle();
  await tick();
  assert.equal(notices.length, 0);
  await send('项目列表');
  await send('选择项目 1');
  await send('任务列表');
  assert.match(await send('接续任务 1'), /确认接续/);
  assert.equal(app.robotDevelopment.read('task:' + chatId), null);
  assert.match(await send('确认接续'), /已接续/);
  assert.match(await send('查看进度', { senderStaffId: 'staff-two' }), /项目列表/);
  await send('项目列表', { conversation: 'another-chat' });
  await send('选择项目 1', { conversation: 'another-chat' });
  await send('任务列表', { conversation: 'another-chat' });
  await send('接续任务 1', { conversation: 'another-chat' });
  assert.match(await send('确认接续', { conversation: 'another-chat' }), /另一个机器人会话/);
  await send('继续开发：补充错误提示');
  await idle();
  await tick();
  assert.equal(notices.length, 1);
  assert.equal(notices[0].context.senderStaffId, input.senderStaffId);
  history.saveChat(chatId, { projectId: '' });
  await tick();
  assert.equal(app.robotDevelopment.read('task:' + chatId), null);
  assert.match(await send('查看进度'), /选择任务/);
});

test('robot supplements the existing web execution without starting another agent', async (t) => {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const f = await fixture(t, async (opts) => {
    await gate;
    return { output: '任务完成' };
  });
  const { app, send, tick, idle, history, project, calls, notices } = f;
  const chatId = randomUUID();
  history.saveChat(chatId, { title: '普通会话', projectId: project.id });
  await app.robotDevelopment.invoke(
    '/api/assistant/chat',
    { chatId, projectId: project.id, text: '开发页面', requestId: randomUUID() },
    true
  );
  await send('项目列表');
  await send('选择项目 1');
  await send('任务列表');
  await send('接续任务 1');
  await send('确认接续');
  assert.match(await send('补充要求：加一个重试按钮'), /已排队|已提交/);
  assert.equal(app.assistantBackgroundTasks.get(chatId).followups.length, 1);
  assert.equal(app.assistantBackgroundTasks.get(chatId).status, 'running');
  release();
  await idle();
  await tick();
  assert.equal(calls.length, 2);
  assert.equal(history.list().length, 1);
  assert.match(notices[0].text, /任务完成/);
});

test('robot plan supplements pause and replan remaining work while preserving completed steps', async (t) => {
  let release;
  let entered;
  const gate = new Promise((resolve) => (release = resolve)),
    began = new Promise((resolve) => (entered = resolve));
  let executions = 0;
  const f = await fixture(t, async (opts) => {
    executions++;
    if (executions === 1) {
      entered();
      await gate;
    }
    return { output: '完成\nPLAN_RESULT: passed' };
  });
  const { app, send, tick, idle, history } = f;
  await send('项目列表');
  await send('选择项目 1');
  await send('开发：实现搜索');
  await began;
  assert.match(await send('补充要求：增加空状态'), /当前步骤结束后暂停/);
  release();
  await idle();
  const id = history.list()[0].id,
    first = app.plans.get(id).steps[0].id;
  assert.equal(app.plans.get(id).status, 'paused');
  assert.match(await send('继续开发'), /已接续开发/);
  await idle();
  await tick();
  assert.equal(app.plans.get(id).steps[0].id, first);
  assert.equal(app.plans.get(id).status, 'completed');
});

test('muted tasks and later web runs never inherit earlier robot notifications', async (t) => {
  const { app, send, idle, tick, notices, history } = await fixture(t);
  await send('项目列表');
  await send('选择项目 1');
  await send('开发：登录');
  await idle();
  await tick();
  const id = history.list()[0].id;
  assert.equal(notices.length, 1);
  await send('关闭任务通知');
  const current = app.plans.get(id);
  const next = app.plans.change(id, {
    action: 'save',
    replace: true,
    revision: current.revision,
    title: '网页新任务',
    goal: '仅网页',
    steps: [{ title: '修改' }],
  });
  app.plans.change(id, { action: 'run', revision: next.revision });
  await idle();
  await tick();
  assert.equal(notices.length, 1);
  await send('开启任务通知');
  const after = app.plans.get(id);
  const latest = app.plans.change(id, {
    action: 'save',
    replace: true,
    revision: after.revision,
    title: '又一个网页任务',
    goal: '仅网页',
    steps: [{ title: '验证' }],
  });
  app.plans.change(id, { action: 'run', revision: latest.revision });
  await idle();
  await tick();
  assert.equal(notices.length, 1);
  assert.equal(app.robotDevelopment.read('task:' + id).enabled, false);
});

test('robot receives and answers the exact pending interaction without crossing conversations', async (t) => {
  let app;
  const f = await fixture(t, async (opts) => {
    const { taskId, chatId } = opts.mcpContext.assistantInteraction;
    const pending = app.automation.createAssistantInteraction({
      taskId,
      chatId,
      title: '选择构建方式',
      message: '请选择',
      options: [
        { id: 'yes', label: '使用本地构建' },
        { id: 'no', label: '不构建' },
      ],
      expiresAt: new Date(Date.now() + 60000).toISOString(),
    });
    for (let n = 0; n < 200; n++) {
      if (app.automation.getAssistantInteraction(pending.id).status === 'answered')
        return { output: '完成\nPLAN_RESULT: passed' };
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    throw new Error('未收到确认');
  });
  app = f.app;
  await f.send('项目列表');
  await f.send('选择项目 1');
  await f.send('开发：构建');
  for (let n = 0; n < 100; n++) {
    if (app.automation.listAssistantInteractions({ status: 'pending' }).length) break;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  const result = await f.send('查看进度');
  assert.match(result, /选择确认/);
  assert.match(await f.send('选择确认 1 2', { conversation: 'wrong' }), /项目列表/);
  assert.match(await f.send('选择确认 1 2'), /不构建/);
  // The second plan step has its own interaction; stale indices must not answer it.
  for (let n = 0; n < 100; n++) {
    if (app.automation.listAssistantInteractions({ status: 'pending' }).length) break;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  assert.match(await f.send('选择确认 1 1'), /确认请求已变化/);
  await f.send('查看进度');
  await f.send('选择确认 1 1');
  await f.idle();
  await f.tick();
  assert.match(f.notices.at(-1).text, /开发完成/);
});

test('one robot launch gives one running reply and one copy of the requirement in chat', async t => {
  let finish;
  const gate = new Promise(resolve => { finish = resolve; });
  const f = await fixture(t, async () => {
    await gate;
    return { output: '页面已生成。\nPLAN_RESULT: passed' };
  }, [{ title: '创建 test.html 登录页面' }]);
  const goal = '开发一个 html 登录页面，命名 test.html，直接开发不要拆分成多步';
  const reply = await f.send('在商城项目中实现' + goal);
  try {
    assert.match(reply, /步骤 0\/1/);
    const [chat] = f.history.list();
    const plan = f.app.plans.get(chat.id);
    assert.equal(plan.goal, goal);
    assert.equal(f.history.getMessage(chat.id, plan.goalMessageId).text, '开发计划 · 登录开发\n\n' + goal);
    assert.equal(f.calls[0].prompt.split(goal).length, 2);
    await f.tick();
    await f.tick();
    assert.deepEqual(f.notices, []);
    assert.equal(f.outputs.length, 1);
    assert.match(f.outputs[0], /步骤 0\/1/);
  } finally {
    finish();
    await f.idle();
  }
  await f.tick();
  assert.equal(f.notices.length, 1);
  assert.match(f.notices[0].text, /开发完成/);
});

test('a review interrupts progress backoff, explains the next action and resumes once approved', async t => {
  let release, runs = 0;
  const gate = new Promise(resolve => { release = resolve; });
  let entered;
  const secondStep = new Promise(resolve => { entered = resolve; });
  const f = await fixture(t, async () => {
    if (++runs === 2) {
      entered();
      await gate;
      return { output: '请核对登录页布局。\nPLAN_RESULT: review' };
    }
    return { output: '验证完成。\nPLAN_RESULT: passed' };
  }, [{ title: '准备' }, { title: '实现登录' }, { title: '验证登录' }]);
  await f.send('在商城项目中开发登录页');
  await secondStep;
  const id = f.history.list()[0].id;
  assert.equal(f.app.plans.get(id).mode, 'auto');
  const robot = f.app.robotDevelopment;
  const notify = robot.notify;
  robot.notify = async () => { throw new Error('offline'); };
  await f.tick();
  assert.ok(robot.read('task:' + id).retryAfter > robot.now());
  release();
  await f.idle();
  assert.equal(f.app.plans.get(id).status, 'review');
  robot.notify = notify;
  await robot.tick();
  assert.equal(f.notices.length, 1);
  assert.match(f.notices[0].text, /第 2\/3 步待验收/);
  assert.match(f.notices[0].text, /确认步骤/);
  assert.match(f.notices[0].text, /核对登录页布局/);
  await f.tick();
  assert.equal(f.notices.length, 1);
  assert.equal(runs, 2);
  assert.match(await f.send('查看进度'), /确认步骤/);
  await f.send('确认步骤');
  await f.idle();
  await robot.tick();
  assert.equal(runs, 3);
  assert.match(f.notices.at(-1).text, /开发完成，等待验收/);
});

test('missing verdict stays pending and re-enabling notifications surfaces the blocked step', async t => {
  const f = await fixture(t, async () => ({ output: '未返回验收标记' }));
  await f.send('在商城项目中开发登录页');
  await f.idle();
  await f.send('关闭任务通知');
  await f.tick();
  assert.equal(f.notices.length, 0);
  assert.match(await f.send('开启任务通知'), /确认步骤/);
  assert.match(await f.send('确认步骤'), /验证登录/);
  await f.idle();
  await f.tick();
  assert.match(f.notices[0].text, /第 2\/2 步待验收/);
  assert.match(await f.send('确认步骤'), /开发完成，等待验收/);
});

test('notification failure retries without rerunning development and disabled execution pauses delivery', async (t) => {
  const f = await fixture(t);
  await f.send('项目列表');
  await f.send('选择项目 1');
  await f.send('开发：表单');
  await f.idle();
  const id = f.history.list()[0].id;
  const calls = f.calls.length,
    notify = f.app.robotDevelopment.notify;
  f.app.robotDevelopment.notify = async () => {
    throw new Error('network unavailable');
  };
  await f.tick();
  assert.match(f.app.robotDevelopment.read('task:' + id).lastError, /network/);
  f.app.robotDevelopment.notify = notify;
  f.app.automation.saveSettings({ enabled: false });
  await f.tick();
  await f.tick();
  assert.equal(f.notices.length, 0);
  f.app.automation.saveSettings({ enabled: true });
  await f.tick();
  assert.equal(f.notices.length, 1);
  assert.equal(f.calls.length, calls);
});

test('central mode relays only the originating worker notification and acknowledges retries', async (t) => {
  const centralDir = fs.mkdtempSync(path.join(os.tmpdir(), 'robot-dev-central-'));
  const workerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'robot-dev-worker-'));
  const replies = [],
    notices = [];
  const central = createApp({
    mode: 'central',
    store: new ConfigStore(centralDir),
    responder: {
      replyMarkdown: async (url, text) => replies.push(text),
      notifyDevelopment: async (context, text) => notices.push({ context, text }),
    },
  });
  central.automation.saveSettings({ enabled: true, replyEnabled: true });
  await new Promise((resolve) => central.server.listen(0, '127.0.0.1', resolve));
  const worker = createApp({
    store: new ConfigStore(workerDir),
    workerConfig: {
      deviceId: randomUUID(),
      name: '开发电脑',
      staffId: 'staff-one',
      connectionMode: 'central',
      centralUrl: 'ws://127.0.0.1:' + central.server.address().port,
    },
    agentRunner: async (opts) => ({
      output: opts.systemPrompt?.includes('只读开发计划助手')
        ? JSON.stringify({ title: '开发', steps: [{ title: '实现' }] })
        : '已完成\nPLAN_RESULT: passed',
    }),
  });
  worker.automation.saveSettings({ enabled: true, replyEnabled: true, agent: 'codex', enabledMcps: [] });
  worker.automation.saveAssistantProject({ name: '设备项目', directory: workerDir });
  await new Promise((resolve) => worker.server.listen(0, '127.0.0.1', resolve));
  clearInterval(worker.robotDevelopment.timer);
  let now = Date.now();
  worker.robotDevelopment.now = () => now;
  t.after(async () => {
    await worker.workerClient.stop();
    central.workerBroker.close();
    for (const app of [worker, central]) {
      app.robotDevelopment.close();
      app.terminal.close();
      app.server.closeAllConnections();
      await new Promise((resolve) => app.server.close(resolve));
      app.automation.close();
    }
    fs.rmSync(workerDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 });
    fs.rmSync(centralDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 });
  });
  const until = async (condition) => {
    for (let i = 0; i < 200; i++) {
      if (condition()) return;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    assert.fail('condition not reached');
  };
  await worker.workerClient.start();
  await until(() => central.workerBroker.listDevices().some((d) => d.online));
  const send = async (text) => {
    const before = replies.length;
    await central.handleMessage({
      source: 'dingtalk',
      robotCode: 'robot-central',
      senderStaffId: 'staff-one',
      sender: '用户',
      conversation: 'original-group',
      conversationType: '2',
      sessionWebhook: 'https://oapi.dingtalk.com/robot/send?access_token=sample',
      sessionWebhookExpiredTime: Date.now() + 60000,
      text,
    });
    await until(() => replies.length > before);
    return replies.at(-1);
  };
  assert.match(await send('项目列表'), /设备项目/);
  await send('选择项目 1');
  await send('开发：修复登录');
  await until(() => !worker.plans.live.size);
  now += 5000;
  await worker.robotDevelopment.tick();
  assert.equal(notices.length, 1);
  assert.equal(notices[0].context.conversation, 'original-group');
  assert.equal(notices[0].context.robotCode, 'robot-central');
  assert.match(notices[0].text, /开发完成/);
  const binding = JSON.parse(
    worker.automation.db.prepare("SELECT value FROM robot_development WHERE id LIKE 'task:%'").get().value
  );
  const relay = JSON.parse(
    central.automation.db.prepare('SELECT value FROM robot_development WHERE id=?').get(binding.relay.id).value
  );
  await worker.workerClient.notifyDevelopment(binding.relay, 'replay', relay.lastNotice);
  assert.equal(notices.length, 1);
  await worker.workerClient.notifyDevelopment(binding.relay, 'another update', 'another-development-notice');
  await worker.workerClient.notifyDevelopment(binding.relay, 'old replay', relay.lastNotice);
  assert.equal(notices.length, 2);
  await assert.rejects(
    worker.workerClient.notifyDevelopment(
      { ...binding.relay, token: 'wrong' },
      'wrong target',
      'invalid-token-notice'
    ),
    /不匹配/
  );
  assert.equal(notices.length, 2);
});
