'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { appPaths } = require('./app-paths');
const { publicStep } = require('./execution-progress');

const validChat = value => typeof value === 'string' && /^[A-Za-z0-9_-]{16,80}$/.test(value);
const MAX_PARTIAL_CHARS = 2 * 1024 * 1024;

class AssistantBackgroundTasks {
  constructor(directory, profile = 'client') {
    if (!['client', 'central'].includes(profile)) throw new Error('任务存储类型无效');
    this.directory = path.join(appPaths(directory).data, 'assistant-tasks', profile);
    this.items = new Map(); this.dirty = new Set(); this.timer = null;
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    for (const name of fs.readdirSync(this.directory)) {
      if (!name.endsWith('.json') || !validChat(name.slice(0, -5))) continue;
      try {
        const item = JSON.parse(fs.readFileSync(path.join(this.directory, name), 'utf8'));
        if (item.chatId !== name.slice(0, -5) || !item.id || !Array.isArray(item.steps)) continue;
        this.items.set(item.chatId, item);
        if (item.status === 'running') {
          item.status = 'interrupted'; item.error = '本地服务已重启，上次任务未完成。已保留收到的回复和执行进度。';
          for (const followup of item.followups || []) if (['queued', 'running', 'steered'].includes(followup.status)) followup.status = 'cancelled';
          item.finishedAt = Date.now(); this.save(item.chatId);
        }
      } catch {}
    }
  }

  get(chatId, { taskId, requestId } = {}) {
    if (!validChat(chatId)) return null;
    const item = this.items.get(chatId);
    if (!item || (taskId && taskId !== item.id) || (requestId && requestId !== item.requestId)) return null;
    return item;
  }

  create({ id, chatId, requestId = '', projectId = '' }) {
    if (!validChat(chatId)) throw new Error('对话标识无效');
    const now = Date.now();
    const item = { id, chatId, requestId, projectId, currentTurnId: requestId || id, followups: [], turns: [], status: 'running', startedAt: now, lastActivityAt: now, text: '', steps: [], revision: 0 };
    this.items.set(chatId, item); this.save(chatId); return item;
  }

  event(chatId, event, data) {
    const item = this.get(chatId); if (!item || item.status !== 'running') return;
    item.revision++; item.lastActivityAt = Date.now();
    if (event === 'followup') item.followups.push(data);
    if (event === 'control') item.followupMode = data.mode;
    if (event === 'followup-update') {
      const followup = item.followups.find(entry => entry.id === data.id);
      if (followup) Object.assign(followup, data);
    }
    if (event === 'turn-start') {
      item.currentTurnId = data.turnId; item.text = ''; item.steps = []; item.truncated = false;
      item.progress = '正在处理补充内容…'; item.turnStartedAt = data.startedAt;
      const followup = item.followups.find(entry => entry.id === data.turnId);
      if (followup) followup.status = 'running';
    }
    if (event === 'turn-done') {
      item.turns.push(data);
      const followup = item.followups.find(entry => entry.id === data.turnId);
      if (followup) followup.status = 'completed';
      for (const entry of item.followups) if (entry.status === 'steered' && entry.appliedTurnId === data.turnId) entry.status = 'completed';
    }
    if (event === 'start') { item.metadata = { ...data }; delete item.metadata.project; item.standingMemory = data.standingMemory; }
    if (event === 'delta') item.text = (item.text + String(data.text || '')).slice(-MAX_PARTIAL_CHARS);
    if (event === 'progress') {
      const step = publicStep(data.step);
      if (step) {
        const index = item.steps.findIndex(entry => entry.id === step.id);
        if (index >= 0) item.steps[index] = step;
        else { item.steps.push(step); if (item.steps.length > 100) { item.steps.shift(); item.truncated = true; } }
        item.progress = step.title;
      }
    }
    if (event === 'done') { item.status = 'completed'; item.result = data; item.text = String(data.text || ''); item.finishedAt = Date.now(); }
    if (event === 'error') {
      item.status = data.stopped ? 'stopped' : 'failed'; item.error = String(data.error || '任务执行失败'); item.finishedAt = Date.now();
      for (const followup of item.followups) if (['queued', 'running', 'steered'].includes(followup.status)) followup.status = 'cancelled';
    }
    this.dirty.add(chatId);
    if (item.status !== 'running' || ['followup', 'followup-update', 'turn-start', 'turn-done'].includes(event)) this.save(chatId);
    else if (!this.timer) {
      this.timer = setTimeout(() => { this.timer = null; for (const id of [...this.dirty]) this.save(id); }, 300);
      this.timer.unref?.();
    }
  }

  snapshot(item) {
    if (!item) return null;
    return { ...item, executionTrace: { steps: item.steps, truncated: Boolean(item.truncated), elapsedMs: Math.max(0, (item.finishedAt || Date.now()) - (item.turnStartedAt || item.startedAt)) } };
  }

  save(chatId) {
    const item = this.get(chatId); if (!item) return;
    const file = path.join(this.directory, `${chatId}.json`); const temporary = `${file}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(item), { mode: 0o600 }); fs.renameSync(temporary, file); this.dirty.delete(chatId);
  }

  remove(chatId) {
    if (!validChat(chatId)) return;
    this.items.delete(chatId); this.dirty.delete(chatId);
    fs.rmSync(path.join(this.directory, `${chatId}.json`), { force: true });
  }

  close() {
    clearTimeout(this.timer); this.timer = null;
    for (const chatId of [...this.dirty]) this.save(chatId);
  }
}

module.exports = { AssistantBackgroundTasks };
