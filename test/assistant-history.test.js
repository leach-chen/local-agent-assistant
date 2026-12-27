'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { createHash } = require('node:crypto');
const { ExecutionStore } = require('../src/execution-store');
const { AssistantHistory } = require('../src/assistant-history');
const { APPLICATION_ID, SCHEMA_SQL, ASSISTANT_HISTORY_SQL } = require('../src/database-schema');
const { createDataBackup, parseDataBackup, restoreDataBackup } = require('../src/data-backup');
const CHAT = 'history-chat-12345678';

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-history-'));
  const store = new ExecutionStore(directory);
  t.after(() => { store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  return { directory, store, history: new AssistantHistory(store.db, 'client') };
}

test('history stores ten thousand messages without trimming and pages by an indexed cursor', t => {
  const { directory, store, history } = fixture(t);
  history.saveChat(CHAT, { title: '完整历史' });
  for (let offset = 0; offset < 10000; offset += 100) history.sync(CHAT, { messages: Array.from({ length: 100 }, (_, index) => ({
    id: `row:${offset + index}`, role: index % 2 ? 'assistant' : 'user', text: `message ${offset + index}`, createdAt: '2026-01-01T00:00:00Z',
  })) });
  const latest = history.page(CHAT);
  assert.equal(latest.messageCount, 10000); assert.equal(latest.messages.length, 50); assert.equal(latest.messages[0].text, 'message 9950');
  const older = history.page(CHAT, latest.before);
  assert.equal(older.messages.at(-1).text, 'message 9949');
  assert.equal(history.page(CHAT, 2).messages[0].text, 'message 0');
  assert.match(JSON.stringify(store.db.prepare('EXPLAIN QUERY PLAN SELECT * FROM assistant_chat_messages WHERE profile=? AND chat_id=? AND position<? ORDER BY position DESC LIMIT 50').all('client', CHAT, 1000)), /assistant_chat_messages_page/);
  const backup = parseDataBackup(createDataBackup({ store, directory }), store);
  history.remove(CHAT);
  restoreDataBackup({ store, directory, backup, safetyBackup: backup });
  assert.equal(history.page(CHAT).messageCount, 10000);
});

test('partial pages and stale clients cannot replace other messages, server replies or deleted chats', t => {
  const { store, history } = fixture(t);
  history.sync(CHAT, { changes: { title: '保留标题' }, messages: [{ id: 'user:first', role: 'user', text: 'original' }] });
  const stale = history.page(CHAT).messages[0];
  history.saveMessage(CHAT, { ...stale, text: 'newer' });
  history.sync(CHAT, { changes: { draft: 'draft' }, messages: [{ ...stale, text: 'stale' }, { id: 'user:second', role: 'user', text: 'second' }] });
  assert.equal(history.page(CHAT).messages[0].text, 'newer');
  assert.equal(history.page(CHAT).chat.title, '保留标题');
  history.saveMessage(CHAT, { id: 'answer', role: 'assistant', text: 'confirmed answer' }, { server: true });
  const answer = history.page(CHAT).messages.at(-1);
  history.sync(CHAT, { messages: [{ ...answer, text: 'old browser content' }] });
  assert.equal(history.page(CHAT).messages.at(-1).text, 'confirmed answer');
  const central = new AssistantHistory(store.db, 'central');
  assert.deepEqual(central.list(), []);
  history.remove(CHAT);
  assert.throws(() => history.sync(CHAT, { messages: [stale] }), { statusCode: 410 });
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM assistant_chat_messages').get().count, 0);
});

test('repeated legacy imports are idempotent and completed turns precede queued followups', t => {
  const { history } = fixture(t);
  const legacy = { changes: { title: 'Imported' }, importOnly: true, messages: [{ role: 'user', text: 'old' }] };
  history.sync(CHAT, legacy); history.sync(CHAT, legacy);
  assert.equal(history.page(CHAT).messageCount, 1);
  history.saveMessage(CHAT, { id: 'user:request', role: 'user', text: 'task' }, { server: true });
  history.saveMessage(CHAT, { id: 'user:followup', role: 'user', text: 'supplement' }, { server: true });
  history.saveMessage(CHAT, { id: 'answer:request', role: 'assistant', text: 'done' }, { server: true, after: ['user:request'] });
  assert.deepEqual(history.page(CHAT).messages.map(item => item.text), ['old', 'task', 'done', 'supplement']);
});

test('public version one databases and backups upgrade without losing existing data', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'history-upgrade-'));
  fs.mkdirSync(path.join(directory, 'data'));
  const old = new Database(path.join(directory, 'data', 'execution.sqlite'));
  old.exec(SCHEMA_SQL.replace(ASSISTANT_HISTORY_SQL, ''));
  old.prepare('INSERT INTO settings(id,value) VALUES(1,?)').run(JSON.stringify({ model: 'keep-model' }));
  old.pragma(`application_id = ${APPLICATION_ID}`); old.pragma('user_version = 1'); old.close();
  const store = new ExecutionStore(directory);
  t.after(() => { store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  assert.equal(store.getSettings().model, 'keep-model'); assert.equal(store.db.pragma('user_version', { simple: true }), require('../src/database-schema').SCHEMA_VERSION);
  const backup = JSON.parse(createDataBackup({ store, directory }));
  backup.database.schemaVersion = 1;
  backup.database.tables = backup.database.tables.filter(table => !['assistant_chats', 'assistant_chat_messages'].includes(table.name));
  const { checksum, ...payload } = backup;
  backup.checksum = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  const upgraded = parseDataBackup(Buffer.from(JSON.stringify(backup)), store);
  assert.equal(upgraded.database.schemaVersion, require('../src/database-schema').SCHEMA_VERSION);
  assert.ok(upgraded.database.tables.some(table => table.name === 'assistant_chats'));
});
