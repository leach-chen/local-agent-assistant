'use strict';
const { spawn } = require('node:child_process');
function verificationConfig(store, projectId, name) {
  const project = store.getAssistantProject(projectId);
  const config = project?.runConfigs.find((c) => c.name === name && (!c.type || c.type === 'command'));
  if (!config) throw new Error('请选择项目中已保存的普通命令用于自动验收');
  return { name, command: config.command, directory: project.repositories?.[0]?.path || project.directory };
}
async function verify(store, plan, step, signal, stop) {
  signal.throwIfAborted();
  const check = verificationConfig(store, plan.projectId, step.verify.name);
  if (check.command !== step.verify.command || check.directory !== step.verify.directory)
    throw new Error('验收命令或目录已更改，请重新编辑计划并确认');
  const child = spawn(check.command, {
    shell: true,
    cwd: check.directory,
    detached: process.platform !== 'win32',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const job = { status: 'running', child };
  let output = '',
    expired = false;
  const collect = (data) => {
    output = (output + data).slice(-4000);
  };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  const cancel = () => void stop(job).catch(() => child.kill());
  const timer = setTimeout(() => {
    expired = true;
    cancel();
  }, 300000);
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const code = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    signal.throwIfAborted();
    if (expired) throw new Error('验收命令超过 5 分钟，已停止。请使用运行后会退出的测试命令。');
    return { name: check.name, code, output: output.trim() };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
  }
}
module.exports = { verify, verificationConfig };
