(() => {
  'use strict';
  const $ = id => document.getElementById('pc-' + id);
  const dialog = $('editor');
  const pretty = value => JSON.stringify(value, null, 2);
  const blank = name => ({ name, status: 200, delay: 0, body: {} });
  let config, rules = [], draft, generation = 0, lastConfig;
  async function api(action, payload = {}) {
    const res = await fetch('/api/proxy-capture', { method: 'POST', headers: { 'content-type':'application/json' },
      body: JSON.stringify({ action, ...payload }) });
    const result = await res.json();
    if (!res.ok) throw Error(result.error || '操作失败');
    return result;
  }
  function run(fn) {
    return async event => {
      const error = $(dialog.open ? 'editor-error' : 'rule-error');
      error.textContent = '';
      try { await fn(event); }
      catch (e) { error.textContent = e.message; }
    };
  }
  const address = () => 'http://' + $('bind').value + ':' + $('mock-port').value;
  function guide() {
    $('phone').hidden = $('bind').value === '127.0.0.1';
    $('mock-guide').textContent = (config ? '服务运行中 · ' : '启动后将应用的 API 地址改为 ') + address() +
      ' 。' + ($('phone').hidden ? '手机测试可选择电脑的 Wi-Fi 网卡。' : '仅指定手机可直接连接，无需配置代理。') +
      ' 完整 HTTP 地址规则需要在「抓包记录」开启代理。';
  }
  function update(data) {
    const next = JSON.stringify([data.config, data.mockConfig, data.interfaces]);
    if (lastConfig === next) return;
    lastConfig = next;
    config = data.mockConfig;
    const chosen = config?.host || $('bind').value;
    $('bind').replaceChildren(new Option('本机', '127.0.0.1'),
      ...data.interfaces.map(i => new Option(i.name + ' · ' + i.address, i.address)));
    if (config && ![...$('bind').options].some(o => o.value === chosen)) $('bind').add(new Option(chosen, chosen));
    $('bind').value = chosen;
    if (!$('bind').value) $('bind').selectedIndex = 0;
    if (config) {
      $('mock-port').value = config.port;
      if (config.host !== '127.0.0.1') $('phone').value = config.client;
    }
    for (const key of ['bind','phone','mock-port']) $(key).disabled = !!config;
    $('serve').disabled = false;
    $('serve').textContent = config ? '停止服务' : '启动服务';
    $('services').textContent = [data.config && '抓包中', config && 'Mock 运行中'].filter(Boolean).join(' · ');
    if (frameElement) parent.document.getElementById('assistant-capture-entry')?.toggleAttribute('data-mocking', !!config);
    guide();
    render();
  }
  $('bind').onchange = $('mock-port').oninput = guide;
  $('serve').onclick = run(async () => {
    $('serve').disabled = true;
    try {
      update(await api(config ? 'mock-stop' : 'mock-start', {
        host: $('bind').value, port: Number($('mock-port').value), client: $('phone').value.trim(),
      }));
    } finally { $('serve').disabled = false; }
  });

  async function change(action, params) {
    rules = (await api(action, params)).rules;
    render();
  }
  function actionButton(label, fn) {
    const button = document.createElement('button');
    button.textContent = label;
    button.onclick = run(fn);
    return button;
  }
  function render() {
    const term = $('find').value.toLowerCase().trim();
    const list = $('rules');
    list.replaceChildren();
    for (const rule of rules) {
      const { id, method, url, match, scenarios, enabled, active } = rule;
      if (![method,url,...scenarios.map(s => s.name)].join(' ').toLowerCase().includes(term)) continue;
      const item = document.createElement('article');
      const title = document.createElement('strong');
      const local = url.startsWith('/');
      title.textContent = method + '  ' + url;
      const subtitle = document.createElement('small');
      subtitle.textContent = [local ? '独立服务' : 'HTTP 代理', match === 'path' ? '忽略查询参数' : '精确匹配',
        enabled ? '已启用' : '已停用'].join(' · ');
      const actions = document.createElement('div');
      actions.className = 'pc-line';
      const select = document.createElement('select');
      select.setAttribute('aria-label', '当前场景');
      scenarios.forEach((s,i) => select.add(new Option(s.name + ' · ' + s.status + ' · ' + s.delay + ' ms', i)));
      select.value = active;
      select.onchange = run(async () => {
        try { await change('select', { id, active: Number(select.value) }); }
        finally { select.value = active; }
      });
      actions.append(select, actionButton(enabled ? '停用' : '启用', () => change('select', { id, enabled: !enabled })));
      if (local && config) actions.append(actionButton('复制地址', async e => {
        const button = e.currentTarget;
        await navigator.clipboard.writeText(address() + url);
        button.textContent = '已复制';
        setTimeout(() => { button.textContent = '复制地址'; }, 1200);
      }));
      actions.append(actionButton('编辑', async () => edit((await api('read', { id })).rule)),
        actionButton('删除', async () => {
          if (await window.siteDialog.confirm('删除 ' + method + ' ' + url + ' 及其全部场景？', { title:'删除规则',confirmLabel:'删除',danger:true }))
            await change('remove', { id });
        }));
      item.append(title, subtitle, actions);
      list.append(item);
    }
    if (!list.children.length) {
      const empty = document.createElement('div');
      empty.className = 'pc-empty';
      empty.textContent = term ? '未找到匹配规则' : '从抓包记录创建 Mock，或使用 AI 根据接口文档生成场景。';
      list.append(empty);
    }
  }
  $('find').oninput = render;
  function switchTab(mock) {
    $('records').hidden = mock;
    $('mock').hidden = !mock;
    $('records-tab').setAttribute('aria-pressed', !mock);
    $('rules-tab').setAttribute('aria-pressed', mock);
    if (mock) void run(() => change('rules'))();
  }
  $('rules-tab').onclick = () => switchTab(true);
  $('records-tab').onclick = () => switchTab(false);
  function show(ai, title) {
    generation++;
    $('heading').textContent = title;
    $('create-ai').hidden = !ai;
    $('save-bar').hidden = $('form').hidden = ai;
    $('editor-error').textContent = '';
    if (!dialog.open) dialog.showModal();
  }
  function scope() {
    $('scope').textContent = $('target').value.trim().startsWith('http://')
      ? 'HTTP 代理 · 命中后直接返回模拟内容，不再请求该后端。'
      : '独立服务 · 使用 / 开头的路径。需要拦截代理请求时，请填写完整 HTTP 地址。';
  }
  $('target').oninput = scope;
  function edit(rule, heading) {
    draft = rule;
    $('target').value = draft.url;
    $('method').value = draft.method;
    $('match').value = draft.match;
    $('enabled').checked = draft.enabled ?? true;
    scope();
    loadScenario();
    show(false, heading || (draft.id ? '编辑规则' : '新建规则'));
  }
  function loadScenario() {
    const { scenarios, active } = draft;
    $('scenario').replaceChildren(...scenarios.map((s,i) => new Option(s.name, i)));
    $('scenario').value = active;
    $('name').value = scenarios[active].name;
    $('code').value = scenarios[active].status;
    $('delay').value = scenarios[active].delay;
    $('body').value = pretty(scenarios[active].body);
    $('drop').disabled = scenarios.length === 1;
    $('add').disabled = scenarios.length >= 12;
  }
  function storeScenario() {
    const name = $('name').value.trim(), status = $('code').valueAsNumber, delay = $('delay').valueAsNumber;
    if (!name || draft.scenarios.some((s,i) => s.name === name && i !== draft.active)) throw Error('请填写不重复的场景名称');
    if (!Number.isInteger(status) || status < 200 || status > 599) throw Error('状态码应为 200 到 599 的整数');
    if (!Number.isInteger(delay) || delay < 0 || delay > 30000) throw Error('延迟应为 0 到 30000 毫秒的整数');
    let body;
    try { body = JSON.parse($('body').value); } catch { throw Error('响应内容不是有效的 JSON'); }
    draft.scenarios[draft.active] = { name, status, delay, body };
  }
  $('scenario').onchange = run(() => {
    const next = Number($('scenario').value);
    $('scenario').value = draft.active;
    storeScenario();
    draft.active = next;
    loadScenario();
  });
  $('format').onclick = run(() => { storeScenario(); loadScenario(); });
  $('add').onclick = run(() => {
    storeScenario();
    let i = draft.scenarios.length + 1;
    while (draft.scenarios.some(s => s.name === '场景 ' + i)) i++;
    draft.active = draft.scenarios.push(blank('场景 ' + i)) - 1;
    loadScenario();
  });
  $('drop').onclick = () => {
    draft.scenarios.splice(draft.active, 1);
    draft.active = Math.max(draft.active - 1, 0);
    loadScenario();
  };
  $('close').onclick = () => dialog.close();
  $('save').onclick = run(async () => {
    storeScenario();
    $('save').disabled = true;
    try {
      await change('save', { rule: { ...draft, url: $('target').value.trim(), method: $('method').value,
        match: $('match').value, enabled: $('enabled').checked } });
      $('find').value = '';
      render();
      dialog.close();
    } finally { $('save').disabled = false; }
  });
  $('new').onclick = () => edit({ method:'GET', url:'', match:'path', active:0, scenarios:[blank('成功')] });
  $('ai').onclick = () => show(true, 'AI 生成 Mock');
  $('generate').onclick = run(async () => {
    const version = generation;
    $('generate').disabled = true;
    $('generate').textContent = '生成中…';
    try {
      const { draft } = await api('generate', { text: $('prompt').value });
      if (dialog.open && generation === version) edit(draft, '预览 AI 草稿');
    } finally { $('generate').disabled = false; $('generate').textContent = '生成草稿'; }
  });
  window.openMockDraft = async rule => {
    const result = await api('preview', { rule });
    switchTab(true);
    edit(result.draft, '预览在线助手草稿');
  };
  window.mockServices = { update, fromRecord(row) {
    if (!row || row.method === 'CONNECT') return;
    switchTab(true);
    const scenario = blank('抓包响应');
    scenario.status = row.status >= 200 ? row.status : 200;
    let loaded = false;
    try { scenario.body = JSON.parse(row.responseBody); loaded = true; } catch {}
    edit({ url:row.url, method:row.method, match:'exact', active:0, scenarios:[scenario] }, '从抓包记录创建');
    $('editor-error').textContent = [
      !loaded && '没有可用的 JSON 预览，请手动填写响应内容。',
      row.url.includes('***') && '查询参数已脱敏。可改用忽略查询参数，避免精确匹配失败。',
    ].filter(Boolean).join(' ');
  } };
})();
