'use strict';

const { spawn, execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { WebSocketServer, WebSocket } = require('ws');
const { URL } = require('node:url');

const execFileAsync = promisify(execFile);
const MAX_SESSIONS = 6;
const MAX_QUERY_LENGTH = 200;
const HISTORY_LIMIT = 10000;

function resolveAdbPath() {
  const executable = process.platform === 'win32' ? 'adb.exe' : 'adb';
  const candidates = [
    process.env.ADB_PATH,
    process.env.ANDROID_HOME && path.join(process.env.ANDROID_HOME, 'platform-tools', executable),
    process.env.ANDROID_SDK_ROOT && path.join(process.env.ANDROID_SDK_ROOT, 'platform-tools', executable),
    process.platform === 'win32' && process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Android', 'Sdk', 'platform-tools', executable),
    process.platform === 'darwin' && path.join(os.homedir(), 'Library', 'Android', 'sdk', 'platform-tools', executable),
    process.platform !== 'win32' && process.platform !== 'darwin' && path.join(os.homedir(), 'Android', 'Sdk', 'platform-tools', executable),
    'adb',
  ].filter(Boolean);
  return candidates.find(candidate => candidate === 'adb' || fs.existsSync(candidate)) || 'adb';
}

function send(socket, data) {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(data));
}

function adbArguments(serial, args = []) {
  return serial ? ['-s', serial, ...args] : args;
}

async function runAdb(args, options = {}) {
  const result = await execFileAsync(resolveAdbPath(), args, { windowsHide: true, timeout: 12000, maxBuffer: 2 * 1024 * 1024, ...options });
  return String(result.stdout || '');
}

async function listAndroidDevices({ includeUnavailable = false } = {}) {
  const output = await runAdb(['devices', '-l']);
  return output.split(/\r?\n/).slice(1).map(line => line.trim()).filter(line => /^\S+\s+(device|unauthorized|offline)(?:\s|$)/.test(line)).map(line => {
    const parts = line.split(/\s+/);
    const serial = parts[0];
    const model = (parts.find(part => part.startsWith('model:')) || '').slice(6).replace(/_/g, ' ');
    const product = (parts.find(part => part.startsWith('product:')) || '').slice(8);
    return { serial, model, product, label: model || serial, state: parts[1] };
  }).filter(device => includeUnavailable || device.state === 'device');
}

async function listInstalledAndroidPackages(serial) {
  // Restrict the picker to user-installed apps. System services generate many
  // background processes and are rarely useful as an application log target.
  const output = await runAdb(adbArguments(serial, ['shell', 'pm', 'list', 'packages', '-3']));
  return output.split(/\r?\n/).map(line => line.trim().replace(/^package:/, '')).filter(Boolean).sort();
}

async function listAndroidPackages(serial) {
  const installed = await listInstalledAndroidPackages(serial);
  const installedSet = new Set(installed);
  const output = await runAdb(adbArguments(serial, ['shell', 'ps', '-A']));
  const running = new Set();
  for (const line of output.split(/\r?\n/)) {
    const tokens = line.trim().split(/\s+/).filter(Boolean);
    for (const token of tokens) {
      const processName = token.replace(/:.*$/, '');
      if (installedSet.has(processName)) {
        running.add(processName);
        break;
      }
    }
  }
  return [...running].sort();
}

async function resolvePackagePid(serial, packageName) {
  if (!packageName) return '';
  const output = await runAdb(adbArguments(serial, ['shell', 'pidof', '-s', packageName]));
  return output.trim().split(/\s+/)[0] || '';
}

function validOrigin(request) {
  const origin = request.headers.origin;
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    const expected = request.socket?.encrypted ? 'https:' : 'http:';
    return parsed.protocol === expected && parsed.host === request.headers.host
      && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
  } catch { return false; }
}

function attachAndroidLogcat(server) {
  const sessions = new Map();
  const webSockets = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });

  server.on('upgrade', (request, socket, head) => {
    let url;
    try { url = new URL(request.url, 'http://localhost'); } catch { socket.destroy(); return; }
    if (url.pathname !== '/android-logcat') return;
    if (!validOrigin(request)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); socket.destroy(); return;
    }
    if (sessions.size >= MAX_SESSIONS) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n'); socket.destroy(); return;
    }
    webSockets.handleUpgrade(request, socket, head, webSocket => webSockets.emit('connection', webSocket, request));
  });

  webSockets.on('connection', socket => {
    const session = { process: null, started: false };
    sessions.set(socket, session);
    send(socket, { type: 'connected' });
    socket.on('message', async raw => {
      let message;
      try { message = JSON.parse(raw.toString()); } catch { send(socket, { type: 'error', message: '消息格式无效' }); return; }
      if (message.type !== 'start' || session.started) return;
      const serial = typeof message.serial === 'string' ? message.serial.trim().slice(0, 200) : '';
      const packageName = typeof message.packageName === 'string' ? message.packageName.trim().slice(0, 200) : '';
      const query = typeof message.query === 'string' ? message.query.trim().slice(0, MAX_QUERY_LENGTH) : '';
      try {
        const args = adbArguments(serial, ['logcat', '-v', 'threadtime']);
        // The unfiltered viewer only retains the newest 10k entries. Avoid
        // replaying the entire phone buffer alongside the scrcpy startup.
        if (message.batch && !packageName && !query) args.push('-T', String(HISTORY_LIMIT));
        if (packageName) {
          const pid = await resolvePackagePid(serial, packageName);
          if (!pid) throw new Error(`未找到应用 ${packageName} 的进程，请先启动应用`);
          args.splice(args.length, 0, '--pid', pid);
        }
        if (socket.readyState !== WebSocket.OPEN) return;
        if (query) session.query = query.toLocaleLowerCase();
        session.process = spawn(resolveAdbPath(), args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
        session.started = true;
        send(socket, { type: 'started', serial, packageName, query });
        let buffer = '';
        const emitLines = chunk => {
          buffer += chunk;
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() || '';
          const batch = lines.filter(line => line && (!session.query || line.toLocaleLowerCase().includes(session.query)));
          if (!batch.length) return;
          if (message.batch) send(socket, { type: 'lines', lines: batch });
          else for (const line of batch) send(socket, { type: 'line', line });
        };
        session.process.stdout.setEncoding('utf8').on('data', emitLines);
        session.process.stderr.on('data', chunk => send(socket, { type: 'stderr', line: chunk.toString('utf8') }));
        session.process.on('error', error => send(socket, { type: 'error', message: error.code === 'ENOENT' ? '未找到 adb，请安装 Android SDK Platform Tools 并加入 PATH' : error.message }));
        session.process.on('close', (code, signal) => {
          if (buffer) emitLines('\n');
          session.started = false;
          send(socket, { type: 'exit', code, signal });
        });
      } catch (error) {
        send(socket, { type: 'error', message: error.code === 'ENOENT' ? '未找到 adb，请安装 Android SDK Platform Tools 并加入 PATH' : error.message });
      }
    });
    socket.on('close', () => {
      sessions.delete(socket);
      if (session.process) { try { session.process.kill(); } catch {} }
    });
  });

  return {
    listDevices: listAndroidDevices,
    listPackages: listAndroidPackages,
    close() {
      for (const [socket, session] of sessions) { if (session.process) { try { session.process.kill(); } catch {} } socket.close(1001, 'server shutting down'); }
      sessions.clear(); webSockets.close();
    },
  };
}

module.exports = { attachAndroidLogcat, listAndroidDevices, listAndroidPackages, resolvePackagePid, resolveAdbPath };
