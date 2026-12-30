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
