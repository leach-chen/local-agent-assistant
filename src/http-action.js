'use strict';

const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
const RESERVED_HEADERS = new Set(['connection', 'content-length', 'host', 'transfer-encoding']);
const SAVED_SECRET = '••••••••';
const SECRET_KEY = /authorization|token|secret|api[-_]?key|cookie|credential|password/i;
const TOKEN_PATTERN = /\{\{(message|messageArgs|staffId|sender|param\.[^{}]+|step[1-9]|step10)\}\}/g;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function sanitizeHttpSecrets(value) {
  if (Array.isArray(value)) return value.map(sanitizeHttpSecrets);
  if (!isPlainObject(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [
    key,
    SECRET_KEY.test(key) && item !== '' && item !== null && item !== undefined ? SAVED_SECRET : sanitizeHttpSecrets(item),
  ]));
}

function restoreHttpSecrets(value, previous) {
  if (Array.isArray(value)) return value.map((item, index) => restoreHttpSecrets(item, previous?.[index]));
  if (!isPlainObject(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => {
    if (SECRET_KEY.test(key) && item === SAVED_SECRET && previous && Object.hasOwn(previous, key)) return [key, previous[key]];
    return [key, restoreHttpSecrets(item, previous?.[key])];
  }));
}

function normalizeHttpAction(candidate) {
  const method = typeof candidate?.method === 'string' ? candidate.method.toUpperCase() : '';
  const urlText = typeof candidate?.url === 'string' ? candidate.url.trim() : '';
  if (!HTTP_METHODS.has(method)) throw new Error('HTTP 请求方法无效');
  if (!urlText || urlText.length > 2048 || /\{\{|\}\}/.test(urlText)) throw new Error('请填写固定的接口 URL（不能使用消息变量）');
  let url;
  try { url = new URL(urlText); } catch { throw new Error('接口 URL 格式无效'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) {
    throw new Error('接口仅支持 HTTP/HTTPS，不能包含账号、密码或片段');
  }
  if (url.search) throw new Error('查询参数请填写到“查询参数（JSON）”中，不要放在 URL 里');

  const headers = candidate.headers ?? {};
  const query = candidate.query ?? {};
  const body = candidate.body ?? null;
  if (!isPlainObject(headers) || Object.keys(headers).length > 30) throw new Error('请求头必须是最多 30 项的 JSON 对象');
  if (!isPlainObject(query) || Object.keys(query).length > 100) throw new Error('查询参数必须是最多 100 项的 JSON 对象');
  for (const [name, value] of Object.entries(headers)) {
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/.test(name) || RESERVED_HEADERS.has(name.toLowerCase())) {
      throw new Error(`请求头名称无效或不允许：${name}`);
    }
    if (typeof value !== 'string' || value.length > 8192 || /[\r\n\0]/.test(value)) {
      throw new Error(`请求头 ${name} 的值无效或过长`);
    }
  }
  for (const [name, value] of Object.entries(query)) {
    if (!name || name.length > 256 || !['string', 'number', 'boolean'].includes(typeof value)) {
      throw new Error('查询参数名称或值无效；值需为字符串、数字或布尔值');
    }
    if (typeof value === 'string' && (value.length > 8192 || value.includes('\0'))) throw new Error(`查询参数 ${name} 的值过长`);
  }
  if (body !== null && !isPlainObject(body) && !Array.isArray(body)) throw new Error('请求体必须是 JSON 对象或数组');
  if (body !== null && Buffer.byteLength(JSON.stringify(body)) > 16 * 1024) throw new Error('请求体不能超过 16 KB');
  const responsePath = typeof candidate.responsePath === 'string' ? candidate.responsePath.trim() : '';
  if (responsePath && (responsePath.length > 256 || !/^\$(?:\.[A-Za-z_$][\w$]*|\[\d+\])*$/.test(responsePath))) {
    throw new Error('JSON 响应路径格式无效，例如 $.data.status');
  }
  return { type: 'http', method, url: url.toString(), headers, query, body, responsePath };
}

function interpolate(value, input, previousResults) {
  if (typeof value === 'string') {
    return value.replace(TOKEN_PATTERN, (token, key) => {
      if (key.startsWith('param.')) return input.params?.[key.slice(6)] ?? '';
      if (key === 'message') return input.text || '';
      if (key === 'messageArgs') return input.messageArgs || '';
      if (key === 'staffId') return input.senderStaffId || '';
      if (key === 'sender') return input.sender || '';
      const index = Number(key.slice(4)) - 1;
      return previousResults[index] ?? '';
    });
  }
  if (Array.isArray(value)) return value.map((item) => interpolate(item, input, previousResults));
  if (isPlainObject(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, interpolate(item, input, previousResults)]));
  return value;
}

function readJsonPath(value, jsonPath) {
  if (!jsonPath) return value;
  const segments = [...jsonPath.matchAll(/\.([A-Za-z_$][\w$]*)|\[(\d+)\]/g)];
  let current = value;
  for (const match of segments) {
    const key = match[1] ?? Number(match[2]);
    if (current === null || current === undefined || !Object.hasOwn(current, key)) throw new Error(`响应中找不到字段：${jsonPath}`);
    current = current[key];
  }
  return current;
}

async function readLimitedResponse(response, maxBytes = 64 * 1024) {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw new Error('接口响应超过 64 KB，已停止读取');
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function executeHttpAction(action, input, previousResults = [], { fetchImpl = fetch, timeoutMs = 15000, signal } = {}) {
  const config = normalizeHttpAction(action);
  const url = new URL(config.url);
  for (const [key, value] of Object.entries(interpolate(config.query, input, previousResults))) {
    url.searchParams.set(key, String(value));
  }
  const headers = new Headers(interpolate(config.headers, input, previousResults));
  const controller = new AbortController();
  const abortFromParent = () => controller.abort();
  if (signal?.aborted) controller.abort();
  else signal?.addEventListener('abort', abortFromParent, { once: true });
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const hasBody = config.body !== null && !['GET'].includes(config.method);
    if (hasBody && !headers.has('content-type')) headers.set('content-type', 'application/json');
    const response = await fetchImpl(url, {
      method: config.method,
      headers,
      ...(hasBody ? { body: JSON.stringify(interpolate(config.body, input, previousResults)) } : {}),
      redirect: 'error',
      signal: controller.signal,
    });
    const text = await readLimitedResponse(response);
    if (!response.ok) throw new Error(`接口返回 HTTP ${response.status}`);
    if (!text) return `接口请求成功（HTTP ${response.status}，无响应内容）`;
    const isJson = /\bjson\b/i.test(response.headers.get('content-type') || '');
    let output = text;
    if (config.responsePath || isJson) {
      let parsed;
      try { parsed = JSON.parse(text); } catch { throw new Error('接口声明返回 JSON，但响应内容格式无效'); }
      const selected = readJsonPath(parsed, config.responsePath);
      output = typeof selected === 'string' ? selected : JSON.stringify(selected, null, 2);
    }
    return output.slice(0, 64 * 1024);
  } catch (error) {
    if (error.name === 'AbortError') {
      if (signal?.aborted) throw new Error('任务已取消');
      throw new Error(`接口请求超时（${Math.round(timeoutMs / 1000)} 秒）`);
    }
    if (error instanceof TypeError) throw new Error(`接口请求失败：${error.message}`);
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abortFromParent);
  }
}

module.exports = { executeHttpAction, normalizeHttpAction, restoreHttpSecrets, sanitizeHttpSecrets };
