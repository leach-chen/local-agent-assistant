'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { File } = require('node:buffer');
const { validateFileName, requireWritePermission, saveText, relocateFile, deleteFile } = require('../web/file-browser-operations');

function error(name, message = name) { const result = new Error(message); result.name = name; return result; }
function directoryHandle(directory, faults = {}) {
  return {
    kind: 'directory', name: path.basename(directory), directory,
    async isSameEntry(other) { return this.directory === other.directory; },
    async getFileHandle(name, { create = false } = {}) {
      const filename = path.join(directory, validateFileName(name));
      if (!fs.existsSync(filename)) {
        if (!create) throw error('NotFoundError');
        fs.writeFileSync(filename, '');
      }
      if (fs.statSync(filename).isDirectory()) throw error('TypeMismatchError');
      const inode = fs.statSync(filename).ino;
      return {
        kind: 'file', name, filename, inode,
        async isSameEntry(other) { return this.filename === other.filename && this.inode === other.inode; },
        async getFile() {
          const stat = fs.statSync(filename);
          return new File([fs.readFileSync(filename)], name, { lastModified: stat.mtimeMs });
        },
        async createWritable() {
          let pending;
          return {
            async write(data) { if (faults.write) throw error('NotAllowedError', 'write failed'); pending = Buffer.from(await data.arrayBuffer()); },
            async close() { if (faults.close) throw error('QuotaExceededError', 'close failed'); fs.writeFileSync(filename, pending); },
            async abort() { pending = undefined; faults.aborted = true; },
          };
        },
      };
    },
    async removeEntry(name) { if (faults.remove) throw error('NotAllowedError', 'remove failed'); fs.unlinkSync(path.join(directory, name)); },
  };
}
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-file-actions-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'source'); const target = path.join(root, 'target');
  fs.mkdirSync(source); fs.mkdirSync(target);
  return { source, target, parent: directoryHandle(source), destination: directoryHandle(target) };
}

test('file names reject paths and unsafe cross-platform names without altering Unicode names', () => {
  for (const name of ['', '..', '.', '../outside', 'a/b', 'a\\b', 'file\0', 'name:', 'NUL.txt', 'name.', 'name ']) assert.throws(() => validateFileName(name), /文件名无效/);
  assert.equal(validateFileName('中文文件.md'), '中文文件.md');
  assert.equal(validateFileName('README'), 'README');
});

test('readwrite permission denial is reported and existing grants need no new prompt', async () => {
  let requested = 0;
  await requireWritePermission({ queryPermission: async () => 'granted', requestPermission: async () => { requested += 1; } });
  assert.equal(requested, 0);
  await assert.rejects(requireWritePermission({ queryPermission: async () => 'denied', requestPermission: async () => 'denied' }), /未获得/);
  await assert.rejects(requireWritePermission({ queryPermission: async () => 'denied' }), /未获得/);
  await assert.rejects(requireWritePermission(null), /仅支持读取/);
});

test('text save preserves BOM and CRLF and rejects changes made outside the editor', async (t) => {
  const { source, parent } = fixture(t);
  fs.writeFileSync(path.join(source, 'README'), '\ufeff原内容\r\n第二行\r\n');
  const handle = await parent.getFileHandle('README');
  const expectedFile = await handle.getFile();
  await saveText({ parent, handle, expectedFile, text: '新内容\n第二行\n', bom: true, crlf: true });
  assert.equal(fs.readFileSync(path.join(source, 'README'), 'utf8'), '\ufeff新内容\r\n第二行\r\n');
  fs.writeFileSync(path.join(source, 'README'), '外部更新过的文件');
  await assert.rejects(saveText({ parent, handle, expectedFile, text: '不得覆盖' }), /其他程序修改/);
  assert.equal(fs.readFileSync(path.join(source, 'README'), 'utf8'), '外部更新过的文件');
});

test('rename and cross-directory move retain bytes and refuse existing files or directories', async (t) => {
  const { source, target, parent, destination } = fixture(t);
  const bytes = Buffer.from([0, 255, 44, 123, 80, 13]);
  fs.writeFileSync(path.join(source, 'binary.dat'), bytes);
  const handle = await parent.getFileHandle('binary.dat');
  const renamed = await relocateFile({ parent, handle, destination: parent, name: '改名.dat' });
  assert.ok(!fs.existsSync(path.join(source, 'binary.dat')));
  assert.deepEqual(fs.readFileSync(path.join(source, '改名.dat')), bytes);
  fs.mkdirSync(path.join(target, '改名.dat'));
  await assert.rejects(relocateFile({ parent, handle: renamed, destination }), /已有同名/);
  assert.deepEqual(fs.readFileSync(path.join(source, '改名.dat')), bytes);
  fs.rmdirSync(path.join(target, '改名.dat'));
  fs.writeFileSync(path.join(target, '改名.dat'), '不可覆盖');
  await assert.rejects(relocateFile({ parent, handle: renamed, destination }), /已有同名/);
  assert.equal(fs.readFileSync(path.join(target, '改名.dat'), 'utf8'), '不可覆盖');
  fs.unlinkSync(path.join(target, '改名.dat'));
  await relocateFile({ parent, handle: renamed, destination });
  assert.ok(!fs.existsSync(path.join(source, '改名.dat')));
  assert.deepEqual(fs.readFileSync(path.join(target, '改名.dat')), bytes);
});

test('failed copy aborts and retains the source; failed source deletion discloses the retained duplicate', async (t) => {
  const { source, target, parent } = fixture(t);
  fs.writeFileSync(path.join(source, 'file.txt'), 'original');
  const handle = await parent.getFileHandle('file.txt');
  const faults = { close: true };
  await assert.rejects(relocateFile({ parent, handle, destination: directoryHandle(target, faults) }), /close failed/);
  assert.equal(faults.aborted, true);
  assert.equal(fs.readFileSync(path.join(source, 'file.txt'), 'utf8'), 'original');
  assert.ok(!fs.existsSync(path.join(target, 'file.txt')));
  await assert.rejects(relocateFile({ parent: directoryHandle(source, { remove: true }), handle, destination: directoryHandle(target) }), /原文件未删除/);
  assert.equal(fs.readFileSync(path.join(source, 'file.txt'), 'utf8'), 'original');
  assert.equal(fs.readFileSync(path.join(target, 'file.txt'), 'utf8'), 'original');
});

test('save failure leaves previous contents intact and deletion checks the selected file version', async (t) => {
  const { source } = fixture(t);
  const parent = directoryHandle(source, { write: true });
  fs.writeFileSync(path.join(source, 'note.txt'), 'original');
  const handle = await parent.getFileHandle('note.txt');
  const expectedFile = await handle.getFile();
  await assert.rejects(saveText({ parent, handle, expectedFile, text: 'new data' }), /write failed/);
  assert.equal(fs.readFileSync(path.join(source, 'note.txt'), 'utf8'), 'original');
  fs.writeFileSync(path.join(source, 'note.txt'), 'external update');
  await assert.rejects(deleteFile({ parent, handle, expectedFile }), /其他程序修改/);
  await deleteFile({ parent, handle, expectedFile: await handle.getFile() });
  assert.ok(!fs.existsSync(path.join(source, 'note.txt')));
});
