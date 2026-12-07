'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ConfigStore } = require('../src/config-store');
const { ExecutionStore } = require('../src/execution-store');
const { createApp } = require('./helpers/create-app');
const { createProjectMcpRuntime } = require('../src/project-mcp');
const { createDataBackup, parseDataBackup, restoreDataBackup } = require('../src/data-backup');

function directory(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-memory-projects-'));
  const cleanups = [];
  t.after(async () => { for (const cleanup of cleanups) await cleanup(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, cleanups };
}

test('existing project memories become independent once and survive deletion of their former code project', (t) => {
  const { root, cleanups } = directory(t);
  const before = new ExecutionStore(root);
  const project = before.saveAssistantProject({ name: '原有项目', directory: root });
  const note = before.saveAssistantDevelopmentKnowledge({ scope: 'project', projectId: project.id, kind: 'convention', title: '原有记忆', content: '保留已积累的项目经验', status: 'active' });
  before.db.exec('DROP INDEX assistant_projects_memory; ALTER TABLE assistant_projects DROP COLUMN memory_project_id; DROP TABLE assistant_memory_projects; PRAGMA user_version = 28;');
  before.close();
  const after = new ExecutionStore(root);
  cleanups.push(() => after.close());
  assert.equal(after.getAssistantProject(project.id).memoryProjectId, project.id);
  assert.equal(after.getAssistantMemoryProject(project.id).name, project.name);
  after.deleteAssistantProject(project.id);
  assert.equal(after.getAssistantDevelopmentKnowledge(note.id).content, note.content);
  assert.equal(after.getAssistantMemoryProject(project.id).linkedProjects.length, 0);
});

test('several code projects share independent memory, which survives removal and backup restore', (t) => {
  const { root, cleanups } = directory(t);
  const store = new ExecutionStore(root);
  cleanups.push(() => store.close());
  const memory = store.saveAssistantMemoryProject({ name: '物流研发', description: '移动端通用约定' });
  assert.equal(store.listAssistantProjects().length, 0);
  const first = store.saveAssistantProject({ name: '需求一', directory: root, memoryProjectId: memory.id });
  const second = store.saveAssistantProject({ name: '需求二', directory: root, memoryProjectId: memory.id });
  const note = store.saveAssistantDevelopmentKnowledge({ scope: 'project', projectId: memory.id, kind: 'convention', title: '列表控件', content: '列表使用 SFUIListView', status: 'active' });
  assert.equal(store.getAssistantMemoryProject(memory.id).linkedProjects.length, 2);
  assert.throws(() => store.deleteAssistantMemoryProject(memory.id), /先解除/);
  assert.throws(() => store.saveAssistantProject({ name: '无效关联', directory: root, memoryProjectId: 'missing-project' }), /不存在/);
  const backup = parseDataBackup(createDataBackup({ store, directory: root }), store);
  store.deleteAssistantProject(first.id);
  store.deleteAssistantProject(second.id);
  assert.equal(store.getAssistantDevelopmentKnowledge(note.id).content, note.content);
  assert.equal(store.getAssistantMemoryProject(memory.id).linkedProjects.length, 0);
  assert.throws(() => store.deleteAssistantMemoryProject(memory.id), /移走或删除/);
  restoreDataBackup({ store, directory: root, backup, safetyBackup: backup });
  assert.equal(store.getAssistantMemoryProject(memory.id).description, '移动端通用约定');
  assert.equal(store.getAssistantMemoryProject(memory.id).linkedProjects.length, 2);
  assert.equal(store.getAssistantProject(first.id).memoryProjectId, memory.id);
  assert.equal(store.getAssistantDevelopmentKnowledge(note.id).projectId, memory.id);
});

test('memory MCP resolves the code project association and leaves unlinked project candidates unassigned', (t) => {
  const { root, cleanups } = directory(t);
  const runtime = createProjectMcpRuntime({ directory: root, profile: 'default', interactionOnly: true,
    taskId: 'memory-linked-task', chatId: 'memory-linked-chat', developmentMemory: { projectId: 'code-project-one' } });
  cleanups.push(() => runtime.store.close());
  const memory = runtime.store.saveAssistantMemoryProject({ name: '共享经验' });
  runtime.store.saveAssistantProject({ id: 'code-project-one', name: '代码项目', directory: root, memoryProjectId: memory.id });
  const saved = runtime.callTool('local_agent_save_development_memory', {
    scope: 'project', kind: 'convention', title: '依赖安装', content: '依赖使用 pnpm 安装',
  });
  assert.equal(saved.knowledge.projectId, memory.id);
  assert.equal(saved.knowledge.status, 'pending');
  const unlinked = createProjectMcpRuntime({ directory: root, profile: 'default', interactionOnly: true,
    taskId: 'memory-unlinked-task', chatId: 'memory-unlinked-chat', developmentMemory: {} });
  cleanups.push(() => unlinked.store.close());
  const pending = unlinked.callTool('local_agent_save_development_memory', {
    scope: 'project', kind: 'convention', title: '缓存策略', content: '缓存采用 Redis',
  });
  assert.equal(pending.knowledge.status, 'pending');
  assert.equal(pending.knowledge.scope, 'project');
  assert.equal(pending.knowledge.projectId, '');
});

test('memory project APIs use explicit links for retrieval, saving and independent deletion', async (t) => {
  const { root, cleanups } = directory(t);
  let prompt = '';
  let calls = 0;
  const app = createApp({ store: new ConfigStore(root),
    listener: { client: null, async start() {}, async stop() {} },
    agentRunner: async (options) => { prompt = options.prompt; calls += 1; return { output: '收到', sessionId: 'memory-association-session' }; },
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  cleanups.push(async () => { await new Promise((resolve) => app.server.close(resolve)); app.automation.close(); });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const request = (route, body, method = 'POST') => fetch(`${base}${route}`, {
    method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const memory = (await (await request('/api/assistant/memory-projects', { name: '共享记忆' })).json()).project;
  assert.equal((await (await fetch(`${base}/api/assistant/projects`)).json()).projects.length, 0);
  const first = (await (await request('/api/assistant/projects', { name: '需求开发', directory: root, memoryProjectId: memory.id })).json()).project;
  const second = (await (await request('/api/assistant/projects', { name: '问题排查', directory: root, memoryProjectId: memory.id })).json()).project;
  assert.notEqual(first.id, second.id);
  const chat = (projectId, text) => request('/api/assistant/chat', { projectId, text, chatId: 'memory-association-chat-1234' });
  const receipt = await (await chat(first.id, '记住，本项目列表控件统一使用 SFUIListView。')).json();
  assert.equal(receipt.knowledgeCandidate.status, 'active');
  assert.equal(receipt.knowledgeCandidate.projectId, memory.id);
  assert.equal(calls, 0);
  await (await chat(second.id, '实现列表控件')).json();
  assert.match(prompt, /本项目列表控件统一使用 SFUIListView/);
  assert.equal(calls, 1);
  const memoryNotes = await (await fetch(`${base}/api/assistant/development-knowledge?projectId=${memory.id}&scan=0`)).json();
  assert.equal(memoryNotes.knowledge.length, 1);
  assert.equal((await request(`/api/assistant/projects/${first.id}`, null, 'DELETE')).status, 200);
  assert.equal((await fetch(`${base}/api/assistant/development-knowledge/${receipt.knowledgeCandidate.id}`)).status, 200);
  const renamed = await request(`/api/assistant/memory-projects/${memory.id}`, { name: '长期研发记忆' }, 'PATCH');
  assert.equal(renamed.status, 200);
  const listed = await (await fetch(`${base}/api/assistant/projects`)).json();
  assert.equal(listed.projects[0].memoryProjectName, '长期研发记忆');
  assert.equal((await request(`/api/assistant/memory-projects/${memory.id}`, null, 'DELETE')).status, 409);
  await request(`/api/assistant/projects/${second.id}`, { memoryProjectId: '' }, 'PATCH');
  await (await chat(second.id, '实现列表控件')).json();
  assert.ok(!prompt.includes(receipt.knowledgeCandidate.content));
  const unassigned = await (await chat(second.id, '记住，本项目默认使用 pnpm。')).json();
  assert.equal(unassigned.knowledgeCandidate.scope, 'project');
  assert.equal(unassigned.knowledgeCandidate.projectId, '');
  assert.equal(unassigned.knowledgeCandidate.status, 'pending');
  const moveToGlobal = await request('/api/assistant/development-knowledge', { ...receipt.knowledgeCandidate, scope: 'global' });
  assert.equal(moveToGlobal.status, 200);
  assert.equal((await request(`/api/assistant/memory-projects/${memory.id}`, null, 'DELETE')).status, 200);
  assert.equal((await fetch(`${base}/api/assistant/development-knowledge/${receipt.knowledgeCandidate.id}`)).status, 200);
});
