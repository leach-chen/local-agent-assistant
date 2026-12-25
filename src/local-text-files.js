'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { appPaths, temporaryEnvironment } = require('./app-paths');
const { describeLocalFile } = require('./local-file-locations');

async function dropCandidatePaths(names) {
  if (process.platform !== 'win32') return [];
  return (await require('./windows-native-helper').windowsNativeHelper().request('find-dropped-files', { names })).paths;
}

async function pickTextFiles() {
  if (process.platform === 'win32') return (await require('./windows-native-helper').windowsNativeHelper().request('select-files')).paths;
  if (process.platform === 'darwin') {
    const script = 'try\nactivate\nset selectedFiles to choose file with prompt "打开文本文件" with multiple selections allowed\nset output to ""\nrepeat with selectedFile in selectedFiles\nset output to output & POSIX path of selectedFile & ASCII character 0\nend repeat\nreturn output\non error number -128\nreturn ""\nend try';
    const { stdout } = await promisify(execFile)('/usr/bin/osascript', ['-e', script], { encoding: 'utf8', timeout: 300000, maxBuffer: 131072, env: temporaryEnvironment() });
    return stdout.replace(/[\r\n]+$/, '').split('\0').filter(Boolean);
  }
  throw Object.assign(new Error('当前系统请使用浏览器打开文件。'), { statusCode: 501 });
}

function metadata(name, stat) {
  return { name, size: Number(stat.size), lastModified: Number(stat.mtimeNs / 1000000n),
    version: [process.platform === 'win32' ? 0 : stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':') };
}

class LocalTextFiles {
  constructor(directory, { pick = pickTextFiles, dropCandidates = dropCandidatePaths } = {}) {
    this.file = path.join(appPaths(directory).config, 'local-text-files.json');
    this.pick = pick;
    this.dropCandidates = dropCandidates;
    this.files = new Map();
    this.locks = new Map();
    try {
      const records = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      for (const record of records) if (/^[a-f0-9-]{36}$/i.test(record.id) && typeof record.path === 'string' && path.isAbsolute(record.path)) this.files.set(record.id, record);
    } catch (error) { if (error.code !== 'ENOENT') throw new Error(`无法读取文本文件记录：${error.message}`); }
  }

  async select() {
    const selected = await this.pick();
    const entries = [];
    for (const input of selected || []) {
      const target = await fsp.realpath(input);
      const stat = await fsp.stat(target, { bigint: true });
      if (!stat.isFile()) throw new Error('请选择文本文件。');
      const record = [...this.files.values()].find(item => item.path === target) || { id: crypto.randomUUID(), path: target };
      this.files.set(record.id, record);
      entries.push({ id: record.id, ...metadata(path.basename(target), stat),
        location: { rootPath: path.dirname(target), relativePath: [path.basename(target)], kind: 'file' } });
    }
    if (entries.length) {
      await fsp.mkdir(path.dirname(this.file), { recursive: true });
      const temporary = `${this.file}.${crypto.randomUUID()}.tmp`;
      try {
        await fsp.writeFile(temporary, JSON.stringify([...this.files.values()]), { mode: 0o600, flag: 'wx' });
        await fsp.rename(temporary, this.file);
      } finally { await fsp.rm(temporary, { force: true }); }
    }
    return entries;
  }

  async openLocation(location) {
    const described = await describeLocalFile(path.join(location?.rootPath || '', ...(location?.relativePath || [])));
    const record = [...this.files.values()].find(item => item.path === described.path) || { id: crypto.randomUUID(), path: described.path };
    this.files.set(record.id, record);
    await fsp.mkdir(path.dirname(this.file), { recursive: true });
    const temporary = `${this.file}.${crypto.randomUUID()}.tmp`;
    try {
      await fsp.writeFile(temporary, JSON.stringify([...this.files.values()]), { mode: 0o600, flag: 'wx' });
      await fsp.rename(temporary, this.file);
    } finally { await fsp.rm(temporary, { force: true }); }
    return { id: record.id, ...described, location: { rootPath: described.rootPath, relativePath: described.relativePath, kind: described.kind } };
  }

  async resolve(id) {
    const record = this.files.get(id);
    if (!record) throw Object.assign(new Error('文件记录已失效，请重新打开文件。'), { statusCode: 404 });
    if (await fsp.realpath(record.path) !== record.path) throw new Error('文件位置已改变，请重新打开文件。');
    return record.path;
  }

  async discover(files) {
    if (!Array.isArray(files) || files.length > 8 || files.some(file => !file || typeof file.name !== 'string'
      || !file.name || file.name.length > 255 || /[/\\\u0000-\u001f]/u.test(file.name) || ['.', '..'].includes(file.name)
      || !Number.isSafeInteger(file.size) || file.size < 0 || !Number.isFinite(file.lastModified)
      || !/^[a-f0-9]{64}$/.test(file.edgeDigest))) {
      throw Object.assign(new Error('拖入文件信息无效。'), { statusCode: 400 });
    }
    const paths = await this.dropCandidates(files.map(file => file.name));
    const candidates = new Map();
    for (const input of new Set(paths || [])) {
      try {
        const stat = await fsp.stat(input);
        if (!files.some(file => path.basename(input) === file.name && stat.size === file.size && Math.abs(stat.mtimeMs - file.lastModified) < 1)) continue;
        const candidate = await describeLocalFile(input);
        candidates.set(candidate.path, candidate);
      } catch { /* Missing or inaccessible candidates do not prevent opening a dropped file. */ }
    }
    return files.map(file => {
      const matches = [...candidates.values()].filter(candidate => candidate.name === file.name && candidate.size === file.size
        && Math.abs(candidate.lastModified - file.lastModified) < 1 && candidate.edgeDigest === file.edgeDigest);
      if (matches.length !== 1) return null;
      const { rootPath, relativePath } = matches[0];
      return { rootPath, relativePath, kind: 'file' };
    });
  }

  async read(id) {
    const target = await this.resolve(id);
    const handle = await fsp.open(target, 'r');
    try {
      const stat = await handle.stat({ bigint: true });
      if (!stat.isFile()) throw new Error('原文件已不是普通文件，请重新打开。');
      return { handle, metadata: metadata(path.basename(target), stat) };
    } catch (error) { await handle.close(); throw error; }
  }

  async write(id, version, source) {
    const target = await this.resolve(id);
    const previous = this.locks.get(target) || Promise.resolve();
    const operation = previous.catch(() => {}).then(async () => {
      const check = async () => {
        await this.resolve(id);
        const stat = await fsp.stat(target, { bigint: true });
        if (!stat.isFile() || metadata(path.basename(target), stat).version !== version) {
          throw Object.assign(new Error('原文件已被其他程序修改，未覆盖。请另存为，或重新打开原文件。'), { statusCode: 409 });
        }
        return stat;
      };
      const temporary = path.join(path.dirname(target), `.local-agent-assistant-text-${crypto.randomUUID()}.tmp`);
      try {
        const stat = await check();
        await pipeline(source, fs.createWriteStream(temporary, { flags: 'wx', mode: Number(stat.mode) }));
        await check();
        await fsp.rename(temporary, target);
        return metadata(path.basename(target), await fsp.stat(target, { bigint: true }));
      } finally { await fsp.rm(temporary, { force: true }); }
    });
    this.locks.set(target, operation);
    try { return await operation; }
    finally { if (this.locks.get(target) === operation) this.locks.delete(target); }
  }
}

module.exports = { LocalTextFiles };
