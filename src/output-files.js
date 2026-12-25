'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { appPaths } = require('./app-paths');

const MAX_FILES = 12;
const MAX_FILE_BYTES = 50 * 1024 * 1024;
const MAX_TOTAL_BYTES = 100 * 1024 * 1024;
const RECENT_TOLERANCE_MS = 5_000;
const MIME_TYPES = new Map([
  ['.txt', 'text/plain'], ['.md', 'text/markdown'], ['.markdown', 'text/markdown'],
  ['.mmd', 'text/mermaid'], ['.mermaid', 'text/mermaid'],
  ['.json', 'application/json'], ['.jsonl', 'application/x-ndjson'], ['.csv', 'text/csv'],
  ['.xml', 'application/xml'], ['.yaml', 'text/yaml'], ['.yml', 'text/yaml'],
  ['.html', 'text/html'], ['.htm', 'text/html'], ['.css', 'text/css'],
  ['.js', 'text/javascript'], ['.mjs', 'text/javascript'], ['.cjs', 'text/javascript'],
  ['.ts', 'text/typescript'], ['.tsx', 'text/typescript'], ['.jsx', 'text/javascript'],
  ['.py', 'text/x-python'], ['.java', 'text/x-java-source'], ['.kt', 'text/plain'],
  ['.swift', 'text/plain'], ['.go', 'text/plain'], ['.rs', 'text/plain'], ['.sql', 'text/plain'],
  ['.log', 'text/plain'], ['.pdf', 'application/pdf'], ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.gif', 'image/gif'],
  ['.webp', 'image/webp'], ['.bmp', 'image/bmp'], ['.svg', 'image/svg+xml'],
  ['.doc', 'application/msword'],
  ['.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['.xls', 'application/vnd.ms-excel'],
  ['.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ['.ppt', 'application/vnd.ms-powerpoint'],
  ['.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
  ['.zip', 'application/zip'], ['.gz', 'application/gzip'], ['.tar', 'application/x-tar'],
]);

const INLINE_MIME_TYPES = new Set([
  'application/json', 'application/pdf', 'application/xml', 'application/x-ndjson',
  'image/bmp', 'image/gif', 'image/jpeg', 'image/png', 'image/svg+xml', 'image/webp',
]);

function decodeFileUrl(value) {
  if (!value.startsWith('file://')) return value;
  try {
    const url = new URL(value);
    return process.platform === 'win32' && /^\/[A-Za-z]:/.test(url.pathname)
      ? decodeURIComponent(url.pathname.slice(1))
      : decodeURIComponent(url.pathname);
  } catch {
    return value;
  }
}

function candidatePaths(content) {
  const text = String(content || '');
  const candidates = [];
  const extensions = [...MIME_TYPES.keys()].map((value) => value.slice(1).replace('.', '\\.')).join('|');
  const add = (raw) => {
    const value = decodeFileUrl(String(raw || '').trim().replace(/^['"]|['"]$/g, ''));
    if (value && !candidates.includes(value)) candidates.push(value);
  };
  const markdown = new RegExp(`\\[[^\\]]*\\]\\(\\s*<?((?:file:\\/\\/)?(?:\\/|[A-Za-z]:[\\\\/])[^)>\\r\\n]+\\.(?:${extensions}))>?[^)]*\\)`, 'gi');
  const code = new RegExp('`((?:file:\\/\\/)?(?:\\/|[A-Za-z]:[\\\\/])[^`\\r\\n]+\\.(?:' + extensions + '))`', 'gi');
  const unix = new RegExp('((?:file:\\/\\/)?\\/[^\\s\'"`)）>,，。！？]+\\.(?:' + extensions + '))(?=$|[\\s\'"`)）>,，。！？])', 'gim');
  const windows = new RegExp('(?:^|[\\s\'"(（])([A-Za-z]:[\\\\/][^\\r\\n`\'"<>|]+?\\.(?:' + extensions + '))(?=$|[\\s\'"`)）>,，。！？])', 'gim');
  for (const match of text.matchAll(markdown)) add(match[1]);
  for (const match of text.matchAll(code)) add(match[1]);
  for (const match of text.matchAll(unix)) add(match[1]);
  for (const match of text.matchAll(windows)) add(match[1]);
  return candidates;
}

function withinRoot(filePath, root) {
  const relative = path.relative(root, filePath);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function previewableMimeType(mimeType) {
  return INLINE_MIME_TYPES.has(mimeType) || mimeType.startsWith('text/');
}

function collectGeneratedOutputFiles(content, {
  roots = [], sinceMs = 0, excludedPaths = [], directory,
} = {}) {
  const allowedRoots = [...new Set([...roots, appPaths(directory).tmp, os.tmpdir()].filter(Boolean).map((root) => {
    try { return fs.realpathSync(root); } catch { return ''; }
  }).filter(Boolean))];
  const excluded = new Set(excludedPaths.map((filePath) => {
    try { return fs.realpathSync(filePath); } catch { return ''; }
  }).filter(Boolean));
  const files = [];
  let totalBytes = 0;
  for (const candidate of candidatePaths(content)) {
    if (files.length >= MAX_FILES) break;
    let filePath;
    let stat;
    try {
      filePath = fs.realpathSync(candidate);
      stat = fs.statSync(filePath);
    } catch { continue; }
    if (!stat.isFile() || excluded.has(filePath) || files.some((item) => item.path === filePath)) continue;
    if (!allowedRoots.some((root) => withinRoot(filePath, root))) continue;
    if (sinceMs && stat.mtimeMs < sinceMs - RECENT_TOLERANCE_MS) continue;
    if (stat.size <= 0 || stat.size > MAX_FILE_BYTES || totalBytes + stat.size > MAX_TOTAL_BYTES) continue;
    const mimeType = MIME_TYPES.get(path.extname(filePath).toLowerCase());
    if (!mimeType) continue;
    totalBytes += stat.size;
    files.push({
      path: filePath,
      filename: path.basename(filePath),
      mimeType,
      size: stat.size,
      modifiedAt: stat.mtimeMs,
      previewable: previewableMimeType(mimeType),
    });
  }
  return files;
}

function cleanGeneratedOutputText(content, files = []) {
  let text = String(content || '');
  for (const file of files) {
    if (!String(file?.mimeType || '').startsWith('image/') || typeof file.path !== 'string') continue;
    const escaped = file.path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const target = `(?:file:\\/\\/)?${escaped}`;
    text = text
      .replace(new RegExp(`!\\[[^\\]]*\\]\\(\\s*<?${target}>?(?:\\s+["'][^"']*["'])?\\s*\\)`, 'gi'), '')
      .replace(new RegExp(`\\[([^\\]]+)\\]\\(\\s*<?${target}>?\\s*\\)`, 'gi'), '$1')
      .replace(new RegExp(target, 'gi'), '');
  }
  text = text.replace(/^\s*(?:文件路径|本地路径|生成文件路径)\s*[：:]\s*(?:SVG|PNG|JPG|JPEG|GIF|WEBP|BMP)?\s*$/gim, '');
  const cleaned = text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return cleaned || (files.some(file => String(file?.mimeType || '').startsWith('image/')) ? '图片已生成。' : cleaned);
}

function collectGeneratedMarkdownDocuments(content, getDocument) {
  if (typeof getDocument !== 'function') return [];
  const documents = [];
  const ids = String(content || '').match(/[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/gi) || [];
  for (const id of [...new Set(ids.map((value) => value.toLowerCase()))]) {
    const document = getDocument(id);
    if (document) documents.push(document);
    if (documents.length >= MAX_FILES) break;
  }
  return documents;
}

module.exports = {
  collectGeneratedOutputFiles,
  cleanGeneratedOutputText,
  collectGeneratedMarkdownDocuments,
  previewableMimeType,
};
