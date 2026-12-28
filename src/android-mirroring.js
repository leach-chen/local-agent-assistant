'use strict';

const { spawn, execFile } = require('node:child_process');
const { randomInt } = require('node:crypto');
const { once } = require('node:events');
const net = require('node:net');
const path = require('node:path');
const { promisify } = require('node:util');
const { WebSocketServer, WebSocket } = require('ws');
const { resolveAdbPath, listAndroidDevices } = require('./android-logcat');

const execFileAsync = promisify(execFile);
const VERSION = '3.3.2';
const SERVER = path.join(__dirname, 'vendor', 'scrcpy', 'scrcpy-server-v' + VERSION);
const KEYS = new Map([['back', 4], ['home', 3], ['recents', 187],
  ['Backspace', 67], ['Delete', 112], ['Enter', 66], ['ArrowUp', 19], ['ArrowDown', 20],
  ['ArrowLeft', 21], ['ArrowRight', 22], ['Home', 122], ['End', 123]]);
const ACTIONS = new Map([['down', 0], ['up', 1], ['move', 2], ['cancel', 3]]);

// scrcpy 3.3.2 sends a 12-byte big-endian header followed by one Annex B packet.
// TCP may split a header or coalesce several packets in one read.
function videoReader(emit) {
  const header = Buffer.alloc(12);
  let offset = 0;
  let packet;
  return chunk => {
    while (chunk.length) {
      const target = packet || header;
      const count = chunk.copy(target, offset);
      offset += count;
      chunk = chunk.subarray(count);
      if (offset < target.length) continue;
      offset = 0;
      if (!packet) {
        const length = header.readUInt32BE(8);
        if (!length || length > 8 * 1024 * 1024) throw new Error('手机返回了无效的视频数据');
        packet = Buffer.allocUnsafe(length + 12);
        header.copy(packet);
        offset = 12;
      } else {
        emit(packet);
        packet = null;
      }
    }
  };
}

function controlPacket(message) {
  // scrcpy INJECT_TEXT uses Android's key character map. Non-ASCII input
  // uses SET_CLIPBOARD with paste, sequence zero (no acknowledgement).
  if (message.type === 'text' || message.type === 'paste') {
    const paste = message.type === 'paste';
    if (typeof message.text !== 'string' || !message.text || message.text.includes('\0')) return null;
    const bytes = Buffer.from(message.text);
    if (bytes.length > (paste ? 2048 : 256)) return null;
    const offset = paste ? 14 : 5;
    const packet = Buffer.alloc(offset + bytes.length);
    packet[0] = paste ? 9 : 1;
    if (paste) packet[9] = 1;
    packet.writeUInt32BE(bytes.length, offset - 4);
    bytes.copy(packet, offset);
    return packet;
  }
  if (message.type === 'key' && KEYS.has(message.action)) {
    // Key down and up in a single write.
    const keys = Buffer.alloc(28);
    keys.writeUInt32BE(KEYS.get(message.action), 2);
    keys[15] = 1;
    keys.writeUInt32BE(KEYS.get(message.action), 16);
    return keys;
  }
  if (message.type === 'reset') return Buffer.from([17]);
  if (message.type !== 'touch' || !ACTIONS.has(message.action)) return null;
  const { x, y, width, height } = message;
  if (![x, y, width, height].every(Number.isInteger) || width > 4096 || height > 4096 ||
      x < 0 || y < 0 || x >= width || y >= height) return null;
  const touch = Buffer.alloc(32);
  touch[0] = 2;
  touch[1] = ACTIONS.get(message.action);
  // Pointer 0 is a finger. Coordinates and dimensions are in the same video frame.
  touch.writeUInt32BE(x, 10);
  touch.writeUInt32BE(y, 14);
  touch.writeUInt16BE(width, 18);
  touch.writeUInt16BE(height, 20);
  if (message.action === 'down' || message.action === 'move') touch.writeUInt16BE(65535, 22);
  return touch;
}

function mirrorSession(socket, serial) {
  const scid = randomInt(1, 0x80000000).toString(16).padStart(8, '0');
  const tunnel = 'localabstract:scrcpy_' + scid;
  const remote = '/data/local/tmp/local-agent-' + scid + '.jar';
  const adb = resolveAdbPath();
  const run = (...args) => execFileAsync(adb, ['-s', serial, ...args], { timeout: 10000, windowsHide: true });
  const listener = net.createServer();
  let closed = false;
  let forwarded = false;
  let pushed = false;
  let video, control, child;
  let log = '';
  const timer = setTimeout(() => fail('等待手机画面超时，请检查 USB 调试授权并重试。'), 16000);

  function removeTunnel() {
    if (!forwarded) return;
    forwarded = false;
    run('reverse', '--remove', tunnel).catch(() => {});
  }

  function close() {
    closed = true;
    clearTimeout(timer);
    if (listener.listening) listener.close();
    video?.destroy();
    control?.destroy();
    if (child && child.exitCode === null && !child.killed) child.kill();
    removeTunnel();
    if (pushed) {
      pushed = false;
      run('shell', 'rm', '-f', remote).catch(() => {});
    }
  }

  function fail(reason) {
    if (closed) return;
    close();
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: 'error', message: reason }));
      socket.close();
    }
  }

  const read = videoReader(packet => {
    if (closed || socket.readyState !== WebSocket.OPEN) return;
    if (!(packet[0] & 0x80)) clearTimeout(timer);
    if (socket.bufferedAmount > 2 * 1024 * 1024) return fail('投屏连接积压，请重新连接。');
    socket.send(packet, { binary: true });
  });

  listener.on('error', error => fail(error.message));
  listener.on('connection', stream => {
    if (closed || control) return stream.destroy();
    stream.setNoDelay(true);
    stream.on('error', error => fail(error.message));
    stream.on('close', () => fail('设备投屏连接已断开。'));
    // Audio is disabled, so scrcpy opens video first and control second.
    if (!video) {
      video = stream;
      video.on('data', chunk => {
        try { read(chunk); } catch (error) { fail(error.message); }
      });
    } else {
      control = stream;
      control.resume();
      listener.close();
      removeTunnel();
    }
  });

  async function start() {
    const devices = await listAndroidDevices();
    if (closed) return;
    if (!devices.some(device => device.serial === serial)) throw new Error('设备已断开，请刷新设备。');
    await run('push', SERVER, remote);
    pushed = true;
    if (closed) return close();
    listener.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    if (closed) return close();
    await run('reverse', tunnel, 'tcp:' + listener.address().port);
    forwarded = true;
    if (closed) return close();
    child = spawn(adb, ['-s', serial, 'shell', 'CLASSPATH=' + remote, 'app_process', '/',
      'com.genymobile.scrcpy.Server', VERSION, 'scid=' + scid, 'audio=false', 'control=true',
      'clipboard_autosync=false', 'send_device_meta=false', 'send_codec_meta=false',
      'video_codec=h264', 'max_size=1280', 'max_fps=60', 'video_bit_rate=5000000'],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const onLog = data => {
      log = (log + data).slice(-1024);
      if (!closed && /INJECT_EVENTS|injecting input events requires/i.test(log) && socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: 'notice', message: '手机拒绝了触控，请在开发者选项中检查 USB 调试（安全设置）。' }));
        log = '';
      }
    };
    child.stdout.on('data', onLog);
    child.stderr.on('data', onLog);
    child.on('error', error => fail(error.message));
    child.on('close', () => fail(log.trim() || '手机投屏已结束。'));
  }
  start().catch(error => fail(error.code === 'ENOENT' ? '未找到 adb，请安装 Android SDK Platform Tools。' : error.message));
  return {
    close,
    input(message) {
      if (closed || !control?.writable) return;
      const packet = controlPacket(message);
      if (packet) control.write(packet);
    },
  };
}

function attachAndroidMirroring(server) {
  const clients = new WebSocketServer({ noServer: true, maxPayload: 16384, perMessageDeflate: false });
  server.on('upgrade', (request, socket, head) => {
    if (request.url.split('?')[0] !== '/android-mirroring') return;
    const host = request.headers.host;
    const origin = (request.socket.encrypted ? 'https://' : 'http://') + host;
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress)
        || !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host) || request.headers.origin !== origin) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    clients.handleUpgrade(request, socket, head, ws => clients.emit('connection', ws));
  });
  clients.on('connection', socket => {
    let session;
    socket.on('message', raw => {
      let message;
      try { message = JSON.parse(raw.toString()); } catch { return socket.close(1007); }
      if (!message || typeof message !== 'object') return;
      if (message.type === 'start' && !session) {
        if (typeof message.serial !== 'string' || !message.serial || message.serial.length > 200) return socket.close(1008);
        session = mirrorSession(socket, message.serial);
      } else if (message.type === 'stop') {
        session?.close();
        socket.close();
      } else session?.input(message);
    });
    socket.on('error', () => socket.terminate());
    socket.on('close', () => session?.close());
  });
  let closed = false;
  return { close() {
    if (closed) return;
    closed = true;
    for (const socket of clients.clients) socket.terminate();
    clients.close();
  } };
}

module.exports = { attachAndroidMirroring, controlPacket, videoReader };
