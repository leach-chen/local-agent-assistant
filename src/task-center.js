'use strict';
const { randomUUID, createHash } = require('node:crypto');

function nextRun(schedule, now = Date.now()) {
  if (schedule.repeat === 'interval') {
    if (!Number.isInteger(schedule.minutes) || schedule.minutes < 1 || schedule.minutes > 43200) throw Error('间隔应为 1 到 43200 分钟');
    return now + schedule.minutes * 60000;
  }
  if (schedule.repeat==='once' && Number.isSafeInteger(schedule.at) && schedule.at>now && schedule.at<now+43201*60000) return schedule.at;
  if (!['once', 'daily', 'weekdays', 'weekly'].includes(schedule.repeat) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(schedule.time)) throw Error('请选择有效时间');
  if (schedule.repeat === 'once') {
    const at = new Date(schedule.date + 'T' + schedule.time);
    if (!(at.getTime() > now) || require('./robot-reminders').dateKey(at)!==schedule.date) throw Error('请选择将来的时间');
    return at.getTime();
  }
  const days = schedule.days ?? [schedule.day];
  if (schedule.repeat === 'weekly' && (!Array.isArray(days) || !days.length || !days.every(d => Number.isInteger(d) && d>=0 && d<=6))) throw Error('每周至少选择一天');
  const date = new Date(now);
  date.setHours(...schedule.time.split(':').map(Number), 0, 0);
  for (let i = 0; i < 8; i++) {
    if (date.getTime() > now && (schedule.repeat !== 'weekdays' || ![0,6].includes(date.getDay())) &&
        (schedule.repeat !== 'weekly' || days.includes(date.getDay()))) return date.getTime();
    date.setDate(date.getDate() + 1);
  }
  throw Error('请选择星期');
}

function parameters(workflow, values = {}) {
  const result = Object.create(null);
  for (const p of workflow?.parameters || []) {
    const v = Object.hasOwn(values, p.name) ? values[p.name] : p.value;
    if (typeof v !== 'string' || v.length > 500 || (p.required && !v.trim())) throw Error('请检查参数 ' + p.name);
    result[p.name] = v;
  }
  return result;
}

class TaskCenter {
  constructor(store, engine, profile, analyze) {
    this.store = store;
    this.engine = engine;
    this.profile = profile;
    this.analyze = analyze;
    this.running = new Map();
    this.db = store.db;
    this.db.exec('CREATE TABLE IF NOT EXISTS task_center(profile TEXT, id TEXT, type TEXT, created INTEGER, value TEXT, PRIMARY KEY(profile,id))');
    this.db.exec('CREATE INDEX IF NOT EXISTS task_center_time ON task_center(profile,type,created DESC)');
  }
  start() {
    for (const row of this.list('running')) this.finish(row, 'interrupted', '服务停止，任务已中断，未自动重试');
    this.timer = setInterval(() => {
      try { this.tick(); } catch (e) { console.warn('定时执行检查失败', e.message); }
    }, 10000);
    this.timer.unref();
  }
  close() {
    clearInterval(this.timer);
    for (const controller of this.running.values()) controller.abort();
    this.closed = true;
  }
  list(type, limit = 200) {
    return this.db.prepare('SELECT value FROM task_center WHERE profile=? AND type=? ORDER BY created DESC LIMIT ?')
      .all(this.profile, type, limit).map(r => JSON.parse(r.value));
  }
  get(id) {
    const row = this.db.prepare('SELECT value FROM task_center WHERE profile=? AND id=?').get(this.profile, id);
    if (!row) throw Error('记录不存在或已清理');
    return JSON.parse(row.value);
  }
  put(row) {
    if (!this.closed && this.db.open) this.db.prepare('INSERT OR REPLACE INTO task_center VALUES (?,?,?,?,?)')
      .run(this.profile, row.id, row.type, row.created, JSON.stringify(row));
    return row;
  }
  target({kind, targetId, text = '', values, revision}) {
    if (!['rules','workflows'].includes(kind) || typeof targetId !== 'string' || typeof text !== 'string' || text.length > 8000) throw Error('执行目标或输入无效');
    const entry = this.store.get(kind, targetId);
    if (!entry?.enabled || !this.store.getSettings().enabled) throw Error('执行目标已停用或已删除');
    const workflow = kind === 'workflows' ? entry : entry.action.type === 'workflow' ? this.store.get('workflows', entry.action.workflowId) : null;
    if (entry.action?.type === 'workflow' && !workflow?.enabled) throw Error('引用的工作流已停用或已删除');
    const version = createHash('sha256').update(JSON.stringify([entry,workflow])).digest('hex');
    if (revision && revision !== version) throw Error('配置已变更，请重新创建定时任务');
    return { entry, spec: { kind, targetId, name: entry.name, text, values: parameters(workflow, values), revision: version } };
  }
  schedule(body, robot=false, now=Date.now(), existingSchedule=null) {
    const reminder=body.kind==='reminder';
    const spec=reminder?{kind:'reminder',origin:robot?'robot':'web',name:body.name?.trim(),text:body.text?.trim()}:this.target(body).spec;
    if(reminder && (!spec.name || spec.name.length>80 || !spec.text || spec.text.length>3000))throw Error('请填写提醒名称和内容，分别不超过 80 和 3000 字');
    const notify=reminder?'always':body.notify||'none';
    if(!['none','always','success','failure'].includes(notify))throw Error('通知方式无效');
    if(notify!=='none'){
      const dest=this.reminders.resolve(body.recipients ?? body.recipient);
      Object.assign(spec,{recipient:dest.recipient||body.recipient,recipientLabel:dest.label,notify});
    }
    const existing=this.list('schedule');
    if(!existingSchedule && existing.filter(r=>r.next||r.repeat!=='once').length>=100)throw Error('最多保存 100 个定时任务');
    if(!existingSchedule && existing.length>=150) {
      const old=existing.reverse().find(r=>!r.next && r.repeat==='once');
      if(old)this.handle({action:'remove',id:old.id});
    }
    const {repeat,time,date,day,minutes}=body;
    const timing={repeat,time,date,day,minutes,...(robot?{at:body.at}:{})};
    if (repeat==='weekly' && body.days!==undefined) {
      if (!Array.isArray(body.days)) throw Error('请选择星期');
      timing.days=[...new Set(body.days)];
    }
    const next=nextRun(timing,now);
    const paused=existingSchedule && !existingSchedule.next && (existingSchedule.repeat!=='once' ||
      (existingSchedule.at || Date.parse(existingSchedule.date+'T'+existingSchedule.time))>now);
    if(existingSchedule?.origin==='robot' && spec.recipient?.length===1 && !spec.recipient[0].at &&
        spec.recipient[0].to===existingSchedule.recipient){
      spec.origin='robot';
      spec.recipient=existingSchedule.recipient;
    }
    return this.put({...spec,type:'schedule',id:existingSchedule?.id||randomUUID(),created:existingSchedule?.created??now,...timing,next:paused?null:next});
  }
  tick(now = Date.now()) {
    for (const s of this.list('schedule')) {
      if (!s.next || s.next > now) continue;
      const due = s.next;
      s.next = s.repeat === 'once' ? null : nextRun(s, now);
      if (!this.db.prepare('UPDATE task_center SET value=? WHERE profile=? AND id=? AND json_extract(value,\'$.next\')=?')
        .run(JSON.stringify(s), this.profile, s.id, due).changes) continue;
      try {
        if (now - due > 60000) throw Error('错过执行时间，已跳过本次');
        if(s.kind==='reminder'){
          this.launch({kind:s.kind,name:s.name,text:s.text,scheduleId:s.id,recipientLabel:s.recipientLabel},async()=>{
            await this.reminders.send(s.recipient,'定时提醒',s.name===s.text?s.text:s.name+'\n\n'+s.text,randomUUID());
            return '已提交钉钉发送';
          });
        }else this.run(s, s.id);
      } catch (e) {
        this.finish({ id:randomUUID(), created:now, name:s.name, scheduleId:s.id, targetId:s.targetId, kind:s.kind }, 'skipped', e.message);
      }
    }
  }
  run(body, scheduleId) {
    const {entry, spec} = this.target(body);
    if (this.list('running').some(r => r.targetId === spec.targetId)) throw Error('该任务正在执行，请在任务中心查看');
    const input = { text:spec.text.trim() || entry.triggers?.[0] || '', messageArgs:spec.text.trim(), params:spec.values,
      sender:scheduleId ? '本地定时执行' : '本地手动执行', senderStaffId:'' };
    const fn = spec.kind === 'rules' ? 'executeRule' : 'runWorkflow';
    const notify=scheduleId ? {notify:body.notify,recipient:body.recipient,recipientLabel:body.recipientLabel} : {};
    return this.launch({...spec,scheduleId,...notify}, (signal,onProgress) => this.engine[fn](entry,input,this.store.getSettings(),{mode:this.profile,scheduled:!!scheduleId},signal,{onProgress}));
  }
  launch(data, execute) {
    if (this.running.size >= 8) throw Error('同时运行的后台任务已达 8 个');
    const row = this.put({...data, type:'running', id:randomUUID(), created:Date.now(), status:'running', steps:[]});
    const controller = new AbortController();
    this.running.set(row.id,controller);
    const progress = (text,{step}={}) => {
      if (step?.kind !== 'workflow') return;
      row.progress = text;
      row.steps.push({title:text,status:step.status,time:Date.now()});
      this.put(row);
    };
    Promise.resolve().then(() => {
      controller.signal.throwIfAborted();
      return execute(controller.signal, progress);
    }).then(result => this.finish(row, 'completed', result), e => this.finish(row, 'failed', e.message));
    return row;
  }
  finish(row, status, text) {
    if (this.running.get(row.id)?.signal.aborted) { status = 'cancelled'; text = '已取消，已执行的操作不会撤销'; }
    this.running.delete(row.id);
    if (this.closed || !this.db.open) return;
    const notify = row.kind!=='reminder' && row.recipient && ['failed','completed'].includes(status)
      && [status==='failed'?'failure':'success','always'].includes(row.notify);
    const record=this.put({...row,type:'history',status,finished:Date.now(),output:String(text||'').slice(-64000),
      ...(notify?{delivery:'发送中'}:{})});
    if(notify)void this.notifyResult(record);
    this.db.prepare("DELETE FROM task_center WHERE profile=? AND type='history' AND id NOT IN (SELECT id FROM task_center WHERE profile=? AND type='history' ORDER BY created DESC LIMIT 200)").run(this.profile,this.profile);
  }
  async notifyResult(record) {
    const title=record.status==='completed'?'定时任务完成':'定时任务失败';
    const result=record.output.length>3000?record.output.slice(0,3000)+'…（完整结果请在任务中心查看）':record.output;
    try {
      await this.reminders.send(record.recipient,title,title+' · '+record.name+'\n\n'+result,record.id);
      record.delivery='已提交钉钉发送';
    } catch(e) { record.delivery='通知失败 · '+e.message; }
    if(!this.closed && this.db.open)this.db.prepare('UPDATE task_center SET value=? WHERE profile=? AND id=?')
      .run(JSON.stringify(record),this.profile,record.id);
  }
  handle(b) {
    switch (b.action) {
      case 'list': {
        const history = this.db.prepare("SELECT json_remove(value,'$.output','$.steps','$.text','$.values','$.revision') AS item FROM task_center WHERE profile=? AND type='history' ORDER BY created DESC LIMIT ?")
          .all(this.profile,b.full ? 200 : 5).map(r => JSON.parse(r.item));
        return {history, running:this.list('running'), schedules:b.full ? this.list('schedule') : []};
      }
      case 'run': return this.run(b);
      case 'recipients': return {targets:this.reminders.targets(),robotCode:this.reminders.directRobot()};
      case 'groups': {
        const robotCode=this.reminders.directRobot();
        if(!robotCode || b.robotCode!==robotCode)throw Error('请先配置直连机器人并启用回复');
        return require('./dingtalk-groups').searchGroups(robotCode,b.query);
      }
      case 'schedule': return this.schedule(b);
      case 'update': {
        if(!b.id)throw Error('定时任务不存在');
        const old=this.get(b.id);
        if(old.type!=='schedule'||b.kind!==old.kind||b.targetId!==old.targetId)throw Error('定时任务目标不匹配');
        return this.schedule(b,false,Date.now(),old);
      }
      case 'detail': {
        const row=this.get(b.id);
        if(row.type==='schedule' && row.repeat==='once' && row.at){
          const date=new Date(row.at);
          row.date=require('./robot-reminders').dateKey(date);
          row.time=date.toTimeString().slice(0,5);
        }
        return row;
      }
      case 'cancel': this.running.get(b.id)?.abort(); return {ok:true};
      case 'toggle': {
        const s = this.get(b.id);
        if (s.type !== 'schedule') throw Error('定时任务不存在');
        if (!s.next) {
          if(s.kind!=='reminder')this.target(s);
          if(s.recipient)this.reminders.resolve(s.recipient);
        }
        s.next = s.next ? null : nextRun(s);
        return this.put(s);
      }
      case 'remove':
        this.db.prepare("DELETE FROM task_center WHERE profile=? AND id=? AND type!='running'").run(this.profile,b.id);
        return {ok:true};
      case 'clear':
        this.db.prepare("DELETE FROM task_center WHERE profile=? AND type='history'").run(this.profile);
        return {ok:true};
      case 'diagnose': {
        if (typeof b.text !== 'string' || !b.text.trim() || b.text.length > 6000) throw Error('异常摘要无效');
        return this.launch({name:'AI 异常分析',kind:'diagnosis',text:b.text}, signal => this.analyze(b.text,signal));
      }
      default: throw Error('操作无效');
    }
  }
}
module.exports = {TaskCenter,nextRun,parameters};
