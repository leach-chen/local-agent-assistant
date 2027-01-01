'use strict';

(() => {
  async function request(action, body = {}) {
    if (!['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname)) {
      throw new Error('请在本机打开执行器网页后使用本机目录。');
    }
    const response = await fetch(`/api/local-directories/${action}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const data = await response.json();
    if (!response.ok) {
      const error = new Error(data.error || '本机目录操作失败。');
      error.name = data.name || 'Error';
      throw error;
    }
    return data;
  }

  function encodeBytes(bytes) {
    const chunks = [];
    for (let offset = 0; offset < bytes.length; offset += 0x8000) chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + 0x8000)));
    return btoa(chunks.join(''));
  }

  function fileType(name) {
    const extension = name.split('.').at(-1).toLowerCase();
    return { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', svg: 'image/svg+xml', avif: 'image/avif' }[extension] || '';
  }

  class LocalHandle {
    constructor(root, parts, entry) {
      this.localRoot = root;
      this.parts = [...parts];
      this.name = parts.at(-1) || root.name;
      this.kind = entry.kind;
      this.version = entry.version;
    }
    queryPermission() { return Promise.resolve('granted'); }
    requestPermission() { return Promise.resolve('granted'); }
    input() { return { rootId: this.localRoot.id, parts: [...this.parts] }; }
    async isSameEntry(other) {
      return other?.localRoot?.id === this.localRoot.id && JSON.stringify(this.parts) === JSON.stringify(other.parts);
    }
    async resolve(other) {
      if (other?.localRoot?.id !== this.localRoot.id || !this.parts.every((part, index) => part === other.parts[index])) return null;
      return other.parts.slice(this.parts.length);
    }
    async *entries() {
      const data = await request('list', this.input());
      for (const entry of data.entries) yield [entry.name, new LocalHandle(this.localRoot, [...this.parts, entry.name], entry)];
    }
    async child(name, kind, options = {}) {
      const parts = [...this.parts, name];
      const entry = await request('stat', { rootId: this.localRoot.id, parts, kind, create: options.create === true });
      return new LocalHandle(this.localRoot, parts, entry);
    }
    getFileHandle(name, options) { return this.child(name, 'file', options); }
    getDirectoryHandle(name, options) { return this.child(name, 'directory', options); }
    async pasteFile(file, name) {
      if (file.size > 30 * 1024 * 1024) throw new Error('单个文件不能超过 30 MB。');
      const data = encodeBytes(new Uint8Array(await file.arrayBuffer()));
      return request('paste', { ...this.input(), name, data });
    }
    async getFile() {
      const data = await request('read', this.input());
      this.version = data.version;
      const bytes = Uint8Array.from(atob(data.data), (character) => character.charCodeAt(0));
      const file = new File([bytes], this.name, { lastModified: data.lastModified, type: fileType(this.name) });
      Object.defineProperty(file, 'localVersion', { value: data.version });
      return file;
    }
    async createWritable() {
      const version = this.version;
      let bytes = null;
      let aborted = false;
      return {
        write: async (value) => {
          if (aborted) throw new Error('写入已取消。');
          bytes = new Uint8Array(await new Blob([value]).arrayBuffer());
        },
        close: async () => {
          if (aborted || !bytes) throw new Error('写入已取消。');
          const result = await request('write', { ...this.input(), version, data: encodeBytes(bytes) });
          this.version = result.version;
        },
        abort: async () => { aborted = true; bytes = null; },
      };
    }
    async move(destination, name = this.name, expectedFile = null) {
      const parts = [...destination.parts, name];
      const entry = await request('move', {
        ...this.input(), targetRootId: destination.localRoot.id, targetParts: destination.parts,
        name, version: expectedFile?.localVersion || this.version,
      });
      return new LocalHandle(destination.localRoot, parts, entry);
    }
    async remove(expectedFile = null, { recursive = false } = {}) {
      await request('remove', { ...this.input(), version: expectedFile?.localVersion || this.version, recursive });
    }
    async removeEntry(name, options = {}) {
      const parts = [...this.parts, name];
      const entry = await request('stat', { rootId: this.localRoot.id, parts });
      await request('remove', { rootId: this.localRoot.id, parts, version: entry.version, recursive: options.recursive === true });
    }
  }

  function fromRoot(root, parts = []) {
    return new LocalHandle(root, parts, { kind: 'directory' });
  }
  window.localDirectoryHandles = { request, fromRoot };
})();
