'use strict';
const fs = require('node:fs');
const path = require('node:path');
const exec = require('node:util').promisify(require('node:child_process').execFile);
const {resolveCliInvocation} = require('./cli-invocation');

async function dws(args) {
  const names = process.platform === 'win32' ? ['dws.exe','dws.cmd'] : ['dws'];
  const executable = (process.env.PATH || '').split(path.delimiter).filter(dir => path.isAbsolute(dir))
    .flatMap(dir => names.map(name => path.join(dir,name))).find(file => fs.existsSync(file));
  if (!executable) throw Error('未检测到 dws。可直接填写群 ID，或安装并登录钉钉工作台 CLI 后重启服务。');
  const invocation = resolveCliInvocation(executable, ['chat','bot','search-groups',...args]);
  try {
    const {stdout} = await exec(invocation.command, invocation.args, {windowsHide:true,timeout:12000,maxBuffer:1024*1024});
    return stdout;
  } catch {
    throw Error('无法通过 dws 查询，请检查登录状态、应用权限和 search-groups 命令支持情况。也可手动填写群 ID。');
  }
}

async function searchGroups(robotCode, query='', invoke=dws) {
  if(typeof query!=='string' || query.length>100 || /[\r\n\0]/.test(query))throw Error('群名称无效');
  const help=await invoke(['--help']);
  const flag=(...names)=>names.find(name=>new RegExp('(?:^|\\s)'+name+'(?:\\s|=|$)').test(help));
  const robot=flag('--robot-code','--robotCode','--robot_code');
  const keyword=flag('--keyword','--query','--search-key','--searchKey');
  const args=[];
  if(robot) {
    args.push(robot+'='+robotCode);
    if(keyword && query)args.push(keyword+'='+query);
  } else if(flag('--params') && help.includes('robotCode')) {
    args.push('--params',JSON.stringify({robotCode,...(query?{keyword:query}:{})}));
  } else throw Error('当前 dws 版本无法指定 robotCode，请使用群 ID。');
  if(flag('--format'))args.push('--format','json');
  else if(flag('--json'))args.push('--json');
  const raw=await invoke(args);
  let response;
  try { response=JSON.parse(raw); } catch { throw Error('dws 未返回有效的 JSON 群列表，请手动填写群 ID。'); }
  if(response?.success===false || response?.error) throw Error('dws 查询失败，请检查当前账号的机器人管理权限。');
  const groups=new Map();
  function visit(item,depth=0){
    if(!item || typeof item!=='object'||depth>6||groups.size>=100)return;
    if(item.robotCode && item.robotCode!==robotCode)return;
    const id=item.openConversationId||item.open_conversation_id||item.conversationId;
    if(typeof id==='string' && id.length<=256){
      const name=String(item.conversationTitle||item.title||item.groupName||item.name||id).slice(0,120);
      if(keyword||!query||name.includes(query))groups.set(id,{id,name});
      return;
    }
    for(const value of Object.values(item))visit(value,depth+1);
  }
  visit(response);
  return {groups:[...groups.values()]};
}
module.exports={searchGroups};
