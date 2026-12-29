'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { appPaths } = require('./app-paths');

const MAX_ATTACHMENT_MB = 50;
const MAX_ATTACHMENT_BYTES = MAX_ATTACHMENT_MB * 1024 * 1024;
const MAX_ATTACHMENTS_PER_MESSAGE = 20;
const MAX_TOTAL_ATTACHMENT_BYTES = MAX_ATTACHMENT_BYTES;
const ATTACHMENT_SIZE_ERROR = `单个附件不能超过 ${MAX_ATTACHMENT_MB} MB`;
const ATTACHMENT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const BLOCKED_EXTENSIONS = new Set([
  '.app', '.apk', '.bat', '.cmd', '.com', '.dmg', '.exe', '.ipa', '.jar',
  '.msi', '.pkg', '.ps1', '.scr', '.vbs',
]);
const PREVIEWABLE_IMAGES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/bmp']);
const MIME_EXTENSIONS = new Map([
  ['image/jpeg', '.jpg'], ['image/png', '.png'], ['image/gif', '.gif'],
  ['image/webp', '.webp'], ['image/bmp', '.bmp'],
]);
const METADATA_FILENAME = /^[0-9a-f-]{36}\.json$/i;
const PREVIEW_MIME_TYPES = new Map([
  ['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.gif', 'image/gif'], ['.webp', 'image/webp'], ['.bmp', 'image/bmp'], ['.svg', 'image/svg+xml'], ['.avif', 'image/avif'],
  ['.mp4', 'video/mp4'], ['.webm', 'video/webm'], ['.mov', 'video/quicktime'], ['.m4v', 'video/mp4'], ['.ogv', 'video/ogg'], ['.avi', 'video/x-msvideo'],
]);
const TEXT_PREVIEW_EXTENSIONS = new Set(['.txt', '.md', '.markdown', '.log', '.csv', '.tsv', '.json', '.jsonl', '.xml', '.yaml', '.yml', '.toml', '.ini', '.conf', '.cfg', '.properties', '.html', '.htm', '.css', '.scss', '.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.py', '.java', '.kt', '.swift', '.go', '.rs', '.c', '.cpp', '.h', '.cs', '.sh', '.sql', '.vue', '.svelte']);
const BINARY_EXTENSIONS = new Set(['.zip', '.rar', '.7z', '.gz', '.tar', '.bz2', '.xz', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.bin', '.dat', '.db', '.sqlite']);

function attachmentPreviewType(attachment) {
  const extension = path.extname(attachment.filename || '').toLowerCase();
  if (BINARY_EXTENSIONS.has(extension)) return null;
  if (['.md', '.markdown'].includes(extension) || attachment.mimeType === 'text/markdown') return 'text/markdown';
  const inferred = PREVIEW_MIME_TYPES.get(extension);
  if (inferred) return inferred;
  if (/^(?:image|video)\/[a-z\d.+-]+$/i.test(attachment.mimeType)) return attachment.mimeType;
  if (extension === '.pdf' || attachment.mimeType === 'application/pdf') return 'application/pdf';
  return TEXT_PREVIEW_EXTENSIONS.has(extension) || attachment.mimeType?.startsWith('text/') || ['application/json', 'application/xml'].includes(attachment.mimeType) ? 'text/plain' : null;
}

function validateChatId(chatId) {
  if (!/^[A-Za-z0-9_-]{16,80}$/.test(chatId)) throw new Error('对话标识无效');
  return chatId;
}

function normalizeFilename(value) {
  const filename = path.basename(typeof value === 'string' ? value : '')
    .replace(/[\0-\x1f\x7f]/g, '')
    .trim()
    .slice(0, 180);
  if (!filename) throw new Error('附件名称无效');
  const extension = path.extname(filename).toLowerCase();
  if (BLOCKED_EXTENSIONS.has(extension)) throw new Error(`不支持上传 ${extension} 类型的可执行文件`);
  return filename;
}

function normalizeMimeType(value) {
  const mimeType = String(value || 'application/octet-stream').split(';')[0].trim().toLowerCase();
  return /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(mimeType)
    ? mimeType
    : 'application/octet-stream';
}

function storedExtension(filename, mimeType) {
  if (MIME_EXTENSIONS.has(mimeType)) return MIME_EXTENSIONS.get(mimeType);
  const extension = path.extname(filename).toLowerCase();
  return /^\.[a-z0-9]{1,10}$/.test(extension) ? extension : '.bin';
}

class AssistantAttachmentStore {
  constructor(directory, { now = () => Date.now() } = {}) {
    this.directory = path.join(appPaths(directory).data, 'assistant-attachments');
    this.now = now;
    this.items = new Map();
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    this.load();
  }

  load() {
    for (const filename of fs.readdirSync(this.directory)) {
      if (!METADATA_FILENAME.test(filename)) continue;
      const metadataPath = path.join(this.directory, filename);
      let item;
      try {
        item = JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
        const filePath = path.join(this.directory, item.storedName);
        if (!/^[0-9a-f-]{36}$/i.test(item.id)
          || !/^[A-Za-z0-9_-]{16,80}$/.test(item.chatId)
          || path.basename(item.storedName) !== item.storedName
          || !fs.existsSync(filePath)
          || this.now() - Number(item.createdAt) > ATTACHMENT_TTL_MS) {
          throw new Error('expired');
        }
        this.items.set(item.id, { ...item, path: filePath });
      } catch {
        if (item && path.basename(String(item.storedName || '')) === item.storedName) {
          try { fs.unlinkSync(path.join(this.directory, item.storedName)); } catch {}
        }
        try { fs.unlinkSync(metadataPath); } catch {}
      }
    }
    const referenced = new Set([...this.items.values()].map((item) => item.storedName));
    for (const filename of fs.readdirSync(this.directory)) {
      if (METADATA_FILENAME.test(filename) || referenced.has(filename)) continue;
      if (!/^[0-9a-f-]{36}(?:\.data)?(?:\.[a-z0-9]{1,10})?$/i.test(filename)) continue;
      try { fs.unlinkSync(path.join(this.directory, filename)); } catch {}
    }
    this.prune();
  }

  publicItem(item) {
    return {
      id: item.id,
      filename: item.filename,
      mimeType: item.mimeType,
      size: item.size,
      previewable: PREVIEWABLE_IMAGES.has(item.mimeType),
    };
  }

  save({ chatId, filename, mimeType, bytes }) {
    validateChatId(chatId);
    const safeFilename = normalizeFilename(filename);
    const safeMimeType = normalizeMimeType(mimeType);
    if (!Buffer.isBuffer(bytes) || !bytes.length) throw new Error('附件内容为空');
    if (bytes.length > MAX_ATTACHMENT_BYTES) throw new Error(ATTACHMENT_SIZE_ERROR);
    this.prune();
    const id = randomUUID();
    const storedName = `${id}.data${storedExtension(safeFilename, safeMimeType)}`;
    const filePath = path.join(this.directory, storedName);
    const item = {
      id,
      chatId,
      filename: safeFilename,
      mimeType: safeMimeType,
      size: bytes.length,
      storedName,
      createdAt: this.now(),
      path: filePath,
    };
    fs.writeFileSync(filePath, bytes, { flag: 'wx', mode: 0o600 });
    try {
      fs.writeFileSync(path.join(this.directory, `${id}.json`), `${JSON.stringify({ ...item, path: undefined })}\n`, {
        flag: 'wx',
        mode: 0o600,
      });
    } catch (error) {
      try { fs.unlinkSync(filePath); } catch {}
      throw error;
    }
    this.items.set(id, item);
    return this.publicItem(item);
  }

  read(id) {
    if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
    const item = this.items.get(id);
    if (!item || !fs.existsSync(item.path)) return null;
    return item;
  }

  resolveMany(ids, chatId) {
    validateChatId(chatId);
    if (!Array.isArray(ids)) throw new Error('附件列表格式无效');
    const uniqueIds = [...new Set(ids)];
    if (uniqueIds.length > MAX_ATTACHMENTS_PER_MESSAGE) throw new Error(`每条消息最多添加 ${MAX_ATTACHMENTS_PER_MESSAGE} 个附件`);
    let totalBytes = 0;
    const items = uniqueIds.map((id) => {
      const item = this.read(String(id || ''));
      if (!item || item.chatId !== chatId) throw new Error('附件不存在、已过期或不属于当前对话');
      totalBytes += item.size;
      return item;
    });
    if (totalBytes > MAX_TOTAL_ATTACHMENT_BYTES) throw new Error(`单条消息附件总大小不能超过 ${MAX_ATTACHMENT_MB} MB`);
    return items;
  }

  remove(id, chatId) {
    const item = this.read(id);
    if (!item || item.chatId !== validateChatId(chatId)) return false;
    this.removeItem(item);
    return true;
  }

  removeChat(chatId) {
    validateChatId(chatId);
    let removed = 0;
    for (const item of [...this.items.values()]) {
      if (item.chatId !== chatId) continue;
      this.removeItem(item);
      removed += 1;
    }
    return removed;
  }

  removeItem(item) {
    this.items.delete(item.id);
    try { fs.unlinkSync(item.path); } catch {}
    try { fs.unlinkSync(path.join(this.directory, `${item.id}.json`)); } catch {}
  }

  prune() {
    let removed = 0;
    for (const item of [...this.items.values()]) {
      if (this.now() - item.createdAt <= ATTACHMENT_TTL_MS && fs.existsSync(item.path)) continue;
      this.removeItem(item);
      removed += 1;
    }
    return removed;
  }
}

module.exports = {
  AssistantAttachmentStore,
  ATTACHMENT_SIZE_ERROR,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_TOTAL_ATTACHMENT_BYTES,
  PREVIEWABLE_IMAGES,
  validateChatId,
  attachmentPreviewType,
};
