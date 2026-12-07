'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { resolveLocalLocation, revealLocalLocation, openLocalDirectory, fileManagerCommand, selectLocalFile, filePickerCommand } = require('../src/local-file-locations');
const { ConfigStore } = require('../src/config-store');
const { createApp } = require('../src/server');

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-local-location-'));
  const cleanups = [];
  t.after(async () => {
    for (const cleanup of cleanups) await cleanup();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const root = path.join(directory, 'docs');
  fs.mkdirSync(path.join(root, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(root, 'sub', '文档 & notes.md'), '# document');
  return { directory, root, cleanups, input: { rootPath: root, rootName: 'docs', relativePath: ['sub', '文档 & notes.md'], kind: 'file' } };
}

test('native file association verifies Unicode names and bounded content fingerprints without reading the full log', async t => {
  const { root, input } = fixture(t); const file = path.join(root, ...input.relativePath);
  const result = await selectLocalFile({ pick: async () => file });
  assert.equal(result.path, fs.realpathSync(file)); assert.equal(result.name, '文档 & notes.md');
  assert.equal(result.edgeDigest, require('node:crypto').createHash('sha256').update('# document').update('# document').digest('hex'));
  assert.equal(await selectLocalFile({ pick: async () => null }), null);
  assert.match(filePickerCommand('darwin').args.join(' '), /choose file/);
  const script = Buffer.from(require('../src/local-directories').directoryPickerCommand('win32', true).args.at(-1), 'base64').toString('utf16le');
  assert.match(script, /Select-LocalAgentAssistantFile/); assert.match(script, /OpenFileDialog/); assert.match(script, /CommonDialog picker/);
});

test('location resolution returns absolute paths for existing files, directories and quoted root paths', async (t) => {
  const { root, input } = fixture(t);
  const file = await resolveLocalLocation(input);
  assert.equal(file.path, fs.realpathSync(path.join(root, 'sub', '文档 & notes.md')));
  assert.equal(file.kind, 'file');
  const folder = await resolveLocalLocation({ ...input, rootPath: `"${root}"`, relativePath: ['sub'], kind: 'directory' });
  assert.equal(folder.path, fs.realpathSync(path.join(root, 'sub')));
  assert.equal(folder.rootPath, root);
});

test('invalid, missing, mismatched and traversing locations are rejected', async (t) => {
  const { root, input } = fixture(t);
  for (const invalid of [
    { rootPath: '.' }, { rootPath: `${root}\u0000` }, { rootName: 'other' },
    { relativePath: ['..', 'outside'] }, { relativePath: ['sub/../outside'] },
    { relativePath: ['sub\\..\\outside'] }, { relativePath: 'sub' },
    { relativePath: ['missing.md'] }, { kind: 'directory' },
  ]) {
    await assert.rejects(resolveLocalLocation({ ...input, ...invalid }), (error) => error.statusCode === 400);
  }
});

test('a symlink or junction cannot reveal a path outside the selected root', async (t) => {
  const { directory, root } = fixture(t);
  const outside = path.join(directory, 'outside');
  fs.mkdirSync(outside);
  try { fs.symlinkSync(outside, path.join(root, 'escape'), process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) { if (error.code === 'EPERM') { t.skip('System does not permit creating test links'); return; } throw error; }
  await assert.rejects(resolveLocalLocation({ rootPath: root, relativePath: ['escape'] }), /超出所选目录/);
});

test('Windows and macOS reveal commands pass special characters as literal arguments', async (t) => {
  assert.deepEqual(fileManagerCommand('C:\\My files\\a & notes.md', 'win32'), {
    file: 'explorer.exe', args: ['/select,C:\\My files\\a & notes.md'],
  });
  assert.deepEqual(fileManagerCommand("/Users/name/My files/a ' $(whoami).md", 'darwin'), {
    file: '/usr/bin/open', args: ['-R', "/Users/name/My files/a ' $(whoami).md"],
  });
  const { input } = fixture(t);
  for (const platform of ['win32', 'darwin']) {
    let launched;
    const location = await revealLocalLocation(input, { platform, launch: async (command) => { launched = command; } });
    assert.deepEqual(launched, fileManagerCommand(location.path, platform));
  }
});

test('local file HTTP endpoints require loopback requests and validate paths without launching the file manager', async (t) => {
  const { directory, input, cleanups } = fixture(t);
  const app = createApp({ mode: 'central', store: new ConfigStore(path.join(directory, 'state')), listener: { client: null } });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  cleanups.push(async () => {
    app.terminal.close();
    app.workerBroker.close();
    await new Promise((resolve) => app.server.close(resolve));
    app.automation.close();
  });
  const url = `http://127.0.0.1:${app.server.address().port}/api/local-file-locations/resolve`;
  const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).kind, 'file');
  const remote = await fetch(url, {
    method: 'POST', headers: { 'content-type': 'application/json', host: '192.168.1.5:3218', origin: 'http://192.168.1.5:3218' },
    body: JSON.stringify(input),
  });
  assert.equal(remote.status, 403);
  assert.equal((await fetch(url)).status, 405);
  assert.equal((await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: 'null' })).status, 400);
});

test('opening a project directory enters the folder and passes its path literally on each platform', async t => {
  const { root, input } = fixture(t);
  for (const [platform, file] of [['win32', 'explorer.exe'], ['darwin', '/usr/bin/open'], ['linux', 'xdg-open']]) {
    let launched;
    const location = await openLocalDirectory({ rootPath: root }, { platform, launch: async command => { launched = command; } });
    assert.deepEqual(launched, { file, args: [fs.realpathSync(root)] });
    assert.equal(location.kind, 'directory');
  }
  await assert.rejects(openLocalDirectory(input, { launch: async () => assert.fail('must not launch for a file') }), /类型不一致/);
  await assert.rejects(openLocalDirectory({ rootPath: path.join(root, 'missing') }, { launch: async () => assert.fail('must not launch for a missing directory') }), /找不到/);
});
