'use strict';
(() => {
  const $ = id => document.getElementById(id);
  const node = (tag, text, cls) => {
    const n = document.createElement(tag);
    if (text != null) n.textContent = text;
    if (cls) n.className = cls;
    return n;
  };
  const button = (text, fn) => {
    const b=node('button',text,'secondary-button');
    b.type='button';
    b.onclick=async()=>{
      b.disabled=true;
      try { await fn(); } catch(e) { alert(e.message); } finally { b.disabled=false; }
    };
    return b;
  };
  const post = (url,body)=>automationRequest(url,{method:'POST',body:JSON.stringify(body)});
  const api = async (action,data={})=>{
    try { return await post('/api/task-center',{...data,action}); }
    catch(e) {
      if (e.message==='未找到接口') throw Error('后台服务尚未加载任务中心，请重启服务后刷新页面。');
      throw e;
    }
  };
  const labels={completed:'执行完成',running:'执行中',failed:'执行失败',cancelled:'已取消',interrupted:'已中断',skipped:'已跳过'};
  const standalone=window.embeddedTool==='schedules';
  const when = t=>new Date(t).toLocaleString();
  const center=node('dialog',null,'automation-dialog tc-center');
  center.id='task-center';
  center.innerHTML='<div class="dialog-heading"><div><h2>任务中心</h2><p>本机执行 · 保留最近 200 条自动化和分析记录</p></div><button type="button" class="dialog-close" aria-label="关闭">×</button></div><div class="tc-tabs"></div><div class="tc-body"></div>';
  const tabs=center.querySelector('.tc-tabs'), body=center.querySelector('.tc-body');
  const dialog=$('automation-run-dialog'), form=$('automation-run-form'), start=$('automation-run-start'), close=$('automation-run-close');
  const text=$('automation-run-text'), inputs=$('task-inputs'), repeat=$('tc-repeat'), timing=$('tc-timing'), cancel=$('tc-cancel');
  const note=$('automation-run-note'), output=$('automation-run-output');
  document.body.append(center, dialog);
  const status=(s,error=false)=>setFormMessage('automation-run-status',s,error);
  let tab='active', detailId='', current='', seq=0, last='', catalog, unread=0;
  center.querySelector('.dialog-close').onclick=()=>center.close();
  close.onclick=()=>dialog.close();
  dialog.onclose=()=>{current='';seq++;};
  const notifyMode=$('tc-notify'),recipient=$('tc-recipient'),nameInput=$('tc-reminder-name');
  let reminder=false, recipientSeq=0;
  const addressType=$('tc-address-type'),address=$('tc-address'),help=$('tc-recipient-help');
  let robotCode='',recentTargets=[];
  const chosen=[], days=$('tc-day');
  for(const n of [1,2,3,4,5,6,0]){
    const label=node('label'),box=node('input');
    box.type='checkbox';box.value=n;
    label.append(box,node('span','周'+'日一二三四五六'[n]));days.append(label);
  }
  function updateAt(){
    const type=addressType.value;
    $('tc-at-options').hidden=!(type==='group'||type==='search'||(type==='recent'&&recentTargets.find(t=>t.id===recipient.value)?.group));
    $('tc-at-ids').hidden=$('tc-at').value!=='people';
  }
  function clearAt(){
    $('tc-at').value='';$('tc-at-ids').value='';updateAt();
  }
  $('tc-at').onchange=updateAt;
  recipient.onchange=clearAt;
  function renderChosen(){
    $('tc-selected').replaceChildren(...chosen.map((entry,i)=>{
      const line=node('div',null,'tc-line');
      line.append(node('span',entry.label+(entry.at==='all'?' @所有人':entry.at?' @'+entry.at.join('、'):'')),
        button('移除',()=>{chosen.splice(i,1);renderChosen();}));
      return line;
    }));
  }
  function pendingRecipient(){
    const type=addressType.value, manual=type==='group'||type==='user';
    const value=manual?address.value.trim():recipient.value;
    if(!value)return null;
    let at=null;
    if(!$('tc-at-options').hidden){
      if($('tc-at').value==='all')at='all';
      if($('tc-at').value==='people'){
        at=$('tc-at-ids').value.split(/[,，\s]+/).filter(Boolean);
        if(!at.length)throw Error('请填写需要 @ 的成员 userId');
      }
    }
    return {to:type==='recent'?value:{robotCode,type:type==='user'?'user':'group',value},at,
      label:manual?(type==='user'?'单聊 · ':'群聊 · ')+value:recipient.selectedOptions[0].textContent};
  }
  $('tc-add-recipient').onclick=()=>{
    try{
      const item=pendingRecipient();
      if(!item)throw Error('请选择或填写接收对象');
      if(chosen.some(x=>JSON.stringify(x.to)===JSON.stringify(item.to)))throw Error('已经添加该对象');
      chosen.push(item);renderChosen();address.value=recipient.value='';clearAt();status('');
    }catch(e){status(e.message,true);}
  };
  function paintRecipients(preferred=''){
    const type=addressType.value;
    const manual=['group','user'].includes(type);
    address.hidden=!manual;
    recipient.hidden=manual;
    $('tc-group-search').hidden=type!=='search';
    recipient.replaceChildren(new Option('请选择接收会话',''));
    if(type==='recent'){
      for(const t of recentTargets)recipient.append(new Option(t.label,t.id));
      if(preferred)recipient.value=preferred;
      help.textContent=recentTargets.length?'请核对接收对象和内容，群内所有人可见。':robotCode?'暂无会话，可选择手动填写用户 ID 或群 ID。':'请配置机器人并开启回复。连接中央服务的执行器仅支持已有会话。';
    }else if(manual){
      address.placeholder=type==='user'?'钉钉 userId':'群 openConversationId';
      help.textContent=type==='user'?'无需历史会话，请填写当前企业的用户 ID。':'请确认机器人已在群中，消息对群成员可见。';
    }else help.textContent='使用本机已登录的 dws 查询群聊。';
    clearAt();
  }
  addressType.onchange=()=>{recipientSeq++;address.value='';paintRecipients();};
  $('tc-search-groups').onclick=async()=>{
    const request=++recipientSeq;
    paintRecipients();help.textContent='正在查询群聊…';
    try{
      const {groups,account,more}=await api('groups',{robotCode,query:$('tc-keyword').value.trim()});
      if(request!==recipientSeq)return;
      for(const g of groups)recipient.append(new Option(g.name+' · '+g.id,g.id));
      help.textContent=groups.length?'请核对目标群，群内所有人可见。':'未找到匹配群聊，也可以手动填写群 ID。';
      if(account)help.textContent=(groups.length?'当前 dws 账号可见的群，请确认机器人已入群。':'当前 dws 账号未查到群，请检查登录的组织。')+(more?'仅显示前 100 条，请输入群名缩小范围。':'');
    }catch(e){if(request===recipientSeq)help.textContent=e.message;}
  };
  async function loadRecipients(){
    const active=reminder || (repeat.value && notifyMode.value!=='none');
    if(active && !$('tc-recipient-field').hidden && !addressType.disabled)return;
    const request=++recipientSeq;
    $('tc-recipient-field').hidden=!active;
    recipient.required=false;
    address.required=false;
    if(!active)return;
    addressType.disabled=true;
    recipient.replaceChildren(new Option('请选择钉钉单聊或群聊',''));
    help.textContent='正在读取会话…';
    try{
      const data=await api('recipients');
      if(request!==recipientSeq)return;
      recentTargets=data.targets;
      robotCode=data.robotCode;
      for(const opt of addressType.options)opt.disabled=opt.value!=='recent'&&!robotCode;
      if(!robotCode)addressType.value='recent';
      paintRecipients();
      addressType.disabled=false;
    }catch(e){if(request===recipientSeq)help.textContent=e.message;}
  }
  notifyMode.onchange=loadRecipients;
  repeat.onchange=()=>{
    const r=repeat.value;
    $('tc-date').hidden=r!=='once';
    $('tc-day').hidden=r!=='weekly';
    $('tc-time').hidden=!r||r==='interval';
    $('tc-minutes').parentElement.hidden=r!=='interval';
    $('tc-minutes').disabled=r!=='interval';
    $('tc-notify-field').hidden=!r||reminder;
    loadRecipients();
    start.textContent=dialog.dataset.mode==='edit'?'保存修改':reminder?'创建提醒':r?'创建定时任务':'确认执行';
    note.textContent=r?'按服务所在电脑的时间执行，需保持服务运行。错过超过一分钟将跳过。任务参数会保存在本机。':'在本机实际执行，输入与结果会保存在任务中心。关闭弹窗可继续运行，取消无法撤销已执行的操作。';
  };
  function display(job) {
    const running=job.status==='running';
    status(running ? job.progress || '正在执行…' : labels[job.status],job.status==='failed');
    cancel.hidden=!running;
    close.textContent=running?'后台运行':'关闭';
    output.hidden=running;
    output.textContent=job.output || '';
    note.textContent=running?'关闭后可在任务中心查看进度。':'执行记录已保存在任务中心。';
  }
  function run(kind,entry,defaults={},scheduled=kind==='reminder',editScheduleId='') {
    if(dialog.open)return;
    const version=++seq;
    dialog.dataset.mode=editScheduleId?'edit':scheduled?'create':'run';
    reminder=kind==='reminder';
    const workflow=kind==='workflows'?entry:automationData.workflows.find(w=>w.id===entry.action?.workflowId);
    $('automation-run-title').textContent=editScheduleId?'编辑定时任务 · '+(reminder?'钉钉提醒':entry.name):reminder?'新建钉钉提醒':(scheduled?'定时执行 · ':'立即执行 · ')+entry.name;
    $('automation-run-target').textContent=reminder?'使用当前机器人的主动消息能力，按服务所在电脑时间发送。':entry.action?actionLabel(entry.action):'工作流 · 共 '+entry.steps.length+' 步';
    const field=$('automation-run-field');
    field.hidden=!!entry.action && !['workflow','http'].includes(entry.action.type);
    field.querySelector('span').textContent=reminder?'提醒内容':'输入消息（可选）';
    text.required=reminder;text.maxLength=reminder?3000:8000;
    text.placeholder=reminder?'输入到时要发送的内容':'填写本次任务内容或参数';
    nameInput.required=reminder;
    nameInput.value=reminder?defaults.name||'':'';
    $('tc-name-field').hidden=!reminder;
    notifyMode.value='none';recipient.replaceChildren();
    $('tc-recipient-field').hidden=true;
    chosen.length=0;
    if(Array.isArray(defaults.recipient))chosen.push(...defaults.recipient);
    else if(defaults.recipient)chosen.push({to:defaults.recipient,label:defaults.recipientLabel});
    renderChosen();
    if(defaults.notify)notifyMode.value=defaults.notify;
    addressType.value='recent';address.value='';$('tc-keyword').value='';paintRecipients();
    text.value=defaults.text ?? entry.triggers?.[0] ?? '';
    inputs.replaceChildren();
    for(const p of workflow?.parameters||[]){
      const label=node('label',null,'field'), v=node('input');
      v.value=defaults.values?.[p.name] ?? p.value;
      v.dataset.param=p.name;v.required=p.required;v.maxLength=500;
      label.append(node('span',p.name+(p.required?' *':'')),v);inputs.append(label);
    }
    start.disabled=false;
    start.hidden=inputs.hidden=false;
    timing.hidden=!scheduled;
    close.textContent='取消';
    output.hidden=cancel.hidden=true;
    output.textContent='';
    repeat.options[0].disabled=repeat.options[0].hidden=scheduled;
    repeat.value=scheduled?(defaults.repeat||'once'):'';
    $('tc-date').value='';$('tc-time').value='09:00';$('tc-minutes').value=60;
    for(const box of days.querySelectorAll('input'))box.checked=(defaults.days||[defaults.day??1]).includes(Number(box.value));
    if(scheduled && defaults.repeat){
      $('tc-date').value=editScheduleId?defaults.date||'':'';
      $('tc-time').value=defaults.time||'09:00';
      $('tc-minutes').value=defaults.minutes||60;
    }
    repeat.onchange();status('');
    cancel.onclick=async()=>{ if(current)try{await api('cancel',{id:current});status('正在取消…');}catch(e){status(e.message,true);} };
    form.onsubmit=async e=>{
      e.preventDefault();
      if(start.hidden||start.disabled)return;
      start.disabled=true;
      try{
        const job=await api(editScheduleId?'update':scheduled?'schedule':'run',{
          ...(editScheduleId?{id:editScheduleId}:{}),
          kind,targetId:entry.id,text:text.value,name:nameInput.value,
          notify:notifyMode.value,recipients:scheduled&&(reminder||notifyMode.value!=='none')?[...chosen,pendingRecipient()].filter(Boolean):undefined,
          values:Object.fromEntries([...inputs.querySelectorAll('input')].map(n=>[n.dataset.param,n.value])),
          repeat:repeat.value,days:[...days.querySelectorAll('input:checked')].map(n=>Number(n.value)),date:$('tc-date').value,time:$('tc-time').value,minutes:Number($('tc-minutes').value),
        });
        if(scheduled)schedulesChanged();
        if(version!==seq)return;
        field.hidden=start.hidden=timing.hidden=inputs.hidden=true;
        $('tc-name-field').hidden=$('tc-recipient-field').hidden=$('tc-notify-field').hidden=true;
        if(scheduled){
          status(editScheduleId?'已更新':'已创建');note.textContent=job.next?'下次执行 '+when(job.next)+' · 可在任务中心管理':'任务已保存，仍处于暂停状态。';close.textContent='关闭';
        } else {
          current=job.id;display(job);watch(job.id);
        }
      }catch(err){status(err.message,true);start.disabled=false;}
    };
    dialog.showModal();
  }
  async function watch(id) {
    try{
      const row=await api('detail',{id});
      if(id!==current)return;
      display(row);
      if(row.status==='running')setTimeout(()=>watch(id),850);
      else current='';
    }catch(e){if(current===id)status(e.message,true);}
  }
  const getCatalog=async()=>catalog=await automationRequest('/api/automation');
  async function again(id) {
    const record=await api('detail',{id});
    if(record.kind==='reminder')return run('reminder',{},record);
    const data=await getCatalog();
    const entry=data[record.kind]?.find(x=>x.id===record.targetId);
    if(!entry?.enabled)throw Error('目标已停用或删除');
    automationData.workflows=data.workflows;
    run(record.kind,entry,record,record.type==='schedule');
  }
  async function editSchedule(id) {
    const record=await api('detail',{id});
    if(record.type!=='schedule')throw Error('定时任务不存在');
    if(record.kind==='reminder')return run('reminder',{},record,true,id);
    const data=await getCatalog();
    const entry=data[record.kind]?.find(x=>x.id===record.targetId);
    if(!entry?.enabled)throw Error('目标已停用或删除，无法编辑此定时任务');
    automationData.workflows=data.workflows;
    run(record.kind,entry,record,true,id);
  }
  function commands(){
    const list=[{title:'任务中心',detail:'查看进度、定时任务与执行历史',icon:'◷',shortcut:'任务',run:()=>open()}];
    for(const kind of ['rules','workflows'])for(const x of catalog?.[kind]||[]){
      if(!x.enabled)continue;
      list.push({title:x.name,detail:'立即执行',icon:'▷',shortcut:kind==='rules'?'规则':'工作流',run:()=>{
        automationData.workflows=catalog.workflows;
        run(kind,x);
      }});
    }
    for(const p of assistantProjects)list.push({title:p.name,icon:'▤',shortcut:'项目',detail:'新建项目对话',run:()=>createNewAssistantChat(p.id)});
    for(const c of assistantState.chats.slice(0,5))if(!$('assistant-command-search').value)list.push({title:c.title,icon:'◎',shortcut:'对话',detail:'切换到已有对话',run:()=>activateAssistantChat(c)});
    return list;
  }
  async function refreshCommands(){
    try {await getCatalog();if($('assistant-command-palette').open)renderAssistantCommandList($('assistant-command-search').value);}catch{}
  }
  let scope=null, schedulesByTarget=null, scheduleTimer, scheduleRequest=0;
  const channel=window.BroadcastChannel && new BroadcastChannel('automation-schedules');
  const forEntry=(s,target)=>s.kind===target.kind && s.targetId===target.entry.id;
  const scheduleKey=(kind,id)=>kind+':'+id;
  const hasSchedule=(kind,id)=>schedulesByTarget?.has(scheduleKey(kind,id));
  const isPaused=s=>!s.next && (s.repeat!=='once' || (s.at || Date.parse(s.date+'T'+s.time))>Date.now());
  function paintSchedule(b){
    const target=b.targetEntry;
    const items=schedulesByTarget?.get(scheduleKey(target.kind,target.entry.id)) || [];
    const next=items.filter(s=>s.next).sort((a,b)=>a.next-b.next)[0]?.next;
    const paused=items.some(isPaused);
    const disabled=!target.entry.enabled || !automationData.settings.enabled;
    const count=items.length>1?' ×'+items.length:'';
    let label='定时执行';
    if(items.length){
      label=next?'已定时':paused?'定时已暂停':'定时已结束';
      if(disabled && next)label='定时不可用';
      label+=count;
      if(next && !disabled)label+=' · 下次 '+new Date(next).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false});
    }
    b.disabled=disabled && !items.length;
    b.classList.toggle('scheduled',!!next && !disabled);
    if(b.textContent!==label)b.textContent=label;
    b.title=items.length?'管理定时任务 · '+target.entry.name:b.disabled?'请先启用此项':'新建定时任务 · '+target.entry.name;
  }
  function addScheduleButton(meta,kind,entry){
    const b=node('button',null,'automation-schedule');
    b.type='button';
    b.targetEntry={kind,entry};
    b.onclick=()=>{
      if(hasSchedule(kind,entry.id))open('schedule',b.targetEntry);
      else run(kind,entry,{},true);
    };
    paintSchedule(b);
    meta.append(b);
  }
  function updateSchedules(rows){
    const schedules=rows.filter(s=>s.kind!=='reminder');
    const previous=schedulesByTarget;
    schedulesByTarget=new Map();
    for(const s of schedules){
      const key=scheduleKey(s.kind,s.targetId);
      if(!schedulesByTarget.has(key))schedulesByTarget.set(key,[]);
      schedulesByTarget.get(key).push(s);
    }
    if(!previous || previous.size!==schedulesByTarget.size || [...previous.keys()].some(key=>!schedulesByTarget.has(key))){
      document.dispatchEvent(new Event('automation-schedule-targets-changed'));
    }
    document.querySelectorAll('.automation-schedule').forEach(paintSchedule);
    clearTimeout(scheduleTimer);
    const due=Math.min(...schedules.filter(s=>s.next).map(s=>s.next));
    if(Number.isFinite(due) && $('automation-page').getClientRects().length){
      scheduleTimer=setTimeout(refreshSchedules,Math.min(2147483647,Math.max(10000,due-Date.now()+10500)));
    }
  }
  async function refreshSchedules(){
    if(!$('automation-page').getClientRects().length)return;
    const request=++scheduleRequest;
    try {
      const data=await api('list',{full:true});
      if(request===scheduleRequest)updateSchedules(data.schedules);
    } catch {
      if(request===scheduleRequest && !schedulesByTarget){
        for(const b of document.querySelectorAll('.automation-schedule'))b.textContent='定时状态加载失败';
      }
    }
  }
  function schedulesChanged(){
    channel?.postMessage('changed');
    if(center.open)refresh();
    else refreshSchedules();
  }
  if(channel)channel.onmessage=()=>center.open?refresh():refreshSchedules();
  async function chooseTask(){
    const picker=node('dialog',null,'automation-dialog tc-center');
    const kind=node('select'),target=node('select'),hint=node('p');
    kind.setAttribute('aria-label','任务类型');
    target.setAttribute('aria-label','执行目标');
    kind.append(new Option('钉钉提醒','reminder'),new Option('本地规则','rules'),new Option('工作流','workflows'));
    const next=button('下一步',()=>{
      const type=kind.value;
      const entry=type==='reminder'?{}:catalog[type].find(x=>x.id===target.value);
      if(!entry)return;
      picker.close();
      run(type,entry,{},true);
    });
    function describe(){
      const type=kind.value;
      const entry=catalog?.[type]?.find(x=>x.id===target.value);
      next.disabled=type!=='reminder'&&!entry;
      hint.textContent=type==='reminder'?'在指定时间发送单聊或群聊消息。':!entry?'请先在本地控制中创建并启用对应条目。':
        entry.action?actionLabel(entry.action):'工作流 · 共 '+entry.steps.length+' 步';
    }
    kind.onchange=async()=>{
      target.replaceChildren();target.hidden=kind.value==='reminder';
      if(target.hidden)return describe();
      next.disabled=true;hint.textContent='正在读取可用条目…';
      const type=kind.value;
      try{
        const data=await getCatalog();
        if(kind.value!==type)return;
        automationData.workflows=data.workflows;
        target.replaceChildren(...data[type].filter(x=>x.enabled).reverse().map(x=>new Option(x.name,x.id)));
        describe();
      }catch(e){hint.textContent=e.message;}
    };
    target.onchange=describe;
    const footer=node('div',null,'dialog-actions');
    footer.append(button('取消',()=>picker.close()),next);
    picker.append(node('h3','新建定时任务'),kind,target,hint,footer);
    document.body.append(picker);picker.onclose=()=>picker.remove();
    kind.onchange();picker.showModal();
  }
  function open(key='active',target=null){
    scope=target;
    tab=key;detailId='';last='';unread=0;
    if(!center.open)standalone?center.show():center.showModal();
    tabs.replaceChildren();
    for(const [key,label] of Object.entries(standalone?{schedule:'任务列表',history:'执行历史'}:{active:'运行中',schedule:'定时任务',history:'执行历史',assist:'主动协助'})){
      const b=button(label,()=>open(key));b.classList.toggle('active',tab===key);tabs.append(b);
    }
    body.replaceChildren(node('p','读取中…'));
    if(tab==='schedule' && scope){
      const add=button('＋ 新建定时任务',()=>run(target.kind,target.entry,{},true));
      add.disabled=!target.entry.enabled || !automationData.settings.enabled;
      tabs.append(add);
    }else if(tab==='schedule')tabs.append(button('＋ 新建定时任务',chooseTask));
    center.querySelector('h2').textContent=scope?'定时任务 · '+scope.entry.name:'任务中心';
    center.querySelector('.dialog-heading p').textContent=scope?'仅显示这条指令的计划，点击「定时任务」查看全部。':'本机执行 · 保留最近 200 条自动化和分析记录';
    if(standalone){
      center.querySelector('h2').textContent='定时任务';
      center.querySelector('.dialog-heading p').textContent='按本机时间执行提醒、规则和工作流，需保持后台服务运行。';
    }
    if(tab==='assist')settings();
    refresh();
  }
  $('task-center-open').onclick=$('automation-tasks').onclick=()=>open();
  const modify=async(action,id)=>{
    await api(action,{id});
    if(tab==='schedule')channel?.postMessage('changed');
    open(tab,scope);
  };
  async function stop(r){
    if(!confirm('停止「'+r.name+'」？已执行的操作不会撤销。'))return;
    if(r.source==='robot')await post('/api/messages/'+r.id+'/stop',{});
    else if(r.source==='assistant')await post('/api/assistant/tasks/'+r.id+'/stop',{chatId:r.chatId});
    else if(r.source==='project')await post('/api/assistant/projects/'+r.projectId+'/run/stop',{runId:r.id});
    else await api('cancel',{id:r.id});
    refresh();
  }
  function groupedSchedules(rows,running){
    const jobs=new Map(running.filter(r=>r.scheduleId).map(r=>[r.scheduleId,r]));
    const groups=new Map(['执行中','周期任务','单次待执行','已暂停','已结束'].map(label=>[label,[]]));
    for(const r of rows){
      const label=jobs.has(r.id)?'执行中':!r.next?(isPaused(r)?'已暂停':'已结束'):r.repeat==='once'?'单次待执行':'周期任务';
      groups.get(label).push(r);
    }
    const open=new Map([...body.querySelectorAll('details[data-group]')].map(d=>[d.dataset.group,d.open]));
    return [...groups].filter(([,items])=>items.length).map(([label,items])=>{
      const group=node('details',null,'tc-group');
      group.dataset.group=label;
      group.open=open.get(label)??!['已暂停','已结束'].includes(label);
      group.append(node('summary',label+' · '+items.length));
      items.sort((a,b)=>(a.next||Infinity)-(b.next||Infinity)||b.created-a.created);
      for(const r of items)group.append(card(r,jobs.get(r.id)));
      return group;
    });
  }
  function groupedHistory(rows){
    const groups=new Map([['定时执行',[]],['手动执行',[]]]);
    for(const r of rows)groups.get(r.scheduleId?'定时执行':'手动执行').push(r);
    const open=new Map([...body.querySelectorAll('details[data-history-group]')].map(d=>[d.dataset.historyGroup,d.open]));
    return [...groups].filter(([,items])=>items.length).map(([label,items])=>{
      const group=node('details',null,'tc-group');
      group.dataset.historyGroup=label;
      group.open=open.get(label) ?? true;
      group.append(node('summary',label+' · '+items.length));
      for(const r of items)group.append(card(r));
      return group;
    });
  }
  function card(r,job){
    const row=node('article',null,'tc-row'), copy=node('div'), actions=node('div',null,'tc-line');
    const label=job?'执行中':r.type==='schedule'?(r.next?'下次 '+when(r.next):isPaused(r)?'已暂停':'已结束'):labels[r.status]||'运行中';
    const elapsed=r.created ? Math.max(0,Math.floor(((r.finished||Date.now())-(typeof r.created==='number'?r.created:Date.parse(r.created)))/1000)) : 0;
    const sub=r.type==='schedule' ? ({once:'单次',daily:'每天',weekly:'每周'+(r.days||[r.day]).map(n=>'日一二三四五六'[n]).join('、'),weekdays:'周一至周五',interval:'每 '+r.minutes+' 分钟'})[r.repeat] :
      [r.scheduleId?'定时':'',r.created?when(r.created):'',elapsed+' 秒',r.progress].filter(Boolean).join(' · ');
    const kind={reminder:'提醒',rules:'规则',workflows:'工作流'}[r.kind];
    copy.append(node('strong',(kind && (r.scheduleId||r.type==='schedule')?kind+' · ':'')+r.name),node('small',label+' · '+sub,r.status==='failed'?'error-text':''));
    if(r.recipientLabel)copy.append(node('small','钉钉 · '+r.recipientLabel+(r.delivery?' · '+r.delivery:'')));
    if(!r.source)actions.append(button('详情',()=>detail(job?.id||r.id)));
    if(job)actions.append(button('停止本次',()=>stop(job)));
    if(r.source==='project')actions.append(button('日志',async()=>{
      const snap=await automationRequest('/api/assistant/projects/'+r.projectId+'/run/status');
      detailId=r.id;
      body.replaceChildren(button('返回',()=>open()),node('pre',(snap.output||[]).join('\n')||'暂无输出'));
    }));
    const chat=assistantState.chats.find(c=>c.id===r.chatId);
    if(chat)actions.append(button('会话',()=>{center.close();return activateAssistantChat(chat);}));
    if(r.type==='schedule' && (r.next||isPaused(r)))actions.append(button(r.next?'暂停':'启用',()=>modify('toggle',r.id)));
    if(r.type==='schedule')actions.append(button('编辑',()=>editSchedule(r.id)));
    if(r.type==='history' && ['rules','workflows'].includes(r.kind))actions.append(button('重跑',()=>again(r.id)));
    if(r.source||r.type==='running')actions.append(button('停止',()=>stop(r)));
    else if(!job)actions.append(button('删除',()=>confirm('确认删除这条记录？')&&modify('remove',r.id)));
    row.append(copy,actions);return row;
  }
  async function detail(id){
    detailId=id;
    const r=await api('detail',{id});
    if(detailId!==id)return;
    const header=node('div',null,'tc-line');
    header.append(button('返回',()=>open(tab,scope)),node('strong',r.name+' · '+(labels[r.status]||'定时任务')));
    if(r.type==='running')header.append(button('刷新',()=>detail(id)),button('停止',()=>stop(r)));
    const log=(r.steps||[]).map(s=>when(s.time)+'  '+s.title+' · '+labels[s.status]).join('\n');
    const modeLabel={success:'成功通知',failure:'失败通知',always:'每次通知'};
    const data=[r.recipientLabel && ('钉钉 · '+r.recipientLabel+' · '+(r.delivery||modeLabel[r.notify]||'')),r.text, Object.keys(r.values||{}).length?JSON.stringify(r.values):'',log,r.output].filter(Boolean).join('\n\n');
    if(r.kind==='diagnosis'&&r.status==='completed')header.append(button('保存为知识记忆',()=>remember(r.output)));
    else if(r.status==='failed')header.append(button('分析失败原因',()=>diagnose(data)));
    if(r.type==='schedule')header.append(button('按此新建',()=>again(id)));
    body.replaceChildren(header,node('pre',data||'暂无输出'));
  }
  let latest=Date.now(),busy=false;
  async function refresh(){
    if(busy){if(center.open)setTimeout(refresh,400);return;}
    busy=true;
    try{
      const full=center.open && !detailId;
      const data=await api('list',{full});
      if(full)updateSchedules(data.schedules);
      const live=[...data.running,...data.live];
      if(window===top){
        for(const r of data.history.filter(r=>r.finished>latest)){
          unread++;
          notify(r.name+' · '+labels[r.status]);
          if(r.status==='failed' && r.kind!=='diagnosis' && enabled('sense')){
            const record=await api('detail',{id:r.id});
            anomaly('自动化失败',record.name+'\n'+record.output);
          }
        }
        latest=Math.max(latest,...data.history.map(r=>r.finished));
      }
      $('task-center-open').querySelector('span').textContent='任务中心'+(live.length?' · '+live.length:unread?' •':'');
      if(!full||!center.open||detailId||tab==='assist')return;
      const rows=scope?data.schedules.filter(s=>forEntry(s,scope)):tab==='active'?live:tab==='schedule'?data.schedules:standalone?data.history.filter(r=>r.scheduleId):data.history;
      const hash=tab+JSON.stringify(rows)+(tab==='schedule'?JSON.stringify(data.running.map(r=>r.scheduleId)):'');
      if(hash===last&&tab!=='active')return;
      last=hash;
      body.replaceChildren(...(tab==='schedule'?groupedSchedules(rows,data.running):tab==='history'?groupedHistory(rows):rows.map(r=>card(r))));
      if(!rows.length)body.append(node('p',scope?'此项暂无定时任务。':tab==='schedule'?'点击「新建定时任务」，选择钉钉提醒、本地规则或工作流。':tab==='active'?'当前没有运行中的任务。':'暂无执行历史。'));
      if(!standalone&&rows.length&&tab==='history')body.append(button('清空历史',()=>confirm('删除本机自动化和分析历史？')&&modify('clear')));
    }catch(e){if(center.open&&!detailId)body.textContent=e.message;}
    finally{busy=false;}
  }

  const enabled=key=>localStorage.getItem('tc-'+key)==='1';
  const incidents=[];
  const recent=new Map();
  function notify(message,action){
    if(enabled('notify')&&window.Notification?.permission==='granted'){
      try{new Notification(message,{tag:'tc-'+message});}catch{}
    }
    document.querySelector('.tc-notice')?.remove();
    const toast=button(message,()=>{toast.remove();(action||(()=>open('history')))();});
    toast.classList.add('tc-notice');document.body.append(toast);
    setTimeout(()=>toast.remove(),6500);
  }
  async function remember(result){
    const title=prompt('记忆标题（保存到全局知识记忆）');
    if(!title)return;
    const content=node('textarea');
    content.value=result.slice(0,8000);content.rows=10;
    const editor=node('dialog',null,'automation-dialog tc-center');
    editor.append(node('h3','确认知识记忆 · '+title),content,button('取消',()=>editor.close()),button('保存',async()=>{
      await post('/api/assistant/development-knowledge',{scope:'global',kind:'pitfall',title,content:content.value});
      editor.close();notify('已保存到知识记忆');
    }));
    editor.onclose=()=>editor.remove();document.body.append(editor);editor.showModal();
  }
  async function diagnose(value,automatic=false){
    if(!automatic&&!confirm('将以下摘要发送到全局配置的模型进行只读分析，并保存分析结果？\n\n'+value.slice(0,6000)))return;
    await api('diagnose',{text:value.slice(0,6000)});
    if(!automatic)open();
  }
  function anomaly(source,value){
    if(!enabled('sense'))return;
    if(window!==top && top.taskCenter)return top.taskCenter.anomaly(source,value);
    if(Date.now()-(recent.get(source)||0)<60000)return;
    recent.set(source,Date.now());
    const sample=(source+'\n'+String(value).slice(-3000)).replace(/(authorization|cookie|password|token|api[_-]?key)["'\s]*[:=][^\n]*/ig,'$1=***');
    incidents.unshift({sample,time:Date.now()});incidents.length=Math.min(incidents.length,20);
    if(enabled('auto')){
      diagnose(sample,true).catch(e=>notify(e.message));
      notify(source+' · 已提交 AI 分析',()=>open());
    }else notify(source+' · 查看异常',()=>open('assist'));
    if(center.open && tab==='assist')settings();
  }
  function settings(){
    body.replaceChildren();
    for(const [key,label] of [['notify','桌面通知（需保持页面打开）'],['sense','发现项目运行失败、工作流失败、网络错误及 Android 崩溃时提醒'],['auto','自动将异常摘要提交给全局模型分析（每类每分钟最多一次）']]){
      const check=node('input');check.type='checkbox';check.checked=enabled(key);
      const line=node('label',null,'tc-line');line.append(check,node('span',label));
      check.onchange=async()=>{
        if(check.checked&&key==='notify'&&await window.Notification?.requestPermission()!=='granted')check.checked=false;
        if(check.checked&&key==='auto'){
          if(!confirm('日志或错误内容可能含敏感数据。开启后将自动发送给配置的模型，可能产生费用。'))check.checked=false;
          else localStorage.setItem('tc-sense','1');
        }
        if(!check.checked&&key==='sense')localStorage.removeItem('tc-auto');
        localStorage.setItem('tc-'+key,check.checked?'1':'0');settings();
      };
      body.append(line);
    }
    body.append(node('p','异常摘要暂存在当前页面。分析完成后可在执行历史中查看结果，确认后保存为知识记忆。'));
    for(const i of incidents){
      const row=node('details',null,'tc-params');
      row.append(node('summary',when(i.time)+' · '+i.sample.split('\n')[0]),node('pre',i.sample),button('AI 分析',()=>diagnose(i.sample)));
      body.append(row);
    }
  }
  function acceptance(id){
    const p=assistantProjects.find(x=>x.id===id);
    if(!p)return null;
    const saved=JSON.parse(localStorage.getItem('tc-check-'+id)||'null');
    return saved && p.runConfigs?.some(c=>c.name===saved.name && c.command===saved.command) ? saved : null;
  }
  $('tc-accept').onclick=()=>{
    const p=assistantProjects.find(x=>x.id===activeAssistantChat().projectId);
    if(!p)return;
    const edit=node('dialog',null,'automation-dialog tc-center');
    const select=node('select'), box=node('input'),label=node('label',null,'tc-line');
    const prior=acceptance(p.id);
    select.append(new Option('关闭自动验收',''));
    for(const c of p.runConfigs||[])if(!c.type||c.type==='command')select.append(new Option(c.name+' · '+c.command,c.name));
    select.value=prior?.name||'';
    box.type='checkbox';box.checked=!!prior?.repair;
    label.append(box,node('span','失败后让 AI 修复并复验一次'));
    edit.append(node('h3','自动验收 · '+p.name),node('p','选择项目中会自行退出的测试命令。普通对话每次发送前确认，超时 5 分钟。多步骤计划使用各自的验收配置。'),select,label,
      button('取消',()=>edit.close()),button('保存',()=>{
        const c=p.runConfigs.find(x=>x.name===select.value);
        if(c)localStorage.setItem('tc-check-'+p.id,JSON.stringify({name:c.name,command:c.command,repair:box.checked}));
        else localStorage.removeItem('tc-check-'+p.id);
        edit.close();
      }));
    document.body.append(edit);edit.onclose=()=>edit.remove();edit.showModal();
  };
  window.taskCenter={open,run,commands,refreshCommands,anomaly,acceptance,addScheduleButton,refreshSchedules,hasSchedule};
  if(standalone){
    center.classList.add('tc-standalone');
    center.querySelector('.dialog-close').hidden=true;
    document.querySelector('.app-shell').hidden=true;
    open('schedule');
  }
  if($('automation-page').getClientRects().length)refreshSchedules();
  if(window===top) setInterval(refresh,5000);
  else setInterval(()=>{if(center.open)refresh();},3000);
})();
