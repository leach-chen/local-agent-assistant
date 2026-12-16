'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { READ_ATTACHMENT_TOOL, readAttachment } = require('./attachment-reader');

const schema = properties => ({ type: 'object', properties, additionalProperties: false });
const integer = { type: 'integer', minimum: 1 };
const TOOLS = [
  { name: 'log_overview', description: '按需读取当前日志的有界抽样，包含首尾和异常附近行；不是全量日志。', inputSchema: schema({}) },
  { name: 'search_log', description: '在当前日志全文按字面关键词搜索，返回原始行号；startLine 可继续检索。', inputSchema: { ...schema({ query: { type: 'string', minLength: 1, maxLength: 200 }, startLine: integer }), required: ['query'] } },
  { name: 'read_log', description: '读取当前日志某一段原始行，上限 240 行。', inputSchema: { ...schema({ startLine: integer, count: { ...integer, maximum: 240 } }), required: ['startLine'] } },
  { name: 'search_code', description: '在一个已关联知识库内按字面关键词搜索代码或文档。返回文件、行号和引用标识；有扫描上限，可缩小 directory 范围。', inputSchema: { ...schema({ rootId: { type: 'string' }, query: { type: 'string', minLength: 1, maxLength: 200 }, directory: { type: 'string' } }), required: ['rootId', 'query'] } },
  { name: 'read_code', description: '只读已关联知识库内某文件的一段代码，最多 240 行。禁止访问知识库外路径。', inputSchema: { ...schema({ rootId: { type: 'string' }, file: { type: 'string' }, startLine: integer, count: { ...integer, maximum: 240 } }), required: ['rootId', 'file'] } },
  { name: 'save_experience', description: '仅在当前用户明确要求保存、记录、沉淀经验到“问题沉淀”时调用。整理问题现象、原因、解决步骤和标签；区分已验证结论与待验证建议。一次提问最多保存一条，不能替用户确认未验证原因。', inputSchema: { ...schema({ title: { type: 'string', maxLength: 200 }, problem: { type: 'string', maxLength: 10000 }, cause: { type: 'string', maxLength: 10000 }, solution: { type: 'string', maxLength: 20000 }, tags: { type: 'array', items: { type: 'string', maxLength: 40 }, maxItems: 20 } }), required: ['title', 'problem', 'solution'] } },
  { name: 'search_experiences', description: '按需搜索本运行端“问题沉淀”中的历史排查经验，返回候选摘要。关键词命中不代表本次故障原因，必须结合当前日志验证。', inputSchema: { ...schema({ query: { type: 'string', minLength: 1, maxLength: 200 } }), required: ['query'] } },
  { name: 'read_experience', description: '读取已搜索到的问题沉淀详情，用于核对问题、原因、解决步骤。', inputSchema: { ...schema({ id: { type: 'string' } }), required: ['id'] } },
];
for (const tool of TOOLS) tool.annotations = { readOnlyHint: tool.name !== 'save_experience', destructiveHint: false, idempotentHint: true, openWorldHint: false };

function knowledgeChoices(settings) {
  return (settings.knowledgeBases || []).filter(item => typeof item?.path === 'string' && item.path.trim()).slice(0, 20).map(item => ({
    id: crypto.createHash('sha256').update(path.resolve(item.path.trim())).digest('hex').slice(0, 16),
    path: item.path.trim(), name: path.basename(item.path.trim()) || item.path.trim(), description: String(item.description || '').slice(0, 2000),
  }));
}

function selectedKnowledge(settings, selection = 'auto') {
  const choices = knowledgeChoices(settings);
  if (selection === 'auto') return choices;
  if (!Array.isArray(selection) || selection.length > 20 || selection.some(id => typeof id !== 'string' || !choices.some(root => root.id === id))) {
    throw Object.assign(new Error('关联知识库已变化，请重新选择'), { statusCode: 400 });
  }
  return choices.filter(root => selection.includes(root.id));
}

const inside = (root, file) => { const relative = path.relative(root, file); return !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative); };
async function scopedPath(root, relative = '.') {
  if (typeof relative !== 'string' || relative.length > 1000 || path.isAbsolute(relative) || relative.includes('\0') || /:/.test(relative)) throw new Error('请使用知识库内的相对路径');
  const base = await fs.realpath(root.path);
  const candidate = path.resolve(base, relative);
  if (!inside(base, candidate)) throw new Error('路径超出已关联知识库');
  const actual = await fs.realpath(candidate);
  if (!inside(base, actual)) throw new Error('链接指向已关联知识库之外');
  return { base, file: actual };
}

async function textFile(file) {
  const handle = await fs.open(file, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 2 * 1024 * 1024) throw new Error('只读取 2 MB 以内的代码或文档文件');
    const buffer = Buffer.alloc(stat.size); await handle.read(buffer, 0, buffer.length, 0);
    if (buffer.includes(0)) throw new Error('跳过二进制文件');
    return buffer.toString('utf8').split(/\r\n|\n|\r/);
  } finally { await handle.close(); }
}

function boundedRows(rows, maxCharacters = 20000) {
  let characters = 0; const lines = []; let limited = false;
  for (const row of rows) {
    if (lines.length >= 240 || characters >= maxCharacters) { limited = true; break; }
    const text = row.text.slice(0, Math.min(2000, maxCharacters - characters));
    limited ||= text.length < row.text.length;
    lines.push({ ...row, text, truncated: text.length < row.text.length || Boolean(row.truncated) }); characters += text.length;
  }
  return { lines, limited };
}

async function createAnalysisTools({ roots = [], document = null, attachments = [], requestLog, onProgress = () => {}, onEvidence = () => {}, saveExperience = null, searchExperiences, readExperience, retrievalAllowed = true, signal }) {
  let calls = 0; let bytes = 0; let sourceCounter = 0;
  const availableTools = attachments.length ? [...TOOLS, READ_ATTACHMENT_TOOL] : TOOLS;
  const check = () => { if (signal?.aborted) throw new Error('分析已停止'); };
  const rootFor = id => { const root = roots.find(item => item.id === id); if (!root) throw new Error('知识库未关联或已取消关联'); return root; };
  const sources = new Map();
  let savedExperience;
  const cite = (root, file, rows, limited = false) => {
    const key = `${root.id}:${file}`; let sourceId = sources.get(key);
    if (!sourceId) { sourceId = `source-${++sourceCounter}`; sources.set(key, sourceId); }
    const result = { sourceId, rootId: root.id, file, ...boundedRows(rows) };
    result.limited ||= limited;
    result.limited ||= rows.length > result.lines.length || result.lines.some(row => row.truncated);
    onEvidence({ kind: 'code', ...result }); return result;
  };
  async function callTool(name, args = {}) {
    check(); if (++calls > 40 || bytes > 320000) throw new Error('本次检索已达上限，请缩小范围后继续提问');
    if (name === 'read_attachment') {
      if (typeof args.attachmentId !== 'string') throw new Error('附件标识无效');
      onProgress('正在读取本次附加内容…');
      return readAttachment(attachments, args.attachmentId);
    }
    if (name === 'save_experience') {
      if (!saveExperience) throw new Error('用户本次没有要求保存经验；请先询问是否保存到问题沉淀');
      if (!savedExperience) {
        onProgress('正在保存到问题沉淀…');
        savedExperience = Promise.resolve().then(() => { check(); return saveExperience(args); });
        try { await savedExperience; } catch (error) { savedExperience = null; throw error; }
      }
      const experience = await savedExperience;
      onEvidence({ kind: 'experience', id: experience.id, title: experience.title });
      return { saved: true, id: experience.id, title: experience.title, location: '侧边栏 → 问题沉淀', note: '已保存到当前运行端，勿重复保存。' };
    }
    if (!retrievalAllowed) throw new Error('普通问候或连通测试无需检索日志和代码，请直接回答');
    let result;
    if (name === 'search_experiences') {
      if (typeof args.query !== 'string' || !args.query.trim() || args.query.length > 200) throw new Error('搜索关键词需为 1–200 个字符');
      onProgress(`正在搜索问题沉淀：${args.query}`);
      result = { matches: (await searchExperiences?.(args.query) || []).slice(0, 5).map(item => ({ id: item.id, title: item.title, problem: item.problem.slice(0, 600), tags: item.tags })), note: '候选来自关键词检索，需读取详情并核对当前证据。' };
    } else if (name === 'read_experience') {
      if (typeof args.id !== 'string' || args.id.length > 100) throw new Error('经验标识无效');
      onProgress('正在读取相关排查经验…');
      const item = await readExperience?.(args.id); if (!item) throw new Error('该条问题沉淀不存在');
      result = { id: item.id, title: item.title, problem: item.problem.slice(0, 4000), cause: (item.cause || '').slice(0, 4000), solution: item.solution.slice(0, 8000), tags: item.tags, note: '历史经验仅是参考，请验证其与当前问题的适用性。' };
      onEvidence({ kind: 'experience-reference', id: item.id, title: item.title });
    } else if (['log_overview', 'search_log', 'read_log'].includes(name)) {
      if (!document) throw new Error('本次没有关联日志');
      if (name === 'search_log' && (typeof args.query !== 'string' || !args.query.trim() || args.query.length > 200)) throw new Error('搜索关键词需为 1–200 个字符');
      if (args.startLine != null && (!Number.isSafeInteger(args.startLine) || args.startLine < 1)) throw new Error('起始行号无效');
      if (args.count != null && (!Number.isSafeInteger(args.count) || args.count < 1 || args.count > 240)) throw new Error('读取行数需为 1–240');
      onProgress(name === 'search_log' ? `正在检索日志：${args.query}` : name === 'read_log' ? `正在读取日志第 ${args.startLine || 1} 行附近…` : '正在读取日志概览和异常附近内容…');
      result = await requestLog(name, args);
      if (!result || !Array.isArray(result.lines) || result.revision !== document.revision || result.name !== document.name || result.totalLines !== document.totalLines || result.lines.some(row => !Number.isSafeInteger(row.line) || row.line < 1 || row.line > document.totalLines || typeof row.text !== 'string')) throw new Error('日志内容或版本已变化，请重新提问');
      const bounded = boundedRows(result.lines);
      result = { name: document.name, revision: document.revision, totalLines: document.totalLines, ...bounded, limited: Boolean(result.limited || bounded.limited), nextLine: Number.isSafeInteger(result.nextLine) ? result.nextLine : null };
      onEvidence({ kind: 'log', ...result });
    } else if (name === 'read_code') {
      const root = rootFor(args.rootId); const scoped = await scopedPath(root, args.file);
      const start = args.startLine ?? 1; const count = args.count ?? 80;
      if (!Number.isSafeInteger(start) || start < 1 || !Number.isSafeInteger(count) || count < 1 || count > 240) throw new Error('读取行号或行数无效');
      onProgress(`正在读取代码：${root.name}/${args.file} · 第 ${start} 行…`);
      const lines = await textFile(scoped.file); check();
      result = cite(root, args.file, lines.slice(start - 1, start - 1 + count).map((text, index) => ({ line: start + index, text })), start > 1 || start - 1 + count < lines.length);
      result.totalLines = lines.length;
    } else if (name === 'search_code') {
      const root = rootFor(args.rootId); const query = args.query;
      if (typeof query !== 'string' || !query.trim() || query.length > 200) throw new Error('搜索关键词需为 1–200 个字符');
      const scoped = await scopedPath(root, args.directory || '.');
      onProgress(`正在检索知识库 ${root.name}：${query}`);
      const hits = []; let scanned = 0; let entries = 0; let scannedBytes = 0; let limited = false;
      const deadline = Date.now() + 5000; const queue = [scoped.file];
      while (queue.length && hits.reduce((sum, hit) => sum + hit.lines.length, 0) < 60) {
        check();
        if (entries >= 4000 || scanned >= 1000 || scannedBytes > 16 * 1024 * 1024 || Date.now() > deadline) { limited = true; break; }
        const dir = queue.shift();
        const listing = await fs.opendir(dir);
        try { for await (const entry of listing) {
          check(); if (++entries > 4000 || Date.now() > deadline) { limited = true; break; }
          if (['.git', 'node_modules', '.venv', 'vendor', 'dist', 'build'].includes(entry.name) || entry.isSymbolicLink()) continue;
          const candidate = path.join(dir, entry.name);
          if (entry.isDirectory()) { queue.push(candidate); continue; }
          if (!entry.isFile()) continue;
          if (scanned >= 1000 || scannedBytes > 16 * 1024 * 1024) { limited = true; break; }
          const relative = path.relative(scoped.base, candidate);
          let lines;
          try { const safe = await scopedPath(root, relative); const stat = await fs.stat(safe.file); scannedBytes += stat.size; scanned++; lines = await textFile(safe.file); } catch { continue; }
          const rows = []; const needle = query.toLowerCase();
          for (let index = 0; index < lines.length; index++) if (lines[index].toLowerCase().includes(needle)) { rows.push({ line: index + 1, text: lines[index] }); if (rows.length >= 10) break; }
          if (rows.length) hits.push(cite(root, relative, rows, true));
          if (hits.length >= 12 || hits.reduce((sum, hit) => sum + hit.lines.length, 0) >= 60) { limited = true; break; }
        } } finally { await listing.close().catch(() => {}); }
        if (limited) break;
      }
      result = { query, scannedFiles: scanned, limited: limited || queue.length > 0, matches: hits, note: '有界字面检索；忽略依赖、构建目录、二进制和超过 2 MB 的单文件。未命中不等于代码中不存在。' };
    } else throw new Error('未知只读分析工具');
    check(); bytes += JSON.stringify(result).length; onProgress('检索完成，正在结合证据分析…'); return result;
  }
  // A task-local, token-protected loopback bridge serves both CLI and API MCP clients.
  const token = crypto.randomBytes(24).toString('hex');
  const server = http.createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/' || req.headers.authorization !== `Bearer ${token}`) { res.writeHead(403); res.end(); return; }
    try {
      let body = ''; for await (const chunk of req) { body += chunk; if (body.length > 50000) throw new Error('工具参数过长'); }
      check(); const input = JSON.parse(body); const result = await callTool(input.name, input.arguments);
      res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ result }));
    } catch (error) { if (!res.destroyed) { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ error: error.message })); } }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const config = { type: 'stdio', command: process.execPath, args: [path.join(__dirname, 'text-analysis-mcp.js')], env: { TEXT_ANALYSIS_URL: `http://127.0.0.1:${server.address().port}/`, TEXT_ANALYSIS_TOKEN: token, TEXT_ANALYSIS_TOOLS: JSON.stringify(availableTools) } };
  const close = () => { server.closeAllConnections(); server.close(); };
  signal?.addEventListener('abort', close, { once: true });
  return { config, callTool, close() { signal?.removeEventListener('abort', close); close(); } };
}

function experienceRequested(question) {
  const text = String(question || '').trim();
  return !/(?:不要|别|不需要|不用|禁止|是否|能否|可以吗|怎么|如何).*(?:保存|沉淀|记录|收录|记下)/.test(text)
    && /(?:(?:保存|沉淀|记录|收录|记下).{0,35}(?:经验|问题沉淀|解决方法|解决方案)|(?:经验|问题沉淀|解决方法|解决方案).{0,35}(?:保存|沉淀|记录|收录|记下))/.test(text);
}
function isGreeting(question) { return /^(?:你好|您好|嗨|在吗|哈[啰喽罗]|测试|连通测试|测试一下|hi|hello|hey)[\s!！?？。,.，~～]*$/i.test(String(question || '').trim()); }

module.exports = { TOOLS, knowledgeChoices, selectedKnowledge, createAnalysisTools, scopedPath, experienceRequested, isGreeting };
