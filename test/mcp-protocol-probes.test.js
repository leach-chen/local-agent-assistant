'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { ExecutionStore } = require('../src/execution-store');
const { createMarkdownWritingTools } = require('../src/markdown-ai');

test('analysis MCP rejects an optional Codex discovery probe with Method not found and still initializes', () => {
  const requests = [{ jsonrpc: '2.0', id: 0, method: 'server/discover', params: {} }, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }];
  const result = spawnSync(process.execPath, [path.join(__dirname, '../src/text-analysis-mcp.js')], { input: requests.map(item => JSON.stringify(item)).join('\n') + '\n', encoding: 'utf8', windowsHide: true, timeout: 5000 });
  assert.equal(result.status, 0);
  const replies = result.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(replies[0].error.code, -32601); assert.equal(replies[0].result, undefined);
  assert.equal(replies[1].result.protocolVersion, '2025-03-26');
  assert.ok(replies[2].result.tools.some(tool => tool.name === 'log_overview'));
});

test('writing MCP supports standard initialization after the Codex discovery probe over HTTP', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'writing-mcp-probe-'));
  const store = new ExecutionStore(directory); let tools;
  try {
    const document = store.saveMarkdownDocument({ title: '测试', content: '原文', categoryId: '' });
    tools = await createMarkdownWritingTools({ store, documentId: document.id, requestWrite: proposal => proposal.commit() });
    const request = async (id, method, params = {}) => {
      const response = await fetch(tools.config.url, { method: 'POST', headers: { ...tools.config.headers, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id, method, params }) });
      assert.equal(response.status, 200); return response.json();
    };
    const probe = await request(0, 'server/discover'); assert.equal(probe.error.code, -32601); assert.equal(probe.result, undefined);
    const initialized = await request(1, 'initialize', { protocolVersion: '2025-03-26' }); assert.equal(initialized.result.protocolVersion, '2025-03-26');
    const listed = await request(2, 'tools/list'); assert.ok(listed.result.tools.some(tool => tool.name === 'update_document'));
    const read = await request(3, 'tools/call', { name: 'read_document', arguments: {} }); assert.equal(JSON.parse(read.result.content[0].text).lines[0].text, '原文');
  } finally { tools?.close(); store.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});
