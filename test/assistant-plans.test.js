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
const { chromium } = require('playwright-core');

const draft = { title:'验证项目', goal:'增加测试', steps:[{title:'检查入口',criteria:'入口存在'}, {title:'运行测试', checkpoint:true}] };
async function fixture(t, runner) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-test-'));
  const app = createApp({ store:new ConfigStore(directory), agentRunner:runner });
  app.automation.saveSettings({ agent:'codex', enabled:false, enabledMcps:[] });
  await new Promise(resolve => app.server.listen(0,'127.0.0.1',resolve));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const history = new AssistantHistory(app.automation.db,'client');
  const id = randomUUID();
  history.saveChat(id,{});
  t.after(async () => {
    for (const task of app.assistantTasks.values()) task.controller.abort();
    app.terminal.close(); app.server.closeAllConnections();
    await new Promise(resolve=>app.server.close(resolve));
    app.automation.close(); fs.rmSync(directory,{recursive:true,force:true});
  });
  const call = async (body, code=200) => {
    const res = await fetch(base+'/api/assistant/plans/'+id, body && {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
    const data = await res.json();
    assert.equal(res.status,code,JSON.stringify(data).slice(0,500));
    return data;
  };
  async function wait(status) {
    for (let n=0;n<100;n++) {
      const {plan}=await call();
      if (plan.status===status) return plan;
      if (['failed','review','paused','stopped','completed'].includes(plan.status)) assert.fail(JSON.stringify(plan).slice(-1000));
      await new Promise(r=>setTimeout(r,20));
    }
    assert.fail('timeout waiting for ' + status);
  }
  return {app,base,id,history,call,wait};
}
test('plans use only server-owned chat history and pass results, retry, gate and restore', async t=>{
  const prompts=[];
  const {app,id,history,call,wait}=await fixture(t,async o=>{
    if (o.readOnly) { assert.match(o.prompt,/已有讨论内容/);return {output:JSON.stringify(draft)}; }
    prompts.push(o.prompt);
    return {output:prompts.length===1 ? '检查失败\nPLAN_RESULT: failed' : '已确认入口\nPLAN_RESULT: passed'};
  });
  history.saveMessage(id,{role:'user',text:'已有讨论内容'});
  assert.equal((await call({action:'generate',useHistory:true})).draft.steps.length,2);
  const {plan}=await call({action:'save',...draft,mode:'checkpoint'});
  assert.equal(prompts.length,0);
  await call({action:'run',revision:plan.revision});
  const review=await wait('review');
  assert.equal(prompts.length,3);
  assert.match(prompts[1],/检查失败/); assert.match(prompts[2],/已确认入口/);
  assert.equal(review.attempts[1].repair,1);
  await call({action:'approve',revision:1},409);
  await call({action:'approve',revision:review.revision});
  assert.equal((await wait('completed')).steps[1].status,'completed');
  assert.equal(history.page(id).messages.length,5);
  assert.equal(history.page(id).messages[1].role,'user');
  const resume={...review,status:'running'};
  resume.steps[1].status='running';
  app.automation.db.prepare('UPDATE assistant_plans SET value=? WHERE chat_id=?').run(JSON.stringify(resume),id);
  const paused=await wait('paused');
  assert.equal(paused.steps[0].status,'completed');
  assert.equal(paused.steps[1].status,'pending');
  assert.equal(prompts.length,3);
  history.remove(id);
  assert.equal((await call()).plan,null);
});
test('plans pause for supplements, preserve completed work and stop at the repair limit',async t=>{
  let release;
  const gate=new Promise(r=>{release=r;});
  let calls=0;
  const {call,wait}=await fixture(t,async o=>{
    calls++;
    if (calls===1) return gate;
    assert.match(o.prompt,/新增需求/);
    return {output:'验收不通过\nPLAN_RESULT: failed'};
  });
  const {plan}=await call({action:'save',...draft});
  const start=await call({action:'run',revision:plan.revision});
  await call({action:'note',revision:start.plan.revision,text:'新增需求'});
  release({output:'已完成\nPLAN_RESULT: passed'});
  const paused=await wait('paused');
  await call({action:'run',revision:paused.revision},400);
  const saved=await call({...draft,steps:[draft.steps[1]],action:'save',revision:paused.revision});
  await call({action:'run',revision:saved.plan.revision});
  const failed=await wait('failed');
  assert.equal(failed.steps.length,2);
  assert.equal(calls,5);
  assert.equal(failed.steps[0].status,'completed');
});

const executablePath=['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe','/usr/bin/chromium','/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(fs.existsSync);
test('workbench can generate, reorder, save, run and review a plan after reload', {skip:!executablePath,timeout:60000},async t=>{
  let release;
  const gate = new Promise(resolve => { release=resolve; });
  const {base,id}=await fixture(t,async o=>{
    if (o.readOnly) return { output: JSON.stringify(draft) };
    await gate;
    return {output:'核对通过\nPLAN_RESULT: passed'};
  });
  const browser=await chromium.launch({executablePath,headless:true});
  try {
    const page=await browser.newPage({viewport:{width:1366,height:768}});
    page.setDefaultTimeout(12000);
    page.on('pageerror',err=>t.diagnostic(err.stack));
    await page.goto(base+'/#assistant');
    await page.waitForFunction(()=>assistantHistory.ready);
    const click=name=>page.locator('#plan-dialog').getByRole('button',{name,exact:true}).click();
    await page.locator('#plan-button').click();
    await page.locator('#plan-goal').fill('增加测试');
    await click('AI 拆分步骤');
    await page.locator('.plan-edit-step').nth(1).locator('[title=上移]').click();
    assert.equal(await page.locator('[aria-label=步骤名称]').first().inputValue(),'运行测试');
    await page.locator('#plan-mode').selectOption('manual');
    await click('保存计划');
    await click('开始执行');
    await page.locator('#plan-close').click();
    await page.locator('#assistant-send').filter({hasText:'补充'}).waitFor();
    assert.equal(await page.locator('#assistant-target-select').isDisabled(),true);
    await page.locator('#assistant-new-chat').click();
    await page.locator('#assistant-send').filter({hasText:'发送'}).waitFor();
    const original=page.locator('[data-chat-id="'+id+'"].assistant-conversation-row');
    await original.getByText('执行中',{exact:true}).waitFor();
    release();
    await original.getByText('待验收',{exact:true}).waitFor();
    await original.locator('.assistant-conversation-open').click();
    await page.locator('#plan-open').click();
    await click('验收通过');
    await page.reload();
    await page.locator('#plan-open').click();
    await click('验收通过');
    await page.locator('#plan-subtitle').filter({hasText:'已完成'}).waitFor();
    await click('执行过程');
    assert.equal(await page.locator('.plan-record').count(),2);
    await page.locator('#plan-close').click();
    assert.equal(await page.locator('.assistant-message.assistant').count(),2);
  } finally { await browser.close(); }
});

test('pause waits for the current step, resume continues and stop cancels the pending interaction', async t=>{
  let calls=0, release, entered;
  const ready = new Promise(resolve => { entered=resolve; });
  const {app,base,id,history,call,wait}=await fixture(t,async o=>{
    calls++;
    const context=o.mcpContext.assistantInteraction;
    assert.equal(context.chatId,id);
    app.automation.createAssistantInteraction({...context,title:'确认',message:'是否继续？',
      options:[{id:'yes',label:'继续'}],expiresAt:new Date(Date.now()+30000).toISOString()});
    if (calls===1) {
      entered();
      return new Promise(r=>{release=r;});
    }
    return new Promise((_,reject)=>o.signal.addEventListener('abort',()=>reject(o.signal.reason),{once:true}));
  });
  const saved=await call({action:'save',...draft});
  const start=await call({action:'run',revision:saved.plan.revision});
  await ready;
  const interaction=(await call()).interactions[0];
  const res=await fetch(base+'/api/assistant/interactions/'+interaction.id+'/respond',{
    method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({chatId:id,choiceId:'yes'})});
  assert.equal(res.status,200);
  const pausing=await call({action:'pause',revision:start.plan.revision});
  assert.equal(pausing.plan.status,'pausing');
  release({output:'已验证\nPLAN_RESULT: passed'});
  const paused=await wait('paused');
  assert.equal(calls,1);
  const next=await call({action:'run',revision:paused.revision});
  assert.equal(next.plan.steps[1].status,'running');
  const pending=(await call()).interactions[0];
  assert.ok(pending);
  await call({action:'stop',revision:next.plan.revision});
  const stopped=await wait('stopped');
  assert.equal(stopped.steps[0].status,'completed');
  assert.equal(calls,2);
  assert.equal(history.page(id).messages.filter(m=>m.role==='user').length,1);
  assert.equal(app.automation.getAssistantInteraction(pending.id).status,'cancelled');
});

test('missing verdict requires review and step roles respect read-only settings',async t=>{
  const {app,call,wait}=await fixture(t,async o=>{
    assert.equal(o.readOnly,true);
    return {output:'等待核对'};
  });
  const role=app.automation.saveAssistantAgent({name:'检查',instructions:'读代码',accessMode:'read-only'});
  const {plan}=await call({action:'save',...draft,steps:[{title:'只读检查',target:role.id}]});
  await call({action:'run',revision:plan.revision});
  const review=await wait('review');
  assert.equal(review.attempts[0].executor,'检查');
  assert.equal(review.attempts[0].summary,'等待核对');
});
