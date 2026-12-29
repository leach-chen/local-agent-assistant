'use strict';
const { describeToolCall } = require('./execution-progress');

const fs = require('node:fs');
const path = require('node:path');
const { MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS_PER_MESSAGE } = require('./assistant-attachments');
const { createMcpToolRuntime } = require('./mcp-tool-runtime');
const { ASSISTANT_INTERACTION_TOOL_TIMEOUT_MS } = require('./builtin-mcp-registry');

const DEFAULT_API_BASE_URLS = Object.freeze({
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com/v1',
});
const IMAGE_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);
const TEXT_EXTENSIONS = new Set([
  '.txt', '.md', '.markdown', '.json', '.jsonl', '.csv', '.tsv', '.xml', '.yaml', '.yml',
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.css', '.html', '.htm', '.sql', '.sh',
  '.py', '.java', '.kt', '.go', '.rs', '.c', '.h', '.cpp', '.hpp', '.properties', '.log',
]);
const MAX_TEXT_ATTACHMENT_BYTES = 512 * 1024;
const MAX_TOTAL_TEXT_ATTACHMENT_BYTES = 1024 * 1024;
const MAX_IMAGE_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const MAX_SESSION_BYTES = 96 * 1024;
const MAX_SESSION_MESSAGES = 24;
const MAX_TOOL_ROUNDS = 6;
const MAX_TOOL_CALLS = 12;

function normalizeApiBaseUrl(protocol, value) {
  const input = String(value || DEFAULT_API_BASE_URLS[protocol] || '').trim().replace(/\/+$/, '');
  if (!input || input.length > 2048 || input.includes('\0')) throw new Error('模型 API 地址无效或过长');
  let url;
  try { url = new URL(input); } catch { throw new Error('模型 API 地址格式无效'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('模型 API 地址仅支持不含账号密码的 HTTP 或 HTTPS 地址');
  }
  return url.toString().replace(/\/+$/, '');
}

function apiEndpoint(protocol, baseUrl) {
  const base = normalizeApiBaseUrl(protocol, baseUrl);
  if (protocol === 'openai') return /\/chat\/completions$/i.test(base) ? base : `${base}/chat/completions`;
  if (protocol === 'anthropic') return /\/messages$/i.test(base) ? base : `${base}/messages`;
  throw new Error('请选择 OpenAI 兼容或 Anthropic API 协议');
}

function validateModelApiConfig({ protocol, baseUrl, apiKey, model }) {
  const normalizedProtocol = protocol === 'anthropic' ? 'anthropic' : protocol === 'openai' ? 'openai' : '';
  if (!normalizedProtocol) throw new Error('请选择有效的模型 API 协议');
  const normalizedKey = String(apiKey || '').trim();
  const normalizedModel = String(model || '').trim();
  if (!normalizedKey || normalizedKey.length > 4096 || normalizedKey.includes('\0')) throw new Error('请填写有效的 API Key');
  if (!normalizedModel || normalizedModel.length > 200 || normalizedModel.includes('\0')) throw new Error('请填写有效的模型标识');
  return {
    protocol: normalizedProtocol,
    baseUrl: normalizeApiBaseUrl(normalizedProtocol, baseUrl),
    apiKey: normalizedKey,
    model: normalizedModel,
  };
}

function decodeSession(value) {
  if (typeof value !== 'string' || !value.startsWith('api-v1:')) return [];
  try {
    const parsed = JSON.parse(Buffer.from(value.slice(7), 'base64url').toString('utf8'));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((message) => ['user', 'assistant'].includes(message?.role)
      && typeof message.content === 'string')
      .slice(-MAX_SESSION_MESSAGES)
      .map((message) => ({ role: message.role, content: message.content.slice(0, 32000) }));
  } catch {
    return [];
  }
}

function encodeSession(messages) {
  const history = messages.slice(-MAX_SESSION_MESSAGES);
  while (history.length && Buffer.byteLength(JSON.stringify(history)) > MAX_SESSION_BYTES) history.shift();
  return `api-v1:${Buffer.from(JSON.stringify(history)).toString('base64url')}`;
}

function prepareAttachments(attachments = []) {
  const images = [];
  const textParts = [];
  let totalTextBytes = 0;
  for (const attachment of Array.isArray(attachments) ? attachments.slice(0, MAX_ATTACHMENTS_PER_MESSAGE) : []) {
    const filePath = String(attachment?.path || '');
    if (!filePath) continue;
    let stat;
    try { stat = fs.statSync(filePath); } catch { continue; }
    if (!stat.isFile()) continue;
    const filename = String(attachment.filename || path.basename(filePath)).slice(0, 180);
    const mimeType = String(attachment.mimeType || '').toLowerCase();
    if (IMAGE_MIME_TYPES.has(mimeType)) {
      const imageLimit = attachment.chatId ? MAX_ATTACHMENT_BYTES : MAX_IMAGE_ATTACHMENT_BYTES;
      if (stat.size > imageLimit) {
        textParts.push(`\n[图片附件 ${filename} 超过 ${imageLimit / (1024 * 1024)} MB，未传给模型]`);
        continue;
      }
      images.push({ filename, mimeType, data: fs.readFileSync(filePath).toString('base64') });
      continue;
    }
    const textLike = mimeType.startsWith('text/') || mimeType === 'application/json'
      || mimeType === 'application/xml' || TEXT_EXTENSIONS.has(path.extname(filename).toLowerCase());
    if (!textLike) {
      textParts.push(`\n[附件 ${filename} 的格式暂不支持直接传给 API 模型]`);
      continue;
    }
    if (stat.size > MAX_TEXT_ATTACHMENT_BYTES || totalTextBytes + stat.size > MAX_TOTAL_TEXT_ATTACHMENT_BYTES) {
      textParts.push(`\n[文本附件 ${filename} 超过读取上限，未传给模型]`);
      continue;
    }
    totalTextBytes += stat.size;
    const content = fs.readFileSync(filePath, 'utf8');
    textParts.push(`\n\n<user_attachment name=${JSON.stringify(filename)}>\n${content}\n</user_attachment>`);
  }
  return { images, textSuffix: textParts.join('') };
}

async function readErrorResponse(response, action) {
  const text = (await response.text()).slice(0, 4000);
  let detail = text;
  try {
    const data = JSON.parse(text);
    detail = data.error?.message || data.message || data.error || text;
  } catch {}
  throw new Error(`${action}失败 (HTTP ${response.status})${detail ? `：${detail}` : ''}`);
}

async function consumeSse(response, onEvent, onActivity) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('模型 API 没有返回可读取的流');
  const decoder = new TextDecoder();
  let buffer = '';
  const consumeBlock = (block) => {
    const lines = block.split(/\r?\n/);
    const event = lines.find((line) => line.startsWith('event:'))?.slice(6).trim() || '';
    const data = lines.filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
    if (data && data !== '[DONE]') onEvent(event, data);
  };
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    if (value?.length) onActivity?.();
    buffer += decoder.decode(value, { stream: true });
    let boundary = buffer.search(/\r?\n\r?\n/);
    while (boundary >= 0) {
      const separator = buffer.slice(boundary).match(/^\r?\n\r?\n/)[0];
      consumeBlock(buffer.slice(0, boundary));
      buffer = buffer.slice(boundary + separator.length);
      boundary = buffer.search(/\r?\n\r?\n/);
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) consumeBlock(buffer);
}

function requestSignal(externalSignal, timeoutMs) {
  const controller = new AbortController();
  const onAbort = () => controller.abort(externalSignal?.reason || new Error('任务已取消'));
  if (externalSignal?.aborted) onAbort();
  else externalSignal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(Object.assign(
    new Error(`模型 API 执行超时（连续 ${Math.round(timeoutMs / 1000)} 秒没有活动）`),
    { code: 'AGENT_TIMEOUT' },
  )), timeoutMs);
  timer.unref?.();
  let closed = false;
  return {
    signal: controller.signal,
    activity() {
      if (!closed && !controller.signal.aborted) timer.refresh();
    },
    cleanup() {
      closed = true;
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onAbort);
    },
  };
}

function emit(callback, value) {
  if (!value || typeof callback !== 'function') return;
  try { callback(value); } catch {}
}

function parseToolArguments(value) {
  if (!String(value || '').trim()) return {};
  const parsed = JSON.parse(value);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('工具参数必须是 JSON 对象');
  return parsed;
}

function modelRequestProgress(onProgress, round) {
  const step = { id: `model-request-${round}`, kind: 'model', title: `请求模型回复 · 第 ${round + 1} 轮`, status: 'running', startedAt: Date.now() };
  let finished = false;
  const report = status => {
    if (finished) return;
    finished = status !== 'running';
    try { onProgress?.(step.title, { step: { ...step, status, ...(finished ? { finishedAt: Date.now() } : {}) }, phase: 'running', activity: true }); } catch {}
  };
  report('running'); return report;
}

async function executeToolCalls(toolCalls, callTool, usedCalls, onProgress, progressContext) {
  const results = [];
  let count = usedCalls;
  for (const call of toolCalls) {
    count += 1;
    if (count > MAX_TOOL_CALLS) {
      results.push({ ...call, content: `工具调用次数超过上限（${MAX_TOOL_CALLS} 次），本次调用未执行。`, isError: true });
      continue;
    }
    let args;
    try { args = parseToolArguments(call.arguments); }
    catch (error) {
      results.push({ ...call, content: `工具参数解析失败：${error.message}`, isError: true });
      continue;
    }
    const step = { ...describeToolCall(call.name, args, progressContext), id: call.id, status: 'running', startedAt: Date.now() };
    const report = status => { try { onProgress?.(step.title, { step: { ...step, status, ...(status !== 'running' ? { finishedAt: Date.now() } : {}) }, activity: true, phase: 'running' }); } catch {} };
    report('running');
    try {
      const value = await callTool(call.name, args);
      report(value?.isError ? 'failed' : 'completed');
      results.push({
        ...call,
        content: typeof value === 'string' ? value : String(value?.content || ''),
        isError: Boolean(value?.isError),
      });
    } catch (error) {
      report('failed');
      results.push({ ...call, content: `工具执行失败：${error.message}`, isError: true });
    }
  }
  return { results, usedCalls: count };
}

async function runOpenAi(config, {
  systemPrompt, prompt, history, images, tools, callTool, onOutput, onProgress, onActivity, progressContext, signal,
}) {
  const content = images.length
    ? [{ type: 'text', text: prompt }, ...images.map((image) => ({
      type: 'image_url', image_url: { url: `data:${image.mimeType};base64,${image.data}` },
    }))]
    : prompt;
  const messages = [
    ...(systemPrompt ? [{ role: 'system', content: systemPrompt }] : []),
    ...history,
    { role: 'user', content },
  ];
  let output = '';
  let usedCalls = 0;
  for (let round = 0; round <= MAX_TOOL_ROUNDS; round += 1) {
    const reportRequest = modelRequestProgress(onProgress, round);
    try {
      const response = await fetch(apiEndpoint('openai', config.baseUrl), {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${config.apiKey}` },
        body: JSON.stringify({
          model: config.model,
          messages,
          stream: true,
          ...(tools.length ? { tools: tools.map((tool) => ({
            type: 'function',
            function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
          })) } : {}),
        }),
        signal,
      });
      if (!response.ok) await readErrorResponse(response, 'OpenAI 兼容模型请求');
      let text = '';
      let toolCalls = [];
      if (!String(response.headers.get('content-type') || '').includes('text/event-stream')) {
        const data = await response.json();
        const message = data.choices?.[0]?.message || {};
        text = typeof message.content === 'string' ? message.content : '';
        toolCalls = (message.tool_calls || []).map((call, index) => ({
          id: call.id || `call_${round}_${index}`,
          name: call.function?.name || '',
          arguments: call.function?.arguments || '{}',
        })).filter((call) => call.name);
        emit(onOutput, text);
      } else {
        const partialCalls = new Map();
        await consumeSse(response, (_event, data) => {
          let parsed;
          try { parsed = JSON.parse(data); } catch { return; }
          const delta = parsed.choices?.[0]?.delta || {};
          if (typeof delta.content === 'string') {
            text += delta.content;
            emit(onOutput, delta.content);
          }
          for (const fragment of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
            const index = Number.isInteger(fragment.index) ? fragment.index : partialCalls.size;
            const current = partialCalls.get(index) || { id: '', name: '', arguments: '' };
            if (fragment.id) current.id += fragment.id;
            if (fragment.function?.name) current.name += fragment.function.name;
            if (fragment.function?.arguments) current.arguments += fragment.function.arguments;
            partialCalls.set(index, current);
          }
        }, onActivity);
        toolCalls = [...partialCalls.entries()].sort(([a], [b]) => a - b).map(([index, call]) => ({
          id: call.id || `call_${round}_${index}`,
          name: call.name,
          arguments: call.arguments || '{}',
        })).filter((call) => call.name);
      }
      reportRequest('completed');
      output += text;
      if (!toolCalls.length) return output;
      if (!callTool) throw new Error('模型请求调用了工具，但本机没有可用的 MCP 工具运行时');
      if (round === MAX_TOOL_ROUNDS) throw new Error(`模型工具调用超过 ${MAX_TOOL_ROUNDS} 轮，已停止`);
      messages.push({
        role: 'assistant',
        content: text || null,
        tool_calls: toolCalls.map((call) => ({
          id: call.id, type: 'function', function: { name: call.name, arguments: call.arguments },
        })),
      });
      const executed = await executeToolCalls(toolCalls, callTool, usedCalls, onProgress, progressContext);
      usedCalls = executed.usedCalls;
      for (const result of executed.results) {
        messages.push({ role: 'tool', tool_call_id: result.id, content: result.content || '工具未返回内容' });
      }
    } catch (error) {
      reportRequest('failed');
      if (signal?.aborted) throw signal.reason || new Error('任务已取消');
      throw error;
    }
  }
  return output;
}

async function runAnthropic(config, {
  systemPrompt, prompt, history, images, tools, callTool, onOutput, onProgress, onActivity, progressContext, signal,
}) {
  const content = [
    { type: 'text', text: prompt },
    ...images.map((image) => ({
      type: 'image',
      source: { type: 'base64', media_type: image.mimeType, data: image.data },
    })),
  ];
  const messages = [...history, { role: 'user', content }];
  let output = '';
  let usedCalls = 0;
  for (let round = 0; round <= MAX_TOOL_ROUNDS; round += 1) {
    const reportRequest = modelRequestProgress(onProgress, round);
    try {
      const response = await fetch(apiEndpoint('anthropic', config.baseUrl), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': config.apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: config.model,
          system: systemPrompt || undefined,
          messages,
          max_tokens: 4096,
          stream: true,
          ...(tools.length ? { tools: tools.map((tool) => ({
            name: tool.name, description: tool.description, input_schema: tool.inputSchema,
          })) } : {}),
        }),
        signal,
      });
      if (!response.ok) await readErrorResponse(response, 'Anthropic 模型请求');
      const blocks = [];
      if (!String(response.headers.get('content-type') || '').includes('text/event-stream')) {
        const data = await response.json();
        for (const block of Array.isArray(data.content) ? data.content : []) {
          if (block.type === 'text' && block.text) {
            output += block.text;
            emit(onOutput, block.text);
          }
          blocks.push(block);
        }
      } else {
        const partial = new Map();
        await consumeSse(response, (event, data) => {
          let parsed;
          try { parsed = JSON.parse(data); } catch { return; }
          if (event === 'error' || parsed.type === 'error') throw new Error(parsed.error?.message || 'Anthropic 流式响应失败');
          if (parsed.type === 'content_block_start') {
            const block = parsed.content_block || {};
            partial.set(parsed.index, block.type === 'tool_use'
              ? { type: 'tool_use', id: block.id, name: block.name, inputText: block.input && Object.keys(block.input).length ? JSON.stringify(block.input) : '' }
              : { type: 'text', text: block.text || '' });
          }
          if (parsed.type === 'content_block_delta') {
            const block = partial.get(parsed.index) || {};
            if (parsed.delta?.type === 'text_delta' && parsed.delta.text) {
              block.type = 'text';
              block.text = `${block.text || ''}${parsed.delta.text}`;
              output += parsed.delta.text;
              emit(onOutput, parsed.delta.text);
            } else if (parsed.delta?.type === 'input_json_delta') {
              block.inputText = `${block.inputText || ''}${parsed.delta.partial_json || ''}`;
            }
            partial.set(parsed.index, block);
          }
        }, onActivity);
        for (const [, block] of [...partial.entries()].sort(([a], [b]) => a - b)) {
          if (block.type === 'tool_use') {
            let input = {};
            try { input = block.inputText ? JSON.parse(block.inputText) : {}; } catch {}
            blocks.push({ type: 'tool_use', id: block.id, name: block.name, input });
          } else if (block.type === 'text') blocks.push({ type: 'text', text: block.text || '' });
        }
      }
      reportRequest('completed');
      const toolCalls = blocks.filter((block) => block.type === 'tool_use' && block.name).map((block, index) => ({
        id: block.id || `toolu_${round}_${index}`,
        name: block.name,
        arguments: JSON.stringify(block.input || {}),
      }));
      if (!toolCalls.length) return output;
      if (!callTool) throw new Error('模型请求调用了工具，但本机没有可用的 MCP 工具运行时');
      if (round === MAX_TOOL_ROUNDS) throw new Error(`模型工具调用超过 ${MAX_TOOL_ROUNDS} 轮，已停止`);
      messages.push({ role: 'assistant', content: blocks });
      const executed = await executeToolCalls(toolCalls, callTool, usedCalls, onProgress, progressContext);
      usedCalls = executed.usedCalls;
      messages.push({
        role: 'user',
        content: executed.results.map((result) => ({
          type: 'tool_result', tool_use_id: result.id, content: result.content || '工具未返回内容', is_error: result.isError,
        })),
      });
    } catch (error) {
      reportRequest('failed');
      if (signal?.aborted) throw signal.reason || new Error('任务已取消');
      throw error;
    }
  }
  return output;
}

async function runModelApi({
  protocol, baseUrl, apiKey, model, systemPrompt = '', prompt, sessionId = '', attachments = [],
  enabledMcps = [], mcpContext = {}, progressContext = {}, mcpRuntime = null, onOutput, onProgress, onActivity, signal, timeoutMs = 60 * 60 * 1000,
}) {
  const config = validateModelApiConfig({ protocol, baseUrl, apiKey, model });
  const history = decodeSession(sessionId);
  const prepared = prepareAttachments(attachments);
  const userPrompt = `${String(prompt || '')}${prepared.textSuffix}`;
  const request = requestSignal(signal, timeoutMs);
  const recordActivity = () => {
    request.activity();
    try { onActivity?.(); } catch {}
  };
  const reportProgress = (text, detail) => {
    if (detail?.activity === true) recordActivity();
    try { onProgress?.(text, detail); } catch {}
  };
  let runtime = mcpRuntime;
  let ownsRuntime = false;
  let output;
  try {
    request.signal.throwIfAborted();
    if (!runtime && Array.isArray(enabledMcps) && enabledMcps.length) {
      runtime = await createMcpToolRuntime(enabledMcps, mcpContext, {
        signal: request.signal,
        onProgress: reportProgress,
        traceTools: false,
        ...(mcpContext.assistantInteraction || mcpContext.workflowDispatch
          ? { requestTimeoutMs: ASSISTANT_INTERACTION_TOOL_TIMEOUT_MS }
          : {}),
      });
      ownsRuntime = true;
    }
    for (const error of runtime?.startupErrors || []) emit(reportProgress, `MCP 未就绪：${error}`);
    const options = {
      systemPrompt: String(systemPrompt || ''), prompt: userPrompt, history, images: prepared.images,
      tools: Array.isArray(runtime?.tools) ? runtime.tools : [],
      callTool: runtime ? async (name, args) => {
        request.signal.throwIfAborted();
        const result = await runtime.callTool(name, args);
        request.signal.throwIfAborted();
        return result;
      } : null,
      onOutput, onProgress: reportProgress, onActivity: recordActivity, progressContext, signal: request.signal,
    };
    output = config.protocol === 'anthropic'
      ? await runAnthropic(config, options)
      : await runOpenAi(config, options);
    request.signal.throwIfAborted();
  } catch (error) {
    if (signal?.aborted) throw new Error('任务已取消');
    if (request.signal.aborted) throw request.signal.reason;
    throw error;
  } finally {
    request.cleanup();
    if (ownsRuntime) runtime?.close?.();
  }
  if (!String(output || '').trim()) throw new Error('模型 API 没有返回文本内容');
  const historyPrompt = prepared.images.length
    ? `${String(prompt || '')}\n[本轮包含图片：${prepared.images.map((image) => image.filename).join('、')}]${prepared.textSuffix}`
    : userPrompt;
  return {
    output: String(output).trim(),
    sessionId: encodeSession([...history, { role: 'user', content: historyPrompt }, { role: 'assistant', content: String(output).trim() }]),
  };
}

async function testModelApi(config, options = {}) {
  const result = await runModelApi({
    ...config,
    systemPrompt: '你正在执行模型 API 连接测试。',
    prompt: '只回复 OK',
    timeoutMs: options.timeoutMs || 30000,
  });
  return result.output;
}

module.exports = {
  DEFAULT_API_BASE_URLS,
  normalizeApiBaseUrl,
  validateModelApiConfig,
  runModelApi,
  testModelApi,
  decodeSession,
  encodeSession,
  prepareAttachments,
};
