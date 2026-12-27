'use strict';

(() => {
  if (window.embeddedTool && window.embeddedTool !== 'qrcode') return;
  const list = document.getElementById('qr-list');
  const addButton = document.getElementById('qr-add');
  const MAX_CODES = 10;
  const AUTO_SAVE_DELAY = 600;
  const items = [];
  let creating = false;

  async function requestJson(url, options) {
    const response = await fetch(url, options);
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.error || `请求失败 (${response.status})`);
    return payload;
  }

  async function requestQrCode(content) {
    const payload = await requestJson('/api/qrcode', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content }),
    });
    return payload.imageDataUrl;
  }

  function updateAddButton() {
    addButton.disabled = creating || items.length >= MAX_CODES;
    addButton.title = items.length >= MAX_CODES ? '最多同时创建 10 个二维码' : '新增二维码';
  }

  function setStatus(item, message, type = '') {
    item.status.textContent = message;
    item.status.classList.toggle('success', type === 'success');
    item.status.classList.toggle('error-text', type === 'error');
  }

  function nextDefaultTitle() {
    const used = new Set(items.map((item) => item.titleInput.value.trim()));
    let index = 1;
    while (used.has(`二维码 ${index}`)) index += 1;
    return `二维码 ${index}`;
  }

  function isDirty(item) {
    return item.titleInput.value.trim() !== item.savedTitle || item.contentInput.value !== item.savedContent;
  }

  async function persistItem(item) {
    if (!items.includes(item)) return false;
    const title = item.titleInput.value.trim() || '未命名二维码';
    const content = item.contentInput.value;
    item.titleInput.value = title;
    if (!isDirty(item)) return true;
    setStatus(item, '正在保存…');
    try {
      const { item: saved } = await requestJson('/api/qrcode-items', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: item.id, title, content }),
      });
      item.savedTitle = saved.title;
      item.savedContent = saved.content;
      item.titleInput.value = saved.title;
      const previewStale = item.imageDataUrl && content !== item.generatedContent;
      setStatus(item, previewStale ? '内容已保存，请重新生成' : '已自动保存', previewStale ? '' : 'success');
      return true;
    } catch (error) {
      setStatus(item, error.message, 'error');
      return false;
    } finally {
      if (isDirty(item) && !item.saveTimer) scheduleSave(item);
    }
  }

  function saveItem(item) {
    if (item.saveTimer) clearTimeout(item.saveTimer);
    item.saveTimer = null;
    const task = item.saveQueue.then(() => persistItem(item));
    item.saveQueue = task.then(() => undefined, () => undefined);
    return task;
  }

  function scheduleSave(item) {
    if (item.saveTimer) clearTimeout(item.saveTimer);
    item.saveTimer = setTimeout(() => {
      item.saveTimer = null;
      void saveItem(item);
    }, AUTO_SAVE_DELAY);
  }

  async function generatePreview(item, restoring = false) {
    const source = item.contentInput.value;
    item.generateButton.disabled = true;
    setStatus(item, restoring ? '正在恢复预览…' : '正在生成…');
    try {
      if (!restoring && !(await saveItem(item))) return;
      const imageDataUrl = await requestQrCode(source);
      if (!items.includes(item)) return;
      item.generatedContent = source;
      item.imageDataUrl = imageDataUrl;
      item.image.src = imageDataUrl;
      item.image.alt = item.titleInput.value;
      item.image.hidden = false;
      item.empty.hidden = true;
      item.downloadButton.disabled = false;
      setStatus(item, restoring ? '已恢复' : '生成完成', 'success');
    } catch (error) {
      setStatus(item, error.message, 'error');
    } finally {
      item.generateButton.disabled = false;
    }
  }

  function renderItem(data, { focus = false } = {}) {
    const item = {
      id: data.id,
      savedTitle: data.title,
      savedContent: data.content,
      generatedContent: '',
      imageDataUrl: '',
      saveTimer: null,
      saveQueue: Promise.resolve(),
      card: document.createElement('article'),
    };
    item.card.className = 'qr-item';

    const header = document.createElement('div');
    header.className = 'qr-item-header';
    const title = document.createElement('input');
    title.className = 'qr-title';
    title.type = 'text';
    title.maxLength = 120;
    title.autocomplete = 'off';
    title.value = data.title;
    title.placeholder = '二维码标题';
    title.setAttribute('aria-label', '二维码标题');
    item.titleInput = title;
    const remove = document.createElement('button');
    remove.className = 'qr-remove';
    remove.type = 'button';
    remove.title = `删除 ${data.title}`;
    remove.setAttribute('aria-label', remove.title);
    remove.textContent = '×';
    header.append(title, remove);

    const content = document.createElement('textarea');
    content.className = 'qr-content';
    content.rows = 4;
    content.maxLength = 2000;
    content.value = data.content;
    content.placeholder = '输入文本、网址或其他需要编码的内容';
    content.setAttribute('aria-label', `${data.title} 内容`);
    item.contentInput = content;

    const preview = document.createElement('div');
    preview.className = 'qr-preview';
    const empty = document.createElement('div');
    empty.className = 'qr-preview-empty';
    empty.innerHTML = '<span aria-hidden="true">▦</span><small>生成后在这里显示</small>';
    item.empty = empty;
    const image = document.createElement('img');
    image.alt = data.title;
    image.hidden = true;
    item.image = image;
    preview.append(empty, image);

    const footer = document.createElement('div');
    footer.className = 'qr-item-footer';
    const status = document.createElement('span');
    status.className = 'qr-status';
    status.setAttribute('role', 'status');
    item.status = status;
    const actions = document.createElement('div');
    actions.className = 'qr-actions';
    const download = document.createElement('button');
    download.className = 'secondary-button';
    download.type = 'button';
    download.textContent = '下载 PNG';
    download.disabled = true;
    item.downloadButton = download;
    const generate = document.createElement('button');
    generate.className = 'primary-button';
    generate.type = 'button';
    generate.textContent = '生成二维码';
    item.generateButton = generate;
    actions.append(download, generate);
    footer.append(status, actions);
    item.card.append(header, content, preview, footer);

    title.addEventListener('input', () => {
      remove.title = `删除 ${title.value.trim() || '未命名二维码'}`;
      remove.setAttribute('aria-label', remove.title);
      scheduleSave(item);
    });
    title.addEventListener('blur', () => void saveItem(item));
    content.addEventListener('input', () => {
      if (item.imageDataUrl && content.value !== item.generatedContent) setStatus(item, '内容已修改，请重新生成');
      scheduleSave(item);
    });
    content.addEventListener('blur', () => void saveItem(item));
    content.addEventListener('keydown', (event) => {
      if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') void generatePreview(item);
    });
    generate.addEventListener('click', () => void generatePreview(item));
    download.addEventListener('click', () => {
      if (!item.imageDataUrl) return;
      const link = document.createElement('a');
      const filename = (title.value.trim() || 'qrcode').replace(/[\\/:*?"<>|]+/g, '-').slice(0, 80);
      link.href = item.imageDataUrl;
      link.download = `${filename}.png`;
      link.click();
    });
    remove.addEventListener('click', async () => {
      const displayTitle = title.value.trim() || '未命名二维码';
      if (!(await window.siteDialog.confirm(`确定删除“${displayTitle}”吗？`, {
        title: '删除二维码', confirmLabel: '删除', danger: true, tone: 'danger',
      }))) return;
      remove.disabled = true;
      if (item.saveTimer) clearTimeout(item.saveTimer);
      item.saveTimer = null;
      await item.saveQueue;
      try {
        await requestJson(`/api/qrcode-items/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
        const index = items.indexOf(item);
        if (index >= 0) items.splice(index, 1);
        item.card.remove();
        updateAddButton();
        if (!items.length) await createItem();
      } catch (error) {
        remove.disabled = false;
        setStatus(item, error.message, 'error');
      }
    });

    items.push(item);
    list.append(item.card);
    updateAddButton();
    if (data.content) void generatePreview(item, true);
    if (focus) {
      title.focus();
      title.select();
    }
  }

  async function createItem() {
    if (creating || items.length >= MAX_CODES) return;
    creating = true;
    updateAddButton();
    try {
      const { item } = await requestJson('/api/qrcode-items', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: nextDefaultTitle(), content: '' }),
      });
      renderItem(item, { focus: true });
    } catch (error) {
      const message = document.createElement('p');
      message.className = 'qr-load-error';
      message.textContent = error.message;
      list.append(message);
    } finally {
      creating = false;
      updateAddButton();
    }
  }

  async function loadItems() {
    try {
      const payload = await requestJson('/api/qrcode-items');
      for (const item of (payload.items || []).slice(0, MAX_CODES)) renderItem(item);
      if (!items.length) await createItem();
    } catch (error) {
      const message = document.createElement('p');
      message.className = 'qr-load-error';
      message.textContent = error.message;
      list.append(message);
    }
  }

  addButton.addEventListener('click', () => void createItem());
  const ready=loadItems();
  window.workbenchQr=async text=>{
    await ready;
    let item=items.find(i=>!i.contentInput.value);
    if(!item){ await createItem();item=items.find(i=>!i.contentInput.value); }
    if(!item)throw Error('请先移除一个二维码');
    item.contentInput.value=text;
    await saveItem(item);
    await generatePreview(item);
    item.contentInput.scrollIntoView({block:'nearest'});
  };
})();
