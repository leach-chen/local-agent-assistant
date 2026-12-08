'use strict';

const path = require('node:path');
const { normalizeFiles } = require('../web/assistant-file-references');

function label(value, max = 180) {
  return String(value || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/(?:bearer\s+|(?:token|password|secret|api[_-]?key|authorization)\s*[=:]\s*)[^\s,;]+/ig, '[已隐藏]').trim().slice(0, max);
}
const normalizedPath = value => String(value || '').replace(/\\\\/g, '/').replace(/\\/g, '/').replace(/\/+$/, '');
const basename = value => normalizedPath(value).split('/').at(-1) || '';
function argumentsObject(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  try { return JSON.parse(String(value || '{}')); } catch { return {}; }
}

function toolFiles(name, input, context = {}) {
  const args = argumentsObject(input);
  const type = String(name || '').toLowerCase();
  if (!/write|edit|patch|file_change|read|open_file/.test(type)) return [];
  const action = /read|open_file/.test(type) ? 'read' : 'update';
  const changes = Array.isArray(args.changes) ? args.changes.map(change => ({ path: change.path, action: ({ added: 'add', add: 'add', deleted: 'delete', delete: 'delete' })[change.kind] || 'update' })) : [];
  const file = args.filePath || args.file_path || args.path || args.file;
  if (typeof file === 'string') changes.push({ path: file, action, line: args.startLine ?? args.start_line ?? args.offset });
  const patch = typeof input === 'string' ? input : args.patch || args.patchText || args.patch_text || args.input;
  if (typeof patch === 'string') for (const match of patch.matchAll(/^\*\*\* (Add|Update|Delete) File: (.+)$/gm)) {
    changes.push({ path: match[2].trim(), action: match[1].toLowerCase() });
  }
  const cwd = args.workdir || args.cwd || context.cwd;
  const resolved = changes.map(change => {
    if (!cwd || typeof change.path !== 'string') return change;
    const api = /^[A-Za-z]:/.test(String(cwd)) ? path.win32 : path.posix;
    return { ...change, path: api.resolve(cwd, change.path) };
  });
  return normalizeFiles(resolved).filter((file, index, files) => files.findIndex(item => item.path === file.path) === index);
}

function describeToolCall(name, input = {}, context = {}) {
  const args = argumentsObject(input); const tool = label(name, 100) || '工具';
  const toolType = tool.toLowerCase();
  let kind = /search|grep|glob|find|检索|搜索/.test(toolType) ? 'search' : /read|open_file|读取/.test(toolType) ? 'read' : /write|edit|patch|file_change/.test(toolType) ? 'file' : /bash|shell|exec|terminal|command/.test(toolType) ? 'command' : 'tool';
  const command = typeof args.command === 'string' ? args.command : typeof args.cmd === 'string' ? args.cmd : '';
  if (kind === 'command' && /\b(?:rg|grep|findstr|Select-String|Get-ChildItem)\b/i.test(command)) kind = 'search';
  else if (kind === 'command' && /\b(?:cat|head|tail|sed|Get-Content|read_file)\b/i.test(command)) kind = 'read';
  const fields = ['filePath', 'file_path', 'path', 'file', 'directory', 'rootPath', 'cwd', 'workdir'];
  const paths = fields.map(key => args[key]).filter(value => typeof value === 'string' && value.length <= 2000);
  // Match only paths present in an actual tool call. Configuration alone is not a retrieval.
  const targets = [...paths, command].map(normalizedPath);
  const roots = (context.knowledgeBases || []).filter(root => root?.path).sort((a, b) => b.path.length - a.path.length);
  const matchPath = (target, root) => {
    let text = normalizedPath(target); let base = normalizedPath(root);
    if (/^[A-Za-z]:/.test(base)) { text = text.toLowerCase(); base = base.toLowerCase(); }
    const index = text.indexOf(base);
    return index >= 0 && (!index || /[\s'"=(]/.test(text[index - 1])) && (!text[index + base.length] || /[\/\s'";)]/.test(text[index + base.length]));
  };
  const root = roots.find(root => targets.some(target => matchPath(target, root.path)) || paths.some(file => {
    const cwd = args.workdir || args.cwd || context.cwd;
    if (!cwd || /^[A-Za-z]:|^[\/]/.test(file)) return false;
    const api = /^[A-Za-z]:/.test(String(cwd)) ? path.win32 : path.posix;
    return matchPath(api.resolve(cwd, file), root.path);
  }));
  let file = paths.find(value => /\.[a-z\d_-]{1,12}$/i.test(value) && !/^https?:/i.test(value));
  if (!file && ['search', 'read'].includes(kind) && command) {
    file = [...command.matchAll(/(['"])([^'"\r\n]+\.[a-z\d_-]{1,12})\1/ig)].map(match => match[2]).filter(value => !/\.(?:exe|cmd|bat|sh)$/i.test(value)).at(-1)
      || command.match(/(?:^|\s)((?:[A-Za-z]:[/\\]|\.{0,2}[/\\])[^\s'";|]+\.[a-z\d_-]{1,12})(?:$|\s)/i)?.[1];
  }
  const skillPath = [...paths, command].find(value => /(?:^|[/\\\s'"])SKILL\.md(?:$|[\s'"])/i.test(value));
  const configuredSkill = (context.skills || []).find(skill => targets.some(target => matchPath(target, skill.path)));
  let title;
  if (/(?:^|[_.:])skill(?:$|[_.:])/.test(toolType) || skillPath) {
    kind = 'skill';
    let skillName = configuredSkill?.name || args.skill || args.name || args.skill_name;
    if (!skillName && skillPath) skillName = normalizedPath(skillPath).match(/([^/\s'"]+)\/SKILL\.md/i)?.[1];
    title = `${skillPath ? '读取 Skill 说明' : '使用 Skill'}${skillName ? `：${label(skillName, 80)}` : ''}`;
  } else if (root && ['search', 'read'].includes(kind)) {
    const rootName = label(root.name || basename(root.path), 80);
    title = `${kind === 'search' ? '检索知识库' : '读取知识库'}：${rootName}${file ? ` / ${label(basename(file), 100)}` : ''}`;
  } else if (/request_user_confirmation|request_user_input/.test(toolType)) { kind = 'confirmation'; title = '请求用户确认'; }
  else if (/smart_experiences|search_experiences/.test(toolType)) title = '检索问题沉淀中的经验';
  else if (/smart_experience|read_experience/.test(toolType)) title = '读取问题沉淀经验';
  else if (kind === 'read') title = file ? `读取文件：${label(basename(file), 100)}` : `读取资料：${tool}`;
  else if (kind === 'search') title = `检索资料：${tool}`;
  else if (kind === 'command') title = root ? `执行知识库相关命令：${label(root.name || basename(root.path), 80)}` : '执行本机命令';
  else if (kind === 'file') title = file ? `更新文件：${label(basename(file), 100)}` : '更新文件';
  else title = `调用工具：${tool}`;
  const line = args.startLine ?? args.start_line ?? args.offset;
  if (['read', 'skill'].includes(kind) && Number.isSafeInteger(line) && line >= 1) title += ` · 第 ${line} 行起`;
  const files = toolFiles(name, input, context);
  return { kind, title: label(title, 240), tool, ...(root ? { source: label(root.name || basename(root.path), 80) } : {}), ...(files.length ? { files } : {}) };
}

function createExecutionTraceParser(context = {}) {
  const calls = new Map(); const blocks = new Map(); let sequence = 0;
  const remember = (id, value) => { calls.set(id, value); if (calls.size > 200) calls.delete(calls.keys().next().value); };
  function step(block, state = '', forcedId = '') {
    const id = String(forcedId || block.call_id || block.callID || block.id || `event-${++sequence}`).slice(0, 120);
    const previous = calls.get(id);
    const name = block.name || block.tool_name || block.tool || previous?.tool || (block.type === 'command_execution' ? 'command' : block.type);
    const input = block.arguments ?? block.input ?? block.state?.input ?? (block.command ? { command: block.command } : previous?.input) ?? {};
    const status = block.is_error || block.error || /error|fail|denied|cancel/.test(state) || (typeof block.exit_code === 'number' && block.exit_code !== 0) ? 'failed' : /completed|success|done|stop/.test(state) ? 'completed' : 'running';
    const description = describeToolCall(name, input, context);
    const now = Date.now();
    const result = { ...description, id, status, startedAt: previous?.startedAt || now, ...(status !== 'running' ? { finishedAt: now } : {}) };
    remember(id, { ...result, input });
    return result;
  }
  return { consume(event) {
    const out = []; const type = String(event.type || '').replace(/-/g, '_');
    const wrapped = event.event || event;
    if (wrapped.type === 'content_block_start' && wrapped.content_block?.type === 'tool_use') {
      const block = wrapped.content_block; const id = block.id || `claude-${++sequence}`;
      blocks.set(wrapped.index ?? 0, { ...block, id, json: '' }); out.push(step(block, '', id));
    } else if (wrapped.type === 'content_block_delta' && wrapped.delta?.type === 'input_json_delta') {
      const block = blocks.get(wrapped.index ?? 0);
      if (block) { block.json = (block.json + (wrapped.delta.partial_json || '')).slice(0, 32000); try { block.input = JSON.parse(block.json); out.push(step(block, '', block.id)); } catch {} }
    } else if (wrapped.type === 'content_block_stop') {
      // This ends Claude's argument stream, not execution of the tool.
      const block = blocks.get(wrapped.index ?? 0); if (block) { out.push(step(block, '', block.id)); blocks.delete(wrapped.index ?? 0); }
    } else {
      const content = event.message?.content || event.content;
      if (Array.isArray(content)) for (const block of content) {
        if (block.type === 'tool_use') out.push(step(block, block.status || ''));
        if (block.type === 'tool_result') {
          const previous = calls.get(block.tool_use_id);
          if (previous) out.push(step({ ...block, name: previous.tool, input: previous.input }, block.is_error ? 'failed' : 'completed', block.tool_use_id));
        }
      }
      const block = event.item || event.part || event.content_block || {};
      const blockType = String(block.type || '').replace(/-/g, '_');
      if (['tool_use', 'tool', 'mcp_tool_call', 'tool_call', 'dynamic_tool_call', 'command_execution', 'file_change', 'web_search'].includes(blockType)) {
        let tool = block;
        if (blockType === 'file_change') tool = { ...block, name: 'file_change', input: block.path || block.changes ? { file: block.path, changes: block.changes } : undefined };
        if (blockType === 'web_search') tool = { ...block, name: 'web_search' };
        out.push(step(tool, block.status || block.state?.status || type));
      } else if (['tool.start', 'tool_use', 'tool.end', 'tool.complete'].includes(event.type)) out.push(step({ ...event, name: event.name || event.tool }, type));
    }
    return out;
  } };
}

function publicStep(value) {
  if (!value || typeof value !== 'object' || !value.title) return null;
  const result = { id: label(value.id, 120), title: label(value.title, 240), kind: label(value.kind, 30), status: ['running', 'completed', 'failed', 'info', 'waiting', 'ended'].includes(value.status) ? value.status : 'info' };
  for (const key of ['tool', 'source']) if (value[key]) result[key] = label(value[key], 100);
  for (const key of ['startedAt', 'finishedAt']) if (Number.isFinite(value[key])) result[key] = value[key];
  const files = normalizeFiles(value.files);
  if (files.length) result.files = files;
  return result;
}

module.exports = { describeToolCall, createExecutionTraceParser, publicStep, label };
