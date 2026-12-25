'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ConfigStore } = require('../src/config-store');
const { createApp } = require('./helpers/create-app');

test('text workspace stores paths and AI state without storing file content', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-text-workspace-'));
  const app = createApp({ store: new ConfigStore(directory), listener: { client: null, async start() {}, async stop() {} } });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    app.terminal.close(); await app.workerClient?.stop(); await new Promise(resolve => app.server.close(resolve)); app.automation.close(); fs.rmSync(directory, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const post = (url, body) => fetch(`${base}${url}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const saved = await post('/api/text-workspace', {
    id: 'text-workspace-test', name: 'server.log', location: { rootPath: directory, relativePath: ['server.log'], kind: 'file' },
    ai: { messages: [{ role: 'assistant', text: '分析完成' }], status: '完成' },
    state: { revision: 2, settings: { keyword: 'ERROR' }, selectedLine: 8 }, blob: 'must-not-be-stored', savedBlob: 'must-not-be-stored',
  });
  assert.equal(saved.status, 200);
  const listed = await (await fetch(`${base}/api/text-workspace`)).json();
  assert.equal(listed.documents.length, 1);
  assert.equal(listed.documents[0].location.rootPath, directory);
  assert.equal(listed.documents[0].ai.messages[0].text, '分析完成');
  assert.equal(app.automation.db.prepare('SELECT COUNT(*) AS count FROM text_workspace_documents').get().count, 1);
  assert.equal(app.automation.db.prepare('SELECT COUNT(*) AS count FROM text_workspace_documents WHERE state_json LIKE \'%must-not-be-stored%\'').get().count, 0);
  const session = await fetch(`${base}/api/text-workspace/session`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ order: ['text-workspace-test'], active: 'text-workspace-test' }) });
  assert.equal(session.status, 200);
  assert.deepEqual((await (await fetch(`${base}/api/text-workspace`)).json()).session.order, ['text-workspace-test']);
  const deleted = await fetch(`${base}/api/text-workspace/text-workspace-test`, { method: 'DELETE' });
  assert.equal((await deleted.json()).ok, true);
  assert.equal((await (await fetch(`${base}/api/text-workspace`)).json()).documents.length, 0);
});
