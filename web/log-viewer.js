(() => {
  'use strict';
  if (window.embeddedTool && window.embeddedTool !== 'logs') return;
  const byId = (id) => document.getElementById(`log-${id}`);
  const page = byId('page');
  if (!page) return;
  const tabs = [];
  let active = null;
  let nextId = 0;
  let searchTimer;
  let renderSequence = 0;
  let resultRenderSequence = 0;
  let exportSequence = 0;
  const ROW_HEIGHT = 24;
  // A bounded scroll track avoids browser height limits on million-line files.
  const MAX_TRACK_HEIGHT = 8000000;
  const WRAP_KEY = 'local-agent-assistant-log-wrap-v1';
  const SEARCH_HISTORY_KEY = 'local-agent-assistant-log-search-history-v1';
  const REPLACE_HISTORY_KEY = 'local-agent-assistant-log-replace-history-v1';
  const SEARCH_HISTORY_LIMIT = 20;
  let searchHistoryOpen = false;
  let searchHistoryTarget = 'query';
  let suppressSearchHistoryFocus = false;
  const DIALOG_OPACITY_KEY = 'local-agent-assistant-log-search-dialog-opacity-v1';
  let dialogOpacity = 1;
  try {
    const storedOpacity = Number(localStorage.getItem(DIALOG_OPACITY_KEY));
    if (Number.isFinite(storedOpacity)) dialogOpacity = Math.max(0.65, Math.min(1, storedOpacity));
  } catch {}
  let wrapLines = false;
  try { wrapLines = localStorage.getItem(WRAP_KEY) === 'true'; } catch {}
  byId('wrap').checked = wrapLines;
  page.classList.toggle('log-wrap', wrapLines);
  const viewport = byId('viewport');
  window.workbenchText=()=>active?.editing && active.editor
    ? active.editor.selectedText() || active.editor.view.state.doc.toString()
    : viewport.innerText;
  const track = byId('track');
  const rows = byId('rows');
  const resultViewport = byId('results-viewport');
  const resultTrack = byId('results-track');
  const resultRows = byId('results-rows');
  let renderFrame = 0;
  let resultRenderFrame = 0;
  let restoringWorkspace = true;
  let workspaceTimer;
  let wholeWord = false;
  const TAB_DRAG_TYPE = 'application/x-local-agent-assistant-text-tab';
  let draggedTab = null;
  let tabDropTarget = null;
  let analysisUi;

  function notice(text = '', error = false) {
    byId('notice').textContent = text;
    byId('notice').classList.toggle('error', error);
  }

  function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    return bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  }

  function options() {
    return { keyword: byId('search').value, regex: byId('regex').checked, caseSensitive: byId('case').checked,
      searchMode: byId('mode-extended').checked ? 'extended' : byId('regex').checked ? 'regex' : 'normal',
      onlyMatches: true, wholeWord, level: byId('level').value, context: Number(byId('context').value) };
  }

  function setSearchMode(mode) {
    byId(mode === 'regex' ? 'regex' : mode === 'extended' ? 'mode-extended' : 'mode-normal').checked = true;
    byId('escape-hint').hidden = mode !== 'extended';
  }

  function readSearchHistory(target = 'query') {
    try {
      const key = target === 'replace' ? REPLACE_HISTORY_KEY : SEARCH_HISTORY_KEY;
      const history = JSON.parse(localStorage.getItem(key) || '[]');
      return Array.isArray(history) ? history.filter(item => typeof item === 'string' && item.trim()).slice(0, SEARCH_HISTORY_LIMIT) : [];
    } catch { return []; }
  }

  function writeSearchHistory(keyword, target = 'query') {
    const value = String(keyword || '').trim(); if (!value) return;
    const key = target === 'replace' ? REPLACE_HISTORY_KEY : SEARCH_HISTORY_KEY;
    const history = [value, ...readSearchHistory(target).filter(item => item !== value)].slice(0, SEARCH_HISTORY_LIMIT);
    try { localStorage.setItem(key, JSON.stringify(history)); } catch {}
    renderSearchHistory();
  }

  function renderSearchHistory() {
    for (const target of ['query', 'replace']) {
      const container = byId(target === 'query' ? 'search-history' : 'replace-history');
      const list = byId(target === 'query' ? 'search-history-list' : 'replace-history-list');
      if (!container || !list) continue;
      const history = readSearchHistory(target);
      container.hidden = !searchHistoryOpen || searchHistoryTarget !== target || !history.length;
      list.replaceChildren(...history.map(keyword => {
        const button = document.createElement('button'); button.type = 'button'; button.className = 'log-search-history-item';
        button.textContent = keyword; button.title = `使用搜索记录：${keyword}`;
        button.setAttribute('role', 'option');
        button.addEventListener('click', () => {
          const input = byId(target === 'query' ? 'dialog-query' : 'dialog-replacement');
          input.value = keyword; focusDialogInput(target, false); input.select();
        });
        return button;
      }));
    }
  }

  function focusDialogInput(target = 'query', showHistory = false) {
    searchHistoryTarget = target;
    searchHistoryOpen = showHistory;
    suppressSearchHistoryFocus = true;
    byId(target === 'query' ? 'dialog-query' : 'dialog-replacement').focus({ preventScroll: true });
    suppressSearchHistoryFocus = false;
    renderSearchHistory();
  }

  function request(tab, type, data = {}, progress) {
    return new Promise((resolve, reject) => {
      if (tab.closed) return reject(Object.assign(new Error('文件已关闭'), { name: 'AbortError' }));
      const id = ++tab.requestId;
      tab.pending.set(id, { resolve, reject, progress });
      tab.worker.postMessage({ id, type, ...data });
    });
  }

  function createTab(file, handle) {
    const tab = { id: ++nextId, storageId: globalThis.crypto?.randomUUID?.() || `text-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`, file, handle, worker: new Worker('/log-viewer-worker.js'), pending: new Map(), requestId: 0,
      ready: false, busy: false, indexing: false, closed: false, queryId: 0, stats: null, meta: null, selectedLine: 1, scrollTop: 0, resultScrollTop: 0, resultsOpen: false, layouts: {},
      settings: { keyword: '', regex: false, caseSensitive: false, onlyMatches: true, wholeWord: false, level: 'ALL', context: 0, encoding: 'auto' }, follow: false,
      location: handle?.location || null,
      editing: true, dirty: false, revision: 0, savedDocument: null, savedSnapshot: null, persistQueue: Promise.resolve(), base: { size: file.size, lastModified: file.lastModified, version: file.localVersion }, saveEncoding: 'utf-8', eol: '\n', bom: false };
    tab.worker.onmessage = ({ data }) => {
      const pending = tab.pending.get(data.id);
      if (!pending) return;
      if (data.progress) { pending.progress?.(data.progress); return; }
      tab.pending.delete(data.id);
      if (data.error) pending.reject(Object.assign(new Error(data.error), { name: data.name }));
      else pending.resolve(data.result);
    };
    tab.worker.onerror = (event) => {
      for (const pending of tab.pending.values()) pending.reject(new Error(event.message || '日志读取失败'));
      tab.pending.clear();
    };
    return tab;
  }

  function saveState() {
    if (!active) { byId('save-state').textContent = ''; return; }
    byId('save-state').textContent = active.saving ? '正在保存文件…' : active.persistError ? '暂存失败，请保存到电脑' : active.persistPending ? '正在暂存…'
      : active.dirty ? '草稿已暂存 · 尚未保存到文件' : active.isDraft ? '草稿已暂存' : '已暂存';
  }

  function persistSession() {
    return window.TextWorkspace.session({ order: tabs.map(tab => tab.storageId), active: active?.storageId });
  }

  function scheduleSession() {
    if (restoringWorkspace) return;
    clearTimeout(workspaceTimer);
    workspaceTimer = setTimeout(() => {
      void persistSession().catch(error => notice(`状态暂存失败：${error.message}`, true));
    }, 150);
  }

  function capturePosition(tab) {
    if (tab === active && tab.stats) {
      tab.sourceAnchor = tab.editing && tab.editor ? tab.selectedLine - 1 : firstVisible();
      tab.resultAnchor = firstVisible(true);
    }
    if (tab.editor && !tab.editorContainer.hidden) tab.editorPosition = tab.editor.snapshot();
    if (tab === active) tab.resultsHeight = byId('results-panel').style.height;
  }

  function snapshotFile(tab) {
    if (tab.editor && tab.snapshotRevision !== tab.revision) {
      tab.snapshot = new File([tab.editor.utf8Blob(tab.eol)], tab.file.name, { lastModified: Date.now() });
      tab.snapshotRevision = tab.revision;
      tab.snapshotEncoding = 'utf-8';
    }
    return tab.snapshot || tab.file;
  }

  function persistTab(tab) {
    if (tab.closed || !tab.ready) return tab.persistQueue;
    clearTimeout(tab.persistTimer);
    tab.persistTimer = null;
    capturePosition(tab);
    const revision = tab.revision;
    const content = snapshotFile(tab);
    if (!tab.savedSnapshot && tab.savedDocument) {
      tab.savedSnapshot = tab.savedDocument === tab.editor?.view.state.doc ? content : new Blob([tab.savedDocument.sliceString(0, tab.savedDocument.length, tab.eol)], { type: 'text/plain;charset=utf-8' });
    }
    const record = { id: tab.storageId, name: tab.file.name, blob: content, savedBlob: tab.savedSnapshot, handle: tab.handle?.nativeTextFile ? null : tab.handle || null, nativeTextFile: tab.handle?.nativeTextFile || null, dirty: tab.dirty, isDraft: Boolean(tab.isDraft),
      encoding: tab.snapshotEncoding || tab.meta.encoding, saveEncoding: tab.saveEncoding, eol: tab.eol, bom: tab.bom, base: tab.base, editing: tab.editing,
      settings: { ...tab.settings }, selectedLine: tab.selectedLine, sourceAnchor: tab.sourceAnchor || 0, resultAnchor: tab.resultAnchor || 0, editorPosition: tab.editorPosition,
      resultsOpen: tab.resultsOpen, follow: tab.follow, revision: tab.revision, location: tab.location || null, updatedAt: Date.now() };
    record.ai = analysisUi?.snapshot(tab) || null;
    record.resultsHeight = tab.resultsHeight || '';
    tab.persistPending = true; if (tab === active) saveState();
    tab.persistQueue = tab.persistQueue.catch(() => {}).then(async () => {
      if (tab.closed) return;
      try { await window.TextWorkspace.put(record); }
      catch (error) {
        if (error.name !== 'DataCloneError' || !record.handle) throw error;
        await window.TextWorkspace.put({ ...record, handle: null });
      }
      if (tab.revision === revision) { tab.persistPending = false; tab.persistError = false; }
      scheduleSession();
    }).catch(error => {
      tab.persistError = true; tab.persistPending = false;
      if (tab === active) notice(`自动暂存失败：${error.message}。请按 Ctrl / ⌘ + S 保存到电脑。`, true);
    }).finally(() => { if (tab === active) saveState(); });
    return tab.persistQueue;
  }

  function schedulePersist(tab, delay = 450) {
    if (restoringWorkspace || tab.closed) return;
    tab.persistPending = true; if (tab === active) saveState();
    // Keep the first pending timer instead of resetting it on every keystroke
    // or streaming delta. Continuous AI output must still be written regularly.
    if (!tab.persistTimer || delay <= 0) {
      clearTimeout(tab.persistTimer);
      tab.persistTimer = setTimeout(() => { tab.persistTimer = null; void persistTab(tab); }, Math.max(0, delay));
    }
    scheduleSession();
  }

  function syncEditor(tab = active) {
    if (tab?.syncPromise) return tab.syncPromise;
    if (!tab?.needsIndex || !tab.editor || tab.closed) return Promise.resolve();
    clearTimeout(tab.indexTimer);
    const file = snapshotFile(tab); tab.needsIndex = false; tab.syncingEditor = true;
    tab.settings.encoding = 'utf-8';
    if (tab === active) byId('encoding').value = 'utf-8';
    tab.syncPromise = indexFile(tab, file, true).finally(() => { tab.syncPromise = null; tab.syncingEditor = false; });
    return tab.syncPromise;
  }

  async function ensureEditor(tab) {
    if (tab.editor) { tab.editor.view.requestMeasure(); return; }
    if (tab.editorPromise) return tab.editorPromise;
    tab.editorPromise = (async () => {
      const text = new TextDecoder(tab.snapshotEncoding || tab.meta.encoding).decode(await (tab.snapshot || tab.file).arrayBuffer());
      let savedText;
      if (tab.dirty) {
        if (tab.savedSnapshot) savedText = await tab.savedSnapshot.text();
        else if (tab.isDraft) savedText = '';
        else if (tab.handle?.queryPermission && await tab.handle.queryPermission({ mode: 'read' }) === 'granted') {
          // Recover the save point for workspaces created before savedBlob existed.
          try {
            const original = await tab.handle.getFile();
            if (original.size === tab.base?.size && original.lastModified === tab.base?.lastModified) savedText = new TextDecoder(tab.saveEncoding).decode(await original.arrayBuffer());
          } catch {} // Keep the draft marked as modified if its save point is unavailable.
        }
      }
      if (tab.closed) return;
      tab.eol = text.includes('\r\n') ? '\r\n' : tab.eol;
      const container = document.createElement('div'); container.className = 'log-editor-document'; container.hidden = tab !== active || !tab.editing;
      byId('editor-host').append(container); tab.editorContainer = container;
      tab.editor = window.TextEditor.create(container, { text, wrap: wrapLines,
        onChange(view) {
          tab.revision += 1; tab.dirty = !tab.savedDocument || !view.state.doc.eq(tab.savedDocument); tab.needsIndex = true; tab.follow = false;
          schedulePersist(tab); renderTabs(); if (tab === active) updateControls();
          clearTimeout(tab.indexTimer); tab.indexTimer = setTimeout(() => void syncEditor(tab), 1100);
        },
        onSelection(line) { tab.selectedLine = line; if (tab === active) { byId('selection').textContent = `当前行 ${line.toLocaleString()}`; schedulePersist(tab, 700); } },
        onScroll() { if (tab === active) schedulePersist(tab, 700); },
      });
      tab.savedDocument = tab.dirty ? (savedText === undefined ? null : tab.editor.view.state.toText(savedText)) : tab.editor.view.state.doc;
      if (!tab.dirty) tab.savedSnapshot = null;
      if (tab.savedDocument) tab.dirty = !tab.editor.view.state.doc.eq(tab.savedDocument);
      try { tab.editor.setQuery(tab.settings); } catch {}
      if (tab.editorPosition) tab.editor.restore(tab.editorPosition);
    })().finally(() => { tab.editorPromise = null; });
    return tab.editorPromise;
  }

  async function newText() {
    if (tabs.length >= 8) { notice('最多同时打开 8 个文件，请先关闭部分文件。', true); return; }
    let number = 1; while (tabs.some(tab => tab.file.name === `未命名 ${number}.txt`)) number += 1;
    const tab = createTab(new File([''], `未命名 ${number}.txt`, { type: 'text/plain' }));
    tab.isDraft = true; tabs.push(tab); activate(tab); await indexFile(tab, tab.file); await ensureEditor(tab); updateControls(); tab.editor?.focus();
    await persistTab(tab);
  }

  async function saveFile({ saveAs = false } = {}) {
    const tab = active; if (!tab?.ready || tab.saving) return;
    let handle = saveAs ? null : tab.handle;
    try {
      // Pick/authorize immediately, while the keyboard or button gesture is active.
      if (!handle && window.showSaveFilePicker) handle = await window.showSaveFilePicker({ suggestedName: tab.file.name, types: [{ description: '文本文件', accept: { 'text/plain': ['.txt', '.log'] } }] });
      if (handle?.queryPermission && await handle.queryPermission({ mode: 'readwrite' }) !== 'granted') {
        if (await handle.requestPermission({ mode: 'readwrite' }) !== 'granted') throw new Error('未获得文件写入权限，草稿仍已暂存。');
      }
      tab.saving = true; saveState();
      await ensureEditor(tab);
      const savedDocument = tab.editor.view.state.doc;
      const savedSnapshot = snapshotFile(tab);
      const blob = tab.editor.encodedBlob({ encoding: saveAs ? 'utf-8' : tab.saveEncoding, eol: tab.eol, bom: saveAs ? false : tab.bom });
      if (!handle) {
        const url = URL.createObjectURL(blob); const link = document.createElement('a'); link.href = url; link.download = tab.file.name; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
        notice('已下载文本文件；当前浏览器不支持选择写入位置，草稿仍保留。'); await persistTab(tab); return;
      }
      if (handle === tab.handle && tab.base) {
        const current = await handle.getFile();
        if (current.size !== tab.base.size || current.lastModified !== tab.base.lastModified || (tab.base.version && current.localVersion !== tab.base.version)) throw new Error('原文件已被其他程序修改，未覆盖。请另存为，或重新打开原文件。');
      }
      const writer = await handle.createWritable();
      try { await writer.write(blob); await writer.close(); }
      catch (error) { await writer.abort?.().catch(() => {}); throw error; }
      const saved = await handle.getFile();
      if (handle !== tab.handle) tab.location = null;
      tab.handle = handle; tab.base = { size: saved.size, lastModified: saved.lastModified, version: saved.localVersion }; tab.isDraft = false;
      if (saveAs) { tab.saveEncoding = 'utf-8'; tab.bom = false; }
      // Keep the editor's latest snapshot even if typing continued while saving.
      tab.file = new File([snapshotFile(tab)], saved.name, { lastModified: Date.now() });
      tab.savedDocument = savedDocument; tab.savedSnapshot = savedSnapshot;
      tab.dirty = !tab.editor.view.state.doc.eq(savedDocument);
      await persistTab(tab); renderTabs();
      notice(`已保存到本地文件：${saved.name}`);
    } catch (error) { if (error.name !== 'AbortError') { notice(`保存失败：${error.message}`, true); await persistTab(tab); } }
    finally { tab.saving = false; if (tab === active) { saveState(); updateControls(); } }
  }

  async function restoreWorkspaceFile(record) {
    let handle = record.handle;
    if (!handle && record.nativeTextFile && window.LocalTextFiles) {
      handle = window.LocalTextFiles.fromRecord({ ...record.nativeTextFile, location: record.location });
    }
    if (record.dirty && record.blob) return { file: new File([record.blob], record.name, { lastModified: record.base?.lastModified || Date.now() }), handle, hasSource: false };
    if (!handle && record.location?.rootPath && window.LocalTextFiles && ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)) {
      try {
        const response = await fetch('/api/local-text-files/open-location', {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ location: record.location }),
        });
        if (response.ok) {
          const { file } = await response.json();
          handle = window.LocalTextFiles.fromRecord(file);
          record.location = file.location || record.location;
        }
      } catch {}
    }
    if (handle?.getFile) {
      try { return { file: await handle.getFile(), handle, hasSource: true }; } catch {}
    }
    if (record.blob) return { file: new File([record.blob], record.name, { lastModified: record.base?.lastModified || Date.now() }), handle, hasSource: false };
    return null;
  }

  async function restoreWorkspace() {
    try {
      const { documents, session } = await window.TextWorkspace.load();
      const order = [...(session.order || []), ...documents.map(record => record.id).filter(id => !(session.order || []).includes(id))];
      for (const id of order.slice(0, 8)) {
        const record = documents.find(item => item.id === id); if (!record) continue;
        const restored = await restoreWorkspaceFile(record); if (!restored) continue;
        const { file, handle } = restored;
        let baseline = record.base; let readable = false; let revision = Number.isSafeInteger(record.revision) ? record.revision : 0;
        if (!record.dirty && handle?.queryPermission && await handle.queryPermission({ mode: 'read' }) === 'granted') {
          try { baseline = { size: file.size, lastModified: file.lastModified, version: file.localVersion }; record.encoding = record.saveEncoding; readable = true; if (baseline.size !== record.base?.size || baseline.lastModified !== record.base?.lastModified || baseline.version !== record.base?.version) revision += 1; }
          catch {} // Retain the cached document if its original file is unavailable.
        }
        const tab = createTab(file, handle);
        Object.assign(tab, { storageId: record.id, revision, location: record.location || null, isDraft: record.isDraft, dirty: Boolean(record.dirty && restored.hasSource === false), ai: record.ai || null, savedSnapshot: record.savedBlob || null, base: baseline, saveEncoding: record.saveEncoding || record.encoding,
          eol: record.eol || '\n', bom: Boolean(record.bom), selectedLine: record.selectedLine || 1, sourceAnchor: record.sourceAnchor || 0, resultAnchor: record.resultAnchor || 0, editorPosition: record.editorPosition, resultsOpen: Boolean(record.resultsOpen),
          settings: { ...tab.settings, ...record.settings, encoding: record.encoding || 'auto' }, resultsHeight: record.resultsHeight || '' });
        tab.follow = Boolean(record.follow && readable && !record.dirty);
        tabs.push(tab); await indexFile(tab, file);
        if (tab.editing) await ensureEditor(tab);
      }
      const selected = tabs.find(tab => tab.storageId === session.active) || tabs[0];
      if (selected) activate(selected);
    } catch (error) { notice(`恢复暂存文本失败：${error.message}。已有文件不会被修改。`, true); }
    finally { restoringWorkspace = false; updateControls(); }
  }

  function renderTabs() {
    // Keep the native drag source mounted while background indexing finishes.
    if (draggedTab) return;
    byId('tabs').replaceChildren();
    for (const tab of tabs) {
      const item = document.createElement('div'); item.className = `log-file-tab${active === tab ? ' active' : ''}${tab.dirty ? ' dirty' : ''}`;
      item.dataset.documentId = tab.storageId;
      const select = document.createElement('button'); select.type = 'button'; select.setAttribute('role', 'tab');
      select.setAttribute('aria-selected', String(active === tab)); select.title = `${tab.file.name}${tab.dirty ? '（未保存）' : ''} · 拖动调整顺序`;
      select.textContent = `${tab.dirty ? '● ' : ''}${tab.file.name}`; select.addEventListener('click', () => activate(tab));
      item.addEventListener('contextmenu', event => { activate(tab); analysisUi?.showFileMenu(event); });
      select.draggable = true;
      select.addEventListener('dragstart', (event) => {
        draggedTab = tab;
        event.dataTransfer.setData(TAB_DRAG_TYPE, tab.storageId);
        event.dataTransfer.effectAllowed = 'move'; item.classList.add('log-tab-dragging');
      });
      select.addEventListener('dragend', finishTabDrag);
      const close = document.createElement('button'); close.type = 'button'; close.className = 'log-tab-close';
      close.textContent = '×'; close.title = `关闭 ${tab.file.name}`; close.setAttribute('aria-label', close.title);
      close.addEventListener('click', () => closeTab(tab)); item.append(select, close); byId('tabs').append(item);
    }
  }

  function clearTabDropTarget() {
    tabDropTarget = null;
    for (const item of byId('tabs').children) item.classList.remove('log-tab-drop-before', 'log-tab-drop-after');
  }

  function finishTabDrag() {
    draggedTab = null; clearTabDropTarget(); renderTabs();
  }

  byId('tabs').addEventListener('dragover', (event) => {
    if (!draggedTab || ![...event.dataTransfer.types].includes(TAB_DRAG_TYPE)) return;
    event.preventDefault(); event.stopPropagation(); event.dataTransfer.dropEffect = 'move';
    const bar = byId('tabs'); const bounds = bar.getBoundingClientRect();
    if (event.clientX < bounds.left + 25) bar.scrollLeft -= 18;
    else if (event.clientX > bounds.right - 25) bar.scrollLeft += 18;
    let item = event.target.closest('.log-file-tab');
    if (!item) item = event.clientX < bar.firstElementChild?.getBoundingClientRect().left ? bar.firstElementChild : bar.lastElementChild;
    clearTabDropTarget();
    const target = tabs.find(tab => tab.storageId === item?.dataset.documentId);
    if (!target || target === draggedTab) return;
    const rect = item.getBoundingClientRect(); const after = event.clientX >= rect.left + rect.width / 2;
    tabDropTarget = { tab: target, after };
    item.classList.add(after ? 'log-tab-drop-after' : 'log-tab-drop-before');
  });
  byId('tabs').addEventListener('dragleave', (event) => {
    const rect = byId('tabs').getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) clearTabDropTarget();
  });
  byId('tabs').addEventListener('drop', (event) => {
    if (!draggedTab) return;
    event.preventDefault(); event.stopPropagation();
    const source = draggedTab; const target = tabDropTarget;
    if (target && !source.closed && !target.tab.closed) {
      tabs.splice(tabs.indexOf(source), 1);
      tabs.splice(tabs.indexOf(target.tab) + (target.after ? 1 : 0), 0, source);
    }
    finishTabDrag(); clearTimeout(workspaceTimer);
    void persistSession().catch(error => notice(`标签顺序暂存失败：${error.message}`, true));
  });

  function activate(tab) {
    clearTimeout(searchTimer);
    if (active) {
      active.settings = { ...options(), encoding: byId('encoding').value }; active.scrollTop = viewport.scrollTop; active.resultScrollTop = resultViewport.scrollTop;
      capturePosition(active); if (!restoringWorkspace) void persistTab(active);
    }
    active = tab; renderSequence += 1; resultRenderSequence += 1; rows.replaceChildren(); resultRows.replaceChildren();
    renderTabs();
    if (tab) {
      const setting = tab.settings;
      byId('search').value = setting.keyword; setSearchMode(setting.searchMode || (setting.regex ? 'regex' : 'normal')); byId('case').checked = setting.caseSensitive;
      byId('level').value = setting.level; byId('context').value = String(setting.context);
      byId('encoding').value = setting.encoding;
      wholeWord = Boolean(setting.wholeWord);
      if (byId('search-dialog').open) {
        byId('dialog-query').value = setting.keyword; byId('dialog-word').checked = wholeWord;
      }
      byId('results-panel').style.height = tab.resultsHeight || '';
    }
    updateControls(); updateTrack();
    if (tab?.stats) {
      viewport.scrollTop = getLayout().scrollForOffset(getLayout().offset(tab.sourceAnchor || 0), viewport.clientHeight);
      resultViewport.scrollTop = getLayout(true).scrollForOffset(getLayout(true).offset(tab.resultAnchor || 0), resultViewport.clientHeight);
    } else { viewport.scrollTop = 0; resultViewport.scrollTop = 0; }
    notice(tab?.isDraft ? '新建文本自动暂存，按 Ctrl / ⌘ + S 选择位置保存到电脑。' : tab?.handle ? '' : tab ? '文本已暂存，按 Ctrl / ⌘ + S 选择保存位置。' : '');
    if (tab?.editing && tab.ready) {
      void ensureEditor(tab).then(() => { if (tab === active) { updateControls(); if (tab.editorPosition) tab.editor?.restore(tab.editorPosition); tab.editor?.view.requestMeasure(); } }).catch(error => notice(`编辑器加载失败：${error.message}`, true));
    }
    if (tab?.ready && !tab.busy) void applyQuery(tab, { preserveScroll: true });
    scheduleSession();
  }

  async function closeTab(tab) {
    if (tab.dirty && !(await window.siteDialog.confirm('关闭此文本会移除它的暂存草稿。请先保存到电脑，或确认放弃这些未保存的修改。', { title: '关闭文本', confirmLabel: '放弃并关闭', danger: true }))) return;
    analysisUi?.stop(tab);
    tab.closed = true; tab.follow = false; tab.worker.terminate();
    clearTimeout(tab.persistTimer); clearTimeout(tab.indexTimer); tab.editor?.destroy(); tab.editorContainer?.remove();
    for (const pending of tab.pending.values()) pending.reject(Object.assign(new Error('文件已关闭'), { name: 'AbortError' }));
    tab.pending.clear(); const index = tabs.indexOf(tab); tabs.splice(index, 1);
    if (active === tab) { active = null; activate(tabs[Math.min(index, tabs.length - 1)] || null); }
    else renderTabs();
    await tab.persistQueue.catch(() => {}); await window.TextWorkspace.remove(tab.storageId).catch(error => notice(error.message, true)); scheduleSession();
  }

  function updateControls() {
    const tab = active; const disabled = !tab?.ready || tab.indexing || tab.exporting;
    byId('new').disabled = byId('open').disabled = restoringWorkspace;
    byId('save').disabled = byId('save-as').disabled = byId('open-search').disabled = disabled || tab.saving;
    byId('editor-host').hidden = !tab?.editing || !tab?.editor;
    for (const item of tabs) if (item.editorContainer) item.editorContainer.hidden = item !== tab || !tab.editing;
    page.classList.toggle('log-has-file', Boolean(tab));
    for (const id of ['search', 'mode-normal', 'mode-extended', 'regex', 'case', 'level', 'context', 'encoding', 'goto', 'goto-button', 'top', 'bottom', 'copy-line', 'export']) byId(id).disabled = disabled;
    byId('export').disabled = disabled || tab.busy || !tab.stats?.visible;
    byId('refresh').disabled = disabled || tab.busy || !tab.handle || tab.dirty;
    byId('encoding').disabled = disabled || tab.dirty;
    byId('follow').disabled = disabled || !tab.handle || tab.dirty;
    byId('follow').checked = Boolean(tab?.follow);
    byId('follow-control').title = tab && !tab.handle ? '实时追踪需使用 Chrome / Edge 的“打开文件”选择本机文件；拖入文件可静态查看。' : '每 2 秒检查文件变化，追加内容自动显示在末尾';
    byId('cancel').hidden = !tab?.busy;
    byId('task-status').hidden = !tab?.busy && !tab?.follow;
    byId('empty').hidden = Boolean(tab); byId('viewport').hidden = !tab || Boolean(tab.editing && tab.editor);
    byId('empty-results').hidden = !tab?.ready || Boolean(tab.stats?.visible) || tab.busy;
    byId('results-panel').hidden = !tab?.ready || !tab.resultsOpen;
    byId('show-results').hidden = !tab?.ready || tab.resultsOpen || !(tab.settings.keyword || tab.settings.level !== 'ALL');
    byId('meta').textContent = tab?.meta ? `${formatBytes(tab.meta.size)} · ${tab.meta.encoding.toUpperCase()} · ${tab.meta.lineCount.toLocaleString()} 行` : tab ? '正在建立行索引…' : '文件只在本机浏览器内分析';
    byId('summary').textContent = tab?.stats ? `原文 ${tab.stats.total.toLocaleString()} 行${tab.settings.keyword ? ` · 匹配 ${tab.stats.matches.toLocaleString()} 行` : ''}` : '';
    byId('results-title').textContent = tab?.stats ? `搜索结果 · ${tab.stats.visible.toLocaleString()} 行${tab.settings.context && tab.settings.keyword ? '（含上下文）' : ''}` : '搜索结果';
    byId('selection').textContent = tab?.ready ? `当前行 ${tab.selectedLine.toLocaleString()}` : '';
    byId('context').disabled = disabled || !byId('search').value;
    byId('clear-search').disabled = disabled;
    byId('level-summary').textContent = tab?.stats ? ['ERROR', 'WARN', 'INFO'].map(level => `${level} ${tab.stats.counts[level].toLocaleString()}`).join(' · ') : '';
    if (tab?.busy) byId('progress-text').textContent = tab.progress || '处理中…';
    else byId('progress-text').textContent = tab?.follow ? '实时追踪中' : '';
    saveState();
    analysisUi?.update();
  }

  async function captureAnalysis(tab, kind, contextLines, limits = { characters: 60000, lines: 400 }, sourceSelection) {
    if (!tab?.ready || tab.closed) throw new Error('请先打开文本文件。');
    await ensureEditor(tab);
    if (kind === 'file' && (tab.needsIndex || tab.syncPromise) && tab.editor.lineCount > limits.lines) await syncEditor(tab);
    if (kind === 'results') {
      clearTimeout(searchTimer);
      await applyQuery(tab, { preserveScroll: true });
      if (!tab.settings.keyword && tab.settings.level === 'ALL') throw new Error('请先搜索或按日志级别筛选，再分析搜索结果。');
      if (!tab.stats?.visible) throw new Error('没有可分析的搜索结果。');
    }
    const doc = tab.editor.view.state.doc; const revision = tab.revision;
    let primary = []; let totalPrimary = 0;
    if (kind === 'selection') {
      const selection = sourceSelection || tab.editor.view.state.selection.main;
      if (sourceSelection && sourceSelection.revision !== revision) throw new Error('文件已修改，请重新选中文字并右键分析。');
      if (selection.from === selection.to) throw new Error('请先在文档中选中要分析的日志内容。');
      const first = doc.lineAt(selection.from).number; const last = doc.lineAt(Math.max(selection.from, selection.to - 1)).number;
      totalPrimary = last - first + 1;
      primary = Array.from({ length: Math.min(limits.lines, totalPrimary) }, (_, index) => first + index);
    } else if (kind === 'file') {
      if (tab.needsIndex && doc.lines > limits.lines) throw new Error('文件刚刚发生变化，请稍后重新开始分析。');
      totalPrimary = doc.lines;
      primary = doc.lines <= limits.lines ? Array.from({ length: doc.lines }, (_, index) => index + 1) : await request(tab, 'analysis-lines', { count: limits.lines });
    } else {
      const rows = await request(tab, 'rows', { start: 0, count: limits.lines });
      primary = rows.map(row => row.line); totalPrimary = tab.stats.visible;
    }
    if (tab.closed || tab.revision !== revision) throw new Error('文件刚刚发生变化，请重新选择分析范围。');
    const wanted = new Set(primary);
    // Favor the selected/matching lines, then add nearby lines within the limit.
    for (let distance = 1; distance <= contextLines && wanted.size < limits.lines; distance += 1) {
      for (const number of primary) {
        for (const next of [number - distance, number + distance]) if (next >= 1 && next <= doc.lines && wanted.size < limits.lines) wanted.add(next);
      }
    }
    const focus = new Set(primary); const selected = new Map(); let characters = 0; let limited = totalPrimary > primary.length;
    if (!limited && wanted.size === limits.lines && contextLines) {
      limited = primary.some(number => (number > 1 && !wanted.has(number - 1)) || (number < doc.lines && !wanted.has(number + 1)));
    }
    for (const number of [...primary, ...[...wanted].filter(number => !focus.has(number))]) {
      if (selected.size >= limits.lines || characters >= limits.characters) { limited = true; break; }
      const line = doc.line(number); const length = Math.min(line.length, limits.characters - characters, kind === 'file' && doc.lines > limits.lines ? 2000 : 12000);
      const text = doc.sliceString(line.from, line.from + length);
      const truncated = length < line.length; limited ||= truncated;
      selected.set(number, { line: number, text, matched: focus.has(number), truncated }); characters += length;
    }
    return { name: tab.file.name.slice(0, 255), kind, revision, totalLines: doc.lines, limited, limits,
      lines: [...selected.values()].sort((left, right) => left.line - right.line) };
  }

  function progress(tab, data) {
    tab.progress = `${data.phase === 'index' ? '读取文件' : '搜索全文'} ${Math.round(data.progress * 100)}%`;
    if (active === tab) byId('progress-text').textContent = tab.progress;
  }

  async function openFiles(entries, locations) {
    for (const [index, entry] of entries.entries()) {
      if (tabs.length >= 8) { notice('最多同时打开 8 个文件，请先关闭部分文件。', true); break; }
      try {
        const handle = typeof entry.getFile === 'function' ? entry : null;
        const file = handle ? await handle.getFile() : entry;
        const tab = createTab(file, handle); tabs.push(tab); activate(tab);
        if (locations) tab.locationLookup = locations.then(found => {
          if (!tab.closed && !tab.location && found[index]) { tab.location = found[index]; schedulePersist(tab); }
        });
        await indexFile(tab, file);
        await ensureEditor(tab); if (tab === active) updateControls();
        await persistTab(tab);
      } catch (error) { if (error.name !== 'AbortError') notice(`打开失败：${error.message}`, true); }
    }
  }

  async function indexFile(tab, file, append = false) {
    let appliedQueryId = 0;
    tab.busy = true; tab.indexing = true; tab.progress = '读取文件…'; tab.queryId += 1;
    if (active === tab) updateControls();
    try {
      tab.meta = await request(tab, 'open', { file, encoding: tab.settings.encoding, append }, data => progress(tab, data));
      if (!tab.initializedFile) {
        tab.initializedFile = true;
        if (!tab.snapshotEncoding) tab.saveEncoding = tab.saveEncoding && restoringWorkspace ? tab.saveEncoding : tab.meta.encoding;
        const head = new Uint8Array(await file.slice(0, 3).arrayBuffer());
        tab.bom = tab.bom || (head[0] === 239 && head[1] === 187 && head[2] === 191) || (head[0] === 255 && head[1] === 254) || (head[0] === 254 && head[1] === 255);
      }
      tab.file = file; tab.ready = true; tab.indexing = false;
      tab.selectedLine = Math.min(tab.selectedLine, tab.meta.lineCount);
      if (!append && active === tab) { tab.scrollTop = 0; viewport.scrollTop = 0; }
      const query = applyQuery(tab, { preserveScroll: append || restoringWorkspace, scrollToEnd: tab.follow, indexed: true });
      appliedQueryId = tab.queryId;
      await query;
    } catch (error) {
      tab.follow = false;
      if (active === tab && error.name !== 'AbortError') notice(`读取失败：${error.message}。文件可能已被移动或替换，请重新打开。`, true);
    } finally {
      if (!appliedQueryId || tab.queryId === appliedQueryId) tab.busy = false;
      tab.indexing = false; if (active === tab) updateControls();
    }
  }

  async function applyQuery(tab = active, { preserveScroll = false, scrollToEnd = false, indexed = false } = {}) {
    if (!tab?.ready || tab.closed) return;
    if (!indexed) {
      const intent = tab.queryIntent = (tab.queryIntent || 0) + 1;
      if (active === tab) tab.settings = { ...options(), encoding: byId('encoding').value };
      // Indexing refreshes the existing results. Then execute the user's query,
      // including opening the results pane, against the latest edited content.
      while (tab.syncPromise || tab.needsIndex) {
        await syncEditor(tab);
        if (tab.closed || tab.queryIntent !== intent) return;
      }
    }
    const id = ++tab.queryId;
    if (active === tab) tab.settings = { ...options(), encoding: byId('encoding').value };
    tab.busy = true; tab.progress = '搜索全文…'; if (active === tab) updateControls();
    try {
      const stats = await request(tab, 'query', tab.settings, data => progress(tab, data));
      if (id !== tab.queryId) return;
      tab.stats = stats;
      tab.layouts.results = null;
      if (!preserveScroll) tab.resultsOpen = Boolean(tab.resultsOpen && (tab.settings.keyword || tab.settings.level !== 'ALL'));
      if (active === tab) {
        notice(tab.follow ? '实时追踪已开启，文件变化后自动更新。' : '');
        renderSequence += 1; resultRenderSequence += 1; rows.replaceChildren(); resultRows.replaceChildren(); updateControls(); updateTrack();
        if (scrollToEnd) viewport.scrollTop = viewport.scrollHeight;
        if (!preserveScroll) resultViewport.scrollTop = 0;
        tab.scrollTop = viewport.scrollTop;
        void drawRows();
        void drawRows(true);
        if (tab.editor && tab.editing) { try { tab.editor.setQuery(tab.settings); } catch {} }
      }
    } catch (error) {
      if (active === tab && id === tab.queryId && error.name !== 'AbortError') notice(`搜索失败：${error.message}`, true);
    } finally { if (id === tab.queryId) { tab.busy = false; if (active === tab) updateControls(); } }
    if (!restoringWorkspace) schedulePersist(tab);
  }

  function getLayout(results = false) {
    const pane = results ? resultViewport : viewport;
    const surface = results ? resultTrack : track;
    const key = results ? 'results' : 'source';
    const count = results ? active?.stats?.visible || 0 : active?.stats?.total || 0;
    const old = active?.layouts[key];
    if (old && old.count === count && old.wrap === wrapLines && (!wrapLines || old.width === pane.clientWidth)) return old;
    const anchor = old ? old.indexAt(old.logicalScroll(pane.scrollTop, pane.clientHeight)) : 0;
    const layout = new window.LogRowLayout(count, { rowHeight: ROW_HEIGHT, maxHeight: MAX_TRACK_HEIGHT, width: pane.clientWidth, wrap: wrapLines });
    if (active) active.layouts[key] = layout;
    surface.style.height = `${layout.trackHeight}px`;
    surface.style.minWidth = wrapLines ? '100%' : `${Math.max(pane.clientWidth, 600)}px`;
    pane.scrollTop = layout.scrollForOffset(layout.offset(anchor), pane.clientHeight);
    return layout;
  }
  function updateTrack() { track.style.height = `${getLayout().trackHeight}px`; resultTrack.style.height = `${getLayout(true).trackHeight}px`; }
  function firstVisible(results = false) {
    const pane = results ? resultViewport : viewport;
    const layout = getLayout(results);
    return layout.indexAt(layout.logicalScroll(pane.scrollTop, pane.clientHeight));
  }
  function scrollToIndex(index, { focus = true } = {}) {
    if (active?.editing && active.editor) { active.editor.jump(index + 1, { focus }); return; }
    const layout = getLayout();
    viewport.scrollLeft = 0;
    if (active) active.jumpTarget = index;
    viewport.scrollTop = layout.scrollForOffset(layout.offset(index) - Math.min(72, viewport.clientHeight / 4), viewport.clientHeight);
    void drawRows();
  }

  function highlighted(text, ranges = []) {
    const fragment = document.createDocumentFragment();
    let last = 0;
    for (const [start, end] of ranges) {
      fragment.append(document.createTextNode(text.slice(last, start)));
      const mark = document.createElement('mark'); mark.textContent = text.slice(start, end); fragment.append(mark);
      last = end;
    }
    fragment.append(document.createTextNode(text.slice(last))); return fragment;
  }

  async function drawRows(results = false) {
    const tab = active;
    if (!tab?.ready || !tab.stats || (results && !tab.resultsOpen) || (!results && tab.editing && tab.editor)) return;
    const pane = results ? resultViewport : viewport;
    const content = results ? resultRows : rows;
    const surface = results ? resultTrack : track;
    const layout = getLayout(results);
    const sequence = results ? ++resultRenderSequence : ++renderSequence;
    const first = Math.max(0, firstVisible(results) - 5);
    const count = Math.min(240, Math.ceil(pane.clientHeight / ROW_HEIGHT) + 12);
    try {
      const values = await request(tab, 'rows', { start: first, count, source: !results, wrap: wrapLines });
      if (tab !== active || layout !== getLayout(results) || sequence !== (results ? resultRenderSequence : renderSequence)) return;
      const fragment = document.createDocumentFragment();
      let widest = Math.max(pane.clientWidth, 600);
      for (const row of values) {
        const item = document.createElement('div'); item.className = `log-line log-level-${row.level.toLowerCase()}${row.match ? ' log-matched' : ''}${row.line === tab.selectedLine ? ' log-selected' : ''}`;
        item.dataset.line = String(row.line);
        if (results) { item.tabIndex = 0; item.setAttribute('role', 'button'); item.setAttribute('aria-label', `跳到原文第 ${row.line} 行：${row.text.slice(0, 80)}`); }
        const number = document.createElement('span'); number.className = 'log-line-number'; number.textContent = String(row.line); number.setAttribute('aria-label', `第 ${row.line} 行`);
        const text = document.createElement('span'); text.className = 'log-line-text'; text.append(highlighted(row.text, row.ranges));
        if (row.truncated) { const note = document.createElement('span'); note.className = 'log-line-truncated'; note.textContent = ' … 超长行仅展示前 32768 字符，搜索与导出仍包含完整内容'; text.append(note); }
        item.append(number, text);
        item.addEventListener('click', (event) => {
          // Let a double click select a word in the result itself. Moving focus
          // into the editor on every click used to clear the browser selection.
          if (event.detail > 1) return;
          tab.selectedLine = row.line; content.querySelector('.log-selected')?.classList.remove('log-selected'); item.classList.add('log-selected');
          byId('selection').textContent = `当前行 ${row.line.toLocaleString()}`;
          if (results) {
            scrollToIndex(row.line - 1, { focus: event.detail === 0 });
            if (event.detail === 0 && !tab.editing) viewport.focus({ preventScroll: true });
          }
          else { resultRows.querySelector('.log-selected')?.classList.remove('log-selected'); resultRows.querySelector(`[data-line="${row.line}"]`)?.classList.add('log-selected'); }
        });
        if (results) item.addEventListener('keydown', (event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); item.click(); } });
        widest = Math.max(widest, 88 + Math.min(row.text.length, 32768) * 8.5);
        fragment.append(item);
      }
      const logicalScroll = layout.logicalScroll(pane.scrollTop, pane.clientHeight);
      const anchor = layout.indexAt(logicalScroll);
      const withinLine = logicalScroll - layout.offset(anchor);
      const atBottom = pane.scrollTop > 0 && pane.scrollHeight - pane.scrollTop - pane.clientHeight < 1;
      content.style.top = `${pane.scrollTop + layout.offset(first) - logicalScroll}px`;
      surface.style.minWidth = wrapLines ? '100%' : `${widest}px`;
      content.replaceChildren(fragment);
      let changed = false;
      if (wrapLines) for (let i = 0; i < values.length; i += 1) changed = layout.measure(values[i].index, content.children[i].getBoundingClientRect().height) || changed;
      if (changed) {
        surface.style.height = `${layout.trackHeight}px`;
        pane.scrollTop = atBottom ? pane.scrollHeight : layout.scrollForOffset(layout.offset(anchor) + withinLine, pane.clientHeight);
      }
      if (!results && tab.jumpTarget !== undefined && values.some(row => row.index === tab.jumpTarget)) {
        pane.scrollTop = layout.scrollForOffset(layout.offset(tab.jumpTarget) - Math.min(72, pane.clientHeight / 4), pane.clientHeight);
        delete tab.jumpTarget;
      }
      content.style.top = `${pane.scrollTop + layout.offset(first) - layout.logicalScroll(pane.scrollTop, pane.clientHeight)}px`;
    } catch (error) { if (tab === active && error.name !== 'AbortError') notice(error.message, true); }
  }

  async function locate(direction = 0) {
    const tab = active; if (!tab?.ready) return;
    try {
      if (tab.editing && tab.editor) {
        if (direction) { tab.editor.setQuery(options()); if (!tab.editor.find(direction < 0)) notice('未找到匹配内容。'); }
        else {
          const line = Number(byId('goto').value);
          if (!Number.isInteger(line) || line < 1 || line > tab.editor.lineCount) { notice(`请输入 1 到 ${tab.editor.lineCount} 之间的行号。`, true); return; }
          tab.editor.jump(line);
        }
        return;
      }
      const line = direction ? tab.selectedLine : Number(byId('goto').value);
      if (!direction && (!Number.isInteger(line) || line < 1 || line > tab.meta.lineCount)) { notice(`请输入 1 到 ${tab.meta.lineCount.toLocaleString()} 之间的行号。`, true); return; }
      const result = await request(tab, 'locate', { line, direction, source: true });
      if (active !== tab) return;
      tab.selectedLine = result.line; notice(''); scrollToIndex(result.index); updateControls();
    } catch (error) { notice(error.message, true); }
  }

  async function exportResults() {
    const tab = active; if (!tab?.stats?.visible) return;
    const sequence = ++exportSequence; tab.busy = true; tab.exporting = true; updateControls();
    const parts = [];
    try {
      // Export in batches and preserve original line numbers for analysis.
      for (let start = 0; start < tab.stats.visible; start += 500) {
        if (sequence !== exportSequence || tab.closed) return;
        const values = await request(tab, 'rows', { start, count: 500, full: true });
        parts.push(values.map(row => `${row.line}\t${row.text}`).join('\n') + (start + values.length < tab.stats.visible ? '\n' : ''));
        if (active === tab) byId('progress-text').textContent = `导出 ${Math.min(100, Math.round((start + values.length) / tab.stats.visible * 100))}%`;
      }
      if (sequence !== exportSequence) return;
      const url = URL.createObjectURL(new Blob(parts, { type: 'text/plain;charset=utf-8' }));
      const link = document.createElement('a'); link.href = url; link.download = `${tab.file.name.replace(/\.[^.]+$/, '')}-results.txt`; link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000); notice('已导出当前全部筛选结果（含原始行号）。');
    } catch (error) { if (error.name !== 'AbortError') notice(`导出失败：${error.message}`, true); }
    finally { tab.busy = false; tab.exporting = false; if (active === tab) updateControls(); }
  }

  async function refresh(tab = active) {
    if (!tab?.handle || tab.busy || tab.closed || tab.dirty) return;
    try {
      const revision = tab.revision;
      const file = await tab.handle.getFile();
      if (tab.closed || tab.dirty || tab.revision !== revision) return;
      if (file.size === tab.meta?.size && file.lastModified === tab.meta?.lastModified) return;
      tab.snapshot = null; tab.snapshotEncoding = null; tab.snapshotRevision = undefined;
      await indexFile(tab, file, true);
      if (tab.closed || tab.dirty || tab.revision !== revision) return;
      tab.base = { size: file.size, lastModified: file.lastModified, version: file.localVersion };
      tab.revision += 1;
      if (tab.editor) { tab.editor.destroy(); tab.editorContainer.remove(); tab.editor = null; }
      if (tab.editing) await ensureEditor(tab);
      if (tab.follow) tab.editor?.jump(tab.editor.lineCount, { focus: false });
      schedulePersist(tab); if (tab === active) updateControls();
    } catch (error) { tab.follow = false; if (active === tab) { notice(`无法读取后续变化：${error.message}。请重新打开文件。`, true); updateControls(); } }
  }

  function setDialogMode(replace) {
    byId('replace-query-wrap').hidden = !replace;
    byId('dialog-replace').hidden = byId('dialog-replace-all').hidden = !replace;
    byId('dialog-find-tab').setAttribute('aria-selected', String(!replace)); byId('dialog-replace-tab').setAttribute('aria-selected', String(replace));
    byId('dialog-title').textContent = replace ? '替换' : '查找';
    if (byId('search-dialog').open) constrainSearchDialog();
  }

  function applyDialogOpacity() {
    byId('search-dialog').style.opacity = String(dialogOpacity);
    byId('dialog-opacity').value = String(dialogOpacity);
  }

  function constrainSearchDialog(left, top) {
    const dialog = byId('search-dialog');
    if (!dialog.open) return;
    const bounds = dialog.getBoundingClientRect();
    // Keep the title and close button reachable after dragging or resizing.
    if (left === undefined && !dialog.style.left) return;
    dialog.style.transform = 'none';
    dialog.style.left = `${Math.max(8, Math.min(left ?? bounds.left, document.documentElement.clientWidth - bounds.width - 8))}px`;
    dialog.style.top = `${Math.max(8, Math.min(top ?? bounds.top, window.innerHeight - bounds.height - 8))}px`;
  }

  let dialogDrag;
  const dialogHeading = byId('dialog-drag');
  dialogHeading.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || event.target.closest('button, input, label')) return;
    const bounds = byId('search-dialog').getBoundingClientRect();
    dialogDrag = { id: event.pointerId, x: event.clientX, y: event.clientY, left: bounds.left, top: bounds.top };
    dialogHeading.setPointerCapture(event.pointerId);
    dialogHeading.classList.add('log-dragging'); event.preventDefault();
  });
  dialogHeading.addEventListener('pointermove', (event) => {
    if (dialogDrag?.id !== event.pointerId) return;
    constrainSearchDialog(dialogDrag.left + event.clientX - dialogDrag.x, dialogDrag.top + event.clientY - dialogDrag.y);
  });
  const stopDialogDrag = (event) => {
    if (dialogDrag?.id !== event.pointerId) return;
    dialogDrag = null; dialogHeading.classList.remove('log-dragging');
    if (dialogHeading.hasPointerCapture(event.pointerId)) dialogHeading.releasePointerCapture(event.pointerId);
  };
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) dialogHeading.addEventListener(type, stopDialogDrag);
  window.addEventListener('resize', () => constrainSearchDialog());

  function openSearchDialog(replace = false) {
    if (!active?.ready) return;
    const selection = String(window.getSelection() || '') || (active.editing && active.editor ? active.editor.selectedText() : '');
    byId('dialog-query').value = selection ? (byId('mode-extended').checked ? window.TextEditor.encodeTextEscapes(selection) : selection) : byId('search').value;
    byId('dialog-word').checked = wholeWord;
    setDialogMode(replace);
    applyDialogOpacity();
    renderSearchHistory();
    const dialog = byId('search-dialog'); if (!dialog.open) dialog.show();
    constrainSearchDialog();
    focusDialogInput('query', false); byId('dialog-query').select();
    byId('dialog-message').textContent = 'Enter 查找下一处，Shift + Enter 查找上一处，Esc 关闭。';
  }

  async function dialogAction(action) {
    const tab = active; if (!tab?.ready) return;
    clearTimeout(searchTimer);
    const keyword = byId('dialog-query').value;
    if (!keyword) { byId('dialog-message').textContent = '请输入查找内容。'; return; }
    writeSearchHistory(keyword, 'query');
    writeSearchHistory(byId('dialog-replacement').value, 'replace');
    byId('search').value = keyword; wholeWord = byId('dialog-word').checked;
    tab.settings = { ...options(), encoding: byId('encoding').value };
    try {
      if (action === 'all') {
        await applyQuery(tab);
        tab.resultsOpen = Boolean(tab.settings.keyword || tab.settings.level !== 'ALL');
        updateControls(); void drawRows(true); schedulePersist(tab);
        byId('search-dialog').close(); return;
      }
      await ensureEditor(tab);
      tab.editor.setQuery({ ...tab.settings, replacement: byId('dialog-replacement').value });
      if (action === 'count') byId('dialog-message').textContent = `共找到 ${tab.editor.count().toLocaleString()} 处匹配。`;
      else if (action === 'replace-all') { const count = tab.editor.replaceAll(); byId('dialog-message').textContent = `已替换 ${count.toLocaleString()} 处，修改已暂存；按 Ctrl / ⌘ + S 保存到文件。`; }
      else if (action === 'replace') { tab.editor.replaceOne(); byId('dialog-message').textContent = '已替换当前匹配，或定位到下一处；可继续点击“替换”。'; }
      else { const found = tab.editor.find(action === 'previous'); byId('dialog-message').textContent = found ? `已定位到第 ${tab.selectedLine.toLocaleString()} 行。` : '未找到匹配内容。'; }
      focusDialogInput('query', false);
    } catch (error) { byId('dialog-message').textContent = error.message; }
  }

  byId('new').addEventListener('click', () => void newText());
  byId('save').addEventListener('click', () => void saveFile());
  byId('save-as').addEventListener('click', () => void saveFile({ saveAs: true }));
  byId('open-search').addEventListener('click', () => openSearchDialog());
  byId('dialog-close').addEventListener('click', () => byId('search-dialog').close());
  const showHistoryFor = target => { searchHistoryTarget = target; searchHistoryOpen = true; renderSearchHistory(); };
  byId('dialog-query').addEventListener('focus', () => { if (!suppressSearchHistoryFocus) showHistoryFor('query'); });
  byId('dialog-query').addEventListener('click', () => showHistoryFor('query'));
  byId('dialog-replacement').addEventListener('focus', () => { if (!suppressSearchHistoryFocus) showHistoryFor('replace'); });
  byId('dialog-replacement').addEventListener('click', () => showHistoryFor('replace'));
  for (const [id, key] of [['clear-search-history', SEARCH_HISTORY_KEY], ['clear-replace-history', REPLACE_HISTORY_KEY]]) byId(id).addEventListener('click', (event) => { event.preventDefault(); event.stopPropagation(); try { localStorage.removeItem(key); } catch {} renderSearchHistory(); });
  byId('dialog-opacity').addEventListener('input', (event) => {
    dialogOpacity = Math.max(0.65, Math.min(1, Number(event.target.value) || 1));
    try { localStorage.setItem(DIALOG_OPACITY_KEY, String(dialogOpacity)); } catch {}
    applyDialogOpacity();
  });
  document.addEventListener('pointerdown', (event) => {
    if (!byId('search-query-wrap').contains(event.target) && !byId('replace-query-wrap').contains(event.target)) { searchHistoryOpen = false; renderSearchHistory(); }
  });
  byId('search-dialog').addEventListener('close', () => { searchHistoryOpen = false; renderSearchHistory(); });
  byId('dialog-find-tab').addEventListener('click', () => setDialogMode(false)); byId('dialog-replace-tab').addEventListener('click', () => setDialogMode(true));
  for (const action of ['next', 'previous', 'count', 'all', 'replace', 'replace-all']) byId(`dialog-${action}`).addEventListener('click', () => void dialogAction(action));
  byId('search-dialog').addEventListener('keydown', (event) => {
    if (event.key === 'Escape') { event.preventDefault(); byId('search-dialog').close(); }
    if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); void dialogAction(event.shiftKey ? 'previous' : 'next'); }
  });
  byId('open').addEventListener('click', async () => {
    if (['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)) {
      if (!window.LocalTextFiles) { notice('本机文件功能尚未加载，请重启程序后刷新页面，再打开文件。', true); return; }
      try { await openFiles(await window.LocalTextFiles.select()); return; }
      catch (error) {
        if (error.statusCode === 404) { notice('后台尚未加载本机文件功能，请重启程序后刷新页面，再打开文件。', true); return; }
        if (error.statusCode !== 501) { notice(`打开失败：${error.message}`, true); return; }
      }
    }
    if (window.showOpenFilePicker) {
      try { await openFiles(await window.showOpenFilePicker({ multiple: true })); return; }
      catch (error) { if (error.name === 'AbortError') return; }
    }
    byId('file-input').click();
  });
  byId('file-input').addEventListener('change', (event) => { void openFiles([...event.target.files]); event.target.value = ''; });
  const queueInputSearch = (source) => {
    if (source === byId('dialog-query')) byId('search').value = source.value;
    else if (byId('search-dialog').open) byId('dialog-query').value = source.value;
    clearTimeout(searchTimer); searchTimer = setTimeout(() => void applyQuery(), 250);
  };
  byId('search').addEventListener('input', (event) => queueInputSearch(event.target));
  byId('dialog-query').addEventListener('input', (event) => queueInputSearch(event.target));
  byId('search').addEventListener('keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); clearTimeout(searchTimer); void applyQuery(); } });
  const applySearchOptions = () => {
    byId('escape-hint').hidden = !byId('mode-extended').checked;
    if (byId('search-dialog').open) byId('search').value = byId('dialog-query').value;
    clearTimeout(searchTimer); void applyQuery();
  };
  for (const id of ['mode-normal', 'mode-extended', 'regex', 'case', 'level', 'context']) byId(id).addEventListener('change', applySearchOptions);
  byId('dialog-word').addEventListener('change', () => { wholeWord = byId('dialog-word').checked; applySearchOptions(); });
  byId('clear-search').addEventListener('click', () => { clearTimeout(searchTimer); byId('search').value = ''; byId('dialog-query').value = ''; byId('level').value = 'ALL'; byId('context').value = '0'; void applyQuery(); });
  byId('encoding').addEventListener('change', async () => {
    const tab = active; if (!tab) return;
    try {
      tab.settings.encoding = byId('encoding').value; tab.snapshot = null; tab.snapshotEncoding = null; tab.snapshotRevision = undefined; tab.revision += 1;
      await indexFile(tab, tab.handle ? await tab.handle.getFile() : tab.file); tab.saveEncoding = tab.meta.encoding;
      if (tab.editor) { tab.editor.destroy(); tab.editorContainer.remove(); tab.editor = null; }
      if (tab.editing) await ensureEditor(tab);
      updateControls(); schedulePersist(tab);
    }
    catch (error) { notice(`切换编码失败：${error.message}`, true); }
  });
  byId('goto-button').addEventListener('click', () => void locate());
  byId('goto').addEventListener('keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); void locate(); } });
  byId('top').addEventListener('click', () => { if (active?.editing && active.editor) active.editor.jump(1); else { viewport.scrollTop = 0; void drawRows(); } });
  byId('bottom').addEventListener('click', () => { if (active?.editing && active.editor) active.editor.jump(active.editor.lineCount); else { viewport.scrollTop = viewport.scrollHeight; void drawRows(); } });
  byId('export').addEventListener('click', () => void exportResults());
  byId('wrap').addEventListener('change', () => {
    wrapLines = byId('wrap').checked;
    try { localStorage.setItem(WRAP_KEY, String(wrapLines)); } catch {}
    page.classList.toggle('log-wrap', wrapLines);
    for (const tab of tabs) { tab.editor?.setWrap(wrapLines); schedulePersist(tab); }
    renderSequence += 1; resultRenderSequence += 1;
    viewport.scrollLeft = 0; resultViewport.scrollLeft = 0;
    updateTrack(); void drawRows(); void drawRows(true);
  });
  byId('hide-results').addEventListener('click', () => { if (active) { active.resultsOpen = false; updateControls(); schedulePersist(active); } });
  byId('show-results').addEventListener('click', () => {
    if (active) { active.resultsOpen = true; updateControls(); void drawRows(true); schedulePersist(active); }
    byId('edit-menu')?.removeAttribute('open');
  });
  const resultsResizer = byId('results-resizer');
  let resultsDrag;
  function resizeResults(height) {
    if (!active?.ready || byId('results-panel').hidden) return;
    const panel = byId('results-panel');
    const maximum = Math.max(140, panel.getBoundingClientRect().height + page.querySelector('.log-view-area').getBoundingClientRect().height - 160);
    const size = Math.round(Math.max(140, Math.min(maximum, height)));
    panel.style.height = `${size}px`; active.resultsHeight = panel.style.height;
    resultsResizer.setAttribute('aria-valuenow', String(size)); resultsResizer.setAttribute('aria-valuemax', String(Math.round(maximum)));
  }
  resultsResizer.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || !active?.ready) return;
    resultsDrag = { id: event.pointerId, tab: active, y: event.clientY, height: byId('results-panel').getBoundingClientRect().height };
    resultsResizer.setPointerCapture(event.pointerId); page.classList.add('log-results-resizing'); event.preventDefault();
  });
  resultsResizer.addEventListener('pointermove', (event) => {
    if (resultsDrag?.id !== event.pointerId) return;
    if (active !== resultsDrag.tab || byId('results-panel').hidden) { stopResultsDrag(event); return; }
    resizeResults(resultsDrag.height + resultsDrag.y - event.clientY);
  });
  function stopResultsDrag(event) {
    if (resultsDrag?.id !== event.pointerId) return;
    const tab = resultsDrag.tab; resultsDrag = null; page.classList.remove('log-results-resizing');
    if (resultsResizer.hasPointerCapture(event.pointerId)) resultsResizer.releasePointerCapture(event.pointerId);
    schedulePersist(tab, 0);
  }
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) resultsResizer.addEventListener(type, stopResultsDrag);
  resultsResizer.addEventListener('keydown', (event) => {
    if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const height = byId('results-panel').getBoundingClientRect().height;
    resizeResults(event.key === 'Home' ? 140 : event.key === 'End' ? Number.MAX_SAFE_INTEGER : height + (event.key === 'ArrowUp' ? 24 : -24));
    if (active) schedulePersist(active);
  });
  byId('copy-line').addEventListener('click', async () => {
    const tab = active; if (!tab?.ready) return;
    try {
      if (tab.editing && tab.editor) { await navigator.clipboard.writeText(tab.editor.view.state.doc.line(tab.selectedLine).text); notice(`已复制第 ${tab.selectedLine} 行。`); return; }
      const result = await request(tab, 'locate', { line: tab.selectedLine, source: true });
      if (!result) { notice('请先选择当前结果中的一行。'); return; }
      const [row] = await request(tab, 'rows', { start: result.index, count: 1, full: true, source: true });
      await navigator.clipboard.writeText(row.text); notice(`已复制第 ${row.line} 行。`);
    } catch (error) { notice(`复制失败：${error.message}`, true); }
  });
  byId('refresh').addEventListener('click', () => void refresh());
  byId('follow').addEventListener('change', () => { if (active) { active.follow = byId('follow').checked; updateControls(); if (active.follow) { active.editor?.jump(active.editor.lineCount, { focus: false }); void refresh(); } schedulePersist(active); } });
  byId('cancel').addEventListener('click', () => {
    exportSequence += 1;
    // Termination also interrupts a slow regular expression immediately.
    if (active) closeTab(active);
    notice('已停止处理并关闭该文件，可重新打开继续查看。');
  });
  viewport.addEventListener('scroll', () => { if (active) { active.scrollTop = viewport.scrollTop; schedulePersist(active, 700); } if (!renderFrame) renderFrame = requestAnimationFrame(() => { renderFrame = 0; void drawRows(); }); });
  resultViewport.addEventListener('scroll', () => { if (active) { active.resultScrollTop = resultViewport.scrollTop; schedulePersist(active, 700); } if (!resultRenderFrame) resultRenderFrame = requestAnimationFrame(() => { resultRenderFrame = 0; void drawRows(true); }); });
  const resize = new ResizeObserver(() => { if (active?.ready) { void drawRows(); void drawRows(true); if ((active.resultsHeight || '') !== byId('results-panel').style.height) schedulePersist(active, 700); } }); resize.observe(viewport); resize.observe(resultViewport);
  function fitOptionsMenu(control) {
    if (!control.open) return;
    const panel = control.querySelector('.log-menu-panel, .log-action-bar');
    if (panel) panel.style.maxHeight = `${Math.min(620, Math.max(160, window.innerHeight - panel.getBoundingClientRect().top - 12))}px`;
  }
  for (const control of page.querySelectorAll('.log-options')) {
    control.addEventListener('toggle', () => {
      if (control.open) {
        for (const other of page.querySelectorAll('.log-options')) if (other !== control) other.open = false;
        fitOptionsMenu(control);
      }
    });
    control.addEventListener('click', (event) => { if (event.target.closest('.log-menu-panel button')) control.open = false; });
  }
  window.addEventListener('resize', () => { for (const control of page.querySelectorAll('.log-options[open]')) fitOptionsMenu(control); });
  document.addEventListener('pointerdown', (event) => { for (const control of page.querySelectorAll('.log-options[open]')) if (!control.contains(event.target)) control.open = false; });
  page.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && ['f', 'h', 's', 'n'].includes(event.key.toLowerCase())) {
      event.preventDefault(); event.stopPropagation();
      if (event.key.toLowerCase() === 's') void saveFile({ saveAs: event.shiftKey });
      else if (event.key.toLowerCase() === 'n') void newText();
      else openSearchDialog(event.key.toLowerCase() === 'h');
    }
    if (event.key === 'F3') { event.preventDefault(); void locate(event.shiftKey ? -1 : 1); }
  }, true);
  page.addEventListener('dragover', (event) => { if ([...event.dataTransfer.types].includes('Files')) { event.preventDefault(); page.classList.add('log-drag-over'); } });
  page.addEventListener('dragleave', (event) => { if (!page.contains(event.relatedTarget)) page.classList.remove('log-drag-over'); });
  page.addEventListener('drop', async (event) => {
    if (![...event.dataTransfer.types].includes('Files')) return;
    // Handle file drops before the editor can insert their text into the open document.
    event.preventDefault(); event.stopPropagation(); page.classList.remove('log-drag-over');
    const items = [...event.dataTransfer.items].filter(item => item.kind === 'file');
    const handles = items.map(item => typeof item.getAsFileSystemHandle === 'function' ? item.getAsFileSystemHandle().catch(() => null) : Promise.resolve(null));
    const files = items.map(item => item.getAsFile());
    const locations = window.LocalTextFiles && ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)
      ? window.LocalTextFiles.discover(files.filter(Boolean)).catch(() => []) : null;
    const entries = await Promise.all(handles);
    void openFiles(entries.map((entry, i) => entry?.kind === 'file' ? entry : files[i]).filter(Boolean), locations);
  }, true);
  setInterval(() => { if (document.visibilityState === 'visible' && location.hash === '#logs') for (const tab of tabs) if (tab.follow) void refresh(tab); }, 2000);
  window.addEventListener('hashchange', () => { if (location.hash === '#logs') { active?.editor?.view.requestMeasure(); void drawRows(); void drawRows(true); if (active?.follow) void refresh(); } else if (active) void persistTab(active); });
  window.addEventListener('beforeunload', (event) => { if (tabs.some(tab => tab.persistPending || tab.persistError)) { event.preventDefault(); event.returnValue = ''; for (const tab of tabs) if (tab.persistPending) void persistTab(tab); } });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') for (const tab of tabs) if (tab.ready) void persistTab(tab); });
  updateControls();
  async function retrieveAnalysis(tab, name, args, document, signal) {
    if (tab.closed || tab.revision !== document.revision) throw new Error('日志已修改，请停止后重新提问。');
    await ensureEditor(tab);
    if (name === 'log_overview') {
      const result = await captureAnalysis(tab, 'file', 0, { lines: 120, characters: 12000 });
      if (result.revision !== document.revision || signal.aborted) throw new Error('日志版本已变化或分析已停止。');
      return result;
    }
    const doc = tab.editor.view.state.doc; const lines = []; let characters = 0; let limited = false;
    let line = Math.max(1, args.startLine || 1); const end = name === 'read_log' ? Math.min(doc.lines, line + (args.count || 80) - 1) : doc.lines;
    const needle = String(args.query || '').toLowerCase();
    for (; line <= end; line++) {
      if (signal.aborted || tab.closed || tab.revision !== document.revision) throw new Error('日志版本已变化或分析已停止。');
      const row = doc.line(line);
      if (name === 'read_log' || row.text.toLowerCase().includes(needle)) {
        const text = row.text.slice(0, Math.min(2000, 12000 - characters));
        lines.push({ line, text, truncated: text.length < row.length }); characters += text.length;
        limited ||= text.length < row.length;
        if (lines.length >= 120 || characters >= 12000) { limited ||= line < end; line++; break; }
      }
      if (line % 2000 === 0) await new Promise(resolve => setTimeout(resolve, 0));
    }
    return { ...document, lines, limited: limited || (name === 'read_log' && (args.startLine > 1 || end < doc.lines)), nextLine: line <= doc.lines ? line : null };
  }
  async function locateFile(tab, reveal) {
    if (!['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)) throw new Error('请在本机打开网页后定位文件。');
    const api = async (action, body = {}) => {
      const response = await fetch(`/api/local-file-locations/${action}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const result = await response.json(); if (!response.ok) throw new Error(result.error || '文件定位失败'); return result;
    };
    if (tab.locationLookup) await tab.locationLookup;
    if (!tab.location && window.LocalTextFiles) {
      const original = tab.handle?.getFile ? await tab.handle.getFile() : tab.file;
      const [found] = await window.LocalTextFiles.discover([original]).catch(() => []);
      if (tab.closed) return null;
      if (found) { tab.location = found; schedulePersist(tab); }
    }
    if (!tab.location) {
      notice('浏览器不提供绝对路径，请在弹窗中选择一次对应原文件；关联后会记住位置。');
      const { location: selected } = await api('select-file'); if (!selected) return null;
      if (tab.closed) return null;
      const original = tab.handle?.getFile ? await tab.handle.getFile() : tab.file;
      if (selected.name !== original.name || selected.size !== original.size) throw new Error('所选文件与当前原文件不一致，未关联路径。');
      const bytes = new Uint8Array(await new Blob([original.slice(0, 65536), original.slice(Math.max(0, original.size - 65536))]).arrayBuffer());
      const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(byte => byte.toString(16).padStart(2, '0')).join('');
      if (digest !== selected.edgeDigest) throw new Error('所选文件内容与当前原文件不一致，未关联路径。');
      tab.location = { rootPath: selected.rootPath, relativePath: selected.relativePath, kind: 'file' }; schedulePersist(tab);
    }
    return api(reveal ? 'reveal' : 'resolve', tab.location);
  }
  analysisUi = window.TextAnalysis?.init({ getActive: () => active, capture: captureAnalysis, retrieve: retrieveAnalysis, locate: locateFile,
    jump: (tab, line) => { if (active === tab && !tab.closed) tab.editor?.jump(line); },
    persist: tab => schedulePersist(tab, 400), notify: notice });
  void restoreWorkspace();
})();
