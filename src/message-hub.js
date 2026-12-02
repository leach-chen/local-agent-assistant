'use strict';

const MAX_MESSAGES = 1000;
const BOT_REPLY_TITLES = new Set(['机器人执行结果', '本机执行结果', '中央服务执行结果']);

function timestampOf(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value < 1e12 ? value * 1000 : value;
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    const numeric = Number(value);
    return numeric < 1e12 ? numeric * 1000 : numeric;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function stripReplySuffix(text) {
  return String(text || '').replace(/\n\n已回复钉钉会话。\s*$/, '').trim();
}

class MessageHub {
  constructor({ store = null, scope = 'default' } = {}) {
    this.store = store;
    this.scope = scope;
    this.messages = store?.listMessages(scope) || [];
    for (let index = 0; index < this.messages.length; index += 1) {
      const message = this.messages[index];
      if (message.executionStatus !== 'running') {
        message.canCancel = false;
        if (!['pending', 'sending'].includes(message.replyStatus)) continue;
        const result = String(message.result || '');
        const sent = /\n\n(?:已更新钉钉 AI 卡片|已回复钉钉会话)(?:，并发送 \d+ 张图片)?。\s*$/.test(result)
          || /\n\nAI 卡片更新失败，已改用普通回复：/.test(result);
        message.replyStatus = sent ? 'sent' : 'failed';
        message.replyError = sent ? '' : '任务已结束，未能确认钉钉回复结果';
        this.persist(message);
        continue;
      }
      const interrupted = {
        ...message,
        executionStatus: 'interrupted',
        canCancel: false,
        taskPhase: 'interrupted',
        finishedAt: new Date().toISOString(),
        result: '服务重启时任务处理中断。',
        ...(message.replyStatus === 'pending' || message.replyStatus === 'sending'
          ? { replyStatus: 'failed', replyError: '服务重启时任务处理中断' }
          : {}),
      };
      this.messages[index] = interrupted;
      this.persist(interrupted);
    }
    this.listeners = new Set();
    this.taskStatusListeners = new Set();
    this.activeTasks = new Set();
    this.cancellableTasks = new Map();
  }

  receive({
    text, quotedText = '', source, sender = '网页测试', senderStaffId = '', conversation = '', conversationType = '',
    imageAttachments = [], mediaAttachments = [], isReplyMsg = false, quotedSenderId = '', chatbotUserId = '', quotedAt = '',
  }) {
    let resolvedQuotedText = quotedText;
    if (source === 'dingtalk' && isReplyMsg && conversation && chatbotUserId
      && quotedSenderId === chatbotUserId && BOT_REPLY_TITLES.has(quotedText)) {
      const quotedTimestamp = timestampOf(quotedAt);
      if (quotedTimestamp) {
        const previousReply = this.messages.find((item) => {
          const receivedTimestamp = timestampOf(item.receivedAt);
          const resultWasSent = item.result?.includes('已回复钉钉会话。') || item.replyStatus === 'sent';
          return item.source === 'dingtalk'
            && item.conversation === conversation
            && item.executionStatus === 'completed'
            && receivedTimestamp > 0
            && receivedTimestamp <= quotedTimestamp
            && quotedTimestamp - receivedTimestamp <= 24 * 60 * 60 * 1000
            && resultWasSent;
        });
        if (previousReply) resolvedQuotedText = stripReplySuffix(previousReply.result) || quotedText;
      }
    }
    const message = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      text,
      quotedText: resolvedQuotedText,
      imageAttachments: Array.isArray(imageAttachments) ? imageAttachments.slice(0, 4).map((image) => ({
        ...(image?.id ? { id: String(image.id), filename: String(image.filename || 'image'), mimeType: String(image.mimeType || 'application/octet-stream'), size: Number(image.size) || 0, path: String(image.path || '') } : {}),
        ...(image?.error ? { error: String(image.error).slice(0, 300) } : {}),
      })) : [],
      mediaAttachments: Array.isArray(mediaAttachments) ? mediaAttachments.slice(0, 4).map((media) => ({
        kind: ['audio', 'file', 'video'].includes(media?.kind) ? media.kind : 'file',
        filename: String(media?.filename || '附件').slice(0, 180),
        ...(media?.id ? { id: String(media.id), mimeType: String(media.mimeType || 'application/octet-stream'), size: Number(media.size) || 0, path: String(media.path || '') } : {}),
        ...(media?.duration ? { duration: Number(media.duration) || 0 } : {}),
        ...(media?.transcription ? { transcription: String(media.transcription).slice(0, 20000) } : {}),
        ...(media?.error ? { error: String(media.error).slice(0, 300) } : {}),
      })) : [],
      source,
      sender,
      senderStaffId,
      conversation,
      conversationType,
      receivedAt: new Date().toISOString(),
      result: source === 'dingtalk'
        ? '消息已收到，等待本机处理。'
        : '消息已进入本地处理流程。当前版本尚未配置可执行能力。',
      executionStatus: 'idle',
      replyStatus: 'not-applicable',
      replyError: '',
    };
    this.messages.unshift(message);
    this.messages.length = Math.min(this.messages.length, MAX_MESSAGES);
    this.persist(message);
    for (const listener of this.listeners) listener(message);
    return message;
  }

  list() {
    return this.messages;
  }

  mediaIds() {
    // Central and client profiles can share a data directory on the same computer.
    return this.store?.listMessageMediaIds?.()
      || this.messages.flatMap((item) => [...(item.imageAttachments || []), ...(item.mediaAttachments || [])].map((media) => media.id).filter(Boolean));
  }

  reload() {
    this.messages = this.store?.listMessages(this.scope) || [];
    this.activeTasks.clear();
    this.cancellableTasks.clear();
    return this.messages;
  }

  clear() {
    // Keep active messages and their attachments reachable until execution ends.
    const active = this.messages.filter((message) => this.activeTasks.has(message.id));
    this.store?.clearMessages(this.scope);
    this.messages = active;
    for (const message of active) this.persist(message);
  }

  registerTask(id, cancel) {
    const message = this.messages.find((item) => item.id === id);
    if (!message) return;
    this.cancellableTasks.set(id, { message, cancel });
    message.canCancel = true;
    message.taskStartedAt = new Date().toISOString();
    message.taskPhaseStartedAt = message.taskStartedAt;
    message.taskPhase = 'running';
    message.taskProgress = '正在准备任务…';
    this.setExecutionStatus(id, 'running');
  }

  cancelTask(id) {
    const task = this.cancellableTasks.get(id);
    if (!task) return false;
    if (task.message.cancellationRequestedAt) return true;
    task.message.cancellationRequestedAt = new Date().toISOString();
    task.message.taskPhase = 'cancelling';
    task.message.taskProgress = '正在终止任务及其子进程…';
    this.persist(task.message);
    task.cancel();
    return true;
  }

  cancelConversationTasks(input) {
    if (!input.senderStaffId || !input.conversation || !input.conversationType) return 0;
    let count = 0;
    for (const [id, { message }] of this.cancellableTasks) {
      if (message.senderStaffId === input.senderStaffId && message.conversation === input.conversation
        && message.conversationType === input.conversationType && this.cancelTask(id)) count += 1;
    }
    return count;
  }

  updateTaskProgress(id, progress, { activity = false, phase } = {}) {
    const task = this.cancellableTasks.get(id);
    if (!task || task.message.cancellationRequestedAt) return;
    const message = task.message;
    if (progress) message.taskProgress = String(progress).slice(0, 500);
    if (phase && phase !== message.taskPhase) {
      message.taskPhase = phase;
      message.taskPhaseStartedAt = new Date().toISOString();
    }
    if (activity) message.lastActivityAt = new Date().toISOString();
    // Activity may arrive for every token; the next status update persists it.
  }

  updateReply(id, status, error = '') {
    const message = this.messages.find((item) => item.id === id);
    if (!message) return false;
    message.replyStatus = status;
    message.replyError = error;
    this.persist(message);
    return true;
  }

  setExecutionStatus(id, status) {
    if (status === 'running') this.activeTasks.add(id);
    else this.activeTasks.delete(id);
    const message = this.messages.find((item) => item.id === id);
    if (status !== 'running') {
      this.cancellableTasks.delete(id);
      if (message) {
        message.canCancel = false;
        message.taskPhase = status;
        message.finishedAt = new Date().toISOString();
      }
    }
    for (const listener of this.taskStatusListeners) {
      listener({ messageId: id, executionStatus: status, activeTaskCount: this.activeTasks.size });
    }
    if (!message) return false;
    message.executionStatus = status;
    this.persist(message);
    return true;
  }

  persist(message) {
    this.store?.saveMessage(this.scope, message);
  }

  getActiveTaskCount() {
    return this.activeTasks.size;
  }

  subscribeTaskStatus(listener) {
    this.taskStatusListeners.add(listener);
    return () => this.taskStatusListeners.delete(listener);
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

function extractText(payload) {
  if (!payload || typeof payload !== 'object') return '';
  const plainText = payload.text && typeof payload.text.content === 'string'
    ? payload.text.content
    : '';
  const richBlocks = Array.isArray(payload.content)
    ? payload.content
    : Array.isArray(payload.content?.richText)
      ? payload.content.richText
      : [];
  const richText = richBlocks.length
    ? richBlocks.map((item) => typeof item?.text === 'string' ? item.text : '').filter(Boolean).join(' ')
    : '';
  return (plainText || richText).trim();
}

function extractImageDownloadCodes(payload) {
  const codes = new Map();
  const add = (value) => {
    const downloadCode = typeof value?.downloadCode === 'string' ? value.downloadCode.trim() : '';
    const pictureDownloadCode = typeof value?.pictureDownloadCode === 'string' ? value.pictureDownloadCode.trim() : '';
    const primary = downloadCode || pictureDownloadCode;
    if (!primary || codes.has(primary)) return;
    codes.set(primary, {
      downloadCode: primary,
      ...(downloadCode && pictureDownloadCode && downloadCode !== pictureDownloadCode
        ? { fallbackDownloadCode: pictureDownloadCode }
        : {}),
    });
  };
  const visit = (value, depth = 0) => {
    if (depth > 8 || !value || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }

    const type = String(value.type || value.kind || value.msgtype || '').toLowerCase();
    const isImage = /^(picture|image|picturemessage|imagemessage)$/.test(type);
    if (isImage) {
      add(value);
      return;
    }
    for (const nested of Object.values(value)) {
      if (nested && typeof nested === 'object') visit(nested, depth + 1);
    }
  };

  visit(payload?.content);
  visit(payload?.text);
  if (!codes.size && /^(picture|image)$/i.test(String(payload?.msgtype || payload?.type || ''))) {
    add(payload?.content);
    if (!codes.size) add(payload);
  }
  return [...codes.values()].slice(0, 4);
}

function extractMediaDownloadCodes(payload) {
  // These message types are delivered only in a user's direct conversation with the robot.
  if (String(payload?.conversationType) !== '1') return [];
  const type = String(payload?.msgtype || payload?.type || '').toLowerCase();
  const kind = type === 'voice' ? 'audio' : type;
  if (!['audio', 'file', 'video'].includes(kind)) return [];
  let content = payload.content;
  if (typeof content === 'string') {
    try { content = JSON.parse(content); } catch { content = {}; }
  }
  if (!content || typeof content !== 'object') content = {};
  const downloadCode = String(content.downloadCode || payload.downloadCode || '').trim();
  return [{
    kind,
    downloadCode,
    filename: String(content.fileName || content.filename || '').slice(0, 180),
    mimeType: String(content.mimeType || '').slice(0, 100),
    mediaType: String(content.audioType || content.videoType || content.fileType || '').slice(0, 20),
    duration: Math.max(0, Number(content.duration) || 0),
    ...(kind === 'audio' && typeof content.recognition === 'string'
      ? { transcription: content.recognition.trim().slice(0, 20000) } : {}),
  }];
}

const QUOTE_KEYS = [
  'quote', 'quoteContent', 'quoteMessage', 'quoteMsg', 'quoteMsgContent', 'quoteText', 'quotedContent',
  'quotedMessage', 'quotedMsg', 'quotedText', 'referenceMessage', 'referenceMsg', 'replyContent',
  'replyMessage', 'replyMsg', 'repliedMessage', 'repliedMsg',
];
const QUOTED_TEXT_KEYS = ['contentText', 'messageContent', 'msgContent', 'textContent'];

function readQuotedText(value, depth = 0) {
  if (depth > 4 || value == null) return '';
  if (typeof value === 'string') return value.trim();
  if (Array.isArray(value)) {
    return value.map((item) => readQuotedText(item, depth + 1)).filter(Boolean).join(' ').trim();
  }
  if (typeof value !== 'object') return '';
  for (const key of QUOTED_TEXT_KEYS) {
    if (typeof value[key] === 'string' && value[key].trim()) return value[key].trim();
  }
  if (typeof value.text === 'string' && value.text.trim()) return value.text.trim();
  if (value.text && typeof value.text === 'object') {
    const nestedText = readQuotedText(value.text, depth + 1);
    if (nestedText) return nestedText;
  }
  if (typeof value.content === 'string' && value.content.trim()) return value.content.trim();
  if (Array.isArray(value.content)) {
    const richText = value.content.map((item) => readQuotedText(item, depth + 1)).filter(Boolean).join(' ').trim();
    if (richText) return richText;
  }
  if (value.content && typeof value.content === 'object') {
    const nestedContent = readQuotedText(value.content, depth + 1);
    if (nestedContent) return nestedContent;
  }
  for (const key of QUOTE_KEYS) {
    if (!Object.hasOwn(value, key)) continue;
    const nestedText = readQuotedText(value[key], depth + 1);
    if (nestedText) return nestedText;
  }
  return '';
}

function extractQuotedText(payload) {
  if (!payload || typeof payload !== 'object') return '';
  const search = (value, depth = 0) => {
    if (depth > 6 || !value || typeof value !== 'object') return '';
    if (Array.isArray(value)) {
      for (const item of value) {
        const text = search(item, depth + 1);
        if (text) return text;
      }
      return '';
    }
    if (/quote|quoted|reference|reply/i.test(String(value.type || value.kind || ''))) {
      const text = readQuotedText(value);
      if (text) return text;
    }
    for (const [key, nested] of Object.entries(value)) {
      if (/(quote|quoted|reference|repl(?:y|ied))/i.test(key)) {
        const text = readQuotedText(nested);
        if (text) return text;
      }
      if (nested && typeof nested === 'object') {
        const text = search(nested, depth + 1);
        if (text) return text;
      }
    }
    return '';
  };
  return search(payload).slice(0, 20000);
}

module.exports = { MessageHub, extractImageDownloadCodes, extractMediaDownloadCodes, extractQuotedText, extractText };
