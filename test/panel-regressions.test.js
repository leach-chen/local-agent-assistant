'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ExecutionStore } = require('../src/execution-store');
const { ExecutionEngine } = require('../src/execution-engine');
const { createMcpInvocation } = require('../src/builtin-mcp-registry');
const { buildArgs } = require('../src/agent-runner');
const { createMcpToolRuntime } = require('../src/mcp-tool-runtime');
const { ConfigStore } = require('../src/config-store');
const { createApp } = require('./helpers/create-app');
const executable = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/chromium'].find(file => fs.existsSync(file));

test('analysis and writing never resume or replace any native chat session', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-sessions-'));
  const store = new ExecutionStore(directory); t.after(() => { store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  store.saveSettings({ agent: 'claude', enabledMcps: [] });
  const calls = [];
  const engine = new ExecutionEngine({ store, agentRunner: async options => { calls.push(options); return { output: 'ok', sessionId: options.sessionId || `native-${calls.length}` }; } });
  await engine.assistantChat('项目 A', 'assistant-chat-aaaaaaaa');
  await engine.textAnalysis('日志 A');
  await engine.markdownWriting('文档 B');
  await engine.textAnalysis('日志 C');
  await engine.assistantChat('项目 B', 'assistant-chat-bbbbbbbb');
  await engine.assistantChat('继续 A', 'assistant-chat-aaaaaaaa');
  await engine.assistantChat('继续 B', 'assistant-chat-bbbbbbbb');
  assert.deepEqual(calls.map(call => call.sessionId), ['', '', '', '', '', 'native-1', 'native-5']);
  assert.equal(calls[1].mcpContext.toolScope, 'analysis');
  assert.equal(calls[2].mcpContext.toolScope, 'writing');
});

test('noninteractive MCP permissions include only active namespaces and scoped Claude uses dedicated tools', () => {
  const context = { directory: os.tmpdir(), toolScope: 'writing', allowedDirectories: ['C:/work/one', 'C:/work/two'], markdownWriting: { type: 'http', url: 'http://127.0.0.1:1234/mcp' }, assistantInteraction: { chatId: 'md-ai-12345678', taskId: 'panel-task-12345678' }, customMcps: [{ id: 'inactive', enabled: false, command: 'node' }] };
  const ids = ['__markdown_writing', '__assistant_interaction'];
  const claude = createMcpInvocation('claude', ids, context);
  assert.equal(claude.args.filter(value => value === '--allowedTools').length, 1);
  const allowed = claude.args[claude.args.indexOf('--allowedTools') + 1];
  assert.match(allowed, /mcp____markdown_writing__read_document/); assert.match(allowed, /mcp____markdown_writing__update_document/);
  assert.match(allowed, /mcp____assistant_interaction__local_agent_request_user_confirmation/); assert.doesNotMatch(allowed, /inactive|playwright|__\*/);
  assert.equal(claude.args[claude.args.indexOf('--tools') + 1], '');
  assert.deepEqual(claude.args.slice(claude.args.indexOf('--add-dir') + 1), context.allowedDirectories);
  const readonly = buildArgs('claude', '', 'review', '', false, [], { readOnly: true, autoApprovePermissions: true });
  assert.equal(readonly[readonly.indexOf('--permission-mode') + 1], 'dontAsk');
  for (const agent of ['opencode', 'tddc']) {
    const config = JSON.parse(createMcpInvocation(agent, ['local-agent', ...ids], context).env.OPENCODE_CONFIG_CONTENT);
    assert.deepEqual(config.permission, { 'local-agent_*': 'allow', '__assistant_interaction_*': 'allow', '__markdown_writing_*': 'allow' });
    assert.equal(Object.hasOwn(config.permission, '*'), false);
  }
  assert.notEqual(buildArgs('tddc', '', 'first')[3], buildArgs('tddc', '', 'second')[3]);
});

async function browserFixture(t, agentRunner) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-regression-ui-'));
  const root = path.join(directory, 'files'); fs.mkdirSync(root);
  const app = createApp({ store: new ConfigStore(path.join(directory, 'state')), localDirectoryPicker: async () => root, listener: { client: null, async start() {}, async stop() {} }, agentRunner });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const browser = await require('playwright-core').chromium.launch({ headless: true, executablePath: executable });
  t.after(async () => { for (const task of app.assistantTasks.values()) task.controller.abort(); await browser.close(); app.terminal.close(); await app.workerClient?.stop(); app.workerBroker?.close(); app.server.closeAllConnections(); await new Promise(resolve => app.server.close(resolve)); app.automation.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const page = await browser.newPage({ viewport: { width: 1500, height: 1000 } });
  return { app, page, root, base: `http://127.0.0.1:${app.server.address().port}` };
}

test('Markdown tables scroll inside both previews and tool sidebars collapse independently', { skip: !executable, timeout: 60000 }, async t => {
  const { app, page, root, base } = await browserFixture(t, async () => ({ output: 'unused' }));
  page.setDefaultTimeout(6000);
  const content = ['|字段'.repeat(26)+'|', '|---'.repeat(26)+'|', '|值'.repeat(25)+'|$x^2$|', '',
    '｜字段｜状态｜','｜——｜——｜','｜名称｜已保存｜','','```', '｜a｜b｜', '｜——｜——｜', '```'].join('\n');
  app.automation.saveMarkdownDocument({ title:'表格预览', content, categoryId:'' });
  fs.writeFileSync(path.join(root, '表格.md'),content);
  for (const tool of ['markdown','file-browser','network']) {
    await page.goto(base+'/#'+tool);
    if (tool==='markdown') await page.getByTitle('打开 表格预览', { exact:true }).click();
    if (tool==='file-browser') {
      await page.locator('#file-browser-open').click();
      await page.locator('.file-browser-entry').filter({hasText:'表格.md'}).click();
    }
    if(tool!=='network'){
      const box=page.locator(tool==='markdown'?'#markdown-preview':'.file-browser-markdown-preview');
      await box.locator('td .katex').waitFor();
      assert.equal(await box.locator('th').count(),28);
      assert.equal(await box.locator('td').last().textContent(),'已保存');
      assert.ok(await box.locator('.md-table-scroll').first().evaluate(el=>el.scrollWidth>el.clientWidth && el.clientWidth>0));
    }
    const toggle=page.locator('.library-toggle:visible');
    const side=page.locator('#'+await toggle.getAttribute('aria-controls'));
    for(const width of [1500,680]){
      await page.setViewportSize({width,height:960});
      if(width<=760)await toggle.click();
      assert.equal(await side.isVisible(),true,tool);
      if(width<=760)await side.locator('.library-dismiss').click();
      else await toggle.click();
      assert.equal(await side.isVisible(),false,tool);
      await toggle.click();
    }
    await side.locator('.library-dismiss').click();
    await page.setViewportSize({width:1500,height:960});
  }
});

test('single workflow steps select only enabled agents and retain their choice when edited', {skip:!executable,timeout:45000},async t=>{
  const {app,page,base}=await browserFixture(t,async()=>({output:'unused'}));
  const a=app.automation.saveAssistantAgent({name:'检查助手'});
  app.automation.saveAssistantAgent({name:'停用助手',enabled:false});
  app.automation.saveAssistantAgent({name:'编排',kind:'orchestration',steps:[{agentId:a.id,prompt:'检查'}]});
  page.setDefaultTimeout(8000);
  await page.goto(base+'/#automation');
  await page.click('#automation-tab-workflows');
  app.automation.saveAssistantAgent({name:'新建助手'});
  await page.click('#new-workflow');
  await page.fill('#workflow-name','单步选择测试');
  const select=page.locator('.workflow-step-agent-target').first();
  const choices=await select.locator('option').allTextContents();
  assert.equal(choices[0],'跟随全局配置');
  assert.deepEqual(choices.slice(1).sort(),['新建助手','检查助手'].sort());
  assert.equal(await select.inputValue(),'');
  await select.selectOption(a.id);
  await page.selectOption('.workflow-step-type','assistant');
  assert.equal(await select.isVisible(),false);
  await page.selectOption('.workflow-step-type','agent');
  await page.fill('.workflow-step-prompt','检查内容');
  await page.click('#workflow-form button[type="submit"]');
  await page.locator('#workflow-dialog').waitFor({state:'hidden'});
  const row=page.locator('.workflow-row').filter({hasText:'单步选择测试'});
  assert.match(await row.textContent(),/检查助手/);
  await row.locator('button[title="编辑 单步选择测试"]').click();
  await select.waitFor({state:'visible'});
  assert.equal(await select.inputValue(),a.id);
  await select.selectOption('');
  await page.click('#workflow-form button[type="submit"]');
  await page.locator('#workflow-dialog').waitFor({state:'hidden'});
  assert.equal(app.automation.list('workflows')[0].steps[0].assistantTarget,undefined);
});

test('local control filters rules and workflows by schedule and search, including after schedule changes', { skip: !executable, timeout: 40000 }, async t => {
  const { app, page, base } = await browserFixture(t, async () => ({ output: 'unused' }));
  clearInterval(app.taskCenter.timer);
  const rule = app.automation.save('rules', { name: '日报', enabled: true, triggers: ['汇总'], action: { type: 'reply', text: 'ok' } });
  app.automation.save('rules', { name: '手动查询', enabled: false, triggers: ['查询'], action: { type: 'reply', text: 'ok' } });
  const steps = [{ type: 'agent', prompt: '检查日志' }];
  const workflow = app.automation.save('workflows', { name: '巡检', enabled: true, steps });
  const manual = app.automation.save('workflows', { name: '排查', enabled: true, steps });
  const common = { type: 'schedule', created: Date.now(), next: null, repeat: 'daily' };
  app.taskCenter.put({ ...common, id: 'paused', kind: 'rules', targetId: rule.id });
  app.taskCenter.put({ ...common, id: 'done', kind: 'workflows', targetId: workflow.id, repeat: 'once', at: Date.now() - 1000 });
  app.taskCenter.put({ ...common, id: 'reminder', kind: 'reminder', targetId: manual.id });
  page.setDefaultTimeout(7000);
  await page.goto(base + '/#automation');
  await page.locator('#rules-list .automation-schedule', { hasText: '定时已暂停' }).waitFor();
  const rules = page.locator('#rules-list h3');
  await page.selectOption('#rule-filter', { label: '已设置定时任务' });
  assert.deepEqual(await rules.allTextContents(), ['日报']);
  await page.fill('#rule-search', '查询');
  assert.equal(await page.textContent('#rule-summary'), '0 / 2 条');
  await page.selectOption('#rule-filter', { label: '未设置定时任务' });
  assert.deepEqual(await rules.allTextContents(), ['手动查询']);
  await page.fill('#rule-search', '');
  await page.selectOption('#rule-filter', 'enabled');
  assert.deepEqual(await rules.allTextContents(), ['日报']);
  await page.click('#automation-tab-workflows');
  const workflows = page.locator('#workflows-list h3');
  await page.selectOption('#workflow-filter', 'unscheduled');
  assert.deepEqual(await workflows.allTextContents(), ['排查']);
  await page.selectOption('#workflow-filter', 'scheduled');
  assert.deepEqual(await workflows.allTextContents(), ['巡检']);
  app.taskCenter.handle({ action: 'remove', id: 'done' });
  await page.evaluate(() => window.taskCenter.refreshSchedules());
  assert.equal(await page.textContent('#workflow-summary'), '0 / 2 个');
  app.taskCenter.put({ ...common, id: 'active', kind: 'workflows', targetId: manual.id, next: Date.now() + 3600000 });
  await page.evaluate(() => window.taskCenter.refreshSchedules());
  assert.deepEqual(await workflows.allTextContents(), ['排查']);
  assert.equal(await page.textContent('#workflow-summary'), '1 / 2 个');
});

test('schedule dialog creates a multi-day reminder for a group and a direct chat', { skip: !executable, timeout: 40000 },async t=>{
  const { app,page,base }=await browserFixture(t,async()=>({output:'unused'}));
  app.store.write({clientId:'mock',clientSecret:'mock'});
  clearInterval(app.taskCenter.timer);
  const common={type:'schedule',kind:'reminder',name:'测试',created:Date.now()-1000,next:null};
  app.taskCenter.put({...common,id:'paused',repeat:'daily'});
  app.taskCenter.put({...common,id:'done',repeat:'once',date:'2020-01-01',time:'09:00'});
  app.taskCenter.put({...common,id:'pending',repeat:'once',next:Date.now()+3600000});
  app.taskCenter.put({...common,id:'active',repeat:'daily',next:Date.now()+86400000});
  app.taskCenter.put({...common,id:'active-job',type:'running',scheduleId:'active',status:'running'});
  for(const senderStaffId of ['a','b'])app.taskCenter.reminders.handle({
    source:'dingtalk',robotCode:'mock',conversation:'cid1',conversationTitle:'团队群',conversationType:'2',senderStaffId,text:'消息'
  });
  page.setDefaultTimeout(7000);
  await page.goto(base+'/?embedded=1&tool=schedules#schedules');
  await page.locator('.tc-group[data-group="执行中"] .tc-row').waitFor();
  assert.deepEqual(await page.locator('.tc-group').evaluateAll(groups=>groups.map(g=>[g.dataset.group,g.open])),
    [['执行中',true],['单次待执行',true],['已暂停',false],['已结束',false]]);
  await page.getByRole('button',{name:/新建定时任务/}).click();
  await page.getByRole('button',{name:'下一步'}).click();
  await page.fill('#tc-reminder-name','周报');
  await page.fill('#automation-run-text','内容');
  await page.selectOption('#tc-recipient',{label:'群聊 · 团队群'});
  assert.equal(await page.locator('#tc-recipient option').count(),2);
  await page.selectOption('#tc-at','all');
  await page.selectOption('#tc-repeat','weekly');
  await page.check('#tc-day input[value="3"]');
  await page.click('#tc-add-recipient');
  await page.selectOption('#tc-address-type','user');
  assert.equal(await page.isVisible('#tc-at-options'),false);
  await page.fill('#tc-address','u1');
  await page.click('#automation-run-start');
  await page.locator('.tc-group[data-group="周期任务"] .tc-row').waitFor();
  await page.click('#automation-run-close');
  const row=app.taskCenter.list('schedule').find(s=>s.repeat==='weekly');
  assert.deepEqual(row.days,[1,3]);
  assert.equal(row.recipient.length,2);
  assert.equal(row.recipient[0].at,'all');
  const weeklyCard=page.locator('.tc-group[data-group="周期任务"] .tc-row').filter({hasText:'周报'});
  await weeklyCard.getByRole('button',{name:'编辑'}).click();
  await page.locator('#automation-run-dialog[open]').waitFor();
  assert.match(await page.textContent('#automation-run-title'),/编辑定时任务/);
  assert.equal(await page.inputValue('#tc-reminder-name'),'周报');
  assert.equal(await page.locator('#tc-selected .tc-line').count(),2);
  await page.selectOption('#tc-repeat','daily');
  assert.equal(await page.textContent('#automation-run-start'),'保存修改');
  await page.selectOption('#tc-repeat','weekly');
  await page.fill('#tc-reminder-name','周报已更新');
  await page.click('#automation-run-start');
  await weeklyCard.filter({hasText:'周报已更新'}).waitFor();
  const edited=app.taskCenter.list('schedule').find(s=>s.id===row.id);
  assert.equal(edited.name,'周报已更新');
  assert.equal(app.taskCenter.list('schedule').filter(s=>s.repeat==='weekly').length,1);
  await page.click('#automation-run-close');
  await page.locator('.tc-group[data-group="已结束"] summary').click();
  await page.locator('.tc-group[data-group="已结束"]').getByRole('button',{name:'编辑'}).click();
  await page.locator('#tc-date').waitFor();
  assert.equal(await page.inputValue('#tc-date'),'2020-01-01');
  assert.equal(await page.inputValue('#tc-time'),'09:00');
  await page.click('#automation-run-close');
  await page.getByRole('button',{name:/新建定时任务/}).click();
  await page.getByRole('button',{name:'下一步'}).click();
  assert.equal(await page.textContent('#automation-run-start'),'创建提醒');
  assert.equal(await page.inputValue('#tc-date'),'');
});

test('Claude session approval survives page reload and can be revoked from the conversation menu', { skip: !executable, timeout: 60000 }, async t => {
  const { createClaudePermissions } = require('../src/claude-permissions');
  let turns = 0;
  const { app, page, base } = await browserFixture(t, options => new Promise((resolve, reject) => {
    const bridge = createClaudePermissions({
      ...options.mcpContext.assistantInteraction, store: options.permissionStore, scope: options.permissionScope,
      cwd: options.cwd, onError: reject, send: message => resolve({ output: message.response.response.behavior + ++turns }),
    });
    options.signal.addEventListener('abort', () => { bridge.close(); reject(new Error('cancelled')); }, { once: true });
    bridge.consume({ type: 'control_request', request_id: 'req', request: {
      subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'cp report.html copy.html' },
    } });
  }));
  app.automation.saveSettings({ agent: 'claude', enabled: false, enabledMcps: [] });
  await page.goto(base + '/#assistant');
  const send = async () => {
    await page.locator('#assistant-input').fill('复制报告');
    await page.locator('#assistant-send').click();
  };
  await send();
  await page.locator('.assistant-interaction-choice:enabled').filter({ hasText: '本会话允许' }).click();
  await page.getByText('allow1', { exact: true }).first().waitFor();
  await page.reload();
  await page.getByText('allow1', { exact: true }).first().waitFor();
  await send();
  await page.getByText('allow2', { exact: true }).first().waitFor();
  assert.equal(app.automation.listAssistantInteractions().length, 1);
  const row = page.locator('.assistant-conversation-row:has([aria-current="true"])');
  await row.hover();
  await row.locator('.assistant-conversation-more').click();
  await page.getByRole('menuitem', { name: '撤销 Claude 授权' }).click();
  await page.locator('.assistant-conversation-menu').waitFor({ state: 'hidden' });
  await send();
  await page.locator('.assistant-interaction-choice:enabled').filter({ hasText: '拒绝' }).click();
  await page.getByText('deny3', { exact: true }).first().waitFor();
});

for (const panel of ['analysis', 'writing']) test(`${panel}: real confirmation MCP opens a dialog and timestamps and execution persist after reload`, { skip: !executable, timeout: 60000 }, async t => {
  const { app, page, base } = await browserFixture(t, async options => {
    options.onProgress?.('正在检查当前文档');
    for (let i = 1; i <= 8; i++) options.onProgress?.(`校验步骤 ${i}`);
    const runtime = await createMcpToolRuntime(options.enabledMcps, options.mcpContext, { signal: options.signal });
    try {
      assert.deepEqual(runtime.startupErrors, []);
      const answer = await runtime.callTool('local_agent_request_user_confirmation', { title: '选择处理方案', message: '请确认本次使用的方案', choices: [{ id: 'proceed', label: '采用当前方案' }, { id: 'cancel', label: '取消处理' }] });
      assert.equal(answer.isError, false); assert.match(answer.content, /proceed/);
      options.onProgress?.('确认完成，继续处理');
      return { output: '本轮已完成', sessionId: 'must-not-be-shared' };
    } finally { runtime.close(); }
  });
  const prefix = panel === 'analysis' ? 'log-ai' : 'markdown-ai';
  const document = app.automation.saveMarkdownDocument({ title: '确认测试', content: '# 内容', categoryId: '' });
  let analysisInitialized = false;
  const open = async () => {
    await page.goto(base + (panel === 'analysis' ? '/#logs' : '/#markdown'));
    if (panel === 'analysis') {
      if (!analysisInitialized) { await page.locator('#log-file-menu > summary').click(); await page.locator('#log-new').click(); analysisInitialized = true; }
      await page.waitForFunction(() => !document.querySelector('#log-ai-toggle').disabled);
      if (!await page.locator('#log-ai-panel').isVisible()) await page.locator('#log-ai-toggle').click();
    } else { await page.getByTitle('打开 确认测试', { exact: true }).click(); if (!await page.locator('#markdown-ai-panel').isVisible()) await page.locator('#markdown-ai-toggle').click(); }
  };
  await open();
  await page.locator(`#${prefix}-question`).fill('需要我确认后再继续'); await page.locator(`#${prefix}-question`).press('Enter');
  const dialog = page.locator('.ai-task-confirmation-dialog[open]'); await dialog.waitFor();
  assert.equal(await page.locator(`#${prefix}-messages .ai-message-execution[data-running="true"]`).count(), 1);
  await page.waitForFunction(id => document.querySelector(`#${id}-messages .ai-message-execution`).open, prefix);
  const [pending] = app.automation.listAssistantInteractions({ status: 'pending' });
  const wrong = await page.request.post(base + `/api/assistant/interactions/${pending.id}/respond`, { data: { chatId: 'assistant-chat-unrelated', choiceId: 'proceed' } });
  assert.equal(wrong.status(), 404);
  await dialog.getByRole('button', { name: '采用当前方案', exact: true }).click();
  await page.waitForFunction(id => document.querySelector(`#${id}-stop`).hidden && document.querySelector(`#${id}-messages`).textContent.includes('本轮已完成'), prefix);
  const messages = page.locator(`#${prefix}-messages`);
  assert.equal(await messages.locator('.ai-message-execution').evaluate(node => node.open), false);
  assert.equal(await messages.locator('time').count(), 2);
  assert.match(await messages.textContent(), /已选择：采用当前方案/);
  await messages.locator('.ai-message-execution summary').click();
  assert.equal(await messages.locator('.ai-message-execution').evaluate(node => node.open), true);
  assert.match(await messages.textContent(), /正在检查当前文档[\s\S]*确认完成，继续处理/);
  for (let i = 1; i <= 8; i++) assert.match(await messages.textContent(), new RegExp(`校验步骤 ${i}`));
  const traceCount = await messages.locator('.ai-message-execution li').count(); assert.ok(traceCount >= 10);
  assert.match(await messages.locator('time').first().textContent(), /^\d{2}:\d{2}$/);
  assert.equal(await messages.locator('.ai-message-body time').count(), 0);
  assert.equal(await messages.locator('.ai-message-meta .ai-message-copy').count(), 0);
  assert.equal(await messages.locator('.ai-message-actions .ai-message-copy').count(), 2);
  assert.ok(await messages.locator('.assistant .ai-message-execution').evaluate(node => node === node.parentElement.firstElementChild));
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async text => { window.copiedPanelMessage = text; } } }));
  await messages.locator('.assistant .ai-message-copy').click();
  assert.equal(await page.evaluate(() => window.copiedPanelMessage), '本轮已完成');
  if (panel === 'analysis') await page.waitForTimeout(700);
  await page.reload(); await open();
  await page.waitForFunction(id => document.querySelectorAll(`#${id}-messages time`).length === 2, prefix);
  assert.equal(await messages.locator('time').count(), 2);
  assert.equal(await messages.locator('.ai-message-execution li').count(), traceCount);
  assert.match(await messages.textContent(), /正在检查当前文档[\s\S]*确认完成，继续处理/);
  assert.match(await messages.textContent(), /已选择：采用当前方案/);
  assert.ok(app.automation.getMarkdownDocument(document.id));
});

test('split Markdown editing retains caret and scroll through preview layout changes and saves', { skip: !executable, timeout: 60000 }, async t => {
  const { app, page, root, base } = await browserFixture(t, async () => ({ output: 'unused' }));
  const content = ['# 标题', '$$x^2$$', ...Array.from({length: 180}, (_, i) => '正文第' + i + '段')].join('\n\n');
  app.automation.saveMarkdownDocument({ title: '双栏定位', content, categoryId: '' });
  fs.writeFileSync(path.join(root, '定位.md'), content);
  async function check(editorSelector, previewSelector) {
    const editor = page.locator(editorSelector);
    const preview = page.locator(previewSelector);
    const settle = () => page.evaluate(() => new Promise(resolve =>
      requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))));
    await preview.locator('.katex').waitFor();
    const position = content.indexOf('正文第90段');
    await editor.evaluate((e, pos) => {
      e.focus();
      e.setSelectionRange(pos, pos);
      e.scrollTop = (e.scrollHeight - e.clientHeight) / 2;
    }, position);
    await settle();
    const before = await editor.evaluate(e => e.scrollTop);
    assert.ok(before > 500);
    assert.ok(await preview.evaluate(e => e.scrollTop > 500));
    const saved = editorSelector === '#markdown-input' ? page.waitForResponse(r =>
      r.url().endsWith('/api/markdown-documents') && r.request().method() === 'POST') : null;
    await page.keyboard.insertText('继续编辑');
    // A replaced preview can temporarily collapse while rich blocks are pending.
    await preview.evaluate(e => {
      const children = [...e.childNodes];
      e.replaceChildren();
      void e.scrollHeight;
      e.append(...children);
    });
    await settle();
    await saved;
    const after = await editor.evaluate(e => [e.scrollTop, e.selectionStart, e.selectionEnd, document.activeElement === e]);
    assert.deepEqual(after, [before, position + 4, position + 4, true]);
    assert.ok(await preview.evaluate(e => e.scrollTop > 500));
    await preview.hover();
    await page.mouse.wheel(0, 400);
    await page.waitForFunction(([selector, top]) => document.querySelector(selector).scrollTop > top,
      [editorSelector, before], { timeout: 3000 });
    await settle();
    await editor.evaluate(e => { e.focus(); e.setSelectionRange(e.value.indexOf('正文第100段'), e.value.indexOf('正文第100段')); });
    const top = await editor.evaluate(e => e.scrollTop);
    await page.keyboard.insertText('再编辑');
    await settle();
    assert.equal(await editor.evaluate(e => e.scrollTop), top);
  }
  await page.goto(base + '/#markdown');
  await page.getByTitle('打开 双栏定位', { exact: true }).click();
  await check('#markdown-input', '#markdown-preview');
  await page.goto(base + '/#file-browser');
  await page.locator('#file-browser-open').click();
  await page.locator('.file-browser-entry').filter({ hasText: '定位.md' }).click();
  await check('.file-browser-editor', '.file-browser-markdown-preview');
});

test('Markdown math works in documents, file previews and assistant replies while preserving code', { skip: !executable, timeout: 60000 }, async t => {
  const { app, page, root, base } = await browserFixture(t, async () => ({ output: 'unused' }));
  const content = [
    '行内 $x_1+x_2$ 和 \\(a^2+b^2\\)。',
    '$$\n\\frac{1}{2} < \\sqrt{2}\n$$',
    '\\[\\sum_{i=1}^n i\\]',
    '```math\nx^2\n```',
    '价格 $10 和 $20，示例 `$a$`。',
    '```js\nconst x = "$b$";\n```',
    '$\\unknownFormula{x}$',
  ].join('\n\n');
  app.automation.saveMarkdownDocument({ title: '数学预览', content, categoryId: '' });
  fs.writeFileSync(path.join(root, '公式.md'), content);
  async function check(selector) {
    const preview = page.locator(selector);
    await preview.locator('.katex').first().waitFor({ timeout: 6000 });
    assert.equal(await preview.locator('.katex').count(), 5);
    assert.equal(await preview.locator('.katex-display').count(), 3);
    assert.equal(await preview.locator('code .katex').count(), 0);
    assert.match(await preview.textContent(), /价格 \$10 和 \$20/);
    assert.match(await preview.locator('.math-invalid').textContent(), /unknownFormula/);
  }
  await page.goto(base + '/#markdown');
  await page.getByTitle('打开 数学预览', { exact: true }).click();
  await check('#markdown-preview');
  assert.ok(await page.evaluate(async () => (await document.fonts.load('16px KaTeX_Main')).length > 0));
  await page.goto(base + '/#file-browser');
  await page.locator('#file-browser-open').click();
  await page.locator('.file-browser-entry').filter({ hasText: '公式.md' }).click();
  await check('.file-browser-markdown-preview');
  await page.evaluate(text => {
    const target = document.createElement('div');
    target.id = 'formula-reply';
    document.body.append(target);
    renderAssistantReply(target, text, {});
  }, content);
  await check('#formula-reply');
  await page.route('**/math-fixture.md', route => route.fulfill({ contentType: 'text/markdown', body: content }));
  await page.evaluate(async () => {
    document.getElementById('assistant-file-preview-dialog').showModal();
    await renderAssistantMarkdownPreview(document.getElementById('assistant-file-preview-body'), '/math-fixture.md');
  });
  await check('#assistant-file-preview-body');
});

test('MD documents and native directory previews render Mermaid and keep invalid syntax readable', { skip: !executable, timeout: 60000 }, async t => {
  const { app, page, root, base } = await browserFixture(t, async () => ({ output: 'unused' }));
  const content = '```mermaid\ngraph TD\n A[开始] --> B[完成]\n```';
  app.automation.saveMarkdownDocument({ title: '流程图', content, categoryId: '' }); fs.writeFileSync(path.join(root, '流程.md'), content);
  await page.goto(base + '/#markdown'); await page.getByTitle('打开 流程图', { exact: true }).click();
  await page.locator('#markdown-preview .markdown-mermaid-diagram svg').waitFor();
  assert.match(await page.locator('#markdown-preview svg').textContent(), /开始/);
  await page.goto(base + '/#file-browser'); await page.locator('#file-browser-open').click();
  await page.locator('.file-browser-entry').filter({ hasText: '流程.md' }).click();
  await page.locator('.file-browser-markdown-preview .markdown-mermaid-diagram svg').waitFor();
  await page.locator('.file-browser-editor').fill('```mermaid\nINVALID !! syntax\n```');
  await page.locator('.file-browser-markdown-preview .diagram-error').waitFor();
  assert.match(await page.locator('.diagram-error').textContent(), /INVALID !! syntax/);
});
