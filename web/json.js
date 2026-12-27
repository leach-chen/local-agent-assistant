'use strict';

(() => {
  if (window.embeddedTool && window.embeddedTool !== 'json') return;
  const input = document.getElementById('json-input');
  const status = document.getElementById('json-status');
  const tabsElement = document.getElementById('json-tabs');
  const newButton = document.getElementById('json-new');
  const MAX_WINDOWS = 10;
  const STORAGE_KEY = 'local-agent-assistant-json-windows-v1';
  const windows = [];
  let active = null;
  let sequence = 0;

  function persist() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({
        sequence,
        activeId: active?.id || null,
        windows: windows.map(item => ({ id: item.id, label: item.label, content: item.content, status: item.status, statusKind: item.statusKind })),
      }));
    } catch {}
  }

  function setStatus(message, kind = '') {
    if (active) {
      active.status = message;
      active.statusKind = kind;
    }
    status.textContent = message;
    status.className = `json-status${kind ? ` ${kind}` : ''}`;
  }

  function saveActiveContent() {
    if (active) active.content = input.value;
  }

  function renderTabs() {
    tabsElement.replaceChildren();
    for (const item of windows) {
      const tab = document.createElement('div');
      tab.className = `json-tab${item === active ? ' active' : ''}`;
      tab.setAttribute('role', 'presentation');

      const select = document.createElement('button');
      select.className = 'json-tab-select';
      select.type = 'button';
      select.setAttribute('role', 'tab');
      select.setAttribute('aria-selected', String(item === active));
      select.textContent = item.label;
      select.addEventListener('click', () => activate(item));

      const close = document.createElement('button');
      close.className = 'json-tab-close';
      close.type = 'button';
      close.title = `关闭${item.label}`;
      close.setAttribute('aria-label', `关闭${item.label}`);
      close.textContent = '×';
      close.addEventListener('click', () => void closeWindow(item));
      tab.append(select, close);
      tabsElement.append(tab);
    }
    newButton.disabled = windows.length >= MAX_WINDOWS;
  }

  function activate(item) {
    if (!windows.includes(item) || item === active) return;
    saveActiveContent();
    active = item;
    input.value = item.content;
    status.textContent = item.status;
    status.className = `json-status${item.statusKind ? ` ${item.statusKind}` : ''}`;
    renderTabs();
    persist();
    input.focus();
  }

  function createWindow() {
    if (windows.length >= MAX_WINDOWS) return;
    saveActiveContent();
    const item = {
      id: ++sequence,
      label: `JSON ${sequence}`,
      content: '',
      status: '',
      statusKind: '',
    };
    windows.push(item);
    active = null;
    activate(item);
  }

  async function closeWindow(item) {
    const index = windows.indexOf(item);
    if (index < 0) return;
    if (!(await window.siteDialog.confirm(`确定关闭“${item.label}”吗？窗口中的 JSON 内容将不再保留。`, {
      title: '关闭 JSON 窗口', confirmLabel: '关闭窗口', danger: true, tone: 'warning',
    }))) return;
    if (item === active) saveActiveContent();
    windows.splice(index, 1);
    if (!windows.length) {
      active = null;
      createWindow();
      return;
    }
    if (item === active) {
      active = null;
      activate(windows[Math.max(0, index - 1)]);
    } else {
      renderTabs();
    }
    persist();
  }

  function transform(compact) {
    if (!active) return;
    const source = input.value.trim();
    if (!source) {
      setStatus('请输入 JSON 内容。', 'error-text');
      input.focus();
      return;
    }

    try {
      const value = JSON.parse(source);
      const result = JSON.stringify(value, null, compact ? 0 : 2);
      input.value = result;
      active.content = result;
      input.setSelectionRange(0, 0);
      input.scrollTop = 0;
      input.scrollLeft = 0;
      persist();
      setStatus(compact ? '压缩完成' : `格式化完成 · ${result.split('\n').length} 行`, 'success');
    } catch (error) {
      const position = error.message.match(/position (\d+)/i);
      if (position) {
        const beforeError = source.slice(0, Number(position[1]));
        const line = beforeError.split('\n').length;
        const column = beforeError.length - beforeError.lastIndexOf('\n');
        setStatus(`解析失败，第 ${line} 行第 ${column} 列：${error.message}`, 'error-text');
      } else {
        setStatus(`JSON 解析失败：${error.message}`, 'error-text');
      }
    }
  }

  document.getElementById('json-format').addEventListener('click', () => transform(false));
  document.getElementById('json-compact').addEventListener('click', () => transform(true));
  newButton.addEventListener('click', createWindow);
  input.addEventListener('input', () => {
    if (!active) return;
    active.content = input.value;
    persist();
    if (active.status) setStatus('');
  });
  input.addEventListener('keydown', (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') transform(false);
  });

  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
    if (Array.isArray(saved.windows)) {
      for (const item of saved.windows.slice(0, MAX_WINDOWS)) {
        if (!item || typeof item.content !== 'string' || typeof item.id !== 'number') continue;
        windows.push({ id: item.id, label: typeof item.label === 'string' ? item.label : `JSON ${item.id}`, content: item.content, status: typeof item.status === 'string' ? item.status : '', statusKind: typeof item.statusKind === 'string' ? item.statusKind : '' });
      }
      sequence = Math.max(0, Number(saved.sequence) || 0, ...windows.map(item => item.id));
      active = windows.find(item => item.id === saved.activeId) || windows[0] || null;
    }
  } catch {}
  if (!windows.length) createWindow();
  else {
    input.value = active.content;
    status.textContent = active.status;
    status.className = `json-status${active.statusKind ? ` ${active.statusKind}` : ''}`;
    renderTabs();
  }
})();
