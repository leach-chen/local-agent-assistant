'use strict';

function normalizeMarkdownDocument(input = {}) {
  const title = typeof input.title === 'string' ? input.title.trim() : '';
  const content = typeof input.content === 'string' ? input.content : '';
  if (!title || title.length > 120 || title.includes('\0')) {
    throw new Error('文档标题必填且不能超过 120 个字符');
  }
  if (content.length > 500_000 || content.includes('\0')) {
    throw new Error('Markdown 内容不能超过 500,000 个字符');
  }
  const categoryId = typeof input.categoryId === 'string' ? input.categoryId.trim() : '';
  if (categoryId.length > 128 || categoryId.includes('\0')) throw new Error('MD文档分类无效');
  return { title, content, categoryId };
}

module.exports = { normalizeMarkdownDocument };
