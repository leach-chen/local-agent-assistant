'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const { createHash, randomUUID } = require('node:crypto');
const { parse: parseJsonc, printParseErrorCode } = require('jsonc-parser');
const TOML = require('@iarna/toml');
const { createMcpInvocation } = require('./builtin-mcp-registry');
const { runModelApi } = require('./model-api-runner');
const { runCodexAppServer } = require('./codex-app-server');
const { createClaudePermissions } = require('./claude-permissions');
const { createExecutionTraceParser } = require('./execution-progress');
const { StringDecoder } = require('node:string_decoder');
const { ensureAppDirectories, temporaryEnvironment } = require('./app-paths');
const { findAgentCommand, defaultAvailableAgent } = require('./agent-discovery');
const { resolveCliInvocation } = require('./cli-invocation');
const { agentErrorMessage, explainAgentError } = require('./agent-errors');

const execFileAsync = promisify(execFile);
const MODEL_CACHE_TTL_MS = 30_000;
const DEFAULT_MAX_CONCURRENT_AGENT_PROCESSES = 5;
const modelCache = new Map();
const activeAgentProcesses = new Set();

const AGENTS = Object.freeze({
  claude: { label: 'Claude Code', command: 'claude' },
  opencode: { label: 'OpenCode', command: 'opencode' },
  codex: { label: 'Codex', command: 'codex' },
  tddc: { label: 'TDDC', command: 'tddc' },
});

const supportsReadOnlyDraft = agent => ['codex', 'claude', 'opencode', 'tddc'].includes(agent);

function configuredAgentConcurrency(env = process.env) {
  const value = Number(env.LOCAL_AGENT_ASSISTANT_CONCURRENCY);
  return Number.isInteger(value) && value >= 1 && value <= 20
    ? value
    : DEFAULT_MAX_CONCURRENT_AGENT_PROCESSES;
}

class AgentProcessQueue {
  constructor(limit = DEFAULT_MAX_CONCURRENT_AGENT_PROCESSES) {
    if (!Number.isInteger(limit) || limit < 1) throw new Error('智能体并发数必须是正整数');
    this.limit = limit;
    this.active = 0;
    this.pending = [];
    this.closed = false;
  }

  run(task, { signal, onProgress } = {}) {
    if (this.closed) return Promise.reject(new Error('智能体执行队列已关闭'));
    if (signal?.aborted) return Promise.reject(new Error('任务已取消'));
    return new Promise((resolve, reject) => {
      const entry = { task, signal, onProgress, resolve, reject, onAbort: null, queued: this.active >= this.limit };
      entry.onAbort = () => {
        const index = this.pending.indexOf(entry);
        if (index < 0) return;
        this.pending.splice(index, 1);
        signal?.removeEventListener('abort', entry.onAbort);
        reject(new Error('任务已取消'));
      };
      signal?.addEventListener('abort', entry.onAbort, { once: true });
      this.pending.push(entry);
      if (entry.queued) {
        const position = this.pending.filter((candidate) => candidate.queued).length;
        emitProgress(onProgress, `当前已有 ${this.active} 个智能体任务执行中，正在排队（第 ${position} 位）…`, { phase: 'queued' });
      }
      this.drain();
    });
  }

  drain() {
    while (!this.closed && this.active < this.limit && this.pending.length) {
      const entry = this.pending.shift();
      entry.signal?.removeEventListener('abort', entry.onAbort);
      if (entry.signal?.aborted) {
        entry.reject(new Error('任务已取消'));
        continue;
      }
      this.active += 1;
      if (entry.queued) emitProgress(entry.onProgress, '排队结束，任务开始执行…', { phase: 'running' });
      Promise.resolve()
        .then(entry.task)
        .then(entry.resolve, entry.reject)
        .finally(() => {
          this.active -= 1;
          this.drain();
        });
    }
  }

  close(error = new Error('智能体执行队列已关闭')) {
    this.closed = true;
    for (const entry of this.pending.splice(0)) {
      entry.signal?.removeEventListener('abort', entry.onAbort);
      entry.reject(error);
    }
  }
}

const agentProcessQueue = new AgentProcessQueue(configuredAgentConcurrency());

function locateCommand(command, env = process.env) {
  return findAgentCommand(command, { env });
}

function listAgents(options = {}) {
  return Object.entries(AGENTS).map(([id, config]) => {
    const commandPath = findAgentCommand(config.command, options);
    return { id, label: config.label, available: Boolean(commandPath), commandPath };
  });
}

function readFilteredOpenCodeConfig(userConfigFile) {
  if (!userConfigFile) return {};
  const errors = [];
  const parsed = parseJsonc(fs.readFileSync(userConfigFile, 'utf8'), errors, {
    allowTrailingComma: true,
    disallowComments: false,
  });
  if (errors.length || !parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const detail = errors.length ? printParseErrorCode(errors[0].error) : '配置根节点不是对象';
    throw new Error(`OpenCode 配置解析失败：${detail}`);
  }
  const filtered = { ...parsed };
  delete filtered.mcp;
  delete filtered.plugin;
  return filtered;
}

function writeFilteredOpenCodeConfig(userConfigFile, isolatedConfigDirectory, { readOnly = false } = {}) {
  const config = userConfigFile ? readFilteredOpenCodeConfig(userConfigFile) : {};
  if (readOnly) {
    const permissions = config.permission && typeof config.permission === 'object' && !Array.isArray(config.permission) ? config.permission : {};
    config.permission = { ...Object.fromEntries(Object.keys(permissions).map((key) => [key, 'deny'])), '*': 'deny' };
  }
  const serialized = `${JSON.stringify(config, null, 2)}\n`;
  const fingerprint = createHash('sha256').update(serialized).digest('hex').slice(0, 16);
  const target = path.join(isolatedConfigDirectory, `opencode.filtered.${fingerprint}.json`);
  try {
    fs.writeFileSync(target, serialized, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  return target;
}

function copyOpenCodeAuxiliaryConfigs(sourceDirectory, targetDirectory) {
  if (!sourceDirectory || !fs.existsSync(sourceDirectory)) return;
  const excluded = new Set(['config.json', 'opencode.json', 'opencode.jsonc', 'package.json', 'package-lock.json']);
  for (const entry of fs.readdirSync(sourceDirectory, { withFileTypes: true })) {
    if (!entry.isFile() || excluded.has(entry.name) || !/\.jsonc?$/i.test(entry.name)) continue;
    const source = path.join(sourceDirectory, entry.name);
    const target = path.join(targetDirectory, entry.name);
    fs.copyFileSync(source, target);
    try { fs.chmodSync(target, 0o600); } catch {}
  }
}

function createOpenCodeEnvironment(isolatedRoot, sourceEnv = process.env, options = {}) {
  const userConfigDirectory = sourceEnv.OPENCODE_CONFIG_DIR
    || path.join(sourceEnv.XDG_CONFIG_HOME || path.join(sourceEnv.HOME || os.homedir(), '.config'), 'opencode');
  const userConfigFile = sourceEnv.OPENCODE_CONFIG
    || ['opencode.json', 'opencode.jsonc']
      .map((name) => path.join(userConfigDirectory, name))
      .find((candidate) => fs.existsSync(candidate));
  const isolatedConfigDirectory = path.join(isolatedRoot, 'config');
  const isolatedXdgConfigHome = path.join(isolatedRoot, 'xdg-config');
  const isolatedStandardConfigDirectory = path.join(isolatedXdgConfigHome, 'opencode');
  fs.mkdirSync(isolatedConfigDirectory, { recursive: true, mode: 0o700 });
  fs.mkdirSync(isolatedStandardConfigDirectory, { recursive: true, mode: 0o700 });
  copyOpenCodeAuxiliaryConfigs(userConfigDirectory, isolatedStandardConfigDirectory);
  const filteredConfigFile = writeFilteredOpenCodeConfig(userConfigFile, isolatedConfigDirectory, options);
  let readOnlyConfigContent = sourceEnv.OPENCODE_CONFIG_CONTENT;
  if (options.readOnly) {
    const parsed = JSON.parse(readOnlyConfigContent || '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('OpenCode 环境配置必须是 JSON 对象');
    delete parsed.mcp;
    delete parsed.plugin;
    if (parsed.permission && typeof parsed.permission === 'object' && !Array.isArray(parsed.permission)) {
      parsed.permission = Object.fromEntries(Object.keys(parsed.permission).map((key) => [key, 'deny']));
    } else parsed.permission = {};
    parsed.permission['*'] = 'deny';
    readOnlyConfigContent = JSON.stringify(parsed);
  }
  return {
    ...sourceEnv,
    ...(filteredConfigFile ? { OPENCODE_CONFIG: filteredConfigFile } : {}),
    ...(options.readOnly ? { OPENCODE_CONFIG_CONTENT: readOnlyConfigContent, OPENCODE_DISABLE_PROJECT_CONFIG: 'true' } : {}),
    OPENCODE_CONFIG_DIR: isolatedConfigDirectory,
    XDG_CONFIG_HOME: isolatedXdgConfigHome,
    XDG_DATA_HOME: path.join(isolatedRoot, 'data'),
    XDG_CACHE_HOME: path.join(isolatedRoot, 'cache'),
  };
}

function copyCodexRuntimeFile(sourceHome, runtimeHome, filename, targetFilename = filename) {
  const source = path.join(sourceHome, filename);
  const target = path.join(runtimeHome, targetFilename);
  if (source === target || !fs.existsSync(source)) return;
  const sourceStat = fs.statSync(source);
  if (!sourceStat.isFile()) return;
  let targetStat;
  try { targetStat = fs.statSync(target); } catch {}
  if (targetStat?.isFile() && targetStat.mtimeMs >= sourceStat.mtimeMs) return;
  fs.copyFileSync(source, target);
  try { fs.chmodSync(target, 0o600); } catch {}
}

function writeFilteredCodexConfig(sourceHome, runtimeHome, { disablePlugins = false } = {}) {
  const source = path.join(sourceHome, 'config.toml');
  if (!fs.existsSync(source)) return;
  let parsed;
  try {
    parsed = TOML.parse(fs.readFileSync(source, 'utf8'));
  } catch (error) {
    throw new Error(`Codex 配置解析失败：${error.message}`);
  }
  delete parsed.mcp_servers;
  if (disablePlugins) {
    delete parsed.plugins; delete parsed.marketplaces;
    parsed.features = { ...parsed.features, plugins: false };
  }
  const serialized = TOML.stringify(parsed);
  const target = path.join(runtimeHome, 'config.toml');
  try {
    if (fs.readFileSync(target, 'utf8') === serialized) return;
  } catch {}
  const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
  fs.writeFileSync(temporary, serialized, { mode: 0o600 });
  try {
    fs.renameSync(temporary, target);
  } catch (error) {
    try { fs.rmSync(temporary, { force: true }); } catch {}
    throw error;
  }
  try { fs.chmodSync(target, 0o600); } catch {}
}

function createCodexEnvironment(runtimeHome, sourceEnv = process.env, options = {}) {
  const sourceHome = sourceEnv.CODEX_HOME
    || path.join(sourceEnv.HOME || os.homedir(), '.codex');
  fs.mkdirSync(runtimeHome, { recursive: true, mode: 0o700 });
  copyCodexRuntimeFile(sourceHome, runtimeHome, 'auth.json');
  writeFilteredCodexConfig(sourceHome, runtimeHome, options);
  return { ...sourceEnv, CODEX_HOME: runtimeHome };
}

function createClaudeEnvironment(runtimeHome, sourceEnv = process.env) {
  const sourceHome = sourceEnv.CLAUDE_CONFIG_DIR || path.join(sourceEnv.HOME || os.homedir(), '.claude');
  fs.mkdirSync(runtimeHome, { recursive: true, mode: 0o700 });
  for (const filename of ['.credentials.json', 'settings.json', 'settings.local.json']) copyCodexRuntimeFile(sourceHome, runtimeHome, filename);
  const globalFile = `${sourceHome}.json`;
  if (fs.existsSync(globalFile)) copyCodexRuntimeFile(path.dirname(globalFile), path.dirname(runtimeHome), path.basename(globalFile), `${path.basename(runtimeHome)}.json`);
  return { ...sourceEnv, CLAUDE_CONFIG_DIR: runtimeHome };
}

function createModelListInvocation(agent, isolatedRoot = '', sourceEnv = process.env) {
  if (!['opencode', 'tddc'].includes(agent)) return { args: ['models'], env: sourceEnv };
  return {
    args: agent === 'tddc' ? ['--pure', 'models'] : ['models'],
    env: createOpenCodeEnvironment(isolatedRoot, sourceEnv),
  };
}

async function listAgentModels(agent, directory) {
  if (!['opencode', 'tddc'].includes(agent)) throw new Error('该智能体不支持读取模型列表');
  const cached = modelCache.get(agent);
  if (cached && cached.expiresAt > Date.now()) return cached.models;

  const config = AGENTS[agent];
  const command = locateCommand(config.command);
  if (!command) throw new Error(`${config.label} 未安装，或不在当前服务进程的 PATH 中`);
  let isolatedRoot = '';
  if (agent === 'opencode' || agent === 'tddc') {
    isolatedRoot = fs.mkdtempSync(path.join(ensureAppDirectories(directory).tmp, `${agent}-models-`));
  }
  const { args, env } = createModelListInvocation(agent, isolatedRoot, temporaryEnvironment(directory));
  let stdout;
  try {
    const invocation = resolveCliInvocation(command, args);
    ({ stdout } = await execFileAsync(invocation.command, invocation.args, {
      timeout: 15000,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
      encoding: 'utf8',
      env,
    }));
  } catch (error) {
    const detail = String(error.stderr || error.message).trim();
    throw new Error(`${config.label} 模型列表读取失败：${detail.slice(0, 500)}`);
  } finally {
    if (isolatedRoot) fs.rmSync(isolatedRoot, { recursive: true, force: true });
  }

  const models = [...new Set(String(stdout).split(/\r?\n/)
    .map((line) => line.replace(/\u001b\[[0-9;]*m/g, '').trim())
    .filter((line) => /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._:+-]*)+$/.test(line)))];
  if (!models.length) throw new Error(`${config.label} 没有返回可识别的模型列表`);
  modelCache.set(agent, { models, expiresAt: Date.now() + MODEL_CACHE_TTL_MS });
  return models;
}

function buildArgs(agent, model, prompt, sessionId = '', resumeSession = Boolean(sessionId), extraArgs = [], options = {}) {
  if (agent === 'claude') {
    if (options.readOnly) extraArgs = [...extraArgs, '--tools', 'Read', 'Glob', 'Grep'];
    if (options.scheduled && !options.readOnly) {
      extraArgs = [...extraArgs];
      const tools = extraArgs.indexOf('--allowedTools');
      if (tools < 0) extraArgs.push('--allowedTools', 'WebFetch,WebSearch');
      else extraArgs[tools + 1] += ',WebFetch,WebSearch';
    }
    const unattended = options.readOnly || options.scheduled;
    const input = options.interactivePermissions && !unattended
      ? ['--input-format', 'stream-json', '--permission-prompt-tool', 'stdio'] : [prompt];
    return [resumeSession ? '--resume' : '--session-id', ...(sessionId ? [sessionId] : [randomUUID()]), '-p', ...input, '--output-format', 'stream-json', '--verbose', ...(unattended ? ['--permission-mode', 'dontAsk'] : options.autoApprovePermissions ? ['--permission-mode', 'acceptEdits'] : []), ...(model ? ['--model', model] : []), ...extraArgs];
  }
  if (agent === 'opencode') {
    const args = ['run', ...(sessionId ? ['--session', sessionId] : []), '--format', 'json'];
    return [...args, ...(model ? ['--model', model] : []), prompt, ...extraArgs];
  }
  if (agent === 'tddc') {
    const args = ['--pure', 'run', ...(sessionId ? ['--session', sessionId] : ['--create-session', options.sessionTitle || `本地助手-${randomUUID()}`]), '--format', 'json'];
    return [
      ...args,
      ...(!options.readOnly && options.autoApprovePermissions ? ['--dangerously-skip-permissions'] : []),
      ...(options.cwd ? ['--dir', options.cwd] : []),
      ...(model ? ['--model', model] : []),
      prompt,
      ...extraArgs,
    ];
  }
  if (agent === 'codex') {
    if (options.readOnly) extraArgs = [...extraArgs, '-c', 'sandbox_mode="read-only"', '-c', 'approval_policy="never"'];
    const args = sessionId
      ? ['exec', 'resume', '--skip-git-repo-check', sessionId, '--json']
      : ['exec', '--skip-git-repo-check', '--json'];
    return [...extraArgs, ...(options.autoApprovePermissions ? ['--approve-for-me'] : []), ...args, ...(model ? ['--model', model] : []), prompt];
  }
  throw new Error('此智能体暂不支持自动调用');
}

function normalizeAgentText(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (/^\[System: Empty message content sanitised to satisfy protocol\]$/i.test(trimmed)) return '';
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') return parsed;
    } catch {}
  }
  return value;
}

function isPermissionRejection(value) {
  return /user rejected permission|permission(?: was)? (?:denied|rejected)|not permitted to use/i.test(String(value || ''));
}

function outputLimitError(maxOutputBytes) {
  return Object.assign(new Error(`智能体回复文本超过 ${Math.ceil(maxOutputBytes / 1024)} KB，已停止本次执行`), { code: 'AGENT_OUTPUT_LIMIT' });
}

function createAgentEventReader(maxOutputBytes = Infinity) {
  let sessionId = '';
  let resultText = '';
  let structured = false;
  let permissionDenied = false;
  const deniedTools = new Set();
  let toolFailure = false;
  let error = '';
  const finalText = [];
  let textBytes = 0;
  return {
    consume(event) {
      structured = true;
      if (!event || typeof event !== 'object') return;
      if (['error', 'turn.failed', 'response.failed', 'session.error'].includes(event.type)) {
        const detail = agentErrorMessage(event.error || event.message || event.properties?.error);
        if (detail) { error = detail; toolFailure = true; }
      }
      sessionId ||= event.thread_id || event.threadId || event.sessionID || event.sessionId || event.session_id || '';
      if (event.type === 'result' && Array.isArray(event.permission_denials)) {
        for (const denial of event.permission_denials) {
          permissionDenied = true;
          const name = String(denial?.tool_name || '').replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 80);
          if (name) deniedTools.add(name);
        }
      }
      if (event.type === 'result' && typeof event.result === 'string') {
        const text = normalizeAgentText(event.result);
        if (Buffer.byteLength(text) > maxOutputBytes) throw outputLimitError(maxOutputBytes);
        resultText = text; if (resultText && !event.is_error) error = '';
      }
      const item = event.item || event.part || {};
      const state = item.state || {};
      const failureDetail = state.error || state.output || event.error?.message || event.error || '';
      if (['error', 'failed'].includes(String(state.status || item.status || '').toLowerCase())) {
        toolFailure = true;
        permissionDenied ||= isPermissionRejection(failureDetail);
        if (isPermissionRejection(failureDetail)) {
          const tool = String(item.tool || item.name || '').replace(/[^A-Za-z0-9_.:/-]/g, '').slice(0, 100);
          if (tool) deniedTools.add(tool);
        }
      }
      let text = '';
      if (item.type === 'agent_message' && typeof item.text === 'string') text = item.text;
      else if (item.type === 'text' && typeof item.text === 'string' && event.type !== 'text-delta') text = item.text;
      else if (event.type === 'text' && typeof event.text === 'string' && !event.delta) text = event.text;
      text = normalizeAgentText(text);
      if (text) {
        textBytes += Buffer.byteLength(text);
        if (textBytes > maxOutputBytes) throw outputLimitError(maxOutputBytes);
        finalText.push(text); error = '';
      }
    },
    snapshot() {
      return {
        sessionId,
        output: (resultText || finalText.join('')).trim(),
        structured,
        permissionDenied,
        ...(deniedTools.size ? { deniedTools: [...deniedTools] } : {}),
        toolFailure,
        ...(error ? { error } : {}),
      };
    },
  };
}

function readAgentEvents(stdout) {
  const reader = createAgentEventReader();
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { reader.consume(JSON.parse(line)); } catch {}
  }
  return reader.snapshot();
}

function createStreamingOutputParser(onOutput = () => {}, onProgress = () => {}, context = {}, options = {}) {
  let buffer = '';
  let bufferBytes = 0;
  const maxEventBytes = options.maxEventBytes ?? 64 * 1024 * 1024;
  const decoder = new StringDecoder('utf8');
  const trace = createExecutionTraceParser(context);
  const emit = (callback, value, detail) => {
    if (typeof value !== 'string' || !value) return;
    try { callback(value, detail); } catch {}
  };
  const processLine = (line, terminated = false) => {
    if (!line.trim()) { options.onPlainText?.(line, terminated); return; }
    let event;
    try { event = JSON.parse(line); } catch {
      options.onPlainText?.(line, terminated);
      if (!/^\s*[\[{]/.test(line)) emit(onOutput, `${line}\n`);
      return;
    }
    options.onEvent?.(event);
    if (!event || typeof event !== 'object') return;

    let delta = '';
    if ((event.type === 'system' && event.subtype === 'init') || event.type === 'turn.started' || event.type === 'step-start') {
      emit(onProgress, '请求已提交，正在等待模型返回…', { activity: true, phase: 'ready' });
    }
    if (event.type === 'stream_event' && event.event?.type === 'content_block_delta'
      && event.event.delta?.type === 'text_delta') {
      delta = event.event.delta.text || '';
    } else if (event.type === 'item.delta') {
      delta = event.delta?.text || event.item?.text || '';
    } else if (event.type === 'text-delta') {
      delta = typeof event.delta === 'string' ? event.delta : (event.delta?.text || event.text || '');
    } else if (event.type === 'text') {
      delta = normalizeAgentText(event.text || event.part?.text || event.part?.content || '');
    } else if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta') {
      delta = event.delta.text || '';
    }
    options.onDelta?.(delta);
    emit(onOutput, delta);

    const block = event.event?.content_block || event.content_block || event.item || event.part || {};
    const blockType = String(block.type || '').toLowerCase().replace(/-/g, '_');
    const eventType = String(event.type || '').toLowerCase().replace(/-/g, '_');
    const status = String(block.status || block.state?.status || '').toLowerCase();
    const completed = eventType.endsWith('completed') || ['completed', 'success', 'done'].includes(status);
    const failed = eventType.endsWith('failed') || ['error', 'failed'].includes(status);
    const rawToolName = block.name || block.tool_name || block.tool || event.name || event.tool || '';
    const toolName = String(rawToolName).replace(/[^A-Za-z0-9_.:/ -]/g, '').trim().slice(0, 80) || '工具';
    let progress = '';
    if (['tool_use', 'tool', 'mcp_tool_call', 'tool_call', 'dynamic_tool_call'].includes(blockType)) {
      progress = failed ? `${toolName} 调用失败，正在处理错误…` : completed ? `${toolName} 调用完成，正在处理结果…` : `正在调用 ${toolName}…`;
    } else if (blockType === 'command_execution') {
      progress = completed ? '命令执行完成，正在处理结果…' : '正在执行命令…';
    } else if (blockType === 'file_change') {
      progress = completed ? '文件更新完成，正在检查结果…' : '正在更新文件…';
    } else if (blockType === 'web_search') {
      progress = completed ? '资料搜索完成，正在整理结果…' : '正在搜索资料…';
    } else if (blockType === 'reasoning' && !completed) {
      progress = '正在分析问题…';
    } else if (blockType === 'todo_list') {
      progress = '正在更新任务计划…';
    } else if (event.type === 'tool.start' || event.type === 'tool_use') {
      progress = `正在调用 ${toolName}…`;
    }
    const steps = trace.consume(event);
    if (steps.length) for (const step of steps) emit(onProgress, progress || step.title, { step, activity: true, phase: 'running' });
    else if (progress) emit(onProgress, progress, { activity: true, phase: 'running' });
  };
  const append = fragment => {
    bufferBytes += Buffer.byteLength(fragment);
    if (bufferBytes > maxEventBytes) {
      buffer = '';
      throw Object.assign(new Error(`智能体单条执行事件超过 ${Math.ceil(maxEventBytes / 1024 / 1024)} MB，已停止本次执行`), { code: 'AGENT_EVENT_LIMIT' });
    }
    buffer += fragment;
  };
  return {
    write(chunk) {
      const text = typeof chunk === 'string' ? chunk : decoder.write(chunk);
      let start = 0; let newline = text.indexOf('\n');
      while (newline >= 0) {
        append(text.slice(start, newline));
        const line = buffer.replace(/\r$/, ''); buffer = ''; bufferBytes = 0;
        processLine(line, true);
        start = newline + 1; newline = text.indexOf('\n', start);
      }
      append(text.slice(start));
    },
    end() {
      append(decoder.end());
      if (buffer) processLine(buffer.replace(/\r$/, ''));
      buffer = ''; bufferBytes = 0;
    },
  };
}

function terminateAgentProcessTree(child, forceAfterMs = 3_000) {
  if (!child?.pid || child.exitCode !== null || child.signalCode) return () => {};
  const pid = child.pid;
  const sendSignal = (signal) => {
    if (process.platform === 'win32') {
      try {
        const killer = spawn('taskkill', ['/pid', String(pid), '/t', '/f'], {
          shell: false, stdio: 'ignore', windowsHide: true,
        });
        killer.on('error', () => {});
        killer.unref();
      } catch {}
      return;
    }
    try {
      process.kill(-pid, signal);
    } catch {
      try { child.kill(signal); } catch {}
    }
  };
  sendSignal('SIGTERM');
  const forceTimer = setTimeout(() => sendSignal('SIGKILL'), forceAfterMs);
  forceTimer.unref?.();
  return () => clearTimeout(forceTimer);
}

async function shutdownAgentProcesses() {
  agentProcessQueue.close(new Error('服务正在关闭，任务已取消'));
  const children = [...activeAgentProcesses];
  await Promise.all(children.map((child) => new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode) {
      activeAgentProcesses.delete(child);
      resolve();
      return;
    }
    let settled = false;
    const cancelForcedTermination = terminateAgentProcessTree(child);
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(fallback);
      cancelForcedTermination();
      activeAgentProcesses.delete(child);
      resolve();
    };
    const fallback = setTimeout(finish, 5_000);
    fallback.unref?.();
    child.once('close', finish);
  })));
}

function runAgent(options) {
  const {
    providerMode = 'local', apiProtocol, apiBaseUrl, apiKey, agent, model = '', prompt, systemPrompt = '',
    cwd, sessionId = '', enabledMcps = [], mcpContext = {}, progressContext = {}, attachments = [], onOutput, onProgress, onActivity, signal,
    autoApprovePermissions = false, readOnly = false, onControl,
    timeoutMs = 60 * 60 * 1000, progressIntervalMs = 60_000, maxOutputBytes = 2 * 1024 * 1024,
    maxTransportBytes = Math.max(128 * 1024 * 1024, maxOutputBytes), maxEventBytes = 64 * 1024 * 1024,
  } = options;
  if (providerMode === 'api') {
    emitProgress(onProgress, '正在连接模型 API…');
    return runModelApi({
      protocol: apiProtocol,
      baseUrl: apiBaseUrl,
      apiKey,
      model,
      systemPrompt,
      prompt,
      sessionId,
      attachments,
      enabledMcps,
      mcpContext,
      onOutput,
      onProgress,
      onActivity,
      progressContext,
      signal,
      timeoutMs,
    });
  }
  const config = AGENTS[agent];
  if (readOnly && !supportsReadOnlyDraft(agent)) throw new Error('当前执行引擎不支持只读起草');
  if (!config) throw new Error('请选择受支持的智能体：Claude Code、OpenCode、TDDC 或 Codex');
  const command = locateCommand(config.command);
  if (!command) throw new Error(`${config.label} 未安装，或不在当前服务进程的 PATH 中`);
  const mcp = createMcpInvocation(agent, enabledMcps, mcpContext);
  const paths = ensureAppDirectories(mcpContext.directory);
  const runtime = ['client', 'central', 'default'].includes(mcpContext.profile) ? path.join(paths.runtime, mcpContext.profile) : paths.runtime;
  let childEnv = { ...temporaryEnvironment(paths.root), ...mcp.env };
  if (agent === 'opencode' || agent === 'tddc') {
    const openCodeRuntimeRoot = path.join(runtime, agent);
    fs.mkdirSync(openCodeRuntimeRoot, { recursive: true, mode: 0o700 });
    childEnv = { ...createOpenCodeEnvironment(openCodeRuntimeRoot, childEnv, { readOnly }), XDG_CACHE_HOME: path.join(paths.cache, agent) };
  } else if (agent === 'codex') {
    const codexRuntimeHome = path.join(runtime, mcpContext.toolScope ? 'codex-scoped' : 'codex');
    childEnv = createCodexEnvironment(codexRuntimeHome, childEnv, { disablePlugins: Boolean(mcpContext.toolScope) });
  } else if (agent === 'claude') {
    childEnv = createClaudeEnvironment(path.join(runtime, 'claude'), childEnv);
  }

  if (agent === 'codex' && typeof onControl === 'function') {
    return agentProcessQueue.run(() => runCodexAppServer({
      command, args: mcp.args, env: childEnv, cwd, model, prompt, sessionId, attachments,
      onOutput, onProgress, onActivity, onControl, signal, readOnly, autoApprovePermissions, timeoutMs, maxOutputBytes,
      registerChild: child => activeAgentProcesses.add(child), unregisterChild: child => activeAgentProcesses.delete(child),
      terminateChild: terminateAgentProcessTree,
      traceParser: createStreamingOutputParser(null, onProgress, { ...progressContext, cwd }),
    }), { signal, onProgress }).catch(error => {
      if (error.code !== 'CODEX_APP_SERVER_UNSUPPORTED') throw error;
      emitProgress(onProgress, '当前 Codex 版本不支持持续会话，补充内容将在本轮完成后处理。');
      return runAgent({ ...options, onControl: undefined });
    });
  }

  return agentProcessQueue.run(() => new Promise((resolve, reject) => {
    const initialSessionId = agent === 'claude' && !sessionId ? randomUUID() : sessionId;
    const interaction = mcpContext.assistantInteraction;
    const interactivePermissions = agent === 'claude' && !readOnly && !options.scheduled && !mcpContext.toolScope
      && Boolean(options.permissionStore && interaction?.taskId && interaction?.chatId);
    const invocation = resolveCliInvocation(command, buildArgs(agent, model, prompt, initialSessionId, Boolean(sessionId), mcp.args, {
      cwd: agent === 'tddc' ? cwd : '',
      interactivePermissions,
      scheduled: options.scheduled,
      readOnly,
      autoApprovePermissions: !readOnly && ['tddc', 'claude', 'codex'].includes(agent) && autoApprovePermissions,
    }));
    const child = spawn(invocation.command, invocation.args, {
      cwd,
      env: childEnv,
      shell: false,
      stdio: [interactivePermissions ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
    });
    activeAgentProcesses.add(child);
    child.once('spawn', () => emitProgress(onProgress, '智能体进程已启动，正在准备工具…', { phase: 'starting' }));
    const eventReader = createAgentEventReader(maxOutputBytes);
    const send = value => child.stdin.write(JSON.stringify(value) + '\n');
    const permissions = interactivePermissions ? createClaudePermissions({
      scope: options.permissionScope, projectDirectory: options.permissionProjectDirectory,
      store: options.permissionStore, taskId: interaction.taskId, chatId: interaction.chatId, cwd, send, onError: error => requestStop(error),
    }) : null;
    const plainText = [];
    let plainTextBytes = 0;
    let deltaBytes = 0;
    let stderr = '';
    let stdoutBytes = 0;
    const outputParser = createStreamingOutputParser(onOutput, (text, detail) => emitProgress(onProgress, text, detail), { ...progressContext, cwd }, {
      maxEventBytes,
      onEvent: event => {
        eventReader.consume(event);
        if (permissions) {
          permissions.consume(event);
          if (event?.type === 'result') child.stdin.end();
        }
      },
      onPlainText: (text, terminated) => {
        plainTextBytes += Buffer.byteLength(text) + (terminated ? 1 : 0);
        if (plainTextBytes > maxOutputBytes) throw outputLimitError(maxOutputBytes);
        plainText.push(text);
      },
      onDelta: text => {
        deltaBytes += Buffer.byteLength(text);
        if (deltaBytes > maxOutputBytes) throw outputLimitError(maxOutputBytes);
      },
    });
    const maxStderrBytes = 128 * 1024;
    let settled = false;
    let timer;
    let progressTimer;
    let stopFallbackTimer;
    let stopError;
    let cancelForcedTermination = () => {};
    const startedAt = Date.now();
    let lastActivityAt = startedAt;
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
      permissions?.close();
    };
    const clearTimers = () => {
      clearTimeout(timer);
      clearInterval(progressTimer);
      clearTimeout(stopFallbackTimer);
      cancelForcedTermination();
    };
    const finishError = (error) => {
      if (settled) return;
      settled = true;
      clearTimers();
      cleanup();
      reject(error);
    };
    const onAbort = () => {
      requestStop(new Error('任务已取消'));
    };
    const requestStop = (error) => {
      if (settled || stopError) return;
      stopError = error;
      clearTimeout(timer);
      clearInterval(progressTimer);
      cleanup();
      cancelForcedTermination = terminateAgentProcessTree(child);
      stopFallbackTimer = setTimeout(() => finishError(error), 5_000);
      stopFallbackTimer.unref?.();
    };
    const recordActivity = () => {
      if (settled || stopError) return;
      lastActivityAt = Date.now();
      timer?.refresh();
      try { onActivity?.(); } catch {}
    };
    const collectStdout = (chunk) => {
      if (settled || stopError) return;
      recordActivity();
      stdoutBytes += chunk.length;
      // Tool events may contain image data. Bound transport separately from
      // answer text and retain only parsed results, not the full event stream.
      if (stdoutBytes > maxTransportBytes) {
        requestStop(Object.assign(new Error(`智能体执行数据超过 ${Math.ceil(maxTransportBytes / 1024 / 1024)} MB，已停止本次执行`), { code: 'AGENT_TRANSPORT_LIMIT' }));
        return;
      }
      try { outputParser.write(chunk); } catch (error) { requestStop(error); }
    };
    const collectStderr = (chunk) => {
      recordActivity();
      const remaining = maxStderrBytes - Buffer.byteLength(stderr);
      if (remaining > 0) stderr += chunk.subarray(0, remaining).toString('utf8');
    };
    child.stdout.on('data', collectStdout);
    child.stderr.on('data', collectStderr);
    if (permissions) {
      child.stdin.on('error', error => { if (error.code !== 'EPIPE') requestStop(error); });
      child.once('spawn', () => send({ type: 'user', message: { role: 'user', content: prompt }, parent_tool_use_id: null, session_id: initialSessionId }));
    }
    child.once('error', (error) => {
      activeAgentProcesses.delete(child);
      finishError(new Error(`启动${config.label}失败：${error.message}`));
    });
    child.once('close', (code, closeSignal) => {
      activeAgentProcesses.delete(child);
      if (settled) return;
      if (stopError) {
        finishError(stopError);
        return;
      }
      try { outputParser.end(); } catch (error) { finishError(error); return; }
      settled = true;
      clearTimers();
      cleanup();
      const events = eventReader.snapshot();
      let output = events.output || (!events.structured ? plainText.join('\n').trim() : '') || stderr.trim();
      if (agent === 'claude' && events.permissionDenied && (events.output || options.scheduled)) {
        if (options.scheduled) {
          reject(new Error('Claude Code 定时任务工具授权失败（' + (events.deniedTools?.join('、') || '未知工具') +
            '）。后台无法等待人工授权。查询网页请使用 WebFetch、WebSearch，或配置 HTTP 请求步骤。'));
          return;
        }
        output += `\n\n工作台提示：本轮有工具调用未获授权（${events.deniedTools?.join('、') || 'Claude Code'}）。本轮已结束，没有待处理的授权弹窗。`;
      }
      if (code !== 0 || events.error) {
        const detail = explainAgentError(events.error || output);
        reject(new Error(`${config.label}执行失败（${closeSignal || (code === 0 ? '模型返回错误' : `退出码 ${code}`)}）${detail ? `：\n${detail}` : ''}`));
        return;
      }
      if (events.permissionDenied && !events.output) {
        const tool = events.deniedTools?.length ? `（${events.deniedTools.join('、')}）` : '';
        reject(new Error(`${config.label} 权限配置拒绝了本次工具调用${tool}，请检查${agent === 'claude' ? ' Claude 的工具权限及授权目录' : '当前执行引擎的 permission 配置'}`));
        return;
      }
      if (events.toolFailure && !events.output) {
        reject(new Error(`${config.label} 工具调用失败，且没有返回可用回复`));
        return;
      }
      resolve({
        output: output || `${config.label}已完成，没有返回文本。`,
        sessionId: initialSessionId || events.sessionId,
      });
    });
    timer = setTimeout(() => {
      requestStop(Object.assign(new Error(`${config.label}执行超时（连续 ${Math.round(timeoutMs / 1000)} 秒没有活动）`), { code: 'AGENT_TIMEOUT' }));
    }, timeoutMs);
    timer.unref?.();
    if (progressIntervalMs > 0) {
      progressTimer = setInterval(() => {
        const elapsedMinutes = Math.max(1, Math.floor((Date.now() - startedAt) / 60000));
        const quietMinutes = Math.floor((Date.now() - lastActivityAt) / 60000);
        const quiet = quietMinutes >= 2 ? `，已有 ${quietMinutes} 分钟没有新输出；长任务可能仍在运行，可手动取消` : '…';
        emitProgress(onProgress, `${config.label} 仍在运行，已等待 ${elapsedMinutes} 分钟${quiet}`);
      }, progressIntervalMs);
      progressTimer.unref?.();
    }
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
  }), { signal, onProgress });
}

function emitProgress(callback, value, detail) {
  if (typeof callback !== 'function') return;
  try { callback(value, detail); } catch {}
}

module.exports = {
  AGENTS,
  supportsReadOnlyDraft,
  listAgents,
  defaultAvailableAgent,
  listAgentModels,
  createModelListInvocation,
  createOpenCodeEnvironment,
  createCodexEnvironment,
  createClaudeEnvironment,
  AgentProcessQueue,
  DEFAULT_MAX_CONCURRENT_AGENT_PROCESSES,
  configuredAgentConcurrency,
  terminateAgentProcessTree,
  shutdownAgentProcesses,
  runAgent,
  locateCommand,
  buildArgs,
  readAgentEvents,
  createStreamingOutputParser,
};
