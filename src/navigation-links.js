'use strict';

function normalizeNavigationLink(candidate) {
  const name = typeof candidate?.name === 'string' ? candidate.name.trim() : '';
  const description = typeof candidate?.description === 'string' ? candidate.description.trim() : '';
  const category = typeof candidate?.category === 'string' ? candidate.category.trim() : '';
  const categoryId = typeof candidate?.categoryId === 'string' ? candidate.categoryId.trim() : '';
  const urlText = typeof candidate?.url === 'string' ? candidate.url.trim() : '';
  if (!name || name.length > 120 || name.includes('\0')) throw new Error('导航名称必填且不能超过 120 个字符');
  if (description.length > 2000 || description.includes('\0')) throw new Error('导航说明不能超过 2000 个字符');
  if (category.length > 170 || category.includes('\0') || category.split('/').some((part) => part.trim().length > 80)) {
    throw new Error('导航分类名称不能超过 80 个字符，完整路径不能超过 170 个字符');
  }
  if (categoryId.length > 128 || categoryId.includes('\0')) throw new Error('导航分类 ID 无效');
  if (!urlText || urlText.length > 4096 || urlText.includes('\0')) throw new Error('请填写有效的网址（最多 4096 个字符）');
  let url;
  try { url = new URL(urlText); } catch { throw new Error('网址格式无效，请包含 http:// 或 https://'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('导航网址仅支持 HTTP/HTTPS，不能包含账号或密码');
  }
  return {
    name,
    url: url.toString(),
    description,
    category,
    ...(candidate && Object.prototype.hasOwnProperty.call(candidate, 'categoryId') ? { categoryId } : {}),
  };
}

module.exports = { normalizeNavigationLink };
