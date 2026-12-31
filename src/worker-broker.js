'use strict';

const { randomUUID, createHash } = require('node:crypto');
const fs = require('node:fs');
const { URL } = require('node:url');
const { WebSocket, WebSocketServer } = require('ws');
const { deserializeOutputImages } = require('./output-images');
const { isAiCardErrorResult } = require('./dingtalk-responder');

const MAX_TASK_IDLE_MS = 60 * 60 * 1000;

function send(socket, message) {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
}

class WorkerBroker {
  constructor({ server, store, hub, responder, aiCardTasks = null, getRuntimeContext = () => null, now = () => Date.now(), timeoutMs = MAX_TASK_IDLE_MS }) {
    this.store = store;
    this.hub = hub;
    this.responder = responder;
    this.aiCardTasks = aiCardTasks;
    this.getRuntimeContext = getRuntimeContext;
    this.now = now;
    this.timeoutMs = timeoutMs;
    this.connections = new Map();
    this.pending = new Map();
    this.developmentNotices = new Set();
    this.webSockets = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 * 1024 });
    this.upgradeHandler = (request, socket, head) => {
      let url;
      try { url = new URL(request.url, 'http://localhost'); } catch { socket.destroy(); return; }
      if (url.pathname !== '/worker') return;
      this.webSockets.handleUpgrade(request, socket, head, (webSocket) => {
        this.webSockets.emit('connection', webSocket);
      });
    };
    server.on('upgrade', this.upgradeHandler);
    this.webSockets.on('connection', (socket) => this.handleConnection(socket));
  }

  handleConnection(socket) {
    socket.deviceId = '';
    socket.on('error', () => {});
    socket.on('message', (raw) => {
      let message;
      try { message = JSON.parse(raw.toString()); } catch { socket.close(1003, 'invalid json'); return; }
      if (!socket.deviceId) {
        if (message.type !== 'hello') { socket.close(1008, 'hello required'); return; }
        this.register(socket, message);
        return;
      }
      if (message.type === 'heartbeat') {
        this.store.touchDevice(socket.deviceId);
      } else if (message.type === 'development-notify') {
        void this.notifyDevelopment(socket, message);
      } else if (message.type === 'result') {
        void this.receiveResult(socket, message);
      } else if (message.type === 'stream') {
        this.receiveStream(socket, message);
      } else if (message.type === 'progress') {
        const task = this.pending.get(message.taskId);
        if (task && task.deviceId === socket.deviceId && !task.finalizing) {
          if (message.activity === true && !task.cancelled) task.timer?.refresh();
          this.hub.updateTaskProgress(task.message.id, String(message.text || '').slice(0, 500), {
            activity: message.activity === true,
            phase: ['queued', 'running'].includes(message.phase) ? message.phase : undefined,
          });
        }
      }
    });
    socket.on('close', () => {
      if (socket.deviceId && this.connections.get(socket.deviceId)?.socket === socket) {
        this.connections.delete(socket.deviceId);
      }
    });
  }

  register(socket, hello) {
    const id = typeof hello.deviceId === 'string' ? hello.deviceId.trim() : '';
    const staffId = typeof hello.staffId === 'string' ? hello.staffId.trim() : '';
    const name = typeof hello.name === 'string' ? hello.name.trim() : '';
    if (!/^[\w-]{8,80}$/.test(id) || !staffId || staffId.length > 128 || !name || name.length > 120) {
      socket.close(1008, 'invalid device profile');
      return;
    }
    const device = this.store.registerDevice({ id, staffId, name });
    if (!device.enabled) {
      send(socket, { type: 'disabled' });
      socket.close(4403, 'device disabled');
      return;
    }
    const previous = this.connections.get(id)?.socket;
    if (previous && previous !== socket) previous.close(4001, 'device reconnected');
    socket.deviceId = id;
    this.connections.set(id, { socket, staffId });
    send(socket, { type: 'accepted', deviceId: id });
  }

  listDevices() {
    return this.store.listDevices().map((device) => ({
      ...device,
      online: this.connections.has(device.id)
        && this.connections.get(device.id).socket.readyState === WebSocket.OPEN,
    }));
  }

  setEnabled(id, enabled) {
    const changed = this.store.setDeviceEnabled(id, enabled);
    if (!changed) return false;
    if (!enabled) this.connections.get(id)?.socket.close(4403, 'device disabled');
    return true;
  }

  dispatch(input, message) {
    if (input.abortSignal?.aborted) {
      message.result = '任务已取消。';
      return { dispatched: false, reason: 'cancelled' };
    }
    if (!input.senderStaffId) {
      message.result = '未派发：钉钉消息没有提供发送人工号。';
      return { dispatched: false, reason: 'missing-staff-id' };
    }
    const matches = this.store.listDevices().filter((device) => device.enabled && device.staffId === input.senderStaffId)
      .map((device) => ({ device, connection: this.connections.get(device.id) }))
      .filter(({ connection }) => connection?.socket.readyState === WebSocket.OPEN);
    if (!matches.length) {
      message.result = `未派发：工号 ${input.senderStaffId} 没有在线且启用的执行设备。`;
      return { dispatched: false, reason: 'no-device' };
    }
    if (matches.length > 1) {
      message.result = `未派发：工号 ${input.senderStaffId} 匹配到多台在线设备，请停用多余设备后重试。`;
      return { dispatched: false, reason: 'multiple-devices' };
    }

    const { device, connection } = matches[0];
    const taskId = randomUUID();
    const expiresAt = Number(input.sessionWebhookExpiredTime) || 0;
    const task = {
      taskId,
      deviceId: device.id,
      message,
      sessionWebhook: input.sessionWebhook || '',
      aiCard: input.aiCard || null,
      replyContext: {
        conversation: input.conversation || '',
        conversationType: input.conversationType || '',
        senderStaffId: input.senderStaffId || '',
        robotCode: input.robotCode || '',
      },
      expiresAt,
      timer: null,
      streamContent: '',
      lastStreamContent: '',
      streamTimer: null,
      streamChain: Promise.resolve(),
      finalizing: false,
      signal: input.abortSignal,
      abort: null,
    };
    task.timer = setTimeout(() => { void this.expireTask(taskId); }, this.timeoutMs);
    task.timer.unref?.();
    this.pending.set(taskId, task);
    if (!this.hub.cancellableTasks.has(message.id)) this.hub.registerTask(message.id, () => this.cancelTask(taskId));
    task.abort = () => this.cancelTask(taskId);
    task.signal?.addEventListener('abort', task.abort, { once: true });
    if (task.aiCard) {
      this.aiCardTasks?.bind(task.aiCard.outTrackId, () => this.hub.cancelTask(message.id));
    }
    message.result = `已派发给 ${device.name}，等待执行结果。`;
    this.hub.setExecutionStatus?.(message.id, 'running');
    this.hub.updateReply(message.id, 'pending');
    const context = { robotCode: input.robotCode || '', senderStaffId: input.senderStaffId,
      conversation: input.conversation, conversationType: input.conversationType };
    const relayId = 'relay:' + createHash('sha256').update(JSON.stringify([device.id, context])).digest('hex');
    const savedRelay = this.store.db?.prepare("SELECT value FROM robot_development WHERE profile='central' AND id=?").get(relayId);
    const relay = savedRelay ? JSON.parse(savedRelay.value) : { token: randomUUID(), deviceId: device.id, context };
    this.store.db?.prepare("INSERT OR REPLACE INTO robot_development(profile,id,value) VALUES('central',?,?)").run(relayId, JSON.stringify(relay));
    send(connection.socket, {
      type: 'task',
      taskId,
      input: {
        robotCode: input.robotCode || '',
        text: input.text,
        quotedText: input.quotedText || '',
        imageAttachments: (input.imageAttachments || []).map((image) => image.path && !image.error
          ? { filename: image.filename, mimeType: image.mimeType, dataBase64: fs.readFileSync(image.path).toString('base64') }
          : { error: image.error || '图片文件不可用' }),
        mediaAttachments: (input.mediaAttachments || []).slice(0, 4).map((media) => {
          const descriptor = {
            kind: media.kind, filename: media.filename, mimeType: media.mimeType,
            duration: media.duration, transcription: media.transcription,
          };
          try {
            if (!media.path || media.error) throw new Error(media.error || '附件文件不可用');
            return { ...descriptor, dataBase64: fs.readFileSync(media.path).toString('base64') };
          } catch (error) {
            return { ...descriptor, error: error.message || '附件文件不可用' };
          }
        }),
        isReplyMsg: input.isReplyMsg === true,
        quotedSenderId: input.quotedSenderId || '',
        quotedAt: input.quotedAt || '',
        chatbotUserId: input.chatbotUserId || '',
        sender: input.sender,
        senderStaffId: input.senderStaffId,
        conversation: input.conversation,
        conversationType: input.conversationType,
        conversationTitle: input.conversationTitle || '',
      },
      runtimeContext: { ...this.getRuntimeContext(), ...(this.store.db ? { robotDevelopmentRelay: { id: relayId, token: relay.token } } : {}) },
    });
    if (task.signal?.aborted) this.cancelTask(taskId);
    return { dispatched: true, taskId, deviceId: device.id };
  }

  async notifyDevelopment(socket, message) {
    const receipt = { type: 'development-notify-result', id: message.id };
    try {
      if (typeof message.id !== 'string' || message.id.length > 100 || typeof message.content !== 'string' || message.content.length > 8000) throw new Error('通知参数无效');
      const row = this.store.db.prepare("SELECT value FROM robot_development WHERE profile='central' AND id=?").get(String(message.relay?.id || ''));
      const relay = row && JSON.parse(row.value);
      const device = this.store.getDevice(socket.deviceId);
      if (!relay || relay.token !== message.relay.token || relay.deviceId !== socket.deviceId || !device?.enabled || device.staffId !== relay.context.senderStaffId || this.connections.get(socket.deviceId)?.socket !== socket) throw new Error('通知目标与原始派发不匹配');
      if (!this.store.getSettings().replyEnabled || !this.store.getSettings().enabled) throw new Error('机器人回复或执行已关闭');
      if (relay.lastNotice !== message.id && !relay.notices?.includes(message.id)) {
        if (this.developmentNotices.has(message.id)) throw new Error('该通知正在发送');
        this.developmentNotices.add(message.id);
        try {
          const title = ['定时提醒','定时任务完成','定时任务失败'].includes(message.title) ? message.title : undefined;
          const at=title && require('./robot-reminders').mentions(message.at);
          await this.responder.notifyDevelopment(at?{...relay.context,at}:relay.context, message.content, title);
          const current = this.store.db.prepare("SELECT value FROM robot_development WHERE profile='central' AND id=?").get(message.relay.id);
          const prior = current ? JSON.parse(current.value).notices || [] : [];
          relay.notices = [...new Set([...prior, message.id])].slice(-100);
          relay.lastNotice = message.id;
          this.store.db.prepare("UPDATE robot_development SET value=? WHERE profile='central' AND id=?").run(JSON.stringify(relay),message.relay.id);
        } finally { this.developmentNotices.delete(message.id); }
      }
      receipt.ok = true;
    } catch (error) { receipt.error = error.message; }
    send(socket, receipt);
  }

  cancelTask(taskId) {
    const task = this.pending.get(taskId);
    if (!task || task.finalizing || task.cancelled) return;
    task.cancelled = true;
    this.hub.cancelTask(task.message.id);
    const connection = this.connections.get(task.deviceId);
    if (connection) send(connection.socket, { type: 'cancel', taskId });
    clearTimeout(task.timer);
    task.timer = setTimeout(() => { void this.expireTask(taskId, true); }, 8_000);
    task.timer.unref?.();
  }

  receiveStream(socket, message) {
    if (typeof message.taskId !== 'string' || typeof message.delta !== 'string' || !message.delta) return;
    const task = this.pending.get(message.taskId);
    if (!task || task.deviceId !== socket.deviceId || task.finalizing) return;
    if (!task.cancelled) task.timer?.refresh();
    this.hub.updateTaskProgress(task.message.id, '智能体正在输出…', { activity: true, phase: 'running' });
    if (!task.aiCard) return;
    task.streamContent = (task.streamContent + message.delta).slice(-32000);
    if (!task.streamTimer) {
      task.streamTimer = setTimeout(() => { void this.flushAiCardStream(task); }, 700);
      task.streamTimer.unref?.();
    }
  }

  flushAiCardStream(task) {
    clearTimeout(task.streamTimer);
    task.streamTimer = null;
    const content = task.streamContent;
    if (!content || content === task.lastStreamContent || !task.aiCard) return task.streamChain;
    task.lastStreamContent = content;
    task.streamChain = task.streamChain
      .then(() => this.responder.updateAiCard(task.aiCard, content, { isFinalize: false, isError: false }))
      .catch((error) => { task.streamError = error.message || 'AI 卡片流式更新失败'; });
    return task.streamChain;
  }

  async receiveResult(socket, response) {
    if (typeof response.taskId !== 'string') return;
    const task = this.pending.get(response.taskId);
    if (!task || task.deviceId !== socket.deviceId || task.finalizing) return;
    task.finalizing = true;
    clearTimeout(task.timer);
    task.signal?.removeEventListener('abort', task.abort);
    clearTimeout(task.streamTimer);
    await this.flushAiCardStream(task);
    clearTimeout(task.timer);
    this.pending.delete(task.taskId);
    this.aiCardTasks?.complete(task.aiCard?.outTrackId);
    const outcome = ['failed', 'timed-out'].includes(response.executionOutcome) ? response.executionOutcome : 'completed';
    const fallback = outcome === 'completed' ? '执行完成，没有返回内容。' : '本机执行失败：未返回具体原因，请查看工作台执行记录。';
    task.message.result = task.cancelled ? '任务已取消。' : (String(response.result || '').trim() || fallback).slice(0, 12000);
    this.hub.setExecutionStatus?.(task.message.id, task.cancelled || response.cancelled ? 'cancelled' : outcome);
    if (!response.replyEnabled && !task.aiCard) {
      this.hub.updateReply(task.message.id, 'not-applicable');
      return;
    }
    const canReply = task.sessionWebhook && task.expiresAt > this.now();
    if (!canReply && !task.aiCard) {
      this.hub.updateReply(task.message.id, 'failed', '钉钉会话回复地址已过期');
      return;
    }
    this.hub.updateReply(task.message.id, 'sending');
    let textSent = false;
    let outputImages = [];
    try {
      const cardUpdate = task.aiCard && typeof this.responder.updateAiCard === 'function'
        ? await this.responder.updateAiCard(task.aiCard, task.message.result, {
          isFinalize: true,
          isError: isAiCardErrorResult(task.message.result),
        })
        : null;
      if (!task.aiCard) await this.responder.replyMarkdown(task.sessionWebhook, task.message.result, '本机执行结果');
      else if (cardUpdate?.truncated && canReply) await this.responder.replyMarkdown(task.sessionWebhook, task.message.result, '完整执行结果');
      textSent = true;
      outputImages = task.cancelled ? [] : deserializeOutputImages(response.outputImages);
      if (outputImages.length && typeof this.responder.replyImages === 'function') {
        await this.responder.replyImages(task.replyContext, outputImages);
        task.message.result = `${task.message.result}\n\n已发送 ${outputImages.length} 张图片。`;
      }
      this.hub.updateReply(task.message.id, 'sent');
    } catch (error) {
      if (task.aiCard && !textSent && canReply) {
        try {
          await this.responder.replyMarkdown(task.sessionWebhook, task.message.result, '本机执行结果');
          outputImages = task.cancelled ? [] : deserializeOutputImages(response.outputImages);
          if (outputImages.length && typeof this.responder.replyImages === 'function') {
            await this.responder.replyImages(task.replyContext, outputImages);
            task.message.result = `${task.message.result}\n\n已发送 ${outputImages.length} 张图片。`;
          }
          this.hub.updateReply(task.message.id, 'sent');
          return;
        } catch (fallbackError) {
          this.hub.updateReply(task.message.id, 'failed', `AI 卡片和普通回复均失败：${fallbackError.message}`);
          return;
        }
      }
      if (textSent && outputImages.length) {
        try {
          await this.responder.replyMarkdown(task.sessionWebhook, `图片发送失败：${error.message}`, '图片发送失败');
        } catch {}
      }
      this.hub.updateReply(task.message.id, 'failed', error.message || '中央服务回复失败');
    }
  }

  async expireTask(taskId, cancelled = false) {
    const task = this.pending.get(taskId);
    if (!task || task.finalizing) return;
    task.finalizing = true;
    clearTimeout(task.timer);
    task.signal?.removeEventListener('abort', task.abort);
    const connection = this.connections.get(task.deviceId);
    if (connection) send(connection.socket, { type: 'cancel', taskId });
    clearTimeout(task.streamTimer);
    await this.flushAiCardStream(task);
    this.pending.delete(taskId);
    this.aiCardTasks?.complete(task.aiCard?.outTrackId);
    task.message.result = cancelled ? '已请求取消任务，执行器未及时确认终止，请检查执行器状态。'
      : `执行超时：执行器连续 ${Math.round(this.timeoutMs / 60000)} 分钟没有活动，已请求终止任务。`;
    this.hub.setExecutionStatus?.(task.message.id, cancelled ? 'interrupted' : 'timed-out');
    const canReply = task.sessionWebhook && task.expiresAt > this.now();
    if (task.aiCard || canReply) {
      this.hub.updateReply(task.message.id, 'sending');
      try {
        if (task.aiCard && typeof this.responder.updateAiCard === 'function') {
          await this.responder.updateAiCard(task.aiCard, task.message.result, { isFinalize: true, isError: true });
        } else {
          await this.responder.replyMarkdown(task.sessionWebhook, task.message.result, '本机执行结果');
        }
        this.hub.updateReply(task.message.id, 'sent');
      } catch (error) {
        if (task.aiCard && canReply) {
          try {
            await this.responder.replyMarkdown(task.sessionWebhook, task.message.result, '本机执行结果');
            this.hub.updateReply(task.message.id, 'sent');
            return;
          } catch {}
        }
        this.hub.updateReply(task.message.id, 'failed', error.message || '中央服务回复失败');
      }
    } else {
      this.hub.updateReply(task.message.id, 'failed', '钉钉会话回复地址已过期');
    }
  }

  close() {
    for (const task of this.pending.values()) {
      clearTimeout(task.timer);
      clearTimeout(task.streamTimer);
      task.signal?.removeEventListener('abort', task.abort);
      const connection = this.connections.get(task.deviceId);
      if (connection) send(connection.socket, { type: 'cancel', taskId: task.taskId });
    }
    this.pending.clear();
    for (const { socket } of this.connections.values()) socket.close(1001, 'central server stopped');
    this.connections.clear();
    this.webSockets.close();
  }
}

module.exports = { WorkerBroker };
