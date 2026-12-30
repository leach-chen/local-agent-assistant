(() => {
  'use strict';
  const $ = id => document.getElementById('pc-' + id);
  const mobile = () => $('mode').value === 'mobile';
  const host = () => mobile() ? $('host').value : '127.0.0.1';
  let active = false, selected = 0, tab = 'info', busy = false, generation = 0;
  let data = { rows: [] }, previous = '';
  const size = n => n < 1024 ? n + ' B' : (n / 1024).toFixed(1) + ' KB';
  const time = n => new Date(n).toLocaleTimeString('zh-CN', { hour12: false });
  const url = '/api/proxy-capture';
  function guide() {
    $('mobile').hidden = !mobile();
    $('address').textContent = host() ? host() + ':' + $('port').value : '未检测到局域网 IPv4 地址';
    $('instructions').textContent = mobile()
      ? '手机和电脑连接同一 Wi-Fi，选择对应电脑网卡，填入手机 IP 并开始抓包。Android 在当前 Wi-Fi 的高级选项里选择手动代理，iPhone 在 Wi-Fi → ⓘ → 配置代理里选手动。分别填写上方电脑 IP 和端口。在手机浏览器访问 http://proxy.test/ 测试。若无法连接，请检查防火墙和 Wi-Fi 设备隔离。手机模式仅转发公网 IPv4。'
      : '开始抓包后，在待测应用中将 HTTP 和 HTTPS 的代理服务器设为上方地址。浏览器访问 http://proxy.test/ 可检查连接。工作台不会修改系统代理。';
  }
  function renderConfig() {
    const { config, interfaces } = data;
    window.mockServices?.update(data);
    active = Boolean(config);
    const list = JSON.stringify(interfaces);
    if ($('host').dataset.items !== list) {
      const prior = $('host').value;
      $('host').dataset.items = list;
      $('host').replaceChildren(...interfaces.map(i => new Option(i.name + ' · ' + i.address, i.address)));
      if (interfaces.some(i => i.address === prior)) $('host').value = prior;
    }
    if (config) {
      $('mode').value = config.host === '127.0.0.1' ? 'local' : 'mobile';
      if (mobile()) {
        if (!interfaces.some(i => i.address === config.host) && $('host').value !== config.host)
          $('host').add(new Option(config.host, config.host));
        $('host').value = config.host;
        $('client').value = config.client;
      }
      $('port').value = config.port;
      $('bodies').checked = config.bodies;
    }
    for (const key of ['mode', 'port', 'host', 'client', 'bodies']) $(key).disabled = active;
    $('toggle').textContent = active ? '停止抓包' : '开始抓包';
    $('toggle').disabled = false;
    $('status').textContent = active ? '抓包中' : '未启动';
    $('status').classList.toggle('live', active);
    if (window.frameElement) parent.document.getElementById('assistant-capture-entry')?.toggleAttribute('data-capturing', active);
    guide();
  }
  function details(row) {
    if (!row) return selected ? '正在读取…' : '选择一条记录查看详情';
    const tunnel = row.method === 'CONNECT';
    if (tab === 'info') return [
      row.method + '  ' + row.url, '',
      ...(row.mock ? ['Mock    ' + row.mock] : []),
      '设备    ' + row.client,
      '开始    ' + time(row.start),
      '状态    ' + (row.error || (tunnel ? (row.end ? '隧道已关闭' : row.status ? '隧道已连接' : '连接中') : row.status || '等待响应')),
      '耗时    ' + ((row.end || Date.now()) - row.start) + ' ms',
      '上行    ' + size(row.sent) + '     下行    ' + size(row.received),
      tunnel ? '\nHTTPS 仅显示连接信息。隧道连接成功不代表接口返回成功。' : '',
    ].join('\n');
    if (tunnel) return 'HTTPS 内容由端到端加密保护，无法查看请求和响应正文。';
    const headers = row[tab + 'Headers'];
    if (!headers) return row.error || '等待数据…';
    let body = row[tab + 'Body'] || '';
    if (body && body.length < 32768) {
      try { body = JSON.stringify(JSON.parse(body), null, 2).slice(0, 131072); } catch {}
    }
    return (tab === 'request' ? row.method + ' ' + row.url : 'HTTP ' + row.status) + '\n\n' +
      Object.entries(headers).map(([key, value]) => key + ': ' + value).join('\n') + (body ? '\n\n' + body : '');
  }
  function render() {
    const term = $('query').value.trim().toLowerCase();
    const kind = $('kind').value;
    const rows = data.rows.filter(r => {
      const protocol = r.method === 'CONNECT' ? 'HTTPS' : 'HTTP';
      return (kind === 'all' || kind === protocol || (kind === 'mock' && r.mock) || (kind === 'errors' && (r.error || r.status >= 400))) &&
        (r.method + ' ' + r.url + ' ' + r.status + ' ' + (r.mock || '')).toLowerCase().includes(term);
    });
    if (!rows.some(r => r.id === selected)) selected = 0;
    const text = details(data.selected?.id === selected ? data.selected : null);
    if ($('content').textContent !== text) $('content').textContent = text;
    $('copy-detail').disabled = !selected;
    const current = data.selected?.id === selected ? data.selected : null;
    $('from-record').disabled = !current || current.method === 'CONNECT';
    $('from-record').onclick = () => window.mockServices.fromRecord(current);
    $('count').textContent = rows.length + ' 条';
    const key = JSON.stringify([selected, active, data.rows.length, rows]);
    if (previous === key) return;
    previous = key;
    const list = $('list');
    const top = list.scrollTop;
    const buttons = rows.map(row => {
      const btn = document.createElement('button');
      btn.className = 'pc-row';
      btn.dataset.id = row.id;
      btn.setAttribute('aria-pressed', row.id === selected);
      btn.classList.toggle('failed', Boolean(row.error || row.status >= 400));
      btn.title = row.url;
      if (row.mock) btn.classList.add('mocked');
      const tunnel = row.method === 'CONNECT';
      for (const value of [time(row.start), tunnel ? 'HTTPS' : row.method, (row.mock ? 'Mock · ' : '') + row.url,
        row.error ? '失败' : tunnel ? (row.end ? '已关闭' : row.status ? '连接' : '…') : row.status || '…',
        size(row.received)]) {
        const span = document.createElement('span');
        span.textContent = value;
        btn.append(span);
      }
      return btn;
    });
    list.replaceChildren(...buttons);
    if (!buttons.length) {
      const empty = document.createElement('div');
      empty.className = 'pc-empty';
      empty.textContent = data.rows.length ? '没有符合条件的记录' : active ? '等待请求 · 在设备浏览器访问 http://proxy.test/ 检查连接' : '启动代理并在设备上配置后，请求将在这里显示';
      list.append(empty);
    }
    list.scrollTop = top;
  }
  async function refresh(action) {
    if (busy) return;
    const now = ++generation;
    if (action) { busy = true; $('toggle').disabled = true; $('error').textContent = ''; }
    try {
      const response = await fetch(url + '?id=' + selected, action ? {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action, host: host(), port: Number($('port').value), client: $('client').value.trim(), bodies: $('bodies').checked }),
      } : {});
      const value = await response.json();
      if (now !== generation) return;
      if (!response.ok) throw new Error(value.error);
      data = value;
      renderConfig();
      render();
    } catch (error) {
      if (now === generation) $('error').textContent = error.message;
    } finally {
      if (action) { busy = false; $('toggle').disabled = false; }
    }
  }
  $('toggle').onclick = () => refresh(active ? 'stop' : 'start');
  $('clear').onclick = () => refresh('clear');
  $('mode').onchange = () => { $('help').open = mobile(); guide(); };
  $('host').onchange = $('port').oninput = guide;
  $('query').oninput = $('kind').onchange = render;
  $('list').onclick = e => {
    const row = e.target.closest('button');
    if (!row) return;
    selected = Number(row.dataset.id);
    render();
    void refresh();
  };
  $('tabs').onclick = e => {
    if (!e.target.dataset.tab) return;
    tab = e.target.dataset.tab;
    for (const el of $('tabs').querySelectorAll('[data-tab]')) el.setAttribute('aria-pressed', el.dataset.tab === tab);
    render();
  };
  for (const [id, source] of [['copy', 'address'], ['copy-detail', 'content']]) {
    $(id).onclick = async () => {
      try {
        await navigator.clipboard.writeText($(source).textContent);
        $(id).textContent = '已复制';
        setTimeout(() => { $(id).textContent = id === 'copy' ? '复制地址' : '复制'; }, 1200);
      } catch { $('error').textContent = '复制失败，请手动选择内容复制'; }
    };
  }
  let timer;
  function route() {
    clearInterval(timer);
    if (location.hash !== '#proxy-capture') return;
    void refresh();
    timer = setInterval(() => {
      if (!document.hidden && (!window.frameElement || window.frameElement.getClientRects().length)) void refresh();
    }, 1200);
  }
  window.addEventListener('hashchange', route);
  route();
})();
