'use strict';
const fs = require('node:fs');
const path = require('node:path');
const exec = require('node:util').promisify(require('node:child_process').execFile);
const {resolveCliInvocation} = require('./cli-invocation');

async function runDws(args) {
  const names = process.platform === 'win32' ? ['dws.exe','dws.cmd'] : ['dws'];
  const dirs = [...(process.env.PATH || '').split(path.delimiter),path.dirname(process.execPath),
    ...(process.platform==='win32' ? [process.env.APPDATA && path.join(process.env.APPDATA,'npm')] :
      ['/opt/homebrew/bin','/usr/local/bin',path.join(require('node:os').homedir(),'.local','bin')])];
  const executable = dirs.filter(dir => dir && path.isAbsolute(dir))
    .flatMap(dir => names.map(name => path.join(dir,name))).find(file => fs.existsSync(file));
  if (!executable) throw Error('未检测到 dws。可直接填写群 ID，或安装并登录钉钉工作台 CLI 后重启服务。');
  const invocation = resolveCliInvocation(executable, ['chat',...args]);
  try {
    const {stdout} = await exec(invocation.command, invocation.args, {windowsHide:true,timeout:20000,maxBuffer:2*1024*1024});
    return stdout;
  } catch (e) {
    if (/unknown (sub)?command|unknown_subcommand|未知命令/i.test([e.stdout,e.stderr].join(' ')))throw Object.assign(Error('当前 dws 版本不支持此命令，请升级 dws'),{code:'UNSUPPORTED'});
    if (/not.logged.in|unauthenticated|login.required|未登录|登录已过期/i.test([e.stdout,e.stderr].join(' ')))throw Error('dws 尚未登录或登录已过期，请先登录正确的钉钉组织');
    throw Error(e.killed?'dws 响应超时，请在钉钉核对结果':'dws 操作失败，请检查 dws 登录的组织、机器人权限和网络连接');
  }
}

async function sendMention(context, title, text, invoke=runDws) {
  const at=require('./robot-reminders').mentions(context.at);
  if(!at || context.conversationType!=='2')throw Error('请检查群聊和 @ 成员配置');
  const prefix=at==='all'?'':at.map(id=>'@'+id).join(' ')+'\n\n';
  const args=['message','send-by-bot','--robot-code='+context.robotCode,'--conversation-id='+context.conversation,
    '--title='+title,'--text='+prefix+String(text).slice(0,8000-prefix.length),
    at==='all'?'--at-all':'--at-user-ids='+at.join(','),'--format','json'];
  const raw=await invoke(args);
  let result;
  try{result=JSON.parse(raw);}catch{throw Error('dws 未返回有效发送结果，请在群中核对');}
  if(!result||result.error||result.success===false||result.executed===false||result.failedCount>0||result.data?.success===false)throw Error('dws 群提醒未成功，请核对机器人身份和群成员权限');
  return result;
}

async function searchGroups(robotCode, query='', invoke=args=>runDws(['bot','search-groups',...args]), modern=runDws) {
  if(typeof query!=='string' || query.length>100 || /[\r\n\0]/.test(query))throw Error('群名称无效');
  let help, account=false;
  try { help=await invoke(['--help']); }
  catch(e) { if(e.code!=='UNSUPPORTED')throw e; help='';account=true; }
  const flag=(...names)=>names.find(name=>new RegExp('(?:^|\\s)'+name+'(?:\\s|=|$)').test(help));
  const robot=flag('--robot-code','--robotCode','--robot_code');
  const keyword=flag('--keyword','--query','--search-key','--searchKey');
  if(help && !robot && !(flag('--params') && help.includes('robotCode')))account=true;
  const args=[];
  if(account) {
    args.push(...(query?['+chat-search','--query='+query]:['+chat-list','--types','group']),'--page-size','100','--format','json');
  } else if(robot) {
    args.push(robot+'='+robotCode);
    if(keyword && query)args.push(keyword+'='+query);
  } else if(flag('--params') && help.includes('robotCode')) {
    args.push('--params',JSON.stringify({robotCode,...(query?{keyword:query}:{})}));
  } else throw Error('当前 dws 版本无法指定 robotCode，请使用群 ID。');
  if(!account && flag('--format'))args.push('--format','json');
  else if(!account && flag('--json'))args.push('--json');
  const raw=await (account?modern:invoke)(args);
  let response;
  try { response=JSON.parse(raw); } catch { throw Error('dws 未返回有效的 JSON 群列表，请手动填写群 ID。'); }
  if(response?.success===false || response?.error) throw Error('dws 查询失败，请检查当前账号的机器人管理权限。');
  const groups=new Map();
  function visit(item,depth=0){
    if(!item || typeof item!=='object'||depth>6||groups.size>=100)return;
    if(item.robotCode && item.robotCode!==robotCode)return;
    if(item.conversationType==='direct')return;
    const id=item.openConversationId||item.open_conversation_id||item.conversationId||item.conversation_id;
    if(typeof id==='string' && id.length<=256){
      const name=String(item.conversationTitle||item.title||item.groupName||item.chatName||item.name||id).slice(0,120);
      if(account||keyword||!query||name.includes(query))groups.set(id,{id,name});
      return;
    }
    for(const value of Object.values(item))visit(value,depth+1);
  }
  visit(response);
  return {groups:[...groups.values()],...(account?{account:true,more:!!(response.hasMore||response.partial)}:{})};
}
module.exports={searchGroups,sendMention};
