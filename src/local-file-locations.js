'use strict';

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { createHash } = require('node:crypto');
const execFileAsync = promisify(execFile);
const { temporaryEnvironment } = require('./app-paths');

function invalid(message) { return Object.assign(new Error(message), { statusCode: 400 }); }

async function resolveLocalLocation({ rootPath, rootName, relativePath = [], kind } = {}) {
  if (typeof rootPath !== 'string' || rootPath.length > 8192 || /[\u0000-\u001f]/u.test(rootPath)) throw invalid('请输入有效的目录完整路径。');
  let input = rootPath.trim();
  if (input.startsWith('"') && input.endsWith('"')) input = input.slice(1, -1);
  if (input === '~') input = os.homedir();
  else if (input.startsWith(`~${path.sep}`)) input = path.join(os.homedir(), input.slice(2));
  if (!path.isAbsolute(input)) throw invalid('请输入目录的绝对路径。');
  if (!Array.isArray(relativePath) || relativePath.length > 256 || relativePath.some((part) =>
    typeof part !== 'string' || !part || part === '.' || part === '..' || /[/\\\u0000-\u001f]/u.test(part) || (process.platform === 'win32' && part.includes(':')))) {
    throw invalid('文件相对路径无效。');
  }
  const normalizedRoot = path.normalize(input);
  if (typeof rootName === 'string' && rootName) {
    const basename = path.basename(normalizedRoot) || path.parse(normalizedRoot).root.replace(/[\\/]+$/, '');
    const equal = process.platform === 'win32' ? basename.toLowerCase() === rootName.toLowerCase() : basename === rootName;
    if (!equal) throw invalid(`路径应指向已选择的“${rootName}”目录，请检查完整路径。`);
  }
  try {
    const root = await fs.realpath(normalizedRoot);
    if (!(await fs.stat(root)).isDirectory()) throw invalid('设置的根路径必须是目录。');
    const target = await fs.realpath(path.join(root, ...relativePath));
    const relative = path.relative(root, target);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw invalid('目标路径超出所选目录。');
    const stat = await fs.stat(target);
    const actualKind = stat.isDirectory() ? 'directory' : stat.isFile() ? 'file' : '';
    if (!actualKind || (kind && kind !== actualKind)) throw invalid('目标文件或目录类型不一致，请刷新后重试。');
    return { rootPath: normalizedRoot, path: target, kind: actualKind };
  } catch (error) {
    if (error.statusCode) throw error;
    throw invalid(error.code === 'ENOENT' ? '本机找不到该文件或目录，请检查完整路径或刷新目录。' : '无法访问本机路径，请检查路径和权限。');
  }
}

function fileManagerCommand(target, platform = process.platform) {
  if (platform === 'win32') return { file: 'explorer.exe', args: [`/select,${target}`] };
  if (platform === 'darwin') return { file: '/usr/bin/open', args: ['-R', target] };
  return { file: 'xdg-open', args: [path.dirname(target)] };
}

function launchFileManager(command) {
  return new Promise((resolve, reject) => {
    const child = spawn(command.file, command.args, { detached: true, stdio: 'ignore', windowsHide: false, shell: false });
    child.once('error', () => reject(new Error('无法打开系统文件管理器，请检查系统设置。')));
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}

async function revealLocalLocation(input, { platform = process.platform, launch } = {}) {
  const location = await resolveLocalLocation(input);
  if (platform === 'win32' && !launch) {
    await require('./windows-native-helper').windowsNativeHelper().request('reveal', { path: location.path });
  } else await (launch || launchFileManager)(fileManagerCommand(location.path, platform));
  return location;
}

async function openLocalDirectory(input, { platform = process.platform, launch = launchFileManager } = {}) {
  const location = await resolveLocalLocation({ ...input, kind: 'directory' });
  const file = platform === 'win32' ? 'explorer.exe' : platform === 'darwin' ? '/usr/bin/open' : 'xdg-open';
  await launch({ file, args: [location.path] });
  return location;
}

function filePickerCommand(platform = process.platform) {
  if (platform === 'darwin') return { file: '/usr/bin/osascript', args: ['-e', 'try\nactivate\nset selectedFile to choose file with prompt "选择文本工具中对应的原文件"\nreturn POSIX path of selectedFile\non error number -128\nreturn ""\nend try'] };
  throw invalid('系统文件选择目前支持 Windows 和 macOS。');
}

async function selectLocalFile({ platform = process.platform, pick } = {}) {
  let selected;
  if (pick) selected = await pick();
  else if (platform === 'win32') selected = (await require('./windows-native-helper').windowsNativeHelper().request('select-file')).path;
  else { const command = filePickerCommand(platform); selected = (await execFileAsync(command.file, command.args, { encoding: 'utf8', timeout: 5 * 60 * 1000, maxBuffer: 32768, env: temporaryEnvironment() })).stdout.replace(/[\r\n]+$/, ''); }
  if (!selected) return null;
  return describeLocalFile(selected);
}

async function describeLocalFile(selected) {
  const location = await resolveLocalLocation({ rootPath: path.dirname(selected), relativePath: [path.basename(selected)], kind: 'file' });
  const handle = await fs.open(location.path, 'r');
  try {
    const stat = await handle.stat();
    const first = Buffer.alloc(Math.min(65536, stat.size)); const last = Buffer.alloc(Math.min(65536, stat.size));
    await handle.read(first, 0, first.length, 0); await handle.read(last, 0, last.length, Math.max(0, stat.size - 65536));
    return { ...location, rootPath: path.dirname(location.path), relativePath: [path.basename(location.path)], name: path.basename(location.path), size: stat.size, lastModified: stat.mtimeMs, edgeDigest: createHash('sha256').update(first).update(last).digest('hex') };
  } finally { await handle.close(); }
}

module.exports = { resolveLocalLocation, revealLocalLocation, openLocalDirectory, fileManagerCommand, selectLocalFile, filePickerCommand, describeLocalFile };
