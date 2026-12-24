'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ConfigStore } = require('../src/config-store');
const { createApp } = require('./helpers/create-app');
const { normalizeMarkdownDocument } = require('../src/markdown-documents');
const { SCHEMA_VERSION } = require('../src/database-schema');

test('Markdown document validation requires a bounded title and allows empty content', () => {
  assert.deepEqual(normalizeMarkdownDocument({ title: '  发布说明 ', content: '# v1\n\n内容' }), {
    title: '发布说明', content: '# v1\n\n内容', categoryId: '',
  });
  assert.throws(() => normalizeMarkdownDocument({ title: '', content: '内容' }), /文档标题/);
  assert.deepEqual(normalizeMarkdownDocument({ title: '空文档', content: '' }), {
    title: '空文档', content: '', categoryId: '',
  });
  assert.throws(() => normalizeMarkdownDocument({ title: '过长', content: 'x'.repeat(500_001) }), /500,000/);
});

test('Markdown preview API creates, lists, updates, opens, and deletes local documents', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-markdown-documents-'));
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
  assert.match(page, /markdown-document-list/);
  assert.match(page, /markdown-category-filter/);
  assert.match(page, /id="markdown-document-search"/);
  assert.ok(page.indexOf('id="markdown-document-search"') < page.indexOf('id="markdown-new"'));
  assert.match(page, /markdown-manage-categories/);
  assert.match(page, /markdown-category-dialog/);
  assert.doesNotMatch(page, /id="markdown-save"/);
  assert.match(page, /data-markdown-view="both"/);
  assert.ok(page.indexOf('data-markdown-view="both"') < page.indexOf('id="markdown-title"'));
  assert.ok(page.indexOf('id="markdown-title"') < page.indexOf('id="markdown-status"'));
  const script = await (await fetch(`${base}/markdown.js`)).text();
  assert.match(script, /api\/markdown-documents/);
  assert.match(script, /markdown-document-more/);
  assert.match(script, /renameDocument/);
  assert.match(script, /moveDocument/);
  assert.match(script, /api\/markdown-categories/);
  assert.match(script, /documentSearch\.addEventListener\('input'/);
  assert.match(script, /重命名/);
  assert.match(script, /event\.metaKey/);
  assert.match(script, /event\.ctrlKey/);

  const post = (body) => fetch(`${base}/api/markdown-documents`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.equal((await post({ title: '', content: '内容' })).status, 400);

  const blankResponse = await post({ title: '未命名文档', content: '' });
  assert.equal(blankResponse.status, 200);
  const blankDocument = (await blankResponse.json()).document;
  assert.equal(blankDocument.content, '');
  assert.equal((await fetch(`${base}/api/markdown-documents/${blankDocument.id}`, { method: 'DELETE' })).status, 200);

  const categoryResponse = await fetch(`${base}/api/markdown-categories`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: '项目资料' }),
  });
  assert.equal(categoryResponse.status, 200);
  const category = (await categoryResponse.json()).category;
  assert.equal(category.name, '项目资料');
  assert.equal(category.documentCount, 0);

  const createdResponse = await post({ title: '项目说明', content: '# 项目\n\n第一版', categoryId: category.id });
  assert.equal(createdResponse.status, 200);
  const { document } = await createdResponse.json();
  assert.ok(document.id);
  assert.ok(document.createdAt);
  assert.equal(document.title, '项目说明');
  assert.equal(document.categoryId, category.id);
  assert.equal(document.categoryName, '项目资料');

  const listed = await (await fetch(`${base}/api/markdown-documents`)).json();
  assert.equal(listed.documents.length, 1);
  assert.equal(listed.documents[0].id, document.id);
  assert.equal(listed.documents[0].categoryId, category.id);
  assert.equal(listed.categories[0].documentCount, 1);
  assert.equal(Object.hasOwn(listed.documents[0], 'content'), false);

  const bodySearch = await (await fetch(`${base}/api/markdown-documents?q=${encodeURIComponent('第一版')}`)).json();
  assert.deepEqual(bodySearch.documents.map((item) => item.id), [document.id]);
  assert.equal(Object.hasOwn(bodySearch.documents[0], 'content'), false);
  const missingBodySearch = await (await fetch(`${base}/api/markdown-documents?q=${encodeURIComponent('正文不存在')}`)).json();
  assert.deepEqual(missingBodySearch.documents, []);

  const blockedDelete = await fetch(`${base}/api/markdown-categories/${category.id}`, { method: 'DELETE' });
  assert.equal(blockedDelete.status, 409);

  const opened = await (await fetch(`${base}/api/markdown-documents/${document.id}`)).json();
  assert.equal(opened.document.content, '# 项目\n\n第一版');

  const updated = await post({ id: document.id, title: '项目说明（更新）', content: '# 项目\n\n第二版', categoryId: category.id });
  assert.equal(updated.status, 200);
  assert.equal((await updated.json()).document.content, '# 项目\n\n第二版');

  const moved = await post({ id: document.id, title: '项目说明（更新）', content: '# 项目\n\n第二版', categoryId: '' });
  assert.equal(moved.status, 200);
  assert.equal((await moved.json()).document.categoryId, '');
  assert.equal((await fetch(`${base}/api/markdown-categories/${category.id}`, { method: 'DELETE' })).status, 200);

  assert.equal((await fetch(`${base}/api/markdown-documents/${document.id}`, { method: 'DELETE' })).status, 200);
  assert.equal((await fetch(`${base}/api/markdown-documents/${document.id}`)).status, 404);
  assert.deepEqual((await (await fetch(`${base}/api/markdown-documents`)).json()).documents, []);
  assert.equal(app.automation.db.pragma('user_version', { simple: true }), SCHEMA_VERSION);
});
