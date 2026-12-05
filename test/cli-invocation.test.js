'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { resolveCliInvocation } = require('../src/cli-invocation');
const { findAgentCommand } = require('../src/agent-discovery');
const { runAgent, listAgentModels } = require('../src/agent-runner');

test('native commands and macOS/Linux entry points preserve argument arrays without a shell', () => {
  const args = ['你好\n" & | %PATH% $(echo test)', '--model', 'provider/model'];
  assert.deepEqual(resolveCliInvocation('/usr/local/bin/opencode', args, { platform: 'darwin' }), { command: '/usr/local/bin/opencode', args });
  assert.deepEqual(resolveCliInvocation('C:\\Tools\\opencode.exe', args, { platform: 'win32' }), { command: 'C:\\Tools\\opencode.exe', args });
});

test('Windows npm native launchers resolve the packaged exe; broken and unknown launchers fail clearly', () => {
  const source = '@ECHO off\nCALL :find_dp0\n"%dp0%\\node_modules\\opencode-ai\\bin\\opencode.exe" %*\n';
  const entry = 'C:\\npm\\node_modules\\opencode-ai\\bin\\opencode.exe';
  const fsImpl = { readFileSync: () => source, statSync(file) { return { isFile: () => file === entry }; } };
  assert.deepEqual(resolveCliInvocation('C:\\npm\\opencode.cmd', ['models'], { platform: 'win32', fsImpl }), { command: entry, args: ['models'] });
  assert.throws(() => resolveCliInvocation('C:\\npm\\opencode.cmd', [], { platform: 'win32', fsImpl: { ...fsImpl, statSync() { throw new Error('missing'); } } }), /安装文件不存在/);
  assert.throws(() => resolveCliInvocation('C:\\npm\\opencode.cmd', [], { platform: 'win32', fsImpl: { ...fsImpl, readFileSync: () => 'echo unsupported' } }), /无法识别/);
});

test('Windows npm Node launchers run prompts literally; model listing and the runner use the same entry resolution', { skip: process.platform !== 'win32', timeout: 30000 }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'CLI 空格 & launcher-'));
  const oldPath = process.env.PATH; process.env.PATH = `${directory}${path.delimiter}${oldPath || ''}`;
  t.after(() => { process.env.PATH = oldPath; fs.rmSync(directory, { recursive: true, force: true }); });
  const entry = path.join(directory, 'node_modules', 'fake-agent', 'cli.js'); fs.mkdirSync(path.dirname(entry), { recursive: true });
  fs.writeFileSync(entry, `if(process.argv.at(-1)==='provider-error'){console.log(JSON.stringify({type:'error',error:{name:'UnknownError',data:{message:'This model is not available in your country'}}}));process.exitCode=1;} else if(process.argv[2]==='models') console.log('test/model'); else console.log(JSON.stringify({type:'result',result:JSON.stringify(process.argv.slice(2)),session_id:'shim-session'}));`);
  const shim = 'SET "_prog=node"\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%" "%dp0%\\node_modules\\fake-agent\\cli.js" %*\r\n';
  fs.writeFileSync(path.join(directory, 'opencode.cmd'), shim);
  const prompt = '中文\n"literal quotes" & echo INJECTED | %PATH% !variable! $(command)';
  const invocation = resolveCliInvocation(path.join(directory, 'opencode.cmd'), [prompt]);
  assert.equal(invocation.command, process.execPath); assert.equal(invocation.args[0], entry);
  const direct = await promisify(execFile)(invocation.command, invocation.args, { windowsHide: true });
  assert.deepEqual(JSON.parse(JSON.parse(direct.stdout).result), [prompt]);
  const result = await runAgent({ agent: 'opencode', prompt, cwd: directory, mcpContext: { directory: path.join(directory, 'data') } });
  assert.deepEqual(JSON.parse(result.output), ['run', '--format', 'json', prompt]); assert.equal(result.sessionId, 'shim-session');
  assert.deepEqual(await listAgentModels('opencode', path.join(directory, 'data')), ['test/model']);
  await assert.rejects(runAgent({ agent: 'opencode', prompt: 'provider-error', cwd: directory, mcpContext: { directory: path.join(directory, 'data') } }), /当前所选模型在所在地区不可用/);
  const broken = path.join(directory, 'old'); fs.mkdirSync(broken); fs.writeFileSync(path.join(broken, 'opencode.cmd'), shim);
  assert.equal(findAgentCommand('opencode', { env: { PATH: `${broken};${directory}`, PATHEXT: '.EXE;.CMD' }, home: directory, executable: process.execPath }), path.join(directory, 'opencode.CMD'));
});
