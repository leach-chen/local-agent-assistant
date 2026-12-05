'use strict';

function agentErrorMessage(value, depth = 0) {
  if (depth > 5 || value == null) return '';
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return '';
    if (/^[{[]/.test(text)) {
      try { return agentErrorMessage(JSON.parse(text), depth + 1); } catch {}
    }
    return text.replace(/\u001b\[[0-9;]*m/g, '')
      .replace(/Bearer\s+[^\s"']+/ig, 'Bearer [已隐藏]')
      .replace(/(["']?(?:api[-_]?key|token|secret|password|authorization)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/ig, '$1[已隐藏]')
      .replace(/(https?:\/\/)[^\s/@]+@/ig, '$1[已隐藏]@').slice(0, 1500);
  }
  if (typeof value !== 'object' || Array.isArray(value)) return '';
  for (const candidate of [value.message, value.data?.message, value.error, value.cause]) {
    const message = agentErrorMessage(candidate, depth + 1); if (message) return message;
  }
  return typeof value.name === 'string' ? agentErrorMessage(value.name, depth + 1) : '';
}

function explainAgentError(message) {
  if (/not available in your (?:country|region)|not supported in your (?:country|region)/i.test(message)) {
    return '当前所选模型在所在地区不可用，请在“智能体配置”中切换模型。';
  }
  return message;
}

module.exports = { agentErrorMessage, explainAgentError };
