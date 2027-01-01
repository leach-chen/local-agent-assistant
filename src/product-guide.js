'use strict';

const fs = require('node:fs');
const path = require('node:path');
const PRODUCT_GUIDE_PATH = path.join(__dirname, '..', 'README.md');
let PRODUCT_GUIDE_TEXT = '';
try { PRODUCT_GUIDE_TEXT = fs.readFileSync(PRODUCT_GUIDE_PATH, 'utf8'); } catch {}

const PRODUCT_SUMMARY_LIMIT = 6000;

function buildProductSummary() {
  if (!PRODUCT_GUIDE_TEXT) return '';
  const installStart = PRODUCT_GUIDE_TEXT.indexOf('\n## 安装方式');
  const installEnd = installStart >= 0 ? PRODUCT_GUIDE_TEXT.indexOf('\n## ', installStart + 1) : -1;
  const installGuide = installStart >= 0
    ? PRODUCT_GUIDE_TEXT.slice(installStart, installEnd >= 0 ? installEnd : undefined).trim()
    : '';
  const coreBudget = installGuide ? PRODUCT_SUMMARY_LIMIT - installGuide.length - 8 : PRODUCT_SUMMARY_LIMIT;
  const coreGuide = PRODUCT_GUIDE_TEXT.slice(0, Math.max(0, coreBudget)).trimEnd();
  return installGuide ? `${coreGuide}\n\n${installGuide}` : coreGuide;
}

const PRODUCT_SUMMARY = buildProductSummary();

function readProductGuide({ startLine = 1, count = 80 } = {}) {
  if (!Number.isSafeInteger(startLine) || startLine < 1 || !Number.isSafeInteger(count) || count < 1 || count > 120) throw new Error('产品说明读取范围无效，每次最多 120 行');
  if (!PRODUCT_GUIDE_TEXT) throw new Error('随程序提供的产品说明不可用');
  const rows = PRODUCT_GUIDE_TEXT.split(/\r?\n/); const lines = []; let characters = 0;
  for (let index = startLine - 1; index < Math.min(rows.length, startLine - 1 + count) && characters < 12000; index++) {
    const text = rows[index].slice(0, 12000 - characters);
    lines.push({ line: index + 1, text }); characters += text.length + 1;
  }
  return { name: '沉浸式AI工作台产品说明', totalLines: rows.length, lines, limited: startLine > 1 || lines.length < rows.length };
}

function isProductQuestion(text) {
  const question = String(text || '').replace(/沉浸式\s*AI\s*工作台|本地智能助手/gi, '本软件');
  return /(?:你|机器人|助手|本项目|这个项目|本软件|这个软件).{0,12}(?:是谁|是什么|能做|会做|可以做|支持什么|有什么功能|哪些功能|什么能力|哪些能力|具备.{0,5}能力)|(?:介绍|了解).{0,8}(?:你自己|本软件|这个软件)|(?:本软件|local-agent(?:-assistant)?).{0,20}(?:安装|启动|升级|使用|模式)|(?:怎么|如何).{0,12}(?:安装|启动|升级).{0,12}(?:助手|本软件|local-agent)/i.test(question);
}

module.exports = { PRODUCT_GUIDE_PATH, PRODUCT_GUIDE_TEXT, PRODUCT_SUMMARY, readProductGuide, isProductQuestion };
