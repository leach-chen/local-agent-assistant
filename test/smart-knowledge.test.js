'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ConfigStore } = require('../src/config-store');
const { createApp } = require('./helpers/create-app');
const { normalizeSmartFavorite, normalizeSmartExperience } = require('../src/smart-knowledge');

test('smart knowledge normalizers validate text and normalize tags', () => {
  assert.deepEqual(normalizeSmartFavorite({ title: '  灵感 ', content: '内容', tags: '想法,工作' }), {
    title: '灵感', content: '内容', description: '', tags: ['想法', '工作'],
  });
  assert.deepEqual(normalizeSmartFavorite({ content: '仅保存内容' }), {
    title: '', content: '仅保存内容', description: '', tags: [],
  });
  assert.deepEqual(normalizeSmartExperience({ title: '经验', problem: '现象', solution: '处理', tags: ['排查'] }), {
    title: '经验', problem: '现象', cause: '', solution: '处理', tags: ['排查'],
  });
  assert.throws(() => normalizeSmartFavorite({ title: '标题', content: 'x'.repeat(20001) }), /收藏内容/);
  assert.throws(() => normalizeSmartExperience({ title: '经验', problem: '', solution: '处理' }), /问题描述/);
});

test('smart knowledge search retrieves Chinese keyword fragments by relevance', () => {
  const { searchItems } = require('../src/smart-knowledge');
  const results = searchItems([
    { title: '消息监听异常', problem: 'Stream 连接断开后收不到新消息', tags: ['钉钉'] },
    { title: 'JSON格式化', problem: '解析 JSON 文本', tags: ['工具'] },
  ], '机器人消息一直收不到', ['title', 'problem', 'tags']);
  assert.equal(results[0].title, '消息监听异常');
  assert.equal(results.length, 1);
  assert.equal(searchItems(results, '', ['title']).length, 1);
});

test('smart favorites and experiences API create, search, update, and delete records', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-smart-knowledge-'));
  const app = createApp({
    store: new ConfigStore(directory),
    listener: { client: null, async start() {}, async stop() {} },
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await app.workerClient?.stop(); app.server.closeAllConnections();
    await new Promise((resolve) => app.server.close(resolve));
    app.terminal.close();
    app.automation.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${app.server.address().port}`;
  const page = await (await fetch(base)).text();
  assert.match(page, /用户收藏/);
  assert.match(page, /问题沉淀/);
  assert.match(page, /也可通过机器人或在线助手添加、查询和管理/);
  assert.match(page, /也可通过机器人或在线助手沉淀、查询和管理经验/);
  const libraryScript = await fetch(`${base}/smart-library.js`);
  assert.equal(libraryScript.status, 200);

  const post = (endpoint, body) => fetch(`${base}/api/${endpoint}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const favoriteResponse = await post('smart-favorites', {
    content: '运行 local-agent start', tags: ['部署'],
  });
  assert.equal(favoriteResponse.status, 200);
  const { favorite } = await favoriteResponse.json();
  assert.equal(favorite.title, '');
  assert.ok(favorite.createdAt);
  assert.deepEqual((await (await fetch(`${base}/api/smart-favorites`)).json()).favorites.map((item) => item.id), [favorite.id]);
  const favoriteSearch = await (await fetch(`${base}/api/smart-favorites?q=${encodeURIComponent('local-agent 部署')}`)).json();
  assert.deepEqual(favoriteSearch.favorites.map((item) => item.id), [favorite.id]);
  assert.equal((await post('smart-favorites', { id: favorite.id, title: '启动命令', content: 'local-agent start', tags: [] })).status, 200);
  assert.equal((await post('smart-favorites', { title: '无内容', content: '' })).status, 400);

  const experienceResponse = await post('smart-experiences', {
    title: '回调断开', problem: '收不到新消息', cause: 'Stream 连接断开', solution: '重连并观察连接状态', tags: ['机器人'],
  });
  assert.equal(experienceResponse.status, 200);
  const { experience } = await experienceResponse.json();
  assert.ok(experience.createdAt);
  assert.deepEqual((await (await fetch(`${base}/api/smart-experiences`)).json()).experiences.map((item) => item.id), [experience.id]);
  const experienceSearch = await (await fetch(`${base}/api/smart-experiences?q=${encodeURIComponent('Stream 重连')}`)).json();
  assert.deepEqual(experienceSearch.experiences.map((item) => item.id), [experience.id]);
  assert.equal((await fetch(`${base}/api/smart-experiences/${experience.id}`, { method: 'DELETE' })).status, 200);
  assert.equal((await fetch(`${base}/api/smart-favorites/${favorite.id}`, { method: 'DELETE' })).status, 200);
  assert.equal(app.automation.db.pragma('user_version', { simple: true }), require('../src/database-schema').SCHEMA_VERSION);
});
