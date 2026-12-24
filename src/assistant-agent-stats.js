'use strict';

function getAgentUsageStats({ db, profile, agentId, tasks, now = Date.now() }) {
  // Use the target saved with each reply, never the chat's current selection:
  // a conversation can switch roles between turns.
  const rows = db.prepare(`SELECT m.chat_id,
    json_extract(m.value, '$.id') AS id, json_extract(m.value, '$.taskId') AS task_id,
    json_extract(m.value, '$.turnId') AS turn_id, json_extract(m.value, '$.role') AS role,
    json_extract(m.value, '$.startedAt') AS started_at, json_extract(m.value, '$.createdAt') AS created_at,
    json_extract(m.value, '$.stopped') AS stopped, json_extract(m.value, '$.interrupted') AS interrupted
    FROM assistant_chat_messages m JOIN assistant_chats c ON c.profile=m.profile AND c.id=m.chat_id
    WHERE m.profile=? AND c.deleted_at='' AND json_extract(m.value, '$.assistantTarget.id')=?
      AND json_type(m.value, '$.taskId')='text'
      AND json_extract(m.value, '$.role') IN ('assistant', 'error') ORDER BY m.sequence`).iterate(profile, agentId);
  const executions = new Map();
  const key = (chat, task, turn) => JSON.stringify([chat, task, turn]);
  for (const row of rows) {
    executions.set(key(row.chat_id, row.task_id || row.id, row.turn_id || row.id), {
      chat: row.chat_id, at: row.started_at || row.created_at,
      status: row.role === 'assistant' ? 'completed' : row.stopped || row.interrupted ? 'stopped' : 'failed',
    });
  }
  for (const task of tasks?.items.values() || []) {
    if (task.status !== 'running' || task.metadata?.assistantTarget?.id !== agentId) continue;
    const entryKey = key(task.chatId, task.id, task.currentTurnId);
    if (!executions.has(entryKey)) executions.set(entryKey, { chat: task.chatId, at: task.turnStartedAt || task.startedAt, status: 'running' });
  }
  const stats = { agentId, totalExecutions: executions.size, activeConversations: 0, recentActivityCount: 0,
    lastActiveDate: null, successfulExecutions: 0, failedExecutions: 0, runningExecutions: 0, stoppedExecutions: 0, successRate: null };
  const conversations = new Set();
  let latest = 0;
  for (const entry of executions.values()) {
    conversations.add(entry.chat);
    const timestamp = typeof entry.at === 'number' ? entry.at : Date.parse(entry.at);
    if (Number.isFinite(timestamp) && timestamp <= now) {
      if (timestamp >= now - 7 * 24 * 60 * 60 * 1000) stats.recentActivityCount++;
      latest = Math.max(latest, timestamp);
    }
    if (entry.status === 'completed') stats.successfulExecutions++;
    else if (entry.status === 'failed') stats.failedExecutions++;
    else if (entry.status === 'stopped') stats.stoppedExecutions++;
    else stats.runningExecutions++;
  }
  stats.activeConversations = conversations.size;
  stats.lastActiveDate = latest ? new Date(latest).toISOString() : null;
  const finished = stats.successfulExecutions + stats.failedExecutions;
  if (finished) stats.successRate = Math.round(stats.successfulExecutions * 100 / finished);
  return stats;
}

module.exports = { getAgentUsageStats };
