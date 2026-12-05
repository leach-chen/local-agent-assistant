'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { appPaths } = require('./app-paths');

const API_ROOT = 'https://api.dingtalk.com';
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_TOTAL_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_IMAGES_PER_MESSAGE = 4;
const MAX_MEDIA_BYTES = 20 * 1024 * 1024;
const MEDIA_MIMES = new Map([
  ['mp3', 'audio/mpeg'], ['ogg', 'audio/ogg'], ['amr', 'audio/amr'], ['wav', 'audio/wav'],
  ['m4a', 'audio/mp4'], ['mp4', 'video/mp4'], ['mov', 'video/quicktime'], ['webm', 'video/webm'],
]);

function safeMediaFilename(value) {
  return String(value || '').split(/[\\/]/).pop().replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 180);
}

function normalizeMediaType(value) {
  const mime = String(value || '').split(';')[0].trim().toLowerCase();
  return /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(mime) ? mime : 'application/octet-stream';
}
const MIME_EXTENSIONS = new Map([
  ['image/jpeg', 'jpg'], ['image/png', 'png'], ['image/gif', 'gif'],
  ['image/webp', 'webp'], ['image/bmp', 'bmp'],
]);

async function readDingTalkError(response) {
  let text = '';
  try { text = (await response.text()).slice(0, 2048); } catch {}
  if (!text) return '';
  try {
    const body = JSON.parse(text);
    const code = body.code || body.Code || body.errorCode || '';
    const message = body.message || body.Message || body.error_description || body.error || '';
    const requestId = body.requestId || body.RequestId || '';
    return [message, code && `code=${code}`, requestId && `requestId=${requestId}`].filter(Boolean).join(' ');
  } catch {
    return text.replace(/[\r\n\t]+/g, ' ').slice(0, 240);
  }
}

class DingTalkMediaStore {
  constructor(directory, { fetchImpl = globalThis.fetch, now = () => Date.now() } = {}) {
    this.directory = path.join(appPaths(directory).data, 'message-media');
    this.fetch = fetchImpl;
    this.now = now;
    this.accessToken = '';
    this.accessTokenClientId = '';
    this.accessTokenExpiresAt = 0;
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
  }

  async getAccessToken(clientId, clientSecret) {
    if (this.accessToken && this.accessTokenClientId === clientId && this.accessTokenExpiresAt > this.now() + 60_000) return this.accessToken;
    const response = await this.fetch(`${API_ROOT}/v1.0/oauth2/accessToken`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ appKey: clientId, appSecret: clientSecret }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      const detail = await readDingTalkError(response);
      throw new Error(`获取钉钉媒体访问令牌失败 (HTTP ${response.status})${detail ? `：${detail}` : ''}`);
    }
    const result = await response.json();
    if (typeof result.accessToken !== 'string' || !result.accessToken) throw new Error('钉钉媒体访问令牌响应无效');
    this.accessToken = result.accessToken;
    this.accessTokenClientId = clientId;
    this.accessTokenExpiresAt = this.now() + Math.max(60, Number(result.expireIn) || 7200) * 1000;
    return this.accessToken;
  }

  async resolveDownloadUrl(downloadCode, robotCode, accessToken) {
    const response = await this.fetch(`${API_ROOT}/v1.0/robot/messageFiles/download`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-acs-dingtalk-access-token': accessToken,
      },
      body: JSON.stringify({ downloadCode, robotCode }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      const detail = await readDingTalkError(response);
      throw new Error(`获取钉钉附件下载地址失败 (HTTP ${response.status})${detail ? `：${detail}` : ''}`);
    }
    const result = await response.json();
    let url;
    try { url = new URL(result.downloadUrl); } catch { throw new Error('钉钉附件下载地址无效'); }
    if (url.protocol !== 'https:' || url.username || url.password) throw new Error('钉钉附件下载地址不安全');
    return url;
  }

  async downloadImage({ downloadCode, fallbackDownloadCode = '', robotCode, fallbackRobotCode = '', clientId, clientSecret }) {
    if (!downloadCode || !robotCode) throw new Error('图片消息缺少下载凭证');
    const accessToken = await this.getAccessToken(clientId, clientSecret);
    let downloadUrl;
    let lastError;
    for (const code of new Set([downloadCode, fallbackDownloadCode].filter(Boolean))) {
      for (const robot of new Set([robotCode, fallbackRobotCode].filter(Boolean))) {
        try {
          downloadUrl = await this.resolveDownloadUrl(code, robot, accessToken);
          break;
        } catch (error) {
          lastError = error;
        }
      }
      if (downloadUrl) break;
    }
    if (!downloadUrl) throw lastError;
    const response = await this.fetch(downloadUrl, { signal: AbortSignal.timeout(20_000), redirect: 'error' });
    if (!response.ok) {
      const detail = await readDingTalkError(response);
      throw new Error(`下载钉钉图片失败 (HTTP ${response.status})${detail ? `：${detail}` : ''}`);
    }
    const mimeType = String(response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    const extension = MIME_EXTENSIONS.get(mimeType);
    if (!extension) throw new Error(`不支持的图片类型：${mimeType || '未知'}`);
    const declaredLength = Number(response.headers.get('content-length')) || 0;
    if (declaredLength > MAX_IMAGE_BYTES) throw new Error('图片超过 20 MB 接收上限');
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > MAX_IMAGE_BYTES) throw new Error('图片超过 20 MB 接收上限');
      chunks.push(chunk);
    }
    const bytes = Buffer.concat(chunks, size);
    if (!bytes.length) throw new Error('图片为空');
    const id = randomUUID();
    const filename = `${id}.${extension}`;
    const filePath = path.join(this.directory, filename);
    fs.writeFileSync(filePath, bytes, { flag: 'wx', mode: 0o600 });
    return { id, filename, mimeType, size: bytes.length, path: filePath };
  }

  async downloadImages(images, credentials) {
    const results = [];
    let totalBytes = 0;
    for (const image of images.slice(0, MAX_IMAGES_PER_MESSAGE)) {
      try {
        const downloaded = await this.downloadImage({ ...image, ...credentials });
        if (totalBytes + downloaded.size > MAX_TOTAL_IMAGE_BYTES) {
          fs.unlinkSync(downloaded.path);
          throw new Error('单条消息图片总大小超过 20 MB 接收上限');
        }
        totalBytes += downloaded.size;
        results.push(downloaded);
      } catch (error) {
        results.push({ error: error.message || '图片下载失败' });
      }
    }
    return results;
  }

  saveTransferredImage({ filename, mimeType, dataBase64 }) {
    const extension = MIME_EXTENSIONS.get(String(mimeType || '').toLowerCase());
    if (!extension || typeof dataBase64 !== 'string' || dataBase64.length > Math.ceil(MAX_IMAGE_BYTES * 4 / 3) + 8) {
      throw new Error('中央服务传来的图片数据无效');
    }
    const bytes = Buffer.from(dataBase64, 'base64');
    if (!bytes.length || bytes.length > MAX_IMAGE_BYTES) throw new Error('图片超过 20 MB 接收上限');
    const id = randomUUID();
    const safeOriginalName = typeof filename === 'string' ? path.basename(filename).replace(/[^\w.-]/g, '_').slice(0, 100) : '';
    const storedName = `${id}.${extension}`;
    const filePath = path.join(this.directory, storedName);
    fs.writeFileSync(filePath, bytes, { flag: 'wx', mode: 0o600 });
    return { id, filename: safeOriginalName || storedName, mimeType, size: bytes.length, path: filePath };
  }

  saveMedia({ kind, filename, mimeType, duration, transcription, bytes }) {
    if (!['audio', 'file', 'video'].includes(kind)) throw new Error('附件类型无效');
    if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > MAX_MEDIA_BYTES) throw new Error('附件为空或超过 20 MB 接收上限');
    const id = randomUUID();
    const safeFilename = safeMediaFilename(filename) || `${kind}.bin`;
    const extension = path.extname(safeFilename).toLowerCase();
    const storedName = `${id}.data${/^\.[a-z0-9]{1,10}$/.test(extension) ? extension : '.bin'}`;
    const filePath = path.join(this.directory, storedName);
    const item = {
      id, kind, filename: safeFilename, mimeType: normalizeMediaType(mimeType), size: bytes.length,
      duration: Math.max(0, Number(duration) || 0),
      ...(transcription ? { transcription: String(transcription).slice(0, 20000) } : {}),
    };
    fs.writeFileSync(filePath, bytes, { flag: 'wx', mode: 0o600 });
    try {
      fs.writeFileSync(path.join(this.directory, `${id}.json`), JSON.stringify({ ...item, storedName }), { flag: 'wx', mode: 0o600 });
    } catch (error) {
      fs.unlinkSync(filePath);
      throw error;
    }
    return { ...item, path: filePath };
  }

  async downloadAttachments(items, credentials, { maxTotalBytes = MAX_MEDIA_BYTES } = {}) {
    const results = [];
    let totalBytes = 0;
    for (const item of items.slice(0, 4)) {
      try {
        if (!item.downloadCode || !item.robotCode) throw new Error('附件消息缺少下载凭证');
        const accessToken = await this.getAccessToken(credentials.clientId, credentials.clientSecret);
        let downloadUrl;
        let lastError;
        for (const robotCode of new Set([item.robotCode, item.fallbackRobotCode].filter(Boolean))) {
          try { downloadUrl = await this.resolveDownloadUrl(item.downloadCode, robotCode, accessToken); break; }
          catch (error) { lastError = error; }
        }
        if (!downloadUrl) throw lastError;
        const response = await this.fetch(downloadUrl, { signal: AbortSignal.timeout(60_000), redirect: 'error' });
        if (!response.ok) throw new Error(`下载钉钉附件失败 (HTTP ${response.status})`);
        const limit = Math.min(MAX_MEDIA_BYTES, Math.max(0, maxTotalBytes - totalBytes));
        if (Number(response.headers.get('content-length')) > limit) {
          await response.body?.cancel();
          throw new Error('单条消息附件总大小超过 20 MB 接收上限');
        }
        const chunks = [];
        let size = 0;
        for await (const chunk of response.body) {
          size += chunk.length;
          if (size > limit) throw new Error('单条消息附件总大小超过 20 MB 接收上限');
          chunks.push(chunk);
        }
        const mediaType = String(item.mediaType || '').toLowerCase().replace(/^\./, '');
        let mimeType = normalizeMediaType(response.headers.get('content-type') || item.mimeType);
        let filename = safeMediaFilename(item.filename);
        if (mimeType === 'application/octet-stream') {
          mimeType = MEDIA_MIMES.get(path.extname(filename).slice(1).toLowerCase()) || MEDIA_MIMES.get(mediaType) || mimeType;
        }
        if (!filename) {
          const extension = [...MEDIA_MIMES].find(([, mime]) => mime === mimeType)?.[0]
            || (/^[a-z0-9]{1,10}$/.test(mediaType) ? mediaType : 'bin');
          filename = `${item.kind === 'audio' ? '语音' : item.kind === 'video' ? '视频' : '文件'}.${extension}`;
        }
        const downloaded = this.saveMedia({ ...item, filename, mimeType, bytes: Buffer.concat(chunks, size) });
        totalBytes += downloaded.size;
        results.push(downloaded);
      } catch (error) {
        results.push({ kind: item.kind, filename: safeMediaFilename(item.filename), transcription: item.transcription || '', error: error.message || '附件下载失败' });
      }
    }
    return results;
  }

  saveTransferredAttachment(item) {
    if (typeof item.dataBase64 !== 'string' || item.dataBase64.length > Math.ceil(MAX_MEDIA_BYTES * 4 / 3) + 8) throw new Error('中央服务传来的附件数据无效');
    return this.saveMedia({ ...item, bytes: Buffer.from(item.dataBase64, 'base64') });
  }

  read(id) {
    if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
    const metadataPath = path.join(this.directory, `${id}.json`);
    if (fs.existsSync(metadataPath)) {
      try {
        const item = JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
        if (item.id !== id || !['audio', 'file', 'video'].includes(item.kind)
          || !new RegExp(`^${id}\\.data\\.[a-z0-9]{1,10}$`, 'i').test(item.storedName)) return null;
        const filePath = path.join(this.directory, item.storedName);
        if (!fs.existsSync(filePath)) return null;
        return { ...item, mimeType: normalizeMediaType(item.mimeType), filename: safeMediaFilename(item.filename), path: filePath };
      } catch { return null; }
    }
    const filename = fs.readdirSync(this.directory).find((name) => name.startsWith(`${id}.`));
    if (!filename) return null;
    const extension = path.extname(filename).slice(1);
    const mimeType = [...MIME_EXTENSIONS.entries()].find(([, ext]) => ext === extension)?.[0];
    if (!mimeType) return null;
    return { path: path.join(this.directory, filename), mimeType };
  }

  prune(retainedIds) {
    const retained = new Set(retainedIds);
    let removed = 0;
    for (const filename of fs.readdirSync(this.directory)) {
      const id = filename.slice(0, 36);
      if (!retained.has(id)) {
        fs.unlinkSync(path.join(this.directory, filename));
        removed += 1;
      }
    }
    return removed;
  }
}

module.exports = { DingTalkMediaStore, MAX_IMAGE_BYTES, MAX_IMAGES_PER_MESSAGE, MAX_TOTAL_IMAGE_BYTES, MAX_MEDIA_BYTES };
