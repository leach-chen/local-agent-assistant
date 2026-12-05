'use strict';

const { spawn } = require('node:child_process');
const { temporaryEnvironment } = require('./app-paths');

class WindowsNativeHelper {
  constructor({ spawnProcess = spawn, command = () => require('./local-directories').directoryPickerCommand('win32', true) } = {}) {
    this.spawnProcess = spawnProcess;
    this.command = command;
    this.child = null;
    this.ready = null;
    this.pending = new Map();
    this.sequence = 0;
  }

  reference(active) {
    for (const stream of [this.child, this.child?.stdin, this.child?.stdout, this.child?.stderr]) {
      if (active) stream?.ref?.();
      else stream?.unref?.();
    }
  }

  start() {
    if (this.ready) return this.ready;
    const command = this.command();
    const child = this.spawnProcess(command.file, command.args, { windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'], env: temporaryEnvironment() });
    this.child = child;
    let output = '';
    let errors = '';
    let rejectReady;
    let resolveReady;
    let initialized = false;
    this.ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
    this.rejectStartup = rejectReady;
    const timeout = setTimeout(() => fail(new Error('系统窗口初始化超时，请重新点击。')), 30000);
    this.startupTimeout = timeout;
    timeout.unref?.();
    const fail = (error) => {
      clearTimeout(timeout);
      if (this.child !== child) return;
      this.child = null;
      this.ready = null;
      this.rejectStartup = null;
      rejectReady(error);
      for (const item of this.pending.values()) item.reject(error);
      this.pending.clear();
      child.kill();
    };
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { errors = (errors + chunk).slice(-8192); });
    child.on('error', () => fail(new Error('无法启动 Windows 系统窗口服务。')));
    child.on('exit', (code) => fail(new Error(initialized ? '系统窗口服务已退出，请重试。' : `无法初始化系统窗口服务${code === null ? '' : `（${code}）`}。${errors ? '请检查系统是否允许启动 PowerShell。' : ''}`)));
    child.stdin.on('error', () => fail(new Error('系统窗口连接已断开，请重试。')));
    child.stdout.on('data', (chunk) => {
      output += chunk;
      if (output.length > 128 * 1024) { fail(new Error('系统窗口返回内容异常。')); return; }
      let newline;
      while ((newline = output.indexOf('\n')) >= 0) {
        const line = output.slice(0, newline).trim();
        output = output.slice(newline + 1);
        if (!line) continue;
        let message;
        try { message = JSON.parse(line); }
        catch { fail(new Error('系统窗口返回格式异常。')); return; }
        if (message.ready) {
          initialized = true;
          this.rejectStartup = null;
          clearTimeout(timeout);
          resolveReady();
          if (!this.pending.size) this.reference(false);
          continue;
        }
        const pending = this.pending.get(message.id);
        if (!pending) continue;
        this.pending.delete(message.id);
        if (message.ok) pending.resolve(message);
        else pending.reject(new Error(message.error || '系统窗口操作失败。'));
        if (!this.pending.size) this.reference(false);
      }
    });
    return this.ready;
  }

  async request(action, data = {}) {
    await this.start();
    this.reference(true);
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child.stdin.write(`${JSON.stringify({ ...data, id, action })}\n`);
    });
  }

  close() {
    const child = this.child;
    this.child = null;
    this.ready = null;
    clearTimeout(this.startupTimeout);
    this.rejectStartup?.(new Error('系统窗口服务已关闭。'));
    this.rejectStartup = null;
    for (const item of this.pending.values()) item.reject(new Error('系统窗口服务已关闭。'));
    this.pending.clear();
    child?.kill();
  }
}

let shared;
function windowsNativeHelper() { return shared ||= new WindowsNativeHelper(); }
function warmSystemWindows() { return process.platform === 'win32' ? windowsNativeHelper().start() : Promise.resolve(); }
function closeSystemWindows() { shared?.close(); }

module.exports = { WindowsNativeHelper, windowsNativeHelper, warmSystemWindows, closeSystemWindows };
