(() => {
  'use strict';
  let database;
  function open() {
    if (database) return database;
    database = new Promise((resolve, reject) => {
      const request = indexedDB.open('local-agent-assistant-text-workspace-v1', 1);
      request.onupgradeneeded = () => { request.result.createObjectStore('documents', { keyPath: 'id' }); request.result.createObjectStore('meta'); };
      request.onsuccess = () => { request.result.onversionchange = () => { request.result.close(); database = null; }; resolve(request.result); };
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
  window.TextWorkspace = {
    async load() {
      const documents = await transaction('documents', 'readonly', store => store.getAll());
      const session = await transaction('meta', 'readonly', store => store.get('session'));
      return { documents, session: session || {} };
    },
    put(record) { return transaction('documents', 'readwrite', store => store.put(record)); },
    remove(id) { return transaction('documents', 'readwrite', store => store.delete(id)); },
    session(value) { return transaction('meta', 'readwrite', store => store.put(value, 'session')); },
  };
})();
