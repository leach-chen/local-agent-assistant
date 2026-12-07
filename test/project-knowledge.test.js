'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ExecutionStore } = require('../src/execution-store');
const { ExecutionEngine } = require('../src/execution-engine');
const { ConfigStore } = require('../src/config-store');
const { createApp } = require('./helpers/create-app');
const { knowledgeChoices } = require('../src/text-analysis-tools');
const { createDataBackup, parseDataBackup, restoreDataBackup } = require('../src/data-backup');

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-project-knowledge-'));
  const cleanups = [];
  t.after(async () => { for (const cleanup of cleanups) await cleanup(); fs.rmSync(directory, { recursive: true, force: true }); });
  const code = path.join(directory, 'code'); const first = path.join(directory, 'business-reference'); const second = path.join(directory, 'other-reference');
  for (const folder of [code, first, second]) fs.mkdirSync(folder);
  fs.writeFileSync(path.join(first, 'notes.txt'), 'DOCUMENT_BODY_MUST_NOT_BE_PRELOADED');
  const knowledgeBases = [{ path: first, description: '业务开发规范' }, { path: second, description: '其他系统资料' }];
  return { directory, code, first, second, knowledgeBases, cleanups };
}

test('project knowledge selections control CLI and API task context and remain valid after global config changes', async t => {
  const { directory, code, first, second, knowledgeBases, cleanups } = fixture(t);
  const store = new ExecutionStore(directory); cleanups.push(() => store.close());
  store.saveSettings({ enabled: false, enabledMcps: [], knowledgeBases });
  const choices = knowledgeChoices(store.getSettings());
  const project = store.saveAssistantProject({ name: '研发项目', directory: code, knowledgeBaseIds: [choices[0].id] });
  assert.deepEqual(store.getAssistantProject(project.id).knowledgeBaseIds, [choices[0].id]);
  assert.throws(() => store.saveAssistantProject({ name: '无效关联', directory: code, knowledgeBaseIds: ['missing'] }), /所选知识库/);
  const calls = [];
  const engine = new ExecutionEngine({ store, agentRunner: async options => { calls.push(options); return { output: 'ok', sessionId: '' }; } });
  for (const agentMode of ['local', 'api']) {
    store.saveSettings({ ...store.getSettings(), agentMode });
    await engine.assistantChat('根据业务规范开发功能', `project-knowledge-${agentMode}-123456`, { project });
    const prompt = agentMode === 'api' ? calls.at(-1).systemPrompt : calls.at(-1).prompt;
    assert.ok(prompt.includes(JSON.stringify(first))); assert.ok(!prompt.includes(JSON.stringify(second)));
    assert.match(prompt, /当前项目选择的 1 个本地知识库/);
    assert.ok(!prompt.includes('DOCUMENT_BODY_MUST_NOT_BE_PRELOADED'));
    assert.deepEqual(calls.at(-1).progressContext.knowledgeBases, [knowledgeBases[0]]);
    await engine.assistantChat('实现功能', `project-no-knowledge-${agentMode}-123456`, { project: { ...project, knowledgeBaseIds: [] } });
    const none = agentMode === 'api' ? calls.at(-1).systemPrompt : calls.at(-1).prompt;
    assert.match(none, /当前项目未关联本地知识库/); assert.ok(!none.includes(JSON.stringify(first))); assert.ok(!none.includes(JSON.stringify(second)));
  }
  store.saveSettings({ ...store.getSettings(), agentMode: 'local', knowledgeBases: [knowledgeBases[1]] });
  await engine.assistantChat('实现功能', 'project-stale-knowledge-123456', { project });
  assert.deepEqual(calls.at(-1).progressContext.knowledgeBases, [], 'removed knowledge must not silently switch to another configured library');
  await engine.assistantChat('实现功能', 'project-inherited-knowledge-123456', { project: { ...project, knowledgeBaseIds: null } });
  assert.deepEqual(calls.at(-1).progressContext.knowledgeBases, [knowledgeBases[1]]);
});

test('project APIs list configured knowledge and persist selections through creation, edit and chat', async t => {
  const { directory, code, first, second, knowledgeBases, cleanups } = fixture(t);
  const calls = [];
  const app = createApp({ store: new ConfigStore(directory), listener: { client: null, async start() {}, async stop() {} },
    agentRunner: async options => { calls.push(options); return { output: '已参考项目资料', sessionId: '' }; } });
  app.automation.saveSettings({ enabled: false, enabledMcps: [], knowledgeBases });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  cleanups.push(async () => { app.terminal.close(); await app.workerClient?.stop(); await new Promise(resolve => app.server.close(resolve)); app.automation.close(); });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const send = (url, body, method = 'POST') => fetch(base + url, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const { knowledgeBases: choices } = await (await fetch(base + '/api/assistant/knowledge-bases')).json();
  assert.equal(choices.length, 2); assert.equal(choices[0].description, '业务开发规范');
  const created = await send('/api/assistant/projects', { name: '研发', directory: code, knowledgeBaseIds: [choices[0].id] });
  assert.equal(created.status, 200); const { project } = await created.json();
  assert.deepEqual(project.knowledgeBaseIds, [choices[0].id]);
  assert.equal((await send('/api/assistant/projects', { name: '无效', directory: code, knowledgeBaseIds: [first] })).status, 400);
  const renamed = await (await send(`/api/assistant/projects/${project.id}`, { name: '改名' }, 'PATCH')).json();
  assert.deepEqual(renamed.project.knowledgeBaseIds, [choices[0].id]);
  const chat = () => send('/api/assistant/chat', { chatId: 'project-knowledge-http-chat-1234', text: '请按业务规范实现功能', projectId: project.id });
  assert.equal((await chat()).status, 200);
  assert.ok(calls.at(-1).prompt.includes(JSON.stringify(first))); assert.ok(!calls.at(-1).prompt.includes(JSON.stringify(second)));
  await send(`/api/assistant/projects/${project.id}`, { knowledgeBaseIds: [] }, 'PATCH'); await chat();
  assert.deepEqual(calls.at(-1).progressContext.knowledgeBases, []);
  await send(`/api/assistant/projects/${project.id}`, { knowledgeBaseIds: null }, 'PATCH'); await chat();
  assert.equal(calls.at(-1).progressContext.knowledgeBases.length, 2);
});

test('knowledge selection migration preserves projects and supports backups from before and after the change', t => {
  const { directory, code, knowledgeBases, cleanups } = fixture(t);
  const before = new ExecutionStore(directory);
  before.saveSettings({ knowledgeBases });
  const project = before.saveAssistantProject({ name: '原项目', directory: code });
  before.db.exec('ALTER TABLE assistant_projects DROP COLUMN knowledge_base_ids_json; PRAGMA user_version = 30;');
  const legacyBackup = createDataBackup({ store: before, directory }); before.close();
  const after = new ExecutionStore(directory); cleanups.push(() => after.close());
  assert.equal(after.getAssistantProject(project.id).knowledgeBaseIds, null);
  const parsed = parseDataBackup(legacyBackup, after);
  restoreDataBackup({ store: after, directory, backup: parsed, safetyBackup: parsed });
  const ids = [knowledgeChoices(after.getSettings())[0].id];
  after.saveAssistantProject({ ...after.getAssistantProject(project.id), knowledgeBaseIds: ids });
  const backup = parseDataBackup(createDataBackup({ store: after, directory }), after);
  after.deleteAssistantProject(project.id);
  restoreDataBackup({ store: after, directory, backup, safetyBackup: backup });
  assert.deepEqual(after.getAssistantProject(project.id).knowledgeBaseIds, ids);
});
