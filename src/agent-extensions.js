'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const MAX_SKILLS = 30;
const MAX_SELECTED_SKILLS = 10;
const MAX_SKILL_BYTES = 256 * 1024;
const MAX_CUSTOM_MCPS = 20;
const MCP_TYPES = new Set(['stdio', 'http', 'sse']);
const RESTRICTED_MCP_HEADERS = new Set(['connection', 'content-length', 'host', 'transfer-encoding']);

function cleanText(value, label, maxLength, { required = true } = {}) {
  const text = typeof value === 'string' ? value.trim() : '';
  if ((required && !text) || text.length > maxLength || text.includes('\0')) {
    throw new Error(`${label}${required ? '必填且' : ''}不能超过 ${maxLength} 个字符`);
  }
  return text;
}

function normalizeSkillPath(value) {
  const input = cleanText(value, 'Skill 路径', 2048);
  const expanded = input === '~'
    ? os.homedir()
    : input.startsWith(`~${path.sep}`) ? path.join(os.homedir(), input.slice(2)) : input;
  let resolved = path.resolve(expanded);
  let stat;
  try { stat = fs.statSync(resolved); } catch { throw new Error('Skill 路径不存在或无法访问'); }
  if (stat.isDirectory()) {
    resolved = path.join(resolved, 'SKILL.md');
    try { stat = fs.statSync(resolved); } catch { throw new Error('Skill 目录中没有 SKILL.md'); }
  }
  if (!stat.isFile() || path.basename(resolved) !== 'SKILL.md') throw new Error('Skill 路径必须指向 SKILL.md 或其所在目录');
  if (stat.size > MAX_SKILL_BYTES) throw new Error('单个 SKILL.md 不能超过 256 KB');
  return fs.realpathSync(resolved);
}

function normalizeCustomSkills(value) {
  if (!Array.isArray(value) || value.length > MAX_SKILLS) throw new Error(`Skill 配置最多 ${MAX_SKILLS} 项`);
  const ids = new Set();
  const paths = new Set();
  return value.map((item) => {
    if (!item || typeof item !== 'object') throw new Error('Skill 配置格式无效');
    const id = /^[A-Za-z0-9_-]{8,80}$/.test(item.id || '') ? item.id : randomUUID();
    const name = cleanText(item.name, 'Skill 名称', 80);
    const description = cleanText(item.description, 'Skill 说明', 500, { required: false });
    const skillPath = normalizeSkillPath(item.path);
    if (ids.has(id) || paths.has(skillPath)) throw new Error('Skill 标识或路径不能重复');
    ids.add(id);
    paths.add(skillPath);
    return { id, name, description, path: skillPath };
  });
}

function normalizeEnv(value, previous = {}) {
  if (value === undefined) return { ...previous };
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('MCP 环境变量必须是 JSON 对象');
  const entries = Object.entries(value);
  if (entries.length > 40) throw new Error('单个 MCP 最多配置 40 个环境变量');
  const env = {};
  for (const [key, rawValue] of entries) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(key)) throw new Error(`MCP 环境变量名无效：${key}`);
    if (typeof rawValue !== 'string' || rawValue.length > 8192 || rawValue.includes('\0')) {
      throw new Error(`MCP 环境变量 ${key} 的值无效或过长`);
    }
    env[key] = rawValue || previous[key] || '';
  }
  return env;
}

function normalizeMcpUrl(value) {
  const text = cleanText(value, 'MCP URL', 4096);
  let url;
  try { url = new URL(text); } catch { throw new Error('MCP URL 格式无效'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) {
    throw new Error('MCP URL 仅支持 HTTP/HTTPS，不能包含账号、密码或片段');
  }
  return url.toString();
}

function normalizeHeaders(value, previous = {}) {
  if (value === undefined) return { ...previous };
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('MCP 请求头必须是 JSON 对象');
  const entries = Object.entries(value);
  if (entries.length > 40) throw new Error('单个 MCP 最多配置 40 个请求头');
  const headers = {};
  for (const [key, rawValue] of entries) {
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/.test(key) || RESTRICTED_MCP_HEADERS.has(key.toLowerCase())) {
      throw new Error(`MCP 请求头名称无效或不允许：${key}`);
    }
    if (typeof rawValue !== 'string' || rawValue.length > 16 * 1024 || /[\r\n\0]/.test(rawValue)) {
      throw new Error(`MCP 请求头 ${key} 的值无效或过长`);
    }
    const previousKey = Object.keys(previous).find((candidate) => candidate.toLowerCase() === key.toLowerCase());
    headers[key] = rawValue || (previousKey ? previous[previousKey] : '') || '';
  }
  return headers;
}

function normalizeCustomMcps(value, previous = [], builtinIds = new Set()) {
  if (!Array.isArray(value) || value.length > MAX_CUSTOM_MCPS) throw new Error(`自定义 MCP 最多 ${MAX_CUSTOM_MCPS} 项`);
  const ids = new Set();
  return value.map((item) => {
    if (!item || typeof item !== 'object') throw new Error('自定义 MCP 配置格式无效');
    const fallbackId = `custom_${randomUUID().replace(/-/g, '_')}`;
    const id = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : fallbackId;
    if (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(id) || builtinIds.has(id) || ids.has(id)) {
      throw new Error(`MCP 标识无效或重复：${id}`);
    }
    ids.add(id);
    const name = cleanText(item.name, 'MCP 名称', 80);
    const existing = previous.find((entry) => entry.id === id);
    const type = item.type === undefined ? 'stdio' : String(item.type);
    if (!MCP_TYPES.has(type)) throw new Error('MCP 接入类型无效');
    if (type === 'stdio') {
      const command = cleanText(item.command, 'MCP 命令', 2048);
      if (!Array.isArray(item.args) || item.args.length > 40
        || item.args.some((arg) => typeof arg !== 'string' || arg.length > 2048 || arg.includes('\0'))) {
        throw new Error('MCP 参数最多 40 项，每项不能超过 2048 个字符');
      }
      return {
        id, name, type, command, args: [...item.args],
        env: normalizeEnv(item.env, existing?.env || {}), enabled: item.enabled === true,
      };
    }
    return {
      id, name, type, url: normalizeMcpUrl(item.url),
      headers: normalizeHeaders(item.headers, existing?.headers || {}), enabled: item.enabled === true,
    };
  });
}

function publicCustomMcps(value = []) {
  return value.map((item) => {
    const type = item.type || 'stdio';
    if (type === 'stdio') {
      return {
        ...item,
        type,
        env: Object.fromEntries(Object.keys(item.env || {}).map((key) => [key, ''])),
        envConfiguredKeys: Object.keys(item.env || {}).filter((key) => Boolean(item.env[key])),
      };
    }
    return {
      ...item,
      type,
      headers: Object.fromEntries(Object.keys(item.headers || {}).map((key) => [key, ''])),
      headerConfiguredKeys: Object.keys(item.headers || {}).filter((key) => Boolean(item.headers[key])),
    };
  });
}

function loadSelectedSkills(configuredSkills = [], selectedIds = []) {
  if (!Array.isArray(selectedIds) || selectedIds.length > MAX_SELECTED_SKILLS
    || selectedIds.some((id) => typeof id !== 'string')) {
    throw new Error(`每个会话最多选择 ${MAX_SELECTED_SKILLS} 个 Skill`);
  }
  const selected = [...new Set(selectedIds)];
  const directories = [];
  const byId = new Map(configuredSkills.map((skill) => [skill.id, skill]));
  const sections = selected.map((id) => {
    const skill = byId.get(id);
    if (!skill) throw new Error('所选 Skill 已被删除，请重新选择');
    const skillPath = normalizeSkillPath(skill.path);
    directories.push(path.dirname(skillPath));
    const content = fs.readFileSync(skillPath, 'utf8');
    return [
      `Skill：${skill.name}`,
      `Skill 文件：${skillPath}`,
      `Skill 根目录：${path.dirname(skillPath)}`,
      skill.description ? `用途：${skill.description}` : '',
      '<skill_instructions>',
      content,
      '</skill_instructions>',
    ].filter(Boolean).join('\n');
  });
  const instructions = sections.length
    ? `当前网页会话明确选择了以下本机 Skill。按各 Skill 的说明完成任务；Skill 中引用的相对文件位于对应 Skill 根目录。使用完整路径访问配套资源，保留项目工作目录，勿修改 Skill 本身。\n\n${sections.join('\n\n')}`
    : '';
  return { instructions, directories };
}

function loadSelectedSkillInstructions(configuredSkills, selectedIds) {
  return loadSelectedSkills(configuredSkills, selectedIds).instructions;
}

module.exports = {
  MAX_SELECTED_SKILLS,
  normalizeCustomMcps,
  normalizeCustomSkills,
  publicCustomMcps,
  loadSelectedSkillInstructions,
  loadSelectedSkills,
};
