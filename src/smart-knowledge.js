'use strict';

function requiredText(value, label, maxLength) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > maxLength || text.includes('\0')) throw new Error(`${label}必填且不能超过 ${maxLength} 个字符`);
  return text;
}

function optionalText(value, label, maxLength) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text.length > maxLength || text.includes('\0')) throw new Error(`${label}不能超过 ${maxLength} 个字符`);
  return text;
}

function normalizeTags(value) {
  if (value === undefined || value === null || value === '') return [];
  const tags = Array.isArray(value) ? value : String(value).split(/[,，\n]/);
  const normalized = [...new Set(tags.map((tag) => String(tag).trim()).filter(Boolean))];
  if (normalized.length > 20 || normalized.some((tag) => tag.length > 40 || tag.includes('\0'))) {
    throw new Error('标签最多 20 个，每个标签不能超过 40 个字符');
  }
  return normalized;
}

function normalizeSmartFavorite(input) {
  return {
    title: optionalText(input.title, '收藏标题', 200),
    content: requiredText(input.content, '收藏内容', 20000),
    description: optionalText(input.description, '收藏说明', 2000),
    tags: normalizeTags(input.tags),
  };
}

function normalizeSmartExperience(input) {
  return {
    title: requiredText(input.title, '经验标题', 200),
    problem: requiredText(input.problem, '问题描述', 10000),
    cause: optionalText(input.cause, '原因分析', 10000),
    solution: requiredText(input.solution, '解决方案', 20000),
    tags: normalizeTags(input.tags),
  };
}

function searchItems(items, query, fields, limit = 100) {
  const text = String(query || '').trim().toLocaleLowerCase();
  const terms = [];
  for (const match of text.matchAll(/[\p{Script=Han}]+|[a-z\d_]+/gu)) {
    const token = match[0];
    if (/^[\p{Script=Han}]+$/u.test(token)) {
      if (token.length === 1) terms.push(token);
      else for (let index = 0; index < token.length - 1; index += 1) terms.push(token.slice(index, index + 2));
    } else {
      terms.push(token);
    }
  }
  if (!terms.length) return items.slice(0, limit);
  return items.map((item, index) => {
    const haystack = fields.map((field) => Array.isArray(item[field]) ? item[field].join(' ') : item[field] || '').join(' ').toLocaleLowerCase();
    const score = terms.reduce((total, term) => total + (haystack.includes(term) ? 1 : 0), 0);
    return { item, index, score };
  }).filter(({ score }) => score > 0)
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .slice(0, limit)
    .map(({ item }) => item);
}

module.exports = { normalizeSmartFavorite, normalizeSmartExperience, searchItems };
