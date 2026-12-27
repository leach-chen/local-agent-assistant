'use strict';

(() => {
  if (window.embeddedTool && window.embeddedTool !== 'markdown') return;
  const input = document.getElementById('markdown-input');
  const titleInput = document.getElementById('markdown-title');
  const preview = document.getElementById('markdown-preview');
  const status = document.getElementById('markdown-status');
  const documentList = document.getElementById('markdown-document-list');
  const documentCount = document.getElementById('markdown-document-count');
  const categoryFilter = document.getElementById('markdown-category-filter');
  const documentSearch = document.getElementById('markdown-document-search');
  const categoryDialog = document.getElementById('markdown-category-dialog');
  const categoryForm = document.getElementById('markdown-category-form');
  const categoryList = document.getElementById('markdown-category-list');
  const categoryIdInput = document.getElementById('markdown-category-id');
  const categoryNameInput = document.getElementById('markdown-category-name');
  const categorySubmit = document.getElementById('markdown-category-submit');
  const categoryCancelEdit = document.getElementById('markdown-category-cancel-edit');
  const categoryMessage = document.getElementById('markdown-category-message');
  const editors = document.querySelector('.markdown-editors');
  const mainContent = input.closest('.main-content');
  const viewButtons = [...document.querySelectorAll('[data-markdown-view]')];
  const scrollSync = window.markdownScroll.bind(input, preview, () => editors.dataset.view === 'both');
  const AUTO_SAVE_DELAY = 700;
  const UNCATEGORIZED_FILTER = '__uncategorized__';
  let documents = [];
  let categories = [];
  let currentId = '';
  let currentCategoryId = '';
  let savedTitle = '';
  let savedContent = '';
  let busy = false;
  let saving = false;
  let saveTimer = null;
  let saveQueue = Promise.resolve();
  let openDocumentMenuId = '';
  let renamingDocumentId = '';
  let movingDocumentId = '';
  let searchTimer = null;
  const notifyDocument = () => window.dispatchEvent(new CustomEvent('markdown-document-change'));

  async function requestJson(url, options) {
    const response = await fetch(url, options);
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.error || `请求失败 (${response.status})`);
    return payload;
  }

  function formatDate(value) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    return date.toLocaleString('zh-CN', {
      month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
    });
  }

  function suggestedTitle(source) {
    const firstLine = source.split(/\r?\n/).map((line) => line.trim()).find(Boolean) || '';
    const cleaned = firstLine
      .replace(/^#{1,6}\s*/, '')
      .replace(/^[-*>+\d.\s]+/, '')
      .replace(/[*_`~[\]]/g, '')
      .trim();
    return (cleaned || '未命名文档').slice(0, 120);
  }

  function setStatus(message, type = '') {
    status.textContent = message;
    status.classList.toggle('success', type === 'success');
    status.classList.toggle('error-text', type === 'error');
  }

  function isDirty() {
    return titleInput.value.trim() !== savedTitle || input.value !== savedContent;
  }

  function updateEditorStatus() {
    if (!saving) setStatus('');
  }

  function render() {
    notifyDocument();
    const source = input.value;
    if (!source) {
      preview.replaceChildren();
      const empty = document.createElement('div');
      empty.className = 'markdown-preview-empty';
      empty.textContent = '预览内容会显示在这里';
      preview.append(empty);
      scrollSync.refresh();
      return;
    }
    const html = marked.parse(source, { gfm: true, breaks: false });
    preview.innerHTML = DOMPurify.sanitize(html, { USE_PROFILES: { html: true } });
    void window.MarkdownDiagrams?.render(preview, () => scrollSync.refresh());
    scrollSync.refresh();
  }

  function filteredDocuments() {
    return documents.filter((item) => {
      const matchesCategory = !categoryFilter.value
        || (categoryFilter.value === UNCATEGORIZED_FILTER ? !item.categoryId : item.categoryId === categoryFilter.value);
      return matchesCategory;
    });
  }

  function renderCategoryFilter() {
    const selected = categoryFilter.value;
    const uncategorizedCount = documents.filter((item) => !item.categoryId).length;
    categoryFilter.replaceChildren();
    const all = document.createElement('option');
    all.value = '';
    all.textContent = `全部文档 (${documents.length})`;
    categoryFilter.append(all);
    const uncategorized = document.createElement('option');
    uncategorized.value = UNCATEGORIZED_FILTER;
    uncategorized.textContent = `未分类 (${uncategorizedCount})`;
    categoryFilter.append(uncategorized);
    for (const category of categories) {
      const option = document.createElement('option');
      option.value = category.id;
      option.textContent = `${category.name} (${category.documentCount})`;
      categoryFilter.append(option);
    }
    const valid = ['', UNCATEGORIZED_FILTER, ...categories.map((category) => category.id)];
    categoryFilter.value = valid.includes(selected) ? selected : '';
  }

  function renderDocuments() {
    const visibleDocuments = filteredDocuments();
    documentCount.textContent = String(visibleDocuments.length);
    documentCount.title = categoryFilter.value ? `当前分类 ${visibleDocuments.length} 篇，共 ${documents.length} 篇` : `共 ${documents.length} 篇`;
    documentList.replaceChildren();
    if (!visibleDocuments.length) {
      const empty = document.createElement('div');
      empty.className = 'markdown-list-empty';
      const icon = document.createElement('span');
      icon.className = 'markdown-list-empty-icon';
      icon.textContent = 'M↓';
      const title = document.createElement('strong');
      title.textContent = documentSearch.value.trim() ? '没有找到匹配的文档' : (documents.length ? '此分类暂无文档' : '还没有文档');
      const description = document.createElement('small');
      description.textContent = documentSearch.value.trim() ? '换个关键词试试' : (documents.length ? '可新建文档或从其他分类移入' : '创建后会保存在这台电脑上');
      empty.append(icon, title, description);
      documentList.append(empty);
      return;
    }
    for (const item of visibleDocuments) {
      const row = document.createElement('div');
      row.className = `markdown-document-item${item.id === currentId ? ' active' : ''}`;

      if (item.id === renamingDocumentId) {
        row.classList.add('renaming');
        const form = document.createElement('form');
        form.className = 'markdown-document-rename';
        const renameInput = document.createElement('input');
        renameInput.type = 'text';
        renameInput.maxLength = 120;
        renameInput.value = item.title;
        renameInput.setAttribute('aria-label', '文档名称');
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
          renamingDocumentId = '';
          renderDocuments();
        });
        cancel.addEventListener('click', () => {
          renamingDocumentId = '';
          renderDocuments();
        });
        form.addEventListener('submit', (event) => {
          event.preventDefault();
          const nextTitle = renameInput.value.trim();
          if (!nextTitle) {
            renameInput.setCustomValidity('请输入文档名称');
            renameInput.reportValidity();
            return;
          }
          void renameDocument(item, nextTitle);
        });
        form.append(renameInput, save, cancel);
        row.append(form);
        documentList.append(row);
        requestAnimationFrame(() => {
          renameInput.focus();
          renameInput.select();
        });
        continue;
      }

      if (item.id === movingDocumentId) {
        row.classList.add('moving');
        const form = document.createElement('form');
        form.className = 'markdown-document-move';
        const select = document.createElement('select');
        select.setAttribute('aria-label', `移动“${item.title}”到分类`);
        const uncategorized = document.createElement('option');
        uncategorized.value = '';
        uncategorized.textContent = '未分类';
        select.append(uncategorized);
        for (const category of categories) {
          const option = document.createElement('option');
          option.value = category.id;
          option.textContent = category.name;
          select.append(option);
        }
        select.value = item.categoryId || '';
        const save = document.createElement('button');
        save.type = 'submit';
        save.title = '确认移动';
        save.setAttribute('aria-label', save.title);
        save.textContent = '✓';
        const cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.title = '取消移动';
        cancel.setAttribute('aria-label', cancel.title);
        cancel.textContent = '×';
        cancel.addEventListener('click', () => {
          movingDocumentId = '';
          renderDocuments();
        });
        form.addEventListener('submit', (event) => {
          event.preventDefault();
          void moveDocument(item, select.value);
        });
        form.append(select, save, cancel);
        row.append(form);
        documentList.append(row);
        requestAnimationFrame(() => select.focus());
        continue;
      }

      const open = document.createElement('button');
      open.className = 'markdown-document-open';
      open.type = 'button';
      open.title = `打开 ${item.title}`;
      const name = document.createElement('strong');
      name.textContent = item.title;
      const date = document.createElement('span');
      date.className = 'markdown-document-meta';
      const categoryName = item.categoryName || '未分类';
      date.textContent = `${categoryName} · ${formatDate(item.updatedAt)}`;
      open.append(name, date);
      open.addEventListener('click', () => void openDocument(item.id));

      const actions = document.createElement('div');
      actions.className = 'markdown-document-actions';
      const more = document.createElement('button');
      more.className = 'markdown-document-more';
      more.type = 'button';
      more.textContent = '•••';
      more.title = `文档操作：${item.title}`;
      more.setAttribute('aria-label', more.title);
      more.setAttribute('aria-haspopup', 'menu');
      more.setAttribute('aria-expanded', String(openDocumentMenuId === item.id));
      more.addEventListener('click', () => {
        openDocumentMenuId = openDocumentMenuId === item.id ? '' : item.id;
        renderDocuments();
      });
      actions.append(more);
      if (openDocumentMenuId === item.id) {
        const menu = document.createElement('div');
        menu.className = 'markdown-document-menu';
        menu.setAttribute('role', 'menu');
        const rename = document.createElement('button');
        rename.type = 'button';
        rename.setAttribute('role', 'menuitem');
        rename.innerHTML = '<span aria-hidden="true">✎</span><span>重命名</span>';
        rename.addEventListener('click', () => {
          openDocumentMenuId = '';
          renamingDocumentId = item.id;
          renderDocuments();
        });
        const move = document.createElement('button');
        move.type = 'button';
        move.setAttribute('role', 'menuitem');
        move.innerHTML = '<span aria-hidden="true">↪</span><span>移动分类</span>';
        move.addEventListener('click', () => {
          openDocumentMenuId = '';
          movingDocumentId = item.id;
          renderDocuments();
        });
        const download = document.createElement('button');
        download.type = 'button';
        download.setAttribute('role', 'menuitem');
        download.innerHTML = '<span aria-hidden="true">↓</span><span>下载</span>';
        download.addEventListener('click', () => void downloadDocument(item));
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'danger';
        remove.setAttribute('role', 'menuitem');
        remove.innerHTML = '<span aria-hidden="true">⌫</span><span>删除</span>';
        remove.addEventListener('click', () => void deleteDocument(item));
        menu.append(rename, move, download, remove);
        actions.append(menu);
        requestAnimationFrame(() => placeDocumentMenu(menu, more));
      }
      row.append(open, actions);
      documentList.append(row);
    }
  }

  function placeDocumentMenu(menu, trigger) {
    if (!menu.isConnected) return;
    const triggerRect = trigger.getBoundingClientRect();
    const left = Math.max(8, Math.min(window.innerWidth - menu.offsetWidth - 8, triggerRect.right - menu.offsetWidth));
    const top = triggerRect.bottom + menu.offsetHeight + 6 <= window.innerHeight
      ? triggerRect.bottom + 4
      : Math.max(8, triggerRect.top - menu.offsetHeight - 4);
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;
  }

  function resetEditor() {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = null;
    currentId = '';
    currentCategoryId = '';
    savedTitle = '';
    savedContent = '';
    titleInput.value = '';
    input.value = '';
    renderDocuments();
    render();
    updateEditorStatus();
  }

  async function loadDocuments(reportError = true) {
    try {
      const query = documentSearch.value.trim();
      const payload = await requestJson(`/api/markdown-documents${query ? `?q=${encodeURIComponent(query)}` : ''}`);
      if (query !== documentSearch.value.trim()) return false;
      documents = payload.documents || [];
      categories = payload.categories || [];
      renderCategoryFilter();
      renderManagedCategories();
      renderDocuments();
      return true;
    } catch (error) {
      if (reportError) setStatus(error.message, 'error');
      return false;
    }
  }

  async function persistDocument({ immediate = false, createIfEmpty = true } = {}) {
    if (!currentId && !isDirty() && !createIfEmpty) return true;
    const content = input.value;
    const title = titleInput.value.trim() || suggestedTitle(content);
    if (!currentId || titleInput.value !== title) titleInput.value = title;
    if (currentId && title === savedTitle && content === savedContent) {
      if (immediate) setStatus('已保存', 'success');
      return true;
    }

    saving = true;
    if (immediate) setStatus('正在保存…');
    try {
      const { document } = await requestJson('/api/markdown-documents', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: currentId || undefined, title, content, categoryId: currentCategoryId }),
      });
      currentId = document.id;
      savedTitle = document.title;
      savedContent = document.content;
      currentCategoryId = document.categoryId || '';
      notifyDocument();
      await loadDocuments(false);
      setStatus(immediate ? '已保存' : '', immediate ? 'success' : '');
      return true;
    } catch (error) {
      setStatus(error.message, 'error');
      return false;
    } finally {
      saving = false;
      if (isDirty() && !saveTimer) scheduleAutoSave();
    }
  }

  function saveDocument(options = {}) {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = null;
    const task = saveQueue.then(() => persistDocument(options));
    saveQueue = task.then(() => undefined, () => undefined);
    return task;
  }

  function scheduleAutoSave() {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      void saveDocument();
    }, AUTO_SAVE_DELAY);
  }

  async function flushAutoSave(options = {}) {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = null;
    return saveDocument(options);
  }

  async function startNew() {
    if (busy) return;
    window.MarkdownAI?.beforeSwitch();
    if (!(await flushAutoSave({ createIfEmpty: false }))) return;
    busy = true;
    setStatus('正在新建文档…');
    try {
      const selectedCategoryId = categoryFilter.value && categoryFilter.value !== UNCATEGORIZED_FILTER
        ? categoryFilter.value
        : '';
      const { document } = await requestJson('/api/markdown-documents', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: '未命名文档', content: '', categoryId: selectedCategoryId }),
      });
      currentId = document.id;
      savedTitle = document.title;
      savedContent = document.content;
      currentCategoryId = document.categoryId || '';
      titleInput.value = document.title;
      input.value = document.content;
      render();
      await loadDocuments(false);
      setStatus('新文档已创建', 'success');
      titleInput.focus();
      titleInput.select();
    } catch (error) {
      setStatus(error.message, 'error');
    } finally {
      busy = false;
    }
  }

  async function openDocument(id) {
    if (busy || id === currentId) return;
    window.MarkdownAI?.beforeSwitch();
    if (!(await flushAutoSave({ createIfEmpty: false }))) return;
    busy = true;
    setStatus('正在打开文档…');
    try {
      const { document } = await requestJson(`/api/markdown-documents/${encodeURIComponent(id)}`);
      currentId = document.id;
      savedTitle = document.title;
      savedContent = document.content;
      currentCategoryId = document.categoryId || '';
      titleInput.value = document.title;
      input.value = document.content;
      renderDocuments();
      render();
      setStatus('已打开本地文档', 'success');
    } catch (error) {
      setStatus(error.message, 'error');
    } finally {
      busy = false;
    }
  }

  async function downloadDocument(item) {
    if (busy) return;
    busy = true;
    openDocumentMenuId = '';
    renderDocuments();
    try {
      const source = item.id === currentId
        ? { title: titleInput.value.trim() || suggestedTitle(input.value), content: input.value }
        : (await requestJson(`/api/markdown-documents/${encodeURIComponent(item.id)}`)).document;
      const name = String(source.title || '未命名文档').replace(/\.md$/i, '')
        .replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, '_').replace(/[. ]+$/g, '').slice(0, 120) || '未命名文档';
      const url = URL.createObjectURL(new Blob([source.content || ''], { type: 'text/markdown;charset=utf-8' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = `${name}.md`;
      document.body.append(link);
      try {
        link.click();
      } finally {
        link.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
      }
      setStatus('已开始下载文档', 'success');
    } catch (error) {
      setStatus(`下载失败：${error.message}`, 'error');
    } finally {
      busy = false;
    }
  }

  async function renameDocument(item, nextTitle) {
    if (busy) return;
    if (!(await flushAutoSave({ createIfEmpty: false }))) return;
    busy = true;
    setStatus('正在重命名…');
    try {
      const content = item.id === currentId
        ? input.value
        : (await requestJson(`/api/markdown-documents/${encodeURIComponent(item.id)}`)).document.content;
      const { document } = await requestJson('/api/markdown-documents', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: item.id, title: nextTitle, content, categoryId: item.categoryId || '' }),
      });
      if (item.id === currentId) {
        titleInput.value = document.title;
        savedTitle = document.title;
      }
      openDocumentMenuId = '';
      renamingDocumentId = '';
      await loadDocuments(false);
      setStatus('文档已重命名', 'success');
    } catch (error) {
      setStatus(error.message, 'error');
    } finally {
      busy = false;
    }
  }

  async function moveDocument(item, categoryId) {
    if (busy) return;
    if (!(await flushAutoSave({ createIfEmpty: false }))) return;
    busy = true;
    setStatus('正在移动文档…');
    try {
      const source = item.id === currentId
        ? { title: titleInput.value.trim() || item.title, content: input.value }
        : (await requestJson(`/api/markdown-documents/${encodeURIComponent(item.id)}`)).document;
      const { document } = await requestJson('/api/markdown-documents', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: item.id, title: source.title, content: source.content, categoryId }),
      });
      if (item.id === currentId) currentCategoryId = document.categoryId || '';
      openDocumentMenuId = '';
      movingDocumentId = '';
      await loadDocuments(false);
      setStatus(`已移动到“${document.categoryName || '未分类'}”`, 'success');
    } catch (error) {
      setStatus(error.message, 'error');
    } finally {
      busy = false;
    }
  }

  async function deleteDocument(item) {
    if (busy || !(await window.siteDialog.confirm(`删除 MD文档“${item.title}”？`, {
      title: '删除文档', confirmLabel: '删除', danger: true, tone: 'danger',
    }))) return;
    if (!(await flushAutoSave({ createIfEmpty: false }))) return;
    busy = true;
    setStatus('正在删除文档…');
    try {
      await requestJson(`/api/markdown-documents/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
      window.MarkdownAI?.removeDocument(item.id);
      openDocumentMenuId = '';
      renamingDocumentId = '';
      movingDocumentId = '';
      if (currentId === item.id) resetEditor();
      await loadDocuments(false);
      setStatus('文档已删除', 'success');
    } catch (error) {
      setStatus(error.message, 'error');
    } finally {
      busy = false;
    }
  }

  function setCategoryEdit(category = null) {
    categoryIdInput.value = category?.id || '';
    categoryNameInput.value = category?.name || '';
    categorySubmit.textContent = category ? '保存修改' : '新增分类';
    categoryCancelEdit.hidden = !category;
  }

  function renderManagedCategories() {
    categoryList.replaceChildren();
    if (!categories.length) {
      const empty = document.createElement('div');
      empty.className = 'markdown-category-empty';
      empty.innerHTML = '<strong>还没有分类</strong><span>在上方输入名称创建第一个分类</span>';
      categoryList.append(empty);
      return;
    }
    for (const category of categories) {
      const row = document.createElement('div');
      row.className = 'markdown-category-row';
      const info = document.createElement('div');
      info.className = 'markdown-category-info';
      const name = document.createElement('strong');
      name.textContent = category.name;
      const count = document.createElement('span');
      count.textContent = `${category.documentCount} 篇文档`;
      info.append(name, count);
      const actions = document.createElement('div');
      actions.className = 'markdown-category-actions';
      const edit = document.createElement('button');
      edit.type = 'button';
      edit.className = 'markdown-category-edit';
      edit.textContent = '重命名';
      edit.addEventListener('click', () => {
        setCategoryEdit(category);
        categoryNameInput.focus();
        categoryNameInput.select();
      });
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'markdown-category-remove';
      remove.textContent = '删除';
      remove.disabled = category.documentCount > 0;
      remove.title = remove.disabled ? '请先移动分类中的文档' : `删除分类“${category.name}”`;
      remove.addEventListener('click', () => void deleteCategory(category));
      actions.append(edit, remove);
      row.append(info, actions);
      categoryList.append(row);
    }
  }

  function openCategoryManager() {
    setCategoryEdit();
    categoryMessage.textContent = '';
    renderManagedCategories();
    categoryDialog.showModal();
    categoryNameInput.focus();
  }

  async function deleteCategory(category) {
    if (category.documentCount > 0 || !(await window.siteDialog.confirm(`删除空分类“${category.name}”？`, {
      title: '删除分类', confirmLabel: '删除', danger: true, tone: 'danger',
    }))) return;
    try {
      await requestJson(`/api/markdown-categories/${encodeURIComponent(category.id)}`, { method: 'DELETE' });
      await loadDocuments(false);
      categoryMessage.textContent = `分类“${category.name}”已删除`;
      categoryMessage.classList.remove('error-text');
    } catch (error) {
      categoryMessage.textContent = error.message;
      categoryMessage.classList.add('error-text');
    }
  }

  input.addEventListener('input', () => {
    render();
    scheduleAutoSave();
  });
  input.addEventListener('select', notifyDocument);
  titleInput.addEventListener('input', () => { scheduleAutoSave(); notifyDocument(); });
  document.getElementById('markdown-new').addEventListener('click', () => void startNew());
  categoryFilter.addEventListener('change', () => {
    openDocumentMenuId = '';
    renamingDocumentId = '';
    movingDocumentId = '';
    renderDocuments();
  });
  documentSearch.addEventListener('input', () => {
    openDocumentMenuId = '';
    renamingDocumentId = '';
    movingDocumentId = '';
    renderDocuments();
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = window.setTimeout(() => {
      searchTimer = null;
      void loadDocuments();
    }, 220);
  });
  document.getElementById('markdown-manage-categories').addEventListener('click', openCategoryManager);
  document.getElementById('markdown-category-close').addEventListener('click', () => categoryDialog.close());
  categoryCancelEdit.addEventListener('click', () => {
    setCategoryEdit();
    categoryMessage.textContent = '';
    categoryNameInput.focus();
  });
  categoryForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const id = categoryIdInput.value;
    categorySubmit.disabled = true;
    categoryMessage.textContent = '';
    categoryMessage.classList.remove('error-text');
    try {
      const { category } = await requestJson('/api/markdown-categories', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...(id ? { id } : {}), name: categoryNameInput.value.trim() }),
      });
      await loadDocuments(false);
      setCategoryEdit();
      categoryMessage.textContent = `${id ? '已重命名' : '已创建'}分类“${category.name}”`;
      categoryNameInput.focus();
    } catch (error) {
      categoryMessage.textContent = error.message;
      categoryMessage.classList.add('error-text');
    } finally {
      categorySubmit.disabled = false;
    }
  });
  document.addEventListener('click', (event) => {
    if (!openDocumentMenuId || event.target.closest('.markdown-document-actions')) return;
    openDocumentMenuId = '';
    renderDocuments();
  });
  documentList.addEventListener('scroll', () => {
    if (!openDocumentMenuId) return;
    openDocumentMenuId = '';
    renderDocuments();
  });
  document.addEventListener('keydown', (event) => {
    if ((!event.metaKey && !event.ctrlKey) || event.key.toLowerCase() !== 's') return;
    if (!mainContent.classList.contains('markdown-mode')) return;
    event.preventDefault();
    void flushAutoSave({ immediate: true });
  });
  for (const button of viewButtons) {
    button.addEventListener('click', () => {
      const view = button.dataset.markdownView;
      editors.dataset.view = view;
      notifyDocument();
      scrollSync.refresh();
      for (const item of viewButtons) item.setAttribute('aria-pressed', String(item === button));
      if (view === 'editor') input.focus();
    });
  }

  render();
  updateEditorStatus();
  window.MarkdownEditor = {
    current() { return { id: currentId, title: titleInput.value.trim() || savedTitle || '未命名文档', content: input.value,
      selection: editors.dataset.view !== 'preview' && input.selectionEnd > input.selectionStart ? { start: input.selectionStart, end: input.selectionEnd } : null }; },
    async prepare() {
      if (busy) throw new Error('文档正在切换，请稍后重试');
      if (!(await flushAutoSave({ createIfEmpty: true }))) throw new Error('文档保存失败，请先处理保存错误');
      notifyDocument(); return this.current();
    },
    lock(value) { input.readOnly = value; titleInput.readOnly = value; },
    apply(document) {
      if (currentId !== document.id) return false;
      if (saveTimer) clearTimeout(saveTimer); saveTimer = null;
      savedTitle = document.title; savedContent = document.content; currentCategoryId = document.categoryId || '';
      titleInput.value = document.title; input.value = document.content; render(); setStatus('AI 内容已保存', 'success'); void loadDocuments(false); return true;
    },
    async restore(snapshot) {
      if (currentId !== snapshot.id) throw new Error('当前文档已切换');
      titleInput.value = snapshot.title; input.value = snapshot.content; render();
      return flushAutoSave({ immediate: true });
    },
  };
  void loadDocuments();
})();
