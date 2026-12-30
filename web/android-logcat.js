'use strict';

(() => {
  const page = document.getElementById('android-logcat-page');
  if (!page) return;
  const deviceSelect = document.getElementById('android-logcat-device');
  const packageSelect = document.getElementById('android-logcat-package');
  const levelSelect = document.getElementById('android-logcat-level');
  const queryInput = document.getElementById('android-logcat-query');
  const output = document.getElementById('android-logcat-output');
  const status = document.getElementById('android-logcat-status');
  const notice = document.getElementById('android-logcat-notice');
  const startButton = document.getElementById('android-logcat-start');
  const pauseButton = document.getElementById('android-logcat-pause');
  const clearButton = document.getElementById('android-logcat-clear');
  const refreshButton = document.getElementById('android-logcat-refresh');
  let socket = null;
  let paused = false;
  let lines = [];
  let devices = [];

  async function request(url) {
    const response = await fetch(url, { cache: 'no-store' });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.error || `请求失败 (${response.status})`);
    return payload;
  }

  function setNotice(message = '') { notice.textContent = message; }
  function setStatus(label, running = false) {
    status.textContent = label;
    status.classList.toggle('running', running);
    const host = window.frameElement;
    if (host?.dataset.tool === 'android-logcat') host.toggleAttribute('data-collecting', running);
  }
  function selectedDevice() { return deviceSelect.value; }
  // Keep the full search buffer, but only lay out the tail while following a live stream.
  const historyLimit = 10000;
  const pageSize = 200;
  const levels = 'VDIWEF';
  let pending = [], filtered = [], first = 0, flushTimer = 0;
  let following = true, dirty = false;
  let query = '', minLevel = -1;

  function matches(entry) {
    return (!entry.level || levels.indexOf(entry.level) >= minLevel)
      && (!query || entry.text.toLocaleLowerCase().includes(query));
  }

  function nodes(entries) {
    const fragment = document.createDocumentFragment();
    for (const entry of entries) {
      const node = document.createElement('div');
      node.className = 'android-logcat-line' + (entry.level ? ' level-' + entry.level.toLowerCase() : '');
      node.textContent = entry.text;
      fragment.append(node);
    }
    return fragment;
  }

  function drawTail(force = false, added = []) {
    const incremental = !dirty && !force && added.length && added.length < pageSize;
    dirty = true;
    if ((!force && (paused || !following)) || window.frameElement?.hidden || !output.clientHeight) return;
    first = Math.max(0, filtered.length - pageSize);
    if (!filtered.length) {
      const empty = document.createElement('div');
      empty.className = 'android-logcat-empty';
      empty.textContent = lines.length ? '没有符合当前过滤条件的日志。' : '选择设备后点击“开始”，实时日志会显示在这里。';
      output.replaceChildren(empty);
    } else {
      if (incremental && output.firstElementChild?.classList.contains('android-logcat-line')) {
        output.append(nodes(added));
        while (output.childElementCount > filtered.length - first) output.firstElementChild.remove();
      } else {
        output.replaceChildren(nodes(filtered.slice(first)));
      }
      output.scrollTop = output.scrollHeight;
    }
    dirty = false;
  }

  function renderLines() {
    following = true;
    query = queryInput.value.trim().toLocaleLowerCase();
    minLevel = levels.indexOf(levelSelect.value);
    filtered = lines.filter(matches);
    drawTail(true);
  }

  function flush() {
    flushTimer = 0;
    if (!pending.length) return;
    const entries = pending.slice(-historyLimit).map(text => ({
      text, level: text.match(/\s([VDIWEF])(?:\/|\s)/)?.[1] || '',
    }));
    pending = [];
    const removed = lines.splice(0, Math.max(0, lines.length + entries.length - historyLimit));
    if (localStorage.getItem('tc-sense')==='1') {
      const crash=entries.findIndex(e=>/FATAL EXCEPTION|Fatal signal \d+|ANR in /.test(e.text));
      if(crash>=0)window.taskCenter?.anomaly('Android 崩溃',entries.slice(crash,crash+14).map(e=>e.text).join('\n'));
    }
    lines.push(...entries);
    const expired = removed.filter(matches).length;
    if (expired) {
      filtered.splice(0, expired);
      first = Math.max(0, first - expired);
    }
    const added = entries.filter(matches);
    filtered.push(...added);
    if (expired || added.length || lines.length === entries.length) drawTail(false, added);
  }

  function enqueue(batch) {
    for (const text of batch) if (text) pending.push(text);
    if (pending.length > 2 * historyLimit) pending = pending.slice(-historyLimit);
    if (!flushTimer) flushTimer = setTimeout(flush, 100);
  }

  output.addEventListener('scroll', () => {
    if (!output.clientHeight) return;
    following = output.scrollHeight - output.clientHeight - output.scrollTop <= 4;
    if (following) {
      if (dirty && !paused) drawTail();
    } else if (output.scrollTop < 80 && first > 0) {
      const start = Math.max(0, first - pageSize);
      const height = output.scrollHeight;
      output.prepend(nodes(filtered.slice(start, first)));
      first = start;
      output.scrollTop += output.scrollHeight - height;
    }
  });
  new ResizeObserver(() => {
    if (output.clientHeight && following && !paused) {
      if (dirty) drawTail();
      else output.scrollTop = output.scrollHeight;
    }
  }).observe(output);

  function clearLines() {
    clearTimeout(flushTimer);
    flushTimer = 0;
    pending = [];
    lines = [];
    renderLines();
  }
  function closeSocket(label = '未连接') {
    if (socket) { socket.close(); socket = null; }
    paused = false;
    clearTimeout(flushTimer);
    flush();
    if (dirty && following) drawTail();
    pauseButton.disabled = true;
    pauseButton.textContent = 'Ⅱ 暂停';
    startButton.textContent = '▶ 开始';
    setStatus(label);
  }
  function start() {
    closeSocket(); setNotice(''); clearLines();
    if (!selectedDevice()) { setNotice('请先选择已连接的 Android 设备。'); return; }
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    socket = new WebSocket(`${protocol}//${window.location.host}/android-logcat`);
    const activeSocket = socket;
    setStatus('正在连接…');
    activeSocket.addEventListener('open', () => {
      if (socket !== activeSocket) return;
      activeSocket.send(JSON.stringify({ type: 'start', batch: true, serial: selectedDevice(), packageName: packageSelect.value }));
    });
    activeSocket.addEventListener('message', event => {
      if (socket !== activeSocket) return;
      let message; try { message = JSON.parse(event.data); } catch { return; }
      if (message.type === 'started') { paused = false; pauseButton.disabled = false; startButton.textContent = '■ 停止'; setStatus('实时接收中', true); }
      else if (message.type === 'lines') enqueue(message.lines);
      else if (message.type === 'line') enqueue([message.line]);
      else if (message.type === 'stderr') setNotice(message.line.trim());
      else if (message.type === 'error') { setNotice(message.message); closeSocket(); }
      else if (message.type === 'exit') closeSocket('已停止');
    });
    activeSocket.addEventListener('error', () => { if (socket === activeSocket) { setNotice('无法连接 Android 日志服务。'); closeSocket(); } });
    activeSocket.addEventListener('close', () => { if (socket === activeSocket) closeSocket('已断开'); });
  }
  async function loadPackages() {
    packageSelect.replaceChildren(new Option('全部日志', ''));
    if (!selectedDevice()) return;
    try {
      const data = await request(`/api/android-logcat/packages?serial=${encodeURIComponent(selectedDevice())}`);
      for (const name of data.packages || []) packageSelect.append(new Option(name, name));
      if (!data.packages?.length) {
        const empty = new Option('当前没有检测到运行中的应用', '');
        empty.disabled = true;
        packageSelect.append(empty);
      }
      if (data.error) setNotice(data.error);
    } catch (error) { setNotice(error.message); }
  }
  async function loadDevices() {
    setNotice(''); deviceSelect.replaceChildren(new Option('正在检测…', ''));
    try {
      const data = await request('/api/android-logcat/devices');
      devices = data.devices || [];
      deviceSelect.replaceChildren();
      if (!devices.length) deviceSelect.append(new Option('未发现设备', ''));
      for (const device of devices) deviceSelect.append(new Option(`${device.label} · ${device.serial}`, device.serial));
      if (data.error) setNotice(data.error);
      await loadPackages();
    } catch (error) { deviceSelect.replaceChildren(new Option('无法检测设备', '')); setNotice(error.message); }
  }
  deviceSelect.addEventListener('change', () => { closeSocket(); void loadPackages(); });
  packageSelect.addEventListener('change', () => { if (socket) start(); });
  levelSelect.addEventListener('change', renderLines);
  queryInput.addEventListener('input', renderLines);
  startButton.addEventListener('click', () => socket ? closeSocket() : start());
  pauseButton.addEventListener('click', () => { paused = !paused; pauseButton.textContent = paused ? '▶ 继续' : 'Ⅱ 暂停'; if (!paused) renderLines(); });
  clearButton.addEventListener('click', clearLines);
  refreshButton.addEventListener('click', () => void loadDevices());
  window.addEventListener('hashchange', () => { if (window.location.hash !== '#android-logcat') closeSocket(); });
  const ready = window.location.hash === '#android-logcat' ? loadDevices() : Promise.resolve();
  window.AndroidLogcat = {
    refresh: loadDevices,
    state: () => ({ collecting: Boolean(socket), paused, level: levelSelect.value, matches: filtered.length }),
    async collect(serial, config) {
      await ready;
      if (![...deviceSelect.options].some(o => o.value === serial)) await loadDevices();
      if (![...deviceSelect.options].some(o => o.value === serial)) throw Error('设备不可用，请刷新设备。');
      if (selectedDevice() !== serial) {
        closeSocket();
        deviceSelect.value = serial;
        await loadPackages();
      }
      if (selectedDevice() !== serial) throw Error('设备已切换，请重新操作。');
      const target = config.packageName || '';
      if (target && ![...packageSelect.options].some(o => o.value === target)) {
        const data = await request('/api/android-logcat/packages?serial=' + encodeURIComponent(serial));
        if (selectedDevice() !== serial || !data.packages?.includes(target)) throw Error('没有找到正在运行的 ' + target + '，请先启动应用。');
        packageSelect.append(new Option(target, target));
      }
      const restart = !socket || packageSelect.value !== target;
      packageSelect.value = target;
      levelSelect.value = config.level || '';
      queryInput.value = config.query || '';
      paused = false;
      pauseButton.textContent = 'Ⅱ 暂停';
      renderLines();
      if (restart) start();
      const active = socket;
      for (let i = 0; i < 80; i++) {
        if (!active || socket !== active) throw Error(notice.textContent || '采集已停止。');
        if (status.classList.contains('running')) return;
        await new Promise(resolve => setTimeout(resolve, 150));
      }
      throw Error('连接日志服务超时，请查看采集状态。');
    },
    async sample() {
      const active = socket;
      const snapshot = () => [selectedDevice(), packageSelect.value, queryInput.value, levelSelect.value].join('\n');
      const initial = snapshot();
      for (let i = 0; i < 60; i++) {
        await new Promise(resolve => setTimeout(resolve, 250));
        if (!active || socket !== active || initial !== snapshot()) throw Error('采集条件变化，已取消日志回传。');
        if (filtered.length && i >= 5) {
          return filtered.slice(-120).map(line=>line.text).join('\n').slice(-12000);
        }
      }
      throw Error('暂时没有匹配的日志，采集仍在继续。复现问题后可点击「引用到对话」。');
    }
  };
})();
