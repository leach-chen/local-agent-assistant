'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { appPaths } = require('./app-paths');
const { validateChatId } = require('./assistant-attachments');
const { previewableMimeType } = require('./output-files');

const GENERATED_FILE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const METADATA_FILENAME = /^[0-9a-f-]{36}\.json$/i;

class AssistantGeneratedFileStore {
  constructor(directory, { now = () => Date.now(), getMarkdownDocument = () => null } = {}) {
    this.directory = path.join(appPaths(directory).data, 'assistant-generated-files');
    this.now = now;
    this.getMarkdownDocument = getMarkdownDocument;
    this.items = new Map();
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    this.load();
  }

  load() {
    for (const filename of fs.readdirSync(this.directory)) {
      if (!METADATA_FILENAME.test(filename)) continue;
      const metadataPath = path.join(this.directory, filename);
      try {
        const item = JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
        if (!/^[0-9a-f-]{36}$/i.test(item.id)
          || !/^[A-Za-z0-9_-]{16,80}$/.test(item.chatId)
          || this.now() - Number(item.createdAt) > GENERATED_FILE_TTL_MS) throw new Error('invalid');
        if (item.sourceType === 'markdown-document') {
          if (!/^[0-9a-f-]{36}$/i.test(item.sourceId) || !this.getMarkdownDocument(item.sourceId)) throw new Error('invalid');
          this.items.set(item.id, item);
        } else {
          const stat = fs.statSync(item.path);
          if (!path.isAbsolute(item.path) || !stat.isFile()) throw new Error('invalid');
          this.items.set(item.id, { ...item, size: stat.size, modifiedAt: stat.mtimeMs });
        }
      } catch {
        try { fs.unlinkSync(metadataPath); } catch {}
      }
    }
    this.prune();
  }

  publicItem(item) {
    return {
      id: item.id,
      filename: item.filename,
      mimeType: item.mimeType,
      size: item.size,
      path: item.path,
      previewable: previewableMimeType(item.mimeType),
      sourceType: item.sourceType || 'file',
    };
  }

  register(chatId, file) {
    validateChatId(chatId);
    const filePath = fs.realpathSync(file.path);
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) throw new Error('生成文件不存在');
    const item = {
      id: randomUUID(),
      chatId,
      path: filePath,
      filename: path.basename(filePath).slice(0, 180),
      mimeType: file.mimeType || 'application/octet-stream',
      size: stat.size,
      modifiedAt: stat.mtimeMs,
      createdAt: this.now(),
    };
    fs.writeFileSync(path.join(this.directory, `${item.id}.json`), `${JSON.stringify(item)}\n`, {
      flag: 'wx', mode: 0o600,
    });
    this.items.set(item.id, item);
    this.prune();
    return this.publicItem(item);
  }

  registerMarkdownDocument(chatId, document) {
    validateChatId(chatId);
    if (!document || !/^[0-9a-f-]{36}$/i.test(document.id)) throw new Error('MD文档不存在');
    const safeTitle = String(document.title || '未命名文档').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(0, 170);
    const item = {
      id: randomUUID(),
      chatId,
      sourceType: 'markdown-document',
      sourceId: document.id,
      path: `本地文档库 / ${safeTitle}.md`,
      filename: `${safeTitle}.md`,
      mimeType: 'text/markdown',
      size: Buffer.byteLength(String(document.content || '')),
      modifiedAt: Date.parse(document.updatedAt) || this.now(),
      createdAt: this.now(),
    };
    fs.writeFileSync(path.join(this.directory, `${item.id}.json`), `${JSON.stringify(item)}\n`, {
      flag: 'wx', mode: 0o600,
    });
    this.items.set(item.id, item);
    this.prune();
    return this.publicItem(item);
  }

  read(id, chatId) {
    if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
    const item = this.items.get(id);
    if (!item || item.chatId !== validateChatId(chatId)) return null;
    if (item.sourceType === 'markdown-document') {
      const document = this.getMarkdownDocument(item.sourceId);
      if (!document) return null;
      const content = String(document.content || '');
      return {
        ...item,
        content,
        size: Buffer.byteLength(content),
        modifiedAt: Date.parse(document.updatedAt) || item.modifiedAt,
      };
    }
    let stat;
    try { stat = fs.statSync(item.path); } catch { return null; }
    if (!stat.isFile()) return null;
    return { ...item, size: stat.size, modifiedAt: stat.mtimeMs };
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
    try { fs.unlinkSync(path.join(this.directory, `${item.id}.json`)); } catch {}
  }

  prune() {
    let removed = 0;
    for (const item of [...this.items.values()]) {
      const sourceExists = item.sourceType === 'markdown-document'
        ? Boolean(this.getMarkdownDocument(item.sourceId))
        : fs.existsSync(item.path);
      if (this.now() - item.createdAt <= GENERATED_FILE_TTL_MS && sourceExists) continue;
      this.removeItem(item);
      removed += 1;
    }
    return removed;
  }
}

module.exports = { AssistantGeneratedFileStore, GENERATED_FILE_TTL_MS };
