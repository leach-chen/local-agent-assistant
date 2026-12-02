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

function configuredAgentConcurrency(env = process.env) {
  const value = Number(env.DINGBOT_AGENT_CONCURRENCY);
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
  const suffixes = process.platform === 'win32'
    ? (env.PATHEXT || '.EXE;.CMD;.BAT').split(';')
    : [''];
  for (const directory of (env.PATH || '').split(path.delimiter)) {
    if (!directory) continue;
    for (const suffix of suffixes) {
      const candidate = path.join(directory, `${command}${suffix}`);
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {}
    }
  }
  return '';
}

function listAgents() {
  return Object.entries(AGENTS).map(([id, config]) => ({
    id,
    label: config.label,
    available: Boolean(locateCommand(config.command)),
  }));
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

function writeFilteredOpenCodeConfig(userConfigFile, isolatedConfigDirectory) {
  if (!userConfigFile) return '';
  const serialized = `${JSON.stringify(readFilteredOpenCodeConfig(userConfigFile), null, 2)}\n`;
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

function createOpenCodeEnvironment(isolatedRoot, sourceEnv = process.env) {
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
  const filteredConfigFile = writeFilteredOpenCodeConfig(userConfigFile, isolatedConfigDirectory);
  return {
    ...sourceEnv,
    ...(filteredConfigFile ? { OPENCODE_CONFIG: filteredConfigFile } : {}),
    OPENCODE_CONFIG_DIR: isolatedConfigDirectory,
    XDG_CONFIG_HOME: isolatedXdgConfigHome,
    XDG_DATA_HOME: path.join(isolatedRoot, 'data'),
    XDG_CACHE_HOME: path.join(isolatedRoot, 'cache'),
  };
}

function copyCodexRuntimeFile(sourceHome, runtimeHome, filename) {
  const source = path.join(sourceHome, filename);
  const target = path.join(runtimeHome, filename);
  if (source === target || !fs.existsSync(source)) return;
  const sourceStat = fs.statSync(source);
  if (!sourceStat.isFile()) return;
  let targetStat;
  try { targetStat = fs.statSync(target); } catch {}
  if (targetStat?.isFile() && targetStat.mtimeMs >= sourceStat.mtimeMs) return;
  fs.copyFileSync(source, target);
  try { fs.chmodSync(target, 0o600); } catch {}
}

function writeFilteredCodexConfig(sourceHome, runtimeHome) {
  const source = path.join(sourceHome, 'config.toml');
  if (!fs.existsSync(source)) return;
  let parsed;
  try {
    parsed = TOML.parse(fs.readFileSync(source, 'utf8'));
  } catch (error) {
    throw new Error(`Codex 配置解析失败：${error.message}`);
  }
  delete parsed.mcp_servers;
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

function createCodexEnvironment(runtimeHome, sourceEnv = process.env) {
  const sourceHome = sourceEnv.CODEX_HOME
    || path.join(sourceEnv.HOME || os.homedir(), '.codex');
  fs.mkdirSync(runtimeHome, { recursive: true, mode: 0o700 });
  copyCodexRuntimeFile(sourceHome, runtimeHome, 'auth.json');
  writeFilteredCodexConfig(sourceHome, runtimeHome);
  return { ...sourceEnv, CODEX_HOME: runtimeHome };
}

function createModelListInvocation(agent, isolatedRoot = '', sourceEnv = process.env) {
  if (!['opencode', 'tddc'].includes(agent)) return { args: ['models'], env: sourceEnv };
  return {
    args: agent === 'tddc' ? ['--pure', 'models'] : ['models'],
    env: createOpenCodeEnvironment(isolatedRoot, sourceEnv),
  };
}

async function listAgentModels(agent) {
  if (!['opencode', 'tddc'].includes(agent)) throw new Error('该智能体不支持读取模型列表');
  const cached = modelCache.get(agent);
  if (cached && cached.expiresAt > Date.now()) return cached.models;

  const config = AGENTS[agent];
  const command = locateCommand(config.command);
  if (!command) throw new Error(`${config.label} 未安装，或不在当前服务进程的 PATH 中`);
  let isolatedRoot = '';
  if (agent === 'opencode' || agent === 'tddc') {
    isolatedRoot = fs.mkdtempSync(path.join(os.tmpdir(), `dingrobot-${agent}-models-`));
  }
  const { args, env } = createModelListInvocation(agent, isolatedRoot);
  let stdout;
  try {
    ({ stdout } = await execFileAsync(command, args, {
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
    return [resumeSession ? '--resume' : '--session-id', ...(sessionId ? [sessionId] : [randomUUID()]), '-p', prompt, '--output-format', 'stream-json', '--verbose', ...(options.autoApprovePermissions ? ['--permission-mode', 'auto'] : []), ...(model ? ['--model', model] : []), ...extraArgs];
  }
  if (agent === 'opencode') {
    const args = ['run', ...(sessionId ? ['--session', sessionId] : []), '--format', 'json'];
    return [...args, ...(model ? ['--model', model] : []), prompt, ...extraArgs];
  }
  if (agent === 'tddc') {
    const args = ['--pure', 'run', ...(sessionId ? ['--session', sessionId] : ['--create-session', '钉钉会话']), '--format', 'json'];
    return [
      ...args,
      ...(options.autoApprovePermissions ? ['--dangerously-skip-permissions'] : []),
      ...(options.cwd ? ['--dir', options.cwd] : []),
      ...(model ? ['--model', model] : []),
      prompt,
      ...extraArgs,
    ];
  }
  if (agent === 'codex') {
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

function readAgentEvents(stdout) {
  let sessionId = '';
  let resultText = '';
  let structured = false;
  let permissionDenied = false;
  let toolFailure = false;
  const finalText = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const event = JSON.parse(line);
      structured = true;
      sessionId ||= event.thread_id || event.threadId || event.sessionID || event.sessionId || event.session_id || '';
      if (event.type === 'result' && typeof event.result === 'string') resultText = normalizeAgentText(event.result);
      const item = event.item || event.part || {};
      const state = item.state || {};
      const failureDetail = state.error || state.output || event.error?.message || event.error || '';
      if (['error', 'failed'].includes(String(state.status || item.status || '').toLowerCase())) {
        toolFailure = true;
        permissionDenied ||= isPermissionRejection(failureDetail);
      }
      let text = '';
      if (item.type === 'agent_message' && typeof item.text === 'string') text = item.text;
      else if (item.type === 'text' && typeof item.text === 'string' && event.type !== 'text-delta') text = item.text;
      else if (event.type === 'text' && typeof event.text === 'string' && !event.delta) text = event.text;
      text = normalizeAgentText(text);
      if (text) finalText.push(text);
    } catch {}
  }
  return {
    sessionId,
    output: (resultText || finalText.join('')).trim(),
    structured,
    permissionDenied,
    toolFailure,
  };
}

function createStreamingOutputParser(onOutput = () => {}, onProgress = () => {}) {
  let buffer = '';
  const emit = (callback, value) => {
    if (typeof value !== 'string' || !value) return;
    try { callback(value); } catch {}
  };
  const processLine = (line) => {
    if (!line.trim()) return;
    let event;
    try { event = JSON.parse(line); } catch {
      if (!/^\s*[\[{]/.test(line)) emit(onOutput, `${line}\n`);
      return;
    }

    let delta = '';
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
    emit(onOutput, delta);

    const block = event.event?.content_block || event.content_block || event.item || event.part || {};
    const blockType = String(block.type || '').toLowerCase().replace(/-/g, '_');
    const eventType = String(event.type || '').toLowerCase().replace(/-/g, '_');
    const status = String(block.status || block.state?.status || '').toLowerCase();
    const completed = eventType.endsWith('completed') || ['completed', 'success', 'done'].includes(status);
    const failed = eventType.endsWith('failed') || ['error', 'failed'].includes(status);
    const rawToolName = block.name || block.tool_name || block.tool || event.name || event.tool || '';
    const toolName = String(rawToolName).replace(/[^A-Za-z0-9_.:/ -]/g, '').trim().slice(0, 80) || '工具';
    if (['tool_use', 'tool', 'mcp_tool_call', 'tool_call', 'dynamic_tool_call'].includes(blockType)) {
      emit(onProgress, failed ? `${toolName} 调用失败，正在处理错误…` : completed ? `${toolName} 调用完成，正在处理结果…` : `正在调用 ${toolName}…`);
    } else if (blockType === 'command_execution') {
      emit(onProgress, completed ? '命令执行完成，正在处理结果…' : '正在执行命令…');
    } else if (blockType === 'file_change') {
      emit(onProgress, completed ? '文件更新完成，正在检查结果…' : '正在更新文件…');
    } else if (blockType === 'web_search') {
      emit(onProgress, completed ? '资料搜索完成，正在整理结果…' : '正在搜索资料…');
    } else if (blockType === 'reasoning' && !completed) {
      emit(onProgress, '正在分析问题…');
    } else if (blockType === 'todo_list') {
      emit(onProgress, '正在更新任务计划…');
    } else if (event.type === 'tool.start' || event.type === 'tool_use') {
      emit(onProgress, `正在调用 ${toolName}…`);
    }
  };
  return {
    write(chunk) {
      buffer += chunk.toString('utf8');
      let newline = buffer.indexOf('\n');
      while (newline >= 0) {
        processLine(buffer.slice(0, newline).replace(/\r$/, ''));
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf('\n');
      }
    },
    end() {
      if (buffer) processLine(buffer.replace(/\r$/, ''));
      buffer = '';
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

function runAgent({
  providerMode = 'local', apiProtocol, apiBaseUrl, apiKey, agent, model = '', prompt, systemPrompt = '',
  cwd, sessionId = '', enabledMcps = [], mcpContext = {}, attachments = [], onOutput, onProgress, onActivity, signal,
  autoApprovePermissions = false,
  timeoutMs = 2 * 60 * 60 * 1000, progressIntervalMs = 15_000, maxOutputBytes = 2 * 1024 * 1024,
}) {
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
      signal,
      timeoutMs,
    });
  }
  const config = AGENTS[agent];
  if (!config) throw new Error('请选择受支持的智能体：Claude Code、OpenCode 或 Codex');
  const command = locateCommand(config.command);
  if (!command) throw new Error(`${config.label} 未安装，或不在当前服务进程的 PATH 中`);
  const mcp = createMcpInvocation(agent, enabledMcps, mcpContext);
  let childEnv = { ...process.env, ...mcp.env };
  if (agent === 'opencode' || agent === 'tddc') {
    const openCodeRuntimeRoot = path.join(
      mcpContext.directory || path.join(os.tmpdir(), `dingrobot-${agent}-${process.pid}`),
      `${agent}-runtime`,
    );
    fs.mkdirSync(openCodeRuntimeRoot, { recursive: true, mode: 0o700 });
    childEnv = createOpenCodeEnvironment(openCodeRuntimeRoot, childEnv);
  } else if (agent === 'codex') {
    const codexRuntimeHome = path.join(
      mcpContext.directory || path.join(os.tmpdir(), `dingrobot-codex-${process.pid}`),
      'codex-runtime',
    );
    childEnv = createCodexEnvironment(codexRuntimeHome, childEnv);
  }

  return agentProcessQueue.run(() => new Promise((resolve, reject) => {
    emitProgress(onProgress, `正在启动 ${config.label}…`, { phase: 'running' });
    const initialSessionId = agent === 'claude' && !sessionId ? randomUUID() : sessionId;
    const child = spawn(command, buildArgs(agent, model, prompt, initialSessionId, Boolean(sessionId), mcp.args, {
      cwd: agent === 'tddc' ? cwd : '',
      autoApprovePermissions: ['tddc', 'claude', 'codex'].includes(agent) && autoApprovePermissions,
    }), {
      cwd,
      env: childEnv,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
    });
    activeAgentProcesses.add(child);
    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    const outputParser = createStreamingOutputParser(onOutput, (text) => emitProgress(onProgress, text, { activity: true, phase: 'running' }));
    const maxStderrBytes = 128 * 1024;
    let settled = false;
    let timer;
    let progressTimer;
    let stopFallbackTimer;
    let stopError;
    let cancelForcedTermination = () => {};
    const startedAt = Date.now();
    let lastActivityAt = startedAt;
    const cleanup = () => signal?.removeEventListener('abort', onAbort);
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
    const collectStdout = (chunk) => {
      lastActivityAt = Date.now();
      try { onActivity?.(); } catch {}
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxOutputBytes) {
        requestStop(new Error(`智能体标准输出超过 ${Math.ceil(maxOutputBytes / 1024)} KB，已停止本次执行`));
        return;
      }
      stdout += chunk.toString('utf8');
      outputParser.write(chunk);
    };
    const collectStderr = (chunk) => {
      const remaining = maxStderrBytes - Buffer.byteLength(stderr);
      if (remaining > 0) stderr += chunk.subarray(0, remaining).toString('utf8');
    };
    child.stdout.on('data', collectStdout);
    child.stderr.on('data', collectStderr);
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
      settled = true;
      clearTimers();
      cleanup();
      outputParser.end();
      const events = readAgentEvents(stdout);
      const output = events.output || (!events.structured ? stdout.trim() : '') || stderr.trim();
      if (code !== 0) {
        reject(new Error(`${config.label}执行失败（${closeSignal || `退出码 ${code}`}）${output ? `：\n${output}` : ''}`));
        return;
      }
      if (events.permissionDenied) {
        reject(new Error(`${config.label} 权限配置明确拒绝了本次工具调用，请检查 TDDC/OpenCode 的 permission 配置`));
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
      requestStop(Object.assign(new Error(`${config.label}执行超时（${Math.round(timeoutMs / 1000)} 秒）`), { code: 'AGENT_TIMEOUT' }));
    }, timeoutMs);
    timer.unref?.();
    if (progressIntervalMs > 0) {
      progressTimer = setInterval(() => {
        const elapsedSeconds = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
        const quietSeconds = Math.round((Date.now() - lastActivityAt) / 1000);
        const quiet = quietSeconds >= 120 ? `，已有 ${quietSeconds} 秒没有新输出；长任务可能仍在运行，可手动取消` : '…';
        emitProgress(onProgress, `${config.label} 仍在运行，已等待 ${elapsedSeconds} 秒${quiet}`);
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
  listAgents,
  listAgentModels,
  createModelListInvocation,
  createOpenCodeEnvironment,
  createCodexEnvironment,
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
