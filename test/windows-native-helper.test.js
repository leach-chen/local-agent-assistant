'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { WindowsNativeHelper } = require('../src/windows-native-helper');
const { directoryPickerCommand } = require('../src/local-directories');

function mockProcess(onRequest = (_request, reply) => reply({ path: null })) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new Writable({ write(chunk, _encoding, callback) {
    const request = JSON.parse(chunk.toString());
    onRequest(request, (result) => {
      const line = `${JSON.stringify({ id: request.id, ok: true, ...result })}\n`;
      child.stdout.write(line.slice(0, 4));
      child.stdout.write(line.slice(4));
    });
    callback();
  } });
  child.ref = child.unref = () => {};
  child.kill = () => { queueMicrotask(() => child.emit('exit', null)); return true; };
  return child;
}

test('prewarmed helper reuses one process for repeated directory and Unicode reveal requests', async () => {
  let starts = 0;
  const received = [];
  const helper = new WindowsNativeHelper({ command: () => ({ file: 'powershell.exe', args: [] }), spawnProcess: (_file, _args, options) => {
    starts += 1;
    assert.equal(options.windowsHide, true);
    assert.equal(options.shell, false);
    const child = mockProcess((request, reply) => { received.push(request); reply({ path: request.action === 'select' ? 'C:\\中文 folder' : null }); });
    queueMicrotask(() => child.stdout.write('{"ready":true}\n'));
    return child;
  } });
  try {
    await helper.start();
    const first = await helper.request('select');
    assert.equal(first.path, 'C:\\中文 folder');
    await helper.request('reveal', { path: 'C:\\中文 folder\\a & notes.md' });
    await helper.request('select');
    assert.equal(starts, 1);
    assert.deepEqual(received.map((item) => item.action), ['select', 'reveal', 'select']);
    assert.equal(received[1].path, 'C:\\中文 folder\\a & notes.md');
    assert.equal(new Set(received.map((item) => item.id)).size, 3);
  } finally { helper.close(); }
});

test('helper errors are reported and the next operation can continue', async () => {
  let requests = 0;
  const helper = new WindowsNativeHelper({ command: () => ({ file: 'powershell.exe', args: [] }), spawnProcess: () => {
    const child = mockProcess((_request, reply) => reply(++requests === 1 ? { ok: false, error: '不能定位文件。' } : { path: null }));
    queueMicrotask(() => child.stdout.write('{"ready":true}\n'));
    return child;
  } });
  try {
    await assert.rejects(helper.request('reveal'), /不能定位文件/);
    assert.equal((await helper.request('select')).path, null);
  } finally { helper.close(); }
});

test('closing during startup rejects pending operations and does not leave startup promises hanging', async () => {
  const helper = new WindowsNativeHelper({ command: () => ({ file: 'powershell.exe', args: [] }), spawnProcess: () => mockProcess() });
  const pending = assert.rejects(helper.request('select'), /已关闭/);
  helper.close();
  await pending;
});

test('a failed system process is replaced on the next request', async () => {
  let child;
  let starts = 0;
  const helper = new WindowsNativeHelper({ command: () => ({ file: 'powershell.exe', args: [] }), spawnProcess: () => {
    starts += 1;
    child = mockProcess();
    const selected = child;
    queueMicrotask(() => selected.stdout.write('{"ready":true}\n'));
    return child;
  } });
  try {
    await helper.start();
    child.emit('exit', 1);
    assert.equal((await helper.request('select')).path, null);
    assert.equal(starts, 2);
  } finally { helper.close(); }
});

test('persistent native host compiles once before its request loop and uses the Windows shell selection API', () => {
  const command = directoryPickerCommand('win32', true);
  const script = Buffer.from(command.args.at(-1), 'base64').toString('utf16le');
  assert.equal(script.split('Add-Type -TypeDefinition $presenter').length - 1, 1);
  assert.ok(script.indexOf('Add-Type -TypeDefinition $presenter') < script.indexOf('[Console]::ReadLine()'));
  assert.match(script, /SHOpenFolderAndSelectItems/);
  assert.match(script, /FocusWindow\(\[IntPtr\]\$window.HWND\)/);
  assert.match(script, /"ready":true/);
});
