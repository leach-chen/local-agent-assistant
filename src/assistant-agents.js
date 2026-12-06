'use strict';

const { createHash } = require('node:crypto');

const ENGINES = ['inherit', 'claude', 'codex', 'opencode', 'tddc', 'api'];
const TEMPLATES = [
  { name: '开发助手', description: '实现需求、修复问题并验证相关改动', engine: 'inherit', accessMode: 'standard', instructions: '根据用户需求和项目约定定位相关代码，完成必要修改，执行与本次改动相关的检查。交付时说明改动、实际验证结果和待解决问题。' },
  { name: '代码审查助手', description: '检查代码改动中的逻辑、兼容性和测试遗漏', engine: 'codex', accessMode: 'read-only', instructions: '审查用户指定的代码或当前项目改动。按影响程度报告真实问题，写出文件位置、触发条件及建议。核对实际代码后再下结论。' },
  { name: '日志排查助手', description: '结合日志和项目资料定位故障原因', engine: 'inherit', accessMode: 'standard', instructions: '根据用户提供的日志、项目代码和本地知识库梳理故障过程。明确区分证据、推断和待验证事项，给出可执行的验证及修复建议。' },
];

function invalid(message) {
  return Object.assign(new Error(message), { statusCode: 400 });
}

function idList(value, allowed, label, nullable = false) {
  if (nullable && value == null) return null;
  if (!Array.isArray(value) || value.length > 30 || value.some(id => typeof id !== 'string' || !allowed.has(id))) {
    throw invalid(`${label}已变化，请重新选择`);
  }
  return [...new Set(value)];
}

function agentResources(settings) {
  const tools = [
    ...((settings.enabledMcps || []).includes('dingrobot') ? [{ id: 'dingrobot', name: '项目与本地工具' }] : []),
    ...((settings.enabledMcps || []).includes('playwright') ? [{ id: 'playwright', name: '浏览器' }] : []),
    ...(settings.customMcps || []).filter(tool => tool.enabled).map(({ id, name }) => ({ id, name })),
  ];
  return {
    tools,
    skills: (settings.customSkills || []).map(({ id, name, description }) => ({ id, name, description })),
    globalEngine: settings.agentMode === 'api' ? 'api' : settings.agent,
  };
}

function normalizeAssistantAgent(input, store) {
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  const description = typeof input.description === 'string' ? input.description.trim() : '';
  if (!name || name.length > 80 || /[\u0000-\u001f]/u.test(name) || description.length > 1000) throw invalid('请填写有效的名称和说明');
  const kind = input.kind || 'agent';
  const groupId = typeof input.groupId === 'string' ? input.groupId.trim() : '';
  if (groupId && !store.listAssistantAgentGroups().some(group => group.id === groupId)) throw invalid('所选分组不存在，请重新选择');
  const common = { name, description, kind, groupId, enabled: input.enabled !== false };
  const current = input.id ? store.getAssistantAgent(input.id) : null;
  const existingKind = current?.kind || input.kind || 'agent';
  if (existingKind === 'orchestration') {
    if (input.mode === 'autonomous' || current?.mode === 'autonomous') {
      const members = idList(input.members, new Set(store.listAssistantAgents().filter(agent => agent.kind === 'agent' && agent.enabled).map(agent => agent.id)), '参与角色');
      if (members.length < 2 || members.length > 10) throw invalid('自主协作至少需要选择 2 个已启用的智能体，最多 10 个');
      const instructions = typeof input.instructions === 'string' ? input.instructions.trim() : '';
      const maxTurns = Number(input.maxTurns ?? 8);
      if (instructions.length > 4000 || !Number.isInteger(maxTurns) || maxTurns < 1 || maxTurns > 20) throw invalid('协作要求或最大轮数无效');
      return { ...common, kind: existingKind, mode: 'autonomous', members, instructions, maxTurns };
    }
    if (!Array.isArray(input.steps) || input.steps.length < 1 || input.steps.length > 10) throw invalid('协作编排需要 1 到 10 个步骤');
    const steps = input.steps.map(step => {
      const agent = store.getAssistantAgent(step?.agentId);
      if (!agent || agent.kind !== 'agent' || !agent.enabled) throw invalid('步骤中的智能体不存在或已停用');
      const prompt = typeof step.prompt === 'string' ? step.prompt.trim() : '';
      if (!prompt || prompt.length > 4000) throw invalid('请填写每一步的任务，最多 4000 字');
      return { agentId: agent.id, prompt };
    });
    return { ...common, kind: existingKind, steps };
  }
  if (existingKind !== 'agent') throw invalid('智能体类型无效');
  const engine = input.engine || 'inherit';
  const model = typeof input.model === 'string' ? input.model.trim() : '';
  const instructions = typeof input.instructions === 'string' ? input.instructions.trim() : '';
  const accessMode = input.accessMode || 'standard';
  if (!ENGINES.includes(engine) || model.length > 200 || instructions.length > 12000 || !['standard', 'read-only'].includes(accessMode)) throw invalid('智能体执行配置无效');
  const resources = agentResources(store.getSettings());
  const resolvedEngine = engine === 'inherit' ? resources.globalEngine : engine;
  if (accessMode === 'read-only' && !['codex', 'claude', 'api'].includes(resolvedEngine)) throw invalid('当前执行引擎不支持只读模式，请选择 Codex、Claude Code 或模型 API');
  return {
    ...common, kind: existingKind, engine, model, instructions, accessMode,
    skillIds: idList(input.skillIds || [], new Set(resources.skills.map(item => item.id)), 'Skill'),
    toolIds: idList(input.toolIds, new Set(resources.tools.map(item => item.id)), '工具', true),
  };
}

function applyAssistantAgent(settings, profile) {
  const effective = { ...settings };
  if (profile.engine !== 'inherit') {
    effective.agentMode = profile.engine === 'api' ? 'api' : 'local';
    if (profile.engine !== 'api') effective.agent = profile.engine;
  }
  if (profile.model) {
    if (effective.agentMode === 'api') effective.apiModel = profile.model;
    else effective.model = profile.model;
  } else if (profile.engine !== 'inherit' && effective.agent !== settings.agent) effective.model = '';
  if (effective.agentMode === 'api' && (!effective.apiKey || !effective.apiBaseUrl || !effective.apiModel)) throw invalid('请先在智能配置中完成模型 API 接入，或选择其他执行引擎');
  if (profile.toolIds !== null) {
    effective.enabledMcps = (settings.enabledMcps || []).filter(id => profile.toolIds.includes(id));
    effective.customMcps = (settings.customMcps || []).filter(tool => profile.toolIds.includes(tool.id));
  }
  effective.assistantAgentInstructions = [settings.assistantAgentInstructions, `当前智能体：${profile.name}\n${profile.instructions}`].filter(Boolean).join('\n\n');
  effective.assistantReadOnly = profile.accessMode === 'read-only';
  if (effective.assistantReadOnly) {
    if (effective.agentMode !== 'api' && !['codex', 'claude'].includes(effective.agent)) throw invalid('此执行引擎不支持只读角色，请选择 Codex、Claude Code 或模型 API');
    effective.enabledMcps = [];
    effective.customMcps = [];
  }
  return effective;
}

function resolveAssistantTarget(store, target = '', settings = store.getSettings(), project = null) {
  if (!target) return null;
  if (typeof target !== 'string' || target.length > 80) throw invalid('智能体选择无效');
  const selected = store.getAssistantAgent(target);
  if (!selected || !selected.enabled) throw invalid('所选智能体或编排不存在或已停用，请重新选择');
  const definitions = selected.kind === 'orchestration'
    ? selected.mode === 'autonomous'
      ? selected.members.map(agentId => ({ agentId, prompt: '' }))
      : selected.steps
    : [{ agentId: selected.id, prompt: '' }];
  const steps = definitions.map(step => {
    const profile = store.getAssistantAgent(step.agentId);
    if (!profile || !profile.enabled || profile.kind !== 'agent') throw invalid('编排中的智能体不存在或已停用，请编辑编排');
    return { profile, prompt: step.prompt, settings: applyAssistantAgent(settings, profile) };
  });
  const signature = createHash('sha256').update(JSON.stringify({ selected, profiles: steps.map(step => step.profile) })).digest('hex').slice(0, 16);
  return { id: selected.id, name: selected.name, kind: selected.kind, mode: selected.mode || 'sequential', instructions: selected.instructions || '', maxTurns: selected.maxTurns || 8, revision: selected.revision, signature, steps };
}

function publicAssistantTarget(target) {
  if (!target) return null;
  return { id: target.id, name: target.name, kind: target.kind, mode: target.mode,
    steps: target.steps.map(step => ({ id: step.profile.id, name: step.profile.name, revision: step.profile.revision })) };
}

module.exports = { TEMPLATES, agentResources, normalizeAssistantAgent, resolveAssistantTarget, publicAssistantTarget };
