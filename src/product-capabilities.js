'use strict';

const commands = require('../web/tool-catalog');
const displayNames = { markdown: 'MD 文档', logs: '文本工具与日志分析', json: 'JSON 格式化', 'android-logcat': 'Android 日志' };
const WORKBENCH_TOOL_CATALOG = Object.freeze(commands.filter(item => item.group !== '助手管理').map(item => ({
  id: item.tool, name: displayNames[item.tool] || item.title, category: item.group,
  assistantLinked: item.tool !== 'timestamp', multiScreen: true, mcp: Boolean(item.mcp),
})));

function formatWorkbenchToolExamples(catalog = WORKBENCH_TOOL_CATALOG) {
  const names = catalog.map((tool) => tool.name).filter(Boolean);
  return names.length ? `${names.join('、')}等工具` : '智能工具箱中的各类工具';
}

module.exports = { WORKBENCH_TOOL_CATALOG, formatWorkbenchToolExamples };
