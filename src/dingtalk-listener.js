'use strict';

const { DWClient, EventAck, TOPIC_CARD, TOPIC_ROBOT } = require('dingtalk-stream');
const { extractImageDownloadCodes, extractMediaDownloadCodes, extractQuotedText, extractText } = require('./message-hub');
const { MAX_MEDIA_BYTES } = require('./dingtalk-media');

// Release switch: change to true and publish a new version to accept non-image attachments.
const ALLOW_ATTACHMENTS = false;

function parseObject(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string') return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function extractCardAction(payload) {
  const content = parseObject(payload.content);
  const privateData = parseObject(content.cardPrivateData || payload.cardPrivateData);
  const params = parseObject(privateData.params || content.params || payload.params);
  const actionIds = [privateData.actionIds, content.actionIds, payload.actionIds]
    .flatMap((value) => Array.isArray(value) ? value : []);
  const candidates = [
    params.action, params.actionType, params.actionId, params.operation,
    privateData.action, privateData.actionType, content.action, content.actionType,
    payload.action, payload.actionType, payload.actionId,
    ...actionIds,
  ].map((value) => String(value || '').trim().toLowerCase()).filter(Boolean);
  const action = candidates.find((value) => /^(cancel|stop|abort|取消|停止)(?:[-_\s].*)?$/.test(value)) || '';
  return {
    action,
    actionCandidates: candidates.slice(0, 8).map((value) => value.slice(0, 80)),
    outTrackId: String(payload.outTrackId || content.outTrackId || privateData.outTrackId || '').trim(),
    userId: String(payload.userId || content.userId || privateData.userId || '').trim(),
  };
}

class DingTalkListener {
  constructor({
    onMessage,
    onAttachmentRejected = () => {},
    onCardAction = () => {},
    onStatus = () => {},
    mediaStore = null,
    clientFactory = (options) => new DWClient(options),
    now = Date.now,
    watchdogIntervalMs = 10_000,
    sleepThresholdMs = 25_000,
  }) {
    this.onMessage = onMessage;
    this.onAttachmentRejected = onAttachmentRejected;
    this.allowAttachments = ALLOW_ATTACHMENTS;
    this.onCardAction = onCardAction;
    this.onStatus = onStatus;
    this.mediaStore = mediaStore;
    this.clientFactory = clientFactory;
    this.now = now;
    this.watchdogIntervalMs = watchdogIntervalMs;
    this.sleepThresholdMs = sleepThresholdMs;
    this.client = null;
    this.connected = false;
    this.error = '';
    this.watchdog = null;
    this.lastWatchdogAt = 0;
    this.reconnectingAfterSleep = false;
    this.pendingSleepRecovery = false;
    this.receivedMessageIds = new Set();
    this.recentReceipts = [];
  }

  async start({ clientId, clientSecret }) {
    await this.stop();
    if (!clientId || !clientSecret) {
      this.onStatus({ connected: false, error: '' });
      return;
    }

    const client = this.clientFactory({ clientId, clientSecret, keepAlive: true });
    this.client = client;
    this.credentials = { clientId, clientSecret };
    this.lastWatchdogAt = this.now();
    this.watchdog = setInterval(() => {
      void this.checkConnectionHealth();
    }, this.watchdogIntervalMs);
    this.watchdog.unref?.();
    client.registerCallbackListener(TOPIC_ROBOT, async (event) => {
      const receipt = { receivedAt: new Date(this.now()).toISOString(), stage: 'received' };
      this.recentReceipts.unshift(receipt);
      this.recentReceipts.length = Math.min(this.recentReceipts.length, 30);
      let acknowledged = false;
      const acknowledge = () => {
        if (acknowledged || !event.headers?.messageId) return;
        client.socketCallBackResponse(event.headers.messageId, { status: EventAck.SUCCESS, message: 'OK' });
        acknowledged = true;
      };
      try {
        const payload = JSON.parse(event.data);
        const content = parseObject(payload.content);
        Object.assign(receipt, {
          messageType: String(payload.msgtype || payload.type || '').slice(0, 80),
          conversationType: String(payload.conversationType || '').slice(0, 10),
          contentKeys: Object.keys(content).slice(0, 30),
          filename: String(content.fileName || content.filename || '').slice(0, 180),
          declaredSize: Math.max(0, Number(content.fileSize || content.size) || 0),
        });
        // Downloads can take longer than Stream's acknowledgement deadline.
        acknowledge();
        const messageId = String(payload.msgId || event.headers?.messageId || '');
        if (messageId) {
          if (this.receivedMessageIds.has(messageId)) {
            receipt.stage = 'duplicate';
            return;
          }
          this.receivedMessageIds.add(messageId);
          if (this.receivedMessageIds.size > 1000) this.receivedMessageIds.delete(this.receivedMessageIds.values().next().value);
        }
        if (!this.allowAttachments && ['audio', 'voice', 'file', 'video'].includes(receipt.messageType.toLowerCase())) {
          receipt.stage = 'blocked';
          receipt.reason = '暂不支持附件';
          await this.onAttachmentRejected({ sessionWebhook: payload.sessionWebhook });
          return;
        }
        if (typeof payload.content === 'string') payload.content = parseObject(payload.content);
        const text = extractText(payload);
        const quotedText = extractQuotedText(payload);
        const imageCodes = extractImageDownloadCodes(payload);
        const mediaCodes = extractMediaDownloadCodes(payload);
        receipt.attachmentCount = imageCodes.length + mediaCodes.length;
        receipt.stage = receipt.attachmentCount ? 'downloading' : 'parsed';
        const credentials = { ...this.credentials };
        let images = [];
        let mediaAttachments = [];
        if (imageCodes.length && this.mediaStore) {
          images = await this.mediaStore.downloadImages(imageCodes.map((image) => ({
            ...image,
            robotCode: payload.robotCode || credentials.clientId,
            fallbackRobotCode: payload.robotCode ? credentials.clientId : '',
          })), credentials);
        }
        if (mediaCodes.length) {
          mediaAttachments = this.mediaStore
            ? await this.mediaStore.downloadAttachments(mediaCodes.map((media) => ({
              ...media,
              robotCode: payload.robotCode || credentials.clientId,
              fallbackRobotCode: payload.robotCode ? credentials.clientId : '',
            })), credentials, { maxTotalBytes: MAX_MEDIA_BYTES - images.reduce((sum, item) => sum + (item.size || 0), 0) })
            : mediaCodes.map((media) => ({ kind: media.kind, filename: media.filename, transcription: media.transcription, error: '附件存储未启用' }));
        }
        if (text || quotedText || imageCodes.length || mediaCodes.length) {
          receipt.attachments = [...images, ...mediaAttachments].map((item) => ({
            kind: item.kind || 'image', filename: item.filename || '', size: item.size || 0, error: item.error || '',
          }));
          receipt.stage = receipt.attachments.some((item) => item.error) ? 'download-failed' : 'forwarded';
          const transcription = mediaAttachments.find((media) => media.kind === 'audio' && media.transcription)?.transcription;
          const mediaLabel = { audio: '语音', file: '文件', video: '视频' }[mediaCodes[0]?.kind];
          void Promise.resolve(this.onMessage({
            text: text || transcription || (mediaLabel ? `请处理我发送的${mediaLabel}` : imageCodes.length ? '请查看我发送的图片' : '请查看引用的消息'),
            quotedText,
            imageAttachments: images,
            mediaAttachments,
            isReplyMsg: payload.text?.isReplyMsg === true,
            quotedSenderId: String(payload.text?.repliedMsg?.senderId || ''),
            quotedAt: payload.text?.repliedMsg?.createdAt || '',
            chatbotUserId: String(payload.chatbotUserId || ''),
            robotCode: String(payload.robotCode || credentials.clientId || ''),
            source: 'dingtalk',
            sender: payload.senderNick || payload.senderStaffId || '钉钉用户',
            senderStaffId: payload.senderStaffId || '',
            conversation: payload.conversationId || '',
            conversationType: payload.conversationType || '',
            conversationTitle: String(
              payload.conversationTitle
              || payload.conversationName
              || payload.groupName
              || '',
            ),
            sessionWebhook: payload.sessionWebhook,
            sessionWebhookExpiredTime: payload.sessionWebhookExpiredTime,
          })).catch((error) => {
            receipt.stage = 'processing-failed';
            receipt.error = error.message;
            this.error = `处理钉钉消息失败：${error.message}`;
            this.onStatus({ connected: this.connected, error: this.error });
          });
        } else {
          receipt.stage = 'ignored';
          receipt.reason = ['audio', 'voice', 'file', 'video'].includes(receipt.messageType.toLowerCase()) && receipt.conversationType !== '1'
            ? '语音、文件、视频仅支持机器人单聊' : '未识别到可处理的消息内容';
        }
      } catch (error) {
        receipt.stage = 'failed';
        receipt.error = error.message;
        this.error = `解析钉钉消息失败：${error.message}`;
        this.onStatus({ connected: this.connected, error: this.error });
      } finally {
        acknowledge();
      }
    });
    client.registerCallbackListener(TOPIC_CARD, async (event) => {
      try {
        const payload = JSON.parse(event.data);
        const callback = extractCardAction(payload);
        await this.onCardAction(callback);
      } catch (error) {
        this.error = `处理钉钉卡片回调失败：${error.message}`;
        this.onStatus({ connected: this.connected, error: this.error });
      } finally {
        if (event.headers && event.headers.messageId) {
          client.socketCallBackResponse(event.headers.messageId, {
            status: EventAck.SUCCESS,
            message: 'OK',
          });
        }
      }
    });

    client.on('open', () => {
      this.connected = true;
      this.error = '';
      this.onStatus({ connected: true, error: '' });
    });
    client.on('close', () => {
      this.connected = false;
      this.onStatus({ connected: false, error: this.error });
    });
    client.on('error', (error) => {
      this.error = error && error.message ? error.message : String(error);
      this.onStatus({ connected: this.connected, error: this.error });
    });

    try {
      await client.connect();
    } catch (error) {
      this.error = error.message;
      this.onStatus({ connected: false, error: this.error });
      return;
    }

    if (client.connected) {
      this.error = '';
      this.onStatus({ connected: true, error: '' });
    } else {
      this.error = '连接尚未建立，SDK 正在自动重试。请检查网络以及 Client ID / Client Secret。';
      this.onStatus({ connected: false, error: this.error });
    }
  }

  getRecentReceipts() {
    // Keep only bounded metadata; never expose callback bodies or download credentials.
    return structuredClone(this.recentReceipts);
  }

  async checkConnectionHealth(now = this.now()) {
    const previousCheck = this.lastWatchdogAt;
    this.lastWatchdogAt = now;
    const client = this.client;
    if (!client || this.reconnectingAfterSleep || !previousCheck) return;
    if (now - previousCheck >= this.sleepThresholdMs) this.pendingSleepRecovery = true;
    if (!this.pendingSleepRecovery || client.isConnecting) return;

    this.reconnectingAfterSleep = true;
    this.pendingSleepRecovery = false;
    this.connected = false;
    this.error = '检测到电脑休眠或系统暂停，正在恢复钉钉连接。';
    this.onStatus({ connected: false, error: this.error });
    try {
      client.disconnect();
      await client.connect();
      if (this.client !== client) return;
      if (client.connected) {
        this.connected = true;
        this.error = '';
        this.onStatus({ connected: true, error: '' });
      } else {
        this.connected = false;
        this.error = '钉钉连接尚未恢复，SDK 正在自动重试。';
        this.onStatus({ connected: false, error: this.error });
      }
    } catch (error) {
      if (this.client !== client) return;
      this.connected = false;
      this.error = `恢复钉钉连接失败：${error.message}`;
      this.onStatus({ connected: false, error: this.error });
    } finally {
      this.reconnectingAfterSleep = false;
    }
  }

  async stop() {
    if (this.watchdog) {
      clearInterval(this.watchdog);
      this.watchdog = null;
    }
    const client = this.client;
    this.client = null;
    this.connected = false;
    this.credentials = null;
    this.lastWatchdogAt = 0;
    this.pendingSleepRecovery = false;
    if (client) {
      try {
        client.disconnect();
      } catch {}
    }
  }
}

module.exports = { DingTalkListener, extractCardAction };
