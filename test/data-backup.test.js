'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { ConfigStore } = require('../src/config-store');
const { WorkerConfigStore } = require('../src/worker-config-store');
const { ExecutionStore } = require('../src/execution-store');
const { createApp } = require('./helpers/create-app');
const {
  createDataBackup,
  parseDataBackup,
  restoreDataBackup,
  saveAutomaticBackup,
} = require('../src/data-backup');

function checksumPayload(backup) {
  const { checksum: _checksum, ...payload } = backup;
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function readBackupFile(backup, filename) {
  const file = backup.files.find((item) => item.path === filename);
  return file ? Buffer.from(file.data, 'base64').toString('utf8') : '';
}

test('Mock rules round-trip with backups and pre-Mock backups restore without stale routes', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mock-import-'));
  const store = new ExecutionStore(directory);
  t.after(() => { store.close(); fs.rmSync(directory, { recursive:true, force:true }); });
  const old = createDataBackup({ store, directory });
  const rules = new (require('../src/mock-rules').MockRules)(store.db, 'client');
  rules.save({ method:'GET', url:'/api/login', enabled:true, scenarios:[{ name:'成功', body:{ ok:true } }] });
  const saved = parseDataBackup(createDataBackup({ store, directory }), store);
  const empty = parseDataBackup(old, store);
  restoreDataBackup({ store, directory, backup:empty, safetyBackup:saved });
  rules.reload();
  assert.equal(rules.list().length, 0);
  restoreDataBackup({ store, directory, backup:saved, safetyBackup:empty });
  rules.reload();
  assert.equal(rules.list()[0].url, '/api/login');
});

test('data backup exports and restores database records and managed files', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-backup-core-'));
  const store = new ExecutionStore(directory);
  t.after(() => { store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  new ConfigStore(directory).write({ clientId: 'backup-client', clientSecret: 'backup-secret' });
  store.saveSettings({ ...store.getSettings(), model: 'backup-model' });
  store.saveMarkdownDocument({ id: 'document-1', title: '备份文档', content: '# 原始内容', categoryId: '' });
  fs.mkdirSync(path.join(directory, 'data', 'assistant-attachments'));
  fs.writeFileSync(path.join(directory, 'data', 'assistant-attachments', 'note.txt'), 'attachment-data');

  const originalBuffer = createDataBackup({ store, directory, appVersion: 'test', mode: 'worker' });
  const original = parseDataBackup(originalBuffer, store);
  assert.equal(original.format, 'local-agent-assistant-data-backup');
  assert.match(readBackupFile(original, 'config/config.json'), /backup-secret/);
  assert.equal(readBackupFile(original, 'data/assistant-attachments/note.txt'), 'attachment-data');

  store.saveSettings({ ...store.getSettings(), model: 'changed-model' });
  store.saveMarkdownDocument({ id: 'document-1', title: '已修改', content: 'changed', categoryId: '' });
  new ConfigStore(directory).write({ clientId: 'changed-client', clientSecret: 'changed-secret' });
  fs.writeFileSync(path.join(directory, 'data', 'assistant-attachments', 'note.txt'), 'changed-attachment');
  const safety = parseDataBackup(createDataBackup({ store, directory }), store);

  restoreDataBackup({ store, directory, backup: original, safetyBackup: safety });
  assert.equal(store.getSettings().model, 'backup-model');
  assert.equal(store.listMarkdownDocuments()[0].title, '备份文档');
  assert.deepEqual(new ConfigStore(directory).read(), { clientId: 'backup-client', clientSecret: 'backup-secret' });
  assert.equal(fs.readFileSync(path.join(directory, 'data', 'assistant-attachments', 'note.txt'), 'utf8'), 'attachment-data');
});

test('backup validation rejects tampering before mutation and failed restore rolls back', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-backup-validation-'));
  const store = new ExecutionStore(directory);
  t.after(() => { store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  store.saveSettings({ ...store.getSettings(), model: 'current-model' });
  const currentBuffer = createDataBackup({ store, directory });
  const safety = parseDataBackup(currentBuffer, store);

  const tampered = JSON.parse(currentBuffer);
  tampered.appVersion = 'tampered';
  assert.throws(() => parseDataBackup(Buffer.from(JSON.stringify(tampered)), store), /校验失败/);
  assert.equal(store.getSettings().model, 'current-model');

  const invalidRow = JSON.parse(currentBuffer);
  const settingsTable = invalidRow.database.tables.find((table) => table.name === 'settings');
  settingsTable.rows[0].value = { unsupported: true };
  invalidRow.checksum = checksumPayload(invalidRow);
  assert.throws(() => parseDataBackup(Buffer.from(JSON.stringify(invalidRow)), store), /数据值无效/);
  assert.equal(store.getSettings().model, 'current-model');

  const restoreTarget = parseDataBackup(currentBuffer, store);
  restoreTarget.database.tables.find((table) => table.name === 'settings').rows.push({
    ...restoreTarget.database.tables.find((table) => table.name === 'settings').rows[0],
  });
  assert.throws(() => restoreDataBackup({ store, directory, backup: restoreTarget, safetyBackup: safety }), /UNIQUE|PRIMARY/);
  assert.equal(store.getSettings().model, 'current-model');

  const saved = saveAutomaticBackup(directory, currentBuffer, new Date('2026-11-25T01:02:03.000Z'));
  assert.match(saved.filename, /^before-restore-2026-11-25T01-02-03-000Z-/);
  assert.deepEqual(fs.readFileSync(saved.path), currentBuffer);
});

test('HTTP import optionally backs up current data, supports direct restore, and blocks active tasks', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-backup-http-'));
  const configStore = new ConfigStore(directory);
  configStore.write({ clientId: 'old-client', clientSecret: 'old-secret' });
  new WorkerConfigStore(directory).write({ directAccessMode: 'all', connectionMode: 'direct' });
  const listener = {
    client: null,
    starts: [],
    async start(credentials) { this.starts.push(credentials); this.client = { connected: true }; },
    async stop() { this.client = null; },
  };
  const app = createApp({ store: configStore, listener });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    app.server.closeAllConnections();
    await new Promise((resolve) => app.server.close(resolve));
    app.terminal.close();
    app.automation.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  app.automation.saveSettings({ ...app.automation.getSettings(), model: 'old-model' });

  const exported = await fetch(`${base}/api/data-backup/export`);
  assert.equal(exported.status, 200);
  assert.match(exported.headers.get('content-disposition'), /^attachment; filename="local-agent-assistant-backup-/);
  assert.equal(exported.headers.get('cache-control'), 'no-store');
  const oldBackupObject = JSON.parse(Buffer.from(await exported.arrayBuffer()));
  oldBackupObject.browserStorage = {
    'local-agent-assistant-chats-v2': '{"chats":["old-chat"]}',
    'local-agent-assistant-conversations-collapsed-v1': 'false',
    'local-agent-assistant-projects-collapsed-v1': '["project-old"]',
  };
  oldBackupObject.checksum = checksumPayload(oldBackupObject);
  const currentBrowserStorage = {
    'local-agent-assistant-chats-v2': '{"chats":["current-chat"]}',
    'local-agent-assistant-conversations-collapsed-v1': 'true',
    'local-agent-assistant-projects-collapsed-v1': '[]',
  };

  app.automation.saveSettings({ ...app.automation.getSettings(), model: 'current-model' });
  configStore.write({ clientId: 'current-client', clientSecret: 'current-secret' });
  const running = app.hub.receive({ text: '正在执行', source: 'web-test' });
  app.hub.setExecutionStatus(running.id, 'running');
  const blocked = await fetch(`${base}/api/data-backup/import`, {
    method: 'POST',
    body: JSON.stringify({ backup: oldBackupObject, currentBrowserStorage, backupBeforeRestore: true }),
  });
  assert.equal(blocked.status, 409);
  assert.deepEqual(fs.readdirSync(path.join(directory, 'backups')), []);
  app.hub.setExecutionStatus(running.id, 'completed');

  const imported = await fetch(`${base}/api/data-backup/import`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ backup: oldBackupObject, currentBrowserStorage, backupBeforeRestore: true }),
  });
  assert.equal(imported.status, 200);
  const result = await imported.json();
  assert.match(result.backupFilename, /^before-restore-/);
  assert.deepEqual(result.browserStorage, oldBackupObject.browserStorage);
  const automaticPath = path.join(directory, 'backups', result.backupFilename);
  assert.equal(fs.existsSync(automaticPath), true);
  const automatic = parseDataBackup(fs.readFileSync(automaticPath), app.automation);
  assert.deepEqual(automatic.browserStorage, currentBrowserStorage);
  assert.match(readBackupFile(automatic, 'config/config.json'), /current-secret/);
  const automaticSettings = automatic.database.tables.find((table) => table.name === 'settings').rows[0];
  assert.equal(JSON.parse(automaticSettings.value).model, 'current-model');

  assert.equal(app.automation.getSettings().model, 'old-model');
  assert.deepEqual(configStore.read(), { clientId: 'old-client', clientSecret: 'old-secret' });
  assert.deepEqual(listener.starts.at(-1), { clientId: 'old-client', clientSecret: 'old-secret' });

  app.automation.saveSettings({ ...app.automation.getSettings(), model: 'direct-restore-current' });
  const backupFilesBeforeDirectRestore = fs.readdirSync(path.join(directory, 'backups')).sort();
  const directRestore = await fetch(`${base}/api/data-backup/import`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ backup: oldBackupObject, currentBrowserStorage, backupBeforeRestore: false }),
  });
  assert.equal(directRestore.status, 200);
  assert.equal((await directRestore.json()).backupFilename, null);
  assert.deepEqual(fs.readdirSync(path.join(directory, 'backups')).sort(), backupFilesBeforeDirectRestore);
  assert.equal(app.automation.getSettings().model, 'old-model');
});
