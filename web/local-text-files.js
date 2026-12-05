(() => {
  'use strict';
  async function request(action, body, version) {
    const response = await fetch(`/api/local-text-files/${action}`, { method: 'POST',
      headers: version ? { 'content-type': 'application/octet-stream', 'x-file-version': version } : { 'content-type': 'application/json' },
      body: version ? body : JSON.stringify(body || {}), signal: action === 'discover' ? AbortSignal.timeout(5000) : undefined });
    if (!response.ok) {
      const data = await response.json();
      throw Object.assign(new Error(data.error || '本机文本文件操作失败。'), { statusCode: response.status });
    }
    return response;
  }
  function fromRecord(record) {
    return {
      nativeTextFile: { id: record.id, name: record.name }, name: record.name, kind: 'file', location: record.location,
      queryPermission: async () => 'granted', requestPermission: async () => 'granted',
      async getFile() {
        const response = await request('read', { id: record.id });
        const metadata = JSON.parse(decodeURIComponent(response.headers.get('x-file-metadata')));
        const file = new File([await response.blob()], metadata.name, { lastModified: metadata.lastModified });
        this.version = metadata.version;
        Object.defineProperty(file, 'localVersion', { value: metadata.version });
        return file;
      },
      async createWritable() {
        const version = this.version;
        let content;
        let aborted = false;
        return {
          write: async value => { if (aborted) throw new Error('写入已取消。'); content = new Blob([value]); },
          close: async () => {
            if (aborted || !content) throw new Error('写入已取消。');
            const response = await request(`write?id=${encodeURIComponent(record.id)}`, content, version);
            this.version = (await response.json()).version;
          },
          abort: async () => { aborted = true; content = null; },
        };
      },
    };
  }
  window.LocalTextFiles = {
    fromRecord,
    async select() { return (await (await request('select')).json()).files.map(fromRecord); },
    async discover(files) {
      const descriptions = await Promise.all(files.slice(0, 8).map(async file => {
        const bytes = await new Blob([file.slice(0, 65536), file.slice(Math.max(0, file.size - 65536))]).arrayBuffer();
        const digest = await crypto.subtle.digest('SHA-256', bytes);
        return { name: file.name, size: file.size, lastModified: file.lastModified,
          edgeDigest: [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('') };
      }));
      return (await (await request('discover', { files: descriptions })).json()).locations;
    },
  };
})();
