'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const exec = require('node:util').promisify(require('node:child_process').execFile);
const digest = (data) => createHash('sha256').update(data).digest('hex');
const ignored =
  /(^|[\\/])(?:\.git|node_modules|\.env(?:\..*)?|\.ssh|\.npmrc|\.aws|\.local-data|id_rsa)([\\/]|$)|\.(?:pem|key|pfx|sqlite|db)$/i;

function relativeFile(root, name) {
  if (
    typeof name !== 'string' ||
    !name ||
    /[:\x00-\x1f]/.test(name) ||
    ignored.test(name) ||
    path.isAbsolute(name) ||
    name.split(/[\\/]/).some((part) => !part || part === '.' || part === '..')
  )
    throw new Error('文件不在可用范围内');
  return path.join(root, name);
}

async function checked(root, name) {
  const file = relativeFile(root, name);
  if (path.relative(file, await fs.realpath(file)) !== '' || (await fs.lstat(file)).isSymbolicLink())
    throw new Error('请勿使用链接或非规范路径');
  return file;
}

async function readText(root, name) {
  const file = await checked(root, name);
  const stat = await fs.stat(file);
  if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error('仅支持 1 MB 以内的文本文件');
  const data = await fs.readFile(file);
  if (data.includes(0) || !require('node:buffer').isUtf8(data)) throw new Error('不支持二进制文件');
  return data.toString();
}

async function git(cwd, ...args) {
  try {
    const { stdout } = await exec(
      'git',
      [
        '--no-optional-locks',
        '--literal-pathspecs',
        '-c',
        'core.quotepath=false',
        '-c',
        'core.fsmonitor=false',
        ...args,
      ],
      { cwd, windowsHide: true, timeout: 15000, maxBuffer: 8 * 1024 * 1024 }
    );
    return stdout;
  } catch (e) {
    if (args.includes('--no-index') && e.code === 1) return e.stdout;
    throw new Error(e.stderr?.trim().slice(0, 400) || 'Git 操作失败，请检查仓库及文件大小');
  }
}

async function status(root) {
  const rows = (
    await git(root, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames', '--', '.')
  )
    .split('\0')
    .filter(Boolean);
  const prefix = (await git(root, 'rev-parse', '--show-prefix')).trimEnd();
  return rows
    .map((row) => ({ name: row.slice(3 + prefix.length), state: row.slice(0, 2).trim() }))
    .filter((row) => !ignored.test(row.name));
}

async function changes(root, name) {
  if (name) relativeFile(root, name);
  const files = await status(root);
  const args = ['diff', '--no-ext-diff', '--no-textconv', '--no-renames'];
  // Only request the paths admitted by status, including for a whole-repository review.
  const paths = files.filter((f) => f.state !== '??' && (!name || f.name === name)).map((f) => f.name);
  const diff = [];
  let size = 0;
  for (const flag of [['--cached'], []]) {
    for (let i = 0; i < paths.length && size < 180000; i += 40) {
      const text = await git(root, ...args, ...flag, '--', ...paths.slice(i, i + 40));
      if (text) diff.push((flag.length ? '已暂存' : '工作区') + '\n' + text);
      size += text.length;
    }
  }
  for (const row of files.filter((f) => f.state === '??' && (!name || f.name === name)).slice(0, 25)) {
    const text = await readText(root, row.name).catch(() => null);
    if (text != null) diff.push('新增 ' + row.name + '\n+' + text.slice(0, 30000).replaceAll('\n', '\n+'));
  }
  const text = diff.join('\n');
  return (
    text.slice(0, 180000) +
    (text.length > 180000 || (!name && files.filter((f) => f.state === '??').length > 25)
      ? '\n[差异已截断，请单独选择文件查看]'
      : '')
  );
}

// Never modify Git's index, branch, or stash. Checkpoints are local temporary files.
class Checkpoints {
  constructor(directory) {
    this.base = path.join(directory, 'workbench-checkpoints');
  }
  directory(root) {
    return path.join(this.base, digest(root));
  }
  async list(root) {
    const dir = this.directory(root);
    const files = (await fs.readdir(dir).catch(() => []))
      .filter((f) => /^\d+-[a-f0-9-]+\.json$/.test(f))
      .sort()
      .reverse();
    return files;
  }
  async capture(root, chatId, planId) {
    const names = (await git(root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '.'))
      .split('\0')
      .filter(Boolean);
    const entries = [];
    let bytes = 0;
    if (names.length > 5000) throw new Error('仓库超过 5000 个文件，未创建检查点');
    for (const name of names) {
      if (ignored.test(name)) continue;
      const before = await readText(root, name).catch(() => null);
      if (before === null) continue;
      bytes += Buffer.byteLength(before);
      if (bytes > 24 * 1024 * 1024) throw new Error('文本总量超过 24 MB，未创建检查点');
      entries.push({ name, before });
    }
    const id = Date.now() + '-' + randomUUID() + '.json';
    const dir = this.directory(root);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    await fs.writeFile(path.join(dir, id), JSON.stringify({ chatId, planId, entries }), {
      mode: 0o600,
      flag: 'wx',
    });
    for (const old of (await this.list(root)).slice(5)) await fs.unlink(path.join(dir, old)).catch(() => {});
    return { id, count: entries.length };
  }
  async metadata(root, id) {
    // Metadata precedes entries. Keep opening the panel independent of snapshot size.
    const handle = await fs.open(path.join(this.directory(root), id), 'r');
    try {
      const { buffer, bytesRead } = await handle.read(Buffer.alloc(2048), 0, 2048, 0);
      const header = buffer.toString('utf8', 0, bytesRead).split(',"entries":')[0];
      return JSON.parse(header + '}');
    } finally {
      await handle.close();
    }
  }
  async read(root, id) {
    if (!(await this.list(root)).includes(id)) throw new Error('检查点不存在或已过期');
    return JSON.parse(await fs.readFile(path.join(this.directory(root), id), 'utf8'));
  }
  async compare(root, body) {
    const point = await this.read(root, body.id);
    if (!body.name) {
      const files = [];
      for (const { name, before } of point.entries) {
        const now = await readText(root, name).catch(() => null);
        if (now !== before) files.push({ name, state: now === null ? '缺失或不可读' : 'M' });
      }
      return { files };
    }
    const entry = point.entries.find((e) => e.name === body.name);
    if (!entry) throw new Error('检查点没有该文件');
    let missing = false;
    const current = await readText(root, entry.name).catch(e=>{
      if(e.code !== 'ENOENT')throw e;
      missing=true;
      return '';
    });
    if (body.action === 'restore') {
      if (missing) {
        if (body.expected !== 'missing') throw Error('文件在查看差异后已发生变化，请重新核对');
        const file = relativeFile(root, entry.name);
        const parent = path.dirname(file);
        if (path.relative(parent,await fs.realpath(parent))) throw Error('不支持链接目录');
        await fs.writeFile(file,entry.before,{mode:0o600,flag:'wx'});
        return {ok:true};
      }
      if (digest(current) !== body.expected) throw new Error('文件在查看差异后已发生变化，请重新核对');
      const file = await checked(root, entry.name);
      const stat = await fs.lstat(file);
      if (stat.nlink !== 1 || !stat.isFile()) throw new Error('无法还原链接文件');
      const temp = file + '.' + randomUUID() + '.tmp';
      await fs.writeFile(temp, entry.before, { mode: stat.mode, flag: 'wx' });
      try {
        if ((await readText(root, entry.name)) !== current) throw new Error('文件已变化，已取消还原');
        await fs.rename(temp, file);
      } finally {
        await fs.unlink(temp).catch(() => {});
      }
      return { ok: true };
    }
    const dir = await fs.mkdtemp(path.join(this.base, 'diff-'));
    try {
      await fs.writeFile(path.join(dir, 'before'), entry.before);
      await fs.writeFile(path.join(dir, 'after'), current);
      return {
        expected: missing ? 'missing' : digest(current),
        diff: (
          await git(dir, 'diff', '--no-index', '--no-ext-diff', '--no-textconv', '--', 'before', 'after')
        ).slice(0, 180000),
      };
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
  async handle(root, body) {
    switch (body.action) {
      case 'git': {
        const files = await status(root);
        const branch = (await git(root, 'branch', '--show-current')).trim();
        const hasHead = await git(root, 'rev-parse', '--verify', 'HEAD').catch(() => null);
        const history = hasHead ? (await git(root, 'log', '-15', '--format=%h %s')).trim().split('\n') : [];
        const points = [];
        for (const id of await this.list(root)) {
          const { chatId, planId } = await this.metadata(root, id).catch(() => ({}));
          points.push({ id, chatId, planId, date: Number(id.split('-')[0]) });
        }
        return { files, branch, history, points };
      }
      case 'diff':
        return { diff: await changes(root, body.name) };
      case 'checkpoint':
        return this.capture(root, body.chatId, body.planId);
      case 'forget':
        if ((await this.list(root)).includes(body.id)) await fs.unlink(path.join(this.directory(root), body.id));
        return { ok: true };
      case 'compare':
      case 'restore':
        return this.compare(root, body);
      default:
        throw new Error('未知操作');
    }
  }
}
module.exports = { Checkpoints, checked, readText, ignored, status };
