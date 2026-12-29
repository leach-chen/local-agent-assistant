'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DingTalkResponder, MAX_AI_CARD_CONTENT_BYTES, isAiCardErrorResult } = require('../src/dingtalk-responder');
const { createMessageProcessor } = require('../src/message-processor');
const { MessageHub } = require('../src/message-hub');
const { AiCardTaskRegistry } = require('../src/ai-card-tasks');
const { ExecutionEngine } = require('../src/execution-engine');

test('development notifications use proactive Markdown APIs and stay bound to the original robot', async () => {
  const requests=[];
  const responder=new DingTalkResponder({fetchImpl:async(url,options)=>{
    requests.push({url,body:JSON.parse(options.body)});
    return {ok:true,status:200,json:async()=>({})};
  }});
  responder.getAccessToken=async()=>({accessToken:'sample',clientId:'robot-one'});
  await responder.notifyDevelopment({robotCode:'robot-one',conversationType:'1',senderStaffId:'staff-one',conversation:'private'},'完成');
  await responder.notifyDevelopment({robotCode:'robot-one',conversationType:'2',senderStaffId:'staff-one',conversation:'group-one'},'失败');
  assert.match(requests[0].url,/oToMessages\/batchSend$/);
  assert.deepEqual(requests[0].body.userIds,['staff-one']);
  assert.equal(requests[0].body.msgKey,'sampleMarkdown');
  assert.equal(JSON.parse(requests[1].body.msgParam).text,'失败');
  assert.equal(requests[1].body.openConversationId,'group-one');
  await assert.rejects(()=>responder.notifyDevelopment({robotCode:'another',conversationType:'1',senderStaffId:'staff-one'},'跨机器人'),/身份已变更/);
  assert.equal(requests.length,2);
});

test('undelivered development notices fall back only to a matching live DingTalk session', async () => {
  let now = 100;
  const sessions = new (require('../src/dingtalk-sessions').DingTalkSessions)({ now: () => now });
  const context = { robotCode: 'robot-one', conversationType: '1', senderStaffId: 'staff-one', conversation: 'private' };
  const webhook = 'https://oapi.dingtalk.com/robot/send?access_token=test';
  sessions.remember({ ...context, sessionWebhook: webhook, sessionWebhookExpiredTime: 200 });
  const delivered = [];
  const responder = new DingTalkResponder({ sessions, fetchImpl: async (url, options) => {
    if (String(url) === webhook) {
      delivered.push(JSON.parse(options.body).markdown.text);
      return { ok: true, json: async () => ({ errcode: 0 }) };
    }
    return { ok: true, json: async () => ({ invalidStaffIdList: ['staff-one'] }) };
  } });
  responder.getAccessToken = async () => ({ clientId: context.robotCode, accessToken: 'test' });
  await responder.notifyDevelopment(context, '待验收');
  await assert.rejects(responder.notifyDevelopment({ ...context, senderStaffId: 'someone-else' }, 'other'), /未送达/);
  await assert.rejects(responder.notifyDevelopment({ ...context, robotCode: 'changed' }, 'other'), /身份已变更/);
  now = 201;
  await assert.rejects(responder.notifyDevelopment(context, 'expired'), /未送达/);
  assert.deepEqual(delivered, ['待验收']);
});

test('DingTalk responder posts text to the validated session webhook', async () => {
  let request;
  const responder = new DingTalkResponder({
    fetchImpl: async (url, options) => {
      request = { url: String(url), options };
      return { ok: true, status: 200, json: async () => ({ errcode: 0, errmsg: 'ok' }) };
    },
  });

  await responder.reply('https://oapi.dingtalk.com/robot/send?access_token=private-token', '执行完成');

  assert.match(request.url, /^https:\/\/oapi\.dingtalk\.com\/robot\/send\?/);
  assert.equal(request.options.method, 'POST');
  assert.deepEqual(JSON.parse(request.options.body), {
    msgtype: 'text',
    text: { content: '执行完成' },
  });
  assert.equal(request.options.redirect, 'error');
});

test('DingTalk responder posts Markdown with a title to render formatted execution results', async () => {
  let request;
  const responder = new DingTalkResponder({
    fetchImpl: async (url, options) => {
      request = { url: String(url), options };
      return { ok: true, status: 200, json: async () => ({ errcode: 0, errmsg: 'ok' }) };
    },
  });

  await responder.replyMarkdown(
    'https://oapi.dingtalk.com/robot/send?access_token=private-token',
    '**执行结果**\n\n| 项目 | 值 |\n|---|---|\n| 状态 | 成功 |',
  );

  assert.deepEqual(JSON.parse(request.options.body), {
    msgtype: 'markdown',
    markdown: {
      title: '机器人执行结果',
      text: '**执行结果**\n\n| 项目 | 值 |\n|---|---|\n| 状态 | 成功 |',
    },
  });
});

test('DingTalk responder rejects untrusted endpoints before sending', async () => {
  let sent = false;
  const responder = new DingTalkResponder({
    fetchImpl: async () => { sent = true; },
  });

  await assert.rejects(
    responder.reply('http://127.0.0.1/robot/send', 'test'),
    /不符合安全校验/,
  );
  assert.equal(sent, false);
});

test('DingTalk responder accepts the official API host for a DingTalk session URL', async () => {
  let sentUrl;
  const responder = new DingTalkResponder({
    fetchImpl: async (url) => {
      sentUrl = String(url);
      return { ok: true, status: 200, json: async () => ({ errcode: 0 }) };
    },
  });

  await responder.reply('https://api.dingtalk.com/robot/send?access_token=private-token', '已完成');

  assert.match(sentUrl, /^https:\/\/api\.dingtalk\.com\/robot\/send\?/);
});

test('DingTalk responder rejects credentials and non-standard ports in session URLs', async () => {
  const responder = new DingTalkResponder({ fetchImpl: async () => ({ ok: true, json: async () => ({ errcode: 0 }) }) });

  await assert.rejects(
    responder.reply('https://user:pass@oapi.dingtalk.com/robot/send', 'test'),
    /不符合安全校验/,
  );
  await assert.rejects(
    responder.reply('https://oapi.dingtalk.com:8443/robot/send', 'test'),
    /不符合安全校验/,
  );
});

test('DingTalk responder uploads a local image and sends a native group image message', async () => {
  const requests = [];
  const responder = new DingTalkResponder({
    getCredentials: () => ({ clientId: 'ding-app', clientSecret: 'secret' }),
    fetchImpl: async (url, options) => {
      requests.push({ url: String(url), options });
      if (String(url).endsWith('/v1.0/oauth2/accessToken')) {
        return { ok: true, status: 200, json: async () => ({ accessToken: 'access-token', expireIn: 7200 }) };
      }
      if (String(url).includes('/media/upload?')) {
        assert.ok(options.body instanceof FormData);
        return { ok: true, status: 200, json: async () => ({ errcode: 0, media_id: '@media-image' }) };
      }
      return { ok: true, status: 200, json: async () => ({ processQueryKey: 'message-1' }) };
    },
  });

  await responder.replyImages({
    conversationType: '2', conversation: 'cid-group', robotCode: 'ding-robot', senderStaffId: 'staff-1',
  }, [{ filename: 'screen.png', mimeType: 'image/png', bytes: Buffer.from('image') }]);

  assert.equal(requests.length, 3);
  assert.match(requests[1].url, /^https:\/\/oapi\.dingtalk\.com\/media\/upload\?/);
  assert.equal(requests[2].url, 'https://api.dingtalk.com/v1.0/robot/groupMessages/send');
  assert.deepEqual(JSON.parse(requests[2].options.body), {
    robotCode: 'ding-robot',
    msgKey: 'sampleImageMsg',
    msgParam: JSON.stringify({ photoURL: '@media-image' }),
    openConversationId: 'cid-group',
  });
});

test('DingTalk responder sends native one-to-one images to the original staff ID', async () => {
  const requests = [];
  const responder = new DingTalkResponder({
    getCredentials: () => ({ clientId: 'ding-app', clientSecret: 'secret' }),
    fetchImpl: async (url, options) => {
      requests.push({ url: String(url), options });
      if (String(url).endsWith('/v1.0/oauth2/accessToken')) return { ok: true, status: 200, json: async () => ({ accessToken: 'token' }) };
      if (String(url).includes('/media/upload?')) return { ok: true, status: 200, json: async () => ({ errcode: 0, media_id: '@media-private' }) };
      return { ok: true, status: 200, json: async () => ({ processQueryKey: 'message-2' }) };
    },
  });

  await responder.replyImages({ conversationType: '1', senderStaffId: 'staff-2' }, [
    { filename: 'screen.jpg', mimeType: 'image/jpeg', bytes: Buffer.from('image') },
  ]);

  assert.equal(requests[2].url, 'https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend');
  assert.deepEqual(JSON.parse(requests[2].options.body), {
    robotCode: 'ding-app',
    msgKey: 'sampleImageMsg',
    msgParam: JSON.stringify({ photoURL: '@media-private' }),
    userIds: ['staff-2'],
  });
});

test('DingTalk responder creates a group AI card and finalizes the same card', async () => {
  const requests = [];
  const responder = new DingTalkResponder({
    getCredentials: () => ({ clientId: 'ding-app', clientSecret: 'secret' }),
    fetchImpl: async (url, options) => {
      requests.push({ url: String(url), options });
      if (String(url).endsWith('/v1.0/oauth2/accessToken')) {
        return { ok: true, status: 200, json: async () => ({ accessToken: 'card-token', expireIn: 7200 }) };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    },
  });

  const card = await responder.createAiCard({
    conversationType: '2', conversation: 'cid-card-group', robotCode: 'ding-robot', senderStaffId: 'staff-1',
  }, { templateId: 'template-ai-1', contentKey: 'content' });
  const update = await responder.updateAiCard(card, '最终回答');

  assert.equal(requests[1].url, 'https://api.dingtalk.com/v1.0/card/instances/createAndDeliver');
  const createBody = JSON.parse(requests[1].options.body);
  assert.equal(createBody.cardTemplateId, 'template-ai-1');
  assert.equal(createBody.outTrackId, card.outTrackId);
  assert.equal(createBody.userIdType, 1);
  assert.equal(createBody.openSpaceId, 'dtv1.card//IM_GROUP.cid-card-group');
  assert.deepEqual(createBody.cardData.cardParamMap, { content: '正在处理中，请稍候…' });
  assert.deepEqual(createBody.imGroupOpenSpaceModel, { supportForward: false });
  assert.deepEqual(createBody.imRobotOpenSpaceModel, { supportForward: false });
  assert.deepEqual(createBody.imGroupOpenDeliverModel, { robotCode: 'ding-robot' });
  assert.equal(requests[2].url, 'https://api.dingtalk.com/v1.0/card/streaming');
  const updateBody = JSON.parse(requests[2].options.body);
  assert.equal(updateBody.outTrackId, card.outTrackId);
  assert.equal(updateBody.content, '最终回答');
  assert.equal(updateBody.isFull, true);
  assert.equal(updateBody.isFinalize, true);
  assert.equal(update.truncated, false);
});

test('DingTalk responder uses template-card delivery for direct messages', async () => {
  const requests = [];
  const responder = new DingTalkResponder({
    getCredentials: () => ({ clientId: 'ding-app', clientSecret: 'secret' }),
    fetchImpl: async (url, options) => {
      requests.push({ url: String(url), options });
      if (String(url).endsWith('/v1.0/oauth2/accessToken')) {
        return { ok: true, status: 200, json: async () => ({ accessToken: 'card-token', expireIn: 7200 }) };
      }
      return { ok: true, status: 200, json: async () => ({ result: { deliverResults: [{ success: true }] } }) };
    },
  });

  await responder.createAiCard({ conversationType: '1', senderStaffId: 'staff-1' }, {
    templateId: 'template-ai-1', contentKey: 'content',
  });

  const createRequest = requests[1];
  assert.equal(createRequest.url, 'https://api.dingtalk.com/v1.0/card/instances/createAndDeliver');
  const body = JSON.parse(createRequest.options.body);
  assert.equal(body.openSpaceId, 'dtv1.card//IM_ROBOT.staff-1');
  assert.deepEqual(body.imRobotOpenDeliverModel, { spaceType: 'IM_ROBOT', robotCode: 'ding-app' });
  assert.deepEqual(body.imRobotOpenSpaceModel, { supportForward: false });
  assert.deepEqual(body.cardData.cardParamMap, { content: '正在处理中，请稍候…' });
});

test('DingTalk responder surfaces per-target card delivery failures', async () => {
  const responder = new DingTalkResponder({
    getCredentials: () => ({ clientId: 'ding-app', clientSecret: 'secret' }),
    fetchImpl: async (url) => {
      if (String(url).endsWith('/v1.0/oauth2/accessToken')) {
        return { ok: true, status: 200, json: async () => ({ accessToken: 'card-token', expireIn: 7200 }) };
      }
      return { ok: true, status: 200, json: async () => ({ result: { deliverResults: [{
        spaceType: 'IM_ROBOT', spaceId: 'staff-1', success: false, errorMsg: 'template.invalid',
      }] } }) };
    },
  });

  await assert.rejects(responder.createAiCard({
    conversationType: '1', senderStaffId: 'staff-1',
  }, { templateId: 'template-ai-1' }), /IM_ROBOT\(staff-1\)：template\.invalid/);
});

test('DingTalk AI card content stays within the streaming API byte limit', async () => {
  let updateBody;
  const responder = new DingTalkResponder({
    getCredentials: () => ({ clientId: 'ding-app', clientSecret: 'secret' }),
    fetchImpl: async (url, options) => {
      if (String(url).endsWith('/v1.0/oauth2/accessToken')) {
        return { ok: true, status: 200, json: async () => ({ accessToken: 'card-token' }) };
      }
      updateBody = JSON.parse(options.body);
      return { ok: true, status: 200, json: async () => ({}) };
    },
  });

  const result = await responder.updateAiCard({ outTrackId: 'track-1', contentKey: 'content' }, '中文内容'.repeat(500));

  assert.equal(result.truncated, true);
  assert.ok(Buffer.byteLength(updateBody.content) <= MAX_AI_CARD_CONTENT_BYTES);
  assert.match(updateBody.content, /完整结果将另行发送/);
});

test('failed rules send readable final card content and retain the execution failure', async () => {
  const frames = [];
  const responder = new DingTalkResponder({ fetchImpl: async (url, options) => {
    assert.match(String(url), /card\/streaming$/);
    frames.push(JSON.parse(options.body));
    return { ok: true, status: 200, json: async () => ({}) };
  } });
  responder.getAccessToken = async () => ({ accessToken: 'test' });
  responder.createAiCard = async () => ({ outTrackId: 'failed-rule', contentKey: 'content' });
  const settings = { enabled: true, replyEnabled: true, allowedStaffIds: ['staff'], aiCardEnabled: true, aiCardTemplateId: 'template' };
  const rule = { enabled: true, name: '启动测试程序', matchMode: 'exact', triggers: ['启动'], action: { type: 'command' } };
  const engine = new ExecutionEngine({ responder, store: { getSettings: () => settings, list: () => [rule] } });
  engine.runCustomCommand = async () => { throw new Error('后台命令启动后立即退出（退出码 1）'); };
  const processMessage = createMessageProcessor({ hub: new MessageHub(), executionEngine: engine, responder, getAiCardOptions: () => settings });
  const result = await processMessage({ source: 'dingtalk', senderStaffId: 'staff', text: '启动', sessionWebhook: 'https://oapi.dingtalk.com/robot/send' });
  assert.equal(result.executionStatus, 'failed');
  assert.equal(result.replyStatus, 'sent');
  assert.equal(frames.length, 2);
  assert.equal(frames[1].isFinalize, true);
  assert.equal(frames[1].isError, false);
  assert.match(frames[1].content, /本机执行失败：规则「启动测试程序」/);
  assert.match(frames[1].content, /退出码 1/);
  await responder.updateAiCard({ outTrackId: 'empty-error' }, '  ', { isError: true });
  assert.match(frames.at(-1).content, /执行失败/);
});

test('cancelled AI card tasks finalize as completed instead of failed', () => {
  assert.equal(isAiCardErrorResult('任务已取消。'), false);
  assert.equal(isAiCardErrorResult('本机执行失败：工具调用失败'), true);
});

test('message processor records inbound messages without automatically replying', () => {
  const hub = new MessageHub();
  let replyCalled = false;
  const processMessage = createMessageProcessor({
    hub,
    sessions: { remember() {} },
    responder: { async reply() { replyCalled = true; } },
  });

  const message = processMessage({
    text: '请检查任务',
    source: 'dingtalk',
    sessionWebhook: 'https://oapi.dingtalk.com/robot/send?access_token=hidden',
  });

  assert.equal(message, hub.list()[0]);
  assert.equal(message.replyStatus, 'not-applicable');
  assert.match(message.result, /未启用自动回复/);
  assert.equal(replyCalled, false);
  assert.equal(JSON.stringify(hub.list()).includes('hidden'), false);
});

test('message processor shows a processing state instead of a disabled warning while execution is pending', async () => {
  const hub = new MessageHub();
  let completeExecution;
  const processMessage = createMessageProcessor({
    hub,
    executionEngine: {
      process: () => new Promise((resolve) => { completeExecution = resolve; }),
    },
  });

  const completed = processMessage({ text: '请处理', source: 'dingtalk', senderStaffId: 'staff-1' });
  const message = hub.list()[0];
  assert.equal(message.executionStatus, 'running');
  assert.equal(message.result, '消息已收到，正在匹配本地规则或调用智能体。');

  completeExecution('执行完成');
  await completed;
  assert.equal(message.result, '执行完成');
  assert.equal(message.executionStatus, 'completed');
});

test('message processor delivers the processing AI card before starting execution', async () => {
  const hub = new MessageHub();
  const calls = [];
  const input = {
    text: '请分析', source: 'dingtalk', senderStaffId: 'staff-1', conversationType: '1',
    sessionWebhook: 'https://oapi.dingtalk.com/robot/send?access_token=hidden',
  };
  const processMessage = createMessageProcessor({
    hub,
    responder: {
      async createAiCard() { calls.push('card'); return { outTrackId: 'track-1', contentKey: 'content' }; },
      async updateAiCard(_card, content, options) {
        calls.push('first-frame');
        assert.equal(content, '正在处理中');
        assert.deepEqual(options, { isFinalize: false, isError: false });
      },
    },
    getAiCardOptions: () => ({
      aiCardEnabled: true, replyEnabled: true, aiCardTemplateId: 'template-1', aiCardContentKey: 'content',
    }),
    executionEngine: {
      async process(received) {
        calls.push('execute');
        assert.equal(received.aiCard.outTrackId, 'track-1');
        return '执行完成';
      },
    },
  });

  await processMessage(input);

  assert.deepEqual(calls, ['card', 'first-frame', 'execute']);
  assert.equal(hub.list()[0].result, '执行完成');
});

test('cancelling an active direct AI card aborts its execution signal', async () => {
  const aiCardTasks = new AiCardTaskRegistry();
  let executionSignal;
  const processMessage = createMessageProcessor({
    hub: new MessageHub(),
    aiCardTasks,
    responder: {
      async createAiCard() { return { outTrackId: 'cancel-active-card', contentKey: 'content' }; },
      async updateAiCard() {},
    },
    getAiCardOptions: () => ({ aiCardEnabled: true, replyEnabled: true, aiCardTemplateId: 'template-1' }),
    executionEngine: {
      process(_input, options) {
        executionSignal = options.signal;
        return new Promise((resolve) => options.signal.addEventListener('abort', () => resolve('任务已取消。'), { once: true }));
      },
    },
  });

  const processing = processMessage({ text: '请处理', source: 'dingtalk', senderStaffId: 'staff-1' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(executionSignal?.aborted, false);
  assert.ok(aiCardTasks.cancel('cancel-active-card'));
  const message = await processing;

  assert.equal(executionSignal.aborted, true);
  assert.equal(message.result, '任务已取消。');
});

test('message processor finalizes the AI card when central dispatch cannot select an executor', async () => {
  const hub = new MessageHub();
  const updates = [];
  const processMessage = createMessageProcessor({
    hub,
    responder: {
      async createAiCard() { return { outTrackId: 'undispatched-card', contentKey: 'content' }; },
      async updateAiCard(...args) { updates.push(args); },
    },
    getAiCardOptions: () => ({ aiCardEnabled: true, replyEnabled: true, aiCardTemplateId: 'template-1' }),
    executionEngine: {},
    dispatchMessage: async (_input, message) => {
      message.result = '未派发：工号匹配到多台在线设备。';
      return { dispatched: false, reason: 'multiple-devices' };
    },
  });

  const message = await processMessage({
    text: '请处理', source: 'dingtalk', senderStaffId: 'staff-1', conversationType: '1',
  });

  assert.equal(updates.length, 2);
  assert.equal(updates[0][1], '正在处理中');
  assert.equal(updates[0][2].isFinalize, false);
  assert.equal(updates[1][1], '未派发：工号匹配到多台在线设备。');
  assert.equal(updates[1][2].isFinalize, true);
  assert.equal(updates[1][2].isError, true);
  assert.equal(message.executionStatus, 'completed');
  assert.equal(message.replyStatus, 'sent');
});

test('direct reply status records the actual card or Markdown delivery result', async (t) => {
  for (const scenario of [
    { name: 'card success', card: true, status: 'sent' },
    { name: 'Markdown success', card: false, status: 'sent' },
    { name: 'card fallback success', card: true, cardError: true, status: 'sent' },
    { name: 'both deliveries fail', card: true, cardError: true, markdownError: true, status: 'failed' },
    { name: 'Markdown failure', card: false, markdownError: true, status: 'failed' },
    { name: 'card reports access denied', card: true, denied: true, status: 'sent' },
  ]) await t.test(scenario.name, async () => {
    const hub = new MessageHub();
    const settings = { enabled: true, replyEnabled: true, allowedStaffIds: ['staff-1'], aiCardEnabled: scenario.card, aiCardTemplateId: 'template-1' };
    const responder = {
      async createAiCard() { return { outTrackId: 'test-card', contentKey: 'content' }; },
      async updateAiCard(_card, _content, options) {
        if (options.isFinalize && scenario.cardError) throw new Error('card failed');
        return { truncated: false };
      },
      async replyMarkdown() { if (scenario.markdownError) throw new Error('markdown failed'); },
    };
    const engine = new ExecutionEngine({
      responder,
      store: {
        getSettings: () => settings,
        list: () => [{ enabled: true, name: 'reply', matchMode: 'exact', triggers: ['你好'], action: { type: 'reply', text: '你好。' } }],
      },
    });
    const processor = createMessageProcessor({ hub, executionEngine: engine, responder, getAiCardOptions: () => settings });
    const result = await processor({ text: '你好', source: 'dingtalk', senderStaffId: scenario.denied ? 'denied' : 'staff-1', sessionWebhook: 'https://oapi.dingtalk.com/robot/send?access_token=test' });
    assert.equal(result.executionStatus, 'completed');
    assert.equal(result.replyStatus, scenario.status);
    assert.equal(hub.getActiveTaskCount(), 0);
    if (scenario.status === 'failed') assert.ok(result.replyError);
    else assert.equal(result.replyError, '');
  });
});

test('central dispatched tasks retain their running status and cancellation registry until broker completion', async () => {
  const hub = new MessageHub();
  const registry = new AiCardTaskRegistry();
  const processor = createMessageProcessor({
    hub, aiCardTasks: registry, executionEngine: {},
    responder: { async createAiCard() { return { outTrackId: 'running-card' }; }, async updateAiCard() {} },
    getAiCardOptions: () => ({ replyEnabled: true, aiCardEnabled: true, aiCardTemplateId: 'template' }),
    dispatchMessage: () => ({ dispatched: true, taskId: 'worker-task' }),
  });
  const message = await processor({ text: '工作', source: 'dingtalk' });
  assert.equal(message.executionStatus, 'running');
  assert.equal(hub.getActiveTaskCount(), 1);
  assert.ok(registry.cancel('running-card'));
});
