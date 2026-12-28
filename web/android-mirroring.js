'use strict';

(() => {
  const page = document.getElementById('android-mirroring-page');
  if (!page) return;
  const element = name => document.getElementById('android-mirroring-' + name);
  const devices = element('device');
  const status = element('status');
  const notice = element('notice');
  const start = element('start');
  const stop = element('stop');
  const refresh = element('refresh');
  const screen = element('screen');
  const empty = element('screen-empty');
  const shortcuts = [...page.querySelectorAll('[data-android-key]')];
  const context = screen.getContext('2d', { alpha: false, desynchronized: true });
  const visible = () => location.hash === '#android-mirroring';
  let retry, loading, current, pointer;

  function update() {
    const live = Boolean(current?.live);
    status.textContent = live ? '投屏中' : current ? '连接中' : '未连接';
    const host = window.frameElement;
    if (host?.id === 'assistant-mirroring-frame') {
      if (current) host.dataset.mirroring = live ? 'live' : 'connecting';
      else delete host.dataset.mirroring;
    }
    status.classList.toggle('running', live);
    start.hidden = Boolean(current);
    stop.hidden = !current;
    start.disabled = Boolean(loading) || !devices.value;
    devices.disabled = refresh.disabled = Boolean(current || loading);
    for (const button of shortcuts) button.disabled = !live;
    screen.hidden = !live;
    empty.hidden = live;
    empty.textContent = current ? '正在连接手机…' : devices.value ? '选择设备后点击“开始投屏”' : '请连接手机并允许 USB 调试';
  }

  async function loadDevices() {
    if (current || loading || !visible()) return;
    clearTimeout(retry);
    loading = true;
    update();
    try {
      const response = await fetch('/api/android-mirroring/devices', { cache: 'no-store' });
      const data = await response.json();
      if (data.error || !response.ok) throw new Error(data.error || '无法检测设备');
      const previous = devices.value;
      const options = data.devices.map(({ label, serial, state }) => {
        const unavailable = { unauthorized: '待授权', offline: '离线' }[state];
        const option = new Option(unavailable ? serial + ' · ' + unavailable : label === serial ? serial : label + ' · ' + serial, unavailable ? '' : serial);
        option.disabled = Boolean(unavailable);
        return option;
      });
      devices.replaceChildren(...(options.length ? options : [new Option('未发现设备', '')]));
      if (previous && options.some(item => item.value === previous)) devices.value = previous;
      if (!devices.value && options.length) devices.selectedIndex = 0;
      notice.textContent = data.devices.some(item => item.state === 'unauthorized') ? '请解锁待授权的手机，在手机上允许 USB 调试。' : '';
      if ((!options.length || options.some(item => item.disabled)) && visible()) retry = setTimeout(loadDevices, 2500);
    } catch (error) {
      devices.replaceChildren(new Option('无法检测设备', ''));
      notice.textContent = error.message;
    } finally {
      loading = false;
      update();
    }
  }

  function disconnect(message = '') {
    const session = current;
    keyboard.blur();
    current = pointer = null;
    if (session) {
      clearTimeout(session.timer);
      if (session.decoder?.state === 'configured') session.decoder.close();
      session.socket.close();
      screen.width = 0;
    }
    notice.textContent = message;
    update();
  }

  function send(data) {
    if (current?.socket.readyState === WebSocket.OPEN) current.socket.send(JSON.stringify(data));
  }

  function configure(session, config) {
    // Extract profile, compatibility and level from the SPS in the Annex B stream.
    let codec;
    for (let i = 3; i + 3 < config.length; i++) {
      if (config[i - 3] === 0 && config[i - 2] === 0 && config[i - 1] === 1 && (config[i] & 31) === 7) {
        codec = 'avc1.' + [...config.subarray(i + 1, i + 4)].map(b => b.toString(16).padStart(2, '0')).join('');
        break;
      }
    }
    if (!codec) throw new Error('未识别到 H.264 视频参数。');
    if (session.decoder) session.decoder.close();
    const decoder = new VideoDecoder({
      output(frame) {
        try {
          if (current !== session || session.decoder !== decoder) return;
          if (screen.width !== frame.displayWidth || screen.height !== frame.displayHeight) {
            screen.width = frame.displayWidth;
            screen.height = frame.displayHeight;
          }
          context.drawImage(frame, 0, 0, screen.width, screen.height);
          if (!session.live) {
            clearTimeout(session.timer);
            session.live = true;
            update();
          }
        } finally { frame.close(); }
      },
      error(error) {
        if (current === session && session.decoder === decoder) disconnect('视频解码失败，请使用最新版 Chrome 或 Edge。' + error.message);
      },
    });
    session.decoder = decoder;
    session.config = config;
    session.waitForKey = true;
    decoder.configure({ codec, optimizeForLatency: true });
  }

  function decode(session, packet) {
    const header = new DataView(packet, 0, 12);
    const flags = header.getUint8(0);
    let data = new Uint8Array(packet, 12);
    if (flags & 0x80) return configure(session, data);
    const key = (flags & 0x40) !== 0;
    const decoder = session.decoder;
    if (!decoder || (session.waitForKey && !key)) return;
    // Never queue a long delay, and never resume H.264 in the middle of a GOP.
    if (decoder.decodeQueueSize > 6) {
      configure(session, session.config);
      send({ type: 'reset' });
      return;
    }
    if (key) {
      session.waitForKey = false;
      const frame = new Uint8Array(session.config.length + data.length);
      frame.set(session.config);
      frame.set(data, session.config.length);
      data = frame;
    }
    const timestamp = Number(header.getBigUint64(0) & 0x3fffffffffffffffn);
    decoder.decode(new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp, data }));
  }

  function connect() {
    if (current || !devices.value || loading) return;
    if (!window.VideoDecoder || !window.EncodedVideoChunk) {
      notice.textContent = '浏览器不支持视频解码，请用最新版 Chrome 或 Edge 打开本机地址。';
      return;
    }
    clearTimeout(retry);
    notice.textContent = '';
    const socket = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/android-mirroring');
    const session = { socket, live: false, serial: devices.value };
    current = session;
    update();
    session.timer = setTimeout(() => {
      if (current === session) disconnect('未能显示手机画面，请检查设备连接后重试。');
    }, 20000);
    socket.binaryType = 'arraybuffer';
    socket.onopen = () => {
      if (current === session) send({ type: 'start', serial: session.serial });
    };
    socket.onmessage = event => {
      if (current !== session) return;
      try {
        if (typeof event.data !== 'string') return decode(session, event.data);
        const message = JSON.parse(event.data);
        if (message.type === 'error') disconnect(message.message);
        if (message.type === 'notice') notice.textContent = message.message;
      } catch (error) { disconnect('无法显示投屏画面。' + error.message); }
    };
    socket.onclose = () => {
      if (current === session) disconnect('投屏连接已断开，请重新开始投屏。');
    };
  }

  function touch(event, action) {
    const rect = screen.getBoundingClientRect();
    const { width, height } = screen;
    const scale = Math.min(rect.width / width, rect.height / height);
    if (!scale || !current?.live) return;
    const x = Math.floor((event.clientX - rect.left - (rect.width - width * scale) / 2) / scale);
    const y = Math.floor((event.clientY - rect.top - (rect.height - height * scale) / 2) / scale);
    if (action === 'down' && (x < 0 || y < 0 || x >= width || y >= height)) return;
    send({ type: 'touch', action, width, height,
      x: Math.min(width - 1, Math.max(x, 0)), y: Math.min(height - 1, Math.max(y, 0)) });
    return true;
  }
  // Keep IME composition in a real editor. Only a click inside the live video
  // focuses it, so typing in a different pane never becomes phone input.
  const keyboard = document.createElement('textarea');
  keyboard.className = 'mirror-keyboard';
  keyboard.tabIndex = -1;
  keyboard.autocomplete = 'off';
  keyboard.spellcheck = false;
  keyboard.setAttribute('aria-label', '投屏键盘输入，Esc 退出');
  screen.after(keyboard);
  const hasKeyboard = () => current?.live && !screen.hidden && document.activeElement === keyboard &&
    screen.getBoundingClientRect().width && (!window.frameElement || window.frameElement.getBoundingClientRect().width);
  const keys = new Set(['Backspace', 'Delete', 'Enter', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End']);
  function sendText(text, paste = false) {
    if (!hasKeyboard() || !text) return;
    if (new TextEncoder().encode(text).length > 2048) {
      notice.textContent = '一次最多粘贴 2048 字节，请分段输入。';
      return;
    }
    send({ type: paste || /[^\x20-\x7e]/.test(text) || text.length > 256 ? 'paste' : 'text', text });
  }
  keyboard.onfocus = () => { status.textContent = '键盘已连接 · Esc 退出'; };
  keyboard.onblur = () => { keyboard.value = ''; if (current?.live) status.textContent = '投屏中'; };
  keyboard.onkeydown = event => {
    if (!hasKeyboard() || event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape') { event.preventDefault(); keyboard.blur(); return; }
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (keys.has(event.key)) {
      event.preventDefault();
      send({ type: 'key', action: event.key });
    }
  };
  keyboard.oninput = event => {
    if (event.isComposing) return;
    const text = keyboard.value;
    keyboard.value = '';
    sendText(text);
  };
  keyboard.oncompositionend = () => {
    queueMicrotask(() => {
      const text = keyboard.value;
      keyboard.value = '';
      sendText(text);
    });
  };
  keyboard.onpaste = event => {
    event.preventDefault();
    event.stopPropagation();
    sendText(event.clipboardData.getData('text/plain'), true);
  };
  screen.onpointerdown = event => {
    if (pointer != null || event.button !== 0 || !touch(event, 'down')) return;
    event.preventDefault();
    keyboard.focus({ preventScroll: true });
    pointer = event.pointerId;
    screen.setPointerCapture(pointer);
  };
  screen.onpointermove = event => { if (pointer === event.pointerId) touch(event, 'move'); };
  screen.onpointerup = screen.onpointercancel = screen.onlostpointercapture = event => {
    if (pointer !== event.pointerId) return;
    touch(event, event.type === 'pointerup' ? 'up' : 'cancel');
    pointer = null;
  };
  for (const button of shortcuts) button.onclick = () => send({ type: 'key', action: button.dataset.androidKey });
  start.onclick = connect;
  stop.onclick = () => disconnect();
  refresh.onclick = loadDevices;
  function leave() { clearTimeout(retry); disconnect(); }
  window.addEventListener('pagehide', leave);
  window.addEventListener('hashchange', () => visible() ? loadDevices() : leave());
  const ready = visible() ? loadDevices() : Promise.resolve();
  window.workbenchMirror = {
    state: () => current ? (current.live ? '投屏中' : '连接中') : '未连接',
    serial: () => current?.serial,
    async start(serial) {
      await ready;
      if (current?.serial === serial) return;
      if (current) throw Error('已连接其他设备，请先停止投屏。');
      if (![...devices.options].some(o => o.value === serial)) await loadDevices();
      devices.value = serial;
      if (devices.value !== serial || loading) throw Error('设备不可用，请刷新后重试。');
      connect();
      if (!current) throw Error(notice.textContent || '无法连接投屏');
    }
  };
})();
