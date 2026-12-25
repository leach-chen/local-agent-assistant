'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { collectGeneratedOutputFiles, cleanGeneratedOutputText, collectGeneratedMarkdownDocuments } = require('../src/output-files');
const { AssistantGeneratedFileStore } = require('../src/assistant-generated-files');

test('generated output files are recent, bounded, and inside an allowed execution root', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-output-files-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const startedAt = Date.now();
  const markdownPath = path.join(directory, '交付说明.md');
  const pdfPath = path.join(directory, 'report.pdf');
  const ignoredPath = path.join(directory, 'ignored.bin');
  const mermaidPath = path.join(directory, 'flow.mmd');
  fs.writeFileSync(markdownPath, '# Done');
  fs.writeFileSync(pdfPath, '%PDF-test');
  fs.writeFileSync(ignoredPath, 'unknown');
  fs.writeFileSync(mermaidPath, 'graph TD\nA-->B');

  const files = collectGeneratedOutputFiles(`文件：\`${markdownPath}\`\n[预览](${pdfPath})\n\`${mermaidPath}\`\n${ignoredPath}`, {
    roots: [directory], sinceMs: startedAt,
  });
  assert.deepEqual(files.map((file) => file.filename), ['report.pdf', '交付说明.md', 'flow.mmd']);
  assert.equal(files.find((file) => file.filename === 'flow.mmd').mimeType, 'text/mermaid');
  assert.equal(files.every((file) => file.previewable), true);
  assert.deepEqual(collectGeneratedOutputFiles(`\`${markdownPath}\``, {
    roots: [directory], sinceMs: startedAt, excludedPaths: [markdownPath],
  }), []);
});

test('generated image paths are removed from assistant text for inline delivery', () => {
  const image = { path: 'D:\\workspace\\sunset-landscape.svg', mimeType: 'image/svg+xml' };
  const text = cleanGeneratedOutputText(`已生成图片。\n\n文件路径： SVG ${image.path}\n[打开图片](${image.path})`, [image]);
  assert.equal(text, '已生成图片。\n\n打开图片');
});

test('generated file registration persists metadata without copying or deleting the original', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-generated-store-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, 'result.json');
  fs.writeFileSync(filePath, '{"ok":true}');
  const chatId = 'assistant-chat-12345678';
  const store = new AssistantGeneratedFileStore(directory);
  const registered = store.register(chatId, {
    path: filePath, mimeType: 'application/json', size: fs.statSync(filePath).size,
  });
  assert.equal(registered.path, fs.realpathSync(filePath));
  assert.equal(registered.previewable, true);
  const reopened = new AssistantGeneratedFileStore(directory);
  assert.equal(reopened.read(registered.id, chatId).filename, 'result.json');
  assert.equal(reopened.read(registered.id, 'assistant-chat-87654321'), null);
  assert.equal(reopened.removeChat(chatId), 1);
  assert.equal(fs.existsSync(filePath), true);
});

test('markdown documents are registered as virtual generated files and resolved when opened', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-agent-assistant-generated-markdown-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const chatId = 'assistant-chat-12345678';
  const document = {
    id: '96012155-cf8f-41a4-9a9e-09c2d2afda91',
    title: '流程图',
    content: '# 流程\n\n```mermaid\ngraph TD\nA-->B\n```',
    updatedAt: new Date().toISOString(),
  };
  const documents = new Map([[document.id, document]]);
  const getMarkdownDocument = (id) => documents.get(id) || null;
  assert.deepEqual(
    collectGeneratedMarkdownDocuments(`已创建文档 ${document.id}`, getMarkdownDocument),
    [document],
  );
  const store = new AssistantGeneratedFileStore(directory, { getMarkdownDocument });
  const registered = store.registerMarkdownDocument(chatId, document);
  assert.equal(registered.sourceType, 'markdown-document');
  assert.equal(registered.path, '本地文档库 / 流程图.md');
  assert.equal(store.read(registered.id, chatId).content, document.content);

  documents.set(document.id, { ...document, content: '# 已更新' });
  const reopened = new AssistantGeneratedFileStore(directory, { getMarkdownDocument });
  assert.equal(reopened.read(registered.id, chatId).content, '# 已更新');
  documents.delete(document.id);
  assert.equal(reopened.read(registered.id, chatId), null);
});
