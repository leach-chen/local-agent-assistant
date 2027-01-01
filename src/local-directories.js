'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { appPaths, temporaryEnvironment } = require('./app-paths');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { revealLocalLocation } = require('./local-file-locations');

const execFileAsync = promisify(execFile);
const MAX_FILE_BYTES = 30 * 1024 * 1024;
const MAX_LOCAL_DIRECTORY_BODY = Math.ceil(MAX_FILE_BYTES / 3) * 4 + 64 * 1024;

function failure(message, name = 'Error', statusCode = 400) {
  return Object.assign(new Error(message), { name, statusCode });
}

function directoryPickerCommand(platform = process.platform, persistent = false) {
  if (platform === 'win32') {
    const presenter = `using System;
using System.Text;
using System.Runtime.InteropServices;
using System.Windows.Forms;
public static class LocalAgentAssistantDirectoryDialog {
  private delegate bool WindowCallback(IntPtr window, IntPtr parameter);
  [DllImport("user32.dll")] private static extern bool EnumWindows(WindowCallback callback, IntPtr parameter);
  [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetClassName(IntPtr window, StringBuilder name, int length);
  [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] private static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int width, int height, uint flags);
  [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr window);
  [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr window);
  [DllImport("user32.dll")] private static extern bool ShowWindow(IntPtr window, int command);
  [DllImport("user32.dll")] private static extern int GetWindowLong(IntPtr window, int index);
  [DllImport("shell32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)] private static extern IntPtr ILCreateFromPathW(string path);
  [DllImport("shell32.dll")] private static extern IntPtr ILFindLastID(IntPtr list);
  [DllImport("shell32.dll")] private static extern void ILFree(IntPtr list);
  [DllImport("shell32.dll")] private static extern int SHOpenFolderAndSelectItems(IntPtr folder, uint count, [MarshalAs(UnmanagedType.LPArray, SizeParamIndex = 1)] IntPtr[] children, uint flags);
  public static string Reveal(string target) {
    target = System.IO.Path.GetFullPath(target);
    string trimmed = target.TrimEnd(System.IO.Path.DirectorySeparatorChar);
    string parent = System.IO.Path.GetDirectoryName(trimmed);
    bool isRoot = String.IsNullOrEmpty(parent);
    if (isRoot) parent = target;
    IntPtr folder = ILCreateFromPathW(parent);
    IntPtr item = isRoot ? IntPtr.Zero : ILCreateFromPathW(target);
    try {
      if (folder == IntPtr.Zero || (!isRoot && item == IntPtr.Zero)) throw new Exception("无法定位目标文件或目录。");
      IntPtr[] children = isRoot ? null : new IntPtr[] { ILFindLastID(item) };
      Marshal.ThrowExceptionForHR(SHOpenFolderAndSelectItems(folder, isRoot ? 0u : 1u, children, 0));
      return parent;
    } finally { if (folder != IntPtr.Zero) ILFree(folder); if (item != IntPtr.Zero) ILFree(item); }
  }
  public static void FocusWindow(IntPtr window) {
    bool wasTopmost = (GetWindowLong(window, -20) & 8) != 0;
    ShowWindow(window, IsIconic(window) ? 9 : 5);
    SetWindowPos(window, new IntPtr(-1), 0, 0, 0, 0, 0x0043);
    SetForegroundWindow(window);
    if (!wasTopmost) SetWindowPos(window, new IntPtr(-2), 0, 0, 0, 0, 0x0043);
  }
  public static DialogResult Show(CommonDialog picker, Form owner) {
    uint process = (uint)System.Diagnostics.Process.GetCurrentProcess().Id;
    int presented = 0;
    using (System.Threading.Timer timer = new System.Threading.Timer(delegate(object state) {
        if (System.Threading.Interlocked.CompareExchange(ref presented, 0, 0) != 0) return;
        EnumWindows(delegate(IntPtr window, IntPtr unused) {
          uint windowProcess;
          GetWindowThreadProcessId(window, out windowProcess);
          if (windowProcess != process || !IsWindowVisible(window)) return true;
          StringBuilder name = new StringBuilder(64);
          GetClassName(window, name, name.Capacity);
          if (name.ToString() != "#32770") return true;
          if (!SetWindowPos(window, new IntPtr(-1), 0, 0, 0, 0, 0x0043)) return true;
          SetForegroundWindow(window);
          System.Threading.Interlocked.Exchange(ref presented, 1);
          return false;
        }, IntPtr.Zero);
      }, null, 100, 100)) {
      try { return picker.ShowDialog(owner); }
      finally { System.Threading.Interlocked.Exchange(ref presented, 1); }
    }
  }
}`;
    const initialization = [
      '$ErrorActionPreference = "Stop"',
      '$ProgressPreference = "SilentlyContinue"',
      '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)',
      'Add-Type -AssemblyName System.Windows.Forms',
      `$presenter = @'\n${presenter}\n'@`,
      'Add-Type -TypeDefinition $presenter -ReferencedAssemblies @("System.dll", [System.Windows.Forms.Form].Assembly.Location, [System.Drawing.Point].Assembly.Location)',
    ];
    const selection = [
      '$picker = New-Object System.Windows.Forms.FolderBrowserDialog',
      '$picker.Description = "选择本机目录"',
      '$picker.ShowNewFolderButton = $true',
      '$owner = New-Object System.Windows.Forms.Form',
      '$owner.TopMost = $true',
      '$owner.ShowInTaskbar = $false',
      '$owner.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None',
      '$owner.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen',
      '$owner.Size = New-Object System.Drawing.Size(1, 1)',
      '$owner.Opacity = 0',
      '$owner.Show()',
      '$owner.Activate()',
      'try { if ([LocalAgentAssistantDirectoryDialog]::Show($picker, $owner) -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Write($picker.SelectedPath) } } finally { $picker.Dispose(); $owner.Close(); $owner.Dispose() }',
    ];
    let script = [...initialization, ...selection].join('\n');
    if (persistent) script = [...initialization,
      '[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)',
      'function Select-LocalAgentAssistantDirectory {',
      ...selection.map((line) => line.replace('[Console]::Write($picker.SelectedPath)', '$picker.SelectedPath')),
      '}',
      'function Select-LocalAgentAssistantFile {',
      ...selection.map(line => line.replace('FolderBrowserDialog', 'OpenFileDialog').replace('$picker.Description', '$picker.Title').replace('选择本机目录', '选择文本工具中对应的原文件').replace('$picker.ShowNewFolderButton = $true', '$picker.Multiselect = $false').replace('[Console]::Write($picker.SelectedPath)', '$picker.FileName')),
      '}',
      'function Select-LocalAgentAssistantFiles {',
      ...selection.map(line => line.replace('FolderBrowserDialog', 'OpenFileDialog').replace('$picker.Description', '$picker.Title').replace('选择本机目录', '打开文本文件').replace('$picker.ShowNewFolderButton = $true', '$picker.Multiselect = $true').replace('[Console]::Write($picker.SelectedPath)', '$picker.FileNames')),
      '}',
      'function Reveal-LocalAgentAssistantLocation([string]$target) {',
      '  $parent = [LocalAgentAssistantDirectoryDialog]::Reveal($target)',
      '  $shell = New-Object -ComObject Shell.Application',
      '  try {',
      '    for ($attempt = 0; $attempt -lt 40; $attempt++) {',
      '      foreach ($window in $shell.Windows()) {',
      '        try {',
      '          if ([string]$window.Document.Folder.Self.Path -and ([string]$window.Document.Folder.Self.Path).TrimEnd([char]92) -eq $parent.TrimEnd([char]92)) {',
      '            [LocalAgentAssistantDirectoryDialog]::FocusWindow([IntPtr]$window.HWND)',
      '            return',
      '          }',
      '        } catch {}',
      '      }',
      '      Start-Sleep -Milliseconds 50',
      '    }',
      '    throw "未能显示对应的资源管理器窗口，请重试。"',
      '  } finally { if ($null -ne $shell) { [void][Runtime.InteropServices.Marshal]::ReleaseComObject($shell) } }',
      '}',
      'function Find-LocalAgentAssistantDroppedFiles($names) {',
      '  $shell = New-Object -ComObject Shell.Application',
      '  try {',
      '    foreach ($window in $shell.Windows()) {',
      '      try { foreach ($item in $window.Document.SelectedItems()) {',
      '        if (!$item.IsFolder -and $names -contains [IO.Path]::GetFileName([string]$item.Path) -and [IO.File]::Exists([string]$item.Path)) { [string]$item.Path }',
      '      } } catch {}',
      '    }',
      '    foreach ($folder in @([Environment]::GetFolderPath("DesktopDirectory"), [Environment]::GetFolderPath("CommonDesktopDirectory"))) {',
      '      if ($folder) { foreach ($name in $names) {',
      '        $candidate = [IO.Path]::Combine($folder, [string]$name)',
      '        if ([IO.File]::Exists($candidate)) { $candidate }',
      '      } }',
      '    }',
      '  } finally { if ($null -ne $shell) { [void][Runtime.InteropServices.Marshal]::ReleaseComObject($shell) } }',
      '}',
      "[Console]::Out.WriteLine('{\"ready\":true}')",
      'while ($null -ne ($line = [Console]::ReadLine())) {',
      '  $command = $null',
      '  try {',
      '    $command = ConvertFrom-Json -InputObject $line',
      '    $selected = $null',
      '    $paths = @()',
      '    if ($command.action -eq "select") { $selected = [string](Select-LocalAgentAssistantDirectory); if (!$selected) { $selected = $null } }',
      '    elseif ($command.action -eq "select-file") { $selected = [string](Select-LocalAgentAssistantFile); if (!$selected) { $selected = $null } }',
      '    elseif ($command.action -eq "select-files") { $paths = @(Select-LocalAgentAssistantFiles) }',
      '    elseif ($command.action -eq "find-dropped-files") { $paths = @(Find-LocalAgentAssistantDroppedFiles @($command.names)) }',
      '    elseif ($command.action -eq "reveal") { Reveal-LocalAgentAssistantLocation ([string]$command.path) }',
      '    else { throw "不支持的系统窗口操作。" }',
      '    $result = @{ id = $command.id; ok = $true; path = $selected; paths = $paths }',
      '  } catch { $result = @{ id = $command.id; ok = $false; error = $_.Exception.Message } }',
      '  [Console]::Out.WriteLine((ConvertTo-Json -InputObject $result -Compress -Depth 5))',
      '}',
    ].join('\n');
    return { file: 'powershell.exe', args: ['-NoLogo', '-NoProfile', '-STA', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')] };
  }
  if (platform === 'darwin') return {
    file: '/usr/bin/osascript', args: ['-e', 'try\nactivate\nset selectedFolder to choose folder with prompt "选择本机目录"\nreturn POSIX path of selectedFolder\non error number -128\nreturn ""\nend try'],
  };
  throw failure('系统目录选择目前支持 Windows 和 macOS。', 'NotSupportedError', 501);
}

async function chooseSystemDirectory({ platform = process.platform, run = execFileAsync } = {}) {
  if (platform === 'win32' && run === execFileAsync) {
    const result = await require('./windows-native-helper').windowsNativeHelper().request('select');
    return result.path || null;
  }
  const command = directoryPickerCommand(platform);
  const { stdout } = await run(command.file, command.args, { encoding: 'utf8', windowsHide: true, shell: false, maxBuffer: 64 * 1024, env: temporaryEnvironment() });
  const selected = stdout.replace(/^\ufeff/, '').replace(/[\r\n]+$/, '');
  return selected || null;
}

function metadata(name, stat) {
  return {
    name, kind: stat.isDirectory() ? 'directory' : 'file', size: Number(stat.size),
    lastModified: Number(stat.mtimeNs / 1000000n),
    // Windows path stats can report dev=0 while handle stats report a volume ID.
    version: [process.platform === 'win32' ? 0 : stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':'),
  };
}

class LocalDirectoryService {
  constructor(directory, { picker = chooseSystemDirectory } = {}) {
    this.file = path.join(appPaths(directory).config, 'local-directories.json');
    this.picker = picker;
    this.roots = new Map();
    this.locks = new Map();
    this.selection = null;
    try {
      const saved = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (Array.isArray(saved)) for (const root of saved) {
        if (root && typeof root.id === 'string' && /^[a-f0-9-]{36}$/i.test(root.id) && typeof root.path === 'string' && path.isAbsolute(root.path)) this.roots.set(root.id, root);
      }
    } catch (error) { if (error.code !== 'ENOENT') throw new Error(`无法读取本机目录记录：${error.message}`); }
  }

  async persist() {
    await fsp.mkdir(path.dirname(this.file), { recursive: true });
    const temporary = `${this.file}.${crypto.randomUUID()}.tmp`;
    try {
      await fsp.writeFile(temporary, JSON.stringify([...this.roots.values()]), { mode: 0o600, flag: 'wx' });
      await fsp.rename(temporary, this.file);
    } finally { await fsp.rm(temporary, { force: true }); }
  }

  select() {
    if (this.selection) return this.selection;
    this.selection = (async () => {
      const selected = await this.picker();
      if (!selected) return null;
      const absolute = await fsp.realpath(selected);
      if (!(await fsp.stat(absolute)).isDirectory()) throw failure('请选择文件夹。');
      const previous = [...this.roots.values()].find((root) => root.path === absolute);
      if (previous) return previous;
      const root = { id: crypto.randomUUID(), path: absolute, name: path.basename(absolute) || path.parse(absolute).root };
      this.roots.set(root.id, root);
      try { await this.persist(); }
      catch (error) { this.roots.delete(root.id); throw error; }
      return root;
    })().finally(() => { this.selection = null; });
    return this.selection;
  }

  validateParts(parts) {
    if (!Array.isArray(parts) || parts.length > 256 || parts.some((part) => typeof part !== 'string' || !part || part === '.' || part === '..'
      || /[/\\\u0000-\u001f]/u.test(part) || (process.platform === 'win32' && /[:<>"|?*]/u.test(part)))) throw failure('目录内的相对路径无效。');
  }

  async resolve(rootId, parts = [], { missingLeaf = false } = {}) {
    const root = this.roots.get(rootId);
    if (!root) throw failure('目录记录已失效，请重新选择目录。', 'NotFoundError', 404);
    this.validateParts(parts);
    const actualRoot = await fsp.realpath(root.path);
    if (actualRoot !== root.path) throw failure('根目录位置已改变，请重新选择目录。');
    let target = root.path;
    for (let index = 0; index < parts.length; index += 1) {
      target = path.join(target, parts[index]);
      try {
        if ((await fsp.lstat(target)).isSymbolicLink()) throw failure('暂不支持通过符号链接访问文件，请选择文件所在的实际目录。');
      } catch (error) {
        if (error.code === 'ENOENT' && missingLeaf && index === parts.length - 1) break;
        throw error;
      }
    }
    return target;
  }

  async describe(rootId) {
    await this.resolve(rootId);
    return this.roots.get(rootId);
  }

  async stat({ rootId, parts = [], kind, create = false }) {
    const target = await this.resolve(rootId, parts, { missingLeaf: create });
    let stat;
    try { stat = await fsp.stat(target, { bigint: true }); }
    catch (error) {
      if (error.code !== 'ENOENT' || !create || !parts.length) throw error;
      if (kind === 'directory') await fsp.mkdir(target);
      else if (kind === 'file') await fsp.writeFile(target, '', { flag: 'wx' });
      else throw failure('请选择有效的文件类型。');
      stat = await fsp.stat(target, { bigint: true });
    }
    if (!stat.isFile() && !stat.isDirectory()) throw failure('不支持此类型的文件。');
    const entry = metadata(parts.at(-1) || this.roots.get(rootId).name, stat);
    if (kind && kind !== entry.kind) throw failure('已有同名的其他类型文件或目录。', 'TypeMismatchError');
    return entry;
  }

  async list({ rootId, parts = [] }) {
    const target = await this.resolve(rootId, parts);
    const entries = [];
    for (const item of await fsp.readdir(target, { withFileTypes: true })) {
      if (item.isSymbolicLink() || (!item.isFile() && !item.isDirectory())) continue;
      try { entries.push(await this.stat({ rootId, parts: [...parts, item.name] })); }
      catch (error) { if (!['ENOENT', 'EACCES', 'EPERM'].includes(error.code)) throw error; }
    }
    return entries;
  }

  async read(input) {
    const target = await this.resolve(input.rootId, input.parts);
    const entry = await this.stat({ ...input, kind: 'file' });
    if (entry.size > MAX_FILE_BYTES) throw failure('文件超过 30 MB，请使用系统工具打开。', 'Error', 413);
    const file = await fsp.open(target, 'r');
    try {
      const current = metadata(entry.name, await file.stat({ bigint: true }));
      if (current.version !== entry.version) throw failure('文件已改变，请重新打开。');
      const bytes = Buffer.alloc(entry.size);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      if (offset !== bytes.length || metadata(entry.name, await file.stat({ bigint: true })).version !== entry.version) throw failure('文件已改变，请重新打开。');
      return { ...entry, data: bytes.toString('base64') };
    } finally { await file.close(); }
  }

  async locked(key, action) {
    const previous = this.locks.get(key) || Promise.resolve();
    const next = previous.catch(() => {}).then(action);
    this.locks.set(key, next);
    try { return await next; }
    finally { if (this.locks.get(key) === next) this.locks.delete(key); }
  }

  checkVersion(entry, version) {
    if (typeof version !== 'string' || version !== entry.version) throw failure('文件已被其他程序修改，请重新打开后再操作，避免覆盖更新。', 'ConflictError', 409);
  }

  decodeFile(data) {
    if (typeof data !== 'string' || data.length > Math.ceil(MAX_FILE_BYTES / 3) * 4 || data.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(data)) throw failure('文件内容无效或超过 30 MB。');
    const bytes = Buffer.from(data, 'base64');
    if (bytes.toString('base64') !== data || bytes.length > MAX_FILE_BYTES) throw failure('文件内容无效或超过 30 MB。');
    return bytes;
  }

  async paste({ rootId, parts, name, data }) {
    this.validateParts([name]);
    const parent = await this.resolve(rootId, parts);
    const bytes = this.decodeFile(data);
    const { name: stem, ext } = path.parse(name);
    // Reserve each destination exclusively, including when two pastes race.
    for (let index = 0; index < 1000; index++) {
      const candidate = index ? `${stem} (${index})${ext}` : name;
      const target = path.join(parent, candidate);
      let file;
      try { file = await fsp.open(target, 'wx'); }
      catch (error) {
        if (error.code === 'EEXIST' || error.code === 'EISDIR') continue;
        throw error;
      }
      try {
        await file.writeFile(bytes);
        return { name: candidate };
      } catch (error) {
        const stat = await file.stat().catch(() => null);
        const current = await fsp.lstat(target).catch(() => null);
        if (stat && stat.dev === current?.dev && stat.ino === current.ino) await fsp.unlink(target).catch(() => {});
        throw error;
      } finally { await file.close(); }
    }
    throw failure('同名文件过多，请更换文件名或目录。');
  }

  async write({ rootId, parts, data, version }) {
    const bytes = this.decodeFile(data);
    const target = await this.resolve(rootId, parts);
    return this.locked(target, async () => {
      this.checkVersion(await this.stat({ rootId, parts, kind: 'file' }), version);
      const temporary = path.join(path.dirname(target), `.local-agent-assistant-save-${crypto.randomUUID()}.tmp`);
      try {
        const mode = (await fsp.stat(target)).mode;
        await fsp.writeFile(temporary, bytes, { flag: 'wx', mode });
        await this.resolve(rootId, parts);
        this.checkVersion(await this.stat({ rootId, parts, kind: 'file' }), version);
        await fsp.rename(temporary, target);
        return await this.stat({ rootId, parts, kind: 'file' });
      } finally { await fsp.rm(temporary, { force: true }); }
    });
  }

  async move({ rootId, parts, targetRootId, targetParts = [], name, version }) {
    if (!parts?.length) throw failure('不能移动已选择的根目录。');
    const source = await this.resolve(rootId, parts);
    const parent = await this.resolve(targetRootId, targetParts);
    this.validateParts([name]);
    const destination = path.join(parent, name);
    const relative = path.relative(source, destination);
    if (!relative || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))) throw failure('不能移动到自身或其子目录。');
    return this.locked(source, async () => {
      this.checkVersion(await this.stat({ rootId, parts }), version);
      try { await fsp.lstat(destination); throw failure('目标目录已有同名文件或目录。'); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      try { await fsp.rename(source, destination); }
      catch (error) { if (error.code === 'EXDEV') throw failure('跨磁盘移动请通过系统文件管理器操作，原文件未改变。'); throw error; }
      return this.stat({ rootId: targetRootId, parts: [...targetParts, name] });
    });
  }

  async remove({ rootId, parts, version, recursive = false }) {
    if (!parts?.length) throw failure('不能删除已选择的根目录。');
    const target = await this.resolve(rootId, parts);
    return this.locked(target, async () => {
      const entry = await this.stat({ rootId, parts });
      this.checkVersion(entry, version);
      if (entry.kind === 'directory' && !recursive) await fsp.rmdir(target);
      else await fsp.rm(target, { recursive: entry.kind === 'directory' });
      return { ok: true };
    });
  }

  async location({ rootId, parts = [] }, reveal = false) {
    const target = await this.resolve(rootId, parts);
    if (reveal) await revealLocalLocation({ rootPath: this.roots.get(rootId).path, relativePath: parts });
    return { path: target };
  }
}

module.exports = { LocalDirectoryService, directoryPickerCommand, chooseSystemDirectory, MAX_LOCAL_DIRECTORY_BODY };
