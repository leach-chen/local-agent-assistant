'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parse } = require('../web/assistant-file-references');
const { readAssistantFilePreview, MAX_PREVIEW_BYTES } = require('../src/assistant-file-preview');

test('file references support Windows, macOS, relative paths and common line suffixes', () => {
  for (const [input, file, line] of [
    ['D:\\项目\\web\\app.js:42:3', 'D:\\项目\\web\\app.js', 42],
    ['/Users/name/My Project/app.ts#L23', '/Users/name/My Project/app.ts', 23],
    ['file:///C:/My%20Project/app.js#L2', 'C:/My Project/app.js', 2],
    ['src/app.ts (line 2642)', 'src/app.ts', 2642], ['app.js', 'app.js', 1], ['Dockerfile:2', 'Dockerfile', 2],
  ]) assert.deepEqual(parse(input), { path: file, line });
  for (const value of ['https://example.com/app.js', 'javascript:alert(1)', 'data:text/plain,file.js', 'file://otherhost/secret.js', 'no file', 'app.js#L0']) assert.equal(parse(value), null);
});

test('source previews resolve scoped files and unique basenames, reject traversal and ambiguity, and bound text reads', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-file-preview-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const root = path.join(directory, 'project'); fs.mkdirSync(path.join(root, 'web'), { recursive: true });
  const file = path.join(root, 'web', 'app.js'); fs.writeFileSync(file, 'first\r\n第二行\r\nthird');
  assert.equal((await readAssistantFilePreview('app.js:2', [root])).path, file);
  assert.equal((await readAssistantFilePreview('web/app.js#L20', [root])).line, 3);
  assert.equal((await readAssistantFilePreview(`${file}:2`, [root])).content, 'first\r\n第二行\r\nthird');
  fs.mkdirSync(path.join(root, 'other')); fs.writeFileSync(path.join(root, 'other', 'app.js'), 'other');
  await assert.rejects(readAssistantFilePreview('app.js', [root]), /多个同名文件/);
  const outside = path.join(directory, 'outside.txt'); fs.writeFileSync(outside, 'outside');
  await assert.rejects(readAssistantFilePreview('../outside.txt', [root]), error => error.statusCode === 403);
  await assert.rejects(readAssistantFilePreview(outside, [root]), error => error.statusCode === 403);
  await assert.rejects(readAssistantFilePreview('missing.js', [root]), error => error.statusCode === 404);
  fs.writeFileSync(path.join(root, 'binary.txt'), Buffer.from([0xff, 0]));
  await assert.rejects(readAssistantFilePreview('binary.txt', [root]), /不是 UTF-8/);
  fs.writeFileSync(path.join(root, 'large.txt'), Buffer.alloc(MAX_PREVIEW_BYTES + 1));
  await assert.rejects(readAssistantFilePreview('large.txt', [root]), /超过 2 MB/);
  try {
    fs.symlinkSync(directory, path.join(root, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(readAssistantFilePreview('escape/outside.txt', [root]), error => error.statusCode === 403);
  } catch (error) { if (error.code !== 'EPERM') throw error; }
});
