'use strict';

// Shared by the workbench and the product guide. MCP describes support, not runtime permissions.
const ASSISTANT_COMMANDS = [
  { icon: '⚙', title: '智能配置', detail: '配置模型、机器人和智能体', href: '#console', tool: 'console', group: '助手管理', shortcut: 'C' },
  { icon: '◇', title: '智能体配置', detail: '创建智能体与协作编排', href: '#assistant-agents', tool: 'assistant-agents', group: '助手管理', shortcut: 'A' },
  { icon: '⌘', title: '本地控制', detail: '在当前页面打开本地控制', href: '#automation', tool: 'automation', group: '任务与自动化', shortcut: 'L', mcp: '创建本地规则与工作流' },
  { icon: '◷', title: '定时任务', detail: '管理定时提醒、规则和工作流', href: '#schedules', tool: 'schedules', group: '任务与自动化', shortcut: '' },
  { icon: 'M↓', title: 'MD文档', detail: '在当前页面打开 Markdown 文档工具', href: '#markdown', tool: 'markdown', group: '文档与知识', shortcut: 'M', mcp: '管理文档与 AI 创作' },
  { icon: '≡', title: '文本工具', detail: '在当前页面打开文本工具和日志分析', href: '#logs', tool: 'logs', group: '文档与知识', shortcut: 'T', mcp: '在文本分析会话中检索日志和代码' },
  { icon: '⌕', title: '知识记忆', detail: '管理开发规则与项目经验', href: '#development-knowledge', tool: 'development-knowledge', group: '文档与知识', shortcut: 'K', mcp: '在助手会话中保存项目记忆' },
  { icon: '⌖', title: '网址导航', detail: '在当前页面管理网址导航', href: '#navigation', tool: 'navigation', group: '文档与知识', shortcut: 'G', mcp: '管理和打开网址' },
  { icon: '☆', title: '用户收藏', detail: '在当前页面查看收藏内容', href: '#favorites', tool: 'favorites', group: '文档与知识', shortcut: 'U', mcp: '检索和管理收藏' },
  { icon: '▤', title: '问题沉淀', detail: '在当前页面查看经验和问题记录', href: '#experiences', tool: 'experiences', group: '文档与知识', shortcut: 'E', mcp: '检索和记录问题' },
  { icon: '▥', title: '需求看板', detail: '跨会话跟踪当前项目的需求、测试与交付', tool: 'issues', group: '项目与文件', shortcut: 'B', mcp: '读取当前项目的需求看板' },
  { icon: '⑂', title: 'Git 改动', detail: '审查差异、查看历史及恢复检查点', tool: 'git', projectAction: true, group: '项目与文件', shortcut: 'V' },
  { icon: '▷', title: '项目预览', detail: '打开本地 HTML 或开发服务', tool: 'preview', projectAction: true, group: '项目与文件', shortcut: 'P' },
  { icon: '>_', title: '本机终端', detail: '在当前页面打开本机终端', href: '#terminal', tool: 'terminal', group: '项目与文件', shortcut: 'R' },
  { icon: '▱', title: '本机目录', detail: '在当前页面打开本机目录', href: '#file-browser', tool: 'file-browser', group: '项目与文件', shortcut: 'F' },
  { icon: '↗', title: '网络请求', detail: '在当前页面调试接口响应', href: '#network', tool: 'network', group: '网络与设备', shortcut: 'N', mcp: '管理和执行已保存的请求' },
  { icon: '⇄', title: '代理抓包', detail: '调试本机或手机的 HTTP 请求和 HTTPS 连接', href: '#proxy-capture', tool: 'proxy-capture', group: '网络与设备', shortcut: 'X' },
  { icon: '▤', title: 'Android日志', detail: '实时查看 adb logcat 并过滤应用日志', href: '#android-logcat', tool: 'android-logcat', group: '网络与设备', shortcut: 'A' },
  { icon: '▣', title: '手机投屏', detail: '选择 Android 设备并在工作台内查看画面', href: '#android-mirroring', tool: 'android-mirroring', group: '网络与设备', shortcut: 'S' },
  { icon: '{ }', title: 'JSON格式化', detail: '在当前页面格式化 JSON 内容', href: '#json', tool: 'json', group: '实用工具', shortcut: 'J' },
  { icon: '▦', title: '二维码生成', detail: '在当前页面生成并预览二维码', href: '#qrcode', tool: 'qrcode', group: '实用工具', shortcut: 'Q' },
  { icon: '◷', title: '时间戳转换', detail: '在当前页面转换时间戳', href: '#timestamp', tool: 'timestamp', group: '实用工具', shortcut: 'D' },
];

if (typeof module !== 'undefined') module.exports = ASSISTANT_COMMANDS;
