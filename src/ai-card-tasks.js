'use strict';

class AiCardTaskRegistry {
  constructor() {
    this.tasks = new Map();
  }

  register(card, cancel = () => {}) {
    const outTrackId = String(card?.outTrackId || '').trim();
    if (!outTrackId) return false;
    this.tasks.set(outTrackId, { card, cancel, cancelled: false });
    return true;
  }

  bind(outTrackId, cancel) {
    const task = this.tasks.get(String(outTrackId || ''));
    if (!task || typeof cancel !== 'function') return false;
    task.cancel = cancel;
    if (task.cancelled) {
      try { task.cancel(); } catch {}
    }
    return true;
  }

  cancel(outTrackId) {
    const task = this.tasks.get(String(outTrackId || ''));
    if (!task || task.cancelled) return null;
    task.cancelled = true;
    try { task.cancel(); } catch {}
    return task;
  }

  complete(outTrackId) {
    return this.tasks.delete(String(outTrackId || ''));
  }
}

module.exports = { AiCardTaskRegistry };
