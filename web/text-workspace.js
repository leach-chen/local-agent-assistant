(() => {
  'use strict';
  let database;

  function open() {
    if (database) return database;
    database = new Promise((resolve, reject) => {
      const request = indexedDB.open('local-agent-assistant-text-workspace-v1', 1);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains('documents')) request.result.createObjectStore('documents', { keyPath: 'id' });
        if (!request.result.objectStoreNames.contains('meta')) request.result.createObjectStore('meta');
      };
      request.onsuccess = () => {
        request.result.onversionchange = () => { request.result.close(); database = null; };
        try { void navigator.storage?.persist?.(); } catch {}
        resolve(request.result);
      };
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error('请关闭旧版文本工具页面后重试。'));
    }).catch(error => { database = null; throw error; });
    return database;
  }

  async function transaction(storeName, mode, action) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, mode); const store = tx.objectStore(storeName); let result;
      const request = action(store);
      if (request) request.onsuccess = () => { result = request.result; };
      tx.oncomplete = () => resolve(result);
      tx.onerror = tx.onabort = () => reject(tx.error || new Error('草稿暂存失败'));
    });
  }

  async function serverRequest(path, options = {}) {
    const response = await fetch(path, { ...options, headers: { 'content-type': 'application/json', ...(options.headers || {}) } });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || '文本工作区保存失败');
    return data;
  }

  function metadata(record) {
    const { blob, savedBlob, handle, nativeTextFile, ai, location, ...state } = record || {};
    return { id: record?.id, name: record?.name, location: location || {}, ai: ai || null, state };
  }

  function browserCacheRecord(record) {
    if (!record?.location?.rootPath || record.dirty) return record;
    const cached = { ...record };
    delete cached.blob;
    delete cached.savedBlob;
    return cached;
  }

  async function loadLocal() {
    const documents = await transaction('documents', 'readonly', store => store.getAll());
    const session = await transaction('meta', 'readonly', store => store.get('session'));
    return { documents, session: session || {} };
  }

  window.TextWorkspace = {
    async load() {
      const local = await loadLocal().catch(() => ({ documents: [], session: {} }));
      let remote;
      try { remote = await serverRequest('/api/text-workspace'); } catch { remote = null; }
      if (!remote) return local;
      const localById = new Map(local.documents.map(document => [document.id, document]));
      const remoteIds = new Set(remote.documents.map(document => document.id));
      const documents = remote.documents.map(document => ({ ...localById.get(document.id), ...document,
        ...(localById.has(document.id) ? { blob: localById.get(document.id).blob, savedBlob: localById.get(document.id).savedBlob,
          handle: localById.get(document.id).handle, nativeTextFile: localById.get(document.id).nativeTextFile } : {}) }));
      // Migrate old browser-only records once. File content stays in the browser
      // cache, while the durable database receives only metadata and AI state.
      for (const document of local.documents.filter(item => !remoteIds.has(item.id) && item.location?.rootPath)) {
        try { await serverRequest('/api/text-workspace', { method: 'POST', body: JSON.stringify(metadata(document)) }); documents.push(document); } catch {}
      }
      return { documents, session: Object.keys(remote.session || {}).length ? remote.session : local.session };
    },
    async put(record) {
      await transaction('documents', 'readwrite', store => store.put(browserCacheRecord(record)));
      try { await serverRequest('/api/text-workspace', { method: 'POST', body: JSON.stringify(metadata(record)) }); } catch {}
    },
    async remove(id) {
      // Delete the durable record first. If the service is unavailable, keep
      // the browser cache so a later retry does not resurrect a closed file.
      await serverRequest(`/api/text-workspace/${encodeURIComponent(id)}`, { method: 'DELETE' });
      await transaction('documents', 'readwrite', store => store.delete(id));
    },
    async session(value) {
      await transaction('meta', 'readwrite', store => store.put(value, 'session'));
      try { await serverRequest('/api/text-workspace/session', { method: 'PUT', body: JSON.stringify(value || {}) }); } catch {}
    },
  };
})();
