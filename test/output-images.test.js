'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { collectOutputImages, deserializeOutputImages, serializeOutputImages } = require('../src/output-images');

test('agent output image paths are validated, removed from reply text, and serializable for central mode', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-output-images-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const imagePath = path.join(directory, 'screen shot.png');
  fs.writeFileSync(imagePath, Buffer.from('png-test-content'));

  const output = collectOutputImages(`截图已生成：![执行截图](<${imagePath}>)`);
  assert.equal(output.images.length, 1);
  assert.equal(output.images[0].filename, 'screen shot.png');
  assert.equal(output.text, '截图已生成：');

  const transferred = serializeOutputImages(output.images);
  assert.equal(transferred.length, 1);
  assert.equal(transferred[0].mimeType, 'image/png');
  const restored = deserializeOutputImages(transferred);
  assert.equal(restored.length, 1);
  assert.deepEqual(restored[0].bytes, fs.readFileSync(imagePath));
});

test('missing image-like paths remain plain text and are never read', () => {
  const text = '文件位于 /tmp/does-not-exist.png';
  assert.deepEqual(collectOutputImages(text), { text, images: [] });
});

test('recent temp images can be recovered when an agent abbreviates the middle of the path', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-abbreviated-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.mkdirSync(path.join(directory, 'tmp'));
  const filename = `screenshot-${process.pid}-${Date.now()}.png`;
  const imagePath = path.join(directory, 'tmp', filename);
  fs.writeFileSync(imagePath, Buffer.from('recent-image'));

  const output = collectOutputImages(`截图已保存到 /var/folders/example/.../${filename}`, { directory });
  assert.equal(output.images.length, 1);
  assert.equal(output.images[0].path, fs.realpathSync(imagePath));
  assert.equal(output.text, '截图已保存到');
});
