'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { LogFileReader, LOG_CHUNK_BYTES } = require('../web/log-viewer-worker');
const { LogRowLayout } = require('../web/log-viewer-layout');
const { decodeTextEscapes, encodeTextEscapes, resolveTextSearch } = require('../web/text-search');

function file(content, name = 'test.log') {
  const blob = new Blob([content]);
  blob.name = name;
  blob.lastModified = 123;
  return blob;
}

test('automatic file analysis samples boundaries, distant failures and warnings within its row limit', async () => {
  const reader = new LogFileReader();
  const lines = Array.from({ length: 1000 }, (_, index) => `INFO normal ${index}`);
  lines[349] = 'ERROR database timed out'; lines[799] = 'FATAL connection failed'; lines[650] = 'WARN retry';
  await reader.open(file(lines.join('\n')));
  const sampled = reader.analysisLines(120);
  assert.ok(sampled.length <= 120); assert.equal(new Set(sampled).size, sampled.length);
  for (const line of [1, 1000, 350, 800, 651]) assert.ok(sampled.includes(line), `expected line ${line}`);
  await reader.open(file('INFO start\nERROR failure'));
  assert.deepEqual(reader.analysisLines(120), [1, 2]);
});

test('extended search decodes escapes once while normal mode preserves literal text', () => {
  assert.equal(decodeTextEscapes('a\\r\\nb\\tc\\0\\x2c\\u4e2d'), 'a\r\nb\tc\0,中');
  assert.equal(decodeTextEscapes('\\\\r\\\\n'), '\\r\\n');
  assert.equal(decodeTextEscapes('\\q\\xZZ\\'), '\\q\\xZZ\\');
  assert.equal(decodeTextEscapes(encodeTextEscapes('a\r\nb\t\\n\0')), 'a\r\nb\t\\n\0');
  assert.equal(resolveTextSearch({ keyword: ',', replacement: '\\r\\n' }).replacement, '\\r\\n');
  assert.equal(resolveTextSearch({ searchMode: 'extended', keyword: '\\r\\n', replacement: '\\t' }).keyword, '\n');
  assert.equal(resolveTextSearch({ searchMode: 'regex', keyword: '(\\d+)', replacement: '$1\\t' }).replacement, '$1\t');
});

test('extended searches match tabs, literal backslashes and text spanning lines with actual line numbers', async () => {
  const reader = new LogFileReader();
  await reader.open(file('first\tvalue\r\n123\r\n233\r\n12312\r\n123\r\nliteral \\r\\n'));
  assert.equal((await reader.query({ searchMode: 'extended', keyword: '\\t' })).matches, 1);
  assert.deepEqual((await reader.rows(0, 1))[0].ranges, [[5, 6]]);
  assert.equal((await reader.query({ searchMode: 'normal', keyword: '\\r\\n' })).matches, 1);
  assert.equal((await reader.rows(0, 1))[0].line, 6);
  assert.equal((await reader.query({ searchMode: 'extended', keyword: '233\\r\\n12312' })).matches, 2);
  assert.deepEqual((await reader.rows(0, 5)).map(row => [row.line, row.ranges]), [[3, [[0, 3]]], [4, [[0, 5]]]]);
  assert.equal((await reader.query({ searchMode: 'extended', keyword: '\\x31\\x32\\x33', wholeWord: true })).matches, 2);
  assert.deepEqual((await reader.rows(0, 5)).map(row => row.line), [2, 5]);
});

test('log search returns every matching line with original numbers and merged context', async () => {
  const reader = new LogFileReader();
  await reader.open(file('INFO start\r\nERROR order-123 failure\r\n    at handler()\r\nWARN order-123 retry\r\nINFO ORDER-123 done\r\n'));
  let stats = await reader.query({ keyword: 'order-123' });
  assert.equal(stats.matches, 3);
  assert.equal(stats.visible, 3);
  assert.equal(stats.counts.ERROR, 2); // Stack trace inherits its parent level.
  assert.deepEqual((await reader.rows(0, 20)).map(row => row.line), [2, 4, 5]);
  assert.deepEqual((await reader.rows(0, 1))[0].ranges, [[6, 15]]);
  stats = await reader.query({ keyword: 'order-123', caseSensitive: true, context: 1 });
  assert.equal(stats.matches, 2);
  assert.equal(stats.visible, 5);
  assert.deepEqual((await reader.rows(0, 20)).map(row => row.line), [1, 2, 3, 4, 5]);
  stats = await reader.query({ keyword: 'order-123', level: 'ERROR' });
  assert.equal(stats.matches, 1);
  assert.deepEqual((await reader.rows(0, 20)).map(row => row.line), [2]);
  assert.equal(reader.locate(1), null);
  assert.deepEqual(reader.locate(2), { index: 0, line: 2 });
});

test('literal metacharacters, regex, case sensitivity and zero matches', async () => {
  const reader = new LogFileReader();
  await reader.open(file('INFO id=a.b[12]\nERROR id=axb1\nWARN id=A.B[12]'));
  assert.equal((await reader.query({ keyword: 'a.b[12]' })).matches, 2);
  assert.equal((await reader.query({ keyword: 'a.b[12]', caseSensitive: true })).matches, 1);
  assert.equal((await reader.query({ keyword: 'id=a.b[12]', regex: true })).matches, 1);
  await assert.rejects(reader.query({ keyword: '[', regex: true }), SyntaxError);
  assert.equal((await reader.query({ keyword: 'not-there' })).visible, 0);
  assert.deepEqual(await reader.rows(0, 10), []);
  assert.equal((await reader.query({ keyword: 'not-there', onlyMatches: false })).visible, 3);
});

test('search result rows stay separate from the full source and locate original file lines', async () => {
  const reader = new LogFileReader();
  await reader.open(file(Array.from({ length: 300 }, (_, i) => `${i === 41 || i === 241 ? 'ERROR order-123' : 'INFO normal'} ${i}`).join('\n')));
  await reader.query({ keyword: 'order-123' });
  assert.deepEqual((await reader.rows(0, 10)).map(row => row.line), [42, 242]);
  const source = await reader.rows(238, 8, { source: true });
  assert.deepEqual(source.map(row => row.line), [239, 240, 241, 242, 243, 244, 245, 246]);
  assert.equal(source[3].match, true);
  assert.ok(source[2].text.includes('INFO normal'));
  assert.deepEqual(reader.locate(242, 0, { source: true }), { index: 241, line: 242 });
  assert.deepEqual(reader.locate(100, 0, { source: true }), { index: 99, line: 100 });
  assert.equal(reader.locate(100), null);
  await reader.query({ keyword: 'not-found' });
  assert.deepEqual(await reader.rows(0, 10), []);
  assert.equal((await reader.rows(0, 10, { source: true })).length, 10);
});

test('whole-word searches preserve Unicode word boundaries and result highlights', async () => {
  const reader = new LogFileReader();
  await reader.open(file('id id_2 order-id\n订单 订单号\nID'));
  assert.equal((await reader.query({ keyword: 'id', wholeWord: true })).matches, 2);
  assert.deepEqual((await reader.rows(0, 1))[0].ranges, [[0, 2], [14, 16]]);
  assert.equal((await reader.query({ keyword: '订单', wholeWord: true })).matches, 1);
  assert.deepEqual((await reader.rows(0, 1))[0].ranges, [[0, 2]]);
});

test('Chinese text, UTF-16 BOM, GBK and a multibyte character across chunk boundary', async () => {
  const reader = new LogFileReader();
  const text = 'INFO 中文日志\r\nERROR 订单失败\r\nWARN 重试';
  await reader.open(file(Buffer.concat([Buffer.from([255, 254]), Buffer.from(text, 'utf16le')])));
  assert.equal(reader.encoding, 'utf-16le');
  await reader.query({ keyword: '订单' });
  assert.equal((await reader.rows(0, 1))[0].text, 'ERROR 订单失败');
  const be = Buffer.from(text, 'utf16le').swap16();
  await reader.open(file(Buffer.concat([Buffer.from([254, 255]), be])));
  assert.equal(reader.encoding, 'utf-16be');
  await reader.query({ keyword: '中文' });
  assert.equal((await reader.rows(0, 1))[0].line, 1);
  await reader.open(file(Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 10, 0xb2, 0xe2, 0xca, 0xd4])), 'gb18030');
  await reader.query({ keyword: '中文' });
  assert.equal((await reader.rows(0, 1))[0].text, '中文');
  const boundaryText = 'x'.repeat(LOG_CHUNK_BYTES - 1) + '中\nERROR 订单日志';
  await reader.open(file(boundaryText));
  assert.equal((await reader.query({ keyword: '订单' })).matches, 1);
  assert.equal((await reader.rows(0, 1))[0].text, 'ERROR 订单日志');
});

test('tail appends complete partial lines, detects truncation and rewritten prefixes', async () => {
  const reader = new LogFileReader();
  await reader.open(file('INFO start\nERROR ord'));
  let result = await reader.open(file('INFO start\nERROR order-7\nINFO done'), 'auto', undefined, { append: true });
  assert.equal(result.incremental, true);
  await reader.query({ keyword: 'order-7' });
  assert.deepEqual((await reader.rows(0, 1)).map(row => [row.line, row.text]), [[2, 'ERROR order-7']]);
  result = await reader.open(file('WARN reset'), 'auto', undefined, { append: true });
  assert.equal(result.incremental, false);
  assert.equal(result.lineCount, 1);
  const old = 'INFO old\n' + 'x'.repeat(600) + '\n';
  await reader.open(file(old));
  result = await reader.open(file('INFO new\n' + 'x'.repeat(600) + '\nINFO append'), 'auto', undefined, { append: true });
  assert.equal(result.incremental, false);
  await reader.query({ keyword: 'new' });
  assert.equal((await reader.rows(0, 1))[0].text, 'INFO new');
});

test('empty files, final newlines, regex navigation, and complete export of long lines', async () => {
  const reader = new LogFileReader();
  await reader.open(file(''));
  assert.equal((await reader.query()).total, 1);
  assert.equal((await reader.rows(0, 1))[0].text, '');
  await reader.open(file('a\nmatch\nb\nmatch\n'));
  await reader.query({ keyword: 'match' });
  assert.deepEqual(reader.locate(1, 1), { index: 0, line: 2 });
  assert.deepEqual(reader.locate(2, 1), { index: 1, line: 4 });
  assert.deepEqual(reader.locate(2, -1), { index: 1, line: 4 });
  const long = 'ERROR ' + 'x'.repeat(LOG_CHUNK_BYTES + 100) + ' find-me';
  await reader.open(file('INFO first\n' + long + '\nINFO last'));
  assert.equal((await reader.query({ keyword: 'find-me' })).matches, 1);
  const [preview] = await reader.rows(0, 1);
  assert.equal(preview.truncated, true);
  assert.equal(preview.text.length, 32768);
  assert.equal((await reader.rows(0, 1, { full: true }))[0].text, long);
  const [wrapped] = await reader.rows(0, 1, { wrap: true });
  assert.equal(wrapped.text, long);
  assert.equal(wrapped.truncated, false);
  assert.equal(wrapped.ranges.length, 1);
});

test('wrapped log layout maps variable row heights to original indices without rendering every line', () => {
  const layout = new LogRowLayout(1000000, { wrap: true, width: 800 });
  assert.equal(layout.offset(100), 2400);
  assert.equal(layout.measure(0, 240), true);
  assert.equal(layout.measure(2, 120), true);
  assert.equal(layout.measure(2, 120), false);
  assert.equal(layout.offset(1), 240);
  assert.equal(layout.offset(2), 264);
  assert.equal(layout.offset(3), 384);
  assert.equal(layout.indexAt(239), 0);
  assert.equal(layout.indexAt(240), 1);
  assert.equal(layout.indexAt(383), 2);
  assert.equal(layout.indexAt(384), 3);
  assert.equal(layout.measure(0, 48), true);
  assert.equal(layout.offset(1), 48);
  assert.equal(layout.totalHeight, 24000120);
  assert.equal(layout.trackHeight, 8000000);
  const offset = layout.offset(999998);
  const scroll = layout.scrollForOffset(offset, 48);
  assert.ok(Math.abs(layout.logicalScroll(scroll, 48) - offset) < .001);
  assert.equal(layout.indexAt(layout.logicalScroll(scroll, 48) + .01), 999998);
  assert.equal(layout.heights.size, 2);
  assert.ok(layout.tree.size < 60);
  const fixed = new LogRowLayout(10);
  assert.equal(fixed.measure(1, 240), false);
  assert.equal(fixed.totalHeight, 240);
});

test('large files index and retrieve distant lines without retaining file text', async () => {
  const reader = new LogFileReader();
  const block = Array.from({ length: 10000 }, (_, i) => `INFO record-${i} request processed ${'x'.repeat(80)}\n`).join('');
  const blob = file(block.repeat(12));
  const meta = await reader.open(blob);
  assert.ok(meta.size > 12 * 1024 * 1024);
  assert.equal(meta.lineCount, 120001);
  const stats = await reader.query({ keyword: 'record-9999 ' });
  assert.equal(stats.matches, 12);
  assert.deepEqual((await reader.rows(10, 2)).map(row => row.line), [110000, 120000]);
  assert.ok(!Object.values(reader).some(value => typeof value === 'string' && value.length > 5000));
});

test('log viewer and worker scripts are served in central and worker mode', async (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { ConfigStore } = require('../src/config-store');
  const { createApp } = require('./helpers/create-app');
  for (const mode of ['central', 'worker']) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-log-assets-'));
    const app = createApp({ mode, store: new ConfigStore(directory), listener: { client: null, async start() {}, async stop() {} } });
    t.after(async () => {
      app.terminal.close();
      app.workerBroker?.close();
      await app.workerClient?.stop();
      await new Promise(resolve => app.server.close(resolve));
      app.automation.close();
      fs.rmSync(directory, { recursive: true, force: true });
    });
    await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${app.server.address().port}`;
    for (const name of ['log-viewer.js', 'log-viewer-worker.js', 'log-viewer-layout.js', 'text-editor.js', 'text-workspace.js', 'text-search.js', 'text-analysis.js']) {
      const response = await fetch(`${base}/${name}`);
      assert.equal(response.status, 200);
      assert.match(response.headers.get('content-type'), /javascript/);
      assert.ok((await response.text()).length > 1000);
    }
    const response = await fetch(base);
    const html = await response.text();
    assert.match(html, /href="#logs"/);
    assert.match(html, /id="log-search"/);
    assert.match(html, /src="\/log-viewer.js"/);
  }
});
