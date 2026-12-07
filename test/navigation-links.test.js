'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ConfigStore } = require('../src/config-store');
const { ExecutionStore } = require('../src/execution-store');
const { createApp } = require('./helpers/create-app');
const { normalizeNavigationLink } = require('../src/navigation-links');

test('navigation links accept only safe HTTP URLs', () => {
  assert.deepEqual(normalizeNavigationLink({ name: '公司门户', url: 'https://example.test/home', description: '门户' }), {
    name: '公司门户', url: 'https://example.test/home', description: '门户', category: '',
  });
  assert.equal(normalizeNavigationLink({ name: '订单', url: 'https://example.test/orders', category: '业务系统' }).category, '业务系统');
  assert.throws(() => normalizeNavigationLink({ name: '脚本', url: 'javascript:alert(1)' }), /HTTP\/HTTPS/);
  assert.throws(() => normalizeNavigationLink({ name: '带凭证', url: 'https://user:pass@example.test' }), /账号或密码/);
});

test('navigation category migration converts flat category names into stable category IDs', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-navigation-migration-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const oldStore = new ExecutionStore(directory);
  const link = oldStore.saveNavigationLink({ name: '旧网址', url: 'https://example.test/old', description: '', category: '旧系统' });
  const legacyDefault = oldStore.saveNavigationLink({ name: '旧默认网址', url: 'https://example.test/default', description: '', category: '' });
  oldStore.db.prepare('UPDATE navigation_links SET value = ? WHERE id = ?').run(JSON.stringify({ name: link.name, url: link.url, description: '', category: '旧系统', id: link.id }), link.id);
  oldStore.db.prepare('UPDATE navigation_links SET value = ? WHERE id = ?').run(JSON.stringify({ name: legacyDefault.name, url: legacyDefault.url, description: '', category: '', id: legacyDefault.id }), legacyDefault.id);
  oldStore.db.exec(`
    DROP TABLE navigation_categories;
    CREATE TABLE navigation_categories (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL COLLATE NOCASE UNIQUE,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    INSERT INTO navigation_categories VALUES ('legacy-system', '旧系统', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    PRAGMA user_version = 24;
  `);
  oldStore.close();

  const upgraded = new ExecutionStore(directory);
  assert.deepEqual(upgraded.listNavigationCategories().map((category) => category.name), ['旧系统']);
  assert.equal(upgraded.getNavigationLink(link.id).category, '旧系统');
  assert.equal(upgraded.getNavigationLink(link.id).categoryId, 'legacy-system');
  assert.equal(upgraded.getNavigationLink(legacyDefault.id).category, '');
  assert.equal(upgraded.db.pragma('user_version', { simple: true }), 28);
  upgraded.close();
});

test('navigation page and API create, read, update, and delete saved links', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-navigation-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const app = createApp({
    store: new ConfigStore(directory),
    listener: { client: null, async start() {}, async stop() {} },
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve) => app.server.close(resolve));
    app.terminal.close();
    app.automation.close();
  });

  const base = `http://127.0.0.1:${app.server.address().port}`;
  const page = await (await fetch(base)).text();
  assert.match(page, /网址导航/);
  assert.match(page, /也可通过机器人或在线助手添加、查询和打开/);
  assert.match(page, /navigation-categories/);
  assert.match(page, /navigation-subcategories/);
  assert.match(page, /navigation-manage-categories/);
  const style = await (await fetch(`${base}/style.css`)).text();
  assert.match(style, /width: 100%; min-width: 0; max-width: none; height: 40px; flex: 1 1 auto/);
  assert.match(page, /navigation.js/);
  const navigationScript = await fetch(`${base}/navigation.js`);
  assert.equal(navigationScript.status, 200);
  const navigationSource = await navigationScript.text();
  assert.match(navigationSource, /api\/navigation-links/);
  assert.match(navigationSource, /category\.depth === 1/);
  assert.match(navigationSource, /navigation-subcategory-tab/);

  const post = (body) => fetch(`${base}/api/navigation-links`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const createdResponse = await post({ name: '公司 OA', url: 'https://oa.example.test/', description: '办公门户。' });
  assert.equal(createdResponse.status, 200);
  const { link } = await createdResponse.json();
  const listed = await (await fetch(`${base}/api/navigation-links`)).json();
  assert.equal(listed.links.length, 1);
  assert.equal(listed.links[0].id, link.id);
  assert.equal(listed.links[0].category, '');
  assert.ok(listed.links[0].createdAt);
  assert.deepEqual(listed.categories.map((category) => category.name), []);
  assert.equal((await (await fetch(`${base}/api/navigation-links/${link.id}`)).json()).link.description, '办公门户。');

  const updatedResponse = await post({ id: link.id, name: 'OA 工作台', url: 'https://oa.example.test/workbench', description: '统一办公入口。', category: '办公系统' });
  assert.equal((await updatedResponse.json()).link.name, 'OA 工作台');
  const addedCategory = await post({ name: '订单', url: 'https://oa.example.test/orders', category: '业务系统' });
  assert.equal((await addedCategory.json()).link.category, '业务系统');
  const categorized = await (await fetch(`${base}/api/navigation-links`)).json();
  assert.deepEqual(new Set(categorized.categories.map((category) => category.name)), new Set(['办公系统', '业务系统']));
  const officeCategory = categorized.categories.find((category) => category.name === '办公系统');
  const blockedDelete = await fetch(`${base}/api/navigation-categories/${officeCategory.id}`, { method: 'DELETE' });
  assert.equal(blockedDelete.status, 409);
  const renamedCategory = await fetch(`${base}/api/navigation-categories`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: officeCategory.id, name: '办公平台' }),
  });
  assert.equal((await renamedCategory.json()).category.name, '办公平台');
  assert.equal((await (await fetch(`${base}/api/navigation-links`)).json()).links.find((item) => item.id === link.id).category, '办公平台');
  await post({ id: link.id, name: 'OA 工作台', url: 'https://oa.example.test/workbench', category: '' });
  assert.equal((await (await fetch(`${base}/api/navigation-links`)).json()).links.find((item) => item.id === link.id).category, '');
  assert.equal((await fetch(`${base}/api/navigation-categories/${officeCategory.id}`, { method: 'DELETE' })).status, 200);
  assert.equal((await post({ name: '坏链接', url: 'javascript:alert(1)' })).status, 400);
  assert.equal((await fetch(`${base}/api/navigation-links/${link.id}`, { method: 'DELETE' })).status, 200);
  const businessCategory = categorized.categories.find((category) => category.name === '业务系统');
  assert.equal((await fetch(`${base}/api/navigation-categories/${businessCategory.id}`, { method: 'DELETE' })).status, 409);
  const orderLink = categorized.links.find((item) => item.name === '订单');
  assert.equal((await fetch(`${base}/api/navigation-links/${orderLink.id}`, { method: 'DELETE' })).status, 200);
  assert.equal((await fetch(`${base}/api/navigation-categories/${businessCategory.id}`, { method: 'DELETE' })).status, 200);
  assert.equal((await post({ name: '坏分类', url: 'https://example.test', category: 'x'.repeat(81) })).status, 400);
  assert.equal((await (await fetch(`${base}/api/navigation-links`)).json()).links.length, 0);
  assert.equal(app.automation.db.pragma('user_version', { simple: true }), 28);
});

test('navigation categories support exactly two levels and keep links attached by category ID', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-navigation-hierarchy-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = new ExecutionStore(directory);
  t.after(() => store.close());

  const engineering = store.saveNavigationCategory({ name: '研发' });
  const products = store.saveNavigationCategory({ name: '产品' });
  const frontend = store.saveNavigationCategory({ name: '前端', parentId: engineering.id });
  const productFrontend = store.saveNavigationCategory({ name: '前端', parentId: products.id });
  assert.equal(frontend.path, '研发 / 前端');
  assert.equal(productFrontend.path, '产品 / 前端');
  assert.throws(() => store.saveNavigationCategory({ name: '三级', parentId: frontend.id }), /最多支持二级分类/);

  const link = store.saveNavigationLink({ name: '组件库', url: 'https://example.test/ui', categoryId: frontend.id });
  assert.equal(link.categoryId, frontend.id);
  assert.equal(link.categoryPath, '研发 / 前端');
  store.saveNavigationCategory({ id: engineering.id, name: '技术', parentId: '' });
  assert.equal(store.getNavigationLink(link.id).categoryPath, '技术 / 前端');
  assert.throws(() => store.deleteNavigationCategory(engineering.id), /二级分类/);
  assert.throws(() => store.deleteNavigationCategory(frontend.id), /导航移到其他分类/);
});
