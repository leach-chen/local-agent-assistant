'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { getBrowserLauncher, openUrlInBrowser } = require('../src/browser-opener');

test('system browser launcher selects native URL handlers without a shell', () => {
  const url = 'https://example.test/path?q=a&b=c';
  assert.deepEqual(getBrowserLauncher(url, 'darwin'), { command: 'open', args: [url] });
  assert.deepEqual(getBrowserLauncher(url, 'win32'), { command: 'explorer.exe', args: [url] });
  assert.deepEqual(getBrowserLauncher(url, 'linux'), { command: 'xdg-open', args: [url] });
  assert.throws(() => getBrowserLauncher('javascript:alert(1)', 'darwin'), /HTTP\/HTTPS/);
  assert.throws(() => getBrowserLauncher(url, 'freebsd'), /暂不支持/);
});

test('openUrlInBrowser launches a validated URL and reports launch failures', async () => {
  const calls = [];
  await openUrlInBrowser('https://example.test/', {
    platform: 'darwin',
    spawnImpl: (command, args, options) => {
      calls.push({ command, args, options });
      const child = new EventEmitter();
      child.unref = () => { child.unreferenced = true; };
      queueMicrotask(() => child.emit('spawn'));
      return child;
    },
  });
  assert.equal(calls[0].command, 'open');
  assert.deepEqual(calls[0].args, ['https://example.test/']);
  assert.equal(calls[0].options.shell, undefined);
  assert.equal(calls[0].options.detached, true);

  await assert.rejects(openUrlInBrowser('https://example.test/', {
    platform: 'linux',
    spawnImpl: () => {
      const child = new EventEmitter();
      queueMicrotask(() => child.emit('error', new Error('xdg-open missing')));
      return child;
    },
  }), /启动系统浏览器失败：xdg-open missing/);
});
