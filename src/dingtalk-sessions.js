'use strict';

const MAX_SESSIONS = 50;

class DingTalkSessions {
  constructor({ now = () => Date.now() } = {}) {
    this.now = now;
    this.sessions = new Map();
  }

  remember({ conversation, conversationType, sessionWebhook, sessionWebhookExpiredTime, sender = '', senderStaffId = '', robotCode = '' }) {
    const type = String(conversationType);
    if (!['1', '2'].includes(type) || !conversation || !sessionWebhook) return false;
    const expiresAt = Number(sessionWebhookExpiredTime);
    if (!Number.isFinite(expiresAt) || expiresAt <= this.now()) return false;

    this.sessions.delete(conversation);
    this.sessions.set(conversation, {
      conversation,
      conversationType: type,
      robotCode,
      sessionWebhook,
      expiresAt,
      sender,
      senderStaffId,
      lastReceivedAt: this.now(),
    });
    this.prune();
    return true;
  }

  prune() {
    const now = this.now();
    for (const [id, session] of this.sessions) {
      if (session.expiresAt <= now) this.sessions.delete(id);
    }
    while (this.sessions.size > MAX_SESSIONS) {
      this.sessions.delete(this.sessions.keys().next().value);
    }
  }

  list() {
    this.prune();
    return [...this.sessions.values()]
      .sort((a, b) => b.lastReceivedAt - a.lastReceivedAt)
      .map(({ conversation, conversationType, sender, senderStaffId, expiresAt, lastReceivedAt }) => ({
        conversation,
        conversationType,
        sender,
        senderStaffId,
        expiresAt: new Date(expiresAt).toISOString(),
        lastReceivedAt: new Date(lastReceivedAt).toISOString(),
      }));
  }

  getWebhook(conversation) {
    this.prune();
    return this.sessions.get(conversation)?.sessionWebhook || null;
  }

  developmentWebhook(context) {
    this.prune();
    const session = this.sessions.get(context.conversation);
    return session && context.robotCode && session.robotCode === context.robotCode
      && session.conversationType === String(context.conversationType)
      && session.senderStaffId === context.senderStaffId ? session.sessionWebhook : null;
  }
}

module.exports = { DingTalkSessions };
