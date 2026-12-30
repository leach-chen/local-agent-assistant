'use strict';

const networkById = (id) => document.getElementById(id);
let networkState = { categories: [], requests: [], currentId: '', result: null };
let networkRequestMenuId = '';
let networkRenamingRequestId = '';

async function networkApi(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: { 'content-type': 'application/json', ...(options.headers || {}) },
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `请求失败 (${response.status})`);
  return data;
}

function setNetworkNotice(text, error = false) {
  const notice = networkById('network-notice');
  notice.textContent = text;
  notice.classList.toggle('error', error);
}

function renderManagedCategories() {
  const list = networkById('network-category-list');
  list.replaceChildren();
  if (!networkState.categories.length) {
    const empty = document.createElement('p');
    empty.className = 'network-category-manage-empty';
    empty.textContent = '还没有分类，请先创建一个。';
    list.append(empty);
    return;
  }
  for (const category of networkState.categories) {
    const row = document.createElement('div');
    row.className = 'network-category-row';
    const info = document.createElement('div');
    info.className = 'network-category-info';
    const name = document.createElement('span');
    name.className = 'network-category-name';
    name.textContent = category.name;
    const count = document.createElement('span');
    count.className = 'network-category-count';
    count.textContent = category.requestCount > 0
      ? `${category.requestCount} 个请求 · 先删除接口`
      : '0 个请求';
    info.append(name, count);
    const actions = document.createElement('div');
    actions.className = 'network-category-row-actions';
    const edit = document.createElement('button');
    edit.className = 'network-category-edit';
    edit.type = 'button';
    edit.textContent = '修改';
    edit.addEventListener('click', () => setNetworkCategoryEdit(category));
    const remove = document.createElement('button');
    remove.className = 'network-category-remove';
    remove.type = 'button';
    remove.textContent = '删除';
    remove.setAttribute('aria-label', `删除分类 ${category.name}`);
    remove.disabled = category.requestCount > 0;
    remove.title = remove.disabled ? '请先删除该分类下的全部接口' : `删除空分类“${category.name}”`;
    remove.addEventListener('click', async () => {
      if (category.requestCount > 0) return;
      if (!(await window.siteDialog.confirm(`删除空分类“${category.name}”？`, {
        title: '删除分类', confirmLabel: '删除', danger: true, tone: 'danger',
      }))) return;
      try {
        await networkApi(`/api/network-requests/categories/${encodeURIComponent(category.id)}`, { method: 'DELETE' });
        if (networkById('network-category-select').value === category.id) resetNetworkRequest();
        await loadNetworkData();
        networkById('network-category-message').textContent = '';
        setNetworkNotice(`分类“${category.name}”已删除。`);
      } catch (error) {
        networkById('network-category-message').textContent = error.message;
      }
    });
    actions.append(edit, remove);
    row.append(info, actions);
    list.append(row);
  }
}

function renderSavedNetworkRequests() {
  const list = networkById('network-request-list');
  const categoryId = networkById('network-category-select').value;
  list.replaceChildren();
  const requests = networkState.requests.filter((item) => item.categoryId === categoryId);
  networkById('network-request-count').textContent = String(requests.length);
  networkById('network-request-count').title = `当前分类 ${requests.length} 个请求，共 ${networkState.requests.length} 个`;
  if (!requests.length) {
    const empty = document.createElement('div');
    empty.className = 'network-category-empty';
    empty.textContent = '此分类还没有已保存的请求';
    list.append(empty);
    return;
  }
  for (const item of requests) {
    const row = document.createElement('div');
    row.className = `network-saved-request${item.id === networkState.currentId ? ' active' : ''}`;
    if (item.id === networkRenamingRequestId) {
      row.classList.add('renaming');
      const form = document.createElement('form');
      form.className = 'network-saved-rename';
      const renameInput = document.createElement('input');
      renameInput.type = 'text';
      renameInput.maxLength = 120;
      renameInput.value = item.name;
      renameInput.setAttribute('aria-label', '请求名称');
      const save = document.createElement('button');
      save.type = 'submit';
      save.title = '保存名称';
      save.setAttribute('aria-label', save.title);
      save.textContent = '✓';
      const cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.title = '取消重命名';
      cancel.setAttribute('aria-label', cancel.title);
      cancel.textContent = '×';
      renameInput.addEventListener('input', () => renameInput.setCustomValidity(''));
      renameInput.addEventListener('keydown', (event) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        networkRenamingRequestId = '';
        renderSavedNetworkRequests();
      });
      cancel.addEventListener('click', () => {
        networkRenamingRequestId = '';
        renderSavedNetworkRequests();
      });
      form.addEventListener('submit', (event) => {
        event.preventDefault();
        const nextName = renameInput.value.trim();
        if (!nextName) {
          renameInput.setCustomValidity('请输入请求名称');
          renameInput.reportValidity();
          return;
        }
        void renameSavedNetworkRequest(item, nextName, save);
      });
      form.append(renameInput, save, cancel);
      row.append(form);
      list.append(row);
      requestAnimationFrame(() => {
        renameInput.focus();
        renameInput.select();
      });
      continue;
    }
    const load = document.createElement('button');
    load.type = 'button';
    const name = document.createElement('span');
    name.className = 'network-saved-name';
    name.textContent = item.name;
    const detail = document.createElement('span');
    detail.className = 'network-saved-detail';
    const method = document.createElement('span');
    method.className = 'network-saved-method';
    method.textContent = item.method;
    detail.append(method, document.createTextNode(item.url));
    load.append(name, detail);
    load.title = item.description || item.url;
    load.addEventListener('click', () => loadNetworkRequest(item));
    const actions = document.createElement('div');
    actions.className = 'network-saved-actions';
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'network-saved-more';
    more.textContent = '•••';
    more.title = `请求操作：${item.name}`;
    more.setAttribute('aria-label', more.title);
    more.setAttribute('aria-haspopup', 'menu');
    more.setAttribute('aria-expanded', String(networkRequestMenuId === item.id));
    more.addEventListener('click', () => {
      networkRequestMenuId = networkRequestMenuId === item.id ? '' : item.id;
      renderSavedNetworkRequests();
    });
    actions.append(more);
    if (networkRequestMenuId === item.id) {
      const menu = document.createElement('div');
      menu.className = 'network-saved-menu';
      menu.setAttribute('role', 'menu');
      const rename = document.createElement('button');
      rename.type = 'button';
      rename.setAttribute('role', 'menuitem');
      rename.innerHTML = '<span aria-hidden="true">✎</span><span>重命名</span>';
      rename.addEventListener('click', () => {
        networkRequestMenuId = '';
        networkRenamingRequestId = item.id;
        renderSavedNetworkRequests();
      });
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'danger';
      remove.setAttribute('role', 'menuitem');
      remove.innerHTML = '<span aria-hidden="true">⌫</span><span>删除</span>';
      remove.addEventListener('click', () => void deleteSavedNetworkRequest(item, remove));
      menu.append(rename, remove);
      actions.append(menu);
      requestAnimationFrame(() => placeNetworkRequestMenu(menu, more));
    }
    row.append(load, actions);
    list.append(row);
  }
}

function placeNetworkRequestMenu(menu, trigger) {
  if (!menu.isConnected) return;
  const triggerRect = trigger.getBoundingClientRect();
  const left = Math.max(8, Math.min(window.innerWidth - menu.offsetWidth - 8, triggerRect.right - menu.offsetWidth));
  const top = triggerRect.bottom + menu.offsetHeight + 6 <= window.innerHeight
    ? triggerRect.bottom + 4
    : Math.max(8, triggerRect.top - menu.offsetHeight - 4);
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
}

async function renameSavedNetworkRequest(item, nextName, trigger) {
  trigger.disabled = true;
  try {
    const { request: saved } = await networkApi('/api/network-requests/save', {
      method: 'POST',
      body: JSON.stringify({
        id: item.id,
        name: nextName,
        categoryId: item.categoryId,
        method: item.method,
        url: item.url,
        description: item.description || '',
        params: item.params || {},
        headers: item.headers || {},
        body: item.body || '',
      }),
    });
    if (networkState.currentId === item.id) networkById('network-request-name').value = saved.name;
    networkRequestMenuId = '';
    networkRenamingRequestId = '';
    await loadNetworkData(saved.categoryId);
    setNetworkNotice(`请求已重命名为“${saved.name}”。`);
  } catch (error) {
    setNetworkNotice(error.message, true);
    trigger.disabled = false;
  }
}

async function deleteSavedNetworkRequest(item, trigger) {
  if (!(await window.siteDialog.confirm(`删除已保存请求“${item.name}”？`, {
    title: '删除网络请求', confirmLabel: '删除', danger: true, tone: 'danger',
  }))) return;
  trigger.disabled = true;
  try {
    await networkApi(`/api/network-requests/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
    networkRequestMenuId = '';
    networkRenamingRequestId = '';
    if (networkState.currentId === item.id) resetNetworkRequest();
    await loadNetworkData();
  } catch (error) {
    setNetworkNotice(error.message, true);
    trigger.disabled = false;
  }
}

function renderNetworkCategories(selectedId = '') {
  const select = networkById('network-category-select');
  const saveSelect = networkById('network-save-category');
  for (const target of [select, saveSelect]) {
    const previous = target.value;
    target.replaceChildren();
    for (const category of networkState.categories) {
      const option = document.createElement('option');
      option.value = category.id;
      option.textContent = category.name;
      target.append(option);
    }
    target.value = selectedId || previous || networkState.categories[0]?.id || '';
  }
  renderManagedCategories();
}

async function loadNetworkData(selectedId = '') {
  try {
    const data = await networkApi('/api/network-requests');
    networkState.categories = data.categories;
    networkState.requests = data.requests;
    renderNetworkCategories(selectedId);
    renderSavedNetworkRequests();
    return true;
  } catch (error) {
    setNetworkNotice(error.message, true);
    networkById('network-request-list').replaceChildren();
    networkById('network-request-count').textContent = '0';
    networkById('network-category-select').replaceChildren();
    networkById('network-save-category').replaceChildren();
    renderManagedCategories();
    return false;
  }
}

function clearNetworkResponse() {
  networkState.result = null;
  networkById('network-response-status').textContent = '尚未发送请求';
  networkById('network-response-status').className = '';
  networkById('network-response-duration').textContent = '';
  networkById('network-response-body').textContent = '';
  networkById('network-response-headers').textContent = '';
  networkById('network-copy-response').disabled = true;
}

const NETWORK_PANE_HEIGHT_KEY = 'local-agent-assistant.network-request-pane-height';
const NETWORK_PANE_MIN_HEIGHT = 112;
const NETWORK_PANE_MAX_HEIGHT = 420;

function getNetworkPaneBounds() {
  const editor = document.querySelector('.network-editor');
  const min = window.matchMedia?.('(max-width: 760px)').matches ? 96 : NETWORK_PANE_MIN_HEIGHT;
  const available = editor?.clientHeight || 0;
  const max = available > 0
    ? Math.max(min, Math.min(NETWORK_PANE_MAX_HEIGHT, available - 240))
    : NETWORK_PANE_MAX_HEIGHT;
  return { min, max };
}

function setNetworkPaneHeight(height, persist = true) {
  const editor = document.querySelector('.network-editor');
  const resizer = networkById('network-pane-resizer');
  if (!editor || !resizer) return;
  const { min, max } = getNetworkPaneBounds();
  const value = Math.round(Math.max(min, Math.min(max, Number(height) || min)));
  editor.style.setProperty('--network-request-pane-height', `${value}px`);
  resizer.setAttribute('aria-valuemin', String(min));
  resizer.setAttribute('aria-valuemax', String(max));
  resizer.setAttribute('aria-valuenow', String(value));
  resizer.setAttribute('aria-valuetext', `${value} 像素`);
  if (persist) {
    try { window.localStorage.setItem(NETWORK_PANE_HEIGHT_KEY, String(value)); } catch {}
  }
}

function initializeNetworkLayoutControls() {
  const editor = document.querySelector('.network-editor');
  const panes = networkById('network-request-panes');
  const resizer = networkById('network-pane-resizer');
  const expand = networkById('network-response-expand');
  if (!editor || !panes || !resizer || !expand) return;

  let savedHeight = '';
  try { savedHeight = window.localStorage.getItem(NETWORK_PANE_HEIGHT_KEY) || ''; } catch {}
  setNetworkPaneHeight(savedHeight || (window.matchMedia?.('(max-height: 800px)')?.matches ? 128 : 152), false);

  let drag = null;
  const updateFromPointer = (event) => {
    if (event.pointerId !== drag?.id) return;
    setNetworkPaneHeight(drag.height + event.clientY - drag.y, false);
  };
  const finishResize = (event) => {
    if (event.pointerId !== drag?.id) return;
    drag = null;
    setNetworkPaneHeight(panes.getBoundingClientRect().height);
    document.body.classList.remove('network-resizing');
  };
  resizer.addEventListener('pointerdown', (event) => {
    if (drag || event.button !== 0 || editor.classList.contains('network-response-expanded')) return;
    event.preventDefault();
    drag = { id: event.pointerId, y: event.clientY, height: panes.getBoundingClientRect().height };
    document.body.classList.add('network-resizing');
    resizer.setPointerCapture?.(event.pointerId);
  });
  resizer.addEventListener('pointermove', updateFromPointer);
  resizer.addEventListener('pointerup', finishResize);
  resizer.addEventListener('pointercancel', finishResize);
  resizer.addEventListener('lostpointercapture', finishResize);
  resizer.addEventListener('keydown', (event) => {
    const { min, max } = getNetworkPaneBounds();
    const current = Number.parseFloat(getComputedStyle(editor).getPropertyValue('--network-request-pane-height')) || min;
    let next;
    if (event.key === 'ArrowUp') next = current - 16;
    else if (event.key === 'ArrowDown') next = current + 16;
    else if (event.key === 'Home') next = min;
    else if (event.key === 'End') next = max;
    else return;
    event.preventDefault();
    setNetworkPaneHeight(next);
  });

  const setResponseExpanded = (expanded) => {
    editor.classList.toggle('network-response-expanded', expanded);
    expand.setAttribute('aria-pressed', String(expanded));
    expand.setAttribute('aria-label', expanded ? '收起响应区域' : '展开响应区域');
    expand.title = expanded ? '收起响应区域（Esc）' : '展开响应区域';
    expand.textContent = expanded ? '↙' : '↗';
  };
  expand.addEventListener('click', () => setResponseExpanded(!editor.classList.contains('network-response-expanded')));
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && editor.classList.contains('network-response-expanded')) setResponseExpanded(false);
  });
}

initializeNetworkLayoutControls();

function resetNetworkRequest() {
  networkState.currentId = '';
  networkById('network-request-id').value = '';
  networkById('network-request-name').value = '';
  networkById('network-description').value = '';
  networkById('network-method').value = 'GET';
  networkById('network-url').value = '';
  networkById('network-params').value = '{}';
  networkById('network-headers').value = '{}';
  networkById('network-body').value = '';
  networkById('network-method').dispatchEvent(new Event('change'));
  clearNetworkResponse();
  setNetworkNotice('');
  renderSavedNetworkRequests();
}

function loadNetworkRequest(item) {
  networkState.currentId = item.id;
  networkById('network-request-id').value = item.id;
  networkById('network-request-name').value = item.name;
  networkById('network-description').value = item.description || '';
  networkById('network-method').value = item.method;
  networkById('network-url').value = item.url;
  networkById('network-params').value = JSON.stringify(item.params || {}, null, 2);
  networkById('network-headers').value = JSON.stringify(item.headers || {}, null, 2);
  networkById('network-body').value = item.body || '';
  networkById('network-category-select').value = item.categoryId;
  networkById('network-method').dispatchEvent(new Event('change'));
  clearNetworkResponse();
  setNetworkNotice('已载入本地请求配置。');
  renderSavedNetworkRequests();
}

function readNetworkConfig() {
  const parseObject = (id, label) => {
    let value;
    try { value = JSON.parse(networkById(id).value || '{}'); } catch { throw new Error(`${label}必须是有效 JSON`); }
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label}必须是 JSON 对象`);
    return value;
  };
  const method = networkById('network-method').value;
  return {
    method,
    url: networkById('network-url').value.trim(),
    description: networkById('network-description').value.trim(),
    params: parseObject('network-params', '查询参数'),
    headers: parseObject('network-headers', '请求头'),
    body: ['GET', 'HEAD'].includes(method) ? '' : networkById('network-body').value,
  };
}

function formatNetworkBody(body, headers = {}) {
  const contentType = Object.entries(headers).find(([key]) => key.toLowerCase() === 'content-type')?.[1] || '';
  if (/\bjson\b/i.test(contentType)) {
    try { return JSON.stringify(JSON.parse(body), null, 2); } catch {}
  }
  return body;
}

networkById('network-method').addEventListener('change', () => {
  const noBody = ['GET', 'HEAD'].includes(networkById('network-method').value);
  networkById('network-body').disabled = noBody;
  if (noBody) networkById('network-body').placeholder = `${networkById('network-method').value} 请求不能包含正文`;
  else networkById('network-body').placeholder = '输入 JSON 或其他请求正文；Content-Type 可在请求头中指定';
});

networkById('network-send-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = networkById('network-send');
  let config;
  try { config = readNetworkConfig(); } catch (error) { setNetworkNotice(error.message, true); return; }
  button.disabled = true;
  button.textContent = '发送中…';
  networkById('network-response-status').textContent = '请求中…';
  networkById('network-response-status').className = '';
  setNetworkNotice('');
  try {
    const { result } = await networkApi('/api/network-requests/send', {
      method: 'POST', body: JSON.stringify(config),
    });
    networkState.result = result;
    if(!result.ok)window.taskCenter?.anomaly('网络请求异常',config.method+' '+config.url.split('?')[0]+' HTTP '+result.status+'\n'+String(result.body).slice(0,1500));
    networkById('network-response-status').textContent = `${result.status} ${result.statusText || ''}`.trim();
    networkById('network-response-status').className = result.ok ? 'success' : 'failure';
    networkById('network-response-duration').textContent = `${result.durationMs} ms`;
    networkById('network-response-body').textContent = formatNetworkBody(result.body, result.headers);
    networkById('network-response-headers').textContent = JSON.stringify(result.headers, null, 2);
    networkById('network-copy-response').disabled = false;
    setNetworkNotice('请求已完成。');
  } catch (error) {
    clearNetworkResponse();
    networkById('network-response-status').textContent = '请求失败';
    networkById('network-response-status').className = 'failure';
    window.taskCenter?.anomaly('网络请求异常',error.message);
    networkById('network-response-body').textContent = error.message;
    setNetworkNotice(error.message, true);
  } finally {
    button.disabled = false;
    button.textContent = '发送';
  }
});

networkById('network-new-request').addEventListener('click', resetNetworkRequest);
networkById('network-category-select').addEventListener('change', () => renderSavedNetworkRequests());
function setNetworkCategoryEdit(category = null) {
  networkById('network-category-id').value = category?.id || '';
  networkById('network-category-name').value = category?.name || '';
  networkById('network-category-submit').textContent = category ? '保存修改' : '新增分类';
  networkById('network-category-cancel-edit').hidden = !category;
}

function openCategoryManager() {
  networkById('network-category-form').reset();
  setNetworkCategoryEdit();
  networkById('network-category-message').textContent = '';
  renderManagedCategories();
  networkById('network-category-dialog').showModal();
  networkById('network-category-name').focus();
}
networkById('network-manage-categories').addEventListener('click', openCategoryManager);
networkById('network-category-cancel-edit').addEventListener('click', () => setNetworkCategoryEdit());
networkById('network-category-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const id = networkById('network-category-id').value;
  try {
    const { category } = await networkApi('/api/network-requests/categories', {
      method: 'POST', body: JSON.stringify({ ...(id ? { id } : {}), name: networkById('network-category-name').value.trim() }),
    });
    setNetworkCategoryEdit();
    await loadNetworkData(category.id);
    networkById('network-category-message').textContent = '';
    setNetworkNotice(`${id ? '已修改' : '已新增'}分类“${category.name}”。`);
    networkById('network-category-name').focus();
  } catch (error) {
    networkById('network-category-message').textContent = error.message;
  }
});
networkById('network-save-request').addEventListener('click', () => {
  if (!networkState.categories.length) {
    setNetworkNotice('请先创建一个分类。', true);
    openCategoryManager();
    return;
  }
  networkById('network-save-name').value = networkById('network-request-name').value.trim();
  networkById('network-save-category').value = networkById('network-category-select').value || networkState.categories[0].id;
  networkById('network-save-message').textContent = '';
  networkById('network-save-dialog').showModal();
  networkById('network-save-name').focus();
});
networkById('network-save-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  let config;
  try { config = readNetworkConfig(); } catch (error) { networkById('network-save-message').textContent = error.message; return; }
  try {
    const { request: saved } = await networkApi('/api/network-requests/save', {
      method: 'POST',
      body: JSON.stringify({
        ...config,
        id: networkState.currentId || undefined,
        name: networkById('network-save-name').value.trim(),
        categoryId: networkById('network-save-category').value,
        description: config.description,
      }),
    });
    networkState.currentId = saved.id;
    networkById('network-request-id').value = saved.id;
    networkById('network-request-name').value = saved.name;
    networkById('network-description').value = saved.description || '';
    networkById('network-category-select').value = saved.categoryId;
    networkById('network-save-dialog').close();
    await loadNetworkData(saved.categoryId);
    setNetworkNotice('请求已保存到本机数据库。');
  } catch (error) { networkById('network-save-message').textContent = error.message; }
});

for (const tab of document.querySelectorAll('[data-network-tab]')) {
  tab.addEventListener('click', () => {
    document.querySelectorAll('[data-network-tab]').forEach((item) => {
      const active = item === tab;
      item.classList.toggle('active', active);
      item.setAttribute('aria-selected', String(active));
    });
    document.querySelectorAll('[data-network-panel]').forEach((panel) => {
      panel.hidden = panel.dataset.networkPanel !== tab.dataset.networkTab;
    });
  });
}
for (const tab of document.querySelectorAll('[data-response-tab]')) {
  tab.addEventListener('click', () => {
    document.querySelectorAll('[data-response-tab]').forEach((item) => {
      const active = item === tab;
      item.classList.toggle('active', active);
      item.setAttribute('aria-selected', String(active));
    });
    document.querySelectorAll('[data-response-panel]').forEach((panel) => {
      panel.hidden = panel.dataset.responsePanel !== tab.dataset.responseTab;
    });
  });
}
function activeNetworkResponseBody() {
  return document.querySelector('[data-response-panel]:not([hidden])') || networkById('network-response-body');
}

function selectNetworkResponseBody() {
  const body = activeNetworkResponseBody();
  const selection = window.getSelection();
  const range = document.createRange();
  range.selectNodeContents(body);
  selection.removeAllRanges(); selection.addRange(range);
  body.focus({ preventScroll: true });
}

async function copyNetworkResponseText() {
  const text = activeNetworkResponseBody().textContent;
  if (!text) { setNetworkNotice('当前响应没有可复制的内容。', true); return; }
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const textarea = document.createElement('textarea');
    textarea.value = text; textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed'; textarea.style.opacity = '0';
    document.body.append(textarea); textarea.select();
    try { if (!document.execCommand('copy')) throw new Error('copy failed'); }
    catch { textarea.remove(); setNetworkNotice('复制失败，请手动选中响应内容后复制。', true); return; }
    textarea.remove();
  }
  setNetworkNotice('响应内容已复制。');
}

networkById('network-copy-response').addEventListener('click', async () => {
  try {
    await copyNetworkResponseText();
  } catch { setNetworkNotice('复制失败，请检查浏览器剪贴板权限。', true); }
});
for (const body of document.querySelectorAll('.network-response-body')) {
  body.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
      event.preventDefault(); event.stopPropagation(); selectNetworkResponseBody();
    } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'c' && window.getSelection()?.toString()) {
      event.preventDefault(); void copyNetworkResponseText();
    }
  });
}
for (const button of document.querySelectorAll('[data-network-close]')) {
  button.addEventListener('click', () => networkById(button.dataset.networkClose).close());
}
document.addEventListener('click', (event) => {
  if (!networkRequestMenuId || event.target.closest('.network-saved-actions')) return;
  networkRequestMenuId = '';
  renderSavedNetworkRequests();
});
networkById('network-request-list').addEventListener('scroll', () => {
  if (!networkRequestMenuId) return;
  networkRequestMenuId = '';
  renderSavedNetworkRequests();
});
window.loadNetworkData = loadNetworkData;
