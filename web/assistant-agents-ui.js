(() => {
  'use strict';
  if (window.embeddedTool && window.embeddedTool !== 'assistant-agents') return;
  const byId = id => document.getElementById(id);
  if (!byId('assistant-agent-list')) return;
  const CUSTOM_MODEL = '__custom__';
  const engineLabels = { claude: 'Claude Code', codex: 'Codex', opencode: 'OpenCode', tddc: 'TDDC', api: '模型 API' };
  let agents = [];
  let groups = [];
  let resources = {};
  let activeKind = 'agent';
  let activeAgentId = '';
  let activeGroupId = '';
  let modelOptionsRequestId = 0;
  const UNGROUPED_ID = '__ungrouped__';
  const icons = { folder: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M3 7V5a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v12H3zM3 9h16"/></svg>' };

  async function request(url, options = {}) {
    const response = await fetch(url, { ...options, headers: { 'content-type': 'application/json', ...(options.headers || {}) } });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || `请求失败 (${response.status})`);
    return data;
  }

  async function load() {
    try {
      const data = await request('/api/assistant/agents');
      agents = data.agents || []; groups = data.groups || []; resources = data.resources || {};
      render(); window.refreshAssistantTargets?.();
    } catch (error) { byId('assistant-agent-notice').textContent = `读取智能体失败：${error.message}`; }
  }
  window.loadAssistantAgents = load;

  function fillAssistantTargets(select, targets, value) {
    select.replaceChildren(new Option('通用助手', 'project'));
    for (const kind of ['agent', 'orchestration']) {
      const options = targets.filter(agent => agent.kind === kind);
      if (!options.length) continue;
      const group = document.createElement('optgroup'); group.label = kind === 'agent' ? '智能体' : '协作编排';
      for (const agent of options) group.append(new Option(agent.name, agent.id));
      select.append(group);
    }
    select.value = value || 'project';
    if (select.selectedIndex < 0) {
      const unavailable = new Option('已停用或删除，请重新选择', value);
      unavailable.disabled = true;
      unavailable.dataset.unavailableTarget = 'true';
      select.append(unavailable);
      select.value = value;
    }
  }
  window.fillAssistantTargets = fillAssistantTargets;

  function renderAssistantTargetOptions(targets) {
    const select = byId('assistant-target-select');
    fillAssistantTargets(select, targets, select.value);
    select.dataset.targetsLoaded = 'true';
    delete select.dataset.targetsError;
    window.dispatchEvent(new Event('assistant-targets-updated'));
  }

  window.loadAssistantTargets = async () => {
    try {
      const data = await request('/api/assistant/targets');
      renderAssistantTargetOptions(data.targets || []);
      return data.targets || [];
    } catch {
      byId('assistant-target-select').dataset.targetsError = 'true';
      window.dispatchEvent(new Event('assistant-targets-updated'));
    }
  };

  function renderCreationOptions(list) {
    if (!list) return;
    list.replaceChildren();
    const heading = document.createElement('div'); heading.className = 'assistant-agent-detail-heading';
    const title = document.createElement('h2');
    const description = document.createElement('p');
    if (activeKind === 'agent') return;
    if (agents.filter(agent => agent.kind === 'agent' && agent.enabled).length < 2) {
      const empty = document.createElement('div'); empty.className = 'assistant-agent-option-empty';
      const message = document.createElement('p'); message.textContent = '先创建并启用至少两个智能体，再为它们配置协作方式。';
      const create = document.createElement('button'); create.type = 'button'; create.className = 'primary-button'; create.textContent = '创建智能体';
      create.addEventListener('click', () => { activeKind = 'agent'; render(); void openEditor(); });
      empty.append(message, create); list.append(empty); return;
    }
    title.textContent = '创建协作编排';
    description.textContent = '选择固定顺序，或按交付结果安排参与角色。';
    heading.append(title, description); list.append(heading);
    for (const option of [
        { mode: 'sequential', name: '固定顺序', description: '每个成员按设定顺序执行，并接收前序交付。', detail: '适合步骤明确的重复任务' },
        { mode: 'autonomous', name: '自主协作', description: '根据交付结果安排后续角色，可继续返工和复验。', detail: '最多调用 20 次' },
    ]) {
      const button = document.createElement('button'); button.type = 'button'; button.className = 'assistant-agent-creation-option assistant-team-template';
      const copy = document.createElement('span'); copy.className = 'assistant-agent-option-copy';
      const templateTitle = document.createElement('strong'); templateTitle.textContent = option.name;
      const templateDescription = document.createElement('small'); templateDescription.textContent = option.description;
      const detail = document.createElement('small'); detail.className = 'assistant-agent-option-detail'; detail.textContent = option.detail;
      copy.append(templateTitle, templateDescription, detail);
      const action = document.createElement('span'); action.className = 'assistant-agent-option-action'; action.textContent = '开始配置';
      button.append(copy, action); button.addEventListener('click', () => void openEditor(null, option.mode)); list.append(button);
    }
  }

  function render() {
    for (const button of document.querySelectorAll('[data-assistant-agent-kind]')) button.setAttribute('aria-pressed', String(button.dataset.assistantAgentKind === activeKind));
    byId('assistant-agent-add').lastElementChild.textContent = activeKind === 'agent' ? '新建智能体' : '新建协作编排';
    byId('assistant-agent-count').textContent = String(agents.filter(agent => agent.kind === 'agent').length);
    byId('assistant-orchestration-count').textContent = String(agents.filter(agent => agent.kind === 'orchestration').length);
    byId('assistant-agents-count').textContent = `${agents.filter(agent => agent.enabled).length} 个已启用`;
    const search = byId('assistant-agent-search').value.trim().toLowerCase();
    renderGroupFilter();
    const items = agents.filter(agent => agent.kind === activeKind
      && (!activeGroupId || (activeGroupId === UNGROUPED_ID ? !agent.groupId : agent.groupId === activeGroupId))
      && `${agent.name} ${agent.description}`.toLowerCase().includes(search));
    const list = byId('assistant-agent-list'); list.replaceChildren();
    activeAgentId = items.some(agent => agent.id === activeAgentId) ? activeAgentId : items[0]?.id || '';
    if (!items.length) {
      const empty = document.createElement('p'); empty.className = 'assistant-agent-empty';
      empty.textContent = search ? '没有匹配的配置' : activeGroupId === UNGROUPED_ID ? '未分组中暂无配置' : activeGroupId ? '此分组暂无配置' : '暂无配置';
      list.append(empty);
    }
    for (const agent of items) {
      const row = document.createElement('div'); row.className = `assistant-agent-list-row${agent.id === activeAgentId ? ' selected' : ''}`;
      const item = document.createElement('button'); item.type = 'button'; item.className = `assistant-agent-card${agent.enabled ? '' : ' disabled'}${agent.id === activeAgentId ? ' selected' : ''}`;
      item.setAttribute('aria-pressed', String(agent.id === activeAgentId));
      item.addEventListener('click', () => { activeAgentId = agent.id; render(); });
      const copy = document.createElement('span'); copy.className = 'assistant-agent-card-copy';
      const name = document.createElement('strong'); name.textContent = agent.name;
      const description = document.createElement('small'); description.textContent = agent.description || (agent.kind === 'orchestration' ? agent.mode === 'autonomous' ? '自主协作' : `${agent.steps.length} 个顺序步骤` : '未填写简介');
      copy.append(name, description);
      const status = document.createElement('span'); status.className = `assistant-agent-state ${agent.enabled ? 'enabled' : ''}`; status.textContent = agent.enabled ? '启用' : '停用';
      const detail = document.createElement('small'); detail.className = 'assistant-agent-card-detail';
      detail.textContent = agent.kind === 'orchestration' ? agent.mode === 'autonomous'
        ? `${agent.members.length} 名成员 · 最多 ${agent.maxTurns} 次`
        : `${agent.steps.length} 个步骤`
        : `${resources.engines?.find(engine => engine === agent.engine)?.replace('inherit', resources.globalEngine || '默认') || '默认'} · ${agent.accessMode === 'read-only' ? '只读审查' : '开发权限'}`;
      item.append(copy, status, detail);
      const more = document.createElement('details'); more.className = 'assistant-agent-more';
      const moreButton = document.createElement('summary'); moreButton.setAttribute('aria-label', `更多操作：${agent.name}`); moreButton.title = '更多操作';
      moreButton.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="5" cy="12" r="1.5"></circle><circle cx="12" cy="12" r="1.5"></circle><circle cx="19" cy="12" r="1.5"></circle></svg>';
      const menu = document.createElement('div'); menu.className = 'assistant-agent-more-menu'; menu.setAttribute('role', 'menu');
      const edit = document.createElement('button'); edit.type = 'button'; edit.setAttribute('role', 'menuitem'); edit.textContent = '编辑'; edit.addEventListener('click', () => { more.open = false; void openEditor(agent); });
      const toggle = document.createElement('button'); toggle.type = 'button'; toggle.setAttribute('role', 'menuitem'); toggle.textContent = agent.enabled ? '停用' : '启用'; toggle.addEventListener('click', () => { more.open = false; void save({ ...agent, enabled: !agent.enabled }); });
      const remove = document.createElement('button'); remove.type = 'button'; remove.setAttribute('role', 'menuitem'); remove.className = 'danger'; remove.textContent = '删除'; remove.addEventListener('click', () => { more.open = false; void deleteAgent(agent); });
      menu.append(edit, toggle, remove); more.append(moreButton, menu);
      row.append(item, more); list.append(row);
    }
    renderDetail(items.find(agent => agent.id === activeAgentId) || null, Boolean(search && !items.length));
  }

  function renderGroupFilter() {
    const select = byId('assistant-agent-group-filter');
    const selected = activeGroupId;
    const kindAgents = agents.filter(agent => agent.kind === activeKind);
    const counts = new Map();
    for (const agent of kindAgents) if (agent.groupId) counts.set(agent.groupId, (counts.get(agent.groupId) || 0) + 1);
    select.replaceChildren(new Option(`全部分组 (${kindAgents.length})`, ''));
    select.append(new Option(`未分组 (${kindAgents.filter(agent => !agent.groupId).length})`, UNGROUPED_ID));
    for (const group of groups) select.append(new Option(`${group.name} (${counts.get(group.id) || 0})`, group.id));
    const valid = ['', UNGROUPED_ID, ...groups.map(group => group.id)];
    activeGroupId = valid.includes(selected) ? selected : '';
    select.value = activeGroupId;
  }

  function appendDetailSection(root, title, content, className = '') {
    const section = document.createElement('section'); section.className = `assistant-agent-info-section ${className}`.trim();
    const heading = document.createElement('h3'); heading.textContent = title;
    section.append(heading, content); root.append(section);
  }

  function renderMarkdown(target, source) {
    const text = String(source || '');
    if (window.marked && window.DOMPurify) {
      const html = window.marked.parse(text, { gfm: true, breaks: false });
      target.innerHTML = window.DOMPurify.sanitize(html, {
        USE_PROFILES: { html: true },
        FORBID_TAGS: ['img', 'video', 'audio', 'iframe', 'form', 'input', 'style'],
      });
      window.MarkdownMath?.render(target);
    } else { target.classList.add('plain-text'); target.textContent = text; }
  }

  function renderDetail(agent, searchEmpty = false) {
    const root = byId('assistant-agent-detail'); root.replaceChildren();
    if (agent) {
      const heading = document.createElement('div'); heading.className = 'assistant-agent-detail-top';
      const titleGroup = document.createElement('div'); titleGroup.className = 'assistant-agent-detail-title';
      const title = document.createElement('h2'); title.textContent = agent.name;
      const description = document.createElement('div'); description.className = 'assistant-agent-summary assistant-agent-markdown';
      renderMarkdown(description, agent.description || '未填写简介');
      const badges = document.createElement('div'); badges.className = 'assistant-agent-badges';
      const kindBadge = document.createElement('span'); kindBadge.className = 'assistant-agent-badge'; kindBadge.textContent = agent.kind === 'agent' ? '智能体' : agent.mode === 'autonomous' ? '自主协作' : '固定顺序';
      const stateBadge = document.createElement('span'); stateBadge.className = `assistant-agent-badge ${agent.enabled ? 'enabled' : 'disabled'}`; stateBadge.textContent = agent.enabled ? '已启用' : '已停用';
      badges.append(kindBadge, stateBadge); titleGroup.append(badges, title, description);
      heading.append(titleGroup); root.append(heading);
      if (agent.kind === 'agent') renderAgentDetail(root, agent);
      else if (agent.mode === 'autonomous') renderAutonomousDetail(root, agent);
      else renderSequentialDetail(root, agent);
      return;
    }
    if (searchEmpty) {
      const empty = document.createElement('div'); empty.className = 'assistant-agent-detail-empty';
      const message = document.createElement('p'); message.textContent = '没有符合搜索条件的配置'; empty.append(message); root.append(empty); return;
    }
    if (activeKind === 'orchestration') {
      const options = document.createElement('div'); options.className = 'assistant-agent-creation-options';
      root.append(options);
      renderCreationOptions(options);
      return;
    }
    const empty = document.createElement('div'); empty.className = 'assistant-agent-detail-empty';
    const message = document.createElement('p'); message.textContent = '暂无智能体，点击左侧“新建智能体”从空白配置开始。';
    empty.append(message); root.append(empty);
  }

  function renderAgentDetail(root, agent) {
    const effectiveEngine = agent.engine === 'inherit' ? resources.globalEngine || '默认' : agent.engine === 'api' ? '模型 API' : agent.engine;
    const meta = document.createElement('div'); meta.className = 'assistant-agent-profile-meta';
    for (const valueText of [effectiveEngine, agent.accessMode === 'read-only' ? '只读审查' : '开发权限']) {
      const item = document.createElement('span'); item.className = 'assistant-agent-meta-item'; item.textContent = valueText; meta.append(item);
    }
    root.append(meta);

    const statsContent = document.createElement('div'); statsContent.className = 'assistant-agent-stats-content';
    const loading = document.createElement('p'); loading.className = 'assistant-agent-stats-status'; loading.textContent = '正在加载使用统计…';
    statsContent.append(loading);
    appendDetailSection(root, '使用统计', statsContent, 'assistant-agent-stats-layout');
    void renderAgentStats(statsContent, agent.id);

    const profileLayout = document.createElement('div');
    profileLayout.className = 'assistant-agent-profile-layout';
    const instructions = document.createElement('div');
    instructions.className = 'assistant-agent-instructions-preview assistant-agent-markdown';
    renderMarkdown(instructions, agent.instructions || '尚未填写行为要求');
    appendDetailSection(profileLayout, '职责说明', instructions, 'profile-instructions-section');
    const resourcesList = document.createElement('div');
    resourcesList.className = 'assistant-agent-resource-groups';
    const toolIds = agent.toolIds === null ? resources.tools?.map(item => item.id) || [] : agent.toolIds;
    const selectedTools = (resources.tools || []).filter(item => toolIds.includes(item.id)).map(item => item.name);
    const selectedSkills = (resources.skills || []).filter(item => agent.skillIds?.includes(item.id)).map(item => item.name);
    for (const [labelText, names] of [['可用工具', selectedTools], ['启用 Skill', selectedSkills]]) {
      const group = document.createElement('div');
      group.className = 'assistant-agent-resource-group';
      const label = document.createElement('strong');
      label.textContent = labelText;
      const values = document.createElement('div');
      values.className = 'assistant-agent-chip-list';
      for (const name of names.length ? names : ['未配置']) {
        const chip = document.createElement('span');
        chip.className = `assistant-agent-chip${name === '未配置' ? ' muted' : ''}`;
        chip.textContent = name;
        values.append(chip);
      }
      group.append(label, values);
      resourcesList.append(group);
    }
    appendDetailSection(profileLayout, '执行资源', resourcesList, 'resources-section');
    root.append(profileLayout);
  }

  async function renderAgentStats(container, agentId) {
    container.setAttribute('aria-busy', 'true');
    try {
      const { stats } = await request(`/api/assistant/agent-stats?agentId=${encodeURIComponent(agentId)}`);
      // Every render owns its own container. A late response must never append
      // content to the shared detail root after another role has been selected.
      if (!container.isConnected) return;
      const grid = document.createElement('div'); grid.className = 'assistant-agent-stats-grid';
      grid.append(
        createStatCard('totalExecutions', stats.totalExecutions, '调用次数', `执行中 ${stats.runningExecutions} · 已中止 ${stats.stoppedExecutions}`),
        createStatCard('activeConversations', stats.activeConversations, '涉及会话', '调用过此智能体的会话'),
        createStatCard('recentActivityCount', stats.recentActivityCount, '近 7 天调用', '最近七天的调用次数'),
        createStatCard('successRate', stats.successRate == null ? '—' : `${stats.successRate}%`, '正常完成率', `完成 ${stats.successfulExecutions} · 失败 ${stats.failedExecutions}`),
      );
      const footer = document.createElement('div'); footer.className = 'assistant-agent-stats-footer';
      const scope = document.createElement('span'); scope.textContent = '按当前保留的在线助手直接调用记录统计';
      scope.title = '不包含协作编排中的成员调用；删除会话后，对应记录不再计入。正常完成表示调用正常结束，不代表任务验收通过。';
      const lastActive = document.createElement('time'); lastActive.dataset.statType = 'lastActiveDate';
      lastActive.textContent = stats.lastActiveDate ? `最近调用：${new Date(stats.lastActiveDate).toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })}` : '尚未调用';
      if (stats.lastActiveDate) lastActive.dateTime = stats.lastActiveDate;
      footer.append(scope, lastActive); container.replaceChildren(grid, footer);
    } catch (error) {
      if (!container.isConnected) return;
      const message = document.createElement('p'); message.className = 'assistant-agent-stats-status error'; message.textContent = `统计加载失败：${error.message}`;
      const retry = document.createElement('button'); retry.type = 'button'; retry.className = 'log-text-button'; retry.textContent = '重试';
      retry.addEventListener('click', () => { retry.disabled = true; void renderAgentStats(container, agentId); });
      message.append(retry); container.replaceChildren(message);
    } finally { container.removeAttribute('aria-busy'); }
  }

  function createStatCard(dataAttr, value, title, description) {
    const card = document.createElement('div');
    card.className = 'assistant-agent-stat-card';
    card.setAttribute('data-stat-type', dataAttr);

    const cardContent = document.createElement('div');
    cardContent.className = 'assistant-agent-stat-content';

    const statValue = document.createElement('div');
    statValue.className = 'assistant-agent-stat-value';
    statValue.textContent = String(value);

    const statTitle = document.createElement('div');
    statTitle.className = 'assistant-agent-stat-label';
    statTitle.textContent = title;

    const statDescription = document.createElement('small');
    statDescription.className = 'assistant-agent-stat-description';
    statDescription.textContent = description;

    cardContent.append(statTitle, statValue, statDescription);
    card.append(cardContent);
    return card;
  }

  function renderSequentialDetail(root, agent) {
    const flow = document.createElement('div'); flow.className = 'assistant-agent-flow';
    const start = document.createElement('span'); start.className = 'assistant-agent-flow-terminal'; start.textContent = '开始'; flow.append(start);
    agent.steps.forEach((step, index) => {
      const profile = agents.find(item => item.id === step.agentId);
      const connector = document.createElement('span'); connector.className = 'assistant-agent-flow-connector'; connector.setAttribute('aria-hidden', 'true'); flow.append(connector);
      const node = document.createElement('article'); node.className = 'assistant-agent-flow-node';
      const stepLabel = document.createElement('div'); stepLabel.className = 'assistant-agent-flow-node-heading';
      const number = document.createElement('span'); number.className = 'assistant-agent-flow-index'; number.textContent = String(index + 1).padStart(2, '0');
      const role = document.createElement('small'); role.textContent = '执行角色'; stepLabel.append(number, role);
      const name = document.createElement('strong'); name.textContent = profile?.name || '智能体缺失';
      const prompt = document.createElement('div'); prompt.className = 'assistant-agent-markdown assistant-agent-flow-prompt';
      renderMarkdown(prompt, step.prompt);
      node.append(stepLabel, name, prompt); flow.append(node);
    });
    const finishConnector = document.createElement('span'); finishConnector.className = 'assistant-agent-flow-connector'; finishConnector.setAttribute('aria-hidden', 'true');
    const finish = document.createElement('span'); finish.className = 'assistant-agent-flow-terminal'; finish.textContent = '完成';
    flow.append(finishConnector, finish);
    appendDetailSection(root, '执行顺序', flow, 'flow-section');
  }

  function renderAutonomousDetail(root, agent) {
    const meta = document.createElement('p'); meta.className = 'assistant-team-meta'; meta.textContent = `自主协作 · 最多调用成员 ${agent.maxTurns} 次`;
    root.append(meta);
    const instructions = document.createElement('div'); instructions.className = 'assistant-agent-instructions-preview assistant-agent-markdown';
    renderMarkdown(instructions, agent.instructions || '根据任务进展选择成员，直至完成目标。');
    appendDetailSection(root, '协作目标', instructions, 'team-goal-section');
    const teamFlow = document.createElement('div'); teamFlow.className = 'assistant-team-flow';
    const coordinator = document.createElement('article'); coordinator.className = 'assistant-team-coordinator';
    const coordinatorMark = document.createElement('span'); coordinatorMark.className = 'assistant-team-coordinator-mark'; coordinatorMark.textContent = '调度';
    const coordinatorCopy = document.createElement('div'); coordinatorCopy.className = 'assistant-team-member-copy';
    const coordinatorName = document.createElement('strong'); coordinatorName.textContent = '协作协调者';
    const coordinatorDescription = document.createElement('p'); coordinatorDescription.textContent = '检查交付结果并选择下一位成员';
    const coordinatorEngine = document.createElement('small'); coordinatorEngine.textContent = `${resources.globalEngine || '默认引擎'} · 只读`;
    coordinatorCopy.append(coordinatorName, coordinatorDescription, coordinatorEngine);
    coordinator.append(coordinatorMark, coordinatorCopy);
    teamFlow.append(coordinator);
    const connector = document.createElement('span'); connector.className = 'assistant-team-flow-connector'; connector.setAttribute('aria-hidden', 'true'); teamFlow.append(connector);
    const members = document.createElement('div'); members.className = 'assistant-team-member-grid';
    agent.members.forEach((id, index) => {
      const profile = agents.find(item => item.id === id);
      const member = document.createElement('article'); member.className = 'assistant-team-member-card';
      const number = document.createElement('span'); number.className = 'assistant-team-member-index'; number.textContent = String(index + 1).padStart(2, '0');
      const copy = document.createElement('div'); copy.className = 'assistant-team-member-copy';
      const name = document.createElement('strong'); name.textContent = profile?.name || '智能体缺失';
      const role = document.createElement('p'); role.textContent = profile?.description || '未填写职责说明';
      const mode = document.createElement('small'); mode.textContent = profile?.accessMode === 'read-only' ? '只读审查' : '开发权限';
      copy.append(name, role, mode); member.append(number, copy); members.append(member);
    });
    const pool = document.createElement('section'); pool.className = 'assistant-team-pool';
    const poolHeading = document.createElement('div'); poolHeading.className = 'assistant-team-pool-heading';
    const poolTitle = document.createElement('strong'); poolTitle.textContent = '参与角色';
    const poolCount = document.createElement('small'); poolCount.textContent = `${agent.members.length} 名`;
    poolHeading.append(poolTitle, poolCount); pool.append(poolHeading, members); teamFlow.append(pool);
    appendDetailSection(root, '协作关系', teamFlow, 'members-section');
  }

  function appendOptionRows(root, items, selected, checkboxClass) {
    root.replaceChildren();
    if (!items.length) { const empty = document.createElement('small'); empty.className = 'assistant-agent-options-empty'; empty.textContent = '当前没有已配置的选项'; root.append(empty); return; }
    for (const item of items) {
      const label = document.createElement('label'); label.className = 'assistant-agent-option';
      const checkbox = document.createElement('input'); checkbox.type = 'checkbox'; checkbox.className = checkboxClass; checkbox.value = item.id; checkbox.checked = selected == null || selected.includes(item.id);
      const name = document.createElement('span'); name.textContent = item.name;
      label.append(checkbox, name);
      if (item.description) { const description = document.createElement('small'); description.textContent = item.description; label.append(description); }
      root.append(label);
    }
  }

  function appendStep(step = {}) {
    const agentsList = agents.filter(agent => agent.kind === 'agent' && (agent.enabled || agent.id === step.agentId));
    const row = document.createElement('div'); row.className = 'assistant-agent-step';
    const heading = document.createElement('strong'); heading.className = 'assistant-agent-step-number'; heading.textContent = `${byId('assistant-orchestration-steps').children.length + 1}`;
    const target = document.createElement('select'); target.className = 'assistant-agent-step-target'; target.setAttribute('aria-label', '步骤智能体');
    target.append(new Option(agentsList.length ? '选择智能体' : '请先创建并启用智能体', ''));
    for (const agent of agentsList) target.append(new Option(agent.name, agent.id)); target.value = step.agentId || '';
    const remove = document.createElement('button'); remove.type = 'button'; remove.className = 'assistant-agent-step-remove'; remove.textContent = '×'; remove.title = '移除步骤'; remove.addEventListener('click', () => { row.remove(); renumberSteps(); });
    const prompt = document.createElement('textarea'); prompt.className = 'assistant-agent-step-prompt'; prompt.maxLength = 4000; prompt.rows = 2; prompt.placeholder = '描述这个角色需要完成的任务'; prompt.value = step.prompt || '';
    row.append(heading, target, remove, prompt); byId('assistant-orchestration-steps').append(row);
  }

  function renumberSteps() { [...byId('assistant-orchestration-steps').children].forEach((row, index) => { row.querySelector('.assistant-agent-step-number').textContent = String(index + 1); }); }

  function updateOrchestrationMode() {
    const autonomous = byId('assistant-orchestration-mode').value === 'autonomous';
    byId('assistant-orchestration-sequential-fields').hidden = autonomous;
    byId('assistant-agent-autonomous-fields').hidden = !autonomous;
    const coordinatorSupported = ['codex', 'claude', 'api'].includes(resources.globalEngine);
    byId('assistant-team-engine-note').textContent = coordinatorSupported
      ? `协调者使用当前全局引擎（${resources.globalEngine}），仅负责调度，不会直接操作项目。`
      : '当前全局引擎不支持只读调度，请先在智能配置中切换到 Codex、Claude Code 或模型 API。';
    byId('assistant-team-engine-note').classList.toggle('unsupported', !coordinatorSupported);
  }

  function updateCustomModelField() {
    const custom = byId('assistant-role-model-select').value === CUSTOM_MODEL;
    byId('assistant-agent-model-custom-field').hidden = !custom;
    byId('assistant-role-model-custom').required = custom;
  }

  async function updateRoleModelOptions(engine, selectedModel = '') {
    const field = byId('assistant-agent-model-field');
    const select = byId('assistant-role-model-select');
    const customField = byId('assistant-agent-model-custom-field');
    const customInput = byId('assistant-role-model-custom');
    const status = byId('assistant-role-model-status');
    const requestId = ++modelOptionsRequestId;
    field.hidden = engine === 'inherit';
    customField.hidden = true;
    customInput.required = false;
    status.textContent = '';
    if (engine === 'inherit') return;

    const defaultOption = new Option('使用 CLI 默认模型', '');
    const customOption = new Option('自定义模型标识…', CUSTOM_MODEL);
    select.replaceChildren(defaultOption, customOption);
    select.value = selectedModel ? CUSTOM_MODEL : '';
    customInput.value = selectedModel;
    select.disabled = true;
    let models = [];
    if (engine === 'opencode' || engine === 'tddc') {
      status.textContent = `正在读取 ${engineLabels[engine]} 模型列表…`;
      try {
        const data = await request(`/api/automation/models?agent=${encodeURIComponent(engine)}`);
        models = data.models || [];
        status.textContent = `已读取 ${models.length} 个模型`;
      } catch (error) {
        status.textContent = `${error.message}；可使用 CLI 默认模型或自定义模型标识。`;
      }
    } else status.textContent = '该智能体不提供模型列表，可使用 CLI 默认模型或自定义模型标识。';
    if (requestId !== modelOptionsRequestId) return;

    select.replaceChildren(new Option('使用 CLI 默认模型', ''));
    for (const model of models) select.append(new Option(model, model));
    select.append(new Option('自定义模型标识…', CUSTOM_MODEL));
    const isPreset = models.includes(selectedModel);
    select.value = selectedModel && isPreset ? selectedModel : selectedModel ? CUSTOM_MODEL : '';
    customInput.value = selectedModel && !isPreset ? selectedModel : '';
    select.disabled = false;
    updateCustomModelField();
  }

  async function openEditor(agent = null, orchestrationMode = 'sequential') {
    const kind = agent?.kind || activeKind;
    const form = byId('assistant-agent-form');
    form.reset();
    byId('assistant-agent-id').value = agent?.id || '';
    byId('assistant-agent-kind').value = kind;
    byId('assistant-agent-name').value = agent?.name || '';
    byId('assistant-agent-description').value = agent?.description || '';
    const groupSelect = byId('assistant-agent-group');
    groupSelect.replaceChildren(new Option('未分组', ''));
    for (const group of groups) groupSelect.append(new Option(group.name, group.id));
    groupSelect.value = agent?.groupId || '';
    byId('assistant-agent-dialog-title').textContent = agent ? (kind === 'agent' ? '编辑智能体' : '编辑协作编排') : (kind === 'agent' ? '新建智能体' : '新建协作编排');
    byId('assistant-agent-dialog-description').textContent = kind === 'agent' ? '配置行为要求、可用工具与执行方式。' : '选择固定顺序，或根据交付结果安排参与角色。';
    byId('assistant-agent-config-fields').hidden = kind !== 'agent';
    byId('assistant-orchestration-fields').hidden = kind !== 'orchestration';
    byId('assistant-orchestration-mode').value = agent?.mode || orchestrationMode;
    byId('assistant-team-instructions').value = agent?.instructions || '';
    byId('assistant-team-max-turns').value = String(agent?.maxTurns || 8);
    const teamMembers = agents.filter(profile => profile.kind === 'agent' && (profile.enabled || agent?.members?.includes(profile.id)));
    appendOptionRows(byId('assistant-team-members'), teamMembers.map(profile => ({ id: profile.id, name: `${profile.name}${profile.enabled ? '' : '（已停用）'}`, description: profile.description })), agent?.members || [], 'assistant-team-member-checkbox');
    updateOrchestrationMode();
    const globalEngineLabel = engineLabels[resources.globalEngine] || resources.globalEngine || '默认';
    const engineSelect = byId('assistant-role-engine');
    engineSelect.replaceChildren(new Option(`跟随智能配置（${globalEngineLabel}）`, 'inherit'));
    for (const engine of resources.engines || []) engineSelect.append(new Option(engineLabels[engine] || engine, engine));
    const requestedEngine = agent?.engine || 'inherit';
    const selectedEngine = requestedEngine === 'inherit' || resources.engines?.includes(requestedEngine) ? requestedEngine : 'inherit';
    engineSelect.value = selectedEngine;
    void updateRoleModelOptions(selectedEngine, selectedEngine === 'inherit' ? '' : agent?.model || '');
    byId('assistant-role-access').value = agent?.accessMode || 'standard';
    const effectiveEngine = byId('assistant-role-engine').value === 'inherit' ? resources.globalEngine : byId('assistant-role-engine').value;
    byId('assistant-role-access').disabled = !['codex', 'claude', 'api'].includes(effectiveEngine);
    byId('assistant-role-instructions').value = agent?.instructions || '';
    byId('assistant-role-instructions').required = kind === 'agent';
    appendOptionRows(byId('assistant-agent-tools'), resources.tools || [], agent?.toolIds, 'assistant-agent-tool-checkbox');
    appendOptionRows(byId('assistant-agent-skills'), resources.skills || [], agent?.skillIds || [], 'assistant-agent-skill-checkbox');
    const steps = byId('assistant-orchestration-steps'); steps.replaceChildren();
    for (const step of agent?.steps || []) appendStep(step);
    byId('assistant-agent-dialog-message').textContent = '';
    byId('assistant-agent-dialog').showModal();
    requestAnimationFrame(() => byId('assistant-agent-name').focus());
  }

  async function requestDraft(kind, prompt) {
    return request('/api/assistant/agents/draft', { method: 'POST', body: JSON.stringify({ kind, prompt }) });
  }

  async function describeAndDraft(kind) {
    const description = await window.siteDialog.prompt(
      kind === 'orchestration' ? '描述需要完成的目标、验收标准和可用角色分工。' : '描述这个智能体负责什么、需要遵守哪些规则。',
      '', { title: kind === 'orchestration' ? 'AI 起草协作编排' : 'AI 起草智能体', inputLabel: '需求描述', confirmLabel: '生成草稿', multiline: true },
    );
    if (description === null || !description.trim()) return;
    const button = byId('assistant-agent-ai-draft');
    const previous = button.textContent; button.disabled = true; button.textContent = '正在生成…';
    byId('assistant-agent-dialog-message').textContent = '';
    try {
      const { draft } = await requestDraft(kind, `${description.trim()}\n\n当前选择的协作方式：${byId('assistant-orchestration-mode').value === 'autonomous' ? '自主协作' : '固定顺序'}。请按此方式生成。`);
      fillDraft(kind, draft);
      byId('assistant-agent-dialog-message').textContent = '草稿已生成，请检查和调整后再保存。';
    } catch (error) { byId('assistant-agent-dialog-message').textContent = error.message; }
    finally { button.disabled = false; button.textContent = previous; }
  }

  function fillDraft(kind, draft) {
    byId('assistant-agent-name').value = draft.name || '';
    byId('assistant-agent-description').value = draft.description || '';
    if (kind === 'agent') {
      byId('assistant-role-instructions').value = draft.instructions || '';
      return;
    }
    byId('assistant-orchestration-mode').value = draft.mode || 'sequential';
    updateOrchestrationMode();
    if (draft.mode === 'autonomous') {
      byId('assistant-team-instructions').value = draft.instructions || '';
      byId('assistant-team-max-turns').value = String(draft.maxTurns || 8);
      byId('assistant-team-members').querySelectorAll('input').forEach(input => { input.checked = (draft.members || []).includes(input.value); });
    } else {
      const list = byId('assistant-orchestration-steps'); list.replaceChildren();
      for (const step of (draft.steps || [])) appendStep(step);
    }
  }

  async function generateBehaviorRequirements(kind = 'agent') {
    const orchestration = kind === 'orchestration';
    const field = byId(orchestration ? 'assistant-team-instructions' : 'assistant-role-instructions');
    const userPrompt = await window.siteDialog.prompt(orchestration
      ? '描述协作目标、交付标准，以及角色交接或返工处理要求。'
      : '描述这个智能体要处理的任务，或补充希望写进要求的约束。', '', {
      title: orchestration ? 'AI 生成协作目标与要求' : 'AI 生成行为要求', inputLabel: '任务与补充要求', confirmLabel: '生成', multiline: true,
    });
    if (userPrompt === null || !userPrompt.trim()) return;
    const button = byId(orchestration ? 'assistant-team-ai-instructions' : 'assistant-agent-ai-instructions');
    const previous = button.textContent; button.disabled = true; button.textContent = '生成中…';
    try {
      const context = orchestration ? [
        '协作方式：自主协作',
        `参与角色：${[...byId('assistant-team-members').querySelectorAll('input:checked')].map(input => {
          const agent = agents.find(item => item.id === input.value);
          return agent ? `${agent.name}：${agent.description || '未填写简介'}` : '';
        }).filter(Boolean).join('；') || '尚未选择'}`,
        `最多调用成员次数：${byId('assistant-team-max-turns').value}`,
      ] : [];
      const prompt = [`${orchestration ? '编排' : '智能体'}名称：${byId('assistant-agent-name').value.trim() || '未命名'}`, `简介：${byId('assistant-agent-description').value.trim() || '未填写'}`, ...context, `用户补充：${userPrompt.trim()}`, `现有${orchestration ? '协作目标与要求' : '行为要求'}：${field.value.trim() || '无'}`].join('\n');
      const { draft } = await requestDraft(orchestration ? 'orchestration-instructions' : 'instructions', prompt);
      field.value = draft.instructions;
      byId('assistant-agent-dialog-message').textContent = `${orchestration ? '协作目标与要求' : '行为要求'}已生成，请检查和调整后再保存。`;
    } catch (error) { byId('assistant-agent-dialog-message').textContent = error.message; }
    finally { button.disabled = false; button.textContent = previous; }
  }

  function closeEditor() {
    if (byId('assistant-agent-dialog').open) byId('assistant-agent-dialog').close();
  }

  function setGroupEdit(group = null) {
    byId('assistant-agent-group-id').value = group?.id || '';
    byId('assistant-agent-group-name').value = group?.name || '';
    byId('assistant-agent-group-submit').textContent = group ? '保存修改' : '新增分组';
    byId('assistant-agent-group-cancel-edit').hidden = !group;
  }

  function groupItemCount(groupId) {
    return agents.filter(agent => agent.groupId === groupId).length;
  }

  function renderManagedGroups() {
    const list = byId('assistant-agent-group-list');
    list.replaceChildren();
    if (!groups.length) {
      const empty = document.createElement('div'); empty.className = 'markdown-category-empty';
      const title = document.createElement('strong'); title.textContent = '还没有分组';
      const description = document.createElement('span'); description.textContent = '在上方输入名称创建第一个分组';
      empty.append(title, description); list.append(empty); return;
    }
    for (const group of groups) {
      const row = document.createElement('div'); row.className = 'markdown-category-row';
      const info = document.createElement('div'); info.className = 'markdown-category-info';
      const name = document.createElement('strong'); name.textContent = group.name;
      const itemCount = groupItemCount(group.id);
      const count = document.createElement('span'); count.textContent = `${itemCount} 个配置`;
      info.append(name, count);
      const actions = document.createElement('div'); actions.className = 'markdown-category-actions';
      const edit = document.createElement('button'); edit.type = 'button'; edit.textContent = '重命名';
      edit.addEventListener('click', () => { setGroupEdit(group); byId('assistant-agent-group-name').focus(); byId('assistant-agent-group-name').select(); });
      const remove = document.createElement('button'); remove.type = 'button'; remove.className = 'markdown-category-remove'; remove.textContent = '删除';
      remove.disabled = itemCount > 0; remove.title = remove.disabled ? '请先移动分组中的配置' : `删除分组“${group.name}”`;
      remove.addEventListener('click', () => void deleteGroup(group));
      actions.append(edit, remove); row.append(info, actions); list.append(row);
    }
  }

  function openGroupManager() {
    setGroupEdit();
    byId('assistant-agent-group-message').textContent = '';
    byId('assistant-agent-group-message').classList.remove('error-text');
    renderManagedGroups();
    byId('assistant-agent-group-dialog').showModal();
    byId('assistant-agent-group-name').focus();
  }

  async function deleteGroup(group) {
    if (groupItemCount(group.id) || !(await window.siteDialog.confirm(`删除空分组“${group.name}”？`, {
      title: '删除分组', confirmLabel: '删除', danger: true, tone: 'danger',
    }))) return;
    try {
      await request(`/api/assistant-agent-groups/${encodeURIComponent(group.id)}`, { method: 'DELETE' });
      groups = groups.filter(item => item.id !== group.id);
      render(); renderManagedGroups();
      byId('assistant-agent-group-message').textContent = `分组“${group.name}”已删除`;
    } catch (error) {
      byId('assistant-agent-group-message').textContent = error.message;
      byId('assistant-agent-group-message').classList.add('error-text');
    }
  }

  async function save(input) {
    try {
      const data = await request(input.id ? `/api/assistant/agents/${input.id}` : '/api/assistant/agents', {
        method: input.id ? 'PATCH' : 'POST', body: JSON.stringify(input),
      });
      const index = agents.findIndex(agent => agent.id === data.agent.id);
      if (index < 0) agents.unshift(data.agent); else agents[index] = data.agent;
      byId('assistant-agent-notice').textContent = `${data.agent.name}已${data.agent.enabled ? '启用' : '停用'}。`;
      render(); window.refreshAssistantTargets?.(); return data.agent;
    } catch (error) { byId('assistant-agent-notice').textContent = `保存失败：${error.message}`; return null; }
  }

  async function deleteAgent(agent) {
    try { await request(`/api/assistant/agents/${agent.id}`, { method: 'DELETE' }); agents = agents.filter(item => item.id !== agent.id); render(); window.refreshAssistantTargets?.(); byId('assistant-agent-notice').textContent = `${agent.name}已删除。`; }
    catch (error) { byId('assistant-agent-notice').textContent = `删除失败：${error.message}`; }
  }

  async function submit(event) {
    event.preventDefault();
    const kind = byId('assistant-agent-kind').value;
    const orchestrationMode = byId('assistant-orchestration-mode').value;
    if (kind === 'orchestration' && orchestrationMode === 'sequential' && [...byId('assistant-orchestration-steps').children].some(row => !row.querySelector('.assistant-agent-step-target').value || !row.querySelector('.assistant-agent-step-prompt').value.trim())) {
      byId('assistant-agent-dialog-message').textContent = '请为每个步骤选择智能体并填写任务。'; return;
    }
    const selectedMembers = [...byId('assistant-team-members').querySelectorAll('input:checked')].map(item => item.value);
    if (kind === 'orchestration' && orchestrationMode === 'autonomous' && selectedMembers.length < 2) {
      byId('assistant-agent-dialog-message').textContent = '自主协作至少需要选择 2 个已启用的智能体。'; return;
    }
    const input = { id: byId('assistant-agent-id').value || undefined, kind, name: byId('assistant-agent-name').value.trim(), description: byId('assistant-agent-description').value.trim(), groupId: byId('assistant-agent-group').value, enabled: true };
    if (kind === 'agent') Object.assign(input, {
      engine: byId('assistant-role-engine').value,
      model: byId('assistant-role-engine').value === 'inherit' ? '' : byId('assistant-role-model-select').value === CUSTOM_MODEL
        ? byId('assistant-role-model-custom').value.trim() : byId('assistant-role-model-select').value,
      accessMode: byId('assistant-role-access').value,
      instructions: byId('assistant-role-instructions').value.trim(),
      toolIds: [...byId('assistant-agent-tools').querySelectorAll('input:checked')].map(item => item.value),
      skillIds: [...byId('assistant-agent-skills').querySelectorAll('input:checked')].map(item => item.value),
    });
    else if (orchestrationMode === 'autonomous') Object.assign(input, {
      mode: orchestrationMode,
      members: selectedMembers,
      instructions: byId('assistant-team-instructions').value.trim(),
      maxTurns: Number(byId('assistant-team-max-turns').value),
    });
    else Object.assign(input, { mode: orchestrationMode, steps: [...byId('assistant-orchestration-steps').children].map(row => ({ agentId: row.querySelector('.assistant-agent-step-target').value, prompt: row.querySelector('.assistant-agent-step-prompt').value.trim() })) });
    byId('assistant-agent-save').disabled = true;
    try {
      const saved = await request(input.id ? `/api/assistant/agents/${input.id}` : '/api/assistant/agents', { method: input.id ? 'PATCH' : 'POST', body: JSON.stringify(input) });
      agents = agents.filter(agent => agent.id !== saved.agent.id); agents.unshift(saved.agent); activeAgentId = saved.agent.id;
      if (activeGroupId && activeGroupId !== saved.agent.groupId) activeGroupId = '';
      closeEditor(); render(); window.refreshAssistantTargets?.();
    }
    catch (error) { byId('assistant-agent-dialog-message').textContent = error.message; }
    finally { byId('assistant-agent-save').disabled = false; }
  }

  document.querySelectorAll('[data-assistant-agent-kind]').forEach(button => button.addEventListener('click', () => { activeKind = button.dataset.assistantAgentKind; render(); }));
  byId('assistant-agent-group-filter').addEventListener('change', event => { activeGroupId = event.currentTarget.value; render(); });
  byId('assistant-agent-search').addEventListener('input', render);
  byId('assistant-agent-add').addEventListener('click', () => void openEditor());
  byId('assistant-agent-group-manage').addEventListener('click', openGroupManager);
  document.addEventListener('click', event => {
    const currentMenu = event.target.closest('.assistant-agent-more');
    for (const menu of document.querySelectorAll('.assistant-agent-more[open]')) if (menu !== currentMenu) menu.open = false;
  });
  byId('assistant-agent-form').addEventListener('submit', submit);
  byId('assistant-agent-ai-draft').addEventListener('click', () => void describeAndDraft(byId('assistant-agent-kind').value));
  byId('assistant-agent-ai-instructions').addEventListener('click', () => void generateBehaviorRequirements());
  byId('assistant-team-ai-instructions').addEventListener('click', () => void generateBehaviorRequirements('orchestration'));
  byId('assistant-agent-dialog-close').addEventListener('click', closeEditor);
  byId('assistant-agent-cancel').addEventListener('click', closeEditor);
  byId('assistant-agent-group-close').addEventListener('click', () => byId('assistant-agent-group-dialog').close());
  byId('assistant-agent-group-cancel-edit').addEventListener('click', () => {
    setGroupEdit(); byId('assistant-agent-group-message').textContent = ''; byId('assistant-agent-group-name').focus();
  });
  byId('assistant-agent-group-form').addEventListener('submit', async event => {
    event.preventDefault();
    const id = byId('assistant-agent-group-id').value;
    const submitButton = byId('assistant-agent-group-submit'); submitButton.disabled = true;
    byId('assistant-agent-group-message').textContent = '';
    byId('assistant-agent-group-message').classList.remove('error-text');
    try {
      const data = await request('/api/assistant-agent-groups', { method: 'POST', body: JSON.stringify({ ...(id ? { id } : {}), name: byId('assistant-agent-group-name').value.trim() }) });
      groups = groups.filter(group => group.id !== data.group.id); groups.push(data.group); groups.sort((left, right) => left.name.localeCompare(right.name, 'zh-CN'));
      render(); renderManagedGroups(); setGroupEdit();
      byId('assistant-agent-group-message').textContent = `${id ? '已重命名' : '已创建'}分组“${data.group.name}”`;
      byId('assistant-agent-group-name').focus();
    } catch (error) {
      byId('assistant-agent-group-message').textContent = error.message;
      byId('assistant-agent-group-message').classList.add('error-text');
    } finally { submitButton.disabled = false; }
  });
  byId('assistant-orchestration-add-step').addEventListener('click', () => appendStep());
  byId('assistant-orchestration-mode').addEventListener('change', updateOrchestrationMode);
  byId('assistant-role-engine').addEventListener('change', event => {
    const selected = event.currentTarget.value;
    const unsupported = !['codex', 'claude', 'api'].includes(selected === 'inherit' ? resources.globalEngine : selected);
    const access = byId('assistant-role-access'); access.disabled = unsupported;
    if (unsupported) access.value = 'standard';
    void updateRoleModelOptions(selected);
  });
  byId('assistant-role-model-select').addEventListener('change', updateCustomModelField);
  window.refreshAssistantTargets = () => {
    const targets = agents.filter(agent => agent.enabled);
    renderAssistantTargetOptions(targets);
  };
  load();
})();
