'use strict';

(() => {
  const openButton = document.getElementById('file-browser-open');
  const fallbackInput = document.getElementById('file-browser-fallback-input');
  const fallbackButton = document.querySelector('label[for="file-browser-fallback-input"]');
  const directoryTabs = document.getElementById('file-browser-directory-tabs');
  const backButton = document.getElementById('file-browser-back');
  const breadcrumbs = document.getElementById('file-browser-breadcrumbs');
  const directoryName = document.getElementById('file-browser-directory-name');
  const itemCount = document.getElementById('file-browser-item-count');
  const list = document.getElementById('file-browser-list');
  const fileName = document.getElementById('file-browser-file-name');
  const fileMeta = document.getElementById('file-browser-file-meta');
  const content = document.getElementById('file-browser-content');
  const markdownToggle = document.getElementById('file-browser-markdown-toggle');
  const downloadLink = document.getElementById('file-browser-download');
  const editButton = document.getElementById('file-browser-edit');
  const saveButton = document.getElementById('file-browser-save');
  const cancelEditButton = document.getElementById('file-browser-edit-cancel');
  const refreshButton = document.getElementById('file-browser-refresh');
  const status = document.getElementById('file-browser-status');
  const operations = window.fileBrowserOperations;
  const moveDialog = document.getElementById('file-browser-move-dialog');
  const moveRoot = document.getElementById('file-browser-move-root');
  const moveFolders = document.getElementById('file-browser-move-folders');
  const moveMessage = document.getElementById('file-browser-move-message');
  const moveConfirm = document.getElementById('file-browser-move-confirm');
  let moveState = null;
  let moveSequence = 0;
  let directorySequence = 0;
  let currentEntry = null;
  let isEditing = false;
  let editorText = '';
  let editableText = false;
  let hasTextPreview = false;
  let textBom = false;
  let textCrlf = false;
  let busy = false;
  let menu = null;
  let draggedFile = null;
  let dropPending = false;
  let leaveConfirmation = null;
  const FILE_DRAG_TYPE = 'application/x-dingrobot-file';
  const MAX_TEXT_BYTES = 5 * 1024 * 1024;
  const MAX_IMAGE_BYTES = 30 * 1024 * 1024;
  const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg', '.avif']);
  let rootHandle = null;
  let handleStack = [];
  let fallbackRoot = null;
  let fallbackPath = [];
  let activeObjectUrl = '';
  let currentFile = null;
  let currentText = '';
  let activeView = 'source';
  let openSequence = 0;
  const openDirectories = [];
  let activeDirectoryId = '';
  let directoryDatabasePromise = null;
  const supportsDirectoryInput = 'webkitdirectory' in fallbackInput;
  fallbackButton.hidden = !supportsDirectoryInput;

  function notice(message = '', error = false) {
    status.textContent = message;
    status.classList.toggle('error', error);
  }

  function isCurrentEntry(entry) {
    return Boolean(currentEntry && entry?.kind === 'file' && entry.name === currentEntry.name
      && (entry.parent ? entry.parent === currentEntry.parent : entry === currentEntry));
  }

  function dirty() { return isEditing && editorText !== currentText.replace(/\r\n?/g, '\n'); }

  function updateEditorControls() {
    editButton.hidden = !editableText || !currentEntry?.handle || isEditing;
    saveButton.hidden = !isEditing;
    cancelEditButton.hidden = !isEditing;
    saveButton.disabled = busy || !dirty();
    saveButton.textContent = busy && isEditing ? '保存中…' : '保存';
    cancelEditButton.disabled = busy;
    editButton.disabled = busy;
    markdownToggle.hidden = isEditing || !hasTextPreview || !currentFile || !['.md', '.markdown'].includes(extensionOf(currentFile.name));
    for (const button of markdownToggle.querySelectorAll('button')) button.setAttribute('aria-pressed', String(button.dataset.fileView === activeView));
  }

  async function canLeaveFile({ promptIfEditing = false } = {}) {
    if (busy) return false;
    if (!dirty() && !(promptIfEditing && isEditing)) return true;
    // Do not queue duplicate dialogs while a navigation decision is pending.
    if (leaveConfirmation) return false;
    const changed = dirty();
    leaveConfirmation = window.siteDialog.confirm(changed
      ? '文件有未保存的修改，切换将放弃这些修改，是否继续？'
      : '当前文件处于编辑状态，是否结束编辑并切换？', {
      title: changed ? '未保存的修改' : '正在编辑文件',
      confirmLabel: changed ? '放弃修改并切换' : '结束编辑并切换', cancelLabel: '继续编辑',
    });
    try { return await leaveConfirmation; }
    finally { leaveConfirmation = null; }
  }

  function clearDragState() {
    draggedFile = null;
    document.querySelectorAll('.file-browser-drop-target, .file-browser-dragging').forEach((node) => node.classList.remove('file-browser-drop-target', 'file-browser-dragging'));
  }

  function allowFileDrag(event, destination) {
    return !busy && !dropPending && draggedFile && event.dataTransfer?.types.includes(FILE_DRAG_TYPE)
      && destination !== draggedFile.entry.parent;
  }

  function attachDropTarget(node, { destination, permissionRoot, pathLabel, directoryId }) {
    node.classList.add('file-browser-drop-zone');
    node.addEventListener('dragover', (event) => {
      if (!allowFileDrag(event, destination)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      node.classList.add('file-browser-drop-target');
    });
    node.addEventListener('dragleave', (event) => {
      if (!node.contains(event.relatedTarget)) node.classList.remove('file-browser-drop-target');
    });
    node.addEventListener('drop', (event) => {
      if (!allowFileDrag(event, destination)) return;
      event.preventDefault();
      event.stopPropagation();
      const source = draggedFile;
      const valid = event.dataTransfer.getData(FILE_DRAG_TYPE) === source.token;
      clearDragState();
      if (valid) void moveDroppedFile(source, { destination, permissionRoot, pathLabel, directoryId });
    });
  }

  async function moveDroppedFile(source, target) {
    if (busy || dropPending) return;
    dropPending = true;
    const movingCurrentFile = isCurrentEntry(source.entry);
    try {
      if (movingCurrentFile && !await canLeaveFile({ promptIfEditing: true })) return;
      if (await source.entry.parent.isSameEntry(target.destination)) { notice('文件已经在目标目录中，无需移动。'); return; }
      // Request both permissions from the drop gesture before copying any data.
      await operations.requireWritePermission(source.permissionRoot);
      await operations.requireWritePermission(target.permissionRoot);
      const expectedFile = source.expectedFile || await source.entry.handle.getFile();
      setBusy(true);
      await operations.relocateFile({ parent: source.entry.parent, handle: source.entry.handle,
        destination: target.destination, expectedFile });
      if (isCurrentEntry(source.entry)) clearPreview();
      if (activeDirectoryId === source.directoryId || activeDirectoryId === target.directoryId) await renderDirectory();
      notice(`已将“${source.entry.name}”移动到 ${target.pathLabel}`);
    } catch (error) { notice(`移动失败：${error.message}`, true); }
    finally { dropPending = false; setBusy(false); }
  }

  function closeMenu() { menu?.remove(); menu = null; }

  function setBusy(value) {
    busy = value;
    if (value) clearDragState();
    for (const button of document.querySelectorAll('#file-browser-directory-tabs button, #file-browser-list button, #file-browser-breadcrumbs button')) button.disabled = value;
    openButton.disabled = value;
    refreshButton.disabled = value;
    fallbackButton.classList.toggle('disabled', value);
    backButton.disabled = value || (rootHandle ? handleStack.length <= 1 : fallbackPath.length === 0);
    const editor = content.querySelector('.file-browser-editor');
    if (editor) editor.readOnly = value;
    updateEditorControls();
  }

  function showEditor() {
    const editor = document.createElement('textarea');
    editor.className = 'file-browser-editor';
    editor.setAttribute('aria-label', '编辑文件内容');
    editor.spellcheck = false;
    editor.value = editorText;
    editor.addEventListener('input', () => { editorText = editor.value; updateEditorControls(); notice(dirty() ? '有未保存的修改' : ''); });
    content.replaceChildren(editor);
    updateEditorControls();
    editor.focus();
  }

  async function runFileAction(entry, action) {
    closeMenu();
    if (!await canLeaveFile()) return;
    const parent = entry.parent;
    const sourceDirectoryId = activeDirectoryId;
    const permissionRoot = rootHandle;
    try {
      await operations.requireWritePermission(permissionRoot);
      const expectedFile = isCurrentEntry(entry) ? currentFile : await entry.handle.getFile();
      if (action === 'move') {
        await openMoveDialog({ entry, expectedFile, sourceDirectoryId, sourceRoot: permissionRoot });
        return;
      }
      let name = entry.name;
      if (action === 'rename') {
        const answer = await window.siteDialog.prompt('请输入新的文件名（包含后缀）。', name, { title: '重命名文件', inputLabel: '文件名', confirmLabel: '重命名' });
        if (answer === null) return;
        name = operations.validateFileName(answer.trim());
        if (name === entry.name) return;
      } else if (!await window.siteDialog.confirm(`确定永久删除“${entry.name}”？此操作直接删除本机文件，不会移入回收站。`, { title: '删除文件', confirmLabel: '删除文件', danger: true })) return;
      setBusy(true);
      if (action === 'rename') await operations.relocateFile({ parent, handle: entry.handle, destination: parent, name, expectedFile });
      else await operations.deleteFile({ parent, handle: entry.handle, expectedFile });
      if (sourceDirectoryId === activeDirectoryId) {
        if (currentEntry?.name === entry.name) clearPreview();
        await renderDirectory();
      }
      notice(action === 'rename' ? `已重命名为“${name}”` : `已删除“${entry.name}”`);
    } catch (error) { notice(error.message, true); }
    finally { setBusy(false); }
  }

  function openEntryMenu(entry, button) {
    if (busy) return;
    if (menu?.dataset.entryName === entry.name) { closeMenu(); return; }
    closeMenu();
    menu = document.createElement('div');
    menu.className = 'file-browser-entry-menu';
    menu.dataset.entryName = entry.name;
    menu.setAttribute('role', 'menu');
    for (const [action, label] of [['rename', '重命名'], ['move', '移动到…'], ['delete', '删除']]) {
      const item = document.createElement('button');
      item.type = 'button'; item.textContent = label; item.setAttribute('role', 'menuitem');
      if (action === 'delete') item.className = 'danger';
      item.addEventListener('click', () => void runFileAction(entry, action));
      menu.append(item);
    }
    const bounds = button.getBoundingClientRect();
    menu.style.left = `${Math.max(8, Math.min(bounds.right - 130, window.innerWidth - 138))}px`;
    menu.style.top = `${Math.max(8, Math.min(bounds.bottom + 4, window.innerHeight - 130))}px`;
    document.body.append(menu);
    menu.querySelector('button').focus();
  }

  async function renderMoveFolders() {
    const state = moveState;
    const sequence = ++moveSequence;
    moveConfirm.disabled = true;
    moveFolders.replaceChildren();
    moveMessage.textContent = '';
    const destination = state.stack.at(-1);
    document.getElementById('file-browser-move-path').textContent = state.stack.map((handle) => handle.name).join(' / ');
    document.getElementById('file-browser-move-up').disabled = state.stack.length <= 1;
    try {
      const folders = [];
      for await (const [name, handle] of destination.entries()) if (handle.kind === 'directory') folders.push({ name, handle });
      if (moveState !== state || sequence !== moveSequence) return;
      folders.sort((left, right) => left.name.localeCompare(right.name, undefined, { numeric: true }));
      for (const folder of folders) {
        const button = document.createElement('button');
        button.type = 'button'; button.className = 'file-browser-move-folder';
        const name = document.createElement('span'); name.textContent = folder.name;
        button.append(createEntryIcon({ kind: 'directory', name: folder.name }), name);
        button.addEventListener('click', () => { state.stack.push(folder.handle); void renderMoveFolders(); });
        moveFolders.append(button);
      }
      if (!folders.length) moveFolders.textContent = '此目录没有子文件夹，可以直接移动到此处。';
      const same = await destination.isSameEntry(state.entry.parent);
      if (moveState !== state || sequence !== moveSequence) return;
      moveConfirm.disabled = same;
      if (same) moveMessage.textContent = '这是文件当前所在目录，请选择其他文件夹。';
    } catch (error) { if (sequence === moveSequence) moveMessage.textContent = `无法读取目标目录：${error.message}`; }
  }

  async function openMoveDialog({ entry, expectedFile, sourceDirectoryId, sourceRoot }) {
    moveState = { entry, expectedFile, sourceDirectoryId, stack: [sourceRoot] };
    moveRoot.replaceChildren();
    for (const directory of openDirectories.filter((item) => item.rootHandle)) moveRoot.append(new Option(directory.name, directory.id));
    moveRoot.value = sourceDirectoryId;
    document.getElementById('file-browser-move-source').textContent = `将“${entry.name}”移动到以下目录，保留原文件名。`;
    moveDialog.showModal();
    await renderMoveFolders();
  }

  function closeMoveDialog() { if (busy) return; moveSequence += 1; moveState = null; moveDialog.close(); }

  function openDirectoryDatabase() {
    if (!window.indexedDB) return Promise.reject(new Error('本地目录记忆不可用'));
    if (!directoryDatabasePromise) {
      directoryDatabasePromise = new Promise((resolve, reject) => {
        const request = window.indexedDB.open('dingrobot-file-browser', 1);
        request.onupgradeneeded = () => request.result.createObjectStore('directories', { keyPath: 'id' });
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error || new Error('无法打开本地目录记忆'));
      });
    }
    return directoryDatabasePromise;
  }

  async function persistDirectoryHandle(directory) {
    if (!directory.rootHandle) return;
    try {
      const database = await openDirectoryDatabase();
      await new Promise((resolve, reject) => {
        const transaction = database.transaction('directories', 'readwrite');
        const store = transaction.objectStore('directories');
        const request = store.getAll();
        request.onsuccess = () => {
          for (const item of request.result || []) {
            if (item.id !== directory.id && item.active) store.put({ ...item, active: false });
          }
          store.put({
          id: directory.id,
          name: directory.name,
          handle: directory.rootHandle,
          handleStack: directory.handleStack,
          active: directory.id === activeDirectoryId,
          });
        };
        transaction.oncomplete = resolve;
        transaction.onerror = () => reject(transaction.error || new Error('无法保存目录'));
        transaction.onabort = () => reject(transaction.error || new Error('保存目录已取消'));
      });
    } catch {}
  }

  async function removeDirectoryHandle(id) {
    try {
      const database = await openDirectoryDatabase();
      await new Promise((resolve, reject) => {
        const transaction = database.transaction('directories', 'readwrite');
        transaction.objectStore('directories').delete(id);
        transaction.oncomplete = resolve;
        transaction.onerror = () => reject(transaction.error || new Error('无法删除目录记忆'));
      });
    } catch {}
  }

  async function restoreDirectoryHandles() {
    try {
      const database = await openDirectoryDatabase();
      const saved = await new Promise((resolve, reject) => {
        const transaction = database.transaction('directories', 'readonly');
        const request = transaction.objectStore('directories').getAll();
        request.onsuccess = () => resolve(request.result || []);
        request.onerror = () => reject(request.error || new Error('无法读取目录记忆'));
      });
      for (const item of saved) {
        if (!item.handle || openDirectories.some((directory) => directory.id === item.id)) continue;
        openDirectories.push({
          id: item.id,
          name: item.name || item.handle.name,
          rootHandle: item.handle,
          handleStack: Array.isArray(item.handleStack) && item.handleStack.length ? item.handleStack : [item.handle],
          fallbackRoot: null,
          fallbackPath: [],
        });
      }
      renderDirectoryTabs();
      if (!activeDirectoryId && openDirectories.length) {
        const lastActive = saved.find((item) => item.active && openDirectories.some((directory) => directory.id === item.id));
        setActiveDirectoryState(openDirectories.find((directory) => directory.id === lastActive?.id) || openDirectories[0]);
        await renderDirectory();
      }
    } catch {}
  }

  function activeDirectory() {
    return openDirectories.find((directory) => directory.id === activeDirectoryId) || null;
  }

  function saveActiveDirectoryState() {
    const directory = activeDirectory();
    if (!directory) return;
    Object.assign(directory, {
      rootHandle,
      handleStack: [...handleStack],
      fallbackRoot,
      fallbackPath: [...fallbackPath],
    });
    if (directory.rootHandle) void persistDirectoryHandle(directory);
  }

  function setActiveDirectoryState(directory) {
    clearDragState();
    activeDirectoryId = directory?.id || '';
    rootHandle = directory?.rootHandle || null;
    handleStack = [...(directory?.handleStack || [])];
    fallbackRoot = directory?.fallbackRoot || null;
    fallbackPath = [...(directory?.fallbackPath || [])];
  }

  function renderDirectoryTabs() {
    directoryTabs.replaceChildren();
    for (const directory of openDirectories) {
      const item = document.createElement('div');
      item.className = 'file-browser-directory-tab';
      item.setAttribute('role', 'presentation');
      item.setAttribute('aria-selected', String(directory.id === activeDirectoryId));
      const select = document.createElement('button');
      select.type = 'button';
      select.className = 'file-browser-directory-tab-select';
      select.setAttribute('role', 'tab');
      select.setAttribute('aria-selected', String(directory.id === activeDirectoryId));
      select.textContent = directory.name;
      select.title = directory.name;
      select.addEventListener('click', () => void activateDirectory(directory));
      if (directory.rootHandle) attachDropTarget(select, { destination: directory.rootHandle, permissionRoot: directory.rootHandle,
        pathLabel: directory.name, directoryId: directory.id });
      const close = document.createElement('button');
      close.type = 'button';
      close.className = 'file-browser-directory-tab-close';
      close.textContent = '×';
      close.title = `关闭目录 ${directory.name}`;
      close.setAttribute('aria-label', `关闭目录 ${directory.name}`);
      close.addEventListener('click', () => void closeDirectory(directory));
      item.append(select, close);
      directoryTabs.append(item);
    }
  }

  async function activateDirectory(directory) {
    if (!openDirectories.includes(directory) || !await canLeaveFile({ promptIfEditing: true })) return;
    if (directory.rootHandle?.requestPermission) {
      let permission = 'denied';
      try { permission = await directory.rootHandle.requestPermission({ mode: 'read' }); } catch {}
      if (permission !== 'granted') {
        content.textContent = `浏览器尚未授权读取“${directory.name}”。请重新选择该目录。`;
        return;
      }
    }
    saveActiveDirectoryState();
    setActiveDirectoryState(directory);
    clearPreview();
    renderDirectoryTabs();
    if (directory.rootHandle) void persistDirectoryHandle(directory);
    await renderDirectory();
  }

  async function addDirectory({ name, rootHandle: handle = null, fallbackRoot: tree = null }) {
    saveActiveDirectoryState();
    const existing = handle && openDirectories.find((item) => item.rootHandle?.isSameEntry && item.name === name);
    if (existing) {
      try {
        if (await existing.rootHandle.isSameEntry(handle)) {
          await activateDirectory(existing);
          return;
        }
      } catch {}
    }
    const directory = {
      id: crypto.randomUUID(),
      name,
      rootHandle: handle,
      handleStack: handle ? [handle] : [],
      fallbackRoot: tree,
      fallbackPath: [],
    };
    openDirectories.push(directory);
    setActiveDirectoryState(directory);
    clearPreview();
    renderDirectoryTabs();
    if (handle) void persistDirectoryHandle(directory);
    await renderDirectory();
    if (!handle) notice('此目录以只读快照打开。重命名、删除、移动和保存需在 Chrome 或 Edge 中通过“选择目录”授权。');
  }

  async function closeDirectory(directory) {
    if (busy || (directory.id === activeDirectoryId && !await canLeaveFile({ promptIfEditing: true }))) return;
    const index = openDirectories.indexOf(directory);
    if (index < 0) return;
    await removeDirectoryHandle(directory.id);
    openDirectories.splice(index, 1);
    if (directory.id === activeDirectoryId) {
      clearPreview();
      const next = openDirectories[Math.min(index, openDirectories.length - 1)] || null;
      if (next) {
        setActiveDirectoryState(next);
        renderDirectoryTabs();
        if (next.rootHandle) void persistDirectoryHandle(next);
        await renderDirectory();
      } else {
        setActiveDirectoryState(null);
        renderDirectoryTabs();
        await renderDirectory();
      }
      return;
    }
    renderDirectoryTabs();
  }

  function extensionOf(name) {
    const dot = name.lastIndexOf('.');
    return dot > 0 ? name.slice(dot).toLowerCase() : '';
  }

  function formatSize(size) {
    if (size < 1024) return `${size} B`;
    if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
    return `${(size / (1024 * 1024)).toFixed(1)} MB`;
  }

  function currentFallbackDirectory() {
    return fallbackPath.reduce((directory, name) => directory?.directories.get(name), fallbackRoot);
  }

  function clearPreview() {
    openSequence += 1;
    closeMenu();
    currentEntry = null;
    isEditing = false;
    editorText = '';
    editableText = false;
    hasTextPreview = false;
    textBom = false;
    textCrlf = false;
    editButton.hidden = true; saveButton.hidden = true; cancelEditButton.hidden = true;
    notice();
    if (activeObjectUrl) URL.revokeObjectURL(activeObjectUrl);
    activeObjectUrl = '';
    currentFile = null;
    currentText = '';
    activeView = 'source';
    markdownToggle.hidden = true;
    downloadLink.hidden = true;
    downloadLink.removeAttribute('href');
    fileName.textContent = '选择文件以查看内容';
    fileMeta.textContent = '';
    content.innerHTML = '<div class="file-browser-empty">选择左侧文件进行查看</div>';
  }

  function addDownload(file) {
    if (activeObjectUrl) URL.revokeObjectURL(activeObjectUrl);
    activeObjectUrl = URL.createObjectURL(file);
    downloadLink.href = activeObjectUrl;
    downloadLink.download = file.name;
    downloadLink.hidden = false;
  }

  function showText() {
    if (extensionOf(currentFile.name) === '.md' || extensionOf(currentFile.name) === '.markdown') {
      markdownToggle.hidden = false;
    }
    if (activeView === 'preview' && markdownToggle.hidden === false) {
      const preview = document.createElement('article');
      preview.className = 'file-browser-markdown-preview';
      const html = window.marked ? window.marked.parse(currentText, { gfm: true, breaks: false }) : currentText;
      preview.innerHTML = window.DOMPurify ? window.DOMPurify.sanitize(html, { USE_PROFILES: { html: true } }) : '';
      content.replaceChildren(preview);
      return;
    }
    const pre = document.createElement('pre');
    pre.className = 'file-browser-text';
    pre.textContent = currentText;
    content.replaceChildren(pre);
  }

  async function openFile(entry) {
    clearPreview();
    const sequence = openSequence;
    let file;
    try {
      file = entry.file || await entry.handle.getFile();
    } catch (error) {
      content.textContent = `无法读取文件：${error.message}`;
      return;
    }
    if (sequence !== openSequence) return;
    currentFile = file;
    currentEntry = entry;
    fileName.textContent = file.name;
    fileMeta.textContent = `${formatSize(file.size)}${file.lastModified ? ` · 修改于 ${new Date(file.lastModified).toLocaleString()}` : ''}`;
    addDownload(file);
    const extension = extensionOf(file.name);
    const isImage = file.type.startsWith('image/') || IMAGE_EXTENSIONS.has(extension);
    if (isImage) {
      if (file.size > MAX_IMAGE_BYTES) {
        content.innerHTML = '<div class="file-browser-message">图片超过 30 MB，暂不提供预览，可下载后查看。</div>';
        return;
      }
      const wrap = document.createElement('div');
      wrap.className = 'file-browser-image-wrap';
      const image = document.createElement('img');
      image.className = 'file-browser-image';
      image.alt = file.name;
      image.src = activeObjectUrl;
      wrap.append(image);
      content.replaceChildren(wrap);
      return;
    }
    if (file.size > MAX_TEXT_BYTES) {
      content.innerHTML = '<div class="file-browser-message">文本文件超过 5 MB，暂不提供预览，可下载后查看。</div>';
      return;
    }
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (sequence !== openSequence) return;
      textBom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
      try {
        currentText = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        editableText = !currentText.includes('\0');
      } catch {
        currentText = new TextDecoder('utf-8').decode(bytes);
        editableText = false;
      }
      hasTextPreview = true;
      textCrlf = currentText.includes('\r\n') && !/(?:^|[^\r])\n/.test(currentText);
      showText();
      updateEditorControls();
      if (!editableText) notice('已按文本预览；内容包含二进制数据或非 UTF-8 编码，暂不支持编辑，可下载后查看。');
    } catch (error) {
      content.textContent = `无法读取文件：${error.message}`;
    }
  }

  function createEntryIcon(entry) {
    const type = entry.kind === 'directory' ? 'folder' : IMAGE_EXTENSIONS.has(extensionOf(entry.name)) ? 'image' : 'document';
    const icon = document.createElement('span');
    icon.className = `file-browser-entry-icon file-browser-icon-${type}`;
    icon.setAttribute('aria-hidden', 'true');
    const shapes = {
      folder: '<path d="M3 8V6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" fill="#f8d577"/><path d="M3 9h18v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" fill="#f3c34f"/>',
      document: '<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9Z" fill="#edf4ff"/><path d="M14 3v6h6M8 13h8M8 17h6"/>',
      image: '<rect x="3" y="4" width="18" height="16" rx="2" fill="#eaf6ef"/><circle cx="8" cy="9" r="1.5" fill="currentColor" stroke="none"/><path d="m3 17 5-5 4 4 3-3 6 6"/>',
    };
    // The SVG is static; file and directory names are always inserted as text.
    icon.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" focusable="false">${shapes[type]}</svg>`;
    return icon;
  }

  function entryButton(entry) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `file-browser-entry${entry.name === currentEntry?.name ? ' active' : ''}`;
    const icon = createEntryIcon(entry);
    const name = document.createElement('span');
    name.className = 'file-browser-entry-name';
    name.textContent = entry.name;
    name.title = entry.name;
    button.append(icon, name);
    if (entry.kind === 'file' && entry.file) {
      const size = document.createElement('span');
      size.className = 'file-browser-entry-size';
      size.textContent = formatSize(entry.file.size);
      button.append(size);
    }
    button.addEventListener('click', async () => {
      if (isCurrentEntry(entry)) return;
      if (!await canLeaveFile({ promptIfEditing: true })) return;
      if (entry.kind === 'directory') {
        clearPreview();
        if (entry.handle) handleStack.push(entry.handle);
        else fallbackPath.push(entry.name);
        saveActiveDirectoryState();
        void renderDirectory();
      } else {
        list.querySelectorAll('.file-browser-entry.active').forEach((active) => active.classList.remove('active'));
        button.classList.add('active');
        void openFile(entry);
      }
    });
    const row = document.createElement('div');
    row.className = 'file-browser-entry-row';
    row.setAttribute('role', 'listitem');
    row.append(button);
    if (entry.kind === 'file' && entry.handle) {
      button.draggable = true;
      button.title = '拖拽到文件夹、上级路径或已打开目录以移动';
      button.addEventListener('dragstart', (event) => {
        if (busy || leaveConfirmation || !event.dataTransfer) { event.preventDefault(); return; }
        closeMenu();
        draggedFile = { token: crypto.randomUUID(), entry, permissionRoot: rootHandle,
          directoryId: activeDirectoryId, expectedFile: isCurrentEntry(entry) ? currentFile : null };
        event.dataTransfer.setData(FILE_DRAG_TYPE, draggedFile.token);
        event.dataTransfer.effectAllowed = 'move';
        row.classList.add('file-browser-dragging');
      });
      button.addEventListener('dragend', clearDragState);
    } else if (entry.kind === 'directory' && entry.handle) {
      attachDropTarget(row, { destination: entry.handle, permissionRoot: rootHandle,
        pathLabel: [...handleStack.map((handle) => handle.name), entry.name].join(' / '), directoryId: activeDirectoryId });
    }
    if (entry.kind === 'file' && entry.handle) {
      const more = document.createElement('button');
      more.type = 'button'; more.className = 'file-browser-entry-more'; more.textContent = '•••';
      more.setAttribute('aria-label', `文件操作：${entry.name}`); more.setAttribute('aria-haspopup', 'menu');
      more.addEventListener('click', (event) => { event.stopPropagation(); openEntryMenu(entry, more); });
      row.append(more);
    }
    return row;
  }

  async function entriesForCurrentDirectory() {
    if (rootHandle) {
      const entries = [];
      const parent = handleStack.at(-1);
      for await (const [name, handle] of parent.entries()) {
        entries.push({ name, kind: handle.kind, handle, parent, ...(handle.kind === 'file' ? { file: null } : {}) });
      }
      return entries;
    }
    const directory = currentFallbackDirectory();
    if (!directory) return [];
    return [
      ...[...directory.directories.keys()].map((name) => ({ name, kind: 'directory' })),
      ...directory.files,
    ];
  }

  function renderBreadcrumbs() {
    breadcrumbs.replaceChildren();
    const names = rootHandle ? handleStack.map((handle) => handle.name) : [fallbackRoot?.name, ...fallbackPath].filter(Boolean);
    names.forEach((name, index) => {
      if (index) {
        const separator = document.createElement('span');
        separator.textContent = '/';
        breadcrumbs.append(separator);
      }
      const part = document.createElement('button');
      part.type = 'button';
      part.textContent = name;
      part.addEventListener('click', async () => {
        if (!await canLeaveFile({ promptIfEditing: true })) return;
        clearPreview();
        if (rootHandle) handleStack = handleStack.slice(0, index + 1);
        else fallbackPath = fallbackPath.slice(0, index);
        saveActiveDirectoryState();
        void renderDirectory();
      });
      if (rootHandle) attachDropTarget(part, { destination: handleStack[index], permissionRoot: rootHandle,
        pathLabel: handleStack.slice(0, index + 1).map((handle) => handle.name).join(' / '), directoryId: activeDirectoryId });
      breadcrumbs.append(part);
    });
    backButton.disabled = rootHandle ? handleStack.length <= 1 : fallbackPath.length === 0;
  }

  async function renderDirectory() {
    const sequence = ++directorySequence;
    closeMenu();
    if (!activeDirectory()) {
      directoryName.textContent = '尚未选择目录';
      breadcrumbs.replaceChildren();
      backButton.disabled = true;
      itemCount.textContent = '';
      list.replaceChildren();
      const empty = document.createElement('div');
      empty.className = 'file-browser-message';
      empty.textContent = '选择一个本机目录开始浏览';
      list.append(empty);
      return;
    }
    const currentName = rootHandle ? handleStack.at(-1).name : (currentFallbackDirectory()?.name || '');
    directoryName.textContent = currentName || '尚未选择目录';
    renderBreadcrumbs();
    list.replaceChildren();
    let entries = [];
    try {
      entries = await entriesForCurrentDirectory();
      if (sequence !== directorySequence) return;
    } catch (error) {
      if (sequence !== directorySequence) return;
      itemCount.textContent = '';
      const message = document.createElement('div');
      message.className = 'file-browser-message';
      message.textContent = `无法列出目录：${error.message}`;
      list.append(message);
      return;
    }
    entries.sort((left, right) => (left.kind === right.kind
      ? left.name.localeCompare(right.name, undefined, { numeric: true, sensitivity: 'base' })
      : left.kind === 'directory' ? -1 : 1));
    itemCount.textContent = `${entries.length} 项`;
    if (!entries.length) {
      const empty = document.createElement('div');
      empty.className = 'file-browser-message';
      empty.textContent = '此目录为空';
      list.append(empty);
      return;
    }
    for (const entry of entries) list.append(entryButton(entry));
  }

  function buildFallbackTree(files) {
    const first = files[0]?.webkitRelativePath || files[0]?.name || '所选目录';
    const rootName = first.split('/')[0] || '所选目录';
    const root = { name: rootName, directories: new Map(), files: [] };
    for (const file of files) {
      const parts = (file.webkitRelativePath || file.name).split('/').filter(Boolean).slice(1);
      let directory = root;
      for (const part of parts.slice(0, -1)) {
        if (!directory.directories.has(part)) directory.directories.set(part, { name: part, directories: new Map(), files: [] });
        directory = directory.directories.get(part);
      }
      directory.files.push({ name: parts.at(-1) || file.name, kind: 'file', file });
    }
    return root;
  }

  openButton.addEventListener('click', async () => {
    if (!await canLeaveFile({ promptIfEditing: true })) return;
    if (!window.showDirectoryPicker) {
      if (supportsDirectoryInput) fallbackInput.click();
      else content.textContent = '当前浏览器不支持选择本机目录，请使用支持目录访问的最新版 Chrome、Edge 或 Safari。';
      return;
    }
    try {
      const handle = await window.showDirectoryPicker({ mode: 'read' });
      await addDirectory({ name: handle.name, rootHandle: handle });
    } catch (error) {
      if (error.name !== 'AbortError') {
        content.textContent = `无法打开目录：${error.message}`;
      }
    }
  });

  fallbackInput.addEventListener('change', async () => {
    const files = [...fallbackInput.files];
    fallbackInput.value = '';
    if (!files.length || !await canLeaveFile({ promptIfEditing: true })) return;
    const tree = buildFallbackTree(files);
    await addDirectory({ name: tree.name, fallbackRoot: tree });
  });

  backButton.addEventListener('click', async () => {
    if (!await canLeaveFile({ promptIfEditing: true })) return;
    if (rootHandle && handleStack.length > 1) handleStack.pop();
    else if (!rootHandle && fallbackPath.length) fallbackPath.pop();
    saveActiveDirectoryState();
    clearPreview();
    void renderDirectory();
  });

  markdownToggle.addEventListener('click', (event) => {
    const button = event.target.closest('[data-file-view]');
    if (!button || !currentFile) return;
    activeView = button.dataset.fileView;
    markdownToggle.querySelectorAll('[data-file-view]').forEach((item) => {
      item.setAttribute('aria-pressed', String(item === button));
    });
    showText();
  });

  editButton.addEventListener('click', async () => {
    const entry = currentEntry;
    const sequence = openSequence;
    if (busy || !editableText || !entry?.handle) return;
    try {
      await operations.requireWritePermission(rootHandle);
      if (sequence !== openSequence) return;
      isEditing = true;
      activeView = 'source';
      editorText = currentText.replace(/\r\n?/g, '\n');
      showEditor();
      notice('编辑完成后点击保存，修改会直接写入本机文件。');
    } catch (error) { notice(error.message, true); }
  });

  saveButton.addEventListener('click', async () => {
    if (!dirty() || busy) return;
    const entry = currentEntry;
    try {
      await operations.requireWritePermission(rootHandle);
      setBusy(true);
      currentFile = await operations.saveText({ parent: entry.parent, handle: entry.handle, expectedFile: currentFile, text: editorText, bom: textBom, crlf: textCrlf });
      currentText = await currentFile.text();
      addDownload(currentFile);
      fileMeta.textContent = `${formatSize(currentFile.size)} · 修改于 ${new Date(currentFile.lastModified).toLocaleString()}`;
      notice('已保存到本机文件');
    } catch (error) { notice(`保存失败：${error.message}`, true); }
    finally { setBusy(false); }
  });

  cancelEditButton.addEventListener('click', async () => {
    if (!await canLeaveFile()) return;
    isEditing = false;
    showText();
    updateEditorControls();
    notice();
  });

  refreshButton.addEventListener('click', async () => {
    if (!await canLeaveFile({ promptIfEditing: true })) return;
    clearPreview();
    await renderDirectory();
    notice(rootHandle ? '目录已刷新' : '此目录以只读快照打开，重新选择文件夹可获取最新内容。');
  });

  moveRoot.addEventListener('change', async () => {
    if (busy || !moveState) return;
    const directory = openDirectories.find((item) => item.id === moveRoot.value);
    if (!directory?.rootHandle) return;
    moveState.stack = [directory.rootHandle];
    if (directory.rootHandle.requestPermission) {
      try {
        const permission = await directory.rootHandle.requestPermission({ mode: 'read' });
        if (permission !== 'granted') throw new Error('未获得目标目录读取权限');
      } catch (error) { moveConfirm.disabled = true; moveFolders.replaceChildren(); moveMessage.textContent = error.message; return; }
    }
    await renderMoveFolders();
  });
  document.getElementById('file-browser-move-up').addEventListener('click', () => {
    if (busy || !moveState || moveState.stack.length <= 1) return;
    moveState.stack.pop(); void renderMoveFolders();
  });
  for (const id of ['file-browser-move-close', 'file-browser-move-cancel']) document.getElementById(id).addEventListener('click', closeMoveDialog);
  moveDialog.addEventListener('cancel', (event) => { event.preventDefault(); closeMoveDialog(); });
  moveConfirm.addEventListener('click', async () => {
    if (busy || !moveState || moveConfirm.disabled) return;
    const state = moveState;
    const destination = state.stack.at(-1);
    moveConfirm.disabled = true;
    try {
      await operations.requireWritePermission(state.stack[0]);
      setBusy(true);
      moveRoot.disabled = true;
      for (const button of moveDialog.querySelectorAll('button')) button.disabled = true;
      await operations.relocateFile({ parent: state.entry.parent, handle: state.entry.handle, destination, expectedFile: state.expectedFile });
      if (state.sourceDirectoryId === activeDirectoryId) {
        if (currentEntry?.name === state.entry.name) clearPreview();
        await renderDirectory();
      }
      moveState = null;
      moveDialog.close();
      notice(`已将“${state.entry.name}”移动到 ${state.stack.map((handle) => handle.name).join(' / ')}`);
    } catch (error) { moveMessage.textContent = error.message; }
    finally {
      setBusy(false);
      moveRoot.disabled = false;
      for (const button of moveDialog.querySelectorAll('button')) button.disabled = false;
      document.getElementById('file-browser-move-up').disabled = state.stack.length <= 1;
    }
  });

  document.addEventListener('click', (event) => { if (menu && !menu.contains(event.target)) closeMenu(); });
  document.addEventListener('keydown', (event) => { if (event.key === 'Escape') closeMenu(); });
  window.addEventListener('resize', closeMenu);
  list.addEventListener('scroll', closeMenu);
  window.addEventListener('hashchange', () => { closeMenu(); clearDragState(); });
  window.addEventListener('beforeunload', (event) => { if (dirty() || busy) { event.preventDefault(); event.returnValue = ''; } });

  void restoreDirectoryHandles();
})();
