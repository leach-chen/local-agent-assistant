const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const root = process.cwd();
const source = fs.readFileSync(path.join(root, 'web/app.js'), 'utf8');
const renderer = source.slice(source.indexOf('let assistantMermaidInitialized'), source.indexOf('function openAssistantGeneratedPreview'));
const documentPath = '/Users/01396447/leach/Prj/Work/copy3-eos-tdop-core-android-appbox/appbox/eos-tdop-core-android-bulktransit/docs/fsd/容器分拣班组调整带出成员-fsd.md';
const markup = fs.readFileSync(path.join(root,'web/index.html'),'utf8');
const dialog = markup.slice(markup.indexOf('<dialog class="assistant-file-preview-dialog"'), markup.indexOf('</dialog>', markup.indexOf('<dialog class="assistant-file-preview-dialog"')) + 9);
const server = http.createServer(async (req,res) => {
  if(req.url === '/style.css') {res.setHeader('Content-Type','text/css');res.end(fs.readFileSync(path.join(root,'web/style.css')));return;}
  if(req.url === '/document.md') {res.setHeader('Content-Type','text/plain; charset=utf-8');res.end(fs.readFileSync(documentPath));return;}
  if(req.url.startsWith('/vendor/')) {const response = await fetch('http://127.0.0.1:3210'+req.url);res.setHeader('Content-Type','application/javascript');res.end(Buffer.from(await response.arrayBuffer()));return;}
  res.setHeader('Content-Type','text/html; charset=utf-8');res.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Markdown 预览布局验证</title><link rel="stylesheet" href="/style.css"><script src="/vendor/marked.js"></script><script src="/vendor/purify.js"></script><script src="/vendor/mermaid.js"></script><body><h1>智能在线 · 文件预览</h1>${dialog}<script>${renderer}\ndocument.getElementById('assistant-file-preview-title').textContent='容器分拣班组调整带出成员-fsd.md';document.getElementById('assistant-file-preview-path').textContent='docs/fsd/容器分拣班组调整带出成员-fsd.md';document.getElementById('assistant-file-preview-close').onclick=()=>document.getElementById('assistant-file-preview-dialog').close();document.getElementById('assistant-file-preview-dialog').showModal();renderAssistantMarkdownPreview(document.getElementById('assistant-file-preview-body'),'/document.md');</script></body></html>`);
});
server.listen(3321,'127.0.0.1',()=>console.log('Preview fixture on http://127.0.0.1:3321'));
