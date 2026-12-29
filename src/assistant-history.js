'use strict';

const { createHash } = require('node:crypto');

const CHAT_FIELDS = ['title', 'projectId', 'assistantTarget', 'draft', 'skillIds', 'createdAt', 'updatedAt', 'pendingResponse', 'followupSubmission'];
const invalid = message => Object.assign(new Error(message), { statusCode: 400 });
function chatId(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{16,80}$/.test(value)) throw invalid('对话标识无效');
  return value;
}

class AssistantHistory {
  constructor(db, profile) {
    if (!['client', 'central'].includes(profile)) throw invalid('会话存储类型无效');
    this.db = db; this.profile = profile;
  }

  row(id) { return this.db.prepare('SELECT * FROM assistant_chats WHERE profile = ? AND id = ?').get(this.profile, chatId(id)); }

  saveChat(id, changes = {}, importOnly = false) {
    const row = this.row(id);
    if (row?.deleted_at) throw Object.assign(new Error('该会话已删除，请新建会话'), { statusCode: 410 });
    if (row && importOnly) return JSON.parse(row.value);
    const now = new Date().toISOString();
    const value = row ? JSON.parse(row.value) : { id, title: '新对话', projectId: '', assistantTarget: 'project', draft: '', skillIds: [], createdAt: now, updatedAt: now };
    for (const key of CHAT_FIELDS) {
      if (!Object.hasOwn(changes, key)) continue;
      const item = changes[key];
      if (['pendingResponse', 'followupSubmission'].includes(key)) {
        if (item == null) delete value[key]; else if (typeof item === 'object' && !Array.isArray(item)) value[key] = item;
      } else if (key === 'skillIds') {
        if (!Array.isArray(item) || item.length > 10 || item.some(id => typeof id !== 'string')) throw invalid('会话 Skill 配置无效');
        value[key] = item;
      } else {
        if (typeof item !== 'string' || item.length > (key === 'draft' ? 8000 : key === 'title' ? 120 : 200)) throw invalid('会话信息无效');
        value[key] = item;
      }
    }
    if (Buffer.byteLength(JSON.stringify(value)) > 3 * 1024 * 1024) throw invalid('会话进度数据过大');
    if (row && JSON.parse(row.value).projectId !== value.projectId) {
      require('./workbench-issues').detachIssueChat(this.db, this.profile, id);
      this.db.prepare('DELETE FROM robot_development WHERE profile=? AND id=?').run(this.profile, 'task:' + id);
    }
    this.db.prepare(`INSERT INTO assistant_chats(profile,id,value,updated_at) VALUES(?,?,?,?)
      ON CONFLICT(profile,id) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`).run(this.profile, id, JSON.stringify(value), value.updatedAt || now);
    return value;
  }

  list() {
    return this.db.prepare(`SELECT c.value, (SELECT COUNT(*) FROM assistant_chat_messages m WHERE m.profile=c.profile AND m.chat_id=c.id) AS messageCount
      FROM assistant_chats c WHERE profile=? AND deleted_at='' ORDER BY updated_at DESC,id`).all(this.profile)
      .map(row => ({ ...JSON.parse(row.value), messageCount: row.messageCount, messages: [] }));
  }

  messageId(message, index = 0) {
    if (typeof message.id === 'string' && message.id.length > 0 && message.id.length <= 500) return message.id;
    if (message.role === 'user' && (message.followupId || message.requestId)) return `user:${message.followupId || message.requestId}`;
    if (message.role === 'assistant' && message.taskId && message.turnId) return `assistant:${message.taskId}:${message.turnId}`;
    return `legacy:${createHash('sha256').update(JSON.stringify([index, message.role, message.text, message.createdAt])).digest('hex')}`;
  }

  publicMessage(row) { return { ...JSON.parse(row.value), id: row.id, _historyRevision: row.revision, _historyPosition: row.position }; }

  getMessage(id, messageId) {
    const row = this.db.prepare('SELECT * FROM assistant_chat_messages WHERE profile=? AND chat_id=? AND id=?').get(this.profile, chatId(id), messageId);
    return row ? this.publicMessage(row) : null;
  }

  saveMessage(id, message, { server = false, index = 0, after = [] } = {}) {
    const owner = this.row(id);
    if (!owner || owner.deleted_at) throw Object.assign(new Error('会话不存在或已删除'), { statusCode: owner?.deleted_at ? 410 : 404 });
    if (!message || !['user', 'assistant', 'error'].includes(message.role) || typeof message.text !== 'string') throw invalid('聊天消息格式无效');
    if (Buffer.byteLength(JSON.stringify(message)) > 4 * 1024 * 1024) throw invalid('单条聊天消息过大');
    const messageId = this.messageId(message, index);
    const current = this.db.prepare('SELECT * FROM assistant_chat_messages WHERE profile=? AND chat_id=? AND id=?').get(this.profile, id, messageId);
    if (current && !server && (current.server_owned || current.revision !== (message._historyRevision || 0))) return this.publicMessage(current);
    const { _historyRevision, _historyPosition, _legacyIndex, ...value } = message;
    value.id = messageId;
    let position = current?.position;
    if (position == null) {
      const last = this.db.prepare('SELECT MAX(position) AS position FROM assistant_chat_messages WHERE profile=? AND chat_id=?').get(this.profile, id);
      position = (last.position || 0) + 1;
      const anchors = after.map(anchor => this.db.prepare('SELECT position FROM assistant_chat_messages WHERE profile=? AND chat_id=? AND id=?').get(this.profile, id, anchor)?.position).filter(Number.isFinite);
      if (anchors.length) {
        const anchor = Math.max(...anchors);
        const next = this.db.prepare('SELECT MIN(position) AS position FROM assistant_chat_messages WHERE profile=? AND chat_id=? AND position>?').get(this.profile, id, anchor);
        position = next.position == null ? anchor + 0.5 : (anchor + next.position) / 2;
      }
    }
    this.db.prepare(`INSERT INTO assistant_chat_messages(profile,chat_id,id,position,value,server_owned) VALUES(?,?,?,?,?,?)
      ON CONFLICT(profile,chat_id,id) DO UPDATE SET value=excluded.value,revision=revision+1,server_owned=MAX(server_owned,excluded.server_owned)`)
      .run(this.profile, id, messageId, position, JSON.stringify(value), server ? 1 : 0);
    return this.publicMessage(this.db.prepare('SELECT * FROM assistant_chat_messages WHERE profile=? AND chat_id=? AND id=?').get(this.profile, id, messageId));
  }

  sync(id, { changes = {}, messages = [], importOnly = false } = {}) {
    if (!Array.isArray(messages) || messages.length > 100) throw invalid('每次最多保存 100 条消息');
    return this.db.transaction(() => {
      const chat = this.saveChat(id, changes, importOnly);
      return { chat, messages: messages.map((message, index) => this.saveMessage(id, message, { index: message._legacyIndex ?? index })),
        messageCount: this.db.prepare('SELECT COUNT(*) AS count FROM assistant_chat_messages WHERE profile=? AND chat_id=?').get(this.profile, id).count };
    })();
  }

  page(id, before, limit = 50) {
    const row = this.row(id);
    if (!row || row.deleted_at) throw Object.assign(new Error('会话不存在或已删除'), { statusCode: row?.deleted_at ? 410 : 404 });
    const count = Math.max(1, Math.min(100, Math.floor(Number(limit) || 50)));
    const boundary = before == null || before === '' ? Number.MAX_VALUE : Number(before);
    if (!Number.isFinite(boundary)) throw invalid('历史消息分页位置无效');
    const rows = this.db.prepare(`SELECT * FROM assistant_chat_messages WHERE profile=? AND chat_id=? AND position<? ORDER BY position DESC,sequence DESC LIMIT ?`)
      .all(this.profile, id, boundary, count + 1);
    const hasMore = rows.length > count;
    const messages = rows.slice(0, count).reverse().map(row => this.publicMessage(row));
    return { chat: JSON.parse(row.value), messages, hasMore, before: messages[0]?._historyPosition ?? null,
      messageCount: this.db.prepare('SELECT COUNT(*) AS count FROM assistant_chat_messages WHERE profile=? AND chat_id=?').get(this.profile, id).count };
  }

  remove(id) {
    return this.db.transaction(() => {
      this.db.prepare('DELETE FROM robot_development WHERE profile=? AND id=?').run(this.profile, 'task:' + chatId(id));
      this.db.prepare('DELETE FROM assistant_chat_messages WHERE profile=? AND chat_id=?').run(this.profile, chatId(id));
      require('./workbench-issues').detachIssueChat(this.db, this.profile, id);
      this.db.prepare('DELETE FROM assistant_plans WHERE profile=? AND chat_id=?').run(this.profile, id);
      this.db.prepare(`INSERT INTO assistant_chats(profile,id,value,updated_at,deleted_at) VALUES(?,?,'{}',?,?)
        ON CONFLICT(profile,id) DO UPDATE SET value='{}',deleted_at=excluded.deleted_at`).run(this.profile, id, new Date().toISOString(), new Date().toISOString());
    })();
  }
}

module.exports = { AssistantHistory, CHAT_FIELDS };
