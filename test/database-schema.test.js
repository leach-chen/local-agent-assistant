'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { createHash } = require('node:crypto');
const { ExecutionStore } = require('../src/execution-store');
const { SCHEMA_VERSION, APPLICATION_ID } = require('../src/database-schema');
const { createDataBackup, parseDataBackup } = require('../src/data-backup');

function directory(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-public-schema-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('a fresh database creates the complete first public schema and reopens without rewriting data', t => {
  const root = directory(t);
  const first = new ExecutionStore(root);
  assert.equal(first.db.pragma('user_version', { simple: true }), SCHEMA_VERSION);
  assert.equal(first.db.pragma('application_id', { simple: true }), APPLICATION_ID);
  const tables = first.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => row.name);
  assert.equal(tables.length, 29);
  assert.ok(tables.includes('assistant_agent_groups'));
  assert.ok(tables.includes('scoped_agent_sessions'));
  assert.ok(!tables.includes('agent_sessions'));
  assert.ok(!first.db.pragma('table_info(assistant_projects)').some(column => column.name === 'assistant_target'));
  first.saveSettings({ ...first.getSettings(), model: 'my-model', enabledMcps: [] });
  first.close();
  const reopened = new ExecutionStore(root);
  try {
    assert.equal(reopened.getSettings().model, 'my-model');
    assert.deepEqual(reopened.getSettings().enabledMcps, []);
    assert.deepEqual(reopened.db.pragma('integrity_check'), [{ integrity_check: 'ok' }]);
  } finally { reopened.close(); }
});

for (const version of [0, 1, 30, 33]) {
  test(`old test database ${version} is rejected without modifying its tables or data`, t => {
    const root = directory(t);
    fs.mkdirSync(path.join(root, 'data'));
    const file = path.join(root, 'data', 'execution.sqlite');
    const old = new Database(file);
    old.exec('CREATE TABLE test_records (value TEXT); INSERT INTO test_records VALUES (\'keep-me\');');
    old.pragma(`user_version = ${version}`);
    old.close();
    assert.throws(() => new ExecutionStore(root), error =>
      error.code === 'DATABASE_SCHEMA_UNSUPPORTED' && /--data-dir/.test(error.message));
    const unchanged = new Database(file);
    try {
      assert.equal(unchanged.pragma('user_version', { simple: true }), version);
      assert.deepEqual(unchanged.prepare('SELECT * FROM test_records').all(), [{ value: 'keep-me' }]);
      assert.equal(unchanged.prepare("SELECT count(*) AS count FROM sqlite_master WHERE type = 'table'").get().count, 1);
    } finally { unchanged.close(); }
  });
}

test('backup import accepts the public schema and rejects old schema and format versions', t => {
  const root = directory(t);
  const store = new ExecutionStore(root);
  try {
    const current = JSON.parse(createDataBackup({ store, directory: root }));
    assert.equal(current.version, 1);
    assert.equal(current.database.schemaVersion, SCHEMA_VERSION);
    assert.equal(parseDataBackup(Buffer.from(JSON.stringify(current)), store).database.tables.length, 29);
    for (const schemaVersion of [30, 31, 32, 33]) {
      const backup = structuredClone(current);
      backup.database.schemaVersion = schemaVersion;
      const { checksum, ...payload } = backup;
      backup.checksum = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
      assert.throws(() => parseDataBackup(Buffer.from(JSON.stringify(backup)), store), /数据库版本不兼容/);
    }
    const oldFormat = { ...current, version: 2 };
    assert.throws(() => parseDataBackup(Buffer.from(JSON.stringify(oldFormat)), store), /格式或版本不受支持/);
  } finally { store.close(); }
});

test('settings store accepts current keys without persisting unknown or retired configuration', t => {
  const store = new ExecutionStore(directory(t));
  try {
    store.saveSettings({ model: 'selected-model', unusedTestOption: true, playwrightMcpEnabled: true });
    const settings = store.getSettings();
    assert.equal(settings.model, 'selected-model');
    assert.deepEqual(settings.enabledMcps, ['playwright', 'local-agent']);
    assert.equal(Object.hasOwn(settings, 'unusedTestOption'), false);
    assert.equal(Object.hasOwn(settings, 'playwrightMcpEnabled'), false);
    const saved = JSON.parse(store.db.prepare('SELECT value FROM settings WHERE id = 1').get().value);
    assert.equal(Object.hasOwn(saved, 'unusedTestOption'), false);
  } finally { store.close(); }
});

test('version five projects and backups default to general assistant and retain saved role choices', t => {
  const root = directory(t);
  const old = new ExecutionStore(root);
  const project = old.saveAssistantProject({ name: 'demo', directory: root });
  old.db.exec('ALTER TABLE assistant_projects DROP COLUMN default_assistant_target');
  old.db.pragma('user_version = 5');
  const backup = createDataBackup({ store: old, directory: root });
  old.close();
  const store = new ExecutionStore(root);
  try {
    assert.equal(store.getAssistantProject(project.id).defaultAssistantTarget, 'project');
    const table = parseDataBackup(backup, store).database.tables.find(item => item.name === 'assistant_projects');
    assert.equal(table.rows[0].default_assistant_target, 'project');
    const agent = store.saveAssistantAgent({ name: '研发助手', instructions: '开发功能' });
    store.saveAssistantProject({ ...project, defaultAssistantTarget: agent.id });
    assert.equal(store.saveAssistantProject({ id: project.id, name: 'renamed', directory: root }).defaultAssistantTarget, agent.id);
    assert.throws(() => store.saveAssistantProject({ ...project, defaultAssistantTarget: 'missing' }), /不存在或已停用/);
  } finally { store.close(); }
});

test('version four projects retain their command after database and backup upgrades', t => {
  const root = directory(t);
  const old = new ExecutionStore(root);
  const project = old.saveAssistantProject({ name: 'demo', directory: root });
  old.db.exec("ALTER TABLE assistant_projects DROP COLUMN run_configs_json; ALTER TABLE assistant_projects ADD COLUMN run_command TEXT NOT NULL DEFAULT ''; UPDATE assistant_projects SET run_command = 'npm run dev';");
  old.db.pragma('user_version = 4');
  const backup = createDataBackup({ store: old, directory: root });
  old.close();
  const store = new ExecutionStore(root);
  try {
    const configs = [{ name: '运行项目', command: 'npm run dev' }];
    assert.deepEqual(store.getAssistantProject(project.id).runConfigs, configs);
    const table = parseDataBackup(backup, store).database.tables.find(item => item.name === 'assistant_projects');
    assert.deepEqual(JSON.parse(table.rows[0].run_configs_json), configs);
  } finally { store.close(); }
});

test('version six keeps the project default target when adding plans to database and backup', t => {
  const root = directory(t);
  const old = new ExecutionStore(root);
  const agent = old.saveAssistantAgent({ name: '测试', instructions: '检查项目' });
  const project = old.saveAssistantProject({ name: 'demo', directory: root, defaultAssistantTarget: agent.id });
  old.db.exec('DROP TABLE assistant_plans');
  old.db.pragma('user_version = 6');
  const backup = createDataBackup({ store: old, directory: root });
  old.close();
  const store = new ExecutionStore(root);
  try {
    assert.equal(store.getAssistantProject(project.id).defaultAssistantTarget, agent.id);
    assert.deepEqual(store.db.prepare('SELECT * FROM assistant_plans').all(), []);
    const { tables } = parseDataBackup(backup, store).database;
    assert.deepEqual(tables.find(item => item.name === 'assistant_plans').rows, []);
    assert.equal(tables.find(item => item.name === 'assistant_projects').rows[0].default_assistant_target, agent.id);
  } finally { store.close(); }
});

test('version seven keeps plans and adds an empty board during database and backup upgrades', t => {
  const root = directory(t);
  const old = new ExecutionStore(root);
  const saved = { profile: 'client', chat_id: 'example', value: '{"status":"draft"}' };
  old.db.prepare('INSERT INTO assistant_plans VALUES (@profile, @chat_id, @value)').run(saved);
  old.db.exec('DROP TABLE workbench_issues');
  old.db.pragma('user_version = 7');
  const backup = createDataBackup({ store: old, directory: root });
  old.close();
  const store = new ExecutionStore(root);
  try {
    assert.deepEqual(store.db.prepare('SELECT * FROM assistant_plans').all(), [saved]);
    assert.deepEqual(store.db.prepare('SELECT * FROM workbench_issues').all(), []);
    const { tables } = parseDataBackup(backup, store).database;
    assert.deepEqual(tables.find(item => item.name === 'assistant_plans').rows, [saved]);
    assert.deepEqual(tables.find(item => item.name === 'workbench_issues').rows, []);
  } finally { store.close(); }
});

test('version eight preserves chats, plans and cards while adding robot task routing', t => {
  const root = directory(t);
  const old = new ExecutionStore(root);
  old.db.prepare('INSERT INTO assistant_plans VALUES (?,?,?)').run('client','sample','{"status":"draft"}');
  old.db.exec('DROP TABLE robot_development'); old.db.pragma('user_version = 8');
  const backup = createDataBackup({store:old,directory:root}); old.close();
  const store = new ExecutionStore(root);
  try {
    assert.equal(store.db.pragma('user_version',{simple:true}),9);
    assert.equal(store.db.prepare('SELECT value FROM assistant_plans').get().value,'{"status":"draft"}');
    assert.deepEqual(store.db.prepare('SELECT * FROM robot_development').all(),[]);
    const tables=parseDataBackup(backup,store).database.tables;
    assert.deepEqual(tables.find(t=>t.name==='robot_development').rows,[]);
  } finally {store.close();}
});
