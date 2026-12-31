'use strict';

const os = require('node:os');
const { WebSocket } = require('ws');
const { findMatches } = require('./execution-engine');
const { collectOutputImages, serializeOutputImages } = require('./output-images');
const { MAX_MEDIA_BYTES } = require('./dingtalk-media');

function workerEndpoint(input) {
  let endpoint;
  try {
    endpoint = new URL(input);
  } catch {
    throw new Error('中央服务地址无效');
  }
  if (endpoint.protocol === 'http:') endpoint.protocol = 'ws:';
  if (endpoint.protocol === 'https:') endpoint.protocol = 'wss:';
  if (!['ws:', 'wss:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error('中央服务地址必须是有效的 HTTP(S) 或 WS(S) 地址');
  }
  endpoint.pathname = endpoint.pathname === '/' ? '/worker' : endpoint.pathname;
  if (endpoint.pathname !== '/worker') throw new Error('中央服务 WebSocket 路径必须是 /worker');
  return endpoint.href;
}

class WorkerClient {
  constructor({ config, executionEngine, hub, mediaStore = null, onStatus = () => {}, reconnectMs = 3000 }) {
    this.config = {
      ...config,
      centralUrl: workerEndpoint(config.centralUrl),
      name: config.name || os.hostname(),
    };
    this.executionEngine = executionEngine;
    this.hub = hub;
    this.mediaStore = mediaStore;
    this.onStatus = onStatus;
    this.reconnectMs = reconnectMs;
    this.socket = null;
    this.developmentReplies = new Map();
    this.reconnectTimer = null;
    this.heartbeatTimer = null;
    this.stopped = true;
    this.state = { connected: false, error: '' };
    this.runningTasks = new Map();
  }

  async start() {
    this.stopped = false;
    this.connect();
  }

  async stop() {
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    clearInterval(this.heartbeatTimer);
    this.reconnectTimer = null;
    this.heartbeatTimer = null;
    const socket = this.socket;
    this.socket = null;
    for (const controller of this.runningTasks.values()) controller.abort();
    for (const pending of this.developmentReplies.values()) { clearTimeout(pending.timer); pending.reject(new Error('中央服务连接已停止')); }
    this.developmentReplies.clear();
    if (socket && socket.readyState < WebSocket.CLOSING) socket.close(1000, 'worker stopped');
    this.setStatus(false, '');
  }

  setStatus(connected, error) {
    this.state = { connected, error };
    this.onStatus({ ...this.state });
  }

  connect() {
    if (this.stopped) return;
    let socket;
    try {
      socket = new WebSocket(this.config.centralUrl, { handshakeTimeout: 10000, maxPayload: 32 * 1024 * 1024 });
    } catch (error) {
      this.setStatus(false, error.message);
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;
    socket.on('open', () => {
      if (this.socket !== socket) return;
      socket.send(JSON.stringify({
        type: 'hello',
        deviceId: this.config.deviceId,
        staffId: this.config.staffId,
        name: this.config.name,
      }));
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = setInterval(() => {
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'heartbeat' }));
      }, 20000);
      this.heartbeatTimer.unref?.();
    });
    socket.on('message', (raw) => { void this.handleMessage(socket, raw); });
    socket.on('error', (error) => {
      if (this.socket === socket) this.setStatus(false, error.message || '中央服务连接失败');
    });
    socket.on('close', () => {
      if (this.socket !== socket) return;
      this.socket = null;
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
      if (!this.stopped) {
        this.setStatus(false, this.state.error || '连接已断开，正在重连');
        this.scheduleReconnect();
      }
    });
  }

  scheduleReconnect() {
    if (this.stopped || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, this.reconnectMs);
    this.reconnectTimer.unref?.();
  }

  async handleMessage(socket, raw) {
    let message;
    try {
      message = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (message.type === 'development-notify-result') {
      const pending = this.developmentReplies.get(message.id);
      if (pending && pending.socket === socket) {
        clearTimeout(pending.timer); this.developmentReplies.delete(message.id);
        if (message.ok) pending.resolve(); else pending.reject(new Error(message.error || '中央服务通知失败'));
      }
      return;
    }
    if (message.type === 'accepted') {
      this.setStatus(true, '');
      return;
    }
    if (message.type === 'disabled') {
      this.setStatus(false, '此设备已被中央服务停用');
      return;
    }
    if (message.type === 'cancel' && typeof message.taskId === 'string') {
      this.runningTasks.get(message.taskId)?.abort();
      return;
    }
    if (message.type !== 'task' || typeof message.taskId !== 'string' || !message.input || this.runningTasks.has(message.taskId)) return;
    const taskController = new AbortController();
    this.runningTasks.set(message.taskId, taskController);
    const transferredImages = [];
    for (const image of Array.isArray(message.input.imageAttachments) ? message.input.imageAttachments.slice(0, 4) : []) {
      if (image?.dataBase64 && this.mediaStore) {
        try { transferredImages.push(this.mediaStore.saveTransferredImage(image)); }
        catch (error) { transferredImages.push({ error: error.message || '图片保存失败' }); }
      } else if (image?.error) transferredImages.push({ error: String(image.error) });
    }
    const transferredMedia = [];
    let totalMediaBytes = transferredImages.reduce((sum, image) => sum + (image.size || 0), 0);
    for (const media of Array.isArray(message.input.mediaAttachments) ? message.input.mediaAttachments.slice(0, 4) : []) {
      try {
        if (media?.error) throw new Error(String(media.error));
        if (!this.mediaStore) throw new Error('执行端附件存储未启用');
        if (typeof media?.dataBase64 !== 'string' || Buffer.byteLength(media.dataBase64, 'base64') + totalMediaBytes > MAX_MEDIA_BYTES) {
          throw new Error('单条消息附件总大小超过 20 MB 接收上限');
        }
        const saved = this.mediaStore.saveTransferredAttachment(media);
        totalMediaBytes += saved.size;
        transferredMedia.push(saved);
      } catch (error) {
        transferredMedia.push({ kind: media?.kind, filename: media?.filename, transcription: media?.transcription, error: error.message });
      }
    }
    const input = {
      robotCode: String(message.input.robotCode || ''),
      text: String(message.input.text || ''),
      quotedText: String(message.input.quotedText || ''),
      imageAttachments: transferredImages,
      mediaAttachments: transferredMedia,
      isReplyMsg: message.input.isReplyMsg === true,
      quotedSenderId: String(message.input.quotedSenderId || ''),
      quotedAt: message.input.quotedAt || '',
      chatbotUserId: String(message.input.chatbotUserId || ''),
      source: 'dingtalk',
      sender: String(message.input.sender || '钉钉用户'),
      senderStaffId: String(message.input.senderStaffId || ''),
      conversation: String(message.input.conversation || ''),
      conversationType: String(message.input.conversationType || ''),
      conversationTitle: String(message.input.conversationTitle || ''),
    };
    const messageRecord = this.hub?.receive(input);
    if (messageRecord) {
      input.quotedText = messageRecord.quotedText;
      input.mediaAttachments = messageRecord.mediaAttachments;
    }
    if (this.mediaStore && this.hub) {
      this.mediaStore.prune(this.hub.mediaIds());
    }
    if (messageRecord) this.hub.registerTask(messageRecord.id, () => taskController.abort());
    if (messageRecord) messageRecord.result = '中央服务已派发，正在本机执行。';
    let result;
    let executionOutcome = 'completed';
    let lastActivitySent = 0;
    const reportProgress = (text, detail = {}) => {
      if (messageRecord) this.hub.updateTaskProgress(messageRecord.id, text, detail);
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({
        type: 'progress', taskId: message.taskId, text, phase: detail.phase, activity: detail.activity === true,
      }));
    };
    try {
      if (input.senderStaffId !== this.config.staffId) {
        throw new Error('任务工号与本机登记工号不匹配');
      }
      result = await this.executionEngine.process(input, {
        authorizedStaffId: this.config.staffId,
        signal: taskController.signal,
        onProgress: reportProgress,
        onExecutionError: (status) => { executionOutcome = status; },
        onActivity: () => {
          if (Date.now() - lastActivitySent < 1000) return;
          lastActivitySent = Date.now();
          reportProgress('', { activity: true });
        },
        onOutput: (delta) => {
          if (socket.readyState !== WebSocket.OPEN || !delta) return;
          socket.send(JSON.stringify({ type: 'stream', taskId: message.taskId, delta: String(delta) }));
        },
        runtimeContext: message.runtimeContext && typeof message.runtimeContext === 'object'
          ? message.runtimeContext
          : { mode: 'worker', robotName: '' },
      });
    } catch (error) {
      executionOutcome = 'failed';
      result = `本机执行失败：${error.message}`;
    } finally {
      this.runningTasks.delete(message.taskId);
    }
    if (messageRecord) messageRecord.result = String(result || '任务已完成。').slice(0, 12000);
    if (messageRecord) this.hub.setExecutionStatus(messageRecord.id, taskController.signal.aborted ? 'cancelled' : executionOutcome);
    if (socket.readyState !== WebSocket.OPEN) return;
    const settings = this.executionEngine.store.getSettings();
    const matches = findMatches(input.text, this.executionEngine.store.list('rules'));
    const hasExplicitReply = matches.length === 1 && matches[0].action.type === 'reply';
    const outbound = collectOutputImages(result);
    socket.send(JSON.stringify({
      type: 'result',
      taskId: message.taskId,
      result: outbound.text.slice(0, 12000),
      outputImages: serializeOutputImages(outbound.images),
      replyEnabled: settings.replyEnabled === true || hasExplicitReply,
      cancelled: taskController.signal.aborted,
      executionOutcome,
    }));
  }

  notifyDevelopment(relay, content, id, title, at) {
    const socket = this.socket;
    if (socket?.readyState !== WebSocket.OPEN) return Promise.reject(new Error('中央服务尚未连接'));
    if (this.developmentReplies.has(id)) return Promise.reject(new Error('该通知正在发送'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.developmentReplies.delete(id); reject(new Error('中央服务通知超时')); }, 20000);
      timer.unref?.();
      this.developmentReplies.set(id, { socket, resolve, reject, timer });
      socket.send(JSON.stringify({ type: 'development-notify', relay, content, id, title, at }));
    });
  }
}

module.exports = { WorkerClient, workerEndpoint };
