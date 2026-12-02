'use strict';

const QRCode = require('qrcode');

function normalizeQrCodeContent(value) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('请输入要生成二维码的内容');
  if (value.includes('\0')) throw new Error('二维码内容包含无效字符');
  if (Buffer.byteLength(value, 'utf8') > 2000) throw new Error('二维码内容不能超过 2,000 字节');
  return value;
}

function normalizeQrCodeItem(value = {}) {
  const title = typeof value.title === 'string' ? value.title.trim() : '';
  const content = typeof value.content === 'string' ? value.content : '';
  if (!title || title.length > 120 || title.includes('\0')) {
    throw new Error('二维码标题必填且不能超过 120 个字符');
  }
  if (content.includes('\0')) throw new Error('二维码内容包含无效字符');
  if (Buffer.byteLength(content, 'utf8') > 2000) throw new Error('二维码内容不能超过 2,000 字节');
  return { title, content };
}

async function generateQrCodeDataUrl(value) {
  const content = normalizeQrCodeContent(value);
  return QRCode.toDataURL(content, {
    type: 'image/png',
    width: 640,
    margin: 2,
    errorCorrectionLevel: 'M',
    color: { dark: '#182628', light: '#ffffff' },
  });
}

module.exports = { normalizeQrCodeContent, normalizeQrCodeItem, generateQrCodeDataUrl };
