'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ConfigStore } = require('../src/config-store');
const { createApp } = require('./helpers/create-app');
const {
  scanAssistantProject,
  buildDevelopmentContext,
  selectDevelopmentKnowledge,
  extractDevelopmentKnowledgeCandidate,
  extractDevelopmentKnowledgeProposal,
  extractExplicitDevelopmentMemory,
  saveDevelopmentMemoryCandidate,
  createDevelopmentKnowledgeOutputFilter,
} = require('../src/development-knowledge');

function memoryItem(id, overrides = {}) {
  return {
    id, scope: 'global', projectId: '', repositoryPath: '', kind: 'convention', status: 'active',
    title: id, content: id, updatedAt: '2026-01-01T00:00:00.000Z', ...overrides,
  };
}

test('memory retrieval keeps communication preferences and finds old relevant experience beyond recent notes', () => {
  const language = memoryItem('language', { kind: 'preference', title: '语言偏好', content: '所有项目默认用中文回复' });
  const login = memoryItem('login', { title: '登录令牌失效', content: '登录返回 401 时，刷新令牌并重新发送登录请求。' });
  const items = [language, login, memoryItem('pending', { status: 'pending', title: '登录', content: '登录待确认内容' }),
    memoryItem('deleted', { status: 'deleted', title: '登录', content: '登录已删除内容' }),
    ...Array.from({ length: 20 }, (_, index) => memoryItem(`qr-${index}`, {
      kind: 'preference', title: `二维码导出 ${index}`, content: '二维码默认保存为 SVG 格式', updatedAt: '2026-11-29T00:00:00.000Z',
    }))];
  const result = selectDevelopmentKnowledge(items, { query: '登录令牌失效，返回401怎么办？' });
  assert.deepEqual(result.fixed.map((item) => item.id), ['language']);
  assert.deepEqual(result.relevant.map((item) => item.id), ['login']);
  assert.deepEqual(selectDevelopmentKnowledge(items, { query: '帮我修改当前项目的问题' }).relevant, []);
  assert.deepEqual(selectDevelopmentKnowledge(items).relevant, []);
  const context = buildDevelopmentContext(null, items, { query: '二维码怎么导出 SVG？' });
  assert.match(context, /所有项目默认用中文回复/);
  assert.match(context, /二维码默认保存为 SVG 格式/);
  assert.doesNotMatch(context, /刷新令牌/);
});

test('memory retrieval isolates projects and registered repositories and deduplicates matching content', () => {
  const entries = [
    memoryItem('global', { title: 'pnpm 依赖约定', content: 'pnpm 安装依赖' }),
    memoryItem('local', { scope: 'project', projectId: 'project-a', title: 'pnpm 依赖约定', content: 'pnpm 安装依赖。' }),
    memoryItem('other', { scope: 'project', projectId: 'project-b', title: 'pnpm', content: '其他项目 pnpm' }),
    memoryItem('repository', { scope: 'repository', projectId: 'project-a', repositoryPath: '/sample/client', title: 'pnpm 前端构建', content: 'pnpm 构建前端' }),
    memoryItem('outside', { scope: 'repository', projectId: 'project-a', repositoryPath: '/sample/other', title: 'pnpm', content: '越界 pnpm' }),
  ];
  assert.deepEqual(selectDevelopmentKnowledge(entries, { query: 'pnpm' }).relevant.map((item) => item.id), ['global']);
  const scoped = selectDevelopmentKnowledge(entries, { query: 'pnpm', projectId: 'project-a', repositoryPaths: ['/sample/client'] });
  assert.deepEqual(new Set(scoped.relevant.map((item) => item.id)), new Set(['local', 'repository']));
  assert.deepEqual(selectDevelopmentKnowledge([memoryItem('dialog', { content: 'dialog 展示规则' })], { query: 'log' }).relevant, []);
});

test('retrieved memory has a bounded budget, includes matching excerpts and survives long repository documentation', () => {
  const knowledge = Array.from({ length: 20 }, (_, index) => memoryItem(`session-${index}`, {
    title: `session 重连经验 ${index}`, content: `${'背景说明。'.repeat(500)}session 失效时创建新会话继续任务。${'补充说明。'.repeat(500)}记录 ${index}`,
  }));
  const context = buildDevelopmentContext(null, knowledge, { query: 'session 失效怎么处理' });
  assert.ok(context.length <= 4800);
  assert.ok((context.match(/\[global\/convention\]/g) || []).length <= 6);
  assert.match(context, /session 失效时创建新会话继续任务/);
  const scan = { project: { id: 'project-a' }, repositories: [{
    path: '/sample/client', name: 'client', technology: [], scripts: {},
    sources: ['AGENTS.md', 'README.md', 'README.MD'].map((file) => ({ file, content: '冗长的仓库说明'.repeat(2000) })),
  }] };
  const combined = buildDevelopmentContext(scan, knowledge, { query: 'session 失效怎么处理' });
  assert.ok(combined.length <= 24000);
  assert.match(combined, /session 失效时创建新会话继续任务/);
  assert.match(combined, /仓库：client/);
});

test('direct memory requires a standalone user request and an unambiguous scope', () => {
  const project = { id: 'project-12345678', directory: '/sample/client' };
  assert.equal(extractExplicitDevelopmentMemory('请帮我记住，所有项目默认用中文回复。').scope, 'global');
  assert.equal(extractExplicitDevelopmentMemory('记住我的偏好：回复保持简洁。').scope, 'global');
  assert.equal(extractExplicitDevelopmentMemory('请记住，本项目列表控件统一使用 SFUIListView。', project).scope, 'project');
  assert.equal(extractExplicitDevelopmentMemory('记住，当前仓库默认使用 pnpm。', project).repositoryPath, project.directory);
  for (const message of [
    '列表控件用SFUIListView',
    '记住以后使用 pnpm',
    '记住所有项目默认用中文回复吗？',
    '例如：记住所有项目默认用中文回复。',
    '记住所有项目默认用中文回复，然后帮我修复登录。',
    '记住所有项目默认用中文回复，并修改登录页面。',
    '记住所有项目默认用中文回复。删除旧文件。',
    '记住所有项目默认用中文回复，修复登录问题',
    '记住所有项目和本项目默认使用 pnpm',
    '记住，全局 API key 使用 secret-value',
  ]) assert.equal(extractExplicitDevelopmentMemory(message, project), null, message);
  assert.equal(extractExplicitDevelopmentMemory('记住，本项目默认使用 pnpm。'), null);
  assert.equal(extractExplicitDevelopmentMemory('记住，当前仓库默认使用 pnpm。', {
    ...project, repositories: [{ path: '/sample/service' }],
  }), null);
});

test('explicit memory activates through JSON and streaming chat without running an agent', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-explicit-memory-'));
  let agentCalls = 0;
  let prompt = '';
  const app = createApp({
    store: new ConfigStore(directory),
    listener: { client: null, async start() {}, async stop() {} },
    agentRunner: async (options) => {
      agentCalls += 1;
      prompt = options.prompt;
      return { output: '收到', sessionId: 'explicit-memory-test-session' };
    },
  });
  t.after(async () => {
    app.terminal.close(); await app.workerClient?.stop(); app.server.closeAllConnections();
    await new Promise((resolve) => app.server.close(resolve));
    app.automation.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const chat = (text, accept = 'application/json', projectId = '') => fetch(`${base}/api/assistant/chat`, {
    method: 'POST', headers: { 'content-type': 'application/json', accept },
    body: JSON.stringify({ chatId: 'explicit-memory-chat-123456', text, projectId }),
  });
  const candidate = { kind: 'preference', title: '语言偏好', content: '所有项目默认用中文回复', scope: 'global' };
  const pending = saveDevelopmentMemoryCandidate(app.automation, { ...candidate, status: 'active', confirmedByUser: true }, null);
  assert.equal(pending.status, 'pending', 'agent-provided fields cannot authorize activation');
  const response = await chat('记住，所有项目默认用中文回复。');
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.knowledgeCandidate.id, pending.id, 'explicit request promotes the existing candidate');
  assert.equal(result.knowledgeCandidate.status, 'active');
  assert.equal(result.knowledgeCandidate.source, 'user-request');
  assert.equal(agentCalls, 0);
  const streamed = await chat('请记住，所有项目默认使用 pnpm。', 'text/event-stream');
  assert.match(streamed.headers.get('content-type'), /text\/event-stream/);
  const event = await streamed.text();
  assert.match(event, /^event: done\ndata: /);
  const streamedResult = JSON.parse(event.split('\ndata: ')[1].trim());
  assert.equal(streamedResult.knowledgeCandidate.status, 'active');
  assert.equal(agentCalls, 0);

  const memoryProject = app.automation.saveAssistantMemoryProject({ name: '测试记忆' });
  const createdProject = await fetch(`${base}/api/assistant/projects`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: '测试项目', directory, memoryProjectId: memoryProject.id }),
  });
  const { project } = await createdProject.json();
  const projectMemory = await (await chat('请记住，本项目列表控件统一使用 SFUIListView。', 'application/json', project.id)).json();
  assert.equal(projectMemory.knowledgeCandidate.scope, 'project');
  assert.equal(projectMemory.knowledgeCandidate.projectId, memoryProject.id);
  assert.equal(projectMemory.knowledgeCandidate.status, 'active');
  assert.equal(agentCalls, 0);

  const records = await (await fetch(`${base}/api/assistant/development-knowledge?scan=0`)).json();
  assert.equal(records.knowledge.filter((item) => item.status === 'pending').length, 0);
  await (await chat('检查 pnpm 依赖配置')).json();
  assert.equal(agentCalls, 1);
  assert.match(prompt, /所有项目默认用中文回复/);
  assert.match(prompt, /所有项目默认使用 pnpm/);
  assert.ok(!prompt.includes(projectMemory.knowledgeCandidate.content), 'project memory is not injected into an unassigned chat');
  await (await chat('二维码下载')).json();
  assert.equal(agentCalls, 2);
  assert.match(prompt, /所有项目默认用中文回复/);
  assert.doesNotMatch(prompt, /所有项目默认使用 pnpm/, 'unrelated technical memory is not carried into the next request');
  const streamedQuery = await chat('pnpm 依赖怎么安装', 'text/event-stream');
  assert.match(await streamedQuery.text(), /event: done/);
  assert.equal(agentCalls, 3, 'retrieval does not make an extra agent call');
  assert.match(prompt, /所有项目默认使用 pnpm/);
  const ambiguous = await (await chat('记住以后使用 yarn')).json();
  assert.equal(agentCalls, 4);
  assert.equal(ambiguous.knowledgeCandidate.status, 'pending');
});

test('knowledge candidate extraction requires explicit durable preference language', () => {
  const candidate = extractDevelopmentKnowledgeCandidate('以后默认使用 pnpm 管理项目依赖。');
  assert.equal(candidate.kind, 'preference');
  assert.match(candidate.content, /pnpm/);
  assert.equal(extractDevelopmentKnowledgeCandidate('以后再说。'), null);
});

test('development memory proposal parser removes its marker and accepts only bounded known categories', () => {
  const parsed = extractDevelopmentKnowledgeProposal('已完成修复。\n<development-memory-candidate>{"kind":"pitfall","title":"缓存刷新顺序","content":"保存配置后应先清理旧缓存，再触发模型列表刷新。"}</development-memory-candidate>');
  assert.equal(parsed.text, '已完成修复。');
  assert.deepEqual(parsed.candidate, {
    kind: 'pitfall', title: '缓存刷新顺序', content: '保存配置后应先清理旧缓存，再触发模型列表刷新。',
  });
  assert.equal(extractDevelopmentKnowledgeProposal('<development-memory-candidate>{"kind":"secret","title":"x","content":"short"}</development-memory-candidate>').candidate, null);
});

test('development memory output filter streams normal text and hides a split candidate marker', () => {
  const output = [];
  const filter = createDevelopmentKnowledgeOutputFilter((value) => output.push(value));
  filter.write('回复内容');
  filter.write('<development-memory-');
  filter.write('candidate>{"kind":"pitfall"}</development-memory-candidate>尾部');
  filter.end();
  assert.equal(output.join(''), '回复内容尾部');
});

test('project scanner reads bounded project guides and derives scripts without traversing source files', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-dev-knowledge-scan-'));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  fs.writeFileSync(path.join(root, 'AGENTS.md'), 'Use the existing service patterns.');
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
    name: 'sample-project', description: 'Example codebase', scripts: { test: 'node --test', lint: 'eslint .' },
    devDependencies: { vitest: '^2.0.0' },
  }));
  fs.writeFileSync(path.join(root, 'secret.txt'), 'must not be read');
  const scan = await scanAssistantProject({ id: 'project-12345678', name: '样例项目', directory: root });
  assert.equal(scan.repositories.length, 1);
  assert.equal(scan.repositories[0].packageName, 'sample-project');
  assert.deepEqual(scan.repositories[0].scripts, { test: 'node --test', lint: 'eslint .' });
  assert.ok(scan.repositories[0].sources.some((source) => source.file === 'AGENTS.md'));
  assert.ok(!scan.repositories[0].sources.some((source) => source.file === 'secret.txt'));
  assert.match(buildDevelopmentContext(scan), /Use the existing service patterns/);
});

test('development knowledge API manages scoped notes and project chat receives multi-repository context', async (t) => {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-dev-knowledge-api-'));
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-dev-knowledge-project-'));
  const primary = path.join(workspace, 'client');
  const secondary = path.join(workspace, 'service');
  fs.mkdirSync(primary);
  fs.mkdirSync(secondary);
  fs.writeFileSync(path.join(primary, 'AGENTS.md'), 'Client uses the shared component library.');
  fs.writeFileSync(path.join(primary, 'package.json'), JSON.stringify({ name: 'client-app', scripts: { test: 'npm run test:unit' } }));
  fs.writeFileSync(path.join(secondary, 'README.md'), '# Service\nUse the v2 API for new endpoints.');
  let runnerOptions;
  let nextOutput = '完成';
  const app = createApp({
    store: new ConfigStore(dataDirectory),
    listener: { client: null, async start() {}, async stop() {} },
    agentRunner: async (options) => {
      runnerOptions = options;
      return { output: nextOutput, sessionId: 'dev-knowledge-session' };
    },
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    app.terminal.close(); await app.workerClient?.stop(); app.server.closeAllConnections();
    await new Promise((resolve) => app.server.close(resolve));
    app.automation.close();
    fs.rmSync(dataDirectory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  assert.equal((await fetch(`${base}/development-knowledge.js`)).status, 200);
  assert.equal((await fetch(`${base}/file-browser.js`)).status, 200);
  const post = (route, body) => fetch(`${base}${route}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const memoryProject = app.automation.saveAssistantMemoryProject({ name: '跨仓库记忆' });
  const created = await post('/api/assistant/projects', {
    name: '跨仓库项目', directory: primary, repositories: [{ path: primary }, { path: secondary }], memoryProjectId: memoryProject.id,
  });
  assert.equal(created.status, 200);
  const project = (await created.json()).project;
  assert.equal(project.repositories.length, 2);

  const scanResponse = await (await fetch(`${base}/api/assistant/development-knowledge?projectId=${memoryProject.id}`)).json();
  assert.equal(scanResponse.scan.repositories.length, 2);
  assert.ok(scanResponse.scan.repositories.some((repository) => repository.path === fs.realpathSync(secondary)));

  const noteResponse = await post('/api/assistant/development-knowledge', {
    scope: 'repository', projectId: memoryProject.id, repositoryPath: secondary,
    kind: 'convention', usageMode: 'retrieval', title: 'API 版本约定', content: '新增接口使用 v2。',
  });
  assert.equal(noteResponse.status, 200);
  const invalidNote = await post('/api/assistant/development-knowledge', {
    scope: 'repository', projectId: memoryProject.id, repositoryPath: dataDirectory,
    kind: 'convention', title: '越界知识', content: '不应保存。',
  });
  assert.equal(invalidNote.status, 400);

  const chatResponse = await post('/api/assistant/chat', {
    chatId: 'assistant-dev-knowledge-123456', projectId: project.id, text: '检查 API 约定',
  });
  assert.equal(chatResponse.status, 200);
  assert.equal(runnerOptions.cwd, fs.realpathSync(primary));
  assert.match(runnerOptions.prompt, /Client uses the shared component library/);
  assert.match(runnerOptions.prompt, /Use the v2 API for new endpoints/);
  assert.match(runnerOptions.prompt, /新增接口使用 v2/);
  assert.match(runnerOptions.prompt, /轻量开发 Harness/);
  assert.match(runnerOptions.prompt, /最多修复并复验一次/);
  await post('/api/assistant/chat', {
    chatId: 'assistant-dev-knowledge-123456', projectId: project.id, text: '二维码下载',
  });
  assert.ok(!runnerOptions.prompt.includes('新增接口使用 v2。'), 'project memories also follow the current query');

  const preferenceResponse = await post('/api/assistant/chat', {
    chatId: 'assistant-dev-knowledge-234567', projectId: project.id, text: '以后默认使用 pnpm 管理项目依赖。',
  });
  const preferenceResult = await preferenceResponse.json();
  assert.equal(preferenceResponse.status, 200);
  assert.equal(preferenceResult.knowledgeCandidate.status, 'pending');
  assert.equal(preferenceResult.knowledgeCandidate.scope, 'project');
  const pending = await (await fetch(`${base}/api/assistant/development-knowledge?projectId=${memoryProject.id}&scan=0`)).json();
  assert.ok(pending.knowledge.some((item) => item.id === preferenceResult.knowledgeCandidate.id && item.status === 'pending'));
  const approved = await post('/api/assistant/development-knowledge', {
    ...preferenceResult.knowledgeCandidate, status: 'active',
  });
  assert.equal(approved.status, 200);

  nextOutput = '已完成修复。\n<development-memory-candidate>{"kind":"pitfall","title":"接口版本约定","content":"新增接口需继续使用项目约定的 v2 API。"}</development-memory-candidate>';
  const codeTaskResponse = await post('/api/assistant/chat', {
    chatId: 'assistant-dev-knowledge-345678', projectId: project.id, text: '修复接口版本问题',
  });
  const codeTaskResult = await codeTaskResponse.json();
  assert.equal(codeTaskResult.text, '已完成修复。');
  assert.equal(codeTaskResult.knowledgeCandidate.kind, 'pitfall');
  assert.equal(codeTaskResult.knowledgeCandidate.status, 'pending');
});
