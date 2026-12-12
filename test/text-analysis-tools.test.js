'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createAnalysisTools, knowledgeChoices, selectedKnowledge, scopedPath, experienceRequested, isGreeting } = require('../src/text-analysis-tools');
const { createMcpToolRuntime } = require('../src/mcp-tool-runtime');
const { createMcpInvocation } = require('../src/builtin-mcp-registry');
const { runModelApi } = require('../src/model-api-runner');

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'analysis-tools-'));
  const root = path.join(directory, '代码库'); fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'pool.js'), 'const timeout = 30000;\nthrow new Error("POOL_TIMEOUT");\n');
  fs.mkdirSync(path.join(directory, 'outside')); fs.writeFileSync(path.join(directory, 'outside', 'secret.txt'), 'SECRET');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const settings = { knowledgeBases: [{ path: root, description: '数据库连接池实现' }] };
  return { directory, root, settings, roots: selectedKnowledge(settings) };
}

test('analysis roots are selected by configured IDs and reject traversal, absolute paths and junction escapes', async t => {
  const { directory, root, settings, roots } = fixture(t);
  assert.deepEqual(selectedKnowledge(settings, []), []);
  assert.equal(selectedKnowledge(settings, [roots[0].id]).length, 1);
  assert.equal(knowledgeChoices(settings)[0].description, '数据库连接池实现');
  assert.throws(() => selectedKnowledge(settings, ['unknown']), { statusCode: 400 });
  for (const file of ['../outside/secret.txt', path.join(directory, 'outside', 'secret.txt'), 'C:\\Windows\\system.ini']) await assert.rejects(scopedPath(roots[0], file));
  fs.symlinkSync(path.join(directory, 'outside'), path.join(root, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(scopedPath(roots[0], 'escape/secret.txt'), /之外/);
  const evidence = [];
  const tools = await createAnalysisTools({ roots, onEvidence: item => evidence.push(item) }); t.after(() => tools.close());
  const found = await tools.callTool('search_code', { rootId: roots[0].id, query: 'POOL_TIMEOUT' });
  assert.equal(found.matches.length, 1); assert.equal(found.matches[0].lines[0].line, 2);
  const read = await tools.callTool('read_code', { rootId: roots[0].id, file: 'pool.js', startLine: 2, count: 1 });
  assert.equal(read.sourceId, found.matches[0].sourceId); assert.match(read.lines[0].text, /POOL_TIMEOUT/);
  assert.ok(evidence.every(item => item.kind === 'code' && item.file === 'pool.js'));
  await assert.rejects(tools.callTool('read_code', { rootId: 'unknown', file: 'pool.js' }), /未关联/);
  await assert.rejects(tools.callTool('read_code', { rootId: roots[0].id, file: 'escape/secret.txt' }), /之外/);
});

test('greetings never retrieve, and experience writes require explicit current-message intent and are idempotent', async t => {
  for (const question of ['你好', 'hello!', '测试一下']) assert.equal(isGreeting(question), true);
  for (const question of ['请保存到问题沉淀', '把这次解决经验保存下来']) assert.equal(experienceRequested(question), true);
  for (const question of ['你好', '怎么保存到问题沉淀', '不要保存经验', '分析故障']) assert.equal(experienceRequested(question), false);
  let reads = 0; let writes = 0;
  const greeting = await createAnalysisTools({ retrievalAllowed: false, requestLog: () => { reads++; }, searchExperiences: () => { reads++; } }); t.after(() => greeting.close());
  for (const [name, args] of [['log_overview', {}], ['search_experiences', { query: 'timeout' }], ['search_code', { rootId: 'x', query: 'x' }]]) await assert.rejects(greeting.callTool(name, args), /无需检索/);
  await assert.rejects(greeting.callTool('save_experience', {}), /没有要求保存/); assert.equal(reads, 0);
  const experience = { id: 'experience-test', title: '连接池超时', problem: 'timeout', cause: 'connection leak', solution: 'close connections', tags: [] };
  const tools = await createAnalysisTools({ saveExperience: input => { writes++; return { ...experience, ...input }; }, searchExperiences: () => [experience], readExperience: id => id === experience.id ? experience : null }); t.after(() => tools.close());
  const results = await tools.callTool('search_experiences', { query: 'timeout' }); assert.equal(results.matches[0].id, experience.id);
  assert.equal((await tools.callTool('read_experience', { id: experience.id })).cause, 'connection leak');
  const saved = await tools.callTool('save_experience', { title: '连接池超时' }); assert.equal(saved.saved, true);
  await tools.callTool('save_experience', { title: '重复请求' }); assert.equal(writes, 1);
});

test('log analysis attachment reader is task-scoped and keeps images as MCP image content', async t => {
  const { directory } = fixture(t); const imagePath = path.join(directory, 'screen.png'); fs.writeFileSync(imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const attachment = { id: 'image-attachment', path: imagePath, filename: 'screen.png', mimeType: 'image/png', size: 4 };
  const tools = await createAnalysisTools({ attachments: [attachment] }); t.after(() => tools.close());
  assert.ok(JSON.parse(tools.config.env.TEXT_ANALYSIS_TOOLS).some(tool => tool.name === 'read_attachment'));
  const result = await tools.callTool('read_attachment', { attachmentId: attachment.id });
  assert.deepEqual(result.content[0], { type: 'image', mimeType: 'image/png', data: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64') });
  await assert.rejects(tools.callTool('read_attachment', { attachmentId: 'outside' }), /不属于本次任务/);
});

test('CLI MCP and model API share bounded on-demand log and knowledge tools', async t => {
  const { roots } = fixture(t); let logReads = 0;
  const document = { name: 'log.txt', revision: 3, totalLines: 10 };
  const tools = await createAnalysisTools({ roots, document, requestLog: async () => { logReads++; return { ...document, lines: [{ line: 8, text: 'ERROR POOL_TIMEOUT' }] }; } }); t.after(() => tools.close());
  const context = { textAnalysis: tools.config };
  for (const agent of ['codex', 'claude', 'tddc', 'opencode']) assert.match(JSON.stringify(createMcpInvocation(agent, ['__text_analysis'], context)), /text-analysis-mcp/);
  const runtime = await createMcpToolRuntime(['__text_analysis'], context); t.after(() => runtime.close());
  assert.deepEqual(runtime.startupErrors, []); assert.equal(logReads, 0);
  assert.match((await runtime.callTool('read_log', { startLine: 8, count: 1 })).content, /POOL_TIMEOUT/); assert.equal(logReads, 1);
  let round = 0;
  const server = http.createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk; const input = JSON.parse(body);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (round++ === 0) {
      assert.ok(input.tools.some(tool => tool.function.name === 'search_code'));
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call-log', type: 'function', function: { name: 'read_log', arguments: '{"startLine":8,"count":1}' } }] } }] })}\n\n`);
    } else {
      assert.match(input.messages.find(message => message.role === 'tool').content, /POOL_TIMEOUT/);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '第 8 行连接池超时' } }] })}\n\n`);
    }
    res.end('data: [DONE]\n\n');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); t.after(() => { server.closeAllConnections(); server.close(); });
  const result = await runModelApi({ protocol: 'openai', baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'test', model: 'test', prompt: '分析超时', enabledMcps: ['__text_analysis'], mcpContext: context });
  assert.match(result.output, /第 8 行/); assert.equal(logReads, 2);
  const rejected = await fetch(tools.config.env.TEXT_ANALYSIS_URL, { method: 'POST', body: '{}' }); assert.equal(rejected.status, 403);
});
