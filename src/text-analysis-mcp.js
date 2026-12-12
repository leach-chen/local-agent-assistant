'use strict';

const readline = require('node:readline');
const { TOOLS } = require('./text-analysis-tools');
let availableTools = TOOLS;
try { const parsed = JSON.parse(process.env.TEXT_ANALYSIS_TOOLS || 'null'); if (Array.isArray(parsed)) availableTools = parsed; } catch {}
const input = readline.createInterface({ input: process.stdin });
const controller = new AbortController();
input.on('close', () => controller.abort());
input.on('line', async line => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message.id == null) return;
  const reply = result => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result })}\n`);
  try {
    if (message.method === 'initialize') return reply({ protocolVersion: message.params?.protocolVersion || '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'text-analysis', version: '1.0.0' } });
    if (message.method === 'tools/list') return reply({ tools: availableTools });
    if (message.method === 'ping') return reply({});
    if (message.method !== 'tools/call') {
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: `Method not found: ${message.method}` } })}\n`);
      return;
    }
    const response = await fetch(process.env.TEXT_ANALYSIS_URL, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.TEXT_ANALYSIS_TOKEN}` }, body: JSON.stringify(message.params), signal: controller.signal });
    if (!response.ok) throw new Error('只读分析连接已失效');
    const value = await response.json();
    reply(value.error ? { content: [{ type: 'text', text: value.error }], isError: true }
      : Array.isArray(value.result?.content) ? value.result
        : { content: [{ type: 'text', text: JSON.stringify(value.result) }] });
  } catch (error) { reply({ content: [{ type: 'text', text: error.message }], isError: true }); }
});
