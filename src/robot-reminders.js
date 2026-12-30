'use strict';

const {createHash} = require('node:crypto');
const key = parts => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const pad = n => String(n).padStart(2,'0');
const dateKey = d => [d.getFullYear(),pad(d.getMonth()+1),pad(d.getDate())].join('-');
const timeLabel = ts => {
  const d = new Date(ts);
  return dateKey(d)+' '+pad(d.getHours())+':'+pad(d.getMinutes());
};
const weekdays = '日一二三四五六';
const help = '请说明提醒时间和内容，例如“明天下午3点提醒我参加评审”“每个工作日17:30提醒我填工时”“10分钟后提醒我开会”。';

function parseTime(value, now) {
  const s = value.replace(/\s/g,'').replaceAll('：',':');
  const interval = /^(每隔?|)(\d+)(分钟|小时)(后?)$/.exec(s);
  if (interval && (!!interval[1] !== !!interval[4])) {
    const minutes = Number(interval[2])*(interval[3]==='小时'?60:1);
    if (minutes<1 || minutes>43200) throw Error('时间间隔应在 1 到 43200 分钟之间');
    if (interval[1]) return {repeat:'interval',minutes};
    return {repeat:'once',at:now+minutes*60000};
  }
  const m = /^(今天|明天|后天|每天|每个?工作日|工作日|每周[一二三四五六日天]|周[一二三四五六日天]|\d{4}-\d{2}-\d{2})?(凌晨|早上|上午|中午|下午|晚上)?(\d{1,2})(?::(\d{2})|[点时](半|\d{1,2}分?)?)$/.exec(s);
  if (!m) throw Error(help);
  const [,date,period,h,mins,part] = m;
  let hour=Number(h);
  const minute = part==='半'?30:Number(mins||part?.replace('分','')||0);
  if (hour>23 || minute>59 || (period && hour>12)) throw Error(help);
  if (['下午','晚上'].includes(period) && hour<12) hour+=12;
  if (period==='中午' && hour<6) hour+=12;
  if (period==='凌晨' && hour===12) hour=0;
  const time=pad(hour)+':'+pad(minute);
  if (date==='每天') return {repeat:'daily',time};
  if (date?.endsWith('工作日')) return {repeat:'weekdays',time};
  const d=new Date(now);
  d.setHours(hour,minute,0,0);
  if (date?.includes('周')) {
    const day=weekdays.indexOf(date.at(-1).replace('天','日'));
    if (date.startsWith('每')) return {repeat:'weekly',day,time};
    d.setDate(d.getDate()+(day-d.getDay()+7)%7);
    if (+d<=now) d.setDate(d.getDate()+7);
  } else if (date?.includes('-')) return {repeat:'once',date,time};
  else d.setDate(d.getDate()+(date==='明天'?1:date==='后天'?2:!date && +d<=now?1:0));
  return {repeat:'once',date:dateKey(d),time};
}

class RobotReminders {
  constructor(center, allowed, deliver, directRobot = () => '') {
    this.center=center;
    this.allowed=allowed;
    this.deliver=deliver;
    this.directRobot=directRobot;
    this.db=center.db;
    this.profile=center.profile;
    this.db.exec('CREATE TABLE IF NOT EXISTS reminder_contacts (profile TEXT, id TEXT, value TEXT, updated INTEGER, PRIMARY KEY(profile,id))');
  }
  targets() {
    const list = this.db.prepare('SELECT id,value FROM reminder_contacts WHERE profile=? ORDER BY updated DESC').all(this.profile);
    return list.flatMap(({id,value})=>{
      const target=JSON.parse(value);
      return this.allowed(target)?[{id,label:target.label}]:[];
    });
  }
  resolve(id) {
    if (id && typeof id==='object') {
      const robotCode=this.directRobot();
      if(!robotCode || robotCode!==id.robotCode)throw Error('当前机器人不可用或身份已变化，请重新选择接收人');
      const group=id.type==='group';
      if(!group && id.type!=='user')throw Error('接收类型无效');
      const value=id.value;
      if(typeof value!=='string' || !value || value.length>256 || /[\s\x00-\x1f,，;]/.test(value))throw Error('请填写单个有效的钉钉用户 ID 或群 ID');
      const context=group ? {robotCode,conversationType:'2',conversation:value}
        : {robotCode,conversationType:'1',senderStaffId:value};
      return {context,label:(group?'群聊':'单聊')+' · '+value, recipient:{robotCode,type:id.type,value}};
    }
    const row=typeof id==='string' && this.db.prepare('SELECT value FROM reminder_contacts WHERE profile=? AND id=?').get(this.profile,id);
    const target=row && JSON.parse(row.value);
    if(!target || !this.allowed(target)) throw Error('接收会话不可用，请检查机器人身份、工号权限及回复开关');
    return target;
  }
  async send(id,title,text,noticeId) {
    const target=this.resolve(id);
    await this.deliver(target,title,text,noticeId);
  }
  handle(input,runtime,now=Date.now()) {
    if(input.source!=='dingtalk')return null;
    const {robotCode,senderStaffId,conversation}=input;
    const conversationType=String(input.conversationType);
    if(!robotCode||!senderStaffId||!conversation||!['1','2'].includes(conversationType))return null;
    const context={robotCode,senderStaffId,conversation,conversationType};
    const group=conversationType==='2';
    const label=group?'群聊 · '+(input.conversationTitle||conversation)+' · '+senderStaffId:'单聊 · '+(input.sender||senderStaffId)+' · '+senderStaffId;
    const relay=runtime?.robotDevelopmentRelay;
    const id=key([robotCode,senderStaffId,conversation,conversationType,relay?.id]);
    const target={context,label,relay};
    if(!this.allowed(target))return null;
    this.db.prepare('INSERT OR REPLACE INTO reminder_contacts VALUES (?,?,?,?)').run(this.profile,id,JSON.stringify(target),now);
    const text=String(input.text||'').trim().replace(/[。！!]+$/,'');
    const list=/^(?:查看|查询|列出)(?:我的)?(?:定时)?提醒(?:列表)?$|^我的提醒$|^提醒列表$/.test(text);
    const cancel=/^(?:取消|删除)(?:(今天|明天|后天)的?)?(?:我的)?提醒\s*#?([0-9a-f]{6,8})?$/i.exec(text);
    if(list||cancel){
      const mine=this.center.list('schedule').filter(s=>s.kind==='reminder' && s.recipient===id && s.origin==='robot' && s.next).sort((a,b)=>a.next-b.next);
      if(!mine.length)return '你在当前会话没有待执行的机器人提醒。';
      let matches=mine;
      if(cancel?.[1]){
        const date=new Date(now);
        date.setDate(date.getDate()+['今天','明天','后天'].indexOf(cancel[1]));
        matches=mine.filter(s=>s.repeat==='once' && dateKey(new Date(s.next))===dateKey(date));
      }
      if(cancel?.[2])matches=matches.filter(s=>s.id.startsWith(cancel[2].toLowerCase()));
      if(!matches.length)return '没有找到对应提醒。发送“查看我的提醒”查看编号。';
      if(cancel && (cancel[1]||cancel[2]) && matches.length===1){
        this.center.handle({action:'remove',id:matches[0].id});
        return '已取消提醒 '+matches[0].name;
      }
      return ['当前会话的提醒（按下次执行时间排序）',...matches.map(s=>'#'+s.id.slice(0,8)+' '+timeLabel(s.next)+' '+s.name.slice(0,40)), '发送“取消提醒 编号”可取消一条。'].join('\n');
    }
    const create=/^(?:请|帮我|请帮我)?(.{1,38}?)[，, ]*提醒我[，,：: ]*([\s\S]+)$/.exec(text);
    if(!create)return null;
    const raw=create[1].replace(/^(?:在|于)/,'').trim();
    if(!/^(?:今|明|后|周|每|工作日|凌晨|早上|上午|中午|下午|晚上|\d)/.test(raw))return null;
    try{
      const timing=parseTime(raw,now);
      const content=create[2].trim();
      const row=this.center.schedule({...timing,kind:'reminder',name:content.slice(0,48),text:content,recipient:id},true,now);
      return ['已创建提醒 #'+row.id.slice(0,8), '下次时间 '+timeLabel(row.next)+'（服务本地时间）', content,
        group?'将发送到当前群聊。':'将发送到当前单聊。','取消提醒 '+row.id.slice(0,8)].join('\n');
    }catch(e){return '未创建提醒。'+e.message;}
  }
}
module.exports={RobotReminders,parseTime,dateKey};
