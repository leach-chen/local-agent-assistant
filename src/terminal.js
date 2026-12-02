'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const pty = require('node-pty');
const { WebSocketServer, WebSocket } = require('ws');
const { URL } = require('node:url');

const MAX_TERMINAL_SESSIONS = 10;
const MAX_DIMENSION = 240;

function resolveShell(platform = process.platform, env = process.env) {
  if (platform === 'win32') {
    const shell = env.PSModulePath && env.PSModulePath.length
      ? 'powershell.exe'
      : (env.COMSPEC || 'cmd.exe');
    return { file: shell, args: shell.toLowerCase().includes('powershell') ? ['-NoLogo'] : [] };
  }
  const file = env.SHELL && path.isAbsolute(env.SHELL) ? env.SHELL : '/bin/sh';
  return { file, args: ['-l'] };
}

function resolveWorkingDirectory(input, base = process.cwd()) {
  let requested = typeof input === 'string' && input.trim() ? input.trim() : base;
  if (requested === '~') requested = os.homedir();
  else if (requested.startsWith(`~${path.sep}`)) requested = path.join(os.homedir(), requested.slice(2));
  const resolved = path.resolve(base, requested);
  let stats;
  try {
    stats = fs.statSync(resolved);
  } catch {
    throw new Error('工作目录不存在或无法访问');
  }
  if (!stats.isDirectory()) throw new Error('工作目录必须是文件夹');
  return fs.realpathSync(resolved);
}

function validTerminalOrigin(request) {
  const origin = request.headers.origin;
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    const expectedProtocol = request.socket && request.socket.encrypted ? 'https:' : 'http:';
    return parsed.protocol === expectedProtocol
      && parsed.host === request.headers.host
      && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
  } catch {
    return false;
  }
}

function sendWs(socket, data) {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(data));
}

function attachTerminal(server, { baseDirectory = process.cwd(), originValidator = validTerminalOrigin, passthroughPaths = [] } = {}) {
  const sockets = new Map();
  const webSockets = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });

  server.on('upgrade', (request, socket, head) => {
    let url;
    try {
      url = new URL(request.url, 'http://localhost');
    } catch {
      socket.destroy();
      return;
    }
    if (url.pathname !== '/terminal') {
      if (passthroughPaths.includes(url.pathname)) return;
      socket.destroy();
      return;
    }
    if (!originValidator(request)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    if (sockets.size >= MAX_TERMINAL_SESSIONS) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    webSockets.handleUpgrade(request, socket, head, (webSocket) => {
      webSockets.emit('connection', webSocket, request);
    });
  });

  webSockets.on('connection', (socket) => {
    const session = { process: null, started: false };
    sockets.set(socket, session);

    socket.on('message', (raw) => {
      let message;
      try {
        message = JSON.parse(raw.toString());
      } catch {
        sendWs(socket, { type: 'error', message: '终端消息格式无效' });
        return;
      }

      if (message.type === 'start' && !session.started) {
        let cwd;
        try {
          cwd = resolveWorkingDirectory(message.cwd, baseDirectory);
          const shell = resolveShell();
          session.process = pty.spawn(shell.file, shell.args, {
            name: 'xterm-256color',
            cols: boundedDimension(message.cols, 80),
            rows: boundedDimension(message.rows, 24),
            cwd,
            env: { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor' },
          });
          session.started = true;
          sendWs(socket, { type: 'ready', cwd, shell: path.basename(shell.file) });
          session.process.onData((data) => sendWs(socket, { type: 'output', data }));
          session.process.onExit(({ exitCode, signal }) => {
            sendWs(socket, { type: 'exit', exitCode, signal });
            socket.close(1000, 'shell exited');
          });
        } catch (error) {
          sendWs(socket, { type: 'error', message: error.message || '无法启动终端' });
          socket.close(1011, 'terminal start failed');
        }
        return;
      }

      if (message.type === 'input' && session.process && typeof message.data === 'string') {
        session.process.write(message.data);
      } else if (message.type === 'resize' && session.process) {
        session.process.resize(boundedDimension(message.cols, 80), boundedDimension(message.rows, 24));
      } else if (message.type === 'clear') {
        sendWs(socket, { type: 'clear' });
      }
    });

    socket.on('close', () => {
      sockets.delete(socket);
      if (session.process) {
        try { session.process.kill(); } catch {}
      }
    });
    socket.on('error', () => {
      sockets.delete(socket);
      if (session.process) {
        try { session.process.kill(); } catch {}
      }
    });
  });

  return {
    close() {
      for (const [socket, session] of sockets) {
        if (session.process) {
          try { session.process.kill(); } catch {}
        }
        socket.close(1001, 'server shutting down');
      }
      sockets.clear();
      webSockets.close();
    },
  };
}

function boundedDimension(value, fallback) {
  const number = Number(value);
  return Number.isInteger(number) ? Math.min(MAX_DIMENSION, Math.max(2, number)) : fallback;
}

module.exports = { attachTerminal, resolveShell, resolveWorkingDirectory, validTerminalOrigin };
