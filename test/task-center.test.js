'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {randomUUID}=require('node:crypto');
const {setTimeout:wait}=require('node:timers/promises');
const {createApp}=require('./helpers/create-app');
const {ConfigStore}=require('../src/config-store');
const {nextRun}=require('../src/task-center');

async function fixture(t, runner) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'tc-test-'));
  const app=createApp({store:new ConfigStore(root),agentRunner:runner,listener:{client:null,async start(){},async stop(){}}});
  app.automation.saveSettings({enabled:true,agent:'codex',enabledMcps:['local-agent']});
  await new Promise(r=>app.server.listen(0,'127.0.0.1',r));
  t.after(async()=>{
    app.terminal.close();await app.workerClient?.stop();
    app.server.closeAllConnections();
    await new Promise(r=>app.server.close(r));
    app.automation.close();
    await fs.promises.rm(root,{recursive:true,force:true,maxRetries:6});
  });
  const post=async(body,url='/api/task-center')=>{
    const res=await fetch('http://127.0.0.1:'+app.server.address().port+url,{
      method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)
    });
    const data=await res.json();
    if(!res.ok)throw Error(data.error);
    return data;
  };
  const finished=async id=>{
    for(let i=0;i<100;i++){
      const row=await post({action:'detail',id});
      if(row.finished)return row;
      await wait(60);
    }
    assert.fail('job still running');
  };
  return {app,root,post,finished};
}

test('next local weekday and invalid intervals',()=>{
  const friday=new Date(2026,0,2,14);
  assert.equal(new Date(nextRun({repeat:'weekdays',time:'09:00'},+friday)).getDay(),1);
  assert.throws(()=>nextRun({repeat:'interval',minutes:0}));
});

test('scheduled runs fire once, survive request closure and skip changed targets',async t=>{
  const {app,post}=await fixture(t);
  const rule=app.automation.save('rules',{name:'测试',triggers:['test'],enabled:true,action:{type:'reply',text:'done'}});
  const item=await post({action:'schedule',kind:'rules',targetId:rule.id,repeat:'interval',minutes:5});
  app.taskCenter.tick(item.next);app.taskCenter.tick(item.next);
  const {history}=await post({action:'list'});
  assert.equal(history.length,1);
  assert.equal(history[0].status,'completed');
  app.automation.save('rules',{...rule,name:'changed'});
  app.taskCenter.tick(item.next+300000);
  const data=await post({action:'list'});
  assert.equal(data.history[0].status,'skipped');
  assert.match(app.taskCenter.get(data.history[0].id).output,/配置已变更/);
  await post({action:'toggle',id:item.id});
  assert.equal(app.taskCenter.get(item.id).next,null);
});

test('workflow steps isolate their selected role across manual, scheduled and robot execution',async t=>{
  const calls=[];
  const {app,post,finished}=await fixture(t,async opts=>{
    calls.push(opts);
    return {output:opts.readOnly?'步骤交付':'总结完成'};
  });
  const store=app.automation;
  const profile=store.saveAssistantAgent({name:'审核员',engine:'claude',model:'review-model',accessMode:'read-only',instructions:'检查测试覆盖率'});
  const steps=[{type:'agent',assistantTarget:profile.id,prompt:'检查代码'},{type:'agent',prompt:'汇总'}];
  const save=steps=>post({name:'审核流程',steps},'/api/automation/workflows');
  const {workflow}=await save(steps);
  assert.equal(workflow.steps[0].assistantTarget,profile.id);
  assert.equal(workflow.steps[1].assistantTarget,undefined);
  const run={kind:'workflows',targetId:workflow.id};
  const job=await post({...run,action:'run'});
  const record=await finished(job.id);
  assert.equal(record.status,'completed');
  assert.match(record.steps[0].title,/审核员/);
  const scheduled=await post({...run,action:'schedule',repeat:'interval',minutes:5});
  app.taskCenter.tick(scheduled.next);
  await new Promise(resolve=>setImmediate(resolve));
  store.save('rules',{name:'审核',triggers:['开始审核'],enabled:true,action:{type:'workflow',workflowId:workflow.id}});
  const reply=await app.executionEngine.process({source:'dingtalk',senderStaffId:'a',text:'开始审核'},{allowAnyStaff:true});
  assert.match(reply,/总结完成/);
  assert.equal(calls.length,6);
  for(const index of [0,2,4]){
    const first=calls[index],second=calls[index+1];
    assert.equal(first.agent,'claude');
    assert.equal(first.model,'review-model');
    assert.equal(first.readOnly,true);
    assert.deepEqual(first.enabledMcps,[]);
    assert.match(first.prompt,/检查测试覆盖率/);
    assert.equal(first.scheduled,index===2);
    assert.equal(second.agent,'codex');
    assert.equal(second.readOnly,false);
    assert.deepEqual(second.enabledMcps,['local-agent']);
    assert.match(second.prompt,/步骤交付/);
    assert.doesNotMatch(second.prompt,/检查测试覆盖率/);
  }
  assert.throws(()=>store.deleteAssistantAgent(profile.id),/智能体仍被本地工作流引用/);
  store.saveAssistantAgent({...profile,enabled:false});
  await assert.rejects(save(steps),/已启用的智能体/);
  const failed=await finished((await post({...run,action:'run'})).id);
  assert.equal(failed.status,'failed');
  assert.match(failed.output,/停用/);
  assert.equal(calls.length,6);
});

test('scheduled Claude workflows receive web tool guidance and report denied access as failure',async t=>{
  const calls=[];
  const {app,post}=await fixture(t,async options=>{
    calls.push(options);
    throw Error('定时任务工具授权失败');
  });
  app.automation.saveSettings({enabled:true,agent:'claude'});
  const {workflow}=await post({name:'网页汇总',steps:[{type:'agent',prompt:'获取热门项目'}]},'/api/automation/workflows');
  const schedule=await post({action:'schedule',kind:'workflows',targetId:workflow.id,repeat:'interval',minutes:5});
  app.taskCenter.tick(schedule.next);
  const {history}=await post({action:'list'});
  assert.equal(calls.length,1);
  assert.equal(calls[0].scheduled,true);
  assert.match(calls[0].prompt,/WebSearch 和 WebFetch/);
  assert.equal(history[0].status,'failed');
});

test('saved workflow arguments, retry, conditions, execution history and cancellation',async t=>{
  let attempts=0;
  const {post,finished}=await fixture(t,async ({prompt,signal})=>{
    if(prompt.includes('wait-for-abort'))await wait(30000,null,{signal});
    if(!attempts++)throw Error('transient');
    return {output:prompt.includes('hello world')?'done':'unexpanded'};
  });
  const {workflow}=await post({name:'flow',parameters:[{name:'name',value:'',required:true}],steps:[
    {type:'agent',prompt:'hello {{param.name}}',retries:1},
    {type:'local',capability:'system.resources',condition:{source:'step1',op:'equals',value:'done'}},
    {type:'local',capability:'system.info',condition:{source:'step1',op:'failed',value:''}},
  ]},'/api/automation/workflows');
  const run={action:'run',kind:'workflows',targetId:workflow.id};
  await assert.rejects(post(run),/参数/);
  run.values={name:'world'};
  const job=await post(run);
  await assert.rejects(post(run),/正在执行/);
  const result=await finished(job.id);
  assert.match(result.output,/CPU/);
  assert.match(result.output,/跳过/);
  assert.equal(attempts,2);
  const pending=await post({...run,text:'wait-for-abort'});
  await post({action:'cancel',id:pending.id});
  assert.equal((await finished(pending.id)).status,'cancelled');
  await post({action:'clear'});
  assert.equal((await post({action:'list'})).history.length,0);
});

test('chat runs configured verification, bounded repair, repeat verification and read-only analysis',async t=>{
  let repairs=0;
  const {app,root,post,finished}=await fixture(t,async options=>{
    if(options.prompt.includes('自动验收失败')){
      repairs++;fs.writeFileSync(path.join(root,'flag'),'ok');
    }
    if(options.prompt.includes('diagnostic-probe')){
      assert.equal(options.readOnly,true);assert.deepEqual(options.enabledMcps,[]);
    }
    return {output:'ok'};
  });
  const command="node -e \"process.exit(require('fs').existsSync('flag') ? 0 : 1)\"";
  const project=app.automation.saveAssistantProject({name:'test',directory:root,runConfigs:[{name:'check',command}]});
  const body={text:'build',projectId:project.id,chatId:randomUUID(),acceptance:{name:'check',command,repair:true}};
  await assert.rejects(post({...body,acceptance:{name:'check',command:'different'}},'/api/assistant/chat'),/配置已变化/);
  const chat=await post(body,'/api/assistant/chat');
  assert.equal(repairs,1);
  assert.match(JSON.stringify(chat),/复验通过/);
  const job=await post({action:'diagnose',text:'diagnostic-probe'});
  assert.equal((await finished(job.id)).output,'ok');
});
