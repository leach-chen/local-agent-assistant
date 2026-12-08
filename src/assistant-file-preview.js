'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { parse } = require('../web/assistant-file-references');

const MAX_PREVIEW_BYTES = 2 * 1024 * 1024;
const within = (file, root) => { const relative = path.relative(root, file); return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative)); };
const failure = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });

async function readAssistantFilePreview(reference, roots) {
  const parsed = parse(reference);
  if (!parsed) throw failure('文件路径或行号无效');
  const allowed = [...new Set((await Promise.all(roots.filter(Boolean).map(root => fs.realpath(root).catch(() => null)))).filter(Boolean))];
  const realFile = async candidate => {
    const resolved = await fs.realpath(candidate).catch(() => null);
    if (!resolved) return null;
    if (!allowed.some(root => within(resolved, root))) throw failure('文件不在当前项目或已授权的目录中', 403);
    return (await fs.stat(resolved)).isFile() ? resolved : null;
  };
  let file;
  if (path.isAbsolute(parsed.path)) file = await realFile(parsed.path);
  else {
    if (/^[A-Za-z]:/.test(parsed.path)) throw failure('该路径不属于当前运行系统');
    const exact = new Set();
    for (const root of allowed) {
      const candidate = path.resolve(root, parsed.path);
      if (!within(candidate, root)) throw failure('文件路径超出授权目录', 403);
      const resolved = await realFile(candidate); if (resolved) exact.add(resolved);
    }
    if (exact.size > 1) throw failure('找到多个同名文件，请使用包含目录的完整路径');
    file = [...exact][0];
    // Bare filenames in model replies are common. Resolve only a unique match.
    if (!file && !/[\/\\]/.test(parsed.path)) {
      const matches = new Set(); const pending = allowed.map(root => ({ root, depth: 0 }));
      let entriesSeen = 0;
      const ignored = new Set(['.git', 'node_modules', '.venv', 'venv', 'vendor', 'dist', 'build', '.next']);
      while (pending.length && matches.size < 2 && entriesSeen < 10_000) {
        const { root, depth } = pending.shift();
        for (const entry of await fs.readdir(root, { withFileTypes: true }).catch(() => [])) {
          if (++entriesSeen > 10_000) break;
          if (entry.isFile() && entry.name === parsed.path) matches.add(await realFile(path.join(root, entry.name)));
          else if (entry.isDirectory() && depth < 6 && !ignored.has(entry.name)) pending.push({ root: path.join(root, entry.name), depth: depth + 1 });
        }
      }
      if (matches.size > 1) throw failure('找到多个同名文件，请使用包含目录的完整路径');
      if (pending.length || entriesSeen > 10_000) throw failure('无法唯一定位文件，请使用包含目录的完整路径');
      file = [...matches][0];
    }
  }
  if (!file) throw failure('文件不存在，可能已被删除或移动', 404);
  const handle = await fs.open(file, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_PREVIEW_BYTES) throw failure('文件超过 2 MB，暂不支持在此预览');
    const bytes = Buffer.alloc(Math.min(stat.size + 1, MAX_PREVIEW_BYTES + 1));
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead > MAX_PREVIEW_BYTES) throw failure('文件超过 2 MB，暂不支持在此预览');
    let content;
    try { content = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, bytesRead)); }
    catch { throw failure('此文件不是 UTF-8 文本，暂不支持在此预览'); }
    if (content.includes('\0')) throw failure('此文件是二进制文件，暂不支持在此预览');
    const lineCount = content.split(/\r\n?|\n/).length;
    return { path: file, filename: path.basename(file), content, line: Math.min(parsed.line, lineCount), lineCount };
  } finally { await handle.close(); }
}

module.exports = { readAssistantFilePreview, MAX_PREVIEW_BYTES };
