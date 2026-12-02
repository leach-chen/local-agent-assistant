'use strict';

const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);
const RESTRICTED_HEADERS = new Set(['connection', 'content-length', 'host', 'transfer-encoding']);

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizeNetworkRequest(candidate) {
  const method = typeof candidate?.method === 'string' ? candidate.method.toUpperCase() : '';
  if (!METHODS.has(method)) throw new Error('请选择有效的 HTTP 方法');
  const urlText = typeof candidate.url === 'string' ? candidate.url.trim() : '';
  if (!urlText || urlText.length > 4096) throw new Error('请填写有效的请求 URL（最多 4096 个字符）');
  let url;
  try { url = new URL(urlText); } catch { throw new Error('请求 URL 格式无效'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) {
    throw new Error('仅支持 HTTP/HTTPS URL，不能包含账号、密码或片段');
  }
  const params = candidate.params ?? {};
  const headers = candidate.headers ?? {};
  const body = typeof candidate.body === 'string' ? candidate.body : '';
  if (!isObject(params) || Object.keys(params).length > 100) throw new Error('查询参数必须是最多 100 项的 JSON 对象');
  if (!isObject(headers) || Object.keys(headers).length > 50) throw new Error('请求头必须是最多 50 项的 JSON 对象');
  for (const [key, value] of Object.entries(params)) {
    if (!key || key.length > 256 || !['string', 'number', 'boolean'].includes(typeof value)) {
      throw new Error('查询参数名称或值无效');
    }
  }
  for (const [key, value] of Object.entries(headers)) {
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/.test(key) || RESTRICTED_HEADERS.has(key.toLowerCase())) {
      throw new Error(`请求头名称无效或不允许：${key}`);
    }
    if (typeof value !== 'string' || value.length > 16 * 1024 || /[\r\n\0]/.test(value)) {
      throw new Error(`请求头 ${key} 的值无效或过长`);
    }
  }
  if (Buffer.byteLength(body) > 1024 * 1024) throw new Error('请求正文不能超过 1 MB');
  if (['GET', 'HEAD'].includes(method) && body) throw new Error(`${method} 请求不能包含正文`);
  return { method, url: url.toString(), params, headers, body };
}

async function readResponse(response, maxBytes = 1024 * 1024) {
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
      throw new Error('响应正文超过 1 MB，已停止读取');
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function sendNetworkRequest(candidate, { fetchImpl = fetch, timeoutMs = 30000 } = {}) {
  const request = normalizeNetworkRequest(candidate);
  const url = new URL(request.url);
  for (const [key, value] of Object.entries(request.params)) url.searchParams.set(key, String(value));
  const headers = new Headers(request.headers);
  if (request.body && !headers.has('content-type')) headers.set('content-type', 'application/json');
  const controller = new AbortController();
  const startedAt = Date.now();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const response = await fetchImpl(url, {
      method: request.method,
      headers,
      ...(request.body ? { body: request.body } : {}),
      redirect: 'manual',
      signal: controller.signal,
    });
    const body = await readResponse(response);
    return {
      status: response.status,
      statusText: response.statusText,
      ok: response.ok,
      durationMs: Date.now() - startedAt,
      headers: Object.fromEntries([...response.headers.entries()].filter(([key]) => key.toLowerCase() !== 'set-cookie')),
      body,
    };
  } catch (error) {
    if (error.name === 'AbortError') throw new Error(`请求超时（${Math.round(timeoutMs / 1000)} 秒）`);
    if (error instanceof TypeError) throw new Error(`网络请求失败：${error.message}`);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { normalizeNetworkRequest, sendNetworkRequest };
