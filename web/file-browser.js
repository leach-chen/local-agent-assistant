'use strict';

(() => {
  if (window.embeddedTool && window.embeddedTool !== 'file-browser') return;
  const openButton = document.getElementById('file-browser-open');
  const directoryTabs = document.getElementById('file-browser-directory-tabs');
  const backButton = document.getElementById('file-browser-back');
  const breadcrumbs = document.getElementById('file-browser-breadcrumbs');
  const directoryName = document.getElementById('file-browser-directory-name');
  const itemCount = document.getElementById('file-browser-item-count');
  const list = document.getElementById('file-browser-list');
  const fileName = document.getElementById('file-browser-file-name');
  const unsavedIndicator = document.getElementById('file-browser-unsaved');
  const fileMeta = document.getElementById('file-browser-file-meta');
  const content = document.getElementById('file-browser-content');
  const markdownToggle = document.getElementById('file-browser-markdown-toggle');
  const formatJsonButton = document.getElementById('file-browser-format-json');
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
  let checkedJsonText = null;
  let hasJsonContent = false;
  let editableText = false;
  let hasTextPreview = false;
  let textBom = false;
  let textCrlf = false;
  let busy = false;
  let menu = null;
  let copiedFile = null;
  let pasteDestination = null;
  const FILE_COPY_TYPE = 'application/x-local-agent-assistant-copy';
  const pasteShortcut = /mac/i.test(navigator.platform) ? '⌘V' : 'Ctrl+V';
  let draggedFile = null;
  let dropPending = false;
  const FILE_DRAG_TYPE = 'application/x-local-agent-assistant-file';
  const MAX_TEXT_BYTES = 5 * 1024 * 1024;
  const MAX_IMAGE_BYTES = 30 * 1024 * 1024;
  const AUTO_SAVE_DELAY = 10_000;
  const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg', '.avif']);
  let rootHandle = null;
  let handleStack = [];
  let activeImageUrl = '';
  const localImageUrls = new Set();
  let currentFile = null;
  let currentText = '';
  let activeView = 'both';
  let openSequence = 0;
  let markdownRenderSequence = 0;
  let autoSaveTimer = 0;
  let savePromise = null;
  let scrollSync = null;
  const openDirectories = [];
  let activeDirectoryId = '';
  let directoryDatabasePromise = null;
  const nativeDirectories = window.localDirectoryHandles;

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
    const unsaved = dirty() || Boolean(savePromise);
    unsavedIndicator.hidden = !unsaved;
    for (const entry of list.querySelectorAll('.file-browser-entry')) {
      entry.querySelector('.file-browser-unsaved-dot').hidden = !unsaved || !entry.classList.contains('active');
    }
    markdownToggle.hidden = !hasTextPreview || !currentFile || !['.md', '.markdown'].includes(extensionOf(currentFile.name));
    for (const button of markdownToggle.querySelectorAll('button')) button.setAttribute('aria-pressed', String(button.dataset.fileView === activeView));
    if (isEditing && editableText && checkedJsonText !== editorText) {
      checkedJsonText = editorText;
      try { JSON.parse(editorText); hasJsonContent = true; }
      catch { hasJsonContent = false; }
    }
    formatJsonButton.hidden = !isEditing || !editableText || !currentFile || (!hasJsonContent && extensionOf(currentFile.name) !== '.json');
    formatJsonButton.disabled = busy;
  }

  formatJsonButton.addEventListener('click', () => {
    const editor = content.querySelector('.file-browser-editor');
    if (busy || !isEditing || !editableText || !editor) return;
    try {
      const formatted = JSON.stringify(JSON.parse(editor.value), null, 2);
      if (editor.value !== formatted) {
        editor.value = formatted;
        editor.dispatchEvent(new Event('input', { bubbles: true }));
      }
      editor.focus();
      editor.setSelectionRange(0, 0);
      editor.scrollTop = 0;
      editor.scrollLeft = 0;
      notice();
    } catch (error) { notice(`JSON 格式无效，未修改内容：${error.message}`, true); }
  });

  async function canLeaveFile() {
    if (busy) return false;
    while (savePromise || dirty()) {
      if (!await (savePromise || saveEditedText())) return false;
    }
    return true;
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

  async function relocateDirectory(handle, destination, name = handle.name) {
    if (typeof handle.move !== 'function') throw new Error('当前浏览器不支持移动或重命名目录，请在系统文件管理器中操作。');
    if (await handle.isSameEntry(destination) || (handle.resolve && await handle.resolve(destination) !== null)) {
      throw new Error('不能将目录移动到自身或其子目录。');
    }
    let exists = false;
    try { await destination.getDirectoryHandle(name); exists = true; }
    catch (error) {
      if (error.name === 'TypeMismatchError') exists = true;
      else if (error.name !== 'NotFoundError') throw error;
    }
    if (exists) throw new Error('目标目录已有同名文件或目录。');
    await handle.move(destination, name);
  }

  async function moveDroppedFile(source, target) {
    if (busy || dropPending) return;
    dropPending = true;
    const movingCurrentFile = isCurrentEntry(source.entry);
    try {
      if (movingCurrentFile && !await canLeaveFile()) return;
      if (await source.entry.parent.isSameEntry(target.destination)) { notice('项目已经在目标目录中，无需移动。'); return; }
      // Request both permissions from the drop gesture before copying any data.
      await operations.requireWritePermission(source.permissionRoot);
      await operations.requireWritePermission(target.permissionRoot);
      if (source.entry.kind === 'directory') {
        setBusy(true);
        await relocateDirectory(source.entry.handle, target.destination);
        if (activeDirectoryId === source.directoryId || activeDirectoryId === target.directoryId) await renderDirectory();
        notice(`已将目录“${source.entry.name}”移动到 ${target.pathLabel}`);
        return;
      }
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

  function closeMenu() { menu?.remove(); menu = null; pasteDestination = null; }

  function clipboardInBrowser(event) {
    return !event.defaultPrevented && document.querySelector('.main-content.file-browser-mode') &&
      !document.querySelector('dialog[open]') && !event.target.closest?.('textarea,input,select,[contenteditable]');
  }

  function copyEntry(entry, data) {
    copiedFile = { handle: entry.handle, token: crypto.randomUUID() };
    data.setData(FILE_COPY_TYPE, copiedFile.token);
    data.setData('text/plain', entry.name);
    notice(`已复制“${entry.name}”，进入目标目录后按 ${pasteShortcut} 粘贴。`);
  }

  function copyFromMenu(entry) {
    closeMenu();
    const onCopy = event => {
      if (!event.clipboardData) return;
      event.preventDefault();
      copyEntry(entry, event.clipboardData);
    };
    // The browser may deliver the copy event to the document after the menu closes.
    document.addEventListener('copy', onCopy, true);
    try {
      if (!document.execCommand('copy')) notice('请选中文件后按 ⌘C 或 Ctrl+C 复制。', true);
    } finally { document.removeEventListener('copy', onCopy, true); }
  }

  async function pasteFiles(files, destination) {
    if (!destination) { notice('请先选择目标目录。', true); return; }
    if (busy || dropPending) { notice('请等待当前文件操作完成后再粘贴。', true); return; }
    closeMenu();
    dropPending = true;
    const saved = [], failed = [];
    try {
      if (!await canLeaveFile()) return;
      setBusy(true);
      await operations.requireWritePermission(destination);
      for (const source of files) {
        try {
          const file = source.kind === 'file' ? await source.getFile() : source;
          const extension = { 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/svg+xml': 'svg' }[file.type] || 'png';
          const name = operations.validateFileName(file.name || ('截图-' + Date.now() + '.' + extension));
          notice(`正在粘贴“${name}”…`);
          const result = await destination.pasteFile(file, name);
          saved.push(result.name);
        } catch (error) { failed.push(`${source.name || '文件'}：${error.message}`); }
      }
      if (saved.length && destination === handleStack.at(-1)) await renderDirectory();
      const summary = saved.length === 1 ? `“${saved[0]}”` : `${saved.length} 个文件`;
      notice([saved.length ? `已将${summary}粘贴到“${destination.name}”。` : '',
        failed.length ? `${failed.length} 个文件粘贴失败，${failed[0]}` : ''].join(''), !!failed.length);
    } catch (error) { notice(`粘贴失败：${error.message}`, true); }
    finally { dropPending = false; setBusy(false); }
  }

  document.addEventListener('paste', event => {
    if (!clipboardInBrowser(event) || !event.clipboardData) return;
    const data = event.clipboardData;
    if (Array.from(data.items).some(item => item.kind === 'file' && item.webkitGetAsEntry?.()?.isDirectory)) {
      event.preventDefault();
      notice('暂不支持粘贴整个文件夹，请复制其中的文件后重试。', true);
      return;
    }
    const files = Array.from(data.files);
    if (!files.length) {
      for (const item of data.items) {
        const file = item.kind === 'file' && item.getAsFile();
        if (file) files.push(file);
      }
    }
    if (!files.length && copiedFile && data.getData(FILE_COPY_TYPE) === copiedFile.token) files.push(copiedFile.handle);
    if (!files.length) {
      if (pasteDestination || (data.getData('text/plain') && event.target.closest?.('.file-browser-sidebar'))) {
        notice('未读取到文件或图片，请在系统文件管理器中复制文件后再粘贴。', true);
      }
      return;
    }
    event.preventDefault();
    void pasteFiles(files, pasteDestination || handleStack.at(-1));
  });

  async function pasteFromMenu(destination) {
    const currentMenu = menu;
    try {
      const items = await navigator.clipboard.read();
      const files = [];
      for (const item of items) {
        const type = item.types.find(type => type.startsWith('image/'));
        if (type) files.push(await item.getType(type));
      }
      if (currentMenu !== menu) return;
      if (files.length) return pasteFiles(files, destination);
    } catch { /* Use the browser's paste event when direct clipboard access is unavailable. */ }
    if (currentMenu === menu) notice(`请保持菜单打开，按 ${pasteShortcut} 将文件粘贴到“${destination.name}”。`);
  }

  function setBusy(value) {
    busy = value;
    if (value) clearDragState();
    for (const button of document.querySelectorAll('#file-browser-directory-tabs button, #file-browser-list button, #file-browser-breadcrumbs button, #file-browser-create-file, #file-browser-create-folder')) button.disabled = value;
    openButton.disabled = value;
    refreshButton.disabled = value;
    backButton.disabled = value || handleStack.length <= 1;
    const editor = content.querySelector('.file-browser-editor');
    if (editor) editor.readOnly = value || !isEditing;
    updateEditorControls();
  }

  function showEditor() {
    scrollSync?.dispose();
    scrollSync = null;
    const isMarkdown = ['.md', '.markdown'].includes(extensionOf(currentFile?.name || ''));
    const layout = document.createElement('div');
    layout.className = isMarkdown ? 'file-browser-markdown-edit-layout' : 'file-browser-edit-layout';
    layout.dataset.view = activeView;
    const editor = document.createElement('textarea');
    editor.className = 'file-browser-editor';
    editor.setAttribute('aria-label', '编辑文件内容');
    editor.spellcheck = false;
    editor.readOnly = busy || !isEditing;
    editor.value = editorText;
    editor.addEventListener('input', () => {
      editorText = editor.value;
      updateEditorControls();
      if (isMarkdown) renderMarkdownPreview(layout.querySelector('.file-browser-markdown-preview'), editorText, openSequence);
      clearTimeout(autoSaveTimer);
      autoSaveTimer = window.setTimeout(() => void saveEditedText(), AUTO_SAVE_DELAY);
    });
    layout.append(editor);
    if (isMarkdown) {
      const preview = document.createElement('article');
      preview.className = 'file-browser-markdown-preview';
      layout.append(preview);
      renderMarkdownPreview(preview, editorText, openSequence);
    }
    content.replaceChildren(layout);
    if (isMarkdown) scrollSync = window.markdownScroll.bind(editor, layout.querySelector('.file-browser-markdown-preview'), () => activeView === 'both');
    updateEditorControls();
    if (isEditing && (!isMarkdown || activeView !== 'preview')) editor.focus();
  }

  function locationEntry(entry = null) {
    const parts = handleStack.slice(1).map((handle) => handle.name);
    if (entry) parts.push(entry.name);
    return { ...entry, directoryId: activeDirectoryId, locationParts: parts, kind: entry?.kind || 'directory' };
  }

  async function runLocationAction(entry, action) {
    closeMenu();
    const directory = openDirectories.find((item) => item.id === entry.directoryId);
    if (!directory) return;
    try {
      if (!['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname)) {
        throw new Error('请在本机打开执行器网页后使用本机文件定位功能。');
      }
      if (!directory.rootHandle?.localRoot) throw new Error('请重新选择此目录，以自动获取完整路径。');
      if (action === 'reveal') notice('正在打开文件管理器…');
      const data = await nativeDirectories.request(action === 'reveal' ? 'reveal' : 'location', {
        rootId: directory.rootHandle.localRoot.id, parts: entry.locationParts,
      });
      if (action === 'reveal') notice();
      if (action === 'copy-path') {
        try { await navigator.clipboard.writeText(data.path); }
        catch {
          await window.siteDialog.prompt('请复制以下完整路径。', data.path, {
            title: '复制绝对路径', inputLabel: '完整路径', readOnly: true, confirmLabel: '完成',
          });
        }
      }
    } catch (error) { notice(error.message, true); }
  }

  async function runFileAction(entry, action) {
    closeMenu();
    if (!await canLeaveFile()) return;
    const parent = entry.parent;
    const sourceDirectoryId = activeDirectoryId;
    const permissionRoot = rootHandle;
    try {
      await operations.requireWritePermission(permissionRoot);
      const expectedFile = entry.kind === 'file' ? (isCurrentEntry(entry) ? currentFile : await entry.handle.getFile()) : null;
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
      } else {
        const description = `永久删除“${entry.name}”（不会移入系统回收站）`;
        if (!await window.siteDialog.confirm(`确定${description}？`, {
          title: entry.kind === 'directory' ? '删除目录' : '删除文件', confirmLabel: '继续', danger: true,
        })) return;
        if (!await window.siteDialog.confirm(`请再次确认：${description}。`, {
          title: '二次确认', confirmLabel: '确认删除', danger: true,
        })) return;
      }
      setBusy(true);
      if (action === 'rename' && entry.kind === 'directory') {
        await relocateDirectory(entry.handle, parent, name);
      } else if (action === 'rename') await operations.relocateFile({ parent, handle: entry.handle, destination: parent, name, expectedFile });
      else if (entry.kind === 'directory' && entry.handle.localRoot) await entry.handle.remove(null, { recursive: true });
      else if (entry.kind === 'directory') await parent.removeEntry(entry.name, { recursive: true });
      else await operations.deleteFile({ parent, handle: entry.handle, expectedFile });
      if (sourceDirectoryId === activeDirectoryId) {
        if (currentEntry?.name === entry.name) clearPreview();
        await renderDirectory();
      }
      notice(action === 'rename' ? `已重命名为“${name}”` : `已删除“${entry.name}”`);
    } catch (error) { notice(error.message, true); }
    finally { setBusy(false); }
  }

  function openEntryMenu(entry, button, location = locationEntry(entry)) {
    if (busy) return;
    if (menu?.dataset.entryName === entry.name) { closeMenu(); return; }
    closeMenu();
    menu = document.createElement('div');
    menu.className = 'file-browser-entry-menu';
    menu.dataset.entryName = entry.name;
    menu.setAttribute('role', 'menu');
    const actions = [['reveal', '在文件管理器中显示'], ['copy-path', '复制绝对路径']];
    if (entry.kind === 'file' && entry.handle) actions.unshift(['copy', '复制文件']);
    if (entry.kind === 'directory') {
      pasteDestination = entry.handle || entry.destination || openDirectories.find(item => item.id === location.directoryId)?.rootHandle;
      if (pasteDestination) {
        actions.unshift(['paste', `粘贴到此处  ${pasteShortcut}`]);
        if (copiedFile) actions.unshift(['paste-copy', `粘贴副本“${copiedFile.handle.name}”`]);
      }
    }
    if (entry.handle) actions.push(['rename', '重命名'], ['move', '移动到…'], ['delete', '删除']);
    for (const [action, label] of actions) {
      const item = document.createElement('button');
      item.type = 'button'; item.textContent = label; item.setAttribute('role', 'menuitem');
      if (action === 'paste-copy') item.title = label;
      if (action === 'delete') item.className = 'danger';
      item.addEventListener('click', () => {
        if (action === 'paste') void pasteFromMenu(pasteDestination);
        else if (action === 'paste-copy') void pasteFiles([copiedFile.handle], pasteDestination);
        else if (action === 'copy') copyFromMenu(entry);
        else if (['reveal', 'copy-path'].includes(action)) void runLocationAction(location, action);
        else void runFileAction(entry, action);
      });
      menu.append(item);
    }
    const bounds = button.getBoundingClientRect();
    document.body.append(menu);
    menu.style.left = `${Math.max(8, Math.min(bounds.right, window.innerWidth - 8) - menu.offsetWidth)}px`;
    menu.style.top = `${Math.max(8, Math.min(bounds.bottom + 4, window.innerHeight - menu.offsetHeight - 8))}px`;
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
        const request = window.indexedDB.open('local-agent-assistant-file-browser', 1);
        request.onupgradeneeded = () => request.result.createObjectStore('directories', { keyPath: 'id' });
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error || new Error('无法打开本地目录记忆'));
      });
    }
    return directoryDatabasePromise;
  }

  async function persistDirectoryHandle(directory) {
    if (!directory.rootHandle?.localRoot) return;
    try {
      const database = await openDirectoryDatabase();
      await new Promise((resolve, reject) => {
        const transaction = database.transaction('directories', 'readwrite');
        const store = transaction.objectStore('directories');
        const request = store.getAll();
        request.onsuccess = () => {
          for (const item of request.result || []) {
            if (!item.localDirectory) store.delete(item.id);
            else if (item.id !== directory.id && item.active) store.put({ ...item, active: false });
          }
          store.put({
          id: directory.id,
          name: directory.name,
          localDirectory: directory.rootHandle.localRoot,
          localStackParts: directory.handleStack.map((handle) => handle.parts),
          absolutePath: directory.absolutePath || '',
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

  const lastFileKey='wb-last-file:'+new URLSearchParams(location.search).get('projectId');
  async function restoreDirectoryHandles() {
    try {
      const database = await openDirectoryDatabase();
      const saved = await new Promise((resolve, reject) => {
        const transaction = database.transaction('directories', 'readonly');
        const request = transaction.objectStore('directories').getAll();
        request.onsuccess = () => resolve(request.result || []);
        request.onerror = () => reject(request.error || new Error('无法读取目录记忆'));
      });
      let needsReselect = false;
      for (const item of saved) {
        if (!item.localDirectory) { needsReselect = true; continue; }
        if (openDirectories.some((directory) => directory.id === item.id)) continue;
        try {
          const { directory: selected } = await nativeDirectories.request('describe', { rootId: item.localDirectory.id });
          const handle = nativeDirectories.fromRoot(selected);
          const stack = Array.isArray(item.localStackParts) && item.localStackParts.length
            ? item.localStackParts.map((parts) => nativeDirectories.fromRoot(selected, parts)) : [handle];
          openDirectories.push({ id: item.id, name: selected.name, rootHandle: handle, handleStack: stack,
            absolutePath: selected.path });
        } catch { needsReselect = true; }
      }
      renderDirectoryTabs();
      if (!activeDirectoryId && openDirectories.length) {
        let last;
        if(window.embeddedTool)try{last=JSON.parse(localStorage.getItem(lastFileKey));}catch{}
        const lastActive = saved.find(item=>item.id===last?.id) || saved.find((item) => item.active && openDirectories.some((directory) => directory.id === item.id));
        setActiveDirectoryState(openDirectories.find((directory) => directory.id === lastActive?.id) || openDirectories[0]);
        await renderDirectory();
        if (last?.id===activeDirectoryId && last.path===JSON.stringify(handleStack.map(h=>h.name)) && !currentFile) {
          const entry=(await entriesForCurrentDirectory()).find(item=>item.name===last.file && item.kind==='file');
          if(entry&&!currentFile)await openFile(entry);
        }
      }
      if (needsReselect) notice('目录选择方式已更新，未恢复的目录请重新选择一次。');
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
    });
    if (directory.rootHandle) void persistDirectoryHandle(directory);
  }

  function setActiveDirectoryState(directory) {
    clearDragState();
    activeDirectoryId = directory?.id || '';
    rootHandle = directory?.rootHandle || null;
    handleStack = [...(directory?.handleStack || [])];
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
      select.title = directory.absolutePath || directory.name;
      select.addEventListener('contextmenu', (event) => {
        event.preventDefault();
        openEntryMenu({ name: directory.name, kind: 'directory' }, select,
          { directoryId: directory.id, locationParts: [], kind: 'directory' });
      });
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
    if (!openDirectories.includes(directory) || !await canLeaveFile()) return;
    if (directory.rootHandle?.requestPermission) {
      let permission = 'denied';
      try { permission = await directory.rootHandle.requestPermission({ mode: 'readwrite' }); } catch {}
      if (permission !== 'granted') {
        content.textContent = `浏览器尚未授权读写“${directory.name}”。请重新选择该目录。`;
        return;
      }
    }
    saveActiveDirectoryState();
    setActiveDirectoryState(directory);
    clearPreview();
    renderDirectoryTabs();
    if (directory.rootHandle) void persistDirectoryHandle(directory);
    await renderDirectory();
    list.closest('.file-browser-workspace').dispatchEvent(new Event('directory-opened'));
  }

  async function addDirectory({ name, rootHandle: handle }) {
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
      absolutePath: handle?.localRoot?.path || '',
    };
    openDirectories.push(directory);
    setActiveDirectoryState(directory);
    clearPreview();
    renderDirectoryTabs();
    if (handle) void persistDirectoryHandle(directory);
    await renderDirectory();
    list.closest('.file-browser-workspace').dispatchEvent(new Event('directory-opened'));
  }

  async function closeDirectory(directory) {
    if (busy || (directory.id === activeDirectoryId && !await canLeaveFile())) return;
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

  function updateFileMeta(file) {
    const modified = file.lastModified ? new Date(file.lastModified).toLocaleString('zh-CN', {
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
    }) : '';
    fileMeta.textContent = `${formatSize(file.size)}${modified ? ` · 修改于 ${modified}` : ''}`;
  }

  function clearPreview() {
    scrollSync?.dispose();
    scrollSync = null;
    openSequence += 1;
    closeMenu();
    currentEntry = null;
    isEditing = false;
    editorText = '';
    editableText = false;
    hasTextPreview = false;
    textBom = false;
    textCrlf = false;
    notice();
    if (activeImageUrl) URL.revokeObjectURL(activeImageUrl);
    activeImageUrl = '';
    for (const url of localImageUrls) URL.revokeObjectURL(url);
    localImageUrls.clear();
    currentFile = null;
    currentText = '';
    activeView = 'both';
    markdownToggle.hidden = true;
    fileName.textContent = '选择文件以查看内容';
    fileMeta.textContent = '';
    content.innerHTML = '<div class="file-browser-empty">从目录列表中选择文件以查看内容</div>';
    updateEditorControls();
  }

  function showText() {
    if (extensionOf(currentFile.name) === '.md' || extensionOf(currentFile.name) === '.markdown') {
      showEditor();
      return;
    }
    const pre = document.createElement('pre');
    pre.className = 'file-browser-text';
    pre.textContent = currentText;
    content.replaceChildren(pre);
  }

  function renderMarkdownPreview(preview, source, sequence) {
    if (!preview) return;
    for (const url of localImageUrls) URL.revokeObjectURL(url);
    localImageUrls.clear();
    const renderSequence = ++markdownRenderSequence;
    const html = window.marked ? window.marked.parse(source, { gfm: true, breaks: false }) : source;
    preview.innerHTML = window.DOMPurify ? window.DOMPurify.sanitize(html, { USE_PROFILES: { html: true } }) : '';
    void window.MarkdownDiagrams?.render(preview, () => scrollSync?.refresh());
    for (const image of preview.querySelectorAll('img[src]')) {
      const source = image.getAttribute('src') || '';
      if (source && !/^(?:[a-z][a-z\d+.-]*:|\/|#)/i.test(source)) {
        image.dataset.relativeSrc = source;
        image.removeAttribute('src');
      }
    }
    void loadMarkdownImages(preview, sequence, renderSequence);
    scrollSync?.refresh();
  }

  async function loadMarkdownImages(preview, sequence, renderSequence) {
    if (!rootHandle || !handleStack.length) return;
    for (const image of preview.querySelectorAll('img[data-relative-src]')) {
      const source = image.dataset.relativeSrc || '';
      if (!source || /^(?:[a-z][a-z\d+.-]*:|\/|#)/i.test(source)) continue;
      try {
        const relativeSource = source.split(/[?#]/, 1)[0];
        const parts = decodeURIComponent(relativeSource).split(/[\\/]/).filter(Boolean);
        let stack = handleStack.slice();
        let fileName = '';
        for (const [index, part] of parts.entries()) {
          if (part === '.') continue;
          if (part === '..') {
            if (stack.length <= 1) throw new Error('图片路径超出所选目录');
            stack.pop();
          } else if (index === parts.length - 1) fileName = part;
          else stack.push(await stack.at(-1).getDirectoryHandle(part));
        }
        if (!fileName) continue;
        const file = await stack.at(-1).getFileHandle(fileName).then((handle) => handle.getFile());
        if (sequence !== openSequence || renderSequence !== markdownRenderSequence) return;
        const objectUrl = URL.createObjectURL(file);
        localImageUrls.add(objectUrl);
        image.src = objectUrl;
      } catch { image.alt = `${image.alt || '图片'}（相对路径文件未找到）`; }
    }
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
    if(window.embeddedTool)try{localStorage.setItem(lastFileKey,JSON.stringify({id:activeDirectoryId,path:JSON.stringify(handleStack.map(h=>h.name)),file:file.name}));}catch{}
    fileName.textContent = file.name;
    updateFileMeta(file);
    const extension = extensionOf(file.name);
    const isImage = file.type.startsWith('image/') || IMAGE_EXTENSIONS.has(extension);
    if (isImage) {
      if (file.size > MAX_IMAGE_BYTES) {
        content.innerHTML = '<div class="file-browser-message">图片超过 30 MB，暂不提供预览，请使用本机其他工具打开。</div>';
        return;
      }
      const wrap = document.createElement('div');
      wrap.className = 'file-browser-image-wrap';
      const image = document.createElement('img');
      image.className = 'file-browser-image';
      image.alt = file.name;
      activeImageUrl = URL.createObjectURL(file);
      image.src = activeImageUrl;
      wrap.append(image);
      content.replaceChildren(wrap);
      return;
    }
    if (file.size > MAX_TEXT_BYTES) {
      content.innerHTML = '<div class="file-browser-message">文本文件超过 5 MB，暂不提供预览，请使用本机其他工具打开。</div>';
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
      editorText = currentText.replace(/\r\n?/g, '\n');
      textCrlf = currentText.includes('\r\n') && !/(?:^|[^\r])\n/.test(currentText);
      if (editableText && entry.handle) {
        isEditing = true;
        showEditor();
      } else showText();
      updateEditorControls();
      if (!editableText) notice('已按文本预览；内容包含二进制数据或非 UTF-8 编码，暂不支持编辑，请使用本机其他工具打开。');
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
    button.dataset.kind = entry.kind;
    button.className = `file-browser-entry${entry.name === currentEntry?.name ? ' active' : ''}`;
    const icon = createEntryIcon(entry);
    const name = document.createElement('span');
    name.className = 'file-browser-entry-name';
    name.textContent = entry.name;
    name.title = entry.name;
    const unsaved = document.createElement('span');
    unsaved.className = 'file-browser-unsaved-dot';
    unsaved.setAttribute('role', 'img');
    unsaved.setAttribute('aria-label', '未保存');
    unsaved.title = '未保存';
    unsaved.hidden = !isCurrentEntry(entry) || (!dirty() && !savePromise);
    button.append(icon, name, unsaved);
    if (entry.kind === 'file' && entry.file) {
      const size = document.createElement('span');
      size.className = 'file-browser-entry-size';
      size.textContent = formatSize(entry.file.size);
      button.append(size);
    }
    button.addEventListener('click', async () => {
      if (isCurrentEntry(entry)) return;
      if (!await canLeaveFile()) return;
      if (entry.kind === 'directory') {
        clearPreview();
        handleStack.push(entry.handle);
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
    if (entry.handle) {
      if (entry.kind === 'file') button.addEventListener('copy', event => {
        if (!event.clipboardData || !clipboardInBrowser(event)) return;
        event.preventDefault();
        copyEntry(entry, event.clipboardData);
      });
      button.draggable = true;
      button.title = entry.kind === 'directory' ? '拖拽目录到目标目录以移动' : '拖拽文件到目标目录以移动';
      button.addEventListener('dragstart', (event) => {
        if (busy || !event.dataTransfer) { event.preventDefault(); return; }
        closeMenu();
        draggedFile = { token: crypto.randomUUID(), entry, permissionRoot: rootHandle,
          directoryId: activeDirectoryId, expectedFile: isCurrentEntry(entry) ? currentFile : null };
        event.dataTransfer.setData(FILE_DRAG_TYPE, draggedFile.token);
        event.dataTransfer.effectAllowed = 'move';
        row.classList.add('file-browser-dragging');
      });
      button.addEventListener('dragend', clearDragState);
    }
    if (entry.kind === 'directory' && entry.handle) {
      attachDropTarget(row, { destination: entry.handle, permissionRoot: rootHandle,
        pathLabel: [...handleStack.map((handle) => handle.name), entry.name].join(' / '), directoryId: activeDirectoryId });
    }
    {
      const more = document.createElement('button');
      more.type = 'button'; more.className = 'file-browser-entry-more'; more.textContent = '•••';
      more.setAttribute('aria-label', `文件操作：${entry.name}`); more.setAttribute('aria-haspopup', 'menu');
      more.addEventListener('click', (event) => { event.stopPropagation(); openEntryMenu(entry, more); });
      row.addEventListener('contextmenu', event => {
        event.preventDefault();
        openEntryMenu(entry, more);
      });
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
    return [];
  }

  function renderBreadcrumbs() {
    breadcrumbs.replaceChildren();
    const names = handleStack.map((handle) => handle.name);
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
        if (!await canLeaveFile()) return;
        clearPreview();
        handleStack = handleStack.slice(0, index + 1);
        saveActiveDirectoryState();
        void renderDirectory();
      });
      if (rootHandle) attachDropTarget(part, { destination: handleStack[index], permissionRoot: rootHandle,
        pathLabel: handleStack.slice(0, index + 1).map((handle) => handle.name).join(' / '), directoryId: activeDirectoryId });
      breadcrumbs.append(part);
    });
    backButton.disabled = handleStack.length <= 1;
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
    const currentName = handleStack.at(-1)?.name || '';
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
      empty.textContent = `此目录为空，可按 ${pasteShortcut} 粘贴文件或图片`;
      list.append(empty);
      return;
    }
    for (const entry of entries) list.append(entryButton(entry));
  }

  async function createEntry(kind) {
    const parent = rootHandle ? handleStack.at(-1) : null;
    if (!parent) { notice('请先选择一个可写目录。', true); return; }
    const name = await window.siteDialog.prompt(kind === 'directory' ? '请输入新目录名称。' : '请输入新文件名称。', '', {
      title: kind === 'directory' ? '新建目录' : '新建文件', inputLabel: '名称', confirmLabel: '创建',
    });
    if (name === null) return;
    try {
      const validName = operations.validateFileName(name.trim());
      await operations.requireWritePermission(rootHandle);
      if (kind === 'directory') await parent.getDirectoryHandle(validName, { create: true });
      else await parent.getFileHandle(validName, { create: true });
      await renderDirectory();
      notice(`已创建${kind === 'directory' ? '目录' : '文件'}“${validName}”`);
    } catch (error) { notice(`创建失败：${error.message}`, true); }
  }

  document.getElementById('file-browser-create-file').addEventListener('click', () => void createEntry('file'));
  document.getElementById('file-browser-create-folder').addEventListener('click', () => void createEntry('directory'));
  list.addEventListener('contextmenu', event => {
    const destination = handleStack.at(-1);
    if (event.defaultPrevented || !destination) return;
    event.preventDefault();
    openEntryMenu({ name: destination.name, kind: 'directory', destination }, list, locationEntry());
  });

  openButton.addEventListener('click', async () => {
    if (!await canLeaveFile()) return;
    openButton.disabled = true;
    openButton.textContent = '等待选择…';
    notice('请在系统弹出的窗口中选择目录。');
    try {
      const { directory } = await nativeDirectories.request('select');
      if (directory && await canLeaveFile()) await addDirectory({ name: directory.name, rootHandle: nativeDirectories.fromRoot(directory) });
      else if (!directory) notice();
    } catch (error) { notice(error.message, true); }
    finally { openButton.disabled = busy; openButton.textContent = '选择目录'; }
  });

  backButton.addEventListener('click', async () => {
    if (!await canLeaveFile()) return;
    if (handleStack.length > 1) handleStack.pop();
    saveActiveDirectoryState();
    clearPreview();
    void renderDirectory();
  });

  markdownToggle.addEventListener('click', (event) => {
    const button = event.target.closest('[data-file-view]');
    if (!button || !currentFile) return;
    activeView = button.dataset.fileView;
    const layout = content.querySelector('.file-browser-markdown-edit-layout');
    if (layout) layout.dataset.view = activeView;
    scrollSync?.refresh();
    updateEditorControls();
  });

  function saveEditedText() {
    clearTimeout(autoSaveTimer);
    if (savePromise) return savePromise;
    if (!dirty() || busy) return Promise.resolve(!dirty());
    const entry = currentEntry;
    const textToSave = editorText;
    savePromise = (async () => {
      try {
        await operations.requireWritePermission(rootHandle);
        currentFile = await operations.saveText({ parent: entry.parent, handle: entry.handle, expectedFile: currentFile, text: textToSave, bom: textBom, crlf: textCrlf });
        currentText = await currentFile.text();
        updateFileMeta(currentFile);
        if (status.textContent.startsWith('自动保存失败：')) notice();
        if (dirty()) autoSaveTimer = window.setTimeout(() => void saveEditedText(), AUTO_SAVE_DELAY);
        return true;
      } catch (error) { notice(`自动保存失败：${error.message}`, true); return false; }
      finally { savePromise = null; updateEditorControls(); }
    })();
    return savePromise;
  }

  async function saveCurrentFile() {
    if (!isEditing || busy || document.querySelector('dialog[open]')) return;
    const sequence = openSequence;
    clearTimeout(autoSaveTimer);
    // Drain edits made during an in-flight auto-save as well.
    if (await canLeaveFile() && sequence === openSequence) {
      clearTimeout(autoSaveTimer);
    }
  }

  refreshButton.addEventListener('click', async () => {
    if (!await canLeaveFile()) return;
    clearPreview();
    await renderDirectory();
    notice('目录已刷新');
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
      if (state.entry.kind === 'directory') {
        await relocateDirectory(state.entry.handle, destination);
      } else await operations.relocateFile({ parent: state.entry.parent, handle: state.entry.handle, destination, expectedFile: state.expectedFile });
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
  document.addEventListener('keydown', (event) => {
    if ((!event.ctrlKey && !event.metaKey) || event.altKey || event.key.toLowerCase() !== 's') return;
    if (!document.querySelector('.main-content.file-browser-mode')) return;
    event.preventDefault();
    void saveCurrentFile();
  }, true);
  window.addEventListener('resize', closeMenu);
  list.addEventListener('scroll', closeMenu);
  window.addEventListener('hashchange', () => { closeMenu(); clearDragState(); });
  window.addEventListener('beforeunload', (event) => { if (dirty() || savePromise || busy) { event.preventDefault(); event.returnValue = ''; } });

  void restoreDirectoryHandles();
})();
