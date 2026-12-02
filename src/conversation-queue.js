'use strict';

// Cancelling a waiter must settle its request immediately without allowing later
// requests to overtake the conversation's still-running task.
function enqueueConversation(queues, key, task, { signal, onProgress } = {}) {
  const previous = queues.get(key) || Promise.resolve();
  if (queues.has(key)) onProgress?.('正在等待本会话的上一项任务，可取消等待…', { phase: 'queued' });
  const ready = new Promise((resolve, reject) => {
    const abort = () => reject(new Error('任务已取消'));
    if (signal?.aborted) { abort(); return; }
    signal?.addEventListener('abort', abort, { once: true });
    previous.catch(() => {}).then(resolve).finally(() => signal?.removeEventListener('abort', abort));
  });
  const current = ready.then(task, (error) => {
    if (signal?.aborted) return task();
    throw error;
  });
  const tail = previous.catch(() => {}).then(() => current).catch(() => {});
  queues.set(key, tail);
  void tail.then(() => { if (queues.get(key) === tail) queues.delete(key); });
  return current;
}

module.exports = { enqueueConversation };
