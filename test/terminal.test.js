'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const { resolveShell, resolveWorkingDirectory, validTerminalOrigin } = require('../src/terminal');

test('terminal chooses the system shell for the current platform', () => {
  assert.deepEqual(resolveShell('darwin', { SHELL: '/bin/zsh' }), { file: '/bin/zsh', args: ['-l'] });
  assert.deepEqual(resolveShell('linux', {}), { file: '/bin/sh', args: ['-l'] });
  assert.deepEqual(resolveShell('win32', { COMSPEC: 'cmd.exe' }), { file: 'cmd.exe', args: [] });
});

test('terminal resolves and validates its working directory', () => {
  assert.equal(resolveWorkingDirectory('.', os.tmpdir()), fsRealPath(os.tmpdir()));
  assert.equal(resolveWorkingDirectory('~'), fsRealPath(os.homedir()));
  assert.throws(() => resolveWorkingDirectory('does-not-exist-terminal-test', os.tmpdir()), /工作目录不存在/);
  assert.throws(() => resolveWorkingDirectory(path.basename(__filename), __dirname), /必须是文件夹/);
});

test('terminal accepts only same-origin loopback browser connections', () => {
  assert.equal(validTerminalOrigin({ headers: { host: '127.0.0.1:3210', origin: 'http://127.0.0.1:3210' } }), true);
  assert.equal(validTerminalOrigin({ headers: { host: '127.0.0.1:3210', origin: 'http://attacker.example' } }), false);
  assert.equal(validTerminalOrigin({ headers: { host: '127.0.0.1:3210', origin: 'https://127.0.0.1:3210' } }), false);
  assert.equal(validTerminalOrigin({ headers: { host: '127.0.0.1:3210' } }), true);
});

function fsRealPath(directory) {
  return require('node:fs').realpathSync(directory);
}
