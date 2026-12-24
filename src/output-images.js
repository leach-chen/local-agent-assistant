'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { appPaths } = require('./app-paths');

const MAX_IMAGES = 4;
const MAX_TOTAL_BYTES = 20 * 1024 * 1024;
const MIME_TYPES = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
  ['.bmp', 'image/bmp'],
]);
const ABBREVIATED_PATH_MAX_AGE_MS = 30 * 60 * 1000;
const ABBREVIATED_PATH_SCAN_LIMIT = 10_000;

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
  const add = (raw) => {
    const value = decodeFileUrl(String(raw || '').trim().replace(/^['"]|['"]$/g, ''));
    if (value && !candidates.includes(value)) candidates.push(value);
  };

  for (const match of text.matchAll(/!\[[^\]]*\]\(\s*(<?(?:file:\/\/)?(?:\/|[A-Za-z]:[\\/])[^)>\r\n]+\.(?:png|jpe?g|gif|webp|bmp)>?)(?:\s+["'][^"']*["'])?\s*\)/gi)) {
    add(match[1].replace(/^<|>$/g, ''));
  }
  for (const match of text.matchAll(/`((?:file:\/\/)?(?:\/|[A-Za-z]:[\\/])[^`\r\n]+\.(?:png|jpe?g|gif|webp|bmp))`/gi)) add(match[1]);
  for (const match of text.matchAll(/((?:file:\/\/)?\/[^\s'"`)）>,，。！？]+\.(?:png|jpe?g|gif|webp|bmp))(?=$|[\s'"`)）>,，。！？])/gim)) add(match[1]);
  for (const match of text.matchAll(/(?:^|[\s'"(（：:])([A-Za-z]:[\\/][^\r\n`'"<>|]+?\.(?:png|jpe?g|gif|webp|bmp))(?=$|[\s'"`)）>,，。！？])/gim)) add(match[1]);
  return candidates;
}

function resolveAbbreviatedTempPath(filePath, directory) {
  if (!filePath.includes('...')) return filePath;
  const filename = path.basename(filePath);
  if (!filename || filename.includes('...') || !MIME_TYPES.has(path.extname(filename).toLowerCase())) return filePath;
  let root;
  try { root = fs.realpathSync(appPaths(directory).tmp); } catch { return filePath; }
  const stack = [root];
  const matches = [];
  let scanned = 0;
  while (stack.length && scanned < ABBREVIATED_PATH_SCAN_LIMIT) {
    const directory = stack.pop();
    let entries;
    try { entries = fs.readdirSync(directory, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      scanned += 1;
      if (scanned > ABBREVIATED_PATH_SCAN_LIMIT) break;
      const candidate = path.join(directory, entry.name);
      if (entry.isDirectory()) stack.push(candidate);
      else if (entry.isFile() && entry.name === filename) {
        try {
          const stat = fs.statSync(candidate);
          if (Date.now() - stat.mtimeMs <= ABBREVIATED_PATH_MAX_AGE_MS) matches.push({ path: candidate, mtimeMs: stat.mtimeMs });
        } catch {}
      }
    }
  }
  matches.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return matches[0]?.path || filePath;
}

function inspectImage(inputPath, directory) {
  const filePath = resolveAbbreviatedTempPath(inputPath, directory);
  const extension = path.extname(filePath).toLowerCase();
  const mimeType = MIME_TYPES.get(extension);
  if (!mimeType) return null;
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_TOTAL_BYTES) return null;
  return {
    path: fs.realpathSync(filePath),
    filename: path.basename(filePath),
    mimeType,
    size: stat.size,
  };
}

function cleanOutputText(content, images) {
  let text = String(content || '');
  for (const image of images) {
    const escaped = image.originalPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    text = text
      .replace(new RegExp(`!\\[[^\\]]*\\]\\(\\s*<?(?:file:\\/\\/)?${escaped}>?(?:\\s+["'][^"']*["'])?\\s*\\)`, 'gi'), '')
      .replace(new RegExp('`(?:file://)?' + escaped + '`', 'gi'), '')
      .replace(new RegExp('(?:file://)?' + escaped, 'gi'), '');
  }
  text = text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return text || '图片已生成。';
}

function collectOutputImages(content, { directory } = {}) {
  const images = [];
  let totalBytes = 0;
  for (const originalPath of candidatePaths(content)) {
    if (images.length >= MAX_IMAGES) break;
    const image = inspectImage(originalPath, directory);
    if (!image || totalBytes + image.size > MAX_TOTAL_BYTES) continue;
    totalBytes += image.size;
    images.push({ ...image, originalPath });
  }
  return { text: cleanOutputText(content, images), images };
}

function serializeOutputImages(images) {
  let totalBytes = 0;
  const serialized = [];
  for (const image of Array.isArray(images) ? images.slice(0, MAX_IMAGES) : []) {
    let bytes;
    try { bytes = fs.readFileSync(image.path); } catch { continue; }
    if (!bytes.length || bytes.length !== image.size || totalBytes + bytes.length > MAX_TOTAL_BYTES) continue;
    totalBytes += bytes.length;
    serialized.push({ filename: image.filename, mimeType: image.mimeType, dataBase64: bytes.toString('base64') });
  }
  return serialized;
}

function deserializeOutputImages(images) {
  let totalBytes = 0;
  const deserialized = [];
  for (const image of Array.isArray(images) ? images.slice(0, MAX_IMAGES) : []) {
    if (!image || !MIME_TYPES.has(path.extname(String(image.filename || '')).toLowerCase())) continue;
    const mimeType = String(image.mimeType || '').toLowerCase();
    if (![...MIME_TYPES.values()].includes(mimeType) || typeof image.dataBase64 !== 'string') continue;
    const bytes = Buffer.from(image.dataBase64, 'base64');
    if (!bytes.length || totalBytes + bytes.length > MAX_TOTAL_BYTES) continue;
    totalBytes += bytes.length;
    deserialized.push({ filename: path.basename(String(image.filename)).slice(0, 200), mimeType, bytes, size: bytes.length });
  }
  return deserialized;
}

module.exports = { collectOutputImages, deserializeOutputImages, serializeOutputImages };
