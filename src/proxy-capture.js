'use strict';

const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const dns = require('node:dns').promises;
const zlib = require('node:zlib');

const limit = 32 * 1024;
const sensitive = /auth|cookie|token|secret|pass(word|wd|code)?|credential|session|signature|api[-_]?key|private[-_]?key|csrf|bearer|^key$|^code$|^pin$|^sign$/i;
const privateIP = ip => net.isIPv4(ip) && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);
const nonPublic = ip => privateIP(ip) || /^(127\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|192\.0\.(0|2)\.|198\.(18|19)\.|198\.51\.100\.|203\.0\.113\.)/.test(ip);
const interfaces = () => Object.entries(os.networkInterfaces()).flatMap(([name, entries]) =>
  (entries || []).filter(i => !i.internal && privateIP(i.address)).map(i => ({ name, address: i.address })));

function safeParams(params) {
  const output = new URLSearchParams();
  for (const [key, value] of params) output.append(key, sensitive.test(key) ? '***' : value);
  return output.toString();
}

function headersOf(headers, forward = false) {
  const result = Object.create(null);
  const hop = new Set(['connection', 'proxy-connection', 'proxy-authenticate', 'proxy-authorization', 'keep-alive',
    'transfer-encoding', 'upgrade', 'te', 'trailer', ...(headers.connection || '').toLowerCase().split(',').map(s => s.trim())]);
  for (const [key, value] of Object.entries(headers)) {
    if (forward) {
      if (!hop.has(key)) result[key] = value;
    } else {
      result[key] = sensitive.test(key) || ['referer', 'location'].includes(key) ? '***' : value;
    }
  }
  return result;
}

// Only retain bounded, structured previews. Forward the original stream unchanged.
function observe(stream, row, side, enabled) {
  const headers = stream.headers;
  row[side + 'Headers'] = headersOf(headers);
  const type = (headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  const json = type === 'application/json' || type.endsWith('+json');
  const form = type === 'application/x-www-form-urlencoded';
  const counter = side === 'request' ? 'sent' : 'received';
  const chunks = [];
  stream.on('data', chunk => {
    row[counter] += chunk.length;
    if (enabled && (json || form) && row[counter] <= limit) chunks.push(chunk);
  });
  stream.once('end', () => {
    if (!row[counter]) return;
    const key = side + 'Body';
    if (!enabled) { row[key] = '本次未开启正文预览'; return; }
    if (!json && !form) { row[key] = '仅预览 JSON 和表单'; return; }
    if (row[counter] > limit) { row[key] = '超过 32 KB，未保留正文'; return; }
    try {
      let data = Buffer.concat(chunks);
      const encoding = headers['content-encoding'];
      if (encoding && encoding !== 'identity') {
        const unpack = new Map([['gzip', zlib.gunzipSync], ['br', zlib.brotliDecompressSync], ['deflate', zlib.inflateSync]]).get(encoding);
        if (!unpack) throw new Error();
        data = unpack(data, { maxOutputLength: limit });
      }
      const raw = data.toString('utf8');
      row[key] = form ? safeParams(new URLSearchParams(raw)) :
        JSON.stringify(JSON.parse(raw, (k, v) => sensitive.test(k) ? '***' : v));
    } catch { row[key] = '正文格式异常、压缩方式不支持或解压后超过 32 KB'; }
  });
}

function parseTarget(req, tunnel) {
  if (tunnel && !/^[a-z0-9._-]+:(443|8443)$/i.test(req.url)) throw new Error();
  if (!tunnel && !/^http:\/\//i.test(req.url)) throw new Error();
  const url = new URL(tunnel ? 'https://' + req.url : req.url);
  if (url.username || url.password || url.hash || !url.hostname || url.hostname.startsWith('[')) throw new Error();
  return url;
}

function createProxyCapture(rules) {
  const sessions = new Map();
  let serial = 0;
  const rows = [];
  function stop(standalone = false) {
    const session = sessions.get(standalone);
    if (!session) return;
    const { server, sockets } = session;
    sessions.delete(standalone);
    server.close();
    for (const socket of sockets) socket.destroy();
    for (const row of rows) {
      if (!row.end && row.standalone === standalone) { row.end = Date.now(); row.error = '服务已停止'; }
    }
  }
  function snapshot(id) {
    const selected = rows.find(r => r.id === id);
    return {
      config: sessions.get(false)?.config || null, mockConfig: sessions.get(true)?.config || null, interfaces: interfaces(),
      rows: rows.map(({ id, method, url, status, start, end, error, sent, received, mock }) =>
        ({ id, method, url, status, start, end, error, sent, received, mock })),
      selected,
    };
  }
  async function start({ host = '127.0.0.1', port, client, bodies }, appPort, standalone = false) {
    if (sessions.has(standalone)) throw new Error('服务已启动，请先停止');
    const mobile = host !== '127.0.0.1';
    if (mobile && !interfaces().some(i => i.address === host)) throw new Error('请先选择本机的局域网 IPv4 地址');
    if (mobile && (!privateIP(client) || client === host)) throw new Error('请填写手机 Wi-Fi 详情中的局域网 IPv4 地址');
    if (!Number.isInteger(port) || port < 1024 || port > 65535 || port === appPort) throw new Error('请输入 1024 到 65535 之间的独立代理端口');
    const config = { host, port, client: mobile ? client : host, bodies: bodies === true };
    const sockets = new Set();
    const server = http.createServer({ headersTimeout: 15000, requestTimeout: 90000 });
    server.maxConnections = 80;
    server.on('connection', socket => {
      if (socket.remoteAddress !== config.client) return socket.destroy();
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
    });
    server.on('request', (req, res) => void handle(req, res));
    server.on('connect', (req, socket, head) => void handle(req, socket, head));
    async function handle(req, downstream, head) {
      const tunnel = head !== undefined;
      const socket = req.socket;
      if (socket.remoteAddress !== config.client || server !== sessions.get(standalone)?.server) return socket.destroy();
      let upstream, row;
      function finish(error) {
        if (!row || row.end) return;
        row.end = Date.now();
        if (error) row.error = error;
      }
      function fail(status, message) {
        finish(message);
        upstream?.destroy();
        if (downstream.destroyed || downstream.writableEnded) return;
        if (tunnel) {
          if (row?.status) downstream.destroy();
          else downstream.end('HTTP/1.1 ' + status + ' Proxy Error\r\nConnection: close\r\n\r\n');
        } else if (!downstream.headersSent) downstream.writeHead(status, { connection: 'close' }).end(message);
        else downstream.destroy();
      }
      downstream.on('error', () => { finish('客户端连接异常'); upstream?.destroy(); });
      downstream.once('close', () => { finish(tunnel && row?.status ? '' : '客户端已断开'); upstream?.destroy(); });
      let url;
      if (standalone && (tunnel || !/^\/(?!\/)/.test(req.url) || req.url.includes('\\'))) return fail(400, '独立服务仅接受相对路径');
      try { url = standalone ? new URL(req.url, 'http://mock.test') : parseTarget(req, tunnel); } catch { return fail(400, '请使用 HTTP 代理，HTTPS 隧道仅支持 443 和 8443 端口'); }
      const targetPort = Number(url.port || (tunnel ? 443 : 80));
      const query = safeParams(url.searchParams);
      row = { id: ++serial, start: Date.now(), client: socket.remoteAddress, method: req.method,
        standalone, url: tunnel ? url.hostname + ':' + targetPort : ((standalone ? '' : url.origin) + url.pathname + (query ? '?' + query : '')).slice(0, 2048),
        status: 0, sent: 0, received: 0 };
      rows.unshift(row);
      if (rows.length > 200) rows.pop();
      const scenario = !tunnel && rules?.match(req.method, url, standalone);
      const preflight = !tunnel && req.method === 'OPTIONS' && req.headers['access-control-request-method'];
      if (standalone || scenario || (preflight && rules?.match(preflight, url, false))) {
        const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
        const origin = req.headers.origin;
        if (origin && /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(origin)) {
          headers['access-control-allow-origin'] = origin;
          headers['access-control-allow-methods'] = 'GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS';
          headers['access-control-allow-headers'] = req.headers['access-control-request-headers'] || 'content-type';
        }
        const status = preflight ? 204 : scenario?.status || 404;
        const body = [204,205,304].includes(status) || req.method === 'HEAD' ? '' :
          JSON.stringify(scenario ? scenario.body : { error: '没有匹配的已启用 Mock 规则' });
        row.mock = preflight ? '跨域预检' : scenario?.name || '未匹配';
        observe(req, row, 'request', config.bodies);
        req.resume();
        const timer = setTimeout(() => {
          if (downstream.destroyed) return;
          row.status = status;
          row.received = Buffer.byteLength(body);
          row.responseHeaders = headers;
          if (row.received <= limit) row.responseBody = body;
          downstream.writeHead(status, headers).end(body);
          finish();
        }, preflight ? 0 : scenario?.delay || 0);
        downstream.once('close', () => clearTimeout(timer));
        return;
      }
      if (!tunnel && url.host === 'proxy.test') {
        row.status = 200;
        finish();
        downstream.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
        downstream.end('已连接沉浸式AI工作台代理。请返回工作台查看记录，测试结束后请关闭设备代理。');
        return;
      }
      try {
        const { address } = await dns.lookup(url.hostname, { family: 4 });
        if (downstream.destroyed || sessions.get(standalone)?.server !== server) return;
        // Pin the validated address for this request. Never proxy the control plane.
        if (!targetPort || targetPort === port || targetPort === appPort ||
          /^(0\.|169\.254\.|22[4-9]\.|23\d\.|24\d\.|25[0-5]\.)/.test(address) ||
          (mobile && nonPublic(address))) {
          return fail(403, '目标地址或端口受限');
        }
        if (tunnel) {
          upstream = net.connect(targetPort, address, () => {
            row.status = 200;
            downstream.write('HTTP/1.1 200 Connection Established\r\n\r\n');
            if (head.length) { upstream.write(head); row.sent += head.length; }
            upstream.on('data', data => { row.received += data.length; });
            downstream.on('data', data => { row.sent += data.length; });
            upstream.pipe(downstream);
            downstream.pipe(upstream);
          });
          upstream.once('close', () => { if (row.status) { finish(); downstream.end(); } });
        } else {
          const headers = headersOf(req.headers, true);
          headers.host = url.host;
          upstream = http.request({ host: address, port: targetPort, path: url.pathname + url.search,
            headers, method: req.method, agent: false }, response => {
            row.status = response.statusCode;
            response.on('error', () => fail(502, '响应中断'));
            observe(response, row, 'response', config.bodies);
            response.once('end', () => finish());
            downstream.writeHead(row.status, headersOf(response.headers, true));
            response.pipe(downstream);
          });
          observe(req, row, 'request', config.bodies);
          req.pipe(upstream);
        }
        upstream.on('error', error => fail(502, error.code || '目标连接失败'));
        upstream.setTimeout(tunnel ? 180000 : 60000, () => fail(504, '连接超时'));
      } catch (error) { fail(502, error.code || '代理请求失败'); }
    }
    sessions.set(standalone, { server, config, sockets });
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen({ host, port, exclusive: true }, resolve);
      });
    } catch (error) {
      if (sessions.get(standalone)?.server === server) sessions.delete(standalone);
      throw new Error(error.code === 'EADDRINUSE' ? '代理端口已被占用，请更换端口' : '监听失败，请检查网卡与端口');
    }
  }
  return { start, stop, snapshot, get active() { return sessions.has(false); }, get mocking() { return sessions.has(true); }, clear() { rows.length = 0; } };
}

module.exports = { createProxyCapture };
