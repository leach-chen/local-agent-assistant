'use strict';

const autoById = (id) => document.getElementById(id);
const agentLabels = new Map();
const CUSTOM_MODEL = '__custom__';
let modelOptionsRequestId = 0;
let automationData = { mode: 'worker', settings: {}, rules: [], workflows: [], agents: [], assistantTargets: [] };
let sessionTargets = { groups: [], users: [] };
let agentConfigDirty = false;
let agentConfigSaving = false;
let agentConfigRestoring = false;
const API_DEFAULT_URLS = { openai: 'https://api.openai.com/v1', anthropic: 'https://api.anthropic.com/v1' };
const SUPPORTED_AGENT_LABELS = ['Codex', 'Claude Code', 'OpenCode', 'TDDC'];

async function automationRequest(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: { 'content-type': 'application/json', ...(options.headers || {}) },
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `请求失败 (${response.status})`);
  return data;
}

function setFormMessage(id, text, error = false) {
  const node = autoById(id);
  node.textContent = text;
  node.className = `form-message${error ? ' error-text' : text ? ' success' : ''}`;
}

function renderAgentSaveState() {
  const actions = autoById('agent-config-actions');
  if (!actions) return;
  const state = agentConfigRestoring ? 'restoring' : agentConfigSaving ? 'saving' : agentConfigDirty ? 'dirty' : 'saved';
  const busy = agentConfigSaving || agentConfigRestoring;
  actions.dataset.state = state;
  autoById('agent-save-title').textContent = state === 'restoring' ? '正在恢复已保存配置' : state === 'saving'
    ? '正在保存配置'
    : state === 'dirty' ? '有未保存的修改' : '配置已保存';
  autoById('agent-save-detail').textContent = state === 'restoring' ? '正在读取已保存的设置，不会提交当前修改' : state === 'saving'
    ? '正在校验并应用全部设置'
    : state === 'dirty' ? '保存后将应用到后续请求' : '修改后可在此统一提交';
  autoById('save-agent-config').disabled = busy || !agentConfigDirty;
  autoById('save-agent-config').textContent = agentConfigSaving ? '保存中…' : '保存配置';
  autoById('discard-agent-config').disabled = busy || !agentConfigDirty;
  autoById('discard-agent-config').textContent = agentConfigRestoring ? '正在恢复…' : '放弃修改';
}

function setAgentConfigDirty(dirty) {
  agentConfigDirty = dirty;
  if (dirty) setFormMessage('agent-config-message', '');
  renderAgentSaveState();
}

function setAgentConfigSaving(saving) {
  agentConfigSaving = saving;
  renderAgentSaveState();
}

function handleAgentConfigEdit(event) {
  if (event.target.closest('.session-reset-controls')) return;
  setAgentConfigDirty(true);
}

const localCapabilities = {'system.info':'本机环境信息','system.resources':'CPU 与内存概况','android.devices':'Android 设备列表','git.status':'项目 Git 概况（只读）','git.log':'最近 10 条提交','git.diff':'Git 改动统计'};
autoById('rule-capability').replaceChildren(...Object.entries(localCapabilities).map(([id,label])=>new Option(label,id)));
function localSummary(a) { return localCapabilities[a.capability]+(a.directory ? ' · '+a.directory : ''); }

function actionLabel(action) {
  if (action.type === 'local') return '本地能力：'+localSummary(action);
  if (action.type === 'command') {
    const runMode = action.runMode === 'background' ? '后台启动' : '等待完成';
    return `自定义命令行（${runMode}）：${action.commandLine || [action.command, ...(action.args || [])].join(' ')}`;
  }
  if (action.type === 'http') return `HTTP 请求：${action.method} ${action.url}`;
  if (action.type === 'reply') return `固定文本回复：${action.text}`;
  const workflow = automationData.workflows.find((item) => item.id === action.workflowId);
  return `工作流：${workflow?.name || '未找到'}`;
}

function entryVisible(entry, kind) {
  const query = autoById(`${kind}-search`).value.trim().toLocaleLowerCase();
  const filter = autoById(`${kind}-filter`).value;
  if (filter === 'enabled' && !entry.enabled) return false;
  if (filter === 'disabled' && entry.enabled) return false;
  if (filter === 'scheduled' || filter === 'unscheduled') {
    if (window.taskCenter.hasSchedule(`${kind}s`, entry.id) !== (filter === 'scheduled')) return false;
  }
  if (!query) return true;
  const searchable = kind === 'rule'
    ? `${entry.name} ${entry.triggers.join(' ')} ${actionLabel(entry.action)}`
    : `${entry.name} ${entry.steps.map((step) => step.prompt || step.url || step.capability).join(' ')}`;
  return searchable.toLocaleLowerCase().includes(query);
}

function addCardAction(parent, label, title, onClick, danger = false) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = label;
  button.title = title;
  if (danger) button.className = 'danger-button';
  button.addEventListener('click', onClick);
  parent.append(button);
  return button;
}

function addRunAction(parent, kind, entry) {
  const button = addCardAction(parent, '立即执行', `立即执行 ${entry.name}`, () => openAutomationRun(kind, entry));
  button.className = 'automation-run-button';
  button.disabled = !entry.enabled || !automationData.settings.enabled;
  if (button.disabled) button.title = entry.enabled ? '本机执行功能已停用' : '请先启用此项';
}

function openAutomationRun(kind,entry) {
  window.taskCenter.run(kind,entry);
}

function automationMeta(kind,entry) {
  const meta=document.createElement('div');
  meta.className='automation-meta';
  const state=document.createElement('span');
  state.className='automation-state'+(entry.enabled?' enabled':'');
  state.textContent=entry.enabled?'已启用':'已停用';
  meta.append(state);
  window.taskCenter?.addScheduleButton(meta,kind,entry);
  return meta;
}

async function renderModelOptions(agent, value = '') {
  const select = autoById('agent-model-select');
  const customInput = autoById('agent-model-custom');
  const status = autoById('agent-model-status');
  const requestId = ++modelOptionsRequestId;
  let options = [];
  status.textContent = '';
  select.disabled = true;

  if (agent === 'opencode' || agent === 'tddc') {
    status.textContent = `正在读取 ${agent === 'tddc' ? 'TDDC' : 'OpenCode'} 模型列表…`;
    try {
      const result = await automationRequest(`/api/automation/models?agent=${encodeURIComponent(agent)}`);
      options = result.models.map((model) => ({ value: model, label: model }));
      status.textContent = `已读取 ${options.length} 个模型`;
    } catch (error) {
      status.textContent = `${error.message}；仍可使用 CLI 默认模型或自定义模型标识。`;
    }
  } else {
    status.textContent = '该工具暂不支持自动读取模型列表，可使用 CLI 默认模型或自定义模型标识。';
  }
  if (requestId !== modelOptionsRequestId) return;

  select.replaceChildren();

  const defaultOption = document.createElement('option');
  defaultOption.value = '';
  defaultOption.textContent = '使用 CLI 默认模型';
  select.append(defaultOption);
  for (const model of options) {
    const option = document.createElement('option');
    option.value = model.value;
    option.textContent = model.label;
    select.append(option);
  }
  const customOption = document.createElement('option');
  customOption.value = CUSTOM_MODEL;
  customOption.textContent = '自定义模型标识…';
  select.append(customOption);

  const isPreset = options.some((model) => model.value === value);
  const isCustom = Boolean(value) && !isPreset;
  select.value = isCustom ? CUSTOM_MODEL : value;
  select.disabled = false;
  customInput.value = isCustom ? value : '';
  renderCustomModelField();
}

function selectedModel() {
  return autoById('agent-model-select').value === CUSTOM_MODEL
    ? autoById('agent-model-custom').value.trim()
    : autoById('agent-model-select').value;
}

function renderCustomModelField() {
  const custom = autoById('agent-mode').value !== 'api'
    && autoById('agent-model-select').value === CUSTOM_MODEL;
  autoById('agent-model-custom-field').hidden = !custom;
  autoById('agent-model-custom').required = custom;
}

function activateAgentSettingsTab(key, { focus = false } = {}) {
  const tabs = [...document.querySelectorAll('[data-agent-config-tab]')];
  const target = tabs.find((tab) => tab.dataset.agentConfigTab === key);
  if (!target || target.disabled) return;
  for (const tab of tabs) {
    const active = tab === target;
    tab.classList.toggle('active', active);
    tab.setAttribute('aria-selected', String(active));
    tab.tabIndex = active ? 0 : -1;
  }
  for (const panel of document.querySelectorAll('[data-agent-config-panel]')) {
    panel.hidden = panel.dataset.agentConfigPanel !== key;
  }
  if (focus) target.focus();
}

function renderAgentModeFields() {
  const apiMode = autoById('agent-mode').value === 'api';
  document.querySelectorAll('.agent-local-field').forEach((field) => { field.hidden = apiMode; });
  renderCustomModelField();
  autoById('agent-api-fields').hidden = !apiMode;
  autoById('agent-local-mcps').hidden = false;
  document.querySelector('.agent-knowledge-section').hidden = apiMode;
  const knowledgeTab = autoById('agent-settings-tab-knowledge');
  knowledgeTab.disabled = apiMode;
  knowledgeTab.title = apiMode ? '本地知识库需要使用本地智能体工具' : '';
  if (apiMode && knowledgeTab.getAttribute('aria-selected') === 'true') activateAgentSettingsTab('access');
  document.querySelectorAll('.knowledge-base-item input, .knowledge-base-item textarea').forEach((field) => {
    field.required = !apiMode;
  });
  autoById('api-model').required = apiMode;
  autoById('api-base-url').required = apiMode;
  autoById('api-key').required = apiMode && !automationData.settings.apiKeyConfigured;
}

function renderRules() {
  const list = autoById('rules-list');
  list.replaceChildren();
  const visibleRules = automationData.rules.filter((rule) => entryVisible(rule, 'rule')).reverse();
  autoById('rule-count').textContent = String(automationData.rules.length);
  autoById('rule-summary').textContent = `${visibleRules.length} / ${automationData.rules.length} 条`;
  if (!automationData.rules.length || !visibleRules.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-automation';
    empty.textContent = automationData.rules.length ? '没有符合当前筛选的规则' : '还没有规则。新建一条规则后，钉钉消息命中触发短语时才会执行。';
    list.append(empty);
    return;
  }
  for (const rule of visibleRules) {
    const card = document.createElement('article');
    card.className = 'automation-card automation-row';
    const head = document.createElement('div');
    head.className = 'automation-card-head';
    const title = document.createElement('h3');
    title.textContent = rule.name;
    const actions = document.createElement('div');
    actions.className = 'automation-card-actions';
    addRunAction(actions, 'rules', rule);
    addCardAction(actions, '编辑', `编辑 ${rule.name}`, () => editRule(rule));
    addCardAction(actions, rule.enabled ? '停用' : '启用', rule.enabled ? '停用此规则' : '启用此规则', () => saveRule({ ...rule, enabled: !rule.enabled }));
    addCardAction(actions, '删除', `删除 ${rule.name}`, () => deleteEntry('rules', rule.id), true);
    head.append(title, actions);
    const trigger = document.createElement('p');
    trigger.textContent = `${rule.matchMode === 'contains' ? '包含匹配' : '精确匹配'} · ${rule.triggers.join(' / ')}`;
    const target = document.createElement('p');
    target.textContent = actionLabel(rule.action);
    card.append(head, trigger, target, automationMeta('rules',rule));
    list.append(card);
  }
}

function renderWorkflows() {
  const list = autoById('workflows-list');
  list.replaceChildren();
  const visibleWorkflows = automationData.workflows.filter((workflow) => entryVisible(workflow, 'workflow')).reverse();
  autoById('workflow-count').textContent = String(automationData.workflows.length);
  autoById('workflow-summary').textContent = `${visibleWorkflows.length} / ${automationData.workflows.length} 个`;
  if (!automationData.workflows.length || !visibleWorkflows.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-automation';
    empty.textContent = automationData.workflows.length ? '没有符合当前筛选的工作流' : '还没有工作流。工作流由本机按顺序调度，可组合本地能力、HTTP 请求和智能体步骤。';
    list.append(empty);
  }
  for (const workflow of visibleWorkflows) {
    const card = document.createElement('article');
    card.className = 'automation-card automation-row workflow-row';
    const head = document.createElement('div');
    head.className = 'automation-card-head';
    const title = document.createElement('h3');
    title.textContent = workflow.name;
    const actions = document.createElement('div');
    actions.className = 'automation-card-actions';
    addRunAction(actions, 'workflows', workflow);
    addCardAction(actions, '编辑', `编辑 ${workflow.name}`, () => editWorkflow(workflow));
    addCardAction(actions, workflow.enabled ? '停用' : '启用', workflow.enabled ? '停用此工作流' : '启用此工作流', () => saveWorkflow({ ...workflow, enabled: !workflow.enabled }));
    addCardAction(actions, '删除', `删除 ${workflow.name}`, () => deleteEntry('workflows', workflow.id), true);
    head.append(title, actions);
    const steps = document.createElement('p');
    steps.textContent = workflow.steps.map((step, index) => {
      if (step.type === 'local') return (index+1)+'. '+localSummary(step);
      if (step.type === 'http') return `${index + 1}. HTTP：${step.method} ${step.url}`;
      if (step.type === 'assistant') {
        const target = automationData.assistantTargets?.find((item) => item.id === step.assistantTarget);
        return `${index + 1}. 协作编排：${target?.name || '已删除的编排'}${step.prompt ? ` · ${step.prompt}` : ''}`;
      }
      const agent = automationData.assistantTargets?.find(item => item.id === step.assistantTarget && item.kind === 'agent');
      const name = step.assistantTarget ? agent?.name || '智能体已停用或不存在' : '跟随全局配置';
      return `${index + 1}. 智能体：${name} · ${step.prompt}`;
    }).join('\n');
    card.append(head, steps, automationMeta('workflows',workflow));
    list.append(card);
  }
  const select = autoById('rule-workflow');
  const selected = select.value;
  select.replaceChildren();
  for (const workflow of automationData.workflows) {
    const option = document.createElement('option');
    option.value = workflow.id;
    option.textContent = `${workflow.name}${workflow.enabled ? '' : '（已停用）'}`;
    select.append(option);
  }
  if (automationData.workflows.some((workflow) => workflow.id === selected)) select.value = selected;
  if (!automationData.workflows.length) {
    const option = document.createElement('option');
    option.value = '';
    option.textContent = '请先创建工作流';
    select.append(option);
  }
}

function renderAgents(selected = automationData.settings.agent) {
  const select = autoById('agent-select');
  select.replaceChildren();
  agentLabels.clear();
  const availableAgents = automationData.agents.filter(agent => agent.available);
  for (const agent of automationData.agents) {
    agentLabels.set(agent.id, agent.label);
    if (!agent.available) continue;
    const option = document.createElement('option');
    option.value = agent.id;
    option.textContent = agent.label;
    option.title = agent.commandPath || '当前运行服务的电脑未检测到此工具';
    select.append(option);
  }
  if (!select.options.length) {
    const option = document.createElement('option'); option.value = ''; option.textContent = '未检测到受支持的智能体工具'; option.disabled = true; select.append(option);
  }
  select.value = availableAgents.some(agent => agent.id === selected)
    ? selected
    : (availableAgents[0]?.id || '');
  renderAgentAvailability();
}

function renderAgentAvailability() {
  const installed = automationData.agents.filter(agent => agent.available);
  const configured = automationData.agents.find(agent => agent.id === automationData.settings.agent);
  const current = automationData.agents.find(agent => agent.id === autoById('agent-select').value);
  autoById('agent-select').title = current?.commandPath || '';
  autoById('agent-availability').textContent = installed.length
    ? `支持的工具类型：${SUPPORTED_AGENT_LABELS.join('、')}。当前服务所在电脑检测到 ${installed.length} 个工具：${installed.map(agent => agent.label).join('、')}。${configured && !configured.available ? `当前配置的${configured.label}未检测到，已默认选择${current?.label || '可用工具'}。` : '检测到命令不代表已完成登录。'}`
    : `支持的工具类型：${SUPPORTED_AGENT_LABELS.join('、')}。当前服务所在电脑未检测到工具，请先安装其中一个，再点击“重新检测”，也可以切换到模型 API。`;
}

async function detectAgents() {
  const button = autoById('detect-agents'); if (button.disabled) return;
  button.disabled = true; button.textContent = '检测中…';
  const selected = autoById('agent-select').value;
  try {
    const result = await automationRequest('/api/automation/agents');
    automationData.agents = result.agents || [];
    renderAgents(autoById('agent-select').value || selected);
  } catch (error) { autoById('agent-availability').textContent = `检测失败：${error.message}`; }
  finally { button.disabled = false; button.textContent = '重新检测'; }
}

function renderKnowledgeBases(knowledgeBases = []) {
  const list = autoById('knowledge-base-list');
  list.replaceChildren();
  for (const [index, knowledgeBase] of knowledgeBases.entries()) {
    const item = document.createElement('div');
    item.className = 'knowledge-base-item';
    const descriptionLabel = document.createElement('label');
    descriptionLabel.className = 'field';
    const descriptionCaption = document.createElement('span');
    descriptionCaption.textContent = '用途描述';
    const description = document.createElement('textarea');
    description.className = 'knowledge-base-description';
    description.rows = 2;
    description.maxLength = 500;
    description.required = true;
    description.placeholder = '例如：物流订单接口定义、字段含义及业务规则';
    description.value = knowledgeBase.description || '';
    descriptionLabel.append(descriptionCaption, description);

    const pathLabel = document.createElement('div');
    pathLabel.className = 'field';
    const pathCaption = document.createElement('label');
    pathCaption.textContent = '本地目录';
    const directory = document.createElement('input');
    directory.className = 'knowledge-base-path';
    directory.id = `knowledge-base-path-${index}`;
    pathCaption.htmlFor = directory.id;
    directory.type = 'text';
    directory.maxLength = 2048;
    directory.autocomplete = 'off';
    directory.required = true;
    directory.placeholder = '例如 /Users/用户名/Documents/订单资料';
    directory.value = knowledgeBase.path || '';
    const pathPicker = document.createElement('div');
    pathPicker.className = 'knowledge-base-path-picker';
    const pick = document.createElement('button');
    pick.className = 'secondary-button knowledge-base-pick-directory';
    pick.type = 'button'; pick.textContent = '选择目录…';
    pick.setAttribute('aria-label', '选择本地知识库目录');
    pick.addEventListener('click', async () => {
      if (pick.disabled) return;
      pick.disabled = true; pick.textContent = '正在选择…';
      setFormMessage('agent-config-message', '');
      try {
        const { directory: selected } = await window.localDirectoryHandles.request('select');
        if (!selected || !item.isConnected) return;
        directory.value = selected.path;
        directory.dispatchEvent(new Event('input', { bubbles: true }));
        if (!description.value.trim()) description.focus();
      } catch (error) {
        if (item.isConnected) setFormMessage('agent-config-message', `选择目录失败：${error.message}`, true);
      } finally { pick.disabled = false; pick.textContent = '选择目录…'; }
    });
    pathPicker.append(directory, pick);
    pathLabel.append(pathCaption, pathPicker);

    const remove = document.createElement('button');
    remove.className = 'knowledge-base-remove';
    remove.type = 'button';
    remove.textContent = '移除';
    remove.setAttribute('aria-label', '移除本地知识库');
    remove.addEventListener('click', () => {
      item.remove();
      setAgentConfigDirty(true);
      renderKnowledgeBaseAddState();
    });
    item.append(pathLabel, descriptionLabel, remove);
    list.append(item);
  }
  renderKnowledgeBaseAddState();
}

function renderKnowledgeBaseAddState() {
  autoById('add-knowledge-base').disabled = autoById('knowledge-base-list').children.length >= 20;
}

function collectKnowledgeBases() {
  return [...autoById('knowledge-base-list').querySelectorAll('.knowledge-base-item')].map((item) => ({
    description: item.querySelector('.knowledge-base-description').value,
    path: item.querySelector('.knowledge-base-path').value,
  }));
}

function renderSettings() {
  const settings = automationData.settings;
  document.querySelector('.app-shell')?.classList.toggle('agent-configured', settings.agentMode === 'api'
    ? Boolean(settings.apiKeyConfigured && settings.apiModel)
    : Boolean(settings.agent));
  const sessionSettings = automationData.sessionSettings || { expirationMode: 'never', customExpirationDays: 30, groupSessionMode: 'shared' };
  const centralMode = automationData.mode === 'central';
  autoById('automation-page-description').textContent = centralMode
    ? '中央服务规则、工作流和智能体仅在没有匹配的在线执行器时运行。'
    : '配置用于处理钉钉机器人收到的消息：规则命中后执行本地动作，工作流由本机按步骤调度。';
  autoById('ai-card-enabled').checked = settings.aiCardEnabled === true;
  autoById('ai-card-template-id').value = settings.aiCardTemplateId || '';
  autoById('ai-card-content-key').value = settings.aiCardContentKey || 'content';
  autoById('ai-card-config').hidden = false;
  const staffIdField = autoById('allowed-staff-ids');
  if (staffIdField) {
    staffIdField.value = (settings.allowedStaffIds || []).join('\n');
    autoById('central-allow-all-staff').checked = settings.centralAllowAllStaff === true;
    staffIdField.disabled = settings.centralAllowAllStaff === true;
  }
  autoById('central-allowed-staff-field').hidden = !centralMode;
  autoById('agent-central-settings').hidden = !centralMode;
  renderKnowledgeBases(settings.knowledgeBases || []);
  autoById('agent-mode').value = settings.agentMode === 'api' ? 'api' : 'local';
  autoById('api-protocol').value = settings.apiProtocol === 'anthropic' ? 'anthropic' : 'openai';
  autoById('api-base-url').value = settings.apiBaseUrl || API_DEFAULT_URLS[autoById('api-protocol').value];
  autoById('api-model').value = settings.apiModel || '';
  autoById('api-key').value = '';
  autoById('api-key').placeholder = settings.apiKeyConfigured ? '已保存；留空则不修改' : '输入 API Key';
  autoById('api-key-status').textContent = settings.apiKeyConfigured
    ? '已保存 Key；页面接口不会回传明文，留空保存不会修改。'
    : 'Key 仅保存在当前运行端，不会在页面接口中回传明文。';
  autoById('bot-agent-instructions').value = settings.botAgentInstructions || '';
  autoById('assistant-agent-instructions').value = settings.assistantAgentInstructions || '';
  renderBuiltinMcps();
  renderCustomSkills();
  renderCustomMcps();
  autoById('central-robot-name').value = settings.centralRobotName || '';
  autoById('central-robot-name-field').hidden = !centralMode;
  autoById('session-expiration-mode').value = sessionSettings.expirationMode || 'never';
  autoById('session-custom-days').value = String(sessionSettings.customExpirationDays || 30);
  autoById('session-custom-days-field').hidden = sessionSettings.expirationMode !== 'custom';
  autoById('group-session-mode').value = sessionSettings.groupSessionMode || 'shared';
  renderAgents();
  void renderModelOptions(autoById('agent-select').value, settings.model || '');
  renderAgentModeFields();
  setAgentConfigDirty(false);
}

function renderBuiltinMcps() {
  const list = autoById('builtin-mcp-list');
  list.replaceChildren();
  for (const mcp of automationData.builtinMcps || []) {
    const item = document.createElement('div');
    item.className = 'builtin-mcp-item';
    const label = document.createElement('label');
    label.className = 'check-field';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.value = mcp.id;
    input.dataset.builtinMcp = 'true';
    input.checked = mcp.enabled;
    const name = document.createElement('span');
    name.textContent = mcp.name;
    label.append(input, name);
    const description = document.createElement('small');
    description.textContent = mcp.description;
    item.append(label, description);
    if (mcp.id === 'playwright') {
      const sourceLabel = document.createElement('label'); sourceLabel.className = 'browser-mcp-option browser-mcp-source'; sourceLabel.textContent = '浏览器来源';
      const source = document.createElement('select'); source.id = 'playwright-browser-source';
      for (const [value, text] of [['project', '项目专用浏览器（独立资料）'], ['daily', '日常浏览器（使用已有登录状态）']]) {
        const option = document.createElement('option'); option.value = value; option.textContent = text; source.append(option);
      }
      source.value = automationData.settings.playwrightBrowserSource || 'project'; source.disabled = !input.checked;
      sourceLabel.append(source);
      const sourceHint = document.createElement('small');
      const extensionLink = document.createElement('a'); extensionLink.textContent = '安装浏览器连接扩展'; extensionLink.href = 'https://chromewebstore.google.com/detail/playwright-mcp-bridge/mmlmfjhmonkocbjadbfplnigmagldckm'; extensionLink.target = '_blank'; extensionLink.rel = 'noopener noreferrer';
      sourceHint.append('日常浏览器需安装 Playwright MCP Bridge 并允许连接，支持 Chrome／Edge（Windows、macOS）。', extensionLink);
      item.append(sourceLabel, sourceHint);
      const option = document.createElement('label'); option.className = 'check-field browser-mcp-option';
      const headless = document.createElement('input'); headless.type = 'checkbox'; headless.id = 'playwright-headless';
      headless.checked = automationData.settings.playwrightHeadless === true;
      headless.disabled = !input.checked;
      const text = document.createElement('span'); text.textContent = '使用无头模式（不显示浏览器窗口）';
      option.append(headless, text);
      input.addEventListener('change', () => { headless.disabled = !input.checked; });
      const hint = document.createElement('small'); hint.textContent = '默认显示执行端的浏览器窗口；保存后对新任务生效。';
      item.append(option, hint);
      const sessionOption = document.createElement('label'); sessionOption.className = 'check-field browser-mcp-option';
      const isolated = document.createElement('input'); isolated.type = 'checkbox'; isolated.id = 'playwright-isolated';
      isolated.checked = automationData.settings.playwrightIsolated === true; isolated.disabled = !input.checked;
      const sessionText = document.createElement('span'); sessionText.textContent = '每次使用全新浏览器会话';
      sessionOption.append(isolated, sessionText);
      input.addEventListener('change', () => { isolated.disabled = !input.checked; });
      const sessionHint = document.createElement('small'); sessionHint.textContent = '默认复用本项目专用浏览器的登录状态和浏览记录，不会导入日常 Chrome／Edge 的资料；勾选后每个任务使用独立临时会话。';
      item.append(sessionOption, sessionHint);
      const closeOption = document.createElement('label'); closeOption.className = 'check-field browser-mcp-option';
      const closeOnFinish = document.createElement('input'); closeOnFinish.type = 'checkbox'; closeOnFinish.id = 'playwright-close-on-finish';
      closeOnFinish.checked = automationData.settings.playwrightCloseOnFinish === true; closeOnFinish.disabled = !input.checked;
      const closeText = document.createElement('span'); closeText.textContent = '任务完成后关闭浏览器';
      closeOption.append(closeOnFinish, closeText);
      input.addEventListener('change', () => { closeOnFinish.disabled = !input.checked; });
      const closeHint = document.createElement('small');
      item.append(closeOption, closeHint);
      const updateBrowserOptions = () => {
        const daily = source.value === 'daily'; source.disabled = !input.checked;
        for (const control of [headless, isolated]) control.disabled = !input.checked || daily;
        for (const element of [option, hint, sessionOption, sessionHint]) element.hidden = daily;
        sourceHint.hidden = !daily;
        closeOnFinish.disabled = !input.checked;
        closeHint.textContent = daily ? '默认保留任务标签页；勾选后在整个任务结束时关闭本次新建的工作标签页，保留日常浏览器原有窗口和页面。'
          : '默认保留窗口供查看；勾选后在整个任务结束时关闭，工作流中途不关闭。复用会话的登录资料仍保留，全新会话的临时资料随关闭丢弃。';
        const setup = item.querySelector('.mcp-setup-status'); if (setup) setup.hidden = daily;
      };
      source.addEventListener('change', updateBrowserOptions); input.addEventListener('change', updateBrowserOptions);
      updateBrowserOptions();
    }
    if (mcp.setupMessage) {
      const status = document.createElement('small');
      status.hidden = mcp.id === 'playwright' && (automationData.settings.playwrightBrowserSource || 'project') === 'daily';
      status.className = `mcp-setup-status${mcp.ready ? ' ready' : ''}`;
      status.textContent = mcp.ready
        ? mcp.setupMessage
        : `${mcp.setupMessage}；在终端运行：${mcp.setupCommand}`;
      item.append(status);
    }
    list.append(item);
  }
}

function extensionId(prefix) {
  return `${prefix}_${globalThis.crypto?.randomUUID?.().replace(/-/g, '_') || `${Date.now()}_${Math.random().toString(36).slice(2)}`}`;
}

function extensionField(labelText, className, value, placeholder, { multiline = false } = {}) {
  const label = document.createElement('label');
  label.className = 'field';
  const caption = document.createElement('span');
  caption.textContent = labelText;
  const input = multiline ? document.createElement('textarea') : document.createElement('input');
  input.className = className;
  input.value = value || '';
  input.placeholder = placeholder || '';
  input.autocomplete = 'off';
  if (multiline) input.rows = 3;
  label.append(caption, input);
  return { label, input };
}

function renderCustomSkills() {
  const list = autoById('custom-skill-list');
  list.replaceChildren();
  for (const skill of automationData.settings.customSkills || []) {
    const row = document.createElement('details');
    row.className = 'agent-extension-item custom-skill-item';
    row.dataset.extensionId = skill.id;
    row.open = skill.open === true;
    const summary = document.createElement('summary');
    const summaryCopy = document.createElement('span');
    const summaryName = document.createElement('strong');
    summaryName.textContent = skill.name || '未命名 Skill';
    const summaryDetail = document.createElement('small');
    summaryDetail.textContent = skill.description || skill.path || '尚未配置路径';
    summaryCopy.append(summaryName, summaryDetail);
    const summaryAction = document.createElement('span');
    summaryAction.className = 'agent-extension-summary-action';
    summaryAction.textContent = '编辑';
    summary.append(summaryCopy, summaryAction);
    const body = document.createElement('div');
    body.className = 'agent-extension-body';
    const name = extensionField('名称', 'custom-skill-name', skill.name, '例如：Android 架构设计');
    const path = extensionField('SKILL.md 或目录路径', 'custom-skill-path', skill.path, '/Users/name/.agents/skills/example');
    const description = extensionField('说明', 'custom-skill-description', skill.description, '说明适用场景');
    const remove = document.createElement('button');
    remove.className = 'agent-extension-remove';
    remove.type = 'button';
    remove.textContent = '×';
    remove.title = `移除 ${skill.name || 'Skill'}`;
    remove.setAttribute('aria-label', remove.title);
    remove.addEventListener('click', () => {
      row.remove();
      setAgentConfigDirty(true);
    });
    body.append(name.label, path.label, description.label, remove);
    row.append(summary, body);
    list.append(row);
  }
  autoById('add-custom-skill').disabled = list.children.length >= 30;
}

function renderCustomMcps() {
  const list = autoById('custom-mcp-list');
  list.replaceChildren();
  for (const mcp of automationData.settings.customMcps || []) {
    const mcpType = mcp.type || 'stdio';
    const typeLabels = { stdio: 'Stdio', http: 'Streamable HTTP', sse: 'SSE' };
    const row = document.createElement('details');
    row.className = 'agent-extension-item custom-mcp-item';
    row.dataset.extensionId = mcp.id;
    row.open = mcp.open === true;
    const summary = document.createElement('summary');
    const summaryCopy = document.createElement('span');
    const summaryName = document.createElement('strong');
    summaryName.textContent = mcp.name || '未命名 MCP';
    const summaryDetail = document.createElement('small');
    summaryDetail.textContent = `${typeLabels[mcpType] || 'MCP'} · ${mcpType === 'stdio' ? mcp.command || '尚未配置启动命令' : mcp.url || '尚未配置 URL'}`;
    summaryCopy.append(summaryName, summaryDetail);
    const summaryState = document.createElement('span');
    summaryState.className = `agent-extension-state${mcp.enabled ? ' enabled' : ''}`;
    summaryState.textContent = mcp.enabled ? '已启用' : '未启用';
    const summaryAction = document.createElement('span');
    summaryAction.className = 'agent-extension-summary-action';
    summaryAction.textContent = '编辑';
    summary.append(summaryCopy, summaryState, summaryAction);
    const body = document.createElement('div');
    body.className = 'agent-extension-body';
    const enabledLabel = document.createElement('label');
    enabledLabel.className = 'check-field custom-mcp-enabled-field';
    const enabled = document.createElement('input');
    enabled.type = 'checkbox';
    enabled.className = 'custom-mcp-enabled';
    enabled.checked = mcp.enabled === true;
    const enabledText = document.createElement('span');
    enabledText.textContent = '启用';
    enabledLabel.append(enabled, enabledText);
    const typeLabel = document.createElement('label');
    typeLabel.className = 'field custom-mcp-type-field';
    const typeCaption = document.createElement('span');
    typeCaption.textContent = '接入类型';
    const type = document.createElement('select');
    type.className = 'custom-mcp-type';
    for (const [value, labelText] of Object.entries({ stdio: '本地 Stdio', http: '远程 Streamable HTTP', sse: '远程 SSE（旧版）' })) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = labelText;
      option.selected = value === mcpType;
      type.append(option);
    }
    typeLabel.append(typeCaption, type);
    const name = extensionField('名称', 'custom-mcp-name', mcp.name, '例如：文件检索');
    const command = extensionField('启动命令', 'custom-mcp-command', mcp.command, '例如：npx');
    const args = extensionField('参数（JSON 数组）', 'custom-mcp-args', JSON.stringify(mcp.args || [], null, 2), '["-y", "@example/mcp-server"]', { multiline: true });
    const env = extensionField('环境变量（JSON 对象）', 'custom-mcp-env', JSON.stringify(mcp.env || {}, null, 2), '{"API_KEY": ""}', { multiline: true });
    const url = extensionField('远程 MCP URL', 'custom-mcp-url', mcp.url, 'https://mcp.example.com/mcp');
    const headers = extensionField('请求头（JSON 对象）', 'custom-mcp-headers', JSON.stringify(mcp.headers || {}, null, 2), '{"Authorization": "Bearer ..."}', { multiline: true });
    command.label.classList.add('custom-mcp-stdio-field');
    args.label.classList.add('custom-mcp-stdio-field', 'custom-mcp-args-field');
    env.label.classList.add('custom-mcp-stdio-field', 'custom-mcp-env-field');
    url.label.classList.add('custom-mcp-remote-field', 'custom-mcp-url-field');
    headers.label.classList.add('custom-mcp-remote-field', 'custom-mcp-headers-field');
    const renderTypeFields = () => {
      const remote = type.value !== 'stdio';
      for (const field of [command.label, args.label, env.label]) field.hidden = remote;
      for (const field of [url.label, headers.label]) field.hidden = !remote;
    };
    type.addEventListener('change', renderTypeFields);
    renderTypeFields();
    const remove = document.createElement('button');
    remove.className = 'agent-extension-remove';
    remove.type = 'button';
    remove.textContent = '×';
    remove.title = `移除 ${mcp.name || 'MCP'}`;
    remove.setAttribute('aria-label', remove.title);
    remove.addEventListener('click', () => {
      row.remove();
      setAgentConfigDirty(true);
    });
    body.append(enabledLabel, typeLabel, name.label, command.label, args.label, env.label, url.label, headers.label, remove);
    row.append(summary, body);
    list.append(row);
  }
  autoById('add-custom-mcp').disabled = list.children.length >= 20;
}

function collectCustomSkills() {
  return [...document.querySelectorAll('.custom-skill-item')].map((row) => ({
    id: row.dataset.extensionId,
    name: row.querySelector('.custom-skill-name').value,
    path: row.querySelector('.custom-skill-path').value,
    description: row.querySelector('.custom-skill-description').value,
  }));
}

function collectCustomMcps() {
  return [...document.querySelectorAll('.custom-mcp-item')].map((row) => {
    const type = row.querySelector('.custom-mcp-type').value;
    const common = {
      id: row.dataset.extensionId,
      name: row.querySelector('.custom-mcp-name').value,
      type,
      enabled: row.querySelector('.custom-mcp-enabled').checked,
    };
    if (type === 'stdio') {
      let args;
      let env;
      try { args = JSON.parse(row.querySelector('.custom-mcp-args').value || '[]'); }
      catch { throw new Error('自定义 MCP 参数必须是有效的 JSON 数组'); }
      try { env = JSON.parse(row.querySelector('.custom-mcp-env').value || '{}'); }
      catch { throw new Error('自定义 MCP 环境变量必须是有效的 JSON 对象'); }
      return { ...common, command: row.querySelector('.custom-mcp-command').value, args, env };
    }
    let headers;
    try { headers = JSON.parse(row.querySelector('.custom-mcp-headers').value || '{}'); }
    catch { throw new Error('远程 MCP 请求头必须是有效的 JSON 对象'); }
    return { ...common, url: row.querySelector('.custom-mcp-url').value, headers };
  });
}

async function loadAutomation() {
  try {
    automationData = await automationRequest('/api/automation');
    renderSettings();
    renderRules();
    renderWorkflows();
    window.taskCenter?.refreshSchedules();
    await loadSessionTargets();
    return true;
  } catch (error) {
    setFormMessage('agent-config-message', error.message, true);
    return false;
  }
}

async function loadSessionTargets() {
  const targets = await automationRequest('/api/automation/sessions');
  sessionTargets = targets;
  const groupSelect = autoById('reset-group-select');
  const previousGroup = groupSelect.value;
  groupSelect.replaceChildren();
  for (const item of targets.groups) {
    const option = document.createElement('option');
    option.value = item.conversation;
    const shortConversation = `${item.conversation.slice(0, 28)}${item.conversation.length > 28 ? '…' : ''}`;
    option.textContent = item.conversationTitle
      ? `${item.conversationTitle} · ${shortConversation}`
      : `群聊 ${shortConversation}`;
    groupSelect.append(option);
  }
  if (!targets.groups.length) {
    const option = document.createElement('option');
    option.value = '';
    option.textContent = '没有可重置的群聊';
    groupSelect.append(option);
  } else if (targets.groups.some((item) => item.conversation === previousGroup)) {
    groupSelect.value = previousGroup;
  }
  const userSelect = autoById('reset-user-select');
  const previousUser = userSelect.value;
  userSelect.replaceChildren();
  for (const item of targets.users) {
    const option = document.createElement('option');
    option.value = item.staffId;
    option.textContent = `${item.sender || item.staffId} · ${item.staffId}`;
    userSelect.append(option);
  }
  if (!targets.users.length) {
    const option = document.createElement('option');
    option.value = '';
    option.textContent = '没有可重置的用户';
    userSelect.append(option);
  } else if (targets.users.some((item) => item.staffId === previousUser)) {
    userSelect.value = previousUser;
  }
  autoById('reset-group-session').disabled = !targets.groups.length;
  autoById('reset-user-session').disabled = !targets.users.length;
}

async function resetSelectedSession(targetType) {
  const groupTarget = targetType === 'group';
  const value = autoById(groupTarget ? 'reset-group-select' : 'reset-user-select').value;
  if (!value) return;
  const target = groupTarget ? '该群聊' : `工号 ${value}`;
  if (!(await window.siteDialog.confirm(`确定重置${target}在当前运行端的智能体会话吗？底层工具中的历史记录不会删除。`, {
    title: '重置对话记忆', confirmLabel: '确认重置', danger: true, tone: 'warning',
  }))) return;
  const button = autoById(groupTarget ? 'reset-group-session' : 'reset-user-session');
  button.disabled = true;
  try {
    const result = await automationRequest('/api/automation/sessions/reset', {
      method: 'POST',
      body: JSON.stringify(groupTarget
        ? { targetType, conversation: value }
        : { targetType, staffId: value }),
    });
    setFormMessage('session-reset-message', result.deleted ? `${target}的会话已重置。` : `${target}没有可重置的会话。`);
    await loadSessionTargets();
  } catch (error) {
    setFormMessage('session-reset-message', error.message, true);
  } finally {
    button.disabled = false;
  }
}

async function saveAgentSettings(event) {
  event.preventDefault();
  if (agentConfigSaving || agentConfigRestoring) return;
  setAgentConfigSaving(true);
  try {
    const result = await automationRequest('/api/automation/settings', {
      method: 'POST',
      body: JSON.stringify({
        agent: autoById('agent-select').value,
        model: selectedModel(),
        agentMode: autoById('agent-mode').value,
        apiProtocol: autoById('api-protocol').value,
        apiBaseUrl: autoById('api-base-url').value,
        apiKey: autoById('api-key').value,
        apiModel: autoById('api-model').value,
        enabledMcps: [...document.querySelectorAll('[data-builtin-mcp]:checked')].map((input) => input.value),
        playwrightHeadless: autoById('playwright-headless')?.checked === true,
        playwrightIsolated: autoById('playwright-isolated')?.checked === true,
        playwrightCloseOnFinish: autoById('playwright-close-on-finish')?.checked === true,
        playwrightBrowserSource: autoById('playwright-browser-source')?.value || 'project',
        customSkills: collectCustomSkills(),
        customMcps: collectCustomMcps(),
        knowledgeBases: collectKnowledgeBases(),
        botAgentInstructions: autoById('bot-agent-instructions').value,
        assistantAgentInstructions: autoById('assistant-agent-instructions').value,
        expirationMode: autoById('session-expiration-mode').value,
        customExpirationDays: Number(autoById('session-custom-days').value),
        groupSessionMode: autoById('group-session-mode').value,
        ...(automationData.mode === 'central' ? {
          centralRobotName: autoById('central-robot-name').value,
          centralAllowAllStaff: autoById('central-allow-all-staff').checked,
          allowedStaffIds: autoById('allowed-staff-ids').value,
        } : {}),
      }),
    });
    automationData.settings = result.settings;
    automationData.builtinMcps = result.builtinMcps;
    automationData.sessionSettings = result.sessionSettings;
    autoById('api-key').value = '';
    setFormMessage('agent-config-message', '智能体接入、模型与对话记忆设置已保存。');
    renderBuiltinMcps();
    renderCustomSkills();
    renderCustomMcps();
    renderSettings();
    await loadSessionTargets();
  } catch (error) {
    setAgentConfigDirty(true);
    setFormMessage('agent-config-message', error.message, true);
  } finally {
    setAgentConfigSaving(false);
  }
}

async function discardAgentSettings() {
  if (!agentConfigDirty || agentConfigSaving || agentConfigRestoring) return;
  agentConfigRestoring = true;
  renderAgentSaveState();
  try {
    const loaded = await loadAutomation();
    if (loaded) setFormMessage('agent-config-message', '未保存的修改已放弃。');
    else {
      setAgentConfigDirty(true);
      setFormMessage('agent-config-message', '恢复已保存配置失败，请稍后重试。', true);
    }
  } finally { agentConfigRestoring = false; renderAgentSaveState(); }
}

async function saveAiCardSettings(event) {
  event.preventDefault();
  try {
    const result = await automationRequest('/api/automation/settings', {
      method: 'POST',
      body: JSON.stringify({
        aiCardEnabled: autoById('ai-card-enabled').checked,
        aiCardTemplateId: autoById('ai-card-template-id').value,
        aiCardContentKey: autoById('ai-card-content-key').value,
      }),
    });
    automationData.settings = result.settings;
    setFormMessage('ai-card-config-message', 'AI 卡片设置已保存。');
  } catch (error) {
    setFormMessage('ai-card-config-message', error.message, true);
  }
}

function setActionFields() {
  const type = autoById('rule-action-type').value;
  autoById('rule-local-field').hidden = type !== 'local';
  const localNeedsDirectory = type === 'local' && autoById('rule-capability').value.startsWith('git.');
  autoById('rule-local-directory-field').hidden = !localNeedsDirectory;
  autoById('rule-local-directory').required = localNeedsDirectory;
  autoById('rule-http-fields').hidden = type !== 'http';
  if (type === 'http' && !autoById('rule-http-fields').childElementCount) {
    autoById('rule-http-fields').append(createHttpFields());
  }
  const httpUrl = autoById('rule-http-fields').querySelector('.http-url');
  if (httpUrl) httpUrl.required = type === 'http';
  autoById('rule-command-fields').hidden = type !== 'command';
  autoById('rule-reply-field').hidden = type !== 'reply';
  autoById('rule-reply-text').required = type === 'reply';
  autoById('rule-workflow-field').hidden = type !== 'workflow';
}

function createHttpFields(value = {}) {
  const fields = document.createElement('div');
  fields.className = 'http-config-fields';
  const method = document.createElement('select');
  method.className = 'http-method';
  method.setAttribute('aria-label', 'HTTP 请求方法');
  for (const name of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
    const option = document.createElement('option');
    option.value = name;
    option.textContent = name;
    method.append(option);
  }
  method.value = value.method || 'GET';
  const url = document.createElement('input');
  url.className = 'http-url';
  url.type = 'url';
  url.required = true;
  url.maxLength = 2048;
  url.placeholder = 'https://api.example.com/orders';
  url.setAttribute('aria-label', '固定接口 URL');
  url.value = value.url || '';
  const query = document.createElement('textarea');
  query.className = 'http-query';
  query.rows = 3;
  query.maxLength = 12000;
  query.placeholder = '{\n  "orderNo": "{{message}}"\n}';
  query.setAttribute('aria-label', '查询参数 JSON');
  query.value = JSON.stringify(value.query || {}, null, 2);
  const headers = document.createElement('textarea');
  headers.className = 'http-headers';
  headers.rows = 3;
  headers.maxLength = 12000;
  headers.placeholder = '{\n  "Authorization": "Bearer your-token"\n}';
  headers.setAttribute('aria-label', '请求头 JSON');
  headers.value = JSON.stringify(value.headers || {}, null, 2);
  const body = document.createElement('textarea');
  body.className = 'http-body';
  body.rows = 4;
  body.maxLength = 20000;
  body.placeholder = '{\n  "query": "{{message}}"\n}';
  body.setAttribute('aria-label', '请求体 JSON');
  body.value = value.body == null ? '' : JSON.stringify(value.body, null, 2);
  const responsePath = document.createElement('input');
  responsePath.className = 'http-response-path';
  responsePath.maxLength = 256;
  responsePath.placeholder = '$.data.result';
  responsePath.setAttribute('aria-label', '响应 JSON 路径');
  responsePath.value = value.responsePath || '';

  const label = (title, control, help = '') => {
    const wrapper = document.createElement('label');
    wrapper.className = 'field';
    const caption = document.createElement('span');
    caption.textContent = title;
    wrapper.append(caption, control);
    if (help) {
      const note = document.createElement('small');
      note.textContent = help;
      wrapper.append(note);
    }
    return wrapper;
  };
  const requestRow = document.createElement('div');
  requestRow.className = 'form-row';
  requestRow.append(label('请求方法', method), label('接口 URL', url));
  fields.append(
    requestRow,
    label('查询参数（JSON）', query),
    label('请求头（JSON）', headers, '密钥保存在本机数据库中，页面只显示掩码且编辑时会保留原值；不要在请求头中引用不可信消息内容。'),
    label('请求体（JSON，可选）', body),
    label('提取响应字段（可选）', responsePath, '例如 $.data.status；留空时返回完整响应。'),
  );
  const help = document.createElement('small');
  help.className = 'http-template-help';
  help.textContent = '可在参数或请求体字符串中使用 {{message}}（完整消息）、{{messageArgs}}（去掉命中触发短语后的内容）、{{staffId}}、{{sender}}；工作流还可引用前序结果 {{step1}} 至 {{step10}}。URL 固定，不接受消息变量。请求最长等待 15 秒，响应最多读取 64 KB。';
  fields.append(help);
  return fields;
}

function readHttpFields(fields) {
  const parseObject = (selector, label) => {
    const source = fields.querySelector(selector).value.trim();
    if (!source) return {};
    let value;
    try { value = JSON.parse(source); } catch { throw new Error(`${label}必须是有效 JSON`); }
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label}必须是 JSON 对象`);
    return value;
  };
  const bodySource = fields.querySelector('.http-body').value.trim();
  let body = null;
  if (bodySource) {
    try { body = JSON.parse(bodySource); } catch { throw new Error('请求体必须是有效 JSON'); }
    if (!body || typeof body !== 'object') throw new Error('请求体必须是 JSON 对象或数组');
  }
  return {
    method: fields.querySelector('.http-method').value,
    url: fields.querySelector('.http-url').value.trim(),
    query: parseObject('.http-query', '查询参数'),
    headers: parseObject('.http-headers', '请求头'),
    body,
    responsePath: fields.querySelector('.http-response-path').value.trim(),
  };
}

function editRule(rule) {
  autoById('rule-id').value = rule.id;
  autoById('rule-name').value = rule.name;
  autoById('rule-triggers').value = rule.triggers.join('\n');
  autoById('rule-match-mode').value = rule.matchMode;
  autoById('rule-action-type').value = rule.action.type;
  if (rule.action.type === 'local') {
    autoById('rule-capability').value = rule.action.capability;
    autoById('rule-local-directory').value = rule.action.directory || '';
  }
  else if (rule.action.type === 'command') {
    autoById('rule-command-line').value = rule.action.commandLine || [rule.action.command, ...(rule.action.args || [])].join(' ');
    autoById('rule-command-run-mode').value = rule.action.runMode === 'background' ? 'background' : 'wait';
  } else if (rule.action.type === 'http') {
    autoById('rule-http-fields').replaceChildren(createHttpFields(rule.action));
  } else if (rule.action.type === 'reply') autoById('rule-reply-text').value = rule.action.text;
  else autoById('rule-workflow').value = rule.action.workflowId;
  setActionFields();
  autoById('rule-dialog-title').textContent = '编辑规则';
  autoById('rule-dialog').showModal();
  autoById('rule-name').focus();
}

function rulePayload(extra = {}) {
  const type = autoById('rule-action-type').value;
  return {
    id: autoById('rule-id').value || undefined,
    name: autoById('rule-name').value.trim(),
    triggers: autoById('rule-triggers').value.split('\n').map((item) => item.trim()).filter(Boolean),
    matchMode: autoById('rule-match-mode').value,
    enabled: automationData.rules.find((rule) => rule.id === autoById('rule-id').value)?.enabled ?? true,
    action: type === 'local'
      ? { type, capability: autoById('rule-capability').value, directory: autoById('rule-local-directory').value.trim() }
      : (type === 'command'
        ? {
          type,
          commandLine: autoById('rule-command-line').value.trim(),
          runMode: autoById('rule-command-run-mode').value,
        }
        : (type === 'http'
          ? { type, ...readHttpFields(autoById('rule-http-fields').firstElementChild) }
          : (type === 'reply'
            ? { type, text: autoById('rule-reply-text').value }
            : { type, workflowId: autoById('rule-workflow').value }))),
    ...extra,
  };
}

async function saveRule(payload = null) {
  try {
    const data = await automationRequest('/api/automation/rules', {
      method: 'POST',
      body: JSON.stringify(payload || rulePayload()),
    });
    const index = automationData.rules.findIndex((rule) => rule.id === data.rule.id);
    if (index < 0) automationData.rules.push(data.rule);
    else automationData.rules[index] = data.rule;
    renderRules();
    if (!payload) {
      autoById('rule-form').reset();
      autoById('rule-id').value = '';
      autoById('rule-http-fields').replaceChildren();
      setActionFields();
      autoById('rule-dialog').close();
      setFormMessage('rule-message', '规则已保存。');
    }
  } catch (error) {
    setFormMessage('rule-message', error.message, true);
  }
}

function addWorkflowStep(step = { type: 'agent', capability: 'system.info', prompt: '' }) {
  const row = document.createElement('div');
  row.className = 'workflow-step';
  const type = document.createElement('select');
  type.className = 'workflow-step-type';
  type.setAttribute('aria-label', '步骤类型');
  for (const [value, label] of [['agent', '单步智能体'], ['assistant', '已保存的协作编排'], ['http', '调用HTTP接口'], ['local', '内置本地能力']]) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    type.append(option);
  }
  type.value = step.type;
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'workflow-step-remove';
  remove.textContent = '×';
  remove.title = '移除此步骤';
  remove.setAttribute('aria-label', '移除此步骤');
  remove.addEventListener('click', () => row.remove());
  const fields = document.createElement('div');
  fields.className = 'workflow-step-fields';
  const capability = document.createElement('select');
  capability.className = 'workflow-step-capability';
  capability.setAttribute('aria-label', '本地能力');
  for (const [value, label] of Object.entries(localCapabilities)) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    capability.append(option);
  }
  capability.value = step.capability || 'system.info';
  const localDirectory = document.createElement('input');
  localDirectory.className = 'workflow-step-directory';
  localDirectory.type = 'text';
  localDirectory.maxLength = 2048;
  localDirectory.placeholder = 'Git 仓库绝对路径，例如 C:\\Projects\\app';
  localDirectory.setAttribute('aria-label', 'Git 仓库目录');
  localDirectory.value = step.directory || '';
  const prompt = document.createElement('textarea');
  prompt.className = 'workflow-step-prompt';
  prompt.maxLength = 2000;
  prompt.placeholder = '描述智能体要完成的任务';
  prompt.setAttribute('aria-label', '智能体任务');
  prompt.value = step.prompt || '';
  const agent = document.createElement('select');
  agent.className = 'workflow-step-agent-target';
  agent.setAttribute('aria-label', '执行智能体');
  agent.append(new Option('跟随全局配置', ''));
  const target = document.createElement('select');
  target.className = 'workflow-step-assistant-target'; target.setAttribute('aria-label', '选择已保存的协作编排');
  target.append(new Option('选择协作编排', ''));
  for (const item of automationData.assistantTargets || []) {
    (item.kind === 'agent' ? agent : target).append(new Option(item.name, item.id));
  }
  if (target.options.length === 1) target.options[0].textContent = '请先在智能体配置中创建编排';
  if (step.type === 'agent' && step.assistantTarget) {
    agent.value = step.assistantTarget;
    if (!agent.value) {
      const missing = new Option('智能体已停用或不存在，请重新选择', step.assistantTarget);
      missing.disabled = true;
      agent.append(missing);
      missing.selected = true;
    }
  }
  if (step.type === 'assistant') target.value = step.assistantTarget || '';
  const httpFields = createHttpFields(step.type === 'http' ? step : {});
  httpFields.classList.add('workflow-http-fields');
  const update = () => {
    capability.hidden = type.value !== 'local';
    localDirectory.hidden = type.value !== 'local' || !capability.value.startsWith('git.');
    localDirectory.required = !localDirectory.hidden;
    prompt.hidden = !['agent', 'assistant'].includes(type.value);
    agent.hidden = type.value !== 'agent';
    prompt.placeholder = type.value === 'assistant' ? '说明这次调用协作编排要完成的任务' : '描述智能体要完成的任务';
    prompt.setAttribute('aria-label', type.value === 'assistant' ? '协作编排任务说明' : '智能体任务');
    target.hidden = type.value !== 'assistant'; target.required = type.value === 'assistant';
    httpFields.hidden = type.value !== 'http';
    httpFields.querySelector('.http-url').required = type.value === 'http';
  };
  type.addEventListener('change', update);
  capability.addEventListener('change', update);
  fields.append(capability, localDirectory, agent, target, prompt, httpFields);
  const options = document.createElement('details');
  options.className='tc-params';
  options.innerHTML='<summary>条件与重试</summary><div class="tc-line"><input aria-label="判断来源" placeholder="step1 / message / param.环境"><select aria-label="判断关系"><option value="contains">包含</option><option value="excludes">不包含</option><option value="equals">等于</option><option value="passed">执行成功</option><option value="failed">执行失败</option></select><input aria-label="比较值" placeholder="比较值"></div><div class="tc-line"><label>失败重试 <input type="number" min="0" max="3"> 次</label><label><input type="checkbox">失败后继续</label></div><p>来源留空则始终执行。重试会重复调用，请确认操作可安全重复。</p>';
  const [source,op,value,retries,cont] = options.querySelectorAll('input,select');
  source.value=step.condition?.source || '';
  op.value=step.condition?.op || 'contains';
  value.value=step.condition?.value || '';
  retries.value=step.retries || 0;
  cont.checked=!!step.continueOnError;
  op.onchange=()=>value.hidden=['failed','passed'].includes(op.value);
  op.onchange();
  options.open=!!(step.condition||step.retries||step.continueOnError);
  row.optionsData=()=>({condition:source.value.trim()?{source:source.value.trim(),op:op.value,value:value.value}:undefined,retries:Number(retries.value),continueOnError:cont.checked});
  fields.append(options);
  row.append(type, remove, fields);
  update();
  autoById('workflow-steps').append(row);
}

async function refreshWorkflowTargets() {
  // The workbench keeps tool drawers alive while agents are edited elsewhere.
  try {
    const { targets } = await automationRequest('/api/assistant/targets');
    automationData.assistantTargets = targets;
  } catch {
    setFormMessage('workflow-message', '智能体列表刷新失败，暂时使用上次加载的列表。', true);
  }
}

async function editWorkflow(workflow) {
  await refreshWorkflowTargets();
  if (autoById('workflow-dialog').open) return;
  autoById('tc-params').value=(workflow.parameters||[]).map(p=>(p.required?'*':'')+p.name+'='+p.value).join('\n');
  autoById('workflow-id').value = workflow.id;
  autoById('workflow-name').value = workflow.name;
  autoById('workflow-steps').replaceChildren();
  workflow.steps.forEach(addWorkflowStep);
  autoById('workflow-dialog-title').textContent = '编辑工作流';
  autoById('workflow-dialog').showModal();
  autoById('workflow-name').focus();
}

function workflowPayload(extra = {}) {
  const steps = [...document.querySelectorAll('.workflow-step')].map((row) => {
    const type = row.querySelector('.workflow-step-type').value;
    if (type === 'local') return { ...row.optionsData(),type, capability: row.querySelector('.workflow-step-capability').value, directory: row.querySelector('.workflow-step-directory').value.trim() };
    if (type === 'assistant') return { ...row.optionsData(),type, assistantTarget: row.querySelector('.workflow-step-assistant-target').value, prompt: row.querySelector('.workflow-step-prompt').value.trim() };
    if (type === 'http') return { ...row.optionsData(),type, ...readHttpFields(row.querySelector('.workflow-http-fields')) };
    const assistantTarget = row.querySelector('.workflow-step-agent-target').value;
    return { ...row.optionsData(), type, ...(assistantTarget ? { assistantTarget } : {}), prompt: row.querySelector('.workflow-step-prompt').value.trim() };
  });
  return {
    id: autoById('workflow-id').value || undefined,
    name: autoById('workflow-name').value.trim(),
    enabled: automationData.workflows.find(w=>w.id===autoById('workflow-id').value)?.enabled ?? true,
    parameters:autoById('tc-params').value.split('\n').map(s=>s.trim()).filter(Boolean).map(s=>{
      const [name,...rest]=s.split('=');
      return {name:name.replace(/^\*/,'').trim(),value:rest.join('='),required:name.startsWith('*')};
    }),
    steps,
    ...extra,
  };
}

async function saveWorkflow(payload = null) {
  try {
    const data = await automationRequest('/api/automation/workflows', {
      method: 'POST',
      body: JSON.stringify(payload || workflowPayload()),
    });
    const index = automationData.workflows.findIndex((workflow) => workflow.id === data.workflow.id);
    if (index < 0) automationData.workflows.push(data.workflow);
    else automationData.workflows[index] = data.workflow;
    renderWorkflows();
    renderRules();
    if (!payload) {
      autoById('workflow-form').reset();
      autoById('workflow-id').value = '';
      autoById('workflow-steps').replaceChildren();
      addWorkflowStep();
      autoById('workflow-dialog').close();
      setFormMessage('workflow-message', '工作流已保存。');
    }
  } catch (error) {
    setFormMessage('workflow-message', error.message, true);
  }
}

async function deleteEntry(kind, id) {
  const data = await automationRequest(`/api/automation/${kind}/${encodeURIComponent(id)}`, { method: 'DELETE' });
  if (!data.ok) return;
  automationData[kind] = automationData[kind].filter((entry) => entry.id !== id);
  if (kind === 'workflows') renderWorkflows();
  else renderRules();
}

autoById('session-expiration-mode').addEventListener('change', (event) => {
  autoById('session-custom-days-field').hidden = event.currentTarget.value !== 'custom';
});
autoById('reset-group-session').addEventListener('click', () => resetSelectedSession('group'));
autoById('reset-user-session').addEventListener('click', () => resetSelectedSession('user'));
autoById('agent-config-form').addEventListener('submit', saveAgentSettings);
autoById('agent-config-form').addEventListener('input', handleAgentConfigEdit);
autoById('agent-config-form').addEventListener('change', handleAgentConfigEdit);
for (const tab of document.querySelectorAll('[data-agent-config-tab]')) {
  tab.addEventListener('click', () => activateAgentSettingsTab(tab.dataset.agentConfigTab));
  tab.addEventListener('keydown', (event) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const tabs = [...document.querySelectorAll('[data-agent-config-tab]')].filter((item) => !item.disabled);
    const index = tabs.indexOf(tab);
    const nextIndex = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1
      : (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
    activateAgentSettingsTab(tabs[nextIndex].dataset.agentConfigTab, { focus: true });
  });
}

// Reveal the first invalid setting before the browser tries to focus it.
let agentValidationTarget = null;
autoById('agent-config-form').addEventListener('invalid', (event) => {
  if (agentValidationTarget) return;
  agentValidationTarget = event.target;
  window.setTimeout(() => { agentValidationTarget = null; }, 0);
  const panel = event.target.closest('[data-agent-config-panel]');
  if (panel) activateAgentSettingsTab(panel.dataset.agentConfigPanel);
  let parent = event.target.parentElement;
  while (parent && parent !== event.currentTarget) {
    if (parent.tagName === 'DETAILS') parent.open = true;
    parent = parent.parentElement;
  }
}, true);

autoById('add-knowledge-base').addEventListener('click', () => {
  const knowledgeBases = collectKnowledgeBases();
  if (knowledgeBases.length >= 20) return;
  knowledgeBases.push({ path: '', description: '' });
  renderKnowledgeBases(knowledgeBases);
  setAgentConfigDirty(true);
  autoById('knowledge-base-list').lastElementChild.querySelector('.knowledge-base-path').focus();
});
autoById('discard-agent-config').addEventListener('click', () => void discardAgentSettings());
autoById('ai-card-config-form').addEventListener('submit', saveAiCardSettings);
autoById('agent-select').addEventListener('change', (event) => {
  renderAgentAvailability();
  void renderModelOptions(event.currentTarget.value);
});
autoById('detect-agents').addEventListener('click', () => void detectAgents());
window.addEventListener('hashchange', () => { if (location.hash === '#agent-settings') void detectAgents(); });
autoById('agent-mode').addEventListener('change', renderAgentModeFields);
autoById('api-protocol').addEventListener('change', (event) => {
  const previousDefault = event.currentTarget.value === 'anthropic' ? API_DEFAULT_URLS.openai : API_DEFAULT_URLS.anthropic;
  const field = autoById('api-base-url');
  if (!field.value || field.value === previousDefault) field.value = API_DEFAULT_URLS[event.currentTarget.value];
});
autoById('test-api-model').addEventListener('click', async () => {
  const button = autoById('test-api-model');
  button.disabled = true;
  setFormMessage('api-test-message', '正在连接模型 API…');
  try {
    const result = await automationRequest('/api/automation/api-model/test', {
      method: 'POST',
      body: JSON.stringify({
        apiProtocol: autoById('api-protocol').value,
        apiBaseUrl: autoById('api-base-url').value,
        apiKey: autoById('api-key').value,
        apiModel: autoById('api-model').value,
      }),
    });
    setFormMessage('api-test-message', `连接成功${result.output ? `：${result.output}` : ''}`);
  } catch (error) {
    setFormMessage('api-test-message', error.message, true);
  } finally {
    button.disabled = false;
  }
});
autoById('clear-api-key').addEventListener('click', async () => {
  if (!(await window.siteDialog.confirm('确定清除当前运行端保存的模型 API Key？', {
    title: '清除 API Key', confirmLabel: '确认清除', danger: true, tone: 'danger',
  }))) return;
  try {
    const result = await automationRequest('/api/automation/settings', {
      method: 'POST',
      body: JSON.stringify({ clearApiKey: true, agentMode: 'local' }),
    });
    automationData.settings = result.settings;
    autoById('agent-mode').value = 'local';
    renderSettings();
    setFormMessage('agent-config-message', '模型 API Key 已清除，并已切回本地智能体工具。');
  } catch (error) {
    setFormMessage('agent-config-message', error.message, true);
  }
});
autoById('agent-model-select').addEventListener('change', () => {
  renderCustomModelField();
  if (!autoById('agent-model-custom-field').hidden) autoById('agent-model-custom').focus();
});
autoById('rule-action-type').addEventListener('change', setActionFields);
autoById('rule-capability').addEventListener('change', setActionFields);
autoById('central-allow-all-staff').addEventListener('change', (event) => {
  autoById('allowed-staff-ids').disabled = event.currentTarget.checked;
});
autoById('rule-form').addEventListener('submit', (event) => {
  event.preventDefault();
  void saveRule();
});
autoById('workflow-form').addEventListener('submit', (event) => {
  event.preventDefault();
  void saveWorkflow();
});
autoById('add-workflow-step').addEventListener('click', () => addWorkflowStep());
autoById('new-rule').addEventListener('click', () => {
  autoById('rule-form').reset();
  autoById('rule-id').value = '';
  autoById('rule-http-fields').replaceChildren();
  autoById('rule-dialog-title').textContent = '新建规则';
  setActionFields();
  autoById('rule-dialog').showModal();
  autoById('rule-name').focus();
});
autoById('new-workflow').addEventListener('click', async () => {
  await refreshWorkflowTargets();
  if (autoById('workflow-dialog').open) return;
  autoById('tc-params').value='';
  autoById('workflow-form').reset();
  autoById('workflow-id').value = '';
  autoById('workflow-steps').replaceChildren();
  addWorkflowStep();
  autoById('workflow-dialog-title').textContent = '新建工作流';
  autoById('workflow-dialog').showModal();
  autoById('workflow-name').focus();
});
for (const button of document.querySelectorAll('[data-close-dialog]')) {
  button.addEventListener('click', () => autoById(button.dataset.closeDialog).close());
}
for (const tab of document.querySelectorAll('[data-automation-tab]')) {
  tab.addEventListener('click', () => {
    for (const candidate of document.querySelectorAll('[data-automation-tab]')) {
      const active = candidate === tab;
      candidate.classList.toggle('active', active);
      candidate.setAttribute('aria-selected', String(active));
    }
    for (const panel of document.querySelectorAll('[data-automation-panel]')) {
      const active = panel.dataset.automationPanel === tab.dataset.automationTab;
      panel.hidden = !active;
      panel.classList.toggle('active', active);
    }
  });
}
for (const kind of ['rule', 'workflow']) {
  const render = kind === 'rule' ? renderRules : renderWorkflows;
  const filter = autoById(`${kind}-filter`);
  const scheduled = new Option('已设置定时任务', 'scheduled');
  const unscheduled = new Option('未设置定时任务', 'unscheduled');
  scheduled.disabled = unscheduled.disabled = true;
  filter.append(scheduled, unscheduled);
  document.addEventListener('automation-schedule-targets-changed', () => {
    scheduled.disabled = unscheduled.disabled = false;
    if (scheduled.selected || unscheduled.selected) render();
  });
  autoById(`${kind}-search`).addEventListener('input', render);
  filter.addEventListener('change', render);
}
autoById('preview-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const output = autoById('preview-result');
  output.textContent = '正在匹配…';
  try {
    const data = await automationRequest('/api/automation/preview', {
      method: 'POST',
      body: JSON.stringify({ text: autoById('preview-text').value }),
    });
    const preview = data.preview;
    let message = preview.message;
    if (preview.route === 'ambiguous') message = `同时匹配多条规则：${preview.rules.map((rule) => rule.name).join('、')}`;
    if (preview.route === 'rule') message = `将命中规则：${preview.rule.name}`;
    if (preview.route === 'agent') message = `没有命中本地规则，将调用：${preview.agent}`;
    output.textContent = message || '未识别的路由状态';
  } catch (error) {
    output.textContent = error.message;
  }
});
autoById('add-custom-skill').addEventListener('click', () => {
  const current = collectCustomSkills();
  if (current.length >= 30) return;
  automationData.settings.customSkills = [
    ...current,
    { id: extensionId('skill'), name: '', path: '', description: '', open: true },
  ];
  renderCustomSkills();
  setAgentConfigDirty(true);
  autoById('custom-skill-list').lastElementChild?.querySelector('.custom-skill-name')?.focus();
});
autoById('add-custom-mcp').addEventListener('click', () => {
  const current = collectCustomMcps();
  if (current.length >= 20) return;
  automationData.settings.customMcps = [
    ...current,
    { id: extensionId('custom'), name: '', type: 'stdio', command: '', args: [], env: {}, headers: {}, enabled: false, open: true },
  ];
  renderCustomMcps();
  setAgentConfigDirty(true);
  autoById('custom-mcp-list').lastElementChild?.querySelector('.custom-mcp-name')?.focus();
});
window.addEventListener('beforeunload', (event) => {
  if (!agentConfigDirty) return;
  event.preventDefault();
  event.returnValue = '';
});
document.addEventListener('click', async (event) => {
  const link = event.target.closest('.nav-subitem');
  if (!link || !agentConfigDirty || link.hash === '#console') return;
  event.preventDefault();
  if (!(await window.siteDialog.confirm('智能体配置还有未保存的修改，确定放弃修改并离开吗？', {
    title: '放弃未保存修改', confirmLabel: '放弃并离开', danger: true, tone: 'warning',
  }))) return;
  setAgentConfigDirty(false);
  await loadAutomation();
  window.location.hash = link.hash;
}, true);
window.refreshAutomation = loadAutomation;
autoById('rule-workflow').replaceChildren();
addWorkflowStep();
function isAgentConfigurationRoute() {
  return ['', '#', '#console', '#agent-settings', '#robot-settings'].includes(window.location.hash);
}
if (isAgentConfigurationRoute()) void loadAutomation();
window.addEventListener('hashchange', () => {
  if (isAgentConfigurationRoute()) void loadAutomation();
});
