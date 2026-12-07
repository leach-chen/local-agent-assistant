'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { LocalTextFiles } = require('../src/local-text-files');
const { ConfigStore } = require('../src/config-store');
const { createApp } = require('./helpers/create-app');
const { describeLocalFile } = require('../src/local-file-locations');

test('dropped files are located only when metadata and content identify a unique candidate', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-dropped-text-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, '拖入 & log.txt'); fs.writeFileSync(file, 'original');
  const otherDirectory = path.join(directory, 'other'); fs.mkdirSync(otherDirectory);
  const other = path.join(otherDirectory, path.basename(file)); fs.writeFileSync(other, 'different');
  const fingerprint = await describeLocalFile(file);
  const description = { name: fingerprint.name, size: fingerprint.size, lastModified: Math.floor(fingerprint.lastModified), edgeDigest: fingerprint.edgeDigest };
  let candidates = [file, file, other, path.join(directory, 'missing.txt')];
  const service = new LocalTextFiles(directory, { dropCandidates: async names => { assert.deepEqual(names, [description.name]); return candidates; } });
  const [location] = await service.discover([description]);
  assert.deepEqual(location, { rootPath: fs.realpathSync(directory), relativePath: [path.basename(file)], kind: 'file' });
  assert.deepEqual(await service.discover([{ ...description, edgeDigest: '0'.repeat(64) }]), [null]);
  assert.deepEqual(await service.discover([{ ...description, lastModified: description.lastModified - 2000 }]), [null]);
  fs.copyFileSync(file, other); fs.utimesSync(other, fingerprint.lastModified / 1000, fingerprint.lastModified / 1000);
  candidates = [file, other];
  assert.deepEqual(await service.discover([description]), [null], 'identical copies in multiple source windows must remain ambiguous');
  candidates = [];
  assert.deepEqual(await service.discover([description]), [null]);
  await assert.rejects(service.discover([{ ...description, name: '../log.txt' }]), error => error.statusCode === 400);
  await assert.rejects(service.discover(null), error => error.statusCode === 400);
});

test('native text file records survive restart and reject unknown files and conflicting saves', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-native-text-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, '中文 & notes.txt');
  fs.writeFileSync(file, 'original');
  let selected = [file];
  const service = new LocalTextFiles(directory, { pick: async () => selected });
  const [entry] = await service.select();
  assert.equal(entry.location.rootPath, fs.realpathSync(directory));
  assert.deepEqual(entry.location.relativePath, [path.basename(file)]);
  assert.equal((await service.select())[0].id, entry.id);
  selected = [];
  assert.deepEqual(await service.select(), []);
  const restored = new LocalTextFiles(directory);
  await assert.rejects(restored.read('unknown'), error => error.statusCode === 404);
  const initial = await restored.read(entry.id);
  assert.equal(await initial.handle.readFile('utf8'), 'original');
  await initial.handle.close();
  // Native text I/O must retain support for logs larger than the directory preview limit.
  const large = Buffer.alloc(31 * 1024 * 1024, 97);
  const saved = await restored.write(entry.id, initial.metadata.version, Readable.from([large]));
  assert.equal(fs.statSync(file).size, large.length);
  const largeRead = await restored.read(entry.id);
  assert.equal(largeRead.metadata.size, large.length);
  await largeRead.handle.close();
  fs.writeFileSync(file, 'external modification');
  await assert.rejects(restored.write(entry.id, saved.version, Readable.from(['must not overwrite'])), error => error.statusCode === 409);
  assert.equal(fs.readFileSync(file, 'utf8'), 'external modification');
  assert.deepEqual(fs.readdirSync(directory).filter(name => name.startsWith('.local-agent-assistant-text-')), []);
});

test('native text HTTP reads and writes only selected files and rejects remote requests', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-native-text-http-'));
  const file = path.join(directory, '日志.txt'); fs.writeFileSync(file, 'first line\n中文');
  const app = createApp({ store: new ConfigStore(path.join(directory, 'state')), localTextFilePicker: async () => [file],
    listener: { client: null, async start() {}, async stop() {} } });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    app.terminal.close(); await app.workerClient?.stop();
    await new Promise(resolve => app.server.close(resolve)); app.automation.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${app.server.address().port}/api/local-text-files/`;
  const post = (action, body = {}) => fetch(base + action, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const { files: [entry] } = await (await post('select')).json();
  assert.equal(entry.name, '日志.txt');
  const response = await post('read', { id: entry.id });
  const metadata = JSON.parse(decodeURIComponent(response.headers.get('x-file-metadata')));
  assert.equal(await response.text(), 'first line\n中文');
  const write = await fetch(base + `write?id=${entry.id}`, { method: 'POST', headers: { 'x-file-version': metadata.version }, body: 'saved\n中文' });
  assert.equal(write.status, 200); assert.equal(fs.readFileSync(file, 'utf8'), 'saved\n中文');
  assert.equal((await post('read', { id: 'unknown', path: file })).status, 404);
  assert.equal((await fetch(base + 'select')).status, 405);
  assert.equal((await fetch(base + 'select', { method: 'POST', headers: { host: '192.168.1.5', origin: 'http://192.168.1.5' }, body: '{}' })).status, 403);
});
