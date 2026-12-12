'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readAttachment } = require('../src/attachment-reader');

test('attachment reader is limited to the current allowlist and returns text or image MCP content', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'attachment-reader-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const textPath = path.join(directory, 'notes.md'); const imagePath = path.join(directory, 'image.png');
  fs.writeFileSync(textPath, '# Notes\nOnly data'); fs.writeFileSync(imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const attachments = [
    { id: 'text-attachment', path: textPath, filename: 'notes.md', mimeType: 'text/markdown', size: fs.statSync(textPath).size },
    { id: 'image-attachment', path: imagePath, filename: 'image.png', mimeType: 'image/png', size: fs.statSync(imagePath).size },
  ];
  assert.match(readAttachment(attachments, 'text-attachment').content[0].text, /Only data/);
  assert.deepEqual(readAttachment(attachments, 'image-attachment').content[0], { type: 'image', mimeType: 'image/png', data: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64') });
  assert.throws(() => readAttachment(attachments, 'outside-id'), /不属于本次任务/);
  assert.equal(readAttachment([{ id: 'archive', path: textPath, filename: 'source.zip', mimeType: 'application/zip', size: 20 }], 'archive').isError, true);
});
