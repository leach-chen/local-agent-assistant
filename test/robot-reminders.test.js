'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {createApp}=require('./helpers/create-app');
const {ConfigStore}=require('../src/config-store');
const {parseTime}=require('../src/robot-reminders');
const {nextRun}=require('../src/task-center');

const flush=()=>new Promise(r=>setImmediate(r));
function fixture(t){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'reminders-'));
  const store=new ConfigStore(root);
  store.write({clientId:'mock',clientSecret:'mock'});
  const sent=[];
  const responder={async notifyDevelopment(context,content,title){sent.push({context,content,title});}};
  const app=createApp({store,responder,listener:{client:null,async start(){},async stop(){}},
    agentRunner:async()=>{throw Error('不应调用模型');}});
  const tc=app.taskCenter;
  t.after(async()=>{
    app.server.close();
    app.terminal.close();await app.workerClient?.stop();
    tc.close();app.robotDevelopment.close();app.automation.close();
    await fs.promises.rm(root,{recursive:true,force:true,maxRetries:5});
  });
  const user={source:'dingtalk',robotCode:'mock',conversation:'group1',conversationType:'2',senderStaffId:'a'};
  const chat=(text,props={})=>app.executionEngine.process({...user,...props,text},{allowAnyStaff:true});
  return {chat,app,tc,user,sent,store,responder};
}
test('manual recipients require no history and cannot switch to another robot',async t=>{
  const {tc,sent,store}=fixture(t);
  const body={kind:'reminder',name:'测试',text:'示例',repeat:'interval',minutes:30};
  assert.equal(tc.reminders.targets().length,0);
  for (const type of ['user','group']) {
    const recipient={type,robotCode:'mock',value:type==='user'?'u1':'cid123$'};
    const r=tc.schedule({...body,recipient});
    tc.tick(r.next);
    await flush();
    tc.handle({action:'remove',id:r.id});
  }
  assert.equal(sent.length,2);
  assert.equal(sent[0].context.senderStaffId,'u1');
  assert.equal(sent[1].context.conversation,'cid123$');
  assert.throws(()=>tc.schedule({...body,recipient:{type:'user',robotCode:'mock',value:'a,b'}}),/单个/);
  const next=tc.schedule({...body,recipient:{type:'user',robotCode:'mock',value:'u1'}});
  store.write({clientId:'another',clientSecret:'test'});
  tc.tick(next.next);await flush();
  assert.equal(sent.length,2);
});
test('scheduled rules can be edited without changing their identity',async t=>{
  const {tc,app}=fixture(t);
  const rule=app.automation.save('rules',{name:'测试规则',enabled:true,matchMode:'exact',triggers:['测试'],action:{type:'reply',text:'ok'}});
  const created=tc.schedule({kind:'rules',targetId:rule.id,text:'原内容',repeat:'interval',minutes:30});
  const updated=tc.handle({action:'update',id:created.id,kind:'rules',targetId:rule.id,text:'新内容',repeat:'daily',time:'09:00'});
  assert.equal(updated.id,created.id);
  assert.equal(updated.name,'测试规则');
  assert.equal(updated.text,'新内容');
  assert.equal(updated.repeat,'daily');
  assert.equal(updated.created,created.created);
  tc.handle({action:'toggle',id:created.id});
  const paused=tc.handle({action:'update',id:created.id,kind:'rules',targetId:rule.id,repeat:'daily',time:'10:00'});
  assert.equal(paused.next,null);
  assert.equal(paused.time,'10:00');
  assert.throws(()=>tc.handle({action:'update',kind:'rules',targetId:rule.id,repeat:'daily',time:'10:00'}),/不存在/);
  assert.equal(tc.list('schedule').length,1);
});
test('browser sends direct text and markdown without a webhook',async t=>{
  const {app,responder}=fixture(t);
  const calls=[];
  responder.notifyDevelopment=async(...args)=>calls.push(args);
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  for (const type of ['user','group']) {
    const res=await fetch('http://127.0.0.1:'+app.server.address().port+'/api/send-message',{
      method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({target:{type,value:'target',robotCode:'mock'},text:'hello',markdown:type==='group'})
    });
    assert.equal(res.status,200);
  }
  assert.equal(calls[0][0].senderStaffId,'target');
  assert.equal(calls[0][3],false);
  assert.equal(calls[1][0].conversation,'target');
  assert.equal(calls[1][3],true);
});
test('dws group lookup scopes results and rejects unsupported command syntax',async()=>{
  const {searchGroups}=require('../src/dingtalk-groups');
  const result=await searchGroups('mock','test',async args=>{
    if(args.includes('--help'))return '--robot-code CODE --keyword NAME --format json';
    assert.deepEqual(args,['--robot-code=mock','--keyword=test','--format','json']);
    return JSON.stringify({data:{list:[{robotCode:'mock',openConversationId:'cid1',title:'test'},{robotCode:'other',openConversationId:'cid2'}]}});
  });
  assert.deepEqual(result.groups,[{id:'cid1',name:'test'}]);
  await assert.rejects(searchGroups('mock','',async()=>''),/无法指定/);
});
test('weekly reminders can notify distinct chats and keep delivering after a failed group',async t=>{
  const {tc,user,sent,responder}=fixture(t);
  for(const senderStaffId of ['a','b'])tc.reminders.handle({...user,senderStaffId,conversationTitle:'项目组',text:'问候'});
  const groups=tc.reminders.targets();
  assert.equal(groups.length,1);
  assert.equal(groups[0].label,'群聊 · 项目组');
  assert.equal(groups[0].group,true);
  const recipients=[
    {to:groups[0].id,at:['a','b','a']},
    {to:{type:'user',robotCode:'mock',value:'u1'}},
    {to:{type:'group',robotCode:'mock',value:'cid2'},at:'all'},
  ];
  const spec={kind:'reminder',name:'日报',text:'填写日报',repeat:'weekly',days:[1,3,5],time:'09:00',recipients};
  assert.throws(()=>tc.schedule({...spec,days:[]}),/至少选择一天/);
  assert.throws(()=>tc.schedule({...spec,recipients:[...recipients,{to:{type:'group',robotCode:'mock',value:'group1'}}]}),/重复/);
  assert.throws(()=>tc.schedule({...spec,recipients:[{...recipients[1],at:'all'}]}),/只有群聊/);
  const s=tc.schedule(spec,false,+new Date(2026,0,2,16));
  assert.equal(s.next,+new Date(2026,0,5,9));
  const send=responder.notifyDevelopment;
  responder.notifyDevelopment=async(ctx,...args)=>{
    await send(ctx,...args);
    if(ctx.conversation==='group1')throw Error('无法访问群聊');
  };
  tc.tick(s.next);await flush();
  assert.equal(tc.get(s.id).next,+new Date(2026,0,7,9));
  assert.equal(sent.length,3);
  assert.deepEqual(sent[0].context.at,['a','b']);
  assert.equal(sent[1].context.senderStaffId,'u1');
  assert.equal(sent[2].context.at,'all');
  assert.match(tc.list('history')[0].output,/2\/3.*项目组.*无法访问群聊/);
});
test('dws account lookup and bot mentions use the current command format',async()=>{
  const {searchGroups,sendMention}=require('../src/dingtalk-groups');
  for(const keyword of ['','项目']){
    const data=await searchGroups('mock',keyword,async()=>{throw Object.assign(Error(),{code:'UNSUPPORTED'});},async args=>{
      assert.equal(args[0],keyword?'+chat-search':'+chat-list');
      assert.ok(args.includes(keyword?'--query=项目':'group'));
      return JSON.stringify({chats:[{openConversationId:'cid1',title:'项目组'},{conversationType:'direct',conversationId:'user'}]});
    });
    assert.equal(data.account,true);
    assert.deepEqual(data.groups,[{id:'cid1',name:'项目组'}]);
  }
  const group={conversationType:'2',conversation:'cid',robotCode:'mock'};
  for(const at of [['a','b'],'all']){
    await sendMention({...group,at},'通知','正文',async args=>{
      assert.deepEqual(args.slice(0,2),['message','send-by-bot']);
      assert.ok(args.includes(at==='all'?'--at-all':'--at-user-ids=a,b'));
      return '{"success":true}';
    });
  }
  await assert.rejects(sendMention({...group,at:'all'},'通知','正文',async()=>'{"executed":false}'),/未成功/);
});
test('relative reminders, weekdays and weekly times',()=>{
  const now=+new Date(2026,0,2,16);
  assert.equal(nextRun(parseTime('10分钟后',now),now),now+600000);
  assert.equal(nextRun(parseTime('明天下午3点',now),now),+new Date(2026,0,3,15));
  assert.equal(nextRun(parseTime('每个工作日17:30',now),now),+new Date(2026,0,2,17,30));
  assert.equal(nextRun(parseTime('每周一上午9点半',now),now),+new Date(2026,0,5,9,30));
  assert.throws(()=>parseTime('每天25点',now));
  assert.throws(()=>nextRun(parseTime('2026-02-30 10:00',now),now));
});

test('editing a relative robot reminder keeps the original chat and shows local date and time',async t=>{
  const {tc,chat}=fixture(t);
  await chat('10分钟后提醒我检查日志');
  const [row]=tc.list('schedule');
  const detail=tc.handle({action:'detail',id:row.id});
  assert.equal(+new Date(detail.date+'T'+detail.time),Math.floor(row.next/60000)*60000);
  const saved=tc.handle({action:'update',kind:'reminder',id:row.id,repeat:'once',date:detail.date,time:detail.time,
    recipients:[{to:row.recipient}],name:'检查网络日志',text:'检查网络日志'});
  assert.equal(saved.recipient,row.recipient);
  assert.equal(saved.origin,'robot');
  assert.match(await chat('查看我的提醒'),/检查网络日志/);
});
test('robot reminder commands stay scoped to their original sender and conversation',async t=>{
  const {tc,chat,sent}=fixture(t);
  assert.match(await chat('明天下午3点提醒我参加需求评审'),/已创建提醒/);
  assert.match(await chat('查看我的提醒'),/参加需求评审/);
  assert.doesNotMatch(await chat('查看我的提醒',{senderStaffId:'b'}),/参加需求评审/);
  assert.doesNotMatch(await chat('取消明天的提醒',{conversation:'group2'}),/已取消/);
  assert.match(await chat('取消明天的提醒'),/已取消/);
  const reply=await chat('5分钟后提醒我填写工时');
  const s=tc.list('schedule')[0];
  assert.ok(reply.includes(s.id.slice(0,8)));
  tc.tick(s.next);tc.tick(s.next);
  await flush();
  assert.equal(sent.length,1);
  assert.equal(sent[0].context.conversation,'group1');
  assert.equal(sent[0].title,'定时提醒');
  assert.equal(tc.list('history')[0].status,'completed');
  const weekly=await chat('每周一上午9点提醒我开例会');
  assert.match(await chat('取消提醒 '+weekly.match(/#[a-f0-9]+/)[0]),/已取消/);
});
test('scheduled rule delivery obeys policy, errors do not re-run a task, changed credentials block delivery',async t=>{
  const {tc,app,user,sent,store,responder}=fixture(t);
  tc.reminders.handle({...user,conversationType:'1',text:'普通对话'});
  const recipient=tc.handle({action:'recipients'}).targets[0].id;
  const rule=app.automation.save('rules',{name:'test',enabled:true,triggers:['a'],action:{type:'reply',text:'result'}});
  const spec={kind:'rules',targetId:rule.id,repeat:'interval',minutes:5,recipient};
  const s=tc.schedule({...spec,notify:'success'});
  tc.tick(s.next);await flush();
  assert.equal(sent.length,1);
  assert.equal(sent[0].context.senderStaffId,'a');
  assert.match(sent[0].content,/result/);
  const second=tc.get(s.id);
  responder.notifyDevelopment=async()=>{throw Error('拒绝发送');};
  tc.tick(second.next);await flush();
  assert.equal(tc.list('history')[0].status,'completed');
  assert.match(tc.list('history')[0].delivery,/拒绝发送/);
  tc.handle({action:'remove',id:s.id});
  const r=tc.schedule({kind:'reminder',name:'提醒',text:'喝水',recipient,repeat:'interval',minutes:30});
  store.write({clientId:'other',clientSecret:'mock'});
  tc.tick(r.next);await flush();
  assert.equal(tc.list('history')[0].status,'failed');
  assert.equal(sent.length,1);
});
