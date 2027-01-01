'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { LocalDirectoryService, directoryPickerCommand, chooseSystemDirectory } = require('../src/local-directories');
const { createApp } = require('../src/server');
const { ConfigStore } = require('../src/config-store');

function fixture(t) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-native-directory-'));
  const cleanups = [];
  t.after(async () => { for (const cleanup of cleanups) await cleanup(); fs.rmSync(temp, { recursive: true, force: true }); });
  const root = path.join(temp, '中文 docs');
  const state = path.join(temp, 'state');
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'note.md'), '\ufeff# Original\r\n');
  const service = new LocalDirectoryService(state, { picker: async () => root });
  return { temp, root, state, service, cleanups };
}

test('Windows and macOS native folder pickers return Unicode paths and treat cancellation as no selection', async () => {
  const windows = directoryPickerCommand('win32');
  assert.equal(windows.file, 'powershell.exe');
  assert.ok(windows.args.includes('-STA'));
  const script = Buffer.from(windows.args.at(-1), 'base64').toString('utf16le');
  assert.match(script, /FolderBrowserDialog/);
  assert.match(script, /UTF8Encoding/);
  assert.match(script, /选择本机目录/);
  assert.match(script, /\$owner.TopMost = \$true/);
  assert.match(script, /picker.ShowDialog\(owner\)/);
  assert.match(script, /LocalAgentAssistantDirectoryDialog\]::Show\(\$picker, \$owner\)/);
  assert.match(script, /SetWindowPos\(window, new IntPtr\(-1\)/);
  assert.match(script, /\$owner.Dispose\(\)/);
  const mac = directoryPickerCommand('darwin');
  assert.equal(mac.file, '/usr/bin/osascript');
  assert.match(mac.args[1], /choose folder/);
  assert.match(mac.args[1], /error number -128/);
  for (const platform of ['win32', 'darwin']) {
    const chosen = await chooseSystemDirectory({ platform, run: async (_file, _args, options) => {
      assert.equal(options.shell, false);
      assert.equal(options.windowsHide, true);
      return { stdout: '\ufeff/Users/name/中文 folder /\n' };
    } });
    assert.equal(chosen, '/Users/name/中文 folder /');
    assert.equal(await chooseSystemDirectory({ platform, run: async () => ({ stdout: '' }) }), null);
  }
});

test('selection is deduplicated and directory records survive service restarts', async (t) => {
  const { root, state, service } = fixture(t);
  let selections = 0;
  service.picker = async () => { selections += 1; return root; };
  const [first, second] = await Promise.all([service.select(), service.select()]);
  assert.equal(selections, 1);
  assert.deepEqual(first, second);
  assert.equal(first.path, fs.realpathSync(root));
  assert.equal((await service.select()).id, first.id);
  const restarted = new LocalDirectoryService(state);
  assert.deepEqual(await restarted.describe(first.id), first);
  assert.equal((await restarted.list({ rootId: first.id }))[0].name, 'note.md');
});

test('cancelled selection does not add directories or change existing records', async (t) => {
  const { service } = fixture(t);
  service.picker = async () => null;
  assert.equal(await service.select(), null);
  assert.equal(service.roots.size, 0);
  assert.equal(fs.existsSync(service.file), false);
});

test('paste reserves unique names and rejects paths outside a selected directory', async t => {
  const { service, root } = fixture(t);
  const { id: rootId } = await service.select();
  const input = { rootId, parts: [], data: 'AAH/', name: 'note.md' };
  const copies = await Promise.all([service.paste(input), service.paste(input)]);
  assert.deepEqual(copies.map(c => c.name).sort(), ['note (1).md', 'note (2).md']);
  assert.equal(fs.readFileSync(path.join(root, 'note.md'), 'utf8'), '\ufeff# Original\r\n');
  for (const name of ['../note.md', '/tmp/escape', '..', 'a/b']) await assert.rejects(service.paste({ ...input, name }));
  await assert.rejects(service.paste({ ...input, parts: ['..'] }));
  await assert.rejects(service.paste({ ...input, data: '!!!!' }));
});

test('native file reads and atomic writes preserve bytes and reject stale versions', async (t) => {
  const { service, root } = fixture(t);
  const selected = await service.select();
  const input = { rootId: selected.id, parts: ['note.md'] };
  const original = await service.read(input);
  assert.equal(Buffer.from(original.data, 'base64').toString('utf8'), '\ufeff# Original\r\n');
  const updated = Buffer.from('\ufeff# Updated\r\n');
  await service.write({ ...input, version: original.version, data: updated.toString('base64') });
  assert.deepEqual(fs.readFileSync(path.join(root, 'note.md')), updated);
  await assert.rejects(service.write({ ...input, version: original.version, data: Buffer.from('outdated').toString('base64') }), /其他程序修改/);
  const fresh = await service.read(input);
  fs.writeFileSync(path.join(root, 'note.md'), 'external update');
  await assert.rejects(service.write({ ...input, version: fresh.version, data: '' }), /其他程序修改/);
  assert.equal(fs.readFileSync(path.join(root, 'note.md'), 'utf8'), 'external update');
  assert.equal(fs.readdirSync(root).some((name) => name.startsWith('.local-agent-assistant-save-')), false);
});

test('concurrent writes from two pages do not silently overwrite the first completed edit', async (t) => {
  const { service, root } = fixture(t);
  const selected = await service.select();
  const input = { rootId: selected.id, parts: ['note.md'] };
  const original = await service.read(input);
  const results = await Promise.allSettled(['first', 'second'].map((text) => service.write({ ...input, version: original.version, data: Buffer.from(text).toString('base64') })));
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(results.find((result) => result.status === 'rejected').reason.statusCode, 409);
  assert.equal(fs.readFileSync(path.join(root, 'note.md'), 'utf8'), ['first', 'second'][results.findIndex((result) => result.status === 'fulfilled')]);
});

test('native creation, file and folder moves, and deletion stay inside selected roots', async (t) => {
  const { service, root } = fixture(t);
  const selected = await service.select();
  const rootId = selected.id;
  await service.stat({ rootId, parts: ['sub'], kind: 'directory', create: true });
  const file = await service.stat({ rootId, parts: ['note.md'] });
  await service.move({ rootId, parts: ['note.md'], targetRootId: rootId, targetParts: ['sub'], name: 'renamed.md', version: file.version });
  assert.equal(fs.existsSync(path.join(root, 'note.md')), false);
  assert.equal(fs.existsSync(path.join(root, 'sub', 'renamed.md')), true);
  const folder = await service.stat({ rootId, parts: ['sub'] });
  await assert.rejects(service.move({ rootId, parts: ['sub'], targetRootId: rootId, targetParts: ['sub'], name: 'nested', version: folder.version }), /自身/);
  await service.move({ rootId, parts: ['sub'], targetRootId: rootId, name: 'moved', version: folder.version });
  const moved = await service.stat({ rootId, parts: ['moved'] });
  await service.remove({ rootId, parts: ['moved'], recursive: true, version: moved.version });
  assert.equal(fs.existsSync(path.join(root, 'moved')), false);
  await assert.rejects(service.remove({ rootId, parts: [], recursive: true }), /根目录/);
  assert.equal(fs.existsSync(root), true);
});

test('unselected roots, traversal, symlinks and oversized files cannot be read', async (t) => {
  const { service, root, temp } = fixture(t);
  const selected = await service.select();
  await assert.rejects(service.list({ rootId: 'unknown' }), /重新选择/);
  for (const parts of [['..', 'outside'], ['/etc'], ['sub\\outside'], [''], 'note.md']) {
    await assert.rejects(service.resolve(selected.id, parts), /路径无效/);
  }
  const outside = path.join(temp, 'outside');
  fs.mkdirSync(outside);
  try {
    fs.symlinkSync(outside, path.join(root, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(service.resolve(selected.id, ['escape']), /符号链接/);
  } catch (error) { if (error.code !== 'EPERM') throw error; }
  const large = path.join(root, 'large.bin');
  fs.closeSync(fs.openSync(large, 'w'));
  fs.truncateSync(large, 31 * 1024 * 1024);
  await assert.rejects(service.read({ rootId: selected.id, parts: ['large.bin'] }), (error) => error.statusCode === 413);
});

test('HTTP native directory operations require local access, selection and current file versions', async (t) => {
  const { root, state, cleanups } = fixture(t);
  let picks = 0;
  const app = createApp({ mode: 'central', store: new ConfigStore(state), listener: { client: null }, localDirectoryPicker: async () => { picks += 1; return root; } });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  cleanups.push(async () => { app.terminal.close(); app.workerBroker.close(); await new Promise((resolve) => app.server.close(resolve)); app.automation.close(); });
  const base = `http://127.0.0.1:${app.server.address().port}/api/local-directories/`;
  const post = (action, body = {}, headers = {}) => fetch(base + action, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const remote = await post('select', {}, { host: '192.168.1.5:3218', origin: 'http://192.168.1.5:3218' });
  assert.equal(remote.status, 403);
  assert.equal(picks, 0);
  const response = await post('select');
  const { directory } = await response.json();
  assert.equal(directory.path, fs.realpathSync(root));
  const input = { rootId: directory.id, parts: ['note.md'] };
  const read = await (await post('read', input)).json();
  assert.equal((await post('location', input)).status, 200);
  const content = Buffer.from('x'.repeat(1200000));
  assert.equal((await post('write', { ...input, version: read.version, data: content.toString('base64') })).status, 200);
  assert.deepEqual(fs.readFileSync(path.join(root, 'note.md')), content);
  assert.equal((await post('write', { ...input, version: read.version, data: '' })).status, 409);
  assert.equal((await post('read', { rootId: 'invented', parts: ['note.md'], rootPath: root })).status, 404);
  assert.equal((await post('stat', { rootId: directory.id, parts: ['note.md'], kind: 'directory' })).status, 400);
  assert.equal((await post('read', { rootId: directory.id, parts: ['missing'] })).status, 404);
  assert.equal((await post('select', null)).status, 400);
  assert.equal((await fetch(base + 'select')).status, 405);
});
