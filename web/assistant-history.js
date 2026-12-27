(() => {
  'use strict';
  const fields = ['title', 'projectId', 'assistantTarget', 'draft', 'skillIds', 'createdAt', 'updatedAt', 'followupSubmission'];
  const endpoint = id => `/api/assistant/history${id ? '/' + encodeURIComponent(id) : ''}`;
  const signature = message => JSON.stringify(message, (key, value) => key.startsWith('_history') ? undefined : value);
  function batches(messages) {
    const result = []; let batch = []; let bytes = 0;
    for (const message of messages) {
      const size = new TextEncoder().encode(JSON.stringify(message)).length;
      if (batch.length && (bytes + size > 4 * 1024 * 1024 || batch.length >= 100)) { result.push(batch); batch = []; bytes = 0; }
      batch.push(message); bytes += size;
    }
    result.push(batch); return result;
  }
  window.AssistantHistoryClient = class {
    constructor({ state, normalizeChat, changed, error, saved }) {
      Object.assign(this, { state, normalizeChat, changed, error, saved });
      this.ready = false; this.baselines = new Map(); this.loading = new Map(); this.saving = null; this.timer = null; this.initializing = null;
    }

    async api(url, options = {}) {
      const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), 15000);
      try {
        const response = await fetch(url, { ...options, signal: controller.signal, cache: 'no-store', headers: { 'content-type': 'application/json' } });
        const body = await response.json();
        if (!response.ok) throw Object.assign(new Error(body.error || '聊天记录请求失败'), { status: response.status });
        return body;
      } finally { clearTimeout(timer); }
    }

    metadata(chat) { return Object.fromEntries(fields.map(key => [key, chat[key] ?? (key === 'followupSubmission' ? null : key === 'skillIds' ? [] : '')])); }
    remember(chat) {
      this.baselines.set(chat.id, { metadata: this.metadata(chat), messages: new Map(chat.messages.map(message => [message.id, signature(message)])) });
    }

    async initialize() {
      if (this.initializing) return this.initializing;
      this.initializing = this.start().finally(() => { this.initializing = null; });
      return this.initializing;
    }

    async start() {
      try {
        // Keep the browser copy untouched until the database acknowledges migration.
        await this.api(endpoint());
        for (const pending of this.state.outbox || []) {
          try { await this.api(endpoint(pending.id), { method: 'PATCH', body: JSON.stringify(pending.payload) }); }
          catch (error) { if (error.status !== 410) throw error; }
        }
        for (const chat of this.state.sqliteCache ? [] : this.state.chats) {
          if (!chat.messages.length && !chat.draft && chat.title === '新对话' && !chat.pendingResponse) continue;
          try {
            await this.api(endpoint(chat.id), { method: 'PATCH', body: JSON.stringify({ importOnly: true, changes: { ...this.metadata(chat), pendingResponse: chat.pendingResponse || null } }) });
            for (const batch of batches(chat.messages.map((message, index) => ({ ...message, _legacyIndex: index })))) {
              const result = await this.api(endpoint(chat.id), { method: 'PATCH', body: JSON.stringify({ importOnly: true, messages: batch }) });
              result.messages.forEach((message, index) => Object.assign(chat.messages[batch[index]._legacyIndex], message));
            }
          } catch (error) { if (error.status !== 410) throw error; }
        }
        const { chats, pendingPlans } = await this.api(endpoint());
        if (chats.length) this.state.chats = chats.map(chat => ({ ...this.normalizeChat(chat), messageCount: chat.messageCount, _historyLoaded: false }));
        else {
          this.state.chats = [this.state.chats.find(chat => !chat.messages.length) || this.normalizeChat({ ...this.state.chats[0], messages: [], draft: '', title: '新对话' })];
          this.state.chats[0]._historyLoaded = true;
        }
        if (!this.state.chats.some(chat => chat.id === this.state.activeChatId)) this.state.activeChatId = this.state.chats[0].id;
        if (chats.length) for (const chat of this.state.chats) this.remember(chat);
        const active = this.state.chats.find(chat => chat.id === this.state.activeChatId);
        if (!active._historyLoaded) await this.load(active);
        this.state.sqliteCache = true;
        this.state.outbox = [];
        this.ready = true; this.error(''); this.changed(); this.schedule();
        window.assistantPlans?.resume(pendingPlans || []);
      } catch (error) { this.error(`聊天记录加载失败：${error.message}。请重试，浏览器原记录已保留。`); }
    }

    load(chat, older = false) {
      if (this.loading.has(chat.id)) return this.loading.get(chat.id);
      const operation = (async () => {
        if (older && this.ready) await this.flush();
        const page = await this.api(endpoint(chat.id) + (older && chat._historyBefore != null ? `?before=${chat._historyBefore}` : ''));
        const existing = new Map(chat.messages.map(message => [message.id, message]));
        const messages = page.messages.filter(message => !existing.has(message.id));
        if (older) chat.messages.unshift(...messages);
        else chat.messages = [...messages, ...chat.messages].sort((a, b) => (a._historyPosition ?? Infinity) - (b._historyPosition ?? Infinity));
        if (!chat._historyLoaded) Object.assign(chat, this.normalizeChat({ ...page.chat, messages: chat.messages }));
        chat._historyLoaded = true; chat._historyBefore = page.before; chat._historyHasMore = page.hasMore; chat.messageCount = page.messageCount;
        this.remember(chat);
      })().finally(() => this.loading.delete(chat.id));
      this.loading.set(chat.id, operation); return operation;
    }

    mergePlanMessages(chat, messages) {
      const baseline = this.baselines.get(chat.id);
      if (!baseline || !chat._historyLoaded) return;
      const known = new Set(chat.messages.map(m => m.id));
      for (const message of messages) {
        if (known.has(message.id)) continue;
        baseline.messages.set(message.id, signature(message));
        chat.messages.push(message);
        chat.messageCount = (chat.messageCount || 0) + 1;
        if (chat.updatedAt < message.createdAt) chat.updatedAt = message.createdAt;
      }
      chat.messages.sort((a,b) => (a._historyPosition ?? Infinity) - (b._historyPosition ?? Infinity));
    }

    schedule() {
      if (!this.ready) return;
      clearTimeout(this.timer);
      this.timer = setTimeout(() => { this.timer = null; void this.flush().catch(() => {}); }, 150);
    }

    outbox() {
      return this.state.chats.flatMap(chat => {
        const baseline = this.baselines.get(chat.id);
        const changes = Object.fromEntries(Object.entries(this.metadata(chat)).filter(([key, value]) => !baseline || JSON.stringify(value) !== JSON.stringify(baseline.metadata[key])));
        const messages = chat.messages.filter(message => baseline?.messages.get(message.id) !== signature(message));
        if (baseline && !Object.keys(changes).length && !messages.length) return [];
        return batches(messages).map((messages, index) => ({ id: chat.id, payload: { changes: index ? {} : changes, messages } }));
      });
    }

    async flush() {
      if (!this.ready) throw new Error('聊天记录尚未加载完成');
      clearTimeout(this.timer); this.timer = null;
      if (this.saving) { await this.saving; return this.flush(); }
      this.saving = this.save().finally(() => { this.saving = null; });
      return this.saving;
    }

    async save() {
      try {
        for (const chat of this.state.chats) {
          const baseline = this.baselines.get(chat.id);
          const metadata = this.metadata(chat);
          const changes = Object.fromEntries(Object.entries(metadata).filter(([key, value]) => !baseline || JSON.stringify(value) !== JSON.stringify(baseline.metadata[key])));
          const pending = chat.messages.filter(message => {
            message.id ||= message.role === 'user' && (message.followupId || message.requestId) ? `user:${message.followupId || message.requestId}`
              : message.role === 'assistant' && message.taskId && message.turnId ? `assistant:${message.taskId}:${message.turnId}` : `message:${globalThis.crypto?.randomUUID?.() || Date.now() + '-' + Math.random()}`;
            return baseline?.messages.get(message.id) !== signature(message);
          });
          if (baseline && !Object.keys(changes).length && !pending.length) continue;
          for (const [index, items] of batches(pending).entries()) {
            const snapshots = items.map(message => ({ ...message }));
            const sent = snapshots.map(signature);
            const result = await this.api(endpoint(chat.id), { method: 'PATCH', body: JSON.stringify({ changes: index === 0 ? changes : {}, messages: snapshots }) });
            let saved = this.baselines.get(chat.id);
            if (!saved) { saved = { metadata: {}, messages: new Map() }; this.baselines.set(chat.id, saved); }
            if (index === 0) Object.assign(saved.metadata, metadata);
            result.messages.forEach((message, messageIndex) => {
              const target = chat.messages.find(item => item.id === message.id);
              if (target && signature(target) === sent[messageIndex]) { Object.assign(target, message); saved.messages.set(message.id, signature(message)); }
              else if (target) { target._historyRevision = message._historyRevision; saved.messages.set(message.id, sent[messageIndex]); }
            });
            if (result.messageCount != null) chat.messageCount = result.messageCount;
          }
        }
        this.error('');
        this.saved?.();
      } catch (error) {
        this.error(`聊天记录保存失败：${error.message}。请重试；未保存内容仍保留在当前页面。`);
        throw error;
      }
    }

    keepalive() {
      if (!this.ready) return;
      for (const chat of this.state.chats) {
        const baseline = this.baselines.get(chat.id);
        const changes = Object.fromEntries(Object.entries(this.metadata(chat)).filter(([key, value]) => !baseline || JSON.stringify(value) !== JSON.stringify(baseline.metadata[key])));
        if (!Object.keys(changes).length) continue;
        const body = JSON.stringify({ changes });
        if (new TextEncoder().encode(body).length <= 60000) void fetch(endpoint(chat.id), { method: 'PATCH', headers: { 'content-type': 'application/json' }, body, keepalive: true }).catch(() => {});
      }
    }
  };
})();
